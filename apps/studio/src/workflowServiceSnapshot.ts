import type { EditReceipt } from "../../../packages/agent-tools/src/edit-transaction.ts";
import { buildProjectBounds } from "../../../packages/agent-tools/src/build-edit.ts";
import { withBuildContext } from "./buildContext.ts";
import { assertWorkflowBuildShellReceipt, workflowBuildScopeAt, type WorkflowShellGeometry } from "./workflowExecutionInterior.ts";
import { activeCandidate } from "./workflowPublishedCandidate.ts";
import type { FirstClassWorkflowTemplate } from "../../../packages/core/src/workflowTemplates.ts";
import { projectRunToProtocol } from "../../../packages/core/src/workflowRunProjection.ts";
import { workflowInstanceLabel } from "../../../packages/core/src/workflowModules/registry.ts";
import { workflowHumanApproval } from "../../../packages/core/src/workflow.ts";
import type { BuildContext } from "./buildContext.ts";
import type { WorkflowAutomaticApproval } from "./workflowApprovalAuthority.ts";
import { summarizeWorkflow, workflowDisplayNodeState, workflowProtocolResponse, workflowReportFacts,
  workflowSummaryFacts, workflowSummaryResources, type WorkflowSummaryHistory } from "./workflowArtifacts.ts";
import { workflowAvailableCommands, type WorkflowStep } from "./workflowCommandDispatcher.ts";
import { workflowCompactDelta, workflowCompactDto, workflowCompactReview, type WorkflowDeltaOrigin } from "./workflowCompactDto.ts";
import { workflowDeltaOrigin } from "./workflowDeltaOrigin.ts";
import { WorkflowInputError, type WorkflowCaller, type WorkflowHost, type WorkflowStepError, type WorkflowStorageFailure } from "./workflowEndpoint.ts";
import { workflowStepRecovery, workflowStorageStopReason } from "./workflowStepRecovery.ts";
import { workflowMarker, type ExecutionRow, type WorkflowProject } from "./workflowExecutionStorage.ts";
import { workflowLayoutRepairOptions, workflowPlanningRestartAllowed } from "./workflowLayoutRepairPolicy.ts";
import { workflowContractInspection, workflowNodeContract } from "./workflowNodeContract.ts";
import type { ReplicationAuthority } from "./workflowReplicationContract.ts";
import { replicationCompactEvidence } from "./workflowReplicationPolicyReview.ts";
import { replicationStopReason, workflowReplicationProgress } from "./workflowReplicationProgress.ts";
import { replicationStages } from "./workflowReplicationStages.ts";
import { workflowFailedReplicationRetry, workflowIsReference, workflowRunConfig } from "./workflowRunGraph.ts";
import { requireReplicationRetryBindings } from "./workflowServiceActions.ts";
import { workflowCanReconcileLayout } from "./workflowServiceRouting.ts";
import { workflowDigest } from "./workflowRunState.ts";
import { projectWorkflowReviewHistory, type WorkflowHistoryRead } from "./workflowHistoryRead.ts";

type Snapshot = {
  host: WorkflowHost;
  context: BuildContext;
  project: WorkflowProject;
  history: WorkflowSummaryHistory;
  readHistory: WorkflowHistoryRead;
  row: ExecutionRow;
  caller: WorkflowCaller;
  geometry: WorkflowShellGeometry;
  readAuthority: () => Promise<ReplicationAuthority>;
  approval?: WorkflowAutomaticApproval;
};

function candidateIdAt(project: WorkflowProject, history: WorkflowSummaryHistory, row: ExecutionRow) {
  try { return activeCandidate({ projectId: project.id, head: project, marker: workflowMarker(history) }, row).candidateId; }
  catch { return undefined; }
}

async function contractBuildScope(snapshot: Snapshot, node: string, stale: boolean) {
  const { row, history, context, geometry, project } = snapshot;
  if (stale || !workflowRunConfig(row.run, node, "build")) return;
  const size = project.summary.size;
  const bounds = withBuildContext(context, { size, projectBounds: buildProjectBounds(size) });
  try {
    const scope = await workflowBuildScopeAt(row.run, node, history.workflowState(), bounds, geometry, row.shellMarker);
    assertWorkflowBuildShellReceipt(row, scope.shell);
    return scope;
  } catch { return undefined; } // Inputs to a downstream contract may not be ready.
}

function ordinaryReviewTemplate(run: ExecutionRow["run"], template: FirstClassWorkflowTemplate | "custom") {
  return run.preset === "standard" && template !== "custom" ? template : undefined;
}

