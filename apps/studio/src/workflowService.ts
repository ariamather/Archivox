import { workflowReadSource } from "./workflowReadSource.ts";
import type { WorkflowSummaryHistory } from "./workflowArtifacts.ts";
import { importedShellBounds, newShellSource, verifyWorkflowBuildShell } from "./workflowExecutionInterior.ts";
import { SceneOverlay, type SceneHistory } from "../../../packages/core/src/index.ts";
import { freezeHistoryValue } from "../../../packages/core/src/historySteps.ts";
import { workflowHumanApproval, type WorkflowRun } from "../../../packages/core/src/workflow.ts";
import { isWorkflowInstance, workflowPolicyPreset, workflowShellSourceFor,
  readWorkflowGraph, workflowUsesPlot, type WorkflowGraph } from "../../../packages/core/src/workflowGraph.ts";
import { createTemplateGraph, defaultWorkflowTemplateFor, isFirstClassWorkflowTemplate,
  type FirstClassWorkflowTemplate } from "../../../packages/core/src/workflowTemplates.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { withBuildContext, type BuildContext } from "./buildContext.ts";
import { buildProjectBounds } from "../../../packages/agent-tools/src/build-edit.ts";
import { libraryStorage } from "./libraryStorage.ts";
import { confirmedProjectHistory, matchesSavedHead, ProjectConflictError, requireProjectCommit, sameProjectScene,
  type ConfirmedSceneWrite, type ProjectSceneBinding } from "./projectWriteSet.ts";
import { projectCommitDigest } from "./projectPersistenceProtocol.ts";
import { type ProjectLiveScope, checkProjectLiveScope, type WorkflowLiveWriteScope } from "./projectStore/scope.ts";
import {
  type WorkflowServiceRoute, type WorkflowToolAction, type WorkflowServiceActor, bindWorkflowFailure,
  bindWorkflowToolScope, requireWorkflowRoute, verifyWorkflowStart, workflowServiceActor,
  workflowSceneAuthority,
} from "./projectStore/workflowWrites.ts";
import { workflowReadScope } from "./workflowExecutionStorage.ts";
import { fields, integer, readWorkflowProtocolPage, record, string, summarizeCurrentWorkflow, workflowLayoutPage,
  workflowProjectionNode, workflowProtocolPage } from "./workflowArtifacts.ts";
import { materializeWorkflowBlocks } from "./workflowCandidateBatch.ts";
import { WorkflowInputError, WorkflowStorageError, type WorkflowAgentMutation, type WorkflowCaller, type WorkflowHost, type WorkflowToolName } from "./workflowEndpoint.ts";
import { workflowStorageRefusal } from "./workflowStepRecovery.ts";
import { recordWorkflowGuidance } from "./workflowGuidanceBinding.ts";
import {
  announceWorkflowUpdate, checkedWorkflowReceipt, executionReceipt, loadWorkflowProject,
  readWorkflowExecutionReceipt, readWorkflowExecutionState, verifyWorkflowHost, workflowConflict,
  workflowMarker, workflowCreationReceiptId, type ExecutionRow, type PersistentWorkflowHost,
  type WorkflowProject,
} from "./workflowExecutionStorage.ts";
import {
  commitWorkflowExecution, commitWorkflowRunCreation, workflowApprovalSize,
} from "./projectStore/workflowWrites.ts";
import { interiorShellRequired, newWorkflowRun, nextWorkflowVersion, reduceWorkflowRun,
  workflowDigest, type WorkflowReductionEffects, type WorkflowRunCommand, type WorkflowTransitionContext } from "./workflowRunState.ts";
import { workflowViewPosition, storableWorkflowImage, workflowReviews, workflowViewKey, workflowViewLimit } from "./workflowSavedViews.ts";
import { attachReplicationReference, commitActiveWorkflowMode, workflowGuards as guards } from "./workflowReplicationServiceStorage.ts";
import { readReplicationAuthority } from "./workflowReferenceStorage.ts";
import { invalidateReplicationState, replicationReviewPage } from "./workflowReplicationPolicy.ts";
import { executeReplicationUntilGate, workflowStepCompact, workflowStepDigest } from "./workflowReplicationServiceExecution.ts";
import { dispatchWorkflowCommand, projectWorkflowCommand, workflowStepActions,
  type WorkflowStep } from "./workflowCommandDispatcher.ts";
import { analyzeWorkflowRunGraph } from "../../../packages/core/src/workflowRunProjection.ts";
import { buildUsesPlot, workflowCandidateSource, workflowInstanceState, workflowInteriorRouting, workflowIsInterior, workflowNeedsApprovedShell, workflowRunConfig, workflowShellReview } from "./workflowRunGraph.ts";
import { requireCommittedReplicationShell } from "./workflowServiceCommands.ts";
import { replicationToolView, verifyReplicationReviewCandidate, type WorkflowServiceHost } from "./workflowReplicationServiceView.ts";
import { assessWorkflowScene } from "./workflowSceneAssessment.ts";
import { workflowBuildPlot, workflowUsesFreePlot } from "./workflowBuildScope.ts";
import { workflowAffectedNodes, workflowRollbackNodes } from "./workflowRunInvalidation.ts";
import { assertFreePlotScope, freePlotCreationIssue } from "./workflowFreePlot.ts";
import { copyExecution, type PreparedStep } from "./workflowServiceScene.ts";
import { captureWorkflowUnitCandidates } from "./workflowUnitCandidates.ts";
import { applyApprove, applyConfigure, applyDomainCommand, applyExecute, applyInspectionWaiver, applyRerun, applyRollback, applyShellDecision,
  type WorkflowStepContext } from "./workflowServiceActions.ts";
