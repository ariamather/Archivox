import { workflowArtifactWith, workflowProjectionHeadMatches } from "../../../packages/core/src/workflowRunArtifacts.ts";
import { replicationStages } from "./workflowReplicationStages.ts";
import { workflowShellSource } from "../../../packages/core/src/workflowGraph.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";
import { validateReferenceArtifact } from "../../../packages/core/src/workflowModules/reference.ts";
import { inspectionRules, workflowHumanApproval, workflowReferenceFor, workflowReferenceNode, workflowRootScope, workflowRunScope,
  type InspectionRule, type WorkflowArtifact, type WorkflowNodeId, type WorkflowNodeState, type WorkflowRun } from "../../../packages/core/src/workflow.ts";
import { guideLimit, label, list } from "../../../packages/core/src/workflowGeometry.ts";
import type { ReplicationHashes } from "../../../packages/core/src/workflowReplicationTypes.ts";
import { replicationAcceptanceBasis } from "../../../packages/core/src/workflowReplicationEvidence.ts";
import type { WorkflowApprovalCommand } from "../../../packages/core/src/workflowModules/types.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { compiledRunGraph, workflowCandidateSource, workflowFailedReplicationRetry, workflowHasRunningStage, workflowInteriorRouting,
  workflowIsInterior, workflowMacroGuideSource, workflowRequireAttempt, workflowRunConfig, workflowShellReview, workflowSucceededArtifact } from "./workflowRunGraph.ts";
import { invalidateDownstream, workflowDownstreamOf } from "./workflowRunInvalidation.ts";
import { pendingCandidate, pendingInspection, requireCandidateBase } from "./workflowRunReview.ts";
import type { ExecutionRow } from "./workflowExecutionStorage.ts";
import type { WorkflowCaller } from "./workflowEndpoint.ts";
import type { StoredWorkflowRun, WorkflowRunCommand, WorkflowTransitionContext } from "./workflowRunState.ts";
import { replicationInspectionRepair } from "./workflowReplicationInspectionRepair.ts";
import { assertWorkflowPlanningRestart, requireWorkflowLayoutRepair } from "./workflowLayoutRepairPolicy.ts";
import { workflowReviewFeedback } from "./workflowServiceRouting.ts";
import { replicationApprovalActor } from "./workflowReplicationApprovalActor.ts";
import { requirePendingReplicationLayoutRepair, requireReplicationReinspection } from "./workflowReplicationAutomaticRepair.ts";
import { isWorkflowAutomaticApproval } from "./workflowApprovalAuthority.ts";

const invalid = (message: string) => new Error(message);

export function validateReplicationStage(row: StoredWorkflowRun, id: WorkflowNodeId, command: WorkflowRunCommand,
  { approvedShellMarker, replicationRepairRule }: WorkflowTransitionContext, administrative: boolean, reviewRerun: boolean,
  analysis?: WorkflowGraphAnalysis) {
  const { run } = row;
  const { action, config, graph, guideIds, partIds } = command;
  if (replicationRepairRule !== undefined && !(run.preset === "replication" && reviewRerun &&
      guideIds === undefined && partIds === undefined && inspectionRules.includes(replicationRepairRule))) {
    throw invalid("A replication inspection repair requires only a valid rule on a shell review rerun.");
  }
  if (run.preset !== "replication") return;
  const interior = workflowIsInterior(run, id, analysis);
  if (!interior && partIds !== undefined && !reviewRerun) throw invalid("Part scope requires a replication review rerun at the shell review.");
  if (action === "configure" && (!graph || Object.keys(config ?? {}).length) &&
      (!interior || workflowHumanApproval(run) && config?.breakpoint === false || config?.engine !== undefined && config.engine !== "scoped_v2")) {
    throw invalid("Replication configuration is fixed for human permits and scoped_v2.");
  }
  const gate = workflowShellReview(run, analysis);
  const committed = gate !== undefined && run.nodes[gate].status === "succeeded";
  const { earlyPlan, suffix, connected } = workflowInteriorRouting(run);
  if (graph && committed && (suffix || workflowShellSource(graph))) requireStrictShell(row, approvedShellMarker);
  if (interior && !graph) {
    if (!connected) throw invalid("Strict interior requires a connected continuation.");
    if (!(earlyPlan && workflowRunConfig(run, id, "layout"))) requireStrictShell(row, approvedShellMarker);
  }
  if (!interior && (action === "rerun" && committed || action === "rollback" && suffix)) {
    throw invalid("Roll back interior output and detach the strict interior before revisiting its approved shell.");
  }
  if (!administrative && workflowReferenceFor(run)?.approved !== true) throw invalid("Approve the reference at G0 before planning.");
}