async function currentWorkflowFacts(snapshot: Snapshot,
  projectionNodeId?: string) {
  const { host, context, project, row, caller, readAuthority, approval, readHistory } = snapshot;
  const { run, execution } = row;
  const { catalogHash, resourceFingerprint } = await workflowSummaryResources(host, row, context, approval);
  const history = await projectWorkflowReviewHistory(row, snapshot.history, project.generation, readHistory);
  host.pin?.verify();
  const facts = workflowSummaryFacts(row, project.generation, history, catalogHash, resourceFingerprint, undefined, context);
  const { analysis, currentInstance: node, currentReport, stale, repairAuthority, projectionContext } = facts;
  const layoutRepair = (id: string) => workflowLayoutRepairOptions(row, id, repairAuthority, analysis);
  const protocol = projectRunToProtocol(run, projectionContext, { currentInstance: node, projectionNodeId }, analysis);
  const reviewGuidance = { reviewTemplate: ordinaryReviewTemplate(run, protocol.brief.graphTemplate), candidateSceneTools: caller === "mcp" };
  const evidence = protocol.projectionNodeId === node ? protocol :
    node && workflowRunConfig(run, node, "review", analysis) ? await workflowContractInspection(run, node,
      currentReport?.current && !stale ? { ...currentReport.report, verdict: currentReport.verdict } : undefined,
      { revision: context.revision, baseGeneration: execution?.generation, baseMarker: repairAuthority.marker,
        catalogHash: protocol.base.catalogHash ?? undefined }, host.previews?.(), context.templateDataVersion, analysis) : undefined;
  const replicationProgress = await workflowReplicationProgress({ row, project, history, context, readAuthority, repairAuthority,
    analysis, projection: evidence, catalogHash: protocol.base.catalogHash ?? undefined }, node, stale);
  const matchesProgress = (id: string, action: "approve" | "rerun", operation: string) => {
    const next = replicationProgress?.next;
    return next?.action === action && replicationProgress?.nodeId === id && (next.input.operation ?? action) === operation;
  };
  let availableCommands = workflowAvailableCommands(run, caller, { stale,
    projectMode: project.summary.workflowMode, hasAttempt: !!execution?.attempt,
    waivableGate: currentReport?.findings.length ? currentReport.report.nodeId : undefined, reviewProjection: evidence,
    automaticReplicationApproval: (id, operation) => matchesProgress(id, "approve", operation),
    automaticReplicationRepair: (id, operation) => matchesProgress(id, "rerun", operation),
    layoutRepair: id => layoutRepair(id).target !== undefined,
    layoutRestart: id => workflowPlanningRestartAllowed(row, id, repairAuthority, analysis) }, analysis);
  const commandFor = (id: string | undefined, action: "approve" | "rerun") =>
    availableCommands.find(command => command.nodeId === id && command.action === action);
  let failedRetry = node && workflowFailedReplicationRetry(run, node, analysis) ? commandFor(node, "rerun") : undefined;
  if (failedRetry) {
    try {
      await requireReplicationRetryBindings(row, failedRetry.nodeId, project.generation, readAuthority, analysis);
    } catch {
      availableCommands = availableCommands.filter(command => command !== failedRetry);
      failedRetry = undefined;
    }
  }
  const offersCommand = (id: string | undefined, action: "approve" | "rerun") => !!commandFor(id, action);
  const contractFor = async (id: string, projection = evidence) => {
    const asset = workflowIsReference(run, id, analysis) ? (await readAuthority()).assets[0] : undefined;
    const repair = workflowRunConfig(run, id, "review", analysis) ? layoutRepair(id) : undefined;
    const reconcile = stale && id === node && workflowCanReconcileLayout(run, id, analysis);
    const buildScope = await contractBuildScope(snapshot, id, stale);
    const contract = workflowNodeContract(id, run, () => repairAuthority.scene, { start: context.writeRange?.min, asset,
      projection, repair, analysis, reviewGuidance, offersCommand, reconcileLayout: reconcile, buildScope,
      baseline: { marker: repairAuthority.marker, generation: project.generation, catalogHash } });
    if (failedRetry?.nodeId === id) return { ...contract, rerun: { required: [], exampleInput: {} } };
    if (replicationProgress?.nodeId !== id) return contract;
    const { next, reason } = replicationProgress;
    return { ...contract, ...(reason && { hint: reason.message }),
      ...(next?.action === "rerun" && { rerun: { required: [], exampleInput: next.input } }),
      ...(next?.action === "configure" && { required: [], exampleInput: next.input }) };
  };
  const nodeContract = node ? await contractFor(node) : null;
  const replicationStop = replicationStopReason(replicationProgress);
  const stopReason = replicationStop ?? facts.progress.stopReason;
  const status = replicationStop && replicationProgress?.gate !== "G0" ? "waiting_for_user" : facts.status;
  const { id: projectId, generation: revision } = project;
  const guards = { projectId, revision, contextRevision: context.contextRevision };
  const graphFingerprint = await workflowDigest(analysis.graph);
  const candidateId = candidateIdAt(project, history, row);
  const next = { currentInstance: node, graphFingerprint, candidateId, availableCommands, nodeContract };
  return { ...facts, history, protocol, next, contractFor, replicationProgress, stopReason, status, guards };
}