import { workflowCanReconcileLayout } from "./workflowServiceRouting.ts";
import { isWorkflowCaller } from "./workflowApprovalAuthority.ts";
import { workflowRepairAuthority } from "./workflowLayoutRepairPolicy.ts";
import { readReferencePayload } from "./projectStore/assets.ts";
import { workflowAgentReceipt } from "./workflowAgentReceipt.ts";
import { workflowCompactDto, type WorkflowDeltaOrigin } from "./workflowCompactDto.ts";
import { workflowDeltaOrigin } from "./workflowDeltaOrigin.ts";
import { readCompactWorkflowSnapshot, readWorkflowSnapshot, workflowStepRefusal, workflowWriteSnapshot, type WorkflowWriteProjection } from "./workflowServiceSnapshot.ts";
import { readForTool, readToolBase, sceneToolBudget } from "./sceneToolRead.ts";
import { projectWorkflowReviewHistory, readWorkflowHistoryScene, workflowHistoryRead } from "./workflowHistoryRead.ts";

type RequestedStep = WorkflowStep & { compact: boolean };

function readCompact(args: Record<string, unknown>) {
  if (Object.hasOwn(args, "compact") && typeof args.compact !== "boolean") throw new TypeError("compact must be a boolean.");
  return args.compact === true;
}

function readStepCompact(args: Record<string, unknown>, caller: WorkflowCaller) {
  readCompact(args);
  return workflowStepCompact(caller, args);
}

function workflowWriteContext(context: BuildContext, generation: number) {
  // Publishing a new project generation advances a live collaboration inbox's context revision.
  return context.live && generation !== context.revision
    ? withBuildContext(context, { contextRevision: context.contextRevision + 1 }) : context;
}

const reviewHandlers = { approve: applyApprove, rerun: applyRerun, rollback: applyRollback };

function assertGuards(context: BuildContext, args: Record<string, unknown>) {
  if (string(args.expectedProjectId, "expectedProjectId") !== context.projectId ||
      integer(args.expectedRevision, "expectedRevision") !== context.revision ||
      integer(args.expectedContextRevision, "expectedContextRevision") !== context.contextRevision) throw workflowConflict();
}

function readWorkflowStep(args: Record<string, unknown>, caller: WorkflowCaller, owner?: string, windowId?: string): RequestedStep {
  fields(args, [...guards, "runId", "expectedRunVersion", "opId", "nodeId", "action", "input", "compact"], "arguments");
  const { nodeId } = args, action = args.action as WorkflowStep["action"];
  if (!isWorkflowInstance(nodeId) || !workflowStepActions.includes(action)) throw new Error("Unknown workflow node or action.");
  return { nodeId, action, runId: string(args.runId, "runId"), version: integer(args.expectedRunVersion, "expectedRunVersion"),
    opId: string(args.opId, "opId", 128), input: args.input === undefined ? {} : record(args.input, "Workflow input"), caller, owner, windowId, compact: readStepCompact(args, caller) };
}

async function activeHistory(project: WorkflowProject, context: BuildContext & ProjectSceneBinding, scope: ProjectLiveScope) {
  if (project.generation !== context.revision || project.cursor !== context.timeline.position) throw workflowConflict(project);
  const history = await confirmedProjectHistory(project, context.projectScene, scope);
  return history;
}

async function verifyWorkflowSnapshot(project: WorkflowProject, row: ExecutionRow, scope: ProjectLiveScope) {
  const current = await readWorkflowExecutionState(project.id, scope);
  checkProjectLiveScope(scope);
  if (!matchesSavedHead(current.project, project) || !current.run || current.run.archived ||
      current.run.run.runId !== row.run.runId || current.run.run.runVersion !== row.run.runVersion) {
    throw workflowConflict(current.project);
  }
}

function isStale(row: ExecutionRow, project: WorkflowProject, history: WorkflowSummaryHistory) {
  return row.run.baseMarker !== workflowMarker(history) ||
    row.execution !== undefined && row.execution.generation !== project.generation;
}

function isCurrentReadRun(row: ExecutionRow | undefined, project: WorkflowProject, history: WorkflowSummaryHistory): row is ExecutionRow {
  return !!row && !row.archived && !isStale(row, project, history);
}

function requestedGraph(input: unknown, strict: boolean): { graph: WorkflowGraph; template?: FirstClassWorkflowTemplate } | undefined {
  if (input === undefined) return;
  const proposal = record(input, "graph");
  if (Object.hasOwn(proposal, "template")) {
    const { template } = proposal;
    if (!isFirstClassWorkflowTemplate(template)) throw new TypeError("graph.template: Unknown workflow template.");
    fields(proposal, ["template"], "graph");
    return { graph: createTemplateGraph(template, { strict }), template };
  }
  fields(proposal, ["instances", "edges"], "graph");
  if (!Object.hasOwn(proposal, "instances")) throw new TypeError("graph.instances: Supply explicit workflow instances.");
  return { graph: readWorkflowGraph(proposal) };
}

function assertActiveGraph(row: ExecutionRow, proposal: ReturnType<typeof requestedGraph>, humanApproval: unknown) {
  if (proposal && !sameWorkflowValue(row.run.graph, proposal.graph)) {
    throw new Error("Project already has an active workflow with a different graph.");
  }
  if (humanApproval !== undefined && workflowHumanApproval(row.run) !== humanApproval) {
    throw new Error("Project already has an active workflow with a different humanApproval policy.");
  }
}

function assertPlotCreation(graph: WorkflowGraph, context: BuildContext, history: SceneHistory) {
  if (!workflowUsesFreePlot(graph)) return;
  const issue = freePlotCreationIssue(context, history);
  if (issue) throw new Error(issue);
}

function creationWinner(project: WorkflowProject, next: ExecutionRow, history: SceneHistory,
  saved: Awaited<ReturnType<typeof readWorkflowExecutionState>>) {
  const { project: head, run } = saved;
  if (!head || head.summary.archived || !run || run.archived || run.run.projectId !== head.id ||
      run.run.runVersion !== next.run.runVersion || run.run.preset !== next.run.preset ||
      !sameWorkflowValue(run.run.graph, next.run.graph) || isStale(run, head, history) || !sameProjectScene(head, project)) return;
  const beforeMode = project.summary.workflowMode ?? "free";
  const afterMode = next.run.preset === "replication" ? "strict_replication" : beforeMode;
  if ((head.summary.workflowMode ?? "free") === afterMode && head.summary.title === project.summary.title &&
      head.generation === project.generation + Number(afterMode !== beforeMode)) return { head, run };
}

