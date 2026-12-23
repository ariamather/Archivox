import { verifyProviderRead } from "./readBinding.ts";
import type { ProviderOptions, ProviderProposal } from "../../agentProvider.ts";
import type { WorkflowProviderOptions } from "../../agentWorkflowProvider.ts";
import type { WorkflowCall } from "../../workflowEndpoint.ts";
import { bindProviderProposal, toolLeaf, wireCall } from "../../../../relay/catalog.mjs";
import { dispatch } from "./dispatch.ts";
import { selectionSummary } from "./inspection.ts";
import { resolveCall } from "./resolve.ts";
import { bindCall, context, verifyCurrentScope, verifyWorkflowScope, type WorkflowBinding } from "./scope.ts";
import type { BindingHost, DispatchContext, ModelContext, Review } from "./types.ts";
import type { DesktopAgentEvent } from "../../projectStore/desktopAdapter.ts";

export function openProviderScope(host: BindingHost, router: DispatchContext, controller: AbortController,
  profile: "general" | "reviewOnly" | "materialOnly", modelContext: ModelContext, capture: <T>(run: () => T) => T) {
  const call = bindCall(host, host.providerOwner, { kind: "model", profile, context: modelContext }, controller.signal);
  let start = context(call);
  const summary = selectionSummary(start, call.verify().model);

  function verify() {
    verifyCurrentScope(call, start);
  }

  const read: ProviderOptions["read"] = async (name, args, signal, turn) => {
    const read = bindCall(host, host.providerOwner, { kind: "model", profile, context: { ...modelContext, ...turn } }, signal);
    const resolved = resolveCall(read, name, args);
    verifyProviderRead(resolved, start);
    function applyScopedChange<T>(run: () => T) {
      verify();
      const response = capture(run);
      try { start = context(call); }
      catch (error) {
        if (response instanceof Promise) void response.catch(() => {});
        throw error;
      }
      return response;
    }
    const dispatchContext = resolved.leaf.model.captureScope ? { ...router, applyScopedChange } : router;
    const result = await dispatch(dispatchContext, resolved);
    verifyProviderRead(resolved, start);
    return result;
  };

  async function propose(answer: Extract<ProviderProposal, { kind: "replace-material" | "stage" }>, review?: Review) {
    verify();
    if (profile === "reviewOnly") throw new Error("复核仅允许读取。");
    const proposal = { ...bindCall(host, host.providerOwner, { kind: "proposal", profile, review,
      context: { ...modelContext, selection: selectionSummary(start, call.verify().model).blockCount > 0 } }, controller.signal),
      desktopEvent: answer.desktopEvent };
    const request = answer.kind === "replace-material"
      ? bindProviderProposal({ fromBlockId: answer.fromBlockId, toBlockId: answer.toBlockId }, {
        opId: answer.desktopEvent?.id ?? crypto.randomUUID(), guards: selectionSummary(start, call.verify().model).guards,
      })
      : { name: answer.name, arguments: answer.args };
    if (!request) throw new Error("模型的选区预览参数无效。");
    return dispatch(router, resolveCall(proposal, request.name, request.arguments));
  }

  return { get start() { return start; }, summary, verify, read, propose };
}

export function openWorkflowScope(host: BindingHost, router: DispatchContext, controller: AbortController, allowImages: boolean) {
  const intent = { kind: "model", profile: "workflow", context: { allowImages } } as const;
  const call = bindCall(host, host.providerOwner, intent, controller.signal);
  const { model: { buildContext, selectionKey } } = call.verify();
  const binding = { controller, session: call.session, selectionKey, contextRevision: buildContext.contextRevision };
  const currentWorkspace = () => verifyWorkflowScope(binding, buildContext.projectId, call);

  async function run(name: string, args: Record<string, unknown>, signal?: AbortSignal, create = false, desktopEvent?: DesktopAgentEvent) {
    currentWorkspace();
    const invocation = { ...bindCall(host, host.providerOwner, create ? { kind: "workflowCreate" } : intent, signal), desktopEvent };
    const result = await dispatch(router, resolveCall(invocation, name, args));
    currentWorkspace();
    return result;
  }

  const invoke: WorkflowCall = async (name, args, caller, signal) => {
    if (caller !== "provider") throw new Error("模型工作流入口未获准使用该调用身份。");
    const request = wireCall(toolLeaf(name)!, workflowGuards(args));
    return await run(request.name, request.arguments, signal) as Record<string, unknown>;
  };
  const options: WorkflowProviderOptions = {
    allowImages, context: () => currentWorkspace().model.buildContext,
    read: run,
    call: invoke,
    invoke: async (name, args, signal, desktopEvent) => await run(name, args, signal, false, desktopEvent) as Record<string, unknown>,
    create: async (args, signal) => {
      const request = wireCall(toolLeaf("workflow.create")!, args);
      return await run(request.name, request.arguments, signal, true) as Record<string, unknown>;
    },
  };
  return { options, currentWorkspace, binding: binding satisfies WorkflowBinding & { controller: AbortController } };
}

function workflowGuards(args: Record<string, unknown>) {
  const { expectedProjectId, expectedRevision, expectedContextRevision, ...rest } = args;
  return expectedProjectId === undefined ? args : { ...rest,
    guards: { projectId: expectedProjectId, revision: expectedRevision, contextRevision: expectedContextRevision } };
}
