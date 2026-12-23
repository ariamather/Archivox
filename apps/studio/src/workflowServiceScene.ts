import { importedLayoutMarker, pendingInspection, planReplicationLayout, requireShellApproval, workflowMacroMarker,
  workflowRollbackNodes, type WorkflowRunCommand, type WorkflowTransitionContext } from "./workflowRunState.ts";
import { assertWorkflowBuildShellReceipt, workflowBuildScopeAt } from "./workflowExecutionInterior.ts";
import { buildPositionKey } from "@voxel/workflow-kernel/buildInspection";
import { SceneOverlay, shellLockPartIds, validateWorkflowSceneState, type SceneHistory, type SceneBlock, type ScenePatch } from "../../../packages/core/src/index.ts";
import { buildProjectBounds } from "../../../packages/agent-tools/src/build-edit.ts";
import { runInspectionVerdict, validateWorkflowDelivery, workflowArtifactForNode, workflowRootScope,
  type InspectionRule, type WorkflowArtifact, type WorkflowCandidate, type WorkflowCommitNode, type WorkflowInspectionReport, type WorkflowLayoutDraft,
  type WorkflowNodeId, type WorkflowSceneState }
  from "../../../packages/core/src/workflow.ts";
import { workflowReviewDelivery } from "../../../packages/core/src/workflowRunArtifacts.ts";
import { mergeWorkflowBuildGuides } from "./workflowBuildScope.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { assertWorkflowWrite } from "@voxel/workflow-kernel/agentProgramsV2Model";
import { withBuildContext, type BuildContext } from "./buildContext.ts";
import { fields, planGuideState, verifyConstructionScope, verifyGuideScope, verifyOwnershipScope } from "./workflowArtifacts.ts";
import { verifyTemplateEntityChanges } from "@voxel/workflow-kernel/workflowTemplateEntities";
import { finalizeShellConflict } from "./workflowCandidateBatch.ts";
import { WorkflowInputError, workflowInputErrorDetails, type WorkflowStepError, type WorkflowStorageFailure, type WorkflowCaller, type WorkflowHost } from "./workflowEndpoint.ts";
import { workflowNodeContract } from "./workflowNodeContract.ts";
import { activePalette, prepareWorkflowLayoutApproval } from "./workflowExecution.ts";
import type { ExecutionRow } from "./workflowExecutionStorage.ts";
import type { WorkflowLayoutWrite } from "./projectStore/workflowWrites.ts";
import type { WorkflowStep } from "./workflowCommandDispatcher.ts";
import { workflowCandidateSource, workflowInputSource, workflowIsInterior, workflowRunConfig } from "./workflowRunGraph.ts";
import { workflowInspectionResourceFingerprint } from "./workflowInspectionWorker.ts";
import { createWorkflowPlot } from "../../../packages/core/src/workflowPlanning.ts";
import { matchesWorkflowUnitCandidate } from "./workflowUnitCandidates.ts";
import { assertFreePlotScope } from "./workflowFreePlot.ts";
import { workflowAutomaticActor, type WorkflowAutomaticApproval } from "./workflowApprovalAuthority.ts";
import { captureToolScene, preflightToolRows, sceneToolBudget, SceneToolMeter } from "./sceneToolRead.ts";
import type { WorkflowHistoryRead } from "./workflowHistoryRead.ts";
import { readWorkflowRollback } from "./workflowHistoryRollback.ts";

export type StageStep = WorkflowStep & { nodeId: WorkflowNodeId };

export function author(caller: WorkflowCaller) { return caller === "user" ? "user" : "agent"; }

type WorkflowHistoryEntry = NonNullable<NonNullable<ExecutionRow["execution"]>["history"]>[number];

export function copyExecution(row: ExecutionRow, generation: number) {
  const history: WorkflowHistoryEntry[] = [...row.execution?.history ?? []];
  return { ...row.execution, generation, accepted: { ...row.execution?.accepted },
    feedback: { ...row.execution?.feedback }, history };
}

export function validateReviewApprovalFields(input: Record<string, unknown>) {
  fields(input, ["candidateId", "verdict", "feedback", "partIds"]);
}