function isOpeningRace(error: unknown) {
  return error instanceof ProjectConflictError || error instanceof Error &&
    ["Studio project operation: confirmed head changed", "Studio project operation: active workflow slot changed"].includes(error.message);
}

async function createRun(host: PersistentWorkflowHost, context: BuildContext, action: WorkflowToolAction,
  actor: WorkflowServiceActor, route: WorkflowServiceRoute, mutation?: WorkflowAgentMutation) {
  const { args } = action, { caller } = actor;
  const scope = bindWorkflowToolScope(route, actor);
  fields(args, [...guards, "graph", "humanApproval"], "arguments");
  const { humanApproval } = args;
  if (Object.hasOwn(args, "humanApproval") && typeof humanApproval !== "boolean") {
    throw new TypeError("humanApproval must be a boolean.");
  }
  const id = context.projectId;
  const replayOpening = async (runId: string) => {
    const receiptId = workflowCreationReceiptId(id, runId);
    const receipt = await readWorkflowExecutionReceipt(id, receiptId, await projectCommitDigest(receiptId), scope, scope.agent);
    if (receipt && receipt.run.runId !== runId) throw workflowConflict();
    return receipt?.result;
  };
  if (mutation) {
    const replay = await replayOpening(mutation.key);
    if (replay) return replay;
  }
  assertGuards(context, args);
  const saved = await readWorkflowExecutionState(id, scope);
  const project = loadWorkflowProject(saved, id), history = await activeHistory(project, context, scope);
  if (!matchesSavedHead(project, route.scene.head)) throw workflowConflict(project);
  const previous = saved.run;
  const strict = project.summary.workflowMode === "strict_replication";
  const proposal = requestedGraph(args.graph, strict);
  const verify = () => checkProjectLiveScope(scope);
  const projectReceipt = mutation?.operation.receipt;
  const projectSnapshot = (row: ExecutionRow, head: WorkflowProject, persisted: boolean) => workflowWriteSnapshot({
    host, context: workflowWriteContext(context, head.generation), project: head, history, geometry: history, row, caller,
    readHistory: workflowHistoryRead(project, scope),
    readAuthority: async () => {
      const assets = persisted ? (await readReplicationAuthority(head, row, scope)).assets : await readReferencePayload(project, scope);
      return { assets, run: row.run, mode: head.summary.workflowMode ?? "free", size: head.summary.size };
    },
  }, caller === "mcp", { receipt: projectReceipt });

  async function existing(row: ExecutionRow, head: WorkflowProject) {
    assertActiveGraph(row, proposal, humanApproval);
    const result = await projectSnapshot(row, head, true);
    verify();
    const durable = mutation ? await mutation.settleOpening(head, row.run, result, route) : result;
    verify();
    if (head.generation !== context.revision) await host.refresh(id);
    return durable;
  }
  verify();
  if (previous && !previous.archived) return existing(previous, project);
  const defaultTemplate = defaultWorkflowTemplateFor(history.blockCount > 0, strict);
  const originTemplate = proposal ? proposal.template : defaultTemplate;
  const graph = proposal?.graph ?? createTemplateGraph(defaultTemplate, { strict });
  const preset = workflowPolicyPreset(graph, "standard");
  if (strict && preset !== "replication") throw new Error("Switch the project to free mode before opening a free workflow.");
  assertPlotCreation(graph, context, history);
  if (graph.instances.some(instance => instance.typeId === "base") && !importedShellBounds(history)) throw interiorShellRequired();
  const next: ExecutionRow = newWorkflowRun(id, workflowMarker(history), preset, nextWorkflowVersion(previous?.run.runVersion ?? 0),
    { graph, humanApproval: humanApproval === true });
  if (originTemplate) next.run.originTemplate = originTemplate;
  const shellSource = newShellSource(next.run, history.workflowState());
  if (shellSource) next.run.shellSource = shellSource;
  if (mutation) next.run.runId = mutation.key;
  async function settleRace(useWinner: boolean) {
    const committed = await replayOpening(next.run.runId);
    const current = await readWorkflowExecutionState(id, scope);
    if (committed) {
      if (current.project?.generation !== project.generation) await host.refresh(id);
      return committed;
    }
    if (!useWinner) return;
    const winner = creationWinner(project, next, history, current);
    if (winner && (!mutation || matchesSavedHead(winner.head, route.scene.head))) {
      assertActiveGraph(winner.run, { graph }, workflowHumanApproval(next.run));
      return existing(winner.run, winner.head);
    }
  }
  const opening = () => commitWorkflowRunCreation(project, previous, next,
    async (row, head, receipt) => workflowAgentReceipt(receipt, await projectSnapshot(row, head, false), mutation),
    () => verifyWorkflowHost(host, context, scope.signal, workflowUsesFreePlot(graph)), scope);
  let settled: Awaited<ReturnType<typeof opening>>;
  try { settled = await opening(); }
  catch (error) {
    if (!isOpeningRace(error)) throw error;
    verify();
    const winner = await settleRace(true);
    if (winner) return winner;
    throw error;
  }
  const { result, captured, input } = settled;
  if (result.status === "conflict" || result.status === "opIdReused") {
    const winner = await settleRace(result.status === "conflict");
    if (winner) return winner;
  }
  const durable = requireProjectCommit(result, input);
  verify();
  announceWorkflowUpdate(id);
  if (durable.after?.generation !== context.revision) await host.refresh(id);
  return captured.result!;
}

const operationKey = (projectId: string, operation: string) => JSON.stringify([projectId, operation]);
const running = new Map<string, { digest: string; abort: AbortController; promise: Promise<Record<string, unknown>> }>();

