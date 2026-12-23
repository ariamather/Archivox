import { workflowArtifactWith } from "../../../packages/core/src/workflowRunArtifacts.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";
import { optionalFields } from "../../../packages/core/src/workflowGeometry.ts";
import { type SceneHistory, type SceneOverlay } from "../../../packages/core/src/index.ts";
import { buildProjectBounds } from "../../../packages/agent-tools/src/build-edit.ts";
import { workflowCatalogFingerprint } from "@voxel/workflow-kernel/workflowPalette";
import { workflowHumanApproval, workflowRunScope,
  type WorkflowCommand, type WorkflowCommitNode, type WorkflowNodeId } from "../../../packages/core/src/workflow.ts";
import { readWorkflowGraph, workflowInstanceFor, workflowShellSource } from "../../../packages/core/src/workflowGraph.ts";
import { withBuildContext, type BuildContext } from "./buildContext.ts";
import { ProjectConflictError, ProjectOperationReuseError, ProjectWriteUnconfirmedError } from "./projectWriteSet.ts";
import { fields, integer, string, strings } from "./workflowArtifacts.ts";
import { WorkflowInputError, WorkflowStorageError, workflowInputErrorDetails } from "./workflowEndpoint.ts";
import { workflowConstructionBaseline } from "./workflowConstructionBaseline.ts";
import { executeWorkflowNode, exteriorProgramJob, getCandidate, validateAuthoredInput } from "./workflowExecution.ts";
import { commitWorkflowExecution, type WorkflowExecutionWriteScope } from "./projectStore/workflowWrites.ts";
import {
  executionReceipt, verifyWorkflowHost, workflowConflict, workflowMarker, type ExecutionRow,
  type PersistentWorkflowHost, type ExecutionReceipt, type WorkflowAttempt, type WorkflowProject,
} from "./workflowExecutionStorage.ts";
import { recordWorkflowGuidance } from "./workflowGuidanceBinding.ts";
import { reduceWorkflowRun, requireShellApproval, workflowRollbackNodes,
  type WorkflowRunCommand, type WorkflowTransitionContext } from "./workflowRunState.ts";
import { prepareWorkflowDomainCommand } from "./workflowReplicationPolicy.ts";
import { lockedReference, requireFrozenReplicationLayout } from "./workflowReplicationPolicyAuthority.ts";
import type { WorkflowDispatchedCommand, WorkflowDomainCommand, WorkflowStep } from "./workflowCommandDispatcher.ts";
import { buildUsesPlot, workflowCandidateSource, workflowFailedReplicationRetry, workflowInstanceInRun, workflowRunConfig, workflowRunEdges, workflowShellReview } from "./workflowRunGraph.ts";
import { requireFailedReplicationRetryBase } from "./workflowReplicationRunPolicy.ts";
import { workflowReviewBuildRoute } from "./workflowServiceRouting.ts";
import { assertWorkflowPlanningRestart, requireWorkflowLayoutRepair, workflowRepairAuthority, type WorkflowRepairAuthority } from "./workflowLayoutRepairPolicy.ts";
import { mergeScope, workflowAffectedNodes } from "./workflowRunInvalidation.ts";
import { verifyReplicationReviewCandidate } from "./workflowReplicationServiceView.ts";
import { replicationReinspectionReason } from "./workflowReplicationProgress.ts";
import { requireReplicationRepairPartScope } from "./workflowReplicationAutomaticRepair.ts";
import { pendingInspection } from "./workflowRunReview.ts";
import { assertFreePlotScope } from "./workflowFreePlot.ts";
import { workflowNodeContract } from "./workflowNodeContract.ts";
import { SceneToolCapacityError } from "./sceneToolRead.ts";
import { boundedWorkflowMessage } from "./workflowStepRecovery.ts";
import type { ReplicationAuthority } from "./workflowReplicationContract.ts";
import { projectWorkflowReviewHistory, type WorkflowHistoryRead } from "./workflowHistoryRead.ts";
import { author, validateReviewApprovalFields, currentInspection, inspectionResourcesMatch, prepareApproval, prepareAutomaticLayoutApproval,
  readVerdict, rollbackScene, stageLayoutApproval,
  stageWorkflowScene, type copyExecution, type PreparedStep, type StageStep } from "./workflowServiceScene.ts";