export function readVerdict(input: Record<string, unknown>, caller: WorkflowCaller): "pass" | "fail" {
  const value = input.verdict;
  if (!Object.hasOwn(input, "verdict") && caller === "user") return "pass";
  if (value === "pass" || value === "fail") return value;
  throw new Error("input.verdict: submit a visual verdict of pass or fail after inspecting the candidate.");
}

export type PreparedStep = {
  approvedShellMarker?: string;
  command: WorkflowRunCommand;
  inputError?: WorkflowStepError;
  storageFailure?: WorkflowStorageFailure;
  patch?: ScenePatch;
  rollbackStart?: number;
  acceptance?: { nodeId: WorkflowCommitNode; candidateId: string };
  domain?: WorkflowTransitionContext["domain"];
  inspectionWaiver?: WorkflowTransitionContext["inspectionWaiver"];
  shellDecision?: WorkflowTransitionContext["shellDecision"];
  layoutApproval?: WorkflowLayoutWrite;
  replicationApproval?: WorkflowTransitionContext["replicationApproval"];
  replicationRepairRule?: InspectionRule;
  automaticApproval?: WorkflowAutomaticApproval;
  replicationReinspection?: true;
};

export function stageWorkflowScene(overlay: SceneOverlay, context: BuildContext, nodeId: WorkflowNodeId, marker: string,
  state: WorkflowSceneState, blocks: SceneBlock[], caller: "agent" | "user", label = "Workflow " + nodeId, forceMarker = false) {
  const workflow = validateWorkflowSceneState(state, context.size);
  if (!forceMarker && !blocks.length && sameWorkflowValue(overlay.workflowState(), workflow)) return;
  return overlay.stageEdit({ blocks, workflow, meta: { id: marker, marker, author: caller, label } });
}

export function stageLayoutApproval(context: BuildContext, overlay: SceneOverlay, marker: string, draft: WorkflowLayoutDraft,
  confirmExpansion: boolean, label: string, editAuthor: "user" | "agent" = "user") {
  const { size, state, artifact } = prepareWorkflowLayoutApproval(draft, context, overlay.workflowState(), confirmExpansion);
  const resized = withBuildContext(context, { size, projectBounds: buildProjectBounds(size), expandable: false });
  const patch = stageWorkflowScene(overlay, resized, draft.nodeId, marker, state, [], editAuthor, label, true);
  return { artifact, state, context: resized, patch, layoutApproval: { size, confirmExpansion } };
}

export function prepareAutomaticLayoutApproval(context: BuildContext, overlay: SceneOverlay, row: ExecutionRow, step: StageStep,
  command: WorkflowRunCommand, marker: string): PreparedStep {
  fields(step.input, []);
  const draft = workflowArtifactForNode(row.run, step.nodeId);
  if (!draft || !("macro" in draft) || !draft.requiredBounds) throw new Error("Automatic approval requires the submitted layout draft.");
  if (workflowRunConfig(row.run, step.nodeId, "layout")?.guides === "plot") assertFreePlotScope(context);
  const { patch, layoutApproval, artifact } = stageLayoutApproval(context, overlay, marker,
    { ...draft, requiredBounds: draft.requiredBounds }, true, "Workflow " + step.nodeId, "agent");
  if (draft.delivery !== undefined) artifact.delivery = validateWorkflowDelivery(draft.delivery, layoutApproval.size);
  if (!sameWorkflowValue(draft, artifact)) throw new Error("The checked layout draft changed during validation. Rerun layout.");
  return { command, patch, layoutApproval, automaticApproval: { actor: workflowAutomaticActor, caller: step.caller, basis: "layout" } };
}

/** Compare against the submitted plan as well as the current cursor when approving manual guide edits. */
function verifyApprovedGuides(context: BuildContext, scene: WorkflowSceneState, planned: WorkflowSceneState,
  submitted: Extract<WorkflowArtifact, { macro: unknown } | { interior: unknown }>,
  active: WorkflowSceneState["macro" | "interior"], macroMarker?: string) {
  const exterior = "macro" in submitted;
  const key = exterior ? "macro" : macroMarker ? "interiorPlan" : "interior";
  const prior = exterior ? submitted.macro : submitted.interior;
  if (sameWorkflowValue(prior, planned[key])) return;
  const stageGuides = new Set(active?.guides.map(guide => guide.guideId));
  verifyGuideScope(context, { ...scene, [key]: prior,
    guides: [...scene.guides.filter(guide => !stageGuides.has(guide.guideId)), ...prior.guides] }, planned);
}