async function applyProjectMode(host: PersistentWorkflowHost, context: BuildContext, project: WorkflowProject, history: SceneHistory,
  previous: ExecutionRow, step: RequestedStep, base: Pick<WorkflowRunCommand, "opId" | "expectedRunVersion" | "nodeId">,
  transition: WorkflowTransitionContext, receiptId: string, digest: string, scope: WorkflowLiveWriteScope) {
  const { nodeId, input } = step;
  const { projectMode } = transition;
  fields(input, ["operation", "mode"]);
  if (input.mode !== "free" && input.mode !== "strict_replication") throw new Error("Unknown project workflow mode.");
  const mode: "free" | "strict_replication" = input.mode;
  if (mode === "strict_replication" && workflowUsesFreePlot(previous.run.graph)) {
    throw new Error("Archive the active plot workflow before switching to strict replication.");
  }
  if (!workflowInstanceState(previous.run, nodeId)?.enabled) {
    throw new Error("Select an enabled workflow node to change mode.");
  }
  if (previous.execution?.attempt) throw new Error("Settle the running workflow attempt before changing mode.");
  const changed = mode !== projectMode;
  const reduced = await reduceWorkflowRun(previous, { ...base, action: "update", operation: "mode" }, transition);
  const next: ExecutionRow = { ...reduced, execution: previous.execution };
  if (previous.execution?.generation === project.generation) {
    next.execution = { ...previous.execution, generation: project.generation + Number(changed) };
  }
  const generation = project.generation + Number(changed);
  const finalProject = { ...project, generation, summary: { ...project.summary, workflowMode: mode } };
  const readAuthority = async () => ({ ...await readReplicationAuthority(project, previous, scope), run: next.run, mode });
  const finalContext = workflowWriteContext(context, generation);
  const result = await workflowWriteSnapshot({ host, context: finalContext, project: finalProject, history, geometry: history, row: next,
    caller: step.caller, readAuthority, readHistory: workflowHistoryRead(project, scope) }, step.compact, {
    step, origin: step.compact ? await workflowDeltaOrigin(previous, isStale(previous, project, history)) : undefined,
  });
  const receipt = executionReceipt(receiptId, digest, next.run);
  await recordWorkflowGuidance(next, receipt, previous, nodeId, undefined, scope);
  const durable = await commitActiveWorkflowMode(project, previous, next, mode, workflowAgentReceipt(receipt, result), scope);
  checkProjectLiveScope(scope);
  if (changed) await host.refresh(context.projectId);
  return durable;
}

type StepRoute = Readonly<{ route: WorkflowServiceRoute; actor: WorkflowServiceActor;
  action: WorkflowToolAction & { operation: string; digest: string }; mutation?: WorkflowAgentMutation; signal: AbortSignal }>;

function projectModeReplay(step: RequestedStep, mutation?: WorkflowAgentMutation) {
  if (step.input.operation !== "mode") return;
  try {
    projectWorkflowCommand(step);
    if (mutation) throw new WorkflowInputError("Only the Studio user can switch workflow mode.", undefined,
      { reason: "human_gate", nodeId: step.nodeId });
    fields(step.input, ["operation", "mode"]);
    if (step.input.mode !== "free" && step.input.mode !== "strict_replication") throw new Error("Unknown project workflow mode.");
  } catch (error) { return { error }; }
  return { origin: "user" as const };
}