export async function readWorkflowSnapshot(snapshot: Snapshot, projectionNodeId?: string,
  extra?: WorkflowWriteProjection) {
  const facts = await currentWorkflowFacts(snapshot, projectionNodeId);
  const { row, context, project, caller } = snapshot;
  const { currentInstance: node, analysis, history, protocol, next, replicationProgress, stopReason, status, guards } = facts;
  const { nodeContract } = next;
  const result = summarizeWorkflow(row, project.generation, history, context.contextRevision, undefined, undefined,
    projectionNodeId, analysis, context, facts, protocol);
  const selected = projectionNodeId && protocol.projectionStatus === "current" ? projectionNodeId : undefined;
  const projectionContract = selected && (selected === node ? nodeContract : await facts.contractFor(selected, protocol));
  const states = result.run!.nodes;
  const nodes = Object.fromEntries(Object.keys(states).map(id => {
    const instance = analysis.instance(id);
    return [id, { ...states[id], typeId: instance.typeId, label: workflowInstanceLabel(instance), config: instance.config,
      ...(id === node && { contract: nodeContract }) }];
  }));
  const bindings = row.guidanceBindings;
  const guidance = caller === "provider" && node && bindings && Object.hasOwn(bindings, node) ? { guidanceBinding: bindings[node] } : {};
  const rich = { ...result, ...guidance, status, guards, ...(stopReason && { stopReason }), ...stepDiagnostics(facts, row.run.runVersion, extra),
    mode: project.summary.workflowMode ?? "free",
    run: { ...result.run!, ...next, nodes, ...(replicationProgress && { replicationProgress }),
      ...(projectionContract && { projectionContract }) } };
  return workflowProtocolResponse(rich, projectionNodeId);
}

function stepDiagnostics(facts: Awaited<ReturnType<typeof currentWorkflowFacts>>, runVersion: number, projection?: WorkflowWriteProjection) {
  const { inputError, error, step, storageFailure } = projection ?? {};
  if (storageFailure) return { stopReason: workflowStorageStopReason(storageFailure, runVersion) };
  const problem = error ?? inputError;
  if (!problem || !step) return;
  const { next: { nodeContract, availableCommands, currentInstance }, stopReason } = facts;
  // A nextGate receipt can include a refusal from a child that never started.
  const target = problem.nodeId ? { ...step, nodeId: problem.nodeId, action: "execute" as const, input: {} } : step;
  const { action, nodeId } = target;
  const exampleInput = workflowErrorExample(nodeContract, action, nodeId, problem.exampleInput);
  const pendingHumanApproval = nodeId === currentInstance && facts.status === "waiting_for_user" && nodeContract?.approve?.requiresHuman === true;
  const failed = !error && facts.currentState?.status === "failed";
  const guidance = workflowStepRecovery(problem, target, { runVersion, availableCommands, currentInstance, stopReason, pendingHumanApproval }, failed);
  const key = error ? "error" : "inputError";
  return { [key]: { ...problem, exampleInput, recovery: guidance.recovery }, ...(guidance.stopReason && { stopReason: guidance.stopReason }) };
}

function workflowErrorExample(contract: Awaited<ReturnType<typeof currentWorkflowFacts>>["next"]["nodeContract"],
  action: WorkflowStep["action"], nodeId: string, exampleInput: unknown) {
  if (exampleInput !== undefined || contract?.nodeId !== nodeId) return exampleInput;
  if (action === "approve" || action === "rerun") return contract[action]?.exampleInput;
  if (action === contract.action) return contract.exampleInput;
}

type Delta = ReturnType<typeof workflowCompactDelta>;