type Execution = ReturnType<typeof copyExecution>;
type BaseCommand = Pick<WorkflowRunCommand, "opId" | "expectedRunVersion" | "nodeId">;
type StepResult = Record<string, unknown>;
type ReviewStage = StageStep & { action: "approve" | "rerun" | "rollback" };

export interface WorkflowStepContext {
  host: PersistentWorkflowHost;
  context: BuildContext;
  history: SceneHistory;
  overlay: SceneOverlay;
  project: WorkflowProject;
  previous: ExecutionRow;
  row: ExecutionRow;
  analysis?: WorkflowGraphAnalysis;
  step: WorkflowStep;
  base: BaseCommand;
  execution: Execution;
  marker: string;
  signal?: AbortSignal;
  readHistory: WorkflowHistoryRead;
  currentAttempt?: WorkflowAttempt;
  replication: boolean;
  interior: boolean;
  stale: boolean;
  suffix: boolean;
  authority: () => Promise<ReplicationAuthority>;
  repairAuthority?: WorkflowRepairAuthority;
  strictShell: () => Promise<string>;
  preflight: (error: unknown) => Promise<StepResult>;
  finish: (from: ExecutionRow, prepared: PreparedStep, execution: Execution, signal?: AbortSignal) => Promise<StepResult>;
  abortAttempt: (operation: string) => void;
}

export interface WorkflowExecuteContext extends WorkflowStepContext {
  approvedShellMarker?: string;
  transition: WorkflowTransitionContext;
  operation: string;
  digest: string;
  startId: string;
  resume: boolean;
  getStartOrigin?: () => Promise<ExecutionReceipt["start"]>;
  replayFinal: () => Promise<StepResult | undefined>;
  replayFinalAfterConflict: () => Promise<StepResult>;
  verify: () => void;
  scope: WorkflowExecutionWriteScope;
  readClaim: () => Promise<ExecutionRow | undefined>;
}

export async function requireReplicationRetryBindings(row: ExecutionRow, nodeId: WorkflowNodeId, generation: number,
  authority: () => Promise<ReplicationAuthority>, analysis?: WorkflowGraphAnalysis) {
  requireFailedReplicationRetryBase(row, nodeId, generation, analysis);
  const bindings = await authority();
  if (["build", "review"].includes(workflowInstanceInRun(row.run, nodeId, analysis).typeId)) {
    await requireFrozenReplicationLayout(bindings);
  } else await lockedReference(bindings);
}

function configured(input: Record<string, unknown>) {
  fields(input, ["breakpoint", "engine", "maxRetries", "graph", "inspection"]);
  const { graph: proposal, ...config } = input;
  const graph = proposal === undefined ? undefined : readWorkflowGraph(proposal);
  return { config: config as WorkflowCommand["config"], graph };
}