async function applyStep(host: PersistentWorkflowHost, context: BuildContext, step: RequestedStep,
  request: StepRoute): Promise<Record<string, unknown>> {
  const { route, actor, action: binding, mutation } = request;
  const { args, operation, digest } = binding;
  const scope = bindWorkflowToolScope(route, actor, request.signal);
  const { signal } = scope;
  const { projectId } = context;
  const receiptId = JSON.stringify([projectId, "workflow-final:" + operation]);
  const startId = JSON.stringify([projectId, "workflow-start:" + operation]);
  const modeReplay = projectModeReplay(step, mutation);
  async function replayFinal() {
    if (modeReplay?.error) throw modeReplay.error;
    const receipt = await readWorkflowExecutionReceipt(projectId, receiptId, digest, scope, scope.agent, modeReplay?.origin);
    if (receipt && (receipt.run.runId !== step.runId || modeReplay?.origin && receipt.run.runVersion !== nextWorkflowVersion(step.version))) {
      throw workflowConflict();
    }
    return receipt?.result;
  }
  async function replayFinalAfterConflict() {
    const match = await replayFinal();
    if (match) return match;
    throw workflowConflict();
  }
  if (!modeReplay?.error) {
    const final = await replayFinal();
    if (final) return final;
  }
  const saved = await readWorkflowExecutionState(projectId, scope, modeReplay ? undefined : startId);
  const project = loadWorkflowProject(saved, projectId);
  if (!matchesSavedHead(project, route.scene.head)) throw workflowConflict(project);
  if (!modeReplay?.error) assertGuards(context, args);
  const history = await activeHistory(project, context, scope);
  const readHistory = workflowHistoryRead(project, scope);
  const { nodeId, input, action, caller } = step;
  const savedRow: ExecutionRow | undefined = saved.run;
  if (!savedRow || savedRow.archived || savedRow.run.runId !== step.runId) throw workflowConflict(project);
  const previous = savedRow;
  const analysis = analyzeWorkflowRunGraph(previous.run);
  const currentAttempt = previous.execution?.attempt;
  const stale = isStale(previous, project, history);
  const expectedClaim = { id: startId, operation, digest, step };
  const claim = saved.receipt && verifyWorkflowStart(saved.receipt, previous, project, expectedClaim);
  let startOrigin: Promise<WorkflowDeltaOrigin> | undefined;
  const getStartOrigin = () => startOrigin ??= claim
    ? Promise.resolve(claim.start).then(origin => {
      if (origin?.runVersion !== step.version) throw workflowConflict(project);
      return origin;
    }) : workflowDeltaOrigin(previous, stale, analysis);
  const verify = () => checkProjectLiveScope(scope);
  function preflight(error: unknown) {
    return workflowStepRefusal({ host, context, project, history, readHistory, geometry: history, row: previous, caller,
      readAuthority: () => readReplicationAuthority(project, previous, scope) }, step.compact, step, error,
      () => verifyWorkflowSnapshot(project, previous, scope), Boolean(claim));
  }

  if (modeReplay?.error) return preflight(modeReplay.error);
  if (!claim && previous.run.runVersion !== step.version) throw workflowConflict(project);
  let dispatched: ReturnType<typeof dispatchWorkflowCommand>;
  try { dispatched = dispatchWorkflowCommand(step, previous.run, analysis); }
  catch (error) { return preflight(error); }
  const projectMode = project.summary.workflowMode ?? "free";
  const replication = previous.run.preset === "replication";
  const base = { opId: operation, expectedRunVersion: previous.run.runVersion, nodeId };
  const transition = { projectGeneration: project.generation, projectSize: project.summary.size, projectMode, caller };
  if (dispatched.kind === "project") {
    return applyProjectMode(host, context, project, history, previous, step, base, transition, receiptId, digest, scope);
  }
  if (!replication && projectMode === "strict_replication") {
    throw new Error("Switch the project to free mode before proceeding with a free workflow.");
  }
  const interior = workflowIsInterior(previous.run, nodeId, analysis);
  const stageState = workflowInstanceState(previous.run, nodeId);
  const reconcileGuide = caller === "user" && action === "approve" && workflowCanReconcileLayout(previous.run, nodeId, analysis) &&
    stageState?.status === "awaiting_review";
  const staleActions = replication ? ["rollback"] : ["rollback", "rerun"];
  if (stale && !staleActions.includes(action) && !reconcileGuide) {
    throw new Error("The saved workflow scene is stale. Reread the project and rerun the affected node.");
  }
  const row: ExecutionRow = stale ? { ...previous, run: { ...previous.run, baseMarker: workflowMarker(history) } } : previous;
  const { earlyPlan, suffix } = workflowInteriorRouting(previous.run);
  const authority = () => readReplicationAuthority(project, previous, scope);
  const strictShell = () => requireCommittedReplicationShell(previous, project, history, authority, signal, readHistory);
  assertImportedRestart(previous, nodeId, action, stale, analysis);
  const approvedShellMarker = await stepShellMarker({ row, step, interior, replication, earlyPlan, suffix,
    project, history, strictShell });
  const marker = "workflow-" + await workflowDigest([step.runId, step.opId, digest]);
  const execution = copyExecution(row, project.generation);
  const overlay = new SceneOverlay(history);
  const failureBinding = bindWorkflowFailure(route, expectedClaim);
  const repairAuthority = action === "rerun" || dispatched.name === "reference" || previous.run.nodes[nodeId]?.staleGuideIds
    ? workflowRepairAuthority(history, workflowMarker(history), project.generation, context) : undefined;
  async function finish(from: ExecutionRow, prepared: PreparedStep, nextExecution: ReturnType<typeof copyExecution>,
    finalSignal?: AbortSignal): Promise<Record<string, unknown>> {
    const { command, patch, rollbackStart, acceptance, domain, layoutApproval, replicationApproval, replicationRepairRule, automaticApproval } = prepared;
    const sceneMarker = patch ? workflowMarker(overlay) : undefined;
    const restoredShellMarker = rollbackStart !== undefined && from.run.shellSource !== "imported_shell"
      ? overlay.workflowState().shellLock?.baseMarker ?? null : undefined;
    const effects: WorkflowReductionEffects = {};
    const next: ExecutionRow = await reduceWorkflowRun(from, command,
      { ...transition, sceneMarker, restoredShellMarker, approvedShellMarker: prepared.approvedShellMarker ?? approvedShellMarker, domain, layoutApproval, replicationApproval, replicationRepairRule,
        repairAuthority, automaticApproval, reconcileLayout: stale && reconcileGuide, replicationReinspection: prepared.replicationReinspection,
        inspectionWaiver: prepared.inspectionWaiver, shellDecision: prepared.shellDecision }, from === row || from === previous ? analysis : undefined, effects);
    if (from.run.preset !== next.run.preset || workflowUsesPlot(from.run.graph) !== workflowUsesPlot(next.run.graph)) {
      throw new Error("Archive the active workflow before changing its mode.");
    }
    if (command.graph) {
      assertEditedPlot(from.run.graph, next.run.graph, context, history);
      next.run.shellSource = newShellSource(next.run, history.workflowState());
    }
    next.run = await invalidateReplicationState(from.run, next.run);
    nextExecution = { ...nextExecution, history: [...nextExecution.history], accepted: { ...nextExecution.accepted } };
    delete nextExecution.attempt;
    const unitCandidates = captureWorkflowUnitCandidates(nextExecution.unitCandidates, next.run, command.artifact, context.unitScope);
    if (unitCandidates) nextExecution.unitCandidates = unitCandidates;
    else delete nextExecution.unitCandidates;
    for (const gate of Object.keys(nextExecution.accepted)) {
      if (next.run.nodes[gate]?.status !== "succeeded") delete nextExecution.accepted[gate];
    }
    if (patch) {
      nextExecution.generation++;
      if (rollbackStart !== undefined) {
        nextExecution.history = nextExecution.history.map(entry => entry.position >= rollbackStart ? { ...entry, reverted: true } : entry);
      }
      nextExecution.history.push({ nodeId: command.nodeId, marker: sceneMarker!, position: overlay.version,
        ...(rollbackStart !== undefined && { reverted: true }), ...(automaticApproval && { approval: automaticApproval }) });
    }
    if (acceptance) {
      nextExecution.accepted[acceptance.nodeId] = { candidateId: acceptance.candidateId,
        marker: sceneMarker!, generation: nextExecution.generation, verdict: "pass", ...(automaticApproval && { approval: automaticApproval }) };
    }
    next.execution = nextExecution;
    const receipt = executionReceipt(receiptId, digest, next.run);
    const failure = command.action === "fail" ? await failureBinding.capture(from) : undefined;
    const activeScope = failure?.scope ?? scope;
    await recordWorkflowGuidance(next, receipt, from, command.nodeId, action === "rerun" ? effects.restartTarget : undefined, activeScope);
    const { inputError, storageFailure } = prepared;
    const finalHistory = patch ? overlay : history;
    const size = layoutApproval ? workflowApprovalSize(project, layoutApproval.size, layoutApproval.confirmExpansion) : project.summary.size;
    const generation = nextExecution.generation;
    const finalProject = { ...project, generation, cursor: finalHistory.version, summary: { ...project.summary, size } };
    const result = await stepSnapshot(next, finalProject, finalHistory, {
      step, origin: step.compact ? await getStartOrigin() : undefined, inputError, storageFailure,
    }, from, automaticApproval, activeScope);

    let change: ConfirmedSceneWrite | undefined;
    const domainReceipt = workflowAgentReceipt(receipt, result, mutation);
    const plot = plotBuildFor(from.run, nodeId);
    const write = scope;
    const scene = patch && workflowSceneAuthority({ host, context, route, overlay, plot });
    checkProjectLiveScope(activeScope);
    const committed = await commitWorkflowExecution(host, context, project, from, next,
      domainReceipt, patch, finalSignal, Boolean(failure),
      write => { change = write; }, layoutApproval, plot, { ...write, scene, failure });
    if (!committed) return replayFinalAfterConflict();
    checkProjectLiveScope(scope);
    if (patch) {
      if (!change || change.overlay !== overlay || change.patch !== patch) throw workflowConflict(project);
      await host.refresh(projectId, change);
    }
    return result;
  }

  function stepSnapshot(next: ExecutionRow, head: WorkflowProject, scene: SceneHistory | SceneOverlay,
    projection: WorkflowWriteProjection, from: ExecutionRow, approval: PreparedStep["automaticApproval"], activeScope: ProjectLiveScope) {
    const contextAtHead = withBuildContext(workflowWriteContext(context, head.generation),
      { size: head.summary.size, projectBounds: buildProjectBounds(head.summary.size) });
    let authority: ReturnType<typeof readReplicationAuthority> | undefined;
    const readAuthority = () => authority ??= readReplicationAuthority(project, from, activeScope)
      .then(value => ({ ...value, run: next.run, mode: head.summary.workflowMode ?? "free", size: head.summary.size }));
    return workflowWriteSnapshot({ host, context: contextAtHead, project: head, history: scene, geometry: scene, row: next,
      caller, readAuthority, readHistory: workflowHistoryRead(project, activeScope), approval }, step.compact,
    { ...projection, receipt: mutation?.operation.receipt });
  }

  const env: WorkflowStepContext = { host, context, history, overlay, project, previous, row, analysis, step, base,
    execution, marker, signal, readHistory, currentAttempt, replication, interior, stale, suffix, authority, repairAuthority, strictShell, finish,
    preflight, abortAttempt: id => running.get(operationKey(projectId, id))?.abort.abort(new Error("Workflow attempt was superseded.")) };
  async function dispatchStep(dispatch: Exclude<typeof dispatched, { kind: "project" }>) {
    if (dispatch.kind === "shell") return applyShellDecision(env, dispatch.name);
    if (dispatch.kind === "domain") return applyDomainCommand(env, dispatch.name);
    const stage = { ...step, nodeId };
    const stageBase = { ...base, nodeId };
    switch (dispatch.name) {
      case "execute":
        if (step.compact && claim) await getStartOrigin();
        return applyExecute({ ...env, approvedShellMarker, transition, operation, digest, startId, resume: !!claim, verify, scope,
          readClaim: failureBinding.readClaim,
          replayFinal, replayFinalAfterConflict, ...(step.compact && { getStartOrigin }) }, stage, stageBase);
      case "configure":
        return applyConfigure(env, stage, stageBase);
      case "waive":
        return applyInspectionWaiver(env, stage, stageBase);
      default:
        return reviewHandlers[dispatch.name](env, { ...stage, action: dispatch.name }, stageBase);
    }
  }
  try { return await dispatchStep(dispatched); }
  catch (error) {
    if (action === "execute") throw error;
    return preflight(error);
  }
}