export function requireReplicationRun(run: WorkflowRun, analysis?: WorkflowGraphAnalysis) {
  if (workflowRunScope(run) !== workflowRootScope) throw invalid("Replication requires a workflow graph in the root scope.");
  const { order, inputs } = compiledRunGraph(run, analysis);
  const stages = replicationStages(run);
  const humanApproval = workflowHumanApproval(run);
  if (![stages.brief, stages.layout, stages.review].every(id => inputs[id]?.REFERENCE_PACK === stages.reference) ||
      inputs[stages.build]?.MACRO_GUIDES !== stages.layout || inputs[stages.review]?.CANDIDATE_SCENE !== stages.build) {
    throw invalid("Replication requires evidence connections to the brief, layout and shell review.");
  }
  for (const id of order) {
    if (id === stages.reference) continue;
    const node = run.nodes[id];
    if (!node.enabled) continue;
    const layout = workflowRunConfig(run, id, "layout");
    const human = humanApproval && (Boolean(layout) || id === stages.review);
    if (node.engine !== "scoped_v2" || human && !node.breakpoint ||
        (!workflowIsInterior(run, id, analysis) && node.breakpoint !== human)) {
      throw invalid("Active replication stages require the run's breakpoint policy and the scoped_v2 engine.");
    }
  }
}

const hashKeys = ["candidateHash", "packHash", "cameraHash", "checklistHash"] as const;
function currentG2Acceptance(run: WorkflowRun, candidateId: string, hashes: ReplicationHashes | undefined) {
  const receipt = run.replication?.evidence?.receipt;
  return receipt?.version === 1 && receipt.scopeId === workflowRootScope && hashes &&
    hashKeys.every(key => typeof hashes[key] === "string" && /^[a-f0-9]{64}$/u.test(hashes[key])) &&
    sameWorkflowValue(receipt.hashes, hashes) &&
    replicationAcceptanceBasis(workflowHumanApproval(run), run.replication?.acceptance, candidateId, hashes);
}

export function requireReplicationApproval(run: WorkflowRun, gate: Exclude<WorkflowApprovalCommand, "approve">, submitted: WorkflowArtifact | undefined,
  command: WorkflowRunCommand, context: WorkflowTransitionContext) {
  const { caller, domain, replicationApproval, sceneMarker, layoutApproval, projectSize } = context;
  const actor = replicationApprovalActor(run, caller, gate);
  const automatic = actor.kind === "system";
  if (!replicationApproval || replicationApproval.gate !== gate || automatic &&
      (command.operation !== gate || !sameWorkflowValue(domain?.approvalActor, actor) || !isWorkflowAutomaticApproval(context.automaticApproval, caller))) {
    throw invalid(automatic ? `Service-issued approval at ${gate} is required.` : `Human approval at ${gate} is required.`);
  }
  if (replicationApproval.gate === "G2") {
    const decision = context.automaticApproval;
    if (automatic && (decision?.basis !== "structural" || !submitted || !("report" in submitted) ||
        submitted.report.candidateId !== decision.candidateId || submitted.report.resourceFingerprint !== decision.resourceFingerprint ||
        !sameWorkflowValue(run.replication?.acceptance?.actor, actor) || run.replication?.acceptance?.basis !== "structural")) {
      throw invalid("G2 approval requires the current structural inspection and its issued evidence.");
    }
    return;
  }
  if (automatic && (context.automaticApproval?.basis !== "layout" || !sameWorkflowValue(run.replication?.layoutApproval?.approvedBy, actor))) {
    throw invalid("G1 requires a verified frozen layout and camera approval.");
  }
  if (sceneMarker === undefined) throw invalid("G1 approval requires an atomic layout scene write.");
  if (!submitted || !("macro" in submitted) || !sameWorkflowValue(submitted.requiredBounds, replicationApproval.size) ||
      layoutApproval && !sameWorkflowValue(layoutApproval.size, replicationApproval.size) ||
      command.artifact && !sameWorkflowValue(submitted,
        { ...command.artifact, scopeId: command.artifact.scopeId ?? workflowRunScope(run) })) {
    throw invalid("G1 approval requires the exact submitted layout draft and its declared size.");
  }
  if (projectSize && !sameWorkflowValue(replicationApproval.size, projectSize) &&
      !(layoutApproval?.confirmExpansion ?? replicationApproval.confirmExpansion)) {
    throw invalid("Confirm the required expansion to approve G1.");
  }
}

