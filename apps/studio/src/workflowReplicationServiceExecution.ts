import { replicationStages } from "./workflowReplicationStages.ts";
import { compiledRunGraph, workflowIsInterior } from "./workflowRunGraph.ts";
import { workflowCurrentInstance } from "../../../packages/core/src/workflowRunProjection.ts";
import { isPlainWorkflowRecord } from "../../../packages/core/src/workflowGeometry.ts";
import { type SceneHistory } from "../../../packages/core/src/index.ts";
import { validateAuthoredInput } from "./workflowExecution.ts";
import { authoredInputError } from "./workflowServiceActions.ts";
import { type WorkflowRun } from "../../../packages/core/src/workflow.ts";
import type { BuildContext } from "./buildContext.ts";
import { libraryStorage } from "./libraryStorage.ts";
import { confirmedProjectHistory, type ProjectSceneBinding } from "./projectWriteSet.ts";
import { fields, integer, record } from "./workflowArtifacts.ts";
import type { WorkflowStep } from "./workflowCommandDispatcher.ts";
import type { WorkflowAgentMutation, WorkflowCaller, WorkflowStepError } from "./workflowEndpoint.ts";
import { checkedWorkflowReceipt, commitWorkflowExecution, executionReceipt, loadWorkflowProject, readWorkflowExecutionState, verifyWorkflowHost,
  workflowConflict, workflowMarker, type ExecutionReceipt, type ExecutionRow, type PersistentWorkflowHost } from "./workflowExecutionStorage.ts";
import { readReplicationAuthority, workflowGuards } from "./workflowReplicationServiceStorage.ts";
import { reduceWorkflowRun, workflowDigest } from "./workflowRunState.ts";
import { workflowAgentReceipt } from "./workflowAgentReceipt.ts";
import { workflowStepRefusal, workflowWriteSnapshot } from "./workflowServiceSnapshot.ts";
import { workflowDeltaOrigin } from "./workflowDeltaOrigin.ts";

export function workflowStepCompact(caller: WorkflowCaller, args: Record<string, unknown>) {
  return args.compact === true || args.compact === undefined && caller === "mcp";
}

export function workflowStepDigest(caller: WorkflowCaller, owner: string | undefined, args: Record<string, unknown>,
  input: Record<string, unknown>) {
  const compact = workflowStepCompact(caller, args);
  if (compact) return workflowDigest([caller, owner, { ...args, compact }]);
  return workflowDigest(Object.hasOwn(input, "previewId") || input.operation === "nextGate" ?
    [caller, owner, args] : [caller, args]);
}