function plotBuildFor(run: WorkflowRun, node: string) {
  return buildUsesPlot(run, workflowCandidateSource(run, node) ?? node);
}

function assertEditedPlot(before: WorkflowGraph, after: WorkflowGraph, context: BuildContext, history: SceneHistory) {
  if (!workflowUsesFreePlot(after)) return;
  if (!workflowUsesFreePlot(before)) return assertPlotCreation(after, context, history);
  if (after.instances.some(({ id }) => workflowBuildPlot(after, id) && !workflowBuildPlot(before, id))) assertFreePlotScope(context);
}

function assertImportedRestart(row: ExecutionRow, node: string, action: RequestedStep["action"], stale: boolean,
  analysis: ReturnType<typeof analyzeWorkflowRunGraph>) {
  if (!stale) return;
  const captures = row.run.graph.instances.filter(instance => instance.typeId === "base" && row.run.nodes[instance.id].status === "succeeded");
  if (!captures.length) return;
  const invalidated = action === "rollback" ? workflowRollbackNodes(row.run, node, analysis) : workflowAffectedNodes(row.run, node, analysis);
  if (action === "approve" || captures.some(({ id }) => !invalidated.has(id))) {
    throw new Error("The imported shell changed. Archive this run and open an imported workflow to capture the current scene.");
  }
}

async function stepShellMarker({ row, step, interior, replication, earlyPlan, suffix, project, history, strictShell }: {
  row: ExecutionRow; step: RequestedStep; interior: boolean; replication: boolean; earlyPlan: unknown; suffix: unknown;
  project: WorkflowProject; history: SceneHistory; strictShell: () => Promise<string>;
}) {
  const { nodeId, action, input } = step;
  const { run } = row;
  const layout = workflowRunConfig(run, nodeId, "layout");
  if (replication && interior && !(action === "configure" && input.graph) && !(earlyPlan && layout)) {
    if (!suffix && !earlyPlan) throw interiorShellRequired();
    return strictShell();
  }
  const producer = workflowShellSourceFor(run.graph, nodeId);
  const checksShell = workflowNeedsApprovedShell(run, nodeId, action) || action === "waive" || action === "rerun" ||
    input.operation === "approveShellDiff" || input.operation === "rejectShellDiff";
  if (!producer || !checksShell) return;
  const marker = action === "execute" ? row.shellMarker : row.shellMarker ?? null;
  const shell = await verifyWorkflowBuildShell(run, nodeId, history.workflowState(), history, { marker, generation: project.generation });
  return shell?.marker;
}