export async function applyDomainCommand(env: WorkflowStepContext, name: WorkflowDomainCommand) {
  const { host, context, overlay, project, history, row, previous, step, base, marker, execution, signal,
    currentAttempt, authority, finish } = env;
  const { nodeId } = step;
  if (currentAttempt) throw new Error("Settle the running workflow attempt before changing workflow review.");
  if (replicationReview(row, nodeId) && row.run.nodes[nodeId].status === "awaiting_review") {
    verifyReplicationReviewCandidate(row, project, history);
    if (!workflowHumanApproval(row.run) && name === "repair" && Object.hasOwn(step.input, "rule")) {
      const reason = await currentReplicationInspectionIssue(env, nodeId);
      if (reason) throw new Error(reason.message);
    }
  }
  const review = await authority();
  const { run, approvalActor, repairPartIds, transition: decision } = await prepareWorkflowDomainCommand(review, step, name).catch(error => {
    if (name === "reference" && error instanceof TypeError) {
      const { exampleInput } = workflowNodeContract(nodeId, row.run, () => history.workflowState(), { asset: review.assets[0] });
      throw new WorkflowInputError("input." + error.message, exampleInput);
    }
    throw error;
  });
  const reference = name === "reference" || name === "G0" ? workflowArtifactWith(run, nodeId, "reference") : undefined;
  const domain = { replication: run.replication, checkReceipts: run.checkReceipts, reference, approvalActor };
  const automatic = approvalActor?.kind === "system";
  const command = { ...base, operation: name };
  if (!decision) {
    const action = name === "reference" ? "configure" : name === "G0" ? "approve" : "update";
    return finish(previous, { domain, command: { ...command, action } }, execution, signal);
  }
  if ("repair" in decision) {
    const { repair } = decision;
    if ("rule" in repair) {
      if (repairPartIds && !workflowHumanApproval(run)) {
        const { candidate } = pendingInspection(row.run, nodeId, project.generation, env.analysis);
        requireReplicationRepairPartScope(candidate, repairPartIds, env.repairAuthority?.scope);
      }
      return finish(previous, { domain, command: { ...command, action: "rerun" }, replicationRepairRule: repair.rule }, execution, signal);
    }
    return finish(previous, { domain, command: { ...command, action: "rerun", ...repair } }, execution, signal);
  }
  const scope = withBuildContext(context, { size: review.size, projectBounds: buildProjectBounds(review.size),
    expandable: project.summary.expandable });
  const approval = { ...command, action: "approve" } as const;
  if (decision.gate === "G1") {
    if (automatic) {
      const prepared = prepareAutomaticLayoutApproval(scope, overlay, previous, { ...step, input: {} }, approval, marker);
      return finish(previous, { ...prepared, domain,
        replicationApproval: { gate: "G1", size: prepared.layoutApproval!.size } }, execution, signal);
    }
    const draft = workflowArtifactWith(previous.run, nodeId, "macro");
    if (!draft?.requiredBounds) throw new Error("The current layout draft is missing.");
    const { patch, layoutApproval } = stageLayoutApproval(scope, overlay, marker, { ...draft, requiredBounds: draft.requiredBounds },
      decision.confirmExpansion, "Workflow G1");
    return finish(previous, { domain, command: approval, patch, layoutApproval,
      replicationApproval: { gate: "G1", size: layoutApproval.size } }, execution, signal);
  }
  if (!replicationReview(row, nodeId)) throw new Error("G2 requires an exterior review gate.");
  const input = automatic ? { candidateId: run.replication?.acceptance?.candidateId } : {};
  const prepared = await prepareApproval(host, scope, overlay, { ...previous, run }, { ...step, nodeId, input },
    approval, marker, workflowRunScope(run), automatic ? "structural" : undefined);
  const candidateId = prepared.acceptance?.candidateId;
  const hashes = run.replication?.evidence?.receipt.hashes;
  if (!candidateId || !hashes) throw new Error("G2 requires the current candidate and evidence receipt.");
  return finish(previous, { ...prepared, domain, replicationApproval: { gate: "G2", candidateId, hashes } }, execution, signal);
}

function replicationReview(row: ExecutionRow, id: WorkflowStep["nodeId"]): id is WorkflowCommitNode {
  return workflowRunConfig(row.run, id, "review")?.lock === "shell";
}

export async function applyShellDecision(env: WorkflowStepContext, name: Extract<WorkflowDispatchedCommand, { kind: "shell" }>["name"]) {
  const { host, context, overlay, row, step, base, execution, signal, currentAttempt, finish } = env;
  const { input, nodeId } = step;
  fields(input, ["operation", "candidateId", "baseMarker", "baseGeneration", "diffDigest"]);
  const shellDecision = { candidateId: string(input.candidateId, "input.candidateId"),
    baseMarker: string(input.baseMarker, "input.baseMarker"), baseGeneration: integer(input.baseGeneration, "input.baseGeneration"),
    diffDigest: string(input.diffDigest, "input.diffDigest"), opId: step.opId };
  if (currentAttempt) throw workflowConflict();
  if (!workflowRunConfig(row.run, nodeId, "review")) throw workflowConflict();
  const { candidate } = await currentInspection(host, context, overlay, row, nodeId, shellDecision.candidateId);
  if (name === "rejectShellDiff" && candidate.shellConflictDiff) {
    const { clusters, cells } = candidate.shellConflictDiff;
    const samples = clusters.slice(0, 8).map(({ sampleCoord: p, cellCount }) => `(${p.x},${p.y},${p.z}) · ${cellCount} 格`);
    execution.feedback[candidate.nodeId] = `请返修选中的部件，绕开外壳并保留原方块及实体数据。共 ${clusters.length} 处、${cells.length} 格。定位：${samples.join("，")}`;
  }
  return finish(row, { command: { ...base, opId: step.opId, action: "update", operation: name }, shellDecision }, execution, signal);
}

