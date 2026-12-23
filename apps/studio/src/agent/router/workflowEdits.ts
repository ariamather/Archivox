import { checkEditGuards, editError, readOpId, type EditGuards } from "../../../../../packages/agent-tools/src/edit-transaction.ts";
import { workflowDigest } from "../../workflowRunState.ts";
import { workflowStepDigest } from "../../workflowReplicationServiceExecution.ts";
import type { WorkflowAgentMutation, WorkflowCall, WorkflowToolName } from "../../workflowEndpoint.ts";
import { agentOperationKey, agentProjectWriteAuthority, runAgentOperation, type OperationContext } from "../../agentOperations.ts";
import { matchesSavedHead } from "../../projectWriteSet.ts";
import { checkProjectLiveScope } from "../../projectStore/scope.ts";
import { commitAgentOperation, emptyAgentDiff } from "../../projectStore/agentWrites.ts";
import { agentAuthority } from "./edits.ts";
import type { ToolCall } from "./types.ts";

type MutationName = Extract<WorkflowToolName, "workflow.create" | "workflow.step" | "workflow.attach_reference">;
const actions = { "workflow.create": "workflow.create", "workflow.step": "workflow.step",
  "workflow.attach_reference": "workflow.attach_reference" } as const;

export async function runKeyedWorkflow(call: ToolCall, name: MutationName, input: Record<string, unknown> & { opId: string; guards: EditGuards }) {
  const projectId = call.verify().model.buildContext.projectId;
  const authority = agentAuthority(call, projectId);
  const caller = authority.caller!;
  const invoke: WorkflowCall = (...args) => {
    const service = call.verify().runWorkflowTool;
    if (!service) throw new Error("此工作台未加载模块化工作流。");
    return service(...args);
  };
  const request = structuredClone(input);
  const { opId: raw, guards, ...params } = request;
  const opId = readOpId(raw);
  const key = await agentOperationKey(authority, opId);
  const args = { ...params, expectedProjectId: guards.projectId, expectedRevision: guards.revision,
    expectedContextRevision: guards.contextRevision, ...(name !== "workflow.create" && { opId: key }) };
  // Existing keyed step receipts use the caller-bound step encoding as their Agent request identity.
  // The service still obtains its domain digest from its own checked step and its actor proof from this operation.
  const digest = await (name === "workflow.step" ? workflowStepDigest(caller, authority.owner, args,
    (params.input ?? {}) as Record<string, unknown>) : workflowDigest([actions[name], request]));
  authority.verify();
  function mutationFor(operation: OperationContext): WorkflowAgentMutation {
    const receipt = { ...operation.receipt, scope: "durable", status: "committed", before: guards.revision } as const;
    return Object.freeze({
      key, authority, operation: { digest: operation.digest, receipt },
      async settleOpening(project, run, result, route) {
        if (!matchesSavedHead(project, route.scene.head)) throw editError("stale_guards", "The workflow opening scene changed.");
        checkProjectLiveScope(route.scope);
        const write = await agentProjectWriteAuthority(authority, route.scope);
        const { runId, runVersion } = run;
        const saved = await commitAgentOperation(project, authority.owner, key, { projectScene: route.scene },
          { diff: emptyAgentDiff(project, key), expectedWorkflow: { runId, runVersion } },
          { digest: operation.digest, result, receipt: { ...receipt, resultRef: runId } }, write);
        checkProjectLiveScope(route.scope);
        return saved.operation!.result as Record<string, unknown>;
      },
    });
  }
  const runStep = name === "workflow.step" ? () => {
    if (call.verify().model.buildContext.finished) throw editError("collaboration_finished", "Wait for a new user request.");
    return invoke(name, args, caller, call.signal, authority.owner, mutationFor({ key, digest,
      receipt: { opId, projectId, action: name, status: "unknown", replayed: false } }), call.operationWindowId);
  } : undefined;
  return runAgentOperation(authority, { opId, action: actions[name], args: request, digest }, async operation => {
    const live = call.verify().model.buildContext;
    checkEditGuards(guards, { projectId, revision: live.revision, contextRevision: live.contextRevision });
    if (live.finished) throw editError("collaboration_finished", "Wait for a new user request.");
    const mutation = mutationFor(operation);
    const result = await invoke(name, args, caller, call.signal, authority.owner, mutation, authority.windowId);
    const saved = { ...mutation.operation.receipt, scope: result.error ? "session" : "durable",
      status: result.error ? "declined" : "committed", after: typeof result.revision === "number" ? result.revision : undefined } as const;
    return { result, receipt: saved };
  }, saved => {
    call.signal?.throwIfAborted();
    authority.verify();
    return saved.result as Record<string, unknown>;
  }, runStep);
}