export function recordStrictShell(row: StoredWorkflowRun, sceneMarker: string, candidateId: string,
  approval: WorkflowTransitionContext["replicationApproval"]) {
  const acceptance = row.run.replication?.acceptance;
  if (approval?.gate !== "G2" || approval.candidateId !== candidateId || !currentG2Acceptance(row.run, candidateId, approval.hashes)) {
    throw invalid("G2 requires a current four-hash receipt for the committed candidate.");
  }
  row.strictShell = { marker: sceneMarker, candidateId, hashes: approval.hashes, ...(acceptance && { acceptance }) };
}

/** The scene authority independently checks that the live lock still belongs to this committed G2 candidate. */
export function requireStrictShell(row: StoredWorkflowRun, marker: string | null | undefined) {
  const { run, shellMarker, strictShell } = row;
  const gate = workflowShellReview(run);
  const built = workflowSucceededArtifact(run, gate && workflowCandidateSource(run, gate));
  const report = workflowSucceededArtifact(run, gate);
  const acceptance = run.replication?.acceptance;
  const hashes = strictShell?.hashes ?? run.replication?.evidence?.receipt?.hashes;
  if (!marker || shellMarker !== marker || !built || !("candidate" in built) || !report || !("report" in report) ||
      report.report.candidateId !== built.candidate.candidateId ||
      !sameWorkflowValue(strictShell?.acceptance, acceptance) || !currentG2Acceptance(run, built.candidate.candidateId, hashes) ||
      strictShell && (strictShell.marker !== marker || strictShell.candidateId !== built.candidate.candidateId)) {
    throw invalid("The strict interior requires the current shell committed by G2.");
  }
}

/** Validates the reference draft and the G0 human decision against the saved pack. */
export function applyReferenceTransition(row: StoredWorkflowRun, referenceId: string, action: WorkflowRunCommand["action"], operation: string,
  domain: NonNullable<WorkflowTransitionContext["domain"]>, caller: WorkflowCaller, authority?: WorkflowTransitionContext["repairAuthority"],
  analysis?: WorkflowGraphAnalysis) {
  const { run } = row;
  const reference = domain.reference;
  const existing = workflowReferenceFor(run, undefined, referenceId);
  const node = workflowReferenceNode(run, referenceId);
  const strict = run.preset === "replication";
  const running = workflowHasRunningStage(run);
  const revisingReference = operation === "reference" && action === "configure";
  if (running) throw invalid("A current reference pack is required.");
  if (revisingReference && !reference && !strict) {
    if (run.graph.edges.some(edge => edge.from === referenceId && edge.type === "STYLE_REFERENCE")) {
      throw invalid("Detach the style reference connections before clearing the reference.");
    }
    assertWorkflowPlanningRestart(row, referenceId, authority, analysis);
    delete run.artifacts[referenceId];
    run.nodes[referenceId].status = "ready";
    return;
  }
  if (reference?.scopeId !== workflowRootScope) {
    throw invalid("A current reference pack is required.");
  }
  validateReferenceArtifact(reference, { mode: strict ? "strict" : "style" }, { instanceId: referenceId });
  if (revisingReference && !reference.approved) {
    const gate = workflowShellReview(run);
    if (strict && (existing?.approved && caller !== "user" || gate && run.nodes[gate].status === "succeeded")) {
      throw invalid("Roll back the committed shell before revising G0. An approved reference requires human revision.");
    }
    assertWorkflowPlanningRestart(row, referenceId, authority, analysis);
    if (existing?.approved !== reference.approved || !sameWorkflowValue(existing.reference, reference.reference)) {
      invalidateDownstream(row, referenceId, undefined, analysis);
      if (strict && existing?.approved) for (const id of workflowDownstreamOf(run, referenceId, analysis)) {
        const stage = run.nodes[id];
        stage.status = "ready";
        stage.attempt = 0;
        delete stage.inputHash;
        delete stage.stalePartIds;
        delete stage.staleGuideIds;
      }
    }
    const draft = { nodeId: referenceId, status: strict ? "awaiting_review" : "succeeded", enabled: true, attempt: (node?.attempt ?? 0) + 1 } as const;
    Object.assign(run.nodes[referenceId], draft);
  } else if (operation === "G0" && action === "approve" && strict && !existing?.approved &&
      node?.status === "awaiting_review" && reference.approved &&
      sameWorkflowValue(existing?.reference, reference.reference) && domain.replication?.referenceApproval) {
    const actor = replicationApprovalActor(run, caller, "G0");
    const signed = domain.replication.referenceApproval;
    if (actor.kind === "system" && (!sameWorkflowValue(domain.approvalActor, actor) ||
        signed.actorId !== actor.actorId || !sameWorkflowValue(signed.actor, actor) || signed.caller !== caller)) {
      throw invalid("G0 requires a service-issued reference approval.");
    }
    Object.assign(run.nodes, { [referenceId]: { ...node, status: "succeeded" } });
  } else {
    throw invalid("A current reference draft and human approval at G0 are required.");
  }
  run.artifacts[referenceId] = reference;
}