export async function applyInspectionWaiver(env: WorkflowStepContext, stage: StageStep, stageBase: BaseCommand) {
  const { host, context, overlay, row, execution, signal, currentAttempt, replication, finish } = env;
  const { input, nodeId } = stage;
  fields(input, ["candidateId", "findingId", "reason"]);
  if (currentAttempt || !workflowRunConfig(row.run, nodeId, "review")) throw new Error("A pending inspection is required.");
  if (replication && !env.interior) throw new Error("Strict shell findings require the G2 review.");
  const inspectionWaiver = { candidateId: string(input.candidateId, "input.candidateId"),
    findingId: string(input.findingId, "input.findingId"), reason: string(input.reason, "input.reason", 1024),
    recordedAt: new Date().toISOString() };
  const { report } = await currentInspection(host, context, overlay, row, nodeId, inspectionWaiver.candidateId);
  if (!report.resourceFingerprint) throw new Error("Rerun inspection to bind the current resources before recording a waiver.");
  return finish(row, { command: { ...stageBase, action: "update", operation: "inspectionWaiver" }, inspectionWaiver }, execution, signal);
}

export async function applyExecute(env: WorkflowExecuteContext, stage: StageStep, stageBase: BaseCommand) {
  const { host, context, history, overlay, project, row, execution, marker, signal,
    preflight, finish, startId, digest, resume, getStartOrigin, operation, verify, replayFinal, replayFinalAfterConflict, scope } = env;
  const { nodeId, caller } = stage;
  let from = row;
  const executionInput = await authorizedExecutionInput(env, stage).catch(settleRevoked);
  let authored: Awaited<ReturnType<typeof validateAuthoredInput>> | undefined;
  if (!resume) {
    let started: ExecutionRow;
    try {
      ({ started, authored } = await prepareExecutionStart(env, stageBase, executionInput));
    } catch (error) {
      return preflight(error);
    }
    started.execution = { ...execution, attempt: { nodeId, operation, caller } };
    const receipt = executionReceipt(startId, digest, started.run);
    if (getStartOrigin) receipt.start = await getStartOrigin();
    await recordWorkflowGuidance(started, receipt, row, nodeId, undefined, scope);
    const committed = await commitWorkflowExecution(host, context, project, row, started,
      receipt, undefined, signal, false, undefined, undefined, false, scope).catch(settleRevoked);
    if (!committed) return replayFinalAfterConflict();
    from = started;
  }
  const command = { ...stageBase, expectedRunVersion: from.run.runVersion };
  async function failed(error: unknown, claimed = from) {
    overlay.discard();
    const prepared = failedExecution({ ...stageBase, expectedRunVersion: claimed.run.runVersion }, error, signal);
    const result = await finish(claimed, prepared, execution);
    verify();
    return result;
  }
  async function settleRevoked(error: unknown): Promise<never> {
    if (requestRevoked(verify)) {
      const claimed = await env.readClaim();
      if (claimed) await failed(error, claimed);
    }
    throw error;
  }
  let prepared: PreparedStep;
  try {
    verify();
    const { artifact, state } = await executeWorkflowNode(host, context, history, from.run, nodeId, executionInput, signal, authored);
    const patch = state && stageWorkflowScene(overlay, context, nodeId, marker, state, [], author(caller));
    prepared = { command: { ...command, action: "submit", artifact }, patch };
  } catch (error) {
    if (requestRevoked(verify)) return settleRevoked(error);
    if (isUncommittedWorkflowError(error)) throw error;
    return failed(error);
  }
  try {
    verify();
    return await finish(from, prepared, execution, signal);
  } catch (error) {
    if (requestRevoked(verify)) return settleRevoked(error);
    if (isUncommittedWorkflowError(error)) throw error;
    const committed = await replayFinal();
    if (committed) return committed;
    return failed(error);
  }
}

