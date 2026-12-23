import type { ScopedEditContext } from "../../../../../packages/agent-tools/src/index.ts";
import { isWorkflowObject } from "../../../../../packages/core/src/workflowGeometry.ts";
import type { RelayCallTransfer } from "../../agentRelayCalls.ts";
import type { BuildContext } from "../../buildContext.ts";
import type { BindingHost, CallIntent, PairedRelay, RelayHandoff, RouteModel, ToolCall, Workspace } from "./types.ts";

export function sessionMounted(host: Pick<BindingHost, "mounted" | "readLatest">, session: string) {
  return host.mounted() && host.readLatest().session === session;
}

export function operationWindowId(session: string, relay?: Pick<PairedRelay, "mountId">) {
  return relay?.mountId ? JSON.stringify([session, relay.mountId]) : session;
}

function assertRelay(host: BindingHost, relay: PairedRelay | undefined, workspace: Workspace) {
  if (!relay || host.readRelay() !== relay || relay.controller.signal.aborted) {
    throw new Error("MCP 连接已结束，请重新连接。");
  }
  if (relay.binding.session !== workspace.session || relay.binding.projectId !== workspace.model.buildContext.projectId) {
    throw new Error("工程已切换，请重新连接。");
  }
}

export function bindCall(host: BindingHost, source: string | PairedRelay, intent: CallIntent, requestSignal?: AbortSignal,
  transport?: RelayCallTransfer): ToolCall {
  const workspace = host.readLatest();
  const { session } = workspace;
  const local = source === host.providerOwner;
  const relay = typeof source === "string" ? undefined : source;
  if (!local) assertRelay(host, relay, workspace);
  const owner = relay?.id ?? host.providerOwner;
  const ownerSignal = local ? host.providerSignal() : relay?.controller.signal;
  const signal = requestSignal && ownerSignal && requestSignal !== ownerSignal
    ? AbortSignal.any([requestSignal, ownerSignal]) : requestSignal ?? ownerSignal;
  signal?.throwIfAborted();
  let transfer: NonNullable<RelayHandoff["current"]> | undefined;

  function verify() {
    signal?.throwIfAborted();
    if (!sessionMounted(host, session)) throw new Error("工程已切换，请重新连接。");
    const current = host.readLatest();
    if (!local) assertRelay(host, relay, current);
    return current;
  }

  function transferTo(target: string) {
    verify();
    if (!relay) return;
    transport?.begin();
    transfer = { target, connection: relay };
    workspace.relayHandoff.current = transfer;
  }

  function cancelTransfer() {
    if (!transfer || transfer.adoptedSession || workspace.relayHandoff.current !== transfer) return;
    workspace.relayHandoff.current = null;
    transport?.cancel();
  }

  function transferred() {
    if (!transfer) return false;
    signal?.throwIfAborted();
    const { target, connection, adoptedSession } = transfer;
    if (workspace.relayHandoff.active !== connection || !adoptedSession || adoptedSession === session ||
        connection.binding.projectId !== target || connection.binding.session !== adoptedSession) {
      throw new Error("工程已切换，请重新读取。");
    }
    return true;
  }

  return { owner, local, session, connection: relay, operationWindowId: operationWindowId(session, relay),
    signal, intent, verify, transferTo, cancelTransfer, transferred };
}

export function context(call: ToolCall) {
  return { ...call.verify().tools.read(call.session), windowSessionId: call.owner };
}

export function matchesBuild(build: Pick<BuildContext, "projectId" | "revision">, scope: ScopedEditContext) {
  return build.projectId === scope.projectId && build.revision === scope.generation;
}

export function verifyCurrentScope(call: ToolCall, previous: ScopedEditContext) {
  const current = context(call);
  if (current.projectId !== previous.projectId || current.generation !== previous.generation ||
      current.selectionRevision !== previous.selectionRevision) {
    throw new Error("选区或工程已更改，请重新读取。");
  }
}

export type WorkflowBinding = { session: string; contextRevision: number; selectionKey: string };

export function matchesWorkflowScope(binding: WorkflowBinding, workspace: Workspace) {
  const { session, model: { buildContext, selectionKey } } = workspace;
  return binding.session === session && binding.contextRevision === buildContext.contextRevision && binding.selectionKey === selectionKey;
}

export function verifyWorkflowScope(binding: WorkflowBinding, projectId: string, call: ToolCall) {
  const current = call.verify();
  if (!matchesWorkflowScope(binding, current) || current.model.buildContext.projectId !== projectId) {
    throw Object.assign(new Error("工程或协作范围已变化。请从当前工作流状态继续。"), { code: "workflow_conflict" });
  }
  return current;
}

export function buildKey(build: BuildContext) {
  return `${build.projectId}:${build.revision}:${build.contextRevision}`;
}

type InboxTransition = { controller: AbortController; start: RouteModel; key?: string };
export type InboxScope = { current: InboxTransition | null };

function sameInboxScene({ buildContext: start, selectionKey }: RouteModel, current: RouteModel) {
  const build = current.buildContext;
  return start.projectId === build.projectId && start.revision === build.revision && selectionKey === current.selectionKey;
}

export function acceptsInboxScope(scope: InboxScope, controller: AbortController | null, model: RouteModel) {
  const transition = scope.current;
  if (!transition || transition.controller !== controller || !sameInboxScene(transition.start, model)) return false;
  if (transition.key === undefined) return true;
  scope.current = null;
  return transition.key === model.scopeKey;
}

function recordInboxScope(transition: InboxTransition, current: RouteModel, result: unknown) {
  const { start, controller } = transition;
  if (isWorkflowObject(result) && typeof result.contextRevision === "number") {
    const key = `${start.buildContext.revision}:${result.contextRevision}:${start.selectionKey}`;
    if (key === current.scopeKey) return;
    // The inbox promise can resolve before React publishes the revision it delivered.
    if (current.scopeKey === start.scopeKey) {
      transition.key = key;
      return;
    }
  } else if (current.scopeKey === start.scopeKey) return;
  controller.abort();
}

export async function captureInboxScope(scope: InboxScope, controller: AbortController | null, call: ToolCall, run: () => Promise<unknown>) {
  if (!controller) return run();
  const transition: InboxTransition = { controller, start: call.verify().model };
  scope.current = transition;
  try {
    const result = await run();
    recordInboxScope(transition, call.verify().model, result);
    call.verify();
    return result;
  } finally {
    if (scope.current === transition && transition.key === undefined) scope.current = null;
  }
}