export function requireFailedReplicationRetryBase({ run, shellMarker, strictShell }: StoredWorkflowRun, nodeId: WorkflowNodeId,
  generation: number, analysis?: WorkflowGraphAnalysis) {
  if (shellMarker || strictShell) throw invalid("The replication shell is already committed.");
  if (workflowRunConfig(run, nodeId, "review", analysis)) {
    const candidate = pendingCandidate(run, nodeId, analysis);
    requireCandidateBase(candidate, generation, run.baseMarker);
    if (!sameWorkflowValue([candidate.nodeId, candidate.projectId], [workflowCandidateSource(run, nodeId, analysis), run.projectId])) {
      throw invalid("The construction candidate no longer belongs to the current review.");
    }
  }
}

function requireBareReplicationRerun({ guideIds, partIds, operation }: WorkflowRunCommand,
  { domain, replicationRepairRule, sceneMarker }: WorkflowTransitionContext) {
  if ([guideIds, partIds, operation, domain, replicationRepairRule, sceneMarker].some(value => value !== undefined)) {
    throw invalid("Retrying a failed execution or reinspecting its candidate requires an empty rerun.");
  }
}

export function applyReplicationRerun(row: ExecutionRow, node: WorkflowNodeState, command: WorkflowRunCommand,
  context: WorkflowTransitionContext, analysis?: WorkflowGraphAnalysis) {
  const { run, execution } = row;
  const { nodeId, status } = node;
  const { projectGeneration, repairAuthority, replicationReinspection } = context;
  if (status === "failed") {
    requireBareReplicationRerun(command, context);
    if (replicationReinspection || execution?.attempt || !workflowFailedReplicationRetry(run, nodeId, analysis)) {
      throw invalid("Only the current failed replication execution can be retried with an empty rerun.");
    }
    const generations = [repairAuthority?.generation, execution?.generation];
    if (generations.some(baseGeneration => !workflowProjectionHeadMatches(run,
      { revision: projectGeneration, baseMarker: repairAuthority?.marker, baseGeneration }))) {
      throw invalid("The saved workflow scene is stale.");
    }
    requireFailedReplicationRetryBase(row, nodeId, projectGeneration, analysis);
    assertWorkflowPlanningRestart(row, nodeId, repairAuthority, analysis);
    return reopenStage(node);
  }
  if (replicationReinspection) return reopenReplicationInspection(row, command, context, analysis);
  if (!workflowHumanApproval(run)) {
    if (command.operation !== "repair") throw invalid("Automatic replication reruns require a current authorized repair or reinspection.");
    if (nodeId === replicationStages(run).layout) {
      return reopenPendingReplicationLayout(row, command, context, analysis);
    }
  }
  if (nodeId !== workflowShellReview(run, analysis)) {
    throw invalid("Continue the targeted replication repair or route it through shell review.");
  }
  return rerunInspectionReview(row, command, context, analysis);
}

function reopenPendingReplicationLayout(row: StoredWorkflowRun, command: WorkflowRunCommand,
  context: WorkflowTransitionContext, analysis?: WorkflowGraphAnalysis) {
  const { nodeId, guideIds, partIds, operation } = command;
  if (operation !== "repair" || !context.domain || !guideIds || partIds) {
    throw invalid("Use the current blocking check to repair an unapplied G1 layout.");
  }
  const draft = workflowArtifactWith(row.run, nodeId, "macro", workflowRootScope);
  requirePendingReplicationLayoutRepair(row, nodeId, guideIds, context.projectGeneration,
    context.repairAuthority, draft?.requiredBounds, analysis);
  reopenFeedbackTarget(row, nodeId, "staleGuideIds", guideIds, analysis);
  return nodeId;
}