async function authorizedExecutionInput(env: WorkflowExecuteContext, stage: StageStep) {
  const { replication, authority, context, project, row, verify } = env;
  const { nodeId, input, caller } = stage;
  const instance = workflowInstanceFor(row.run.graph, nodeId);
  if (replication && instance.typeId === "brief") await lockedReference(await authority());
  verify();
  if (!Object.hasOwn(input, "previewId")) return input;
  if (instance.typeId !== "build" || instance.config.phase !== "exterior" ||
      !replication || project.summary.workflowMode !== "strict_replication" || !stage.owner) {
    throw new Error("A preview job requires the originating agent connection and an active strict exterior construction stage.");
  }
  fields(input, ["previewId", "partId", "guideId"]);
  const { readStrictProgramPreview } = await import("./agentEditCandidates.ts");
  const target = { partId: string(input.partId, "partId"), guideId: string(input.guideId, "guideId") };
  const draft = await readStrictProgramPreview(context, { owner: stage.owner, windowId: stage.windowId, caller },
    string(input.previewId, "previewId", 80), { runId: row.run.runId, nodeId, runVersion: stage.version }, target);
  verify();
  if (!draft) throw new Error("The program preview has expired or does not belong to this agent connection.");
  return exteriorProgramJob(row.run, nodeId, draft);
}

function requestRevoked(verify: () => void) {
  try { verify(); return false; }
  catch { return true; }
}

function failedExecution(base: BaseCommand, error: unknown, signal?: AbortSignal): PreparedStep {
  const message = error instanceof Error ? error.message : "Workflow attempt failed.";
  const command = { ...base, action: "fail" as const, error: boundedWorkflowMessage(message, 1024) };
  if (signal?.aborted || error instanceof DOMException && error.name === "AbortError") return { command };
  if (error instanceof WorkflowStorageError) return { command, storageFailure: error.failure };
  if (error instanceof SceneToolCapacityError) {
    const { tool, metric, actual, limit } = error;
    return { command, storageFailure: { code: "tool_capacity", message: boundedWorkflowMessage(message, 4096),
      details: { stage: "execution", store: "scene", tool, metric, actual, limit } } };
  }
  return { command, inputError: { code: "invalid_workflow_input", message: boundedWorkflowMessage(message, 4096),
    details: workflowInputErrorDetails(error) } };
}

async function prepareExecutionStart(env: WorkflowExecuteContext, base: BaseCommand, input: Record<string, unknown>) {
  const { row, transition, approvedShellMarker, analysis, context, history } = env;
  const { nodeId } = base;
  const started = await reduceWorkflowRun(row, { ...base, action: "start" }, { ...transition, approvedShellMarker }, analysis);
  try {
    verifyExecutionPlot(env, nodeId);
    return { started, authored: await validateAuthoredInput(nodeId, input, started.run, context, history) };
  } catch (error) {
    throw authoredInputError(error, row, nodeId, context, history, analysis);
  }
}

export function authoredInputError(error: unknown, row: ExecutionRow, nodeId: string, context: BuildContext,
  history: SceneHistory, analysis?: WorkflowGraphAnalysis) {
  if (isUncommittedWorkflowError(error) || error instanceof WorkflowStorageError) throw error;
  const { exampleInput } = workflowNodeContract(nodeId, row.run, () => history.workflowState(), { start: context.writeRange?.min,
    analysis, baseline: { marker: row.run.baseMarker, generation: context.revision } });
  return new WorkflowInputError(authoredInputMessage(error), exampleInput, workflowInputErrorDetails(error));
}