export async function currentInspection(host: WorkflowHost, context: BuildContext, overlay: SceneOverlay, row: ExecutionRow,
  nodeId: WorkflowCommitNode, candidateId: unknown, requireResourceBinding = false) {
  const { run } = row;
  const { report, candidate } = pendingInspection(run, nodeId, context.revision);
  if (!matchesWorkflowUnitCandidate(row.execution?.unitCandidates, candidate.candidateId, context.unitScope)) {
    throw new Error("The focused Unit changed after construction. Rerun the build before approval.");
  }
  const producer = workflowCandidateSource(run, nodeId);
  if (candidate.nodeId !== producer || candidateId !== undefined && candidateId !== candidate.candidateId) {
    throw new Error("The candidate or saved inspection has expired.");
  }
  const phase = workflowRunConfig(run, candidate.nodeId, "build")!.phase;
  workflowReviewDelivery(run, nodeId, context.size);
  const scene = overlay.workflowState();
  const scope = await workflowBuildScopeAt(run, candidate.nodeId, scene, context, overlay, row.shellMarker ?? null);
  assertWorkflowBuildShellReceipt(row, scope.shell);
  verifyConstructionScope(context, scene, candidate, scope.plot);
  const fingerprint = report.resourceFingerprint;
  if ((requireResourceBinding || fingerprint !== undefined) && !await inspectionResourcesMatch(host, context, row, nodeId, candidate, report)) {
    throw new Error("The inspection resources have changed. Rerun inspection before approving this candidate.");
  }
  preflightReviewCells(candidate, overlay, context);
  await verifyInspectionShell(candidate, overlay, scope, phase);
  return { report, candidate, scope };
}

function preflightReviewCells(candidate: WorkflowCandidate, overlay: SceneOverlay, context: BuildContext) {
  const query = captureToolScene(overlay, context.projectId, context.revision);
  const budget = sceneToolBudget("workflow approval");
  const meter = new SceneToolMeter(budget);
  preflightToolRows(candidate.changes, budget, meter);
  for (const change of candidate.changes) meter.point(query, change);
}

async function verifyInspectionShell(candidate: WorkflowCandidate, overlay: SceneOverlay,
  scope: Awaited<ReturnType<typeof workflowBuildScopeAt>>, phase: Parameters<typeof finalizeShellConflict>[3]) {
  const baseline = phase === "interior" ? scope.shell : undefined;
  if (!baseline) {
    if (candidate.shellConflictDiff) throw new Error("This review does not allow shell differences.");
    return;
  }
  const original = new Map<string, SceneBlock>();
  for (const change of candidate.changes) {
    const before = overlay.blockAt(change);
    if (before) original.set(buildPositionKey(change), before);
  }
  const checked = await finalizeShellConflict(candidate, original, scope.scene, phase, baseline);
  if (!sameWorkflowValue(checked.shellConflictDiff, candidate.shellConflictDiff)) {
    throw new Error(`The saved shell difference does not match the current candidate and base. Rerun ${candidate.nodeId}.`);
  }
}

export async function inspectionResourcesMatch(host: WorkflowHost, context: BuildContext, row: ExecutionRow,
  nodeId: WorkflowCommitNode, candidate: WorkflowCandidate, report: WorkflowInspectionReport) {
  if (!report.resourceFingerprint) return false;
  const palette = await activePalette(row.run, context, nodeId, candidate);
  return report.resourceFingerprint ===
    await workflowInspectionResourceFingerprint(host.previews?.(), context.templateDataVersion, palette.catalogHash);
}