async function compactReview(snapshot: Snapshot, facts: Awaited<ReturnType<typeof currentWorkflowFacts>>, delta?: Delta) {
  if (facts.stale) return;
  const { row, readAuthority } = snapshot;
  const { run } = row, { currentInstance: node, currentReport, history } = facts;
  const review = currentReport?.current ? currentReport :
    delta?.changedArtifactNodeIds?.map(id => workflowReportFacts(row, id, history, facts)).find(report => report?.current);
  const pending = facts.currentState?.status === "awaiting_review";
  let evidence;
  if (pending && run.preset === "replication" && workflowHumanApproval(run)) {
    const stages = replicationStages(run);
    const stage = node === stages.layout ? "G1" : node === stages.review && review?.report.nodeId === node ? "Check-2" : undefined;
    if (stage) {
      const authority = await readAuthority();
      try { evidence = await replicationCompactEvidence(authority, stage); }
      catch (error) { if (!(error instanceof TypeError)) throw error; }
    }
  }
  if (evidence?.stage === "G1") return { nodeId: node, issues: [], issueCount: 0, viewIds: [], ...evidence };
  if (!review) return;
  const report = workflowCompactReview(review.report, review.findings, review.verdict);
  const shellConflictDiff = compactShellDifference(facts, report.nodeId);
  return { ...report, ...evidence, ...(shellConflictDiff && { shellConflictDiff }) };
}

function compactShellDifference(facts: Awaited<ReturnType<typeof currentWorkflowFacts>>, reportNode: string) {
  const { currentInstance, next, protocol } = facts;
  if (currentInstance !== reportNode || !next.nodeContract?.shellReview) return;
  const diff = protocol.candidate?.shellConflictDiff;
  if (!diff || diff.diffDigest !== protocol.review?.shellConflictDiff?.diffDigest) return;
  return { baseMarker: diff.baseMarker, baseGeneration: diff.baseGeneration, diffDigest: diff.diffDigest,
    cellCount: diff.cells.length, clusterCount: diff.clusters.length,
    samples: diff.clusters.slice(0, 3).map(({ sampleCoord, cellCount }) => ({ position: sampleCoord, cellCount })),
    details: { tool: "workflow.get" } };
}

export type WorkflowWriteProjection = { step?: WorkflowStep; origin?: WorkflowDeltaOrigin; inputError?: WorkflowStepError; error?: WorkflowStepError;
  receipt?: EditReceipt; storageFailure?: WorkflowStorageFailure };

export async function workflowWriteSnapshot(snapshot: Snapshot, compact: boolean, projection: WorkflowWriteProjection = {}) {
  const result = compact ? await readCompactWorkflowSnapshot(snapshot, projection) : await readWorkflowSnapshot(snapshot, undefined, projection);
  // The project transaction stores JSON. Deliver the same value on the first write and on cold replay.
  return JSON.parse(JSON.stringify(result)) as Record<string, unknown>;
}

export async function workflowStepRefusal(snapshot: Snapshot, compact: boolean, step: WorkflowStep,
  error: unknown, verify: () => Promise<void>, hasClaim = false) {
  if (!(error instanceof WorkflowInputError) || hasClaim || step.caller === "user") throw error;
  const result = await workflowWriteSnapshot(snapshot, compact, { step, ...error.response() });
  await verify();
  return result;
}

export async function readCompactWorkflowSnapshot(snapshot: Snapshot, commit: WorkflowWriteProjection = {}) {
  const facts = await currentWorkflowFacts(snapshot);
  const { row, context, project } = snapshot;
  const { run } = row;
  const { analysis, stale, currentInstance: node, currentState, status, next } = facts;
  const { step, origin, inputError, storageFailure } = commit;
  const delta = await snapshotDelta();
  async function snapshotDelta() {
    if (!step || !origin) return;
    return workflowCompactDelta(step, origin, await workflowDeltaOrigin(row, stale, analysis), id => {
      const { status, attempt } = workflowDisplayNodeState(row, id, node, stale, analysis);
      return { id, status, attempt };
    });
  }
  const review = await compactReview(snapshot, facts, delta);
  const failure = compactFailure(status, currentState?.error, inputError ?? storageFailure);
  const stopReason = facts.stopReason ?? failure;
  return workflowCompactDto(project.id, project.generation, context.contextRevision, status, {
    ...next, runId: run.runId, runVersion: run.runVersion,
    current: node && currentState ? { instance: analysis.instance(node), state: currentState } : null,
  }, { ...(delta && { delta }), ...(review && { review }), ...(stopReason && { stopReason }),
    ...stepDiagnostics(facts, run.runVersion, commit) },
  projectedReceipt(commit.receipt, project.generation, run.runId), step?.nodeId);
}

function compactFailure(status: string, message?: string, inputError?: object) {
  if (!inputError && status === "failed" && message) return { message };
}

function projectedReceipt(receipt: EditReceipt | undefined, generation: number, runId: string) {
  return receipt && { ...receipt, after: generation, resultRef: runId, changed: 0 };
}