function authoredInputMessage(error: unknown) {
  const detail = error instanceof Error ? error.message : "Invalid workflow input";
  return /^(macro|interior)\b/u.test(detail) ? "input." + detail : detail;
}

function verifyExecutionPlot({ row, analysis, context }: WorkflowStepContext, nodeId: string) {
  if (buildUsesPlot(row.run, nodeId, analysis) || workflowRunConfig(row.run, nodeId, "layout", analysis)?.guides === "plot") {
    assertFreePlotScope(context);
  }
}

function isUncommittedWorkflowError(error: unknown) {
  return error instanceof ProjectConflictError || error instanceof ProjectOperationReuseError || isWorkflowOperationalError(error);
}

function isWorkflowOperationalError(error: unknown) {
  return error instanceof ProjectWriteUnconfirmedError || error instanceof DOMException && error.name !== "AbortError";
}

function readReviewActionInput(env: WorkflowStepContext, stage: ReviewStage, automatic = false) {
  const { input, action, nodeId, caller } = stage;
  try {
    let verdict: ReturnType<typeof readVerdict> | undefined;
    if (action === "approve") {
      validateReviewApprovalFields(input);
      if (automatic && !Object.hasOwn(input, "verdict")) {
        fields(input, ["candidateId"]);
      } else verdict = readVerdict(input, caller);
      if (automatic) string(input.candidateId, "input.candidateId");
    } else {
      fields(input, action === "rerun" ? ["partIds", "guideIds", "feedback"] : ["partIds", "feedback"]);
    }
    const options = optionalFields(input, "input", {
      candidateId: string, partIds: strings, guideIds: strings, feedback: (value, path) => string(value, path, 2048),
    });
    return { verdict, ...options };
  } catch (error) {
    if (!workflowRunConfig(env.row.run, nodeId, "review", env.analysis) || action === "rollback") throw error;
    const contract = workflowNodeContract(nodeId, env.row.run, () => env.history.workflowState(), { analysis: env.analysis });
    throw new WorkflowInputError(error instanceof Error ? error.message : "Invalid input", contract[action]?.exampleInput);
  }
}

export async function applyApprove(env: WorkflowStepContext, stage: ReviewStage, base: BaseCommand) {
  const { host, context, overlay, row, analysis, execution, marker, signal, finish } = env;
  if (env.replication && !env.interior) throw new Error("Replication approval requires a named workflow operation.");
  const automatic = !env.stale && !workflowHumanApproval(row.run);
  const command = { ...base, action: "approve" } as const;
  let basis: "structural" | "visual" | undefined;
  if (workflowRunConfig(row.run, stage.nodeId, "review", analysis)) {
    const parsed = readReviewActionInput(env, stage, automatic);
    if (parsed.verdict === "fail") {
      const producer = workflowCandidateSource(row.run, stage.nodeId, analysis);
      const candidate = producer && getCandidate(row.run, producer);
      if (row.run.nodes[stage.nodeId].status !== "awaiting_review" || !candidate ||
          parsed.candidateId !== undefined && parsed.candidateId !== candidate.candidateId) throw workflowConflict();
      if (automatic) await currentInspection(host, context, overlay, row, stage.nodeId, parsed.candidateId, true);
      return rerunStage(env, stage, base, parsed);
    }
    if (parsed.feedback !== undefined) execution.feedback[stage.nodeId] = parsed.feedback;
    if (automatic) basis = parsed.verdict === "pass" ? "visual" : "structural";
  } else if (automatic) {
    return finish(row, prepareAutomaticLayoutApproval(context, overlay, row, stage, command, marker), execution, signal);
  }
  const prepared = await prepareApproval(host, context, overlay, row, stage, command, marker, undefined, basis);
  return finish(row, prepared, execution, signal);
}

async function currentReplicationInspectionIssue(env: WorkflowStepContext, nodeId: WorkflowCommitNode) {
  const { host, context, row, project } = env;
  const { candidate, report } = pendingInspection(row.run, nodeId, project.generation, env.analysis);
  requireShellApproval(candidate, row.run);
  return replicationReinspectionReason(report, await inspectionResourcesMatch(host, context, row, nodeId, candidate, report));
}

