import { replicationStages } from "./workflowReplicationStages.ts";
import { compiledRunGraph, workflowIsInterior } from "./workflowRunGraph.ts";
import { workflowCurrentInstance } from "../../../packages/core/src/workflowRunProjection.ts";
import { isPlainWorkflowRecord, sameWorkflowValue } from "../../../packages/core/src/workflowGeometry.ts";
import { type SceneHistory } from "../../../packages/core/src/index.ts";
import { validateAuthoredInput } from "./workflowExecution.ts";
import { authoredInputError } from "./workflowServiceActions.ts";
import { type WorkflowRun } from "../../../packages/core/src/workflow.ts";
import type { BuildContext } from "./buildContext.ts";
import { type ProjectLiveScope, checkProjectLiveScope } from "./projectStore/scope.ts";
import { getProjectStorageOperations } from "./projectStore/binding.ts";
import { confirmedProjectHistory, matchesSavedHead, type ProjectSceneBinding } from "./projectWriteSet.ts";
import { fields, integer, record } from "./workflowArtifacts.ts";
import type { WorkflowStep } from "./workflowCommandDispatcher.ts";
import { workflowStorageStop, type WorkflowAgentMutation, type WorkflowCaller, type WorkflowStepError, type WorkflowStorageFailure } from "./workflowEndpoint.ts";
import {
  checkedWorkflowReceipt, executionReceipt, loadWorkflowProject, readWorkflowExecutionState,
  readWorkflowExecutionReceipt, verifyWorkflowHost, workflowConflict, workflowMarker, type ExecutionReceipt,
  type ExecutionRow, type PersistentWorkflowHost,
} from "./workflowExecutionStorage.ts";
import { commitWorkflowExecution, type WorkflowExecutionWriteScope } from "./projectStore/workflowWrites.ts";
import { verifyPublishedRun } from "./workflowReadRows.ts";
import { workflowGuards } from "./workflowReplicationServiceStorage.ts";
import { readReplicationAuthority } from "./workflowReferenceStorage.ts";
import { nextWorkflowVersion, reduceWorkflowRun, workflowDigest } from "./workflowRunState.ts";
import { workflowAgentReceipt } from "./workflowAgentReceipt.ts";
import { workflowStepRefusal, workflowWriteSnapshot } from "./workflowServiceSnapshot.ts";
import { workflowDeltaOrigin } from "./workflowDeltaOrigin.ts";
import { workflowHistoryRead } from "./workflowHistoryRead.ts";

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
  args: Record<string, unknown>, step: WorkflowStep, operation: string, digest: string, route: WorkflowExecutionWriteScope,
  execute: (args: Record<string, unknown>) => Promise<Record<string, unknown>>, mutation?: WorkflowAgentMutation) {
  const { projectId } = context;
  const finalId = JSON.stringify([projectId, "workflow-final:" + operation]);
  const startId = JSON.stringify([projectId, "workflow-start:" + operation]);
  const { signal } = route;
  const verify = () => {
    checkProjectLiveScope(route);
    verifyWorkflowHost(host, context, signal);
  };
  verify();
  const agent = route.agent && Object.freeze({ ...route.agent, receiptOnly: true as const });
  if (Boolean(agent) !== Boolean(mutation) || agent && (!mutation || agent.operationId !== mutation.key ||
      agent.initiatingProjectId !== projectId || agent.requestDigest !== mutation.operation.digest)) throw workflowConflict();
  const scope: WorkflowExecutionWriteScope = { ...route, agent, signal, verifyCurrent: verify };
  const readFinal = () => readWorkflowExecutionReceipt(projectId, finalId, digest, scope, agent);
  const final = await readFinal();
  const state = await readWorkflowExecutionState(projectId, scope, startId);
  if (final) return gateResult(state, final, step.runId, context, scope);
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
  const history = await confirmedProjectHistory(project, context.projectScene, scope);
  const readHistory = workflowHistoryRead(project, scope);
  if (project.generation !== context.revision || project.cursor !== context.timeline.position || !row || row.archived ||
      row.run.runId !== step.runId || row.run.preset !== "replication" || projectMode !== "strict_replication" ||
      row.run.baseMarker !== workflowMarker(history) ||
      row.execution && row.execution.generation !== context.revision) throw workflowConflict(project);

  const { reference } = replicationStages(row.run);
  const exteriorStage = (id: string) => id !== reference && !workflowIsInterior(row.run, id);
  fields(inputs, compiledRunGraph(row.run).order.filter(exteriorStage));
  const actor = { projectGeneration: project.generation, projectMode, caller: step.caller };
  const command = { action: "update", operation: "nextGate", opId: operation, nodeId: step.nodeId } as const;
  const claim = checkedWorkflowReceipt<ExecutionReceipt | undefined>(state.receipt, digest);
  const ops = await getProjectStorageOperations();
  const compact = workflowStepCompact(step.caller, args);
  let origin = claim?.start;
  let cursor: WorkflowRun;
  let start: ExecutionReceipt;
  if (claim) {
    if (claim.id !== startId || claim.operation || claim.result || claim.run.projectId !== projectId ||
        claim.run.runId !== step.runId || claim.run.preset !== "replication" || claim.run.currentInstance !== step.nodeId ||
        claim.run.runVersion !== nextWorkflowVersion(step.version) || claim.run.runVersion > row.run.runVersion ||
        !sameWorkflowValue(claim.run.graph, row.run.graph) || (compact ? origin?.runVersion !== step.version : origin !== undefined)) {
      throw workflowConflict(project);
    }
    start = claim;
    await ops.checkWebWorkflowReceipts?.(projectId, scope, claim);
    cursor = claim.run;
  } else {
    const instance = workflowCurrentInstance(row.run);
    if (row.run.runVersion !== step.version || instance !== step.nodeId ||
        step.nodeId !== reference && workflowIsInterior(row.run, step.nodeId) || row.execution?.attempt) throw workflowConflict(project);
    const claimed = await reduceWorkflowRun(row, { ...command, expectedRunVersion: row.run.runVersion }, actor);
    const preflight = await firstGateInputError(row, instance, perNode, context, history, reference);
    if (preflight) {
      const readAuthority = () => readReplicationAuthority(project, row, scope);
      return workflowStepRefusal({ host, context, project, history, readHistory, geometry: history, row, caller: step.caller, readAuthority },
        compact, step, preflight, () => verifyPublishedRun(project, row.run.runVersion, scope, () => workflowConflict(project)));
    }
    cursor = claimed.run;
    if (compact) origin = await workflowDeltaOrigin(row, false);
    const receipt = { ...executionReceipt(startId, digest, cursor), ...(origin && { start: origin }) };
    verify();
    if (!await commitWorkflowExecution(host, context, project, row, claimed, receipt,
      undefined, signal, false, undefined, undefined, false, scope)) throw workflowConflict(project);
    verify();
    start = receipt;
  }

  // Child receipts let a resumed parent verify how far its own sequence advanced.
  // Each new child uses the previous child's version as its CAS fence.
  let inputError: WorkflowStepError | undefined;
  let storageFailure: WorkflowStorageFailure | undefined;
  for (let nodeId = cursor.currentInstance; nodeId; nodeId = cursor.currentInstance) {
    if (!Object.hasOwn(row.run.nodes, nodeId) || !exteriorStage(nodeId) || !["ready", "stale"].includes(cursor.nodes[nodeId].status)) break;
    const input = perNode.get(nodeId) ?? {};
    const opId = "next-gate:" + operation + ":" + nodeId;
    const childArgs = { ...Object.fromEntries(workflowGuards.map(key => [key, args[key]])),
      runId: step.runId, expectedRunVersion: cursor.runVersion, nodeId, opId, action: "execute", input };
    const childDigest = await workflowStepDigest(step.caller, step.owner, childArgs, input);
    const childOperation = await workflowDigest(opId);
    const readChild = () => readGateChild(project, cursor, { nodeId, operation: childOperation, digest: childDigest, caller: step.caller }, scope,
      start);
    let child = await readChild();
    const response = child ? undefined : await execute(childArgs);
    child ??= await readChild();
    verify();
    const error = response?.error;
    if (!child && isStepInputError(error)) {
      // Preflight rejected the input without advancing the child. Finalize the parent at this cursor.
      inputError = { ...error, nodeId };
      break;
    }
    if (!child) throw workflowConflict(project);
    cursor = child.run;
    const stop = child.result?.stopReason;
    if (workflowStorageStop(stop)) {
      storageFailure = { ...stop, nodeId: stop.nodeId ?? nodeId };
      break;
    }
    inputError = gateExecutionFailure(child, nodeId);
  }

  const current = await currentGateRow(project, cursor, scope);
  const next = await reduceWorkflowRun(current, { ...command, expectedRunVersion: cursor.runVersion }, actor);
  const readAuthority = async () => ({ ...await readReplicationAuthority(project, current, scope), run: next.run });
  const result = await workflowWriteSnapshot({ host, context, project, history, geometry: history, row: next,
    caller: step.caller, readAuthority, readHistory }, compact, { step, origin, inputError, storageFailure, receipt: mutation?.operation.receipt });
  const receipt = workflowAgentReceipt(executionReceipt(finalId, digest, next.run), result, mutation);
  verify();
  await commitWorkflowExecution(host, context, project, current, next, receipt,
    undefined, signal, false, undefined, undefined, false, scope);
  const winner = await readFinal();
  if (!winner) throw workflowConflict(project);
  return gateResult(await readWorkflowExecutionState(projectId, scope), winner, step.runId, context, scope);
}