async function getView(host: WorkflowHost, context: BuildContext, args: Record<string, unknown>, scope: ProjectLiveScope) {
  const { signal } = scope;
  fields(args, ["runId", "candidateId", "viewId"]);
  const runId = string(args.runId, "runId"), candidateId = string(args.candidateId, "candidateId"), viewId = string(args.viewId, "viewId");
  const storage = libraryStorage(), projectId = context.projectId;
  const id = workflowViewKey(projectId, runId, candidateId, viewId);
  async function readView() {
    const saved = await readWorkflowExecutionState(projectId, scope, undefined, id);
    const project = loadWorkflowProject(saved, projectId), history = await activeHistory(project, context, scope);
    const row: ExecutionRow | undefined = saved.run;
    checkProjectLiveScope(scope);
    if (!isCurrentReadRun(row, project, history) || row.run.runId !== runId) throw workflowConflict();
    const marker = workflowMarker(history);
    for (const review of workflowReviews(row)) {
      const { gate, candidate, report, approval } = review;
      if (candidate.candidateId !== candidateId) continue;
      const index = report.views.findIndex(view => view.viewId === viewId);
      if (index < 0 || index >= workflowViewLimit) continue;
      const view = report.views[index];
      const readHistory = workflowHistoryRead(project, scope);
      const projected = await projectWorkflowReviewHistory(row, history, project.generation, readHistory, gate);
      const position = workflowViewPosition(row, gate, review, projected, project.generation, marker);
      if (position === undefined) break;
      return { view, candidate, history, readHistory, position, version: row.run.runVersion, pending: !approval, image: saved.view?.image };
    }
    throw new Error("The candidate view is unavailable or stale.");
  }
  const saved = await readView();
  let image = saved.image;
  if (!image) {
    const { query } = await readWorkflowHistoryScene(saved.readHistory, saved.history, saved.position);
    checkProjectLiveScope(scope);
    const budget = sceneToolBudget("workflow.view", { signal });
    const blocks = saved.pending
      ? materializeWorkflowBlocks(readToolBase(query, saved.candidate.changes, budget), saved.candidate.changes)
      : readForTool(query, null, budget);
    image = await host.render(saved.view, blocks, signal);
    checkProjectLiveScope(scope);
    if (storableWorkflowImage(image)) await storage.saveWorkflowView({
      id, projectId, image, generation: context.revision, runVersion: saved.version,
    }, scope);
    const current = await readView();
    if (current.version !== saved.version || current.pending !== saved.pending) throw workflowConflict();
    image = current.image ?? image;
  }
  checkProjectLiveScope(scope);
  return { candidateId, viewId, view: saved.view, image, revision: context.revision, contextRevision: context.contextRevision };
}

function isNextGateStep(step: WorkflowStep) {
  return step.action === "execute" && step.input.operation === "nextGate";
}

function assertWorkflowReadIdentity(args: Record<string, unknown>, project: WorkflowProject, row?: ExecutionRow) {
  if (!Object.hasOwn(args, "runId")) return;
  const { runId } = args;
  if (typeof runId !== "string" || runId.length < 1 || runId.length > 256) {
    throw new TypeError("runId must be a string of 1 to 256 characters.");
  }
  if (!row || row.archived || row.run.runId !== runId) throw workflowConflict(project);
}

/** The shared runtime entry point for the board, the built-in provider, and the opt-in MCP tools. */
export async function executeWorkflowTool(host: WorkflowServiceHost, name: WorkflowToolName, args: Record<string, unknown>,
  caller: WorkflowCaller, signal?: AbortSignal, owner?: string, mutation?: WorkflowAgentMutation, windowId?: string,
  route?: WorkflowServiceRoute): Promise<Record<string, unknown>> {
  if (!isWorkflowCaller(caller)) throw new Error("Unknown workflow caller.");
  const context = host.read();
  verifyWorkflowHost(host, context, signal);
  args = freezeHistoryValue(record(structuredClone(args), "Workflow arguments"));
  if (name === "workflow.get") {
    fields(args, ["layout", "review", "assessment", "protocolPage", "projectionNodeId", "compact", "runId"]);
    if (Object.keys(args).length > 1) throw new Error("Choose one workflow page to read.");
    const compact = readCompact(args);
    if (Object.hasOwn(args, "assessment")) return assessWorkflowScene(host, context, args.assessment, signal, route);
    const { project, row, history, readHistory, geometry, authority: loadAuthority, verifyReview } = await workflowReadSource(host, context, signal);
    verifyWorkflowHost(host, context, signal);
    assertWorkflowReadIdentity(args, project, row);
    if (args.layout !== undefined) return { ...workflowLayoutPage(row, args.layout),
      revision: context.revision, contextRevision: context.contextRevision };
    if (args.review !== undefined) {
      if (!isCurrentReadRun(row, project, history)) throw workflowConflict(project);
      const gate = row.run.preset === "replication" && workflowShellReview(row.run);
      if (gate && ["awaiting_review", "succeeded"].includes(row.run.nodes[gate].status)) {
        verifyReplicationReviewCandidate(row, project, await projectWorkflowReviewHistory(row, history, project.generation, readHistory, gate));
      }
      const authority = await loadAuthority(row);
      const review = record(args.review, "Replication review query");
      const result = await replicationReviewPage(authority, review);
      await verifyReview();
      return { ...result, runId: row.run.runId, runVersion: row.run.runVersion,
        revision: context.revision, contextRevision: context.contextRevision };
    }
    const page = Object.hasOwn(args, "protocolPage") ? readWorkflowProtocolPage(args.protocolPage) : undefined;
    if (page && (!row || row.archived || row.run.runId !== page.runId || row.run.runVersion !== page.runVersion)) {
      throw new Error("The workflow protocol page has expired. Read the current run.");
    }
    const projectionNodeId = Object.hasOwn(args, "projectionNodeId") ? workflowProjectionNode(args.projectionNodeId) : page?.projectionNodeId;
    if (page) {
      const projected = await projectWorkflowReviewHistory(row, history, project.generation, readHistory);
      return workflowProtocolPage(await summarizeCurrentWorkflow(host, row, context, projected, context.revision, projectionNodeId), page);
    }
    if (!row || row.archived) return compact ? workflowCompactDto(project.id, project.generation, context.contextRevision, "ready", null) :
      summarizeCurrentWorkflow(host, row, context, history);
    let pending: ReturnType<typeof loadAuthority> | undefined;
    const readAuthority = () => pending ??= loadAuthority(row);
    const snapshot = { host, row, context, project, history, caller, readAuthority, readHistory, geometry };
    const result = compact ? await readCompactWorkflowSnapshot(snapshot) : await readWorkflowSnapshot(snapshot, projectionNodeId);
    verifyWorkflowHost(host, context, signal);
    return result;
  }
  if (name === "workflow.view") {
    const scope = route?.scope ?? workflowReadScope(host, context, signal);
    if (!Object.hasOwn(args, "stage")) return getView(host, context, args, scope);
    const saved = await readWorkflowExecutionState(context.projectId, scope);
    const project = loadWorkflowProject(saved, context.projectId), history = await activeHistory(project, context, scope);
    const row: ExecutionRow | undefined = saved.run;
    if (!isCurrentReadRun(row, project, history) || row.run.runId !== args.runId || row.run.preset !== "replication") {
      throw workflowConflict(project);
    }
    const authority = await readReplicationAuthority(project, row, scope);
    const result = await replicationToolView(args, authority, row, project, history, host, workflowHistoryRead(project, scope), scope.signal);
    await verifyWorkflowSnapshot(project, row, scope);
    return { ...result, runId: row.run.runId, runVersion: row.run.runVersion,
      ...(Object.hasOwn(args, "packetId") && { packetId: args.packetId }),
      revision: context.revision, contextRevision: context.contextRevision };
  }
  if (name !== "workflow.create" && name !== "workflow.attach_reference" && name !== "workflow.step") throw new Error("Unknown workflow tool.");
  const bound = requireWorkflowRoute(route, context);
  // The mode command validates its own human gate before a final receipt lookup.
  const actor = name === "workflow.step" && caller === "user" && mutation && (args.input as { operation?: unknown })?.operation === "mode"
    ? { caller, windowId } : await workflowServiceActor(caller, name, context.projectId, owner, windowId, bound.scope, mutation);
  if (actor.agent && name !== "workflow.create" && args.opId !== actor.agent.operationId) throw workflowConflict();
  const result = await runWorkflowMutation(host, context, { name, args, kind: "tool" }, bound, actor, owner, mutation);
  signal?.throwIfAborted();
  actor.authority?.verify();
  return result;
}