export async function executeReplicationUntilGate(host: PersistentWorkflowHost, context: BuildContext & ProjectSceneBinding,
  args: Record<string, unknown>, step: WorkflowStep, operation: string, digest: string, signal: AbortSignal,
  execute: (args: Record<string, unknown>) => Promise<Record<string, unknown>>, mutation?: WorkflowAgentMutation) {
  const { projectId } = context;
  const finalId = JSON.stringify([projectId, "workflow-final:" + operation]);
  const startId = JSON.stringify([projectId, "workflow-start:" + operation]);
  const state = await readWorkflowExecutionState(projectId, finalId);
  const verify = () => verifyWorkflowHost(host, context, signal);
  verify();
  const final = checkedWorkflowReceipt<ExecutionReceipt | undefined>(state.receipt, digest);
  if (final) {
    if (final.result) return final.result;
    throw workflowConflict();
  }
  const row: ExecutionRow | undefined = state.run;
  if (step.action !== "execute" || args.expectedProjectId !== projectId ||
      integer(args.expectedRevision, "expectedRevision") !== context.revision ||
      integer(args.expectedContextRevision, "expectedContextRevision") !== context.contextRevision) throw workflowConflict();
  fields(step.input, ["operation", "inputs"]);
  const inputs = step.input.inputs === undefined ? {} : record(step.input.inputs, "Next gate inputs");
  const perNode = new Map(Object.entries(inputs).map(([id, data]) => {
    const input = record(data, "Workflow execute input");
    if (Object.hasOwn(input, "operation")) throw new Error("Next gate inputs are node execution arguments.");
    return [id, input];
  }));
  const project = loadWorkflowProject(state, projectId);
  const projectMode = project.summary.workflowMode ?? "free";
  const history = await confirmedProjectHistory(project, context.projectScene);
  if (project.generation !== context.revision || project.cursor !== context.timeline.position || !row || row.archived ||
      row.run.runId !== step.runId || row.run.preset !== "replication" || projectMode !== "strict_replication" ||
      row.run.baseMarker !== workflowMarker(history) ||
      row.execution && row.execution.generation !== context.revision) throw workflowConflict(project);

  const { reference } = replicationStages(row.run);
  const exteriorStage = (id: string) => id !== reference && !workflowIsInterior(row.run, id);
  fields(inputs, compiledRunGraph(row.run).order.filter(exteriorStage));
  const actor = { projectGeneration: project.generation, projectMode, caller: step.caller };
  const command = { action: "update", operation: "nextGate", opId: operation, nodeId: step.nodeId } as const;
  const storage = libraryStorage();
  const claim = checkedWorkflowReceipt(await storage.get("workflowReceipts", startId), digest);
  const compact = workflowStepCompact(step.caller, args);
  let origin = claim?.start;
  let cursor: WorkflowRun;
  if (claim) {
    if (compact && origin?.runVersion !== step.version) throw workflowConflict(project);
    cursor = claim.run;
  } else {
    const instance = workflowCurrentInstance(row.run);
    if (row.run.runVersion !== step.version || instance !== step.nodeId ||
        step.nodeId !== reference && workflowIsInterior(row.run, step.nodeId) || row.execution?.attempt) throw workflowConflict(project);
    const claimed = await reduceWorkflowRun(row, { ...command, expectedRunVersion: row.run.runVersion }, actor);
    const preflight = await firstGateInputError(row, instance, perNode, context, history, reference);
    if (preflight) {
      const readAuthority = () => readReplicationAuthority(project, row, verify);
      return workflowStepRefusal({ host, context, project, history, geometry: history, row, caller: step.caller, readAuthority },
        compact, step, preflight, async () => { await currentGateRow(project, row.run); verify(); });
    }
    cursor = claimed.run;
    if (compact) origin = await workflowDeltaOrigin(row, false);
    if (!await commitWorkflowExecution(host, context, project, row, claimed,
      { ...executionReceipt(startId, digest, cursor), ...(origin && { start: origin }) }, undefined, signal)) throw workflowConflict(project);
  }

  // Child receipts let a resumed parent verify how far its own sequence advanced.
  // Each new child uses the previous child's version as its CAS fence.
  let inputError: WorkflowStepError | undefined;
  for (let nodeId = cursor.currentInstance; nodeId; nodeId = cursor.currentInstance) {
    if (!Object.hasOwn(row.run.nodes, nodeId) || !exteriorStage(nodeId) || !["ready", "stale"].includes(cursor.nodes[nodeId].status)) break;
    const input = perNode.get(nodeId) ?? {};
    const opId = "next-gate:" + operation + ":" + nodeId;
    const childArgs = { ...Object.fromEntries(workflowGuards.map(key => [key, args[key]])),
      runId: step.runId, expectedRunVersion: cursor.runVersion, nodeId, opId, action: "execute", input };
    const childDigest = await workflowStepDigest(step.caller, step.owner, childArgs, input);
    const childId = JSON.stringify([projectId, "workflow-final:" + await workflowDigest(opId)]);
    let child = await storage.get("workflowReceipts", childId);
    const response = child ? undefined : await execute(childArgs);
    child ??= await storage.get("workflowReceipts", childId);
    verify();
    const error = response?.error;
    if (!child && isStepInputError(error)) {
      // Preflight rejected the input without advancing the child. Finalize the parent at this cursor.
      inputError = { ...error, nodeId };
      break;
    }
    if (!child || child.digest !== childDigest || child.run.runVersion !== cursor.runVersion + 2 ||
        child.run.runId !== cursor.runId || child.run.currentInstance === nodeId && ["ready", "stale"].includes(child.run.nodes[nodeId].status)) {
      throw workflowConflict(project);
    }
    cursor = child.run;
    inputError = gateExecutionFailure(child, nodeId);
  }

  const current = await currentGateRow(project, cursor);
  const next = await reduceWorkflowRun(current, { ...command, expectedRunVersion: cursor.runVersion }, actor);
  const readAuthority = async () => ({ ...await readReplicationAuthority(project, current, verify), run: next.run });
  const result = await workflowWriteSnapshot({ host, context, project, history, geometry: history, row: next,
    caller: step.caller, readAuthority }, compact, { step, origin, inputError, receipt: mutation?.operation.receipt });
  const receipt = workflowAgentReceipt(executionReceipt(finalId, digest, next.run), result, mutation);
  if (!await commitWorkflowExecution(host, context, project, current, next, receipt,
    undefined, signal)) {
    const winner: ExecutionReceipt | undefined = await storage.get("workflowReceipts", finalId);
    if (winner?.digest === digest && winner.result) return winner.result;
    throw workflowConflict(project);
  }
  return result;
}

async function currentGateRow(project: ReturnType<typeof loadWorkflowProject>, cursor: WorkflowRun) {
  const current = await readWorkflowExecutionState(project.id);
  if (!current.run || current.run.archived || current.run.run.runId !== cursor.runId ||
      current.run.run.runVersion !== cursor.runVersion || current.project?.generation !== project.generation ||
      current.project.cursor !== project.cursor) throw workflowConflict(current.project);
  return current.run;
}

async function firstGateInputError(row: ExecutionRow, nodeId: string, perNode: Map<string, Record<string, unknown>>,
  context: BuildContext, history: SceneHistory, reference: string) {
  const input = perNode.get(nodeId) ?? {};
  if (nodeId === reference || !["ready", "stale"].includes(row.run.nodes[nodeId].status) || Object.hasOwn(input, "previewId")) return;
  try { await validateAuthoredInput(nodeId, input, row.run, context, history); }
  catch (error) { return authoredInputError(error, row, nodeId, context, history); }
}

function gateExecutionFailure(child: ExecutionReceipt, nodeId: string) {
  const failure = child.result?.inputError;
  if (isStepInputError(failure)) return { ...failure, nodeId };
}

function isStepInputError(error: unknown): error is WorkflowStepError {
  return isPlainWorkflowRecord(error) && error.code === "invalid_workflow_input" && typeof error.message === "string";
}