type GateState = Awaited<ReturnType<typeof readWorkflowExecutionState>>;

async function gateResult(state: GateState, receipt: ExecutionReceipt, runId: string,
  context: BuildContext & ProjectSceneBinding, scope: ProjectLiveScope) {
  const project = loadWorkflowProject(state, context.projectId);
  const { run } = state;
  if (!receipt.result || receipt.run.projectId !== project.id || receipt.run.runId !== runId ||
      project.generation !== context.revision || project.cursor !== context.timeline.position || !run || run.archived ||
      context.projectScene && !matchesSavedHead(project, context.projectScene.head) ||
      run.run.runId !== runId || !sameWorkflowValue(run.run, receipt.run)) throw workflowConflict(project);
  await verifyPublishedRun(project, run.run.runVersion, scope, () => workflowConflict(project));
  return receipt.result;
}

/** An older child can prove cursor progression. Only the current child can deliver its result. */
async function readGateChild(project: ReturnType<typeof loadWorkflowProject>, cursor: WorkflowRun,
  { nodeId, operation, digest, caller }: { nodeId: string; operation: string; digest: string; caller: WorkflowCaller },
  scope: ProjectLiveScope, start: ExecutionReceipt):
  Promise<Pick<ExecutionReceipt, "run" | "result"> | undefined> {
  const receiptId = JSON.stringify([project.id, "workflow-final:" + operation]);
  const state = await readWorkflowExecutionState(project.id, scope, receiptId);
  const live: ExecutionRow | undefined = state.run;
  if (!matchesSavedHead(state.project, project) || !live || live.archived || live.run.runId !== cursor.runId) throw workflowConflict(state.project);
  const child = checkedWorkflowReceipt<ExecutionReceipt | undefined>(state.receipt, digest);
  if (!child) {
    if (!live.execution?.attempt && sameWorkflowValue(live.run, cursor)) return;
    await verifyChildAttempt(project, live, cursor, { nodeId, operation, digest, caller }, scope);
    return;
  }
  const childVersion = nextWorkflowVersion(nextWorkflowVersion(cursor.runVersion));
  if (child.id !== receiptId || child.operation || child.start || child.run.projectId !== project.id ||
      child.run.runId !== cursor.runId || child.run.runVersion !== childVersion ||
      !sameWorkflowValue(child.run.graph, cursor.graph) || !child.run.nodes[nodeId] ||
      child.run.currentInstance === nodeId && ["ready", "stale"].includes(child.run.nodes[nodeId].status) ||
      live.run.runVersion < childVersion) throw workflowConflict(project);
  if (live.run.runVersion > childVersion) {
    const ops = await getProjectStorageOperations();
    await ops.checkWebWorkflowReceipts?.(project.id, scope, start, child);
    const stopReason = child.result?.stopReason;
    return { run: child.run, ...(workflowStorageStop(stopReason) && { result: { stopReason } }) };
  }
  const current = await readWorkflowExecutionReceipt(project.id, receiptId, digest, scope);
  if (!current || current.operation || !sameWorkflowValue(current.run, child.run) || !sameWorkflowValue(live.run, current.run)) {
    throw workflowConflict(project);
  }
  return current;
}