async function runWorkflowMutation(host: WorkflowServiceHost, context: BuildContext, action: WorkflowToolAction,
  route: WorkflowServiceRoute, actor: WorkflowServiceActor, owner?: string, mutation?: WorkflowAgentMutation) {
  const { name, args } = action, { caller } = actor;
  if (name === "workflow.create") return createRun(host, context, action, actor, route, mutation);
  if (name === "workflow.attach_reference") {
    const scope = bindWorkflowToolScope(route, actor);
    const agent = actor.agent && mutation && { binding: actor.agent, operation: mutation.operation, contextRevision: context.contextRevision };
    return attachReplicationReference(host, context, args, scope, route.scene.head, agent);
  }
  return runWorkflowStep(host, context, action, route, actor, owner, mutation).catch(error => {
    if (!(error instanceof WorkflowStorageError)) throw error;
    checkProjectLiveScope(route.scope);
    return workflowStorageRefusal(error.failure);
  });
}

async function runWorkflowStep(host: WorkflowServiceHost, context: BuildContext, action: WorkflowToolAction,
  route: WorkflowServiceRoute, actor: WorkflowServiceActor, owner?: string, mutation?: WorkflowAgentMutation): Promise<Record<string, unknown>> {
  const { args } = action, { caller, windowId } = actor;
  const step = readWorkflowStep(args, caller, owner, windowId);
  if (args.expectedProjectId !== context.projectId) throw workflowConflict();
  const [operation, digest] = await Promise.all([workflowDigest(step.opId), workflowStepDigest(caller, owner, args, step.input)]);
  const binding = Object.freeze({ ...action, operation, digest });
  const { signal } = route.scope;
  checkProjectLiveScope(route.scope);
  const key = operationKey(context.projectId, operation);
  const existing = checkedWorkflowReceipt(running.get(key), digest);
  if (existing) {
    await existing.promise.catch(() => undefined);
    route.scope.signal.throwIfAborted();
  }
  const abort = new AbortController();
  const combined = AbortSignal.any([signal, abort.signal]);
  const invoke = () => {
    if (!isNextGateStep(step)) return applyStep(host, context, step, { route, actor, action: binding, mutation, signal: combined });
    const scope = bindWorkflowToolScope(route, actor, combined);
    return executeReplicationUntilGate(host, context, args, step, operation, digest, scope, child => {
      checkProjectLiveScope(scope);
      const childArgs = freezeHistoryValue(structuredClone(child));
      verifyChildArguments(args, step, operation, childArgs);
      const childRoute = Object.freeze({ ...route, scope });
      return runWorkflowStep(host, context, { kind: "tool", name: "workflow.step", args: childArgs }, childRoute,
        { ...actor, agent: undefined }, owner);
    }, mutation);
  };
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  const promise = (async () => locks ? await locks.request("voxel-workflow:" + key, { signal: combined }, invoke) : await invoke())();
  running.set(key, { digest, abort, promise });
  try { return await promise; }
  finally { if (running.get(key)?.promise === promise) running.delete(key); }
}

function verifyChildArguments(args: Readonly<Record<string, unknown>>, parent: RequestedStep, operation: string,
  child: Readonly<Record<string, unknown>>) {
  const nodeId = child.nodeId;
  if (!isWorkflowInstance(nodeId) || child.action !== "execute" || child.opId !== "next-gate:" + operation + ":" + nodeId ||
      child.runId !== parent.runId || integer(child.expectedRunVersion, "expectedRunVersion") <= parent.version ||
      guards.some(key => child[key] !== args[key])) throw workflowConflict();
  const inputs = parent.input.inputs === undefined ? {} : record(parent.input.inputs, "Next gate inputs");
  if (!sameWorkflowValue(child.input, Object.hasOwn(inputs, nodeId) ? inputs[nodeId] : {})) throw workflowConflict();
}