async function rerunReplicationInspection(env: WorkflowStepContext, stage: ReviewStage, base: BaseCommand) {
  const { row, project, history, readHistory, execution, signal, finish } = env;
  fields(stage.input, []);
  const projected = await projectWorkflowReviewHistory(row, history, project.generation, readHistory, stage.nodeId);
  verifyReplicationReviewCandidate(row, project, projected);
  if (!await currentReplicationInspectionIssue(env, stage.nodeId)) {
    throw new Error("The current G2 report does not require same-candidate reinspection.");
  }
  await requireFrozenReplicationLayout(await env.authority());
  return finish(row, { command: { ...base, action: "rerun" }, replicationReinspection: true }, execution, signal);
}

export async function applyRerun(env: WorkflowStepContext, stage: ReviewStage, base: BaseCommand) {
  const { row, analysis, currentAttempt, stale, authority, project, finish, execution, signal, replication, interior } = env;
  if (!replication || interior) return rerunStage(env, stage, base, readReviewActionInput(env, stage));
  if (workflowFailedReplicationRetry(row.run, stage.nodeId, analysis)) {
    if (currentAttempt || stale) throw workflowConflict();
    fields(stage.input, []);
    await requireReplicationRetryBindings(row, stage.nodeId, project.generation, authority, analysis);
    return finish(row, { command: { ...base, action: "rerun" } }, execution, signal);
  }
  if (!workflowHumanApproval(row.run) && replicationReview(row, stage.nodeId)) {
    return rerunReplicationInspection(env, stage, base);
  }
  throw new Error("Replication repair requires a named workflow operation.");
}

export function applyRollback(env: WorkflowStepContext, stage: ReviewStage, base: BaseCommand) {
  if (stage.caller !== "user") throw new WorkflowInputError("Only the Studio user can roll back workflow history.", undefined, { reason: "human_gate", nodeId: stage.nodeId });
  if (env.replication && !env.interior && env.suffix) throw new Error("Roll back and disconnect the interior stages before rolling back the exterior.");
  const { partIds, feedback } = readReviewActionInput(env, stage);
  if (partIds) throw new Error("Select parts on a construction rerun.");
  recordFeedback(env.execution, stage.nodeId, feedback);
  return commitRestart(env, { ...base, nodeId: stage.nodeId, action: "rollback" });
}

export async function applyConfigure(env: WorkflowStepContext, stage: StageStep, stageBase: BaseCommand) {
  const { row, execution, signal, currentAttempt, replication, suffix, strictShell, finish } = env;
  const { input, caller } = stage;
  if (caller !== "user") throw new WorkflowInputError("Only the Studio user can configure workflow nodes.", undefined, { reason: "human_gate", nodeId: stage.nodeId });
  if (currentAttempt) throw new Error("Settle or rerun the active attempt before configuring the workflow.");
  const config = configured(input);
  const shellGate = workflowShellReview(row.run, env.analysis);
  const approvedShellMarker = replication && config.graph && shellGate &&
    row.run.nodes[shellGate].status === "succeeded" &&
    (suffix || workflowShellSource(config.graph)) ? await strictShell() : undefined;
  return finish(row, { command: { ...stageBase, action: "configure", ...config }, approvedShellMarker }, execution, signal);
}

async function rerunStage(env: WorkflowStepContext, stage: ReviewStage, stageBase: BaseCommand,
  { partIds, guideIds, feedback }: ReturnType<typeof readReviewActionInput>) {
  const { row, previous, repairAuthority, project, analysis, execution, signal, replication, stale, finish } = env;
  const { nodeId } = stage;
  if (guideIds !== undefined) {
    if (partIds !== undefined || replication) {
      throw new WorkflowInputError("Select guideIds for a free exterior layout rerun.", undefined,
        { reason: "invalid_part", path: "input.guideIds", nodeId });
    }
    const { target: layout } = requireWorkflowLayoutRepair(previous, nodeId, project.generation, repairAuthority, analysis);
    recordFeedback(execution, layout, feedback);
    return finish(row, { command: { ...stageBase, action: "rerun", guideIds } }, execution, signal);
  }
  const retryInspection = row.run.nodes[nodeId].status === "failed" && partIds === undefined && !stale;
  let target = nodeId;
  if (workflowRunConfig(row.run, nodeId, "review", analysis) && !retryInspection) {
    const route = workflowReviewBuildRoute(row.run, nodeId, analysis);
    if (route.issue !== undefined) throw new WorkflowInputError(route.issue, undefined, { reason: route.reason, nodeId });
    target = route.build;
  }
  if (partIds) await validatePartScope(env, target, partIds);
  assertWorkflowPlanningRestart(previous, target, repairAuthority, analysis);
  recordFeedback(execution, target, feedback);
  return commitRestart(env, { ...stageBase, nodeId: target, action: "rerun", partIds });
}