export async function prepareApproval(host: WorkflowHost, context: BuildContext, overlay: SceneOverlay, row: ExecutionRow, step: StageStep,
  command: WorkflowRunCommand, marker: string, scopeId?: string, automaticBasis?: "structural" | "visual"): Promise<PreparedStep> {
  const { nodeId, input, caller } = step;
  const scene = overlay.workflowState();
  const config = workflowRunConfig(row.run, nodeId, "layout");
  if (config) {
    const exterior = config.scope === "exterior";
    fields(input, exterior ? ["macro", "delivery", "confirmExpansion"] : ["interior"]);
    if (input.confirmExpansion !== undefined && typeof input.confirmExpansion !== "boolean") {
      throw new Error("confirmExpansion must be a boolean.");
    }
    const submitted = workflowArtifactForNode(row.run, nodeId);
    if (submitted && "macro" in submitted && (submitted.requiredBounds || submitted.delivery || input.confirmExpansion !== undefined || input.delivery !== undefined)) {
      const { requiredBounds, macro } = submitted;
      const prior = requiredBounds ? macro : scene.macro;
      let edited = input.macro;
      if (config.guides === "plot") {
        assertFreePlotScope(context);
        edited = createWorkflowPlot(context.size, edited ?? macro);
      }
      const draft = edited === undefined && requiredBounds ? { ...submitted, requiredBounds } :
        { ...submitted, ...planReplicationLayout(edited ?? prior, context.size) };
      const staged = stageLayoutApproval(context, overlay, marker, draft, input.confirmExpansion === true, "Workflow " + nodeId);
      const delivery = input.delivery === undefined ? submitted.delivery : input.delivery;
      if (delivery !== undefined) staged.artifact.delivery = validateWorkflowDelivery(delivery, staged.layoutApproval.size);
      if (!requiredBounds) verifyApprovedGuides(staged.context, scene, staged.state, submitted, prior, undefined);
      return { command: { ...command, artifact: staged.artifact }, patch: staged.patch, layoutApproval: staged.layoutApproval };
    }
    const macroMarker = exterior ? undefined : await importedLayoutMarker(row.run, nodeId) ?? await workflowMacroMarker(row.run, nodeId);
    const active = exterior ? scene.macro : macroMarker ? scene.interiorPlan : scene.interior;
    const plan = (exterior ? input.macro : input.interior) ?? active;
    if (plan === undefined || !submitted || !("macro" in submitted || "interior" in submitted)) {
      throw new Error("The submitted guide plan is no longer at the active history cursor.");
    }
    let planned: ReturnType<typeof planGuideState>;
    try {
      planned = planGuideState(nodeId, plan, context, scene, [], macroMarker, exterior ? "exterior" : "interior");
    } catch (error) {
      if (exterior || plan === active || !(error instanceof TypeError) || !/^interior\b/u.test(error.message)) throw error;
      const { exampleInput } = workflowNodeContract(nodeId, row.run, () => scene);
      throw new WorkflowInputError("input." + error.message, exampleInput, workflowInputErrorDetails(error));
    }
    verifyApprovedGuides(context, scene, planned.state, submitted, active, macroMarker);
    const patch = stageWorkflowScene(overlay, context, nodeId, marker, planned.state, [], author(caller));
    return { command: { ...command, artifact: planned.artifact }, patch };
  }
  const review = workflowRunConfig(row.run, nodeId, "review");
  if (!review) throw new Error("This node has no approval gate.");
  const { report, candidate, scope } = await currentInspection(host, context, overlay, row, nodeId, input.candidateId, automaticBasis !== undefined);
  if (input.partIds !== undefined) throw new WorkflowInputError("Send selected parts with rerun.", undefined, { reason: "invalid_part", path: "input.partIds", nodeId });
  requireShellApproval(candidate, row.run);
  const verdict = runInspectionVerdict(row.run, report, { size: context.size });
  if (!verdict.eligible) {
    throw new WorkflowInputError("Hard inspection findings require repair and reinspection: " + verdict.reasons.join(", "), undefined,
      { reason: "inspection_blocked", nodeId });
  }
  await verifyTemplateEntityChanges(scene.ownership, candidate, p => overlay.blockAt(p), context.blockCatalog,
    context.templateDataVersion, row.run.shellDiffApproval);
  const state = approvalScene(scene, candidate, scope, marker, review.lock === "shell", scopeId);
  verifyGuideScope(context, scene, state);
  const patch = stageWorkflowScene(overlay, context, nodeId, marker, state, candidate.changes, automaticBasis ? "agent" : author(caller), undefined, true);
  const automaticApproval = automaticBasis && report.resourceFingerprint ? { actor: workflowAutomaticActor, caller, basis: automaticBasis,
    candidateId: candidate.candidateId, resourceFingerprint: report.resourceFingerprint } : undefined;
  return { command, patch, acceptance: { nodeId, candidateId: candidate.candidateId }, automaticApproval };
}