async function verifyChildAttempt(project: ReturnType<typeof loadWorkflowProject>, live: ExecutionRow, cursor: WorkflowRun,
  { nodeId, operation, digest, caller }: { nodeId: string; operation: string; digest: string; caller: WorkflowCaller }, scope: ProjectLiveScope) {
  const attempt = live.execution?.attempt;
  if (!attempt || attempt.nodeId !== nodeId || attempt.operation !== operation || attempt.caller !== caller ||
      live.run.runVersion !== nextWorkflowVersion(cursor.runVersion) || live.run.nodes[nodeId]?.status !== "running" ||
      !sameWorkflowValue(live.run.graph, cursor.graph)) throw workflowConflict(project);
  const id = JSON.stringify([project.id, "workflow-start:" + operation]);
  const claimed = await readWorkflowExecutionReceipt(project.id, id, digest, scope);
  if (!claimed || claimed.result || claimed.operation || !sameWorkflowValue(claimed.run, live.run)) throw workflowConflict(project);
}

async function currentGateRow(project: ReturnType<typeof loadWorkflowProject>, cursor: WorkflowRun, scope: ProjectLiveScope) {
  const current = await readWorkflowExecutionState(project.id, scope);
  if (!current.run || current.run.archived || !sameWorkflowValue(current.run.run, cursor) ||
      !matchesSavedHead(current.project, project)) throw workflowConflict(current.project);
  return current.run;
}

async function firstGateInputError(row: ExecutionRow, nodeId: string, perNode: Map<string, Record<string, unknown>>,
  context: BuildContext, history: SceneHistory, reference: string) {
  const input = perNode.get(nodeId) ?? {};
  if (nodeId === reference || !["ready", "stale"].includes(row.run.nodes[nodeId].status) || Object.hasOwn(input, "previewId")) return;
  try { await validateAuthoredInput(nodeId, input, row.run, context, history); }
  catch (error) { return authoredInputError(error, row, nodeId, context, history); }
}

function gateExecutionFailure(child: Pick<ExecutionReceipt, "result">, nodeId: string) {
  const failure = child.result?.inputError;
  if (isStepInputError(failure)) return { ...failure, nodeId };
}

function isStepInputError(error: unknown): error is WorkflowStepError {
  return isPlainWorkflowRecord(error) && error.code === "invalid_workflow_input" && typeof error.message === "string";
}