function reopenReplicationInspection(row: StoredWorkflowRun, command: WorkflowRunCommand,
  context: WorkflowTransitionContext, analysis?: WorkflowGraphAnalysis) {
  const { run } = row, { nodeId } = command;
  replicationApprovalActor(run, context.caller, "G2 reinspection");
  requireBareReplicationRerun(command, context);
  const { candidate } = pendingInspection(run, nodeId, context.projectGeneration, analysis);
  const reinspection = requireReplicationReinspection(run, nodeId, candidate.candidateId, analysis);
  const { evidence: _evidence, acceptance: _acceptance, ...state } = run.replication ?? { budgets: [] };
  run.replication = { ...state, reinspection };
  run.checkReceipts = run.checkReceipts?.filter(entry => entry.nodeId !== candidate.nodeId || entry.scopeId !== workflowRootScope);
  delete run.artifacts[nodeId];
  return reopenStage(run.nodes[nodeId]);
}

export function rerunInspectionReview(row: StoredWorkflowRun, command: WorkflowRunCommand,
  { projectGeneration, replicationRepairRule: rule, repairAuthority }: WorkflowTransitionContext, analysis?: WorkflowGraphAnalysis) {
  const { run } = row, { nodeId, guideIds } = command;
  let { partIds } = command;
  if (rule === undefined && (guideIds === undefined) === (partIds === undefined)) {
    throw invalid("Review can rerun either selected guideIds or selected partIds on the current shell candidate.");
  }
  if (guideIds !== undefined) {
    const { target, guides } = requireWorkflowLayoutRepair(row, nodeId, projectGeneration, repairAuthority, analysis);
    const ids = repairIds(guideIds, "guideIds", guides.map(guide => guide.guideId));
    reopenFeedbackTarget(row, target, "staleGuideIds", ids, analysis);
    return target;
  }
  const { report, candidate } = pendingInspection(run, nodeId, projectGeneration, analysis);
  const producer = workflowCandidateSource(run, nodeId, analysis)!;
  const layoutId = workflowMacroGuideSource(run, producer, analysis);
  const layout = workflowArtifactWith(run, layoutId, "macro");
  if (!layout) throw invalid("Replication repair requires the approved layout.");
  const guides = new Set(layout.macro.guides.map(guide => guide.guideId));
  if (rule !== undefined) {
    partIds = replicationInspectionRepair(candidate, report, layout.macro, rule)?.partIds;
    if (!partIds) throw invalid("Replication repair requires current hard findings with exact editable construction parts.");
  }
  const known = candidate.ownership.filter(part =>
    guides.has(part.guideId) && candidate.affectedPartIds.includes(part.partId)).map(part => part.partId);
  const ids = repairIds(partIds, "partIds", known);
  if (workflowReviewFeedback(run, nodeId, analysis)?.build !== producer) {
    throw invalid(`Connect the ${nodeId} → ${producer} inspection feedback before rerunning it.`);
  }
  workflowRequireAttempt(run, run.nodes[producer], analysis);
  reopenFeedbackTarget(row, producer, "stalePartIds", ids, analysis);
  return producer;
}

function repairIds(raw: unknown, field: "guideIds" | "partIds", ids: readonly string[]) {
  const known = new Set(ids);
  const selected = [...new Set(list(raw, field, guideLimit, 1).map(id => label(id, field)))].sort();
  if (selected.some(id => !known.has(id))) throw invalid(`Repair requires current ${field} in the selected target and write scope.`);
  return selected;
}

function reopenFeedbackTarget(row: StoredWorkflowRun, target: WorkflowNodeId, stale: "staleGuideIds" | "stalePartIds", ids: string[],
  analysis?: WorkflowGraphAnalysis) {
  invalidateDownstream(row, target, undefined, analysis);
  const node = row.run.nodes[target];
  node[stale] = ids;
  reopenStage(node);
}

function reopenStage(node: WorkflowNodeState) {
  node.status = "ready";
  delete node.inputHash;
  delete node.error;
  return node.nodeId;
}
