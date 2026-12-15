import { checkEditGuards, editError, readOpId, type EditGuards } from "../../../../../packages/agent-tools/src/edit-transaction.ts";
import { workflowStepDigest } from "../../workflowReplicationServiceExecution.ts";
import type { WorkflowCall, WorkflowToolName } from "../../workflowEndpoint.ts";
import { agentOperationKey, runAgentOperation, type OperationContext } from "../../agentOperations.ts";
import { commitAgentOperation, emptyAgentDiff } from "../../storage.ts";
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
  const { opId: raw, guards, ...params } = structuredClone(input);
  const opId = readOpId(raw);
  const key = await agentOperationKey(authority, opId);
  const args = { ...params, expectedProjectId: guards.projectId, expectedRevision: guards.revision,
    expectedContextRevision: guards.contextRevision, ...(name !== "workflow.create" && { opId: key }) };
  const digest = name === "workflow.step" ? await workflowStepDigest(caller, call.owner, args,
    (params.input ?? {}) as Record<string, unknown>) : undefined;
  function mutationFor(operation: OperationContext) {
    const receipt = { ...operation.receipt, scope: "durable", status: "committed", before: guards.revision } as const;
    return {
      key, operation: { digest: operation.digest, receipt },
      settleOpening: async (project: Parameters<typeof commitAgentOperation>[0], run: { runId: string; runVersion: number },
        result: Record<string, unknown>) => {
        const { runId, runVersion } = run;
        const saved = await commitAgentOperation(project, authority.owner, key, {},
          { diff: emptyAgentDiff(project, key), expectedWorkflow: { runId, runVersion } },
          { digest: operation.digest, result, receipt: { ...receipt, resultRef: runId } }, authority.verify);
        return saved.operation!.result as Record<string, unknown>;
      },
    };
  }
  const runStep = name === "workflow.step" ? () => {
    if (call.verify().model.buildContext.finished) throw editError("collaboration_finished", "Wait for a new user request.");
    return invoke(name, args, caller, call.signal, call.owner, mutationFor({ key, digest: digest!,
      receipt: { opId, projectId, action: name, status: "unknown", replayed: false } }), call.operationWindowId);
  } : undefined;
  return runAgentOperation(authority, { opId, action: actions[name], args: input, digest }, async operation => {
    const live = call.verify().model.buildContext;
    checkEditGuards(guards, { projectId, revision: live.revision, contextRevision: live.contextRevision });
    if (live.finished) throw editError("collaboration_finished", "Wait for a new user request.");
    const mutation = mutationFor(operation);
    const result = await invoke(name, args, caller, call.signal, call.owner, mutation, call.operationWindowId);
    const saved = { ...mutation.operation.receipt, scope: result.error ? "session" : "durable",
      status: result.error ? "declined" : "committed", after: typeof result.revision === "number" ? result.revision : undefined } as const;
    return { result, receipt: saved };
  }, saved => saved.result as Record<string, unknown>, runStep);
}