function approvalScene(scene: WorkflowSceneState, candidate: WorkflowCandidate, scope: Awaited<ReturnType<typeof workflowBuildScopeAt>>,
  marker: string, lockShell: boolean, scopeId?: string) {
  const affected = new Set(candidate.affectedPartIds);
  const ownership = candidate.ownership.map(part => affected.has(part.partId) ? { ...part, historyMarker: marker } : part);
  const state = mergeWorkflowBuildGuides(scene, scope, ownership);
  if (!lockShell) return state;
  const partIds = shellLockPartIds(ownership, state.macro?.guides.map(guide => guide.guideId) ?? [],
    [...scene.shellLock?.partIds ?? [], ...affected]);
  if (!partIds.length) throw new Error("The exterior candidate has no owned shell geometry.");
  state.shellLock = { baseMarker: marker, partIds };
  if (scopeId || scene.scopeLock?.scopeId === workflowRootScope) {
    state.scopeLock = { ...state.shellLock, scopeId: scopeId ?? workflowRootScope };
  }
  // Only the approved preconstruction layout is rebound. Old shell-bound aperture permits expire.
  const interior = "preplannedInterior" in scope ? scope.preplannedInterior : undefined;
  if (interior) state.interior = { ...interior, baseMarker: marker };
  else delete state.interior;
  return state;
}

export async function rollbackScene(context: BuildContext, history: SceneHistory, overlay: SceneOverlay, row: ExecutionRow, node: WorkflowNodeId,
  marker: string, caller: WorkflowCaller, readHistory: WorkflowHistoryRead, verify?: () => void, signal?: AbortSignal) {
  const journal: WorkflowHistoryEntry[] = row.execution?.history ?? [];
  const targets = workflowRollbackNodes(row.run, node);
  if (!row.sceneNodes?.some(sceneNode => targets.has(sceneNode))) return {};
  // A replacement exterior becomes the starting point of the next interior, even when old rooms are preserved.
  const beforeShell = !workflowIsInterior(row.run, node) ||
    workflowRunConfig(row.run, node, "layout")?.basis === "macro";
  const shellIndex = beforeShell ? -1 : journal.reduce((last, entry, index) =>
    workflowRunConfig(row.run, entry.nodeId, "review")?.lock === "shell" &&
    entry.marker === row.shellMarker ? index : last, -1);
  const startIndex = journal.findIndex((entry, index) =>
    index > shellIndex && !entry.reverted && targets.has(entry.nodeId) && row.sceneNodes?.includes(entry.nodeId));
  const affected = startIndex >= 0 ? journal.slice(startIndex) : [];
  const start = affected[0]?.position;
  if (start === undefined || affected.length !== history.version - start + 1 ||
      affected.some(({ position, nodeId, reverted }, offset) => position !== start + offset || !reverted && !targets.has(nodeId))) {
    throw new Error("Workflow rollback would cross a user edit or another history branch.");
  }
  const { workflow: target, differences } = await readWorkflowRollback(readHistory, history, affected);
  verify?.();
  const current = history.workflowState();
  verifyGuideScope(context, current, target);
  verifyOwnershipScope(context, current.ownership, target.ownership);
  const write = withBuildContext(context, { expandable: false });
  for (const position of differences) {
    signal?.throwIfAborted();
    assertWorkflowWrite(write, position);
  }
  const patch = stageWorkflowScene(overlay, context, node, marker, target, differences, author(caller), "Workflow rollback " + node, true);
  return { patch, rollbackStart: start };
}