async function commitRestart(env: WorkflowStepContext, command: WorkflowRunCommand & { nodeId: WorkflowNodeId; action: "rollback" | "rerun" }) {
  const { currentAttempt, row, context, history, overlay, marker, step, abortAttempt, execution, signal, finish, host } = env;
  const target = command.nodeId;
  const rollback = command.action === "rollback";
  const affected = (rollback ? workflowRollbackNodes : workflowAffectedNodes)(row.run, target, env.analysis);
  if (currentAttempt && !affected.has(currentAttempt.nodeId) && currentAttempt.nodeId !== target) {
    throw new Error("Settle the current workflow attempt first.");
  }
  const scene = rollback ? await rollbackScene(context, history, overlay, row, target, marker, step.caller, env.readHistory,
    () => verifyWorkflowHost(host, context, signal), signal) : {};
  const result = await finish(row, { command, ...scene }, execution, signal);
  if (currentAttempt) abortAttempt(currentAttempt.operation);
  return result;
}

function recordFeedback(execution: Execution, nodeId: WorkflowNodeId, feedback?: string) {
  if (feedback !== undefined) execution.feedback[nodeId] = feedback;
  else delete execution.feedback[nodeId];
}

async function validatePartScope({ context, history, row, project, repairAuthority }: WorkflowStepContext, target: WorkflowNodeId, partIds: string[]) {
  const invalidPart = (message: string, partId?: string) =>
    new WorkflowInputError(message, undefined, { reason: "invalid_part", path: "input.partIds", nodeId: target, partId });
  const instance = workflowInstanceFor(row.run.graph, target);
  if (instance.typeId === "layout" && instance.config.scope === "interior") {
    const scene = repairAuthority?.scene ?? history.workflowState();
    const build = workflowRunEdges(row.run).find(edge => edge.from === target && edge.type === "INTERIOR_GUIDES")?.to;
    const prior = workflowArtifactWith(row.run, build, "candidate");
    const knownParts = new Set([...prior?.candidate.affectedPartIds ?? [],
      ...scene.interior?.guides.filter(guide => guide.kind === "room").map(guide => guide.guideId) ?? []]);
    const invalid = partIds.find(part => !knownParts.has(part));
    if (invalid !== undefined) throw invalidPart("Select rooms or parts from the current interior.", invalid);
    return;
  }
  if (instance.typeId !== "build") throw invalidPart("Select parts on a construction rerun.");
  const draft = workflowArtifactWith(row.run, target, "candidate")?.candidate;
  const invalid = partIds.find(part => !draft?.affectedPartIds.includes(part));
  if (!draft || invalid !== undefined) throw invalidPart("Select parts from the current candidate.", invalid);
  const restart = { ...row.run.nodes[target] };
  mergeScope(restart, partIds);
  if (!restart.stalePartIds) return;
  const catalogHash = instance.config.materials === "catalog" ? await workflowCatalogFingerprint(context.blockCatalog) : undefined;
  const { marker, generation } = repairAuthority ?? { marker: workflowMarker(history), generation: project.generation };
  const { repairError } = workflowConstructionBaseline(row.run, target, repairAuthority?.scene ?? history.workflowState(),
    { marker, generation, catalogHash }, restart.stalePartIds);
  if (repairError) throw invalidPart(repairError);
}
