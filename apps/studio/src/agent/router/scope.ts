import type { ScopedEditContext } from "../../../../../packages/agent-tools/src/index.ts";
import { isWorkflowObject } from "../../../../../packages/core/src/workflowGeometry.ts";
import type { BuildContext } from "../../buildContext.ts";
import type { BindingHost, CallIntent, PairedRelay, RelayHandoff, RouteModel, ToolCall, Workspace } from "./types.ts";

export function relayFor(relay: PairedRelay | null, owner: string) {
  return relay?.id === owner ? relay : undefined;
}

export function sessionMounted(host: Pick<BindingHost, "mounted" | "readLatest">, session: string) {
  return host.mounted() && host.readLatest().session === session;
}

export function bindCall(host: BindingHost, owner: string, intent: CallIntent, requestSignal?: AbortSignal): ToolCall {
  const workspace = host.readLatest();
  const { session } = workspace;
  const local = owner === host.providerOwner;
  const relay = relayFor(host.readRelay(), owner);
  const ownerSignal = local ? host.providerSignal() : relay?.controller.signal;
  const signal = requestSignal && ownerSignal && requestSignal !== ownerSignal
    ? AbortSignal.any([requestSignal, ownerSignal]) : requestSignal ?? ownerSignal;
  let transfer: NonNullable<RelayHandoff["current"]> | undefined;

  function verify() {
    signal?.throwIfAborted();
    const current = host.readLatest();
    if (!sessionMounted(host, session)) throw new Error("工程已切换，请重新连接。");
    if (!local && (!relay || host.readRelay() !== relay)) throw new Error("配对已结束，请重新连接。");
    return current;
  }

  function transferTo(target: string) {
    verify();
    if (!relay) return;
    transfer = { target, connection: relay };
    workspace.relayHandoff.current = transfer;
  }

  function cancelTransfer() {
    if (!transfer || workspace.relayHandoff.current !== transfer) return;
    workspace.relayHandoff.current = null;
    if (host.readRelay() !== transfer.connection) transfer.connection.controller.abort();
  }

  function transferred() {
    if (!transfer) return false;
    signal?.throwIfAborted();
    const { target, connection } = transfer;
    if (connection.binding.projectId !== target || connection.binding.session === session) {
      throw new Error("工程已切换，请重新读取。");
    }
    return true;
  }

  return { owner, local, session, signal, intent, verify, transferTo, cancelTransfer, transferred };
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
