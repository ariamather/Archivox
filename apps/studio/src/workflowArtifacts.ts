import { analyzeWorkflowRunGraph, projectRunToProtocol, workflowCurrentInstance } from "../../../packages/core/src/workflowRunProjection.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";
import { applyWorkflowGuidePatch, validateInteriorLayoutSpec, validateMacroSpatialSpec, validateWorkflowSceneState,
  type PartBox, type Position, type SceneHistory } from "../../../packages/core/src/index.ts";
import { definedFields, integer, isPlainWorkflowRecord, label as string, list, mapPosition } from "../../../packages/core/src/workflowGeometry.ts";
import { readSemanticPlan as readPlan } from "../../../packages/core/src/workflowModules/brief.ts";
import { isWorkflowInstance } from "../../../packages/core/src/workflowGraph.ts";
import { workflowModuleRegistry, type NodeInstance, type WorkflowTypeId } from "../../../packages/core/src/workflowModules/index.ts";
import { validateReplicationReferencePack } from "../../../packages/core/src/workflowReplicationValidation.ts";
import { workflowHumanApproval, workflowPendingWaivableFindings, type WorkflowWaivableFinding, runInspectionVerdict, workflowReferenceFor, workflowReferenceNode, workflowRunScope, type InteriorLayoutSpec, type MacroSpatialSpec, type SemanticPlan, type WorkflowArtifact,
  type WorkflowCandidate, type WorkflowCommitNode, type WorkflowGuide, type WorkflowInspectionReport, type WorkflowNodeId, type WorkflowSceneState }
  from "../../../packages/core/src/workflow.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { workflowCandidateGate, workflowInstanceInRun, workflowInstanceState, workflowIsInterior, workflowIsReference, workflowRunConfig } from "./workflowRunGraph.ts";
import { changedOwnershipRanges } from "@voxel/workflow-kernel/workflowOwnershipRanges";
import { assertWorkflowWrite } from "@voxel/workflow-kernel/agentProgramsV2Model";
import { assertGuideBox, type BuildContext } from "./buildContext.ts";
import { assertFreePlotScope, freePlotCanvasScope } from "./workflowFreePlot.ts";
import { containsBuildPosition } from "@voxel/workflow-kernel/buildInspection";
import { workflowMarker, type ExecutionRow } from "./workflowExecutionStorage.ts";
import { workflowEffectiveGate } from "./workflowHumanGate.ts";
import type { WorkflowAutomaticApproval } from "./workflowApprovalAuthority.ts";
import { workflowRepairAuthority } from "./workflowLayoutRepairPolicy.ts";
import { workflowOrdinaryReviewProgress } from "./workflowOrdinaryReviewRepair.ts";
import type { WorkflowHost } from "./workflowEndpoint.ts";
import { workflowInspectionResourceFingerprint } from "./workflowInspectionWorker.ts";
import { workflowCatalogFingerprint } from "@voxel/workflow-kernel/workflowPalette";
import { workflowViewPosition, workflowReview } from "./workflowSavedViews.ts";
import { asHex, canonicalWorkflowEvidence } from "../../../packages/core/src/workflowEvidenceId.ts";
import type { WorkflowProjectionContext } from "../../../packages/core/src/workflowRunArtifacts.ts";
import workflowTools from "../../relay/generated/workflow-limits.json" with { type: "json" };

export { integer, string };

export function record(value: unknown, name: string): Record<string, unknown> {
  if (!isPlainWorkflowRecord(value)) {
    throw new TypeError(name + " must be an object.");
  }
  return value;
}

export function fields(input: Record<string, unknown>, allowed: readonly string[], path = "input") {
  for (const key of Object.keys(input)) if (!allowed.includes(key)) throw new TypeError(path + "." + key + ": Unexpected workflow field");
}

export function strings(value: unknown, name: string, max = 64): string[] {
  const values = list(value, name, max, 1).map((entry, index) => string(entry, name + "[" + index + "]"));
  if (new Set(values).size !== values.length) throw new Error("Duplicate " + name + ".");
  return values;
}

export function readSemanticPlan(value: unknown): SemanticPlan {
  const path = "input.plan";
  return readPlan(record(value, path), path);
}

function checkChanged<T>(before: readonly T[] | undefined, after: readonly T[] | undefined, key: (value: T) => string, check: (value: T) => void) {
  const later = new Map((after ?? []).map(entry => [key(entry), entry]));
  for (const previous of before ?? []) {
    const id = key(previous);
    const current = later.get(id);
    if (!sameWorkflowValue(previous, current)) {
      check(previous);
      if (current) check(current);
    }
    later.delete(id);
  }
  for (const added of later.values()) check(added);
}

export function verifyGuideScope(context: BuildContext, before: WorkflowSceneState, after: WorkflowSceneState) {
  const checkBox = (box: PartBox) => assertGuideBox(context, box);
  const checkPoint = (point: Position) => checkBox({ min: point, max: point });
  checkChanged(before.guides, after.guides, guide => guide.guideId, guide => guide.boxes.forEach(checkBox));
  checkChanged(before.macro?.storeys, after.macro?.storeys, level => level.storeyId, level => checkBox(level.floor));
  const previous = before.interiorPlan ?? before.interior, next = after.interiorPlan ?? after.interior;
  checkChanged(before.interior?.permits, after.interior?.permits, permit => permit.apertureId, permit => permit.boxes.forEach(checkBox));
  checkChanged(previous?.clearances, next?.clearances, clearance => clearance.guideId, clearance => clearance.boxes.forEach(checkBox));
  checkChanged(previous?.portals, next?.portals, portal => portal.portalId, portal => checkPoint(portal.position));
  checkChanged(previous?.mechanicalAxes, next?.mechanicalAxes, axis => axis.guideId, ({ from, to }) =>
    checkBox({ min: { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), z: Math.min(from.z, to.z) },
      max: { x: Math.max(from.x, to.x), y: Math.max(from.y, to.y), z: Math.max(from.z, to.z) } }));
  if (!sameWorkflowValue(previous?.entry, next?.entry)) {
    if (previous) checkPoint(previous.entry);
    if (next) checkPoint(next.entry);
  }
}

export function planGuideState(nodeId: WorkflowNodeId, input: unknown, context: BuildContext,
  scene: WorkflowSceneState, retiredGuides: readonly WorkflowGuide[] = [], macroMarker?: string,
  scope: "exterior" | "interior" = "exterior"): { artifact: WorkflowArtifact; state: WorkflowSceneState } {
  const prior = scope === "exterior" ? scene.macro?.guides : (scene.interiorPlan ?? scene.interior)?.guides;
  let artifact: WorkflowArtifact, state: WorkflowSceneState, upsert: WorkflowGuide[];
  if (scope === "exterior") {
    const macro = validateMacroSpatialSpec(input, context.size);
    artifact = { nodeId, macro };
    upsert = macro.guides;
    state = { ...scene, macro };
    if (scene.interiorPlan && !sameWorkflowValue(scene.macro, macro)) {
      delete state.interiorPlan;
      delete state.interior;
    }
  } else {
    if (!scene.macro || !macroMarker && !scene.shellLock) throw new Error("Interior planning requires a committed exterior shell.");
    const interior = validateInteriorLayoutSpec(input, { macro: scene.macro, shellLock: macroMarker ? undefined : scene.shellLock, macroMarker,
      ownership: scene.ownership, size: context.size });
    artifact = { nodeId, interior };
    upsert = interior.guides;
    state = { ...scene };
    if (macroMarker) {
      state.interiorPlan = interior;
      delete state.interior;
    } else {
      state.interior = interior;
      delete state.interiorPlan;
    }
  }
  const owned = new Set([...prior ?? [], ...retiredGuides].map(guide => guide.guideId));
  const nextIds = new Set(upsert.map(guide => guide.guideId));
  if (upsert.some(guide => !owned.has(guide.guideId) && scene.guides.some(existing => existing.guideId === guide.guideId))) {
    throw new Error("A workflow guide ID belongs to another plan.");
  }
  state.guides = applyWorkflowGuidePatch(scene.guides, { upsert,
    remove: (prior ?? []).map(guide => guide.guideId).filter(id => !nextIds.has(id)) }, context.size);
  state = validateWorkflowSceneState(state, context.size);
  verifyGuideScope(context, scene, state);
  return { artifact, state };
}

export function verifyOwnershipScope(context: BuildContext, before: WorkflowSceneState["ownership"], after: WorkflowSceneState["ownership"]) {
  if (!context.writeRange && !context.writeMask) return;
  for (const box of changedOwnershipRanges(before, after)) assertGuideBox(context, box);
}

/** Check changed voxels and ownership layers under the live write scope. */
export function verifyCandidateScope(context: BuildContext, before: WorkflowSceneState, candidate: WorkflowCandidate, checkCanvas = false) {
  const scopes = [context];
  if (checkCanvas && (context.canvasRange || context.canvasMask || context.sharedSelection)) scopes.push(freePlotCanvasScope(context));
  for (const scope of scopes) {
    for (const change of candidate.changes) {
      if (!containsBuildPosition(scope.projectBounds, change)) throw new Error("Candidate extends outside this workflow project.");
      assertWorkflowWrite(scope, change);
    }
    verifyOwnershipScope(scope, before.ownership, candidate.ownership);
  }
}

export function verifyConstructionScope(context: BuildContext, scene: WorkflowSceneState, candidate: WorkflowCandidate, plot: boolean) {
  if (plot) assertFreePlotScope(context);
  verifyCandidateScope(context, scene, candidate, plot);
}

const encoder = new TextEncoder();

type ProtocolResult = Pick<ReturnType<typeof summarizeWorkflow>, "run" | "protocol">;

async function protocolFingerprint(json: string) {
  return asHex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(json))));
}

function fitsWorkflowResponse(value: unknown) {
  const serialized = JSON.stringify(value), budget = workflowTools.limits.readBytes;
  return serialized.length * 3 <= budget || serialized.length <= budget && encoder.encode(serialized).length <= budget;
}

/** Keep ordinary responses inline and bind oversized protocol pages to the requested view. */
export async function workflowProtocolResponse<T extends ProtocolResult>(result: T, projectionNodeId?: string) {
  const { run } = result;
  if (!run || fitsWorkflowResponse(result)) return result;
  const cursor = async (value: unknown) => ({ runId: run.runId, runVersion: run.runVersion,
    fingerprint: await protocolFingerprint(canonicalWorkflowEvidence(value)), offset: 0 });
  const paged = { ...result, protocol: null, protocolPage: { ...await cursor(result.protocol),
    ...definedFields({ projectionNodeId }) } };
  if (fitsWorkflowResponse(paged)) return paged;

  // Long target labels and many findings can fill the envelope even after the DTO has moved to pages.
  const artifactsPage = await cursor(run.artifacts);
  const artifacts = { ...run.artifacts };
  const gate = run.currentInstance, artifact = gate && artifacts[gate];
  if (gate && artifact?.report?.waivableFindings.length) {
    const report = artifact.report;
    const compact = { ...report, waivableFindings: [], waivableFindingCount: report.waivableFindings.length, waivableFindingsTruncated: true };
    artifacts[gate] = { ...artifact, report: compact };
  }
  const summary = { ...paged, run: { ...run, artifacts, artifactsPage } };
  if (!fitsWorkflowResponse(summary)) summary.run.artifacts = {};
  return summary;
}

export function workflowProjectionNode(value: unknown) {
  if (!isWorkflowInstance(value)) throw new TypeError("Invalid workflow projection node ID.");
  return value;
}

export function readWorkflowProtocolPage(query: unknown): Record<string, unknown> & { projectionNodeId?: string } {
  const page = record(query, "Workflow protocol page");
  fields(page, ["runId", "runVersion", "fingerprint", "offset", "projectionNodeId"], "protocolPage");
  return { ...page, projectionNodeId: Object.hasOwn(page, "projectionNodeId") ? workflowProjectionNode(page.projectionNodeId) : undefined };
}

export async function workflowProtocolPage(result: ProtocolResult, page: ReturnType<typeof readWorkflowProtocolPage>) {
  if (!result.run || result.run.runId !== page.runId || result.run.runVersion !== page.runVersion) {
    throw new Error("The workflow protocol page has expired. Read the current run.");
  }
  let json = canonicalWorkflowEvidence(result.protocol);
  if (page.fingerprint !== await protocolFingerprint(json)) {
    json = canonicalWorkflowEvidence(result.run.artifacts);
    if (page.fingerprint !== await protocolFingerprint(json)) throw new Error("The workflow protocol page has expired. Read the current run.");
  }
  const offset = integer(page.offset, "protocolPage.offset", 0, json.length - 1);
  // UTF-16 offsets also round-trip a surrogate pair split across two JSON strings.
  const chunk = json.slice(offset, offset + 16_384);
  const next = offset + chunk.length;
  return { runId: result.run.runId, runVersion: result.run.runVersion, fingerprint: page.fingerprint, offset, chunk,
    ...definedFields({ projectionNodeId: page.projectionNodeId }),
    nextOffset: next < json.length ? next : null };
}

function bounded<T>(entries: readonly T[], limit: number, bytes: number): T[] {
  const list: T[] = [];
  for (const entry of entries) {
    if (list.length >= limit) break;
    bytes -= encoder.encode(JSON.stringify(entry)).byteLength + 1;
    if (bytes < 0) break;
    list.push(entry);
  }
  return list;
}

export function reportMetadata(report: WorkflowInspectionReport, verdict: ReturnType<typeof runInspectionVerdict>,
  waivableFindings: WorkflowWaivableFinding[] = []) {
  const issues = bounded(report.issues.map(({ positions, repairPositions: _repairPositions, ...issue }) => ({ ...issue,
    ...(positions && { positions: positions.slice(0, 8) }) })), 20, 5_000);
  const { assessment, ...metadata } = report;
  const targets = bounded(assessment?.targets ?? [], 32, 8_000);
  return { ...metadata, ...(assessment && { assessment: { ...assessment, targets }, targetsTruncated: targets.length < assessment.targets.length }),
    waivableFindings, verdict, issues, issueCount: report.issues.length, issuesTruncated: report.issues.length > issues.length,
    hardErrors: report.issues.filter(issue => issue.severity === "error").length,
    views: bounded(report.views, 64, 10_000), viewCount: report.views.length };
}

function compactLoftGuide(guide: WorkflowGuide) {
  const { guideId, kind, boxes, loftProfile } = guide;
  if (!loftProfile) return guide;
  return { guideId, kind, ...definedFields({ parentId: guide.parentId }),
    envelope: { min: mapPosition(axis => Math.min(...boxes.map(box => box.min[axis]))),
      max: mapPosition(axis => Math.max(...boxes.map(box => box.max[axis]))) },
    loftProfile: { kind: loftProfile.kind, sliceCount: loftProfile.slices.length } };
}

export function layoutMetadata(plan: MacroSpatialSpec | InteriorLayoutSpec) {
  // Derive a read-time reference height so editing a wing never freezes a guessed global eave in history.
  if ("storeys" in plan && plan.eaveY === undefined) {
    const main = plan.guides.find(g => g.kind === "mass" && !g.parentId) ?? plan.guides.find(g => g.kind === "shell");
    if (main?.boxes.length) plan = { ...plan, eaveY: main.roofProfile?.eaveY ?? Math.max(...main.boxes.map(box => box.max.y)) };
  }
  const guideCount = plan.guides.length;
  const guides = plan.guides.map(compactLoftGuide);
  const hasLofts = plan.guides.some(guide => guide.loftProfile);
  // Leave room for both plans, candidates and reports in the provider's tool response.
  const projected = { ...plan, guides, guideCount, ...(hasLofts && { truncated: true }) };
  if (encoder.encode(JSON.stringify(projected)).byteLength <= 16_000) return projected;
  const summary = { guideCount, truncated: true,
    guides: bounded(guides.map(guide => "boxes" in guide ? { ...guide, boxes: guide.boxes.slice(0, 4) } : guide), 32, 4_998) };
  if ("storeys" in plan) return { ...summary, front: plan.front, eaveY: plan.eaveY,
    storeys: bounded(plan.storeys, 24, 2_000), bays: plan.bays && bounded(plan.bays, 24, 2_000) };
  return { ...summary, baseMarker: plan.baseMarker, entry: plan.entry,
    permits: bounded(plan.permits.map(permit => ({ ...permit, boxes: permit.boxes.slice(0, 4) })), 24, 3_000),
    portals: bounded(plan.portals, 24, 3_000),
    clearances: bounded(plan.clearances.map(clearance => ({ ...clearance, boxes: clearance.boxes.slice(0, 4) })), 24, 3_000),
    mechanicalAxes: bounded(plan.mechanicalAxes, 24, 3_000) };
}

type PlanningFacet = "macro" | "interior" | "plan" | "palette" | "base";
type ArtifactSummary = { nodeId: WorkflowNodeId; report?: ReturnType<typeof reportMetadata>; [key: string]: unknown };

function describePlanningArtifact<K extends PlanningFacet>(key: K,
  describe: (artifact: Extract<WorkflowArtifact, Record<K, unknown>>) => Record<string, unknown>) {
  return { key, describe: (artifact: WorkflowArtifact): ArtifactSummary => ({
    nodeId: artifact.nodeId, ...describe(artifact as Extract<WorkflowArtifact, Record<K, unknown>>),
  }) };
}

const planningArtifactSummaries = [
  describePlanningArtifact("macro", ({ macro, delivery, requiredBounds }) => ({
    macro: layoutMetadata(macro), ...(delivery && { delivery }), ...(requiredBounds && { requiredBounds }),
  })),
  describePlanningArtifact("interior", ({ interior }) => ({ interior: layoutMetadata(interior) })),
  describePlanningArtifact("plan", ({ plan }) => ({ plan: {
    ...plan, brief: plan.brief.slice(0, 1024), components: bounded(plan.components, 64, 3_000),
  } })),
  describePlanningArtifact("palette", ({ palette }) => ({ palette: {
    ...palette, roles: bounded(palette.roles, 64, 9_000), roleCount: palette.roles.length,
  } })),
  describePlanningArtifact("base", ({ base }) => ({ base })),
];

export function workflowLayoutPage(row: ExecutionRow | undefined, query: unknown) {
  const input = record(query, "Workflow layout query");
  fields(input, ["nodeId", "collection", "offset"]);
  const { nodeId, collection } = input;
  if (!row || row.archived) throw new Error("The saved workflow layout is unavailable.");
  if (!isWorkflowInstance(nodeId) || !Object.hasOwn(row.run.nodes, nodeId) || !workflowRunConfig(row.run, nodeId, "layout")) {
    throw new Error("A workflow layout query requires a layout instance in the active run.");
  }
  const artifact = row.run.artifacts[nodeId];
  const layout = artifact && ("macro" in artifact ? artifact.macro : "interior" in artifact ? artifact.interior : undefined);
  if (!layout) throw new Error("The saved workflow layout is unavailable.");

  const collections: Record<string, readonly unknown[]> = "storeys" in layout
    ? { guides: layout.guides, storeys: layout.storeys, bays: layout.bays ?? [] }
    : { guides: layout.guides, portals: layout.portals, clearances: layout.clearances, mechanicalAxes: layout.mechanicalAxes, permits: layout.permits };
  if (typeof collection !== "string" || !Object.hasOwn(collections, collection)) throw new Error("Unknown workflow layout collection.");
  const entries = collections[collection];
  const offset = input.offset === undefined ? 0 : integer(input.offset, "layout offset", 0, entries.length);
  const items = bounded(entries.slice(offset), 64, 64_000);
  const next = offset + items.length;
  return { runId: row.run.runId, runVersion: row.run.runVersion, nodeId, collection, offset, items,
    total: entries.length, nextOffset: next < entries.length ? next : null };
}

export type WorkflowSummaryHistory = Pick<SceneHistory, "version" | "revision" | "entryMeta" | "workflowState">;

export async function workflowSummaryResources(host: WorkflowHost, row: ExecutionRow | undefined, context: BuildContext,
  approval?: WorkflowAutomaticApproval) {
  const catalogHash = row && await workflowCatalogFingerprint(context.blockCatalog && { ...context.blockCatalog });
  const hasInspection = row && Object.values(row.run.artifacts).some(artifact => artifact && "report" in artifact);
  const resourceFingerprint = hasInspection
    ? await workflowInspectionResourceFingerprint(host.previews?.(), context.templateDataVersion, catalogHash) : undefined;
  if (approval && approval.basis !== "layout" && approval.resourceFingerprint !== resourceFingerprint) {
    throw new Error("The inspection resources have changed. Rerun inspection before approving this candidate.");
  }
  return { catalogHash, resourceFingerprint };
}

export async function summarizeCurrentWorkflow(host: WorkflowHost, row: ExecutionRow | undefined, context: BuildContext,
  history: WorkflowSummaryHistory, generation = context.revision, projectionNodeId?: string,
  analysis?: WorkflowGraphAnalysis, approval?: WorkflowAutomaticApproval) {
  const { catalogHash, resourceFingerprint } = await workflowSummaryResources(host, row, context, approval);
  return summarizeWorkflow(row, generation, history, context.contextRevision, catalogHash, resourceFingerprint, projectionNodeId, analysis, context);
}

function acceptedCandidate(row: ExecutionRow, id: string, candidateId: string, analysis: WorkflowGraphAnalysis) {
  const gate = workflowCandidateGate(row.run, id, analysis);
  return !!gate && row.execution?.accepted?.[gate]?.candidateId === candidateId && row.run.nodes[gate].status === "succeeded";
}

export function workflowDisplayNodeState(row: ExecutionRow, id: string, currentInstance: string | null,
  stale: boolean, analysis: WorkflowGraphAnalysis) {
  const state = row.run.nodes[id], artifact = row.run.artifacts[id];
  if (stale && (id === currentInstance || artifact && ("report" in artifact || "candidate" in artifact && state.attempt > 0))) {
    return { ...state, status: "stale" as const };
  }
  if (state.status === "succeeded" && artifact && "candidate" in artifact &&
      !acceptedCandidate(row, id, artifact.candidate.candidateId, analysis)) return { ...state, status: "awaiting_review" as const };
  return state;
}

export function workflowSummaryFacts(row: ExecutionRow, generation: number, history: WorkflowSummaryHistory,
  catalogHash?: string, resourceFingerprint?: string, analysis = analyzeWorkflowRunGraph(row.run), scope?: BuildContext) {
  const { run, execution } = row;
  const marker = workflowMarker(history);
  const stale = run.baseMarker !== marker || execution !== undefined && execution.generation !== generation;
  const currentInstance = workflowCurrentInstance(run, analysis);
  const projectionContext = { revision: generation, baseGeneration: execution?.generation, accepted: execution?.accepted, catalogHash,
    baseMarker: marker, resourceFingerprint, size: scope?.size };
  const currentState = currentInstance ? workflowDisplayNodeState(row, currentInstance, currentInstance, stale, analysis) : null;
  const humanApproval = workflowHumanApproval(run);
  const waitsForHuman = !!currentInstance && humanApproval && (
    workflowEffectiveGate(run, currentInstance, currentInstance, analysis).requiresHuman && currentState?.status === "awaiting_review" ||
    run.preset === "replication" && workflowIsReference(run, currentInstance, analysis));
  const repairAuthority = workflowRepairAuthority(history, marker, generation, scope);
  const progress = stale ? { stopReason: { code: "stale_workflow", message: "The saved workflow scene changed. Reread the project before continuing." } } :
    workflowOrdinaryReviewProgress(row, currentInstance, projectionContext, analysis, repairAuthority);
  const status = stale ? "stale" : waitsForHuman || progress.stopReason ? "waiting_for_user" : currentState?.status ?? "succeeded";
  const facts = { analysis, stale, currentInstance, currentState, humanApproval, progress, status, projectionContext, repairAuthority };
  return { ...facts, currentReport: currentInstance ? workflowReportFacts(row, currentInstance, history, facts) : undefined };
}

export function workflowReportFacts(row: ExecutionRow, id: string, history: WorkflowSummaryHistory,
  { stale, projectionContext, analysis }: { stale: boolean; analysis: WorkflowGraphAnalysis;
    projectionContext: WorkflowProjectionContext & { revision: number; baseMarker: string } }) {
  const artifact = row.run.artifacts[id];
  if (!artifact || !("report" in artifact)) return;
  const { report } = artifact;
  const review = workflowReview(row, id);
  const current = workflowViewPosition(row, id, review, history, projectionContext.revision, projectionContext.baseMarker) !== undefined;
  const findings = !stale && current && !row.execution?.attempt && projectionContext.resourceFingerprint
    ? workflowPendingWaivableFindings(row.run, report, projectionContext, analysis) : [];
  return { report, current, findings, verdict: runInspectionVerdict(row.run, report, projectionContext, analysis) };
}

export function summarizeWorkflow(row: ExecutionRow | undefined, generation: number,
  history: WorkflowSummaryHistory, contextRevision: number, catalogHash?: string, resourceFingerprint?: string,
  projectionNodeId?: string, analysis?: WorkflowGraphAnalysis, scope?: BuildContext,
  facts?: ReturnType<typeof workflowSummaryFacts>, selectedProtocol?: ReturnType<typeof projectRunToProtocol>) {
  const revision = { revision: generation, contextRevision };
  if (!row || row.archived) return { run: null, protocol: null, status: "ready", ...revision };
  const { run, execution } = row;
  facts ??= workflowSummaryFacts(row, generation, history, catalogHash, resourceFingerprint, analysis, scope);
  const { stale, currentInstance, projectionContext, progress, humanApproval, status } = facts;
  analysis = facts.analysis;
  const protocol = selectedProtocol ?? projectRunToProtocol(run, projectionContext, { currentInstance, projectionNodeId }, analysis);
  const nodes: Record<WorkflowNodeId, (typeof run.nodes)[string] & { contract?: import("../../../packages/core/src/workflowModules/types.ts").WorkflowNodeAgentContract }> =
    Object.fromEntries(Object.keys(run.nodes).map(id => [id, structuredClone(workflowDisplayNodeState(row, id, currentInstance, stale, facts.analysis))]));
  const artifacts: Partial<Record<WorkflowNodeId, ArtifactSummary>> = {};
  const pinnedReports: Partial<Record<WorkflowCommitNode, unknown>> = {};
  const latestApprovals = new Map(execution?.history?.filter(entry => !entry.reverted)
    .map(entry => [entry.nodeId, entry.approval]));
  for (const artifact of Object.values(run.artifacts)) {
    if (!artifact) continue;
    const { nodeId } = artifact;
    if ("candidate" in artifact) {
      const candidate = artifact.candidate;
      const accepted = acceptedCandidate(row, nodeId, candidate.candidateId, analysis);
      const { candidateId, baseMarker, baseGeneration, engine, summary, affectedPartIds, changes, ownership } = candidate;
      const ids = bounded(affectedPartIds, 64, 3_000), byPart = new Map(ownership.map(part => [part.partId, part.guideId]));
      const metadata = { candidateId, baseMarker, baseGeneration, engine, summary, accepted: !!accepted,
        ...(candidate.catalogHash && { catalogHash: candidate.catalogHash }),
        stale: stale || run.nodes[nodeId].status !== "succeeded",
        affectedPartIds: ids, partCount: affectedPartIds.length, mutationCount: changes.length,
        parts: bounded(ids.map(partId => ({ partId, guideId: byPart.get(partId) })), 64, 3_000),
        ...(ids.length === 1 && { guideId: byPart.get(ids[0]) }) };
      artifacts[nodeId] = { nodeId, candidate: metadata };
    } else if ("report" in artifact) {
      const gate = artifact.nodeId;
      const { current, findings, verdict } = (gate === currentInstance ? facts.currentReport : workflowReportFacts(row, gate, history, facts))!;
      const report = reportMetadata(artifact.report, verdict, findings);
      if (stale || !current) {
        pinnedReports[gate] = { nodeId, report };
      } else {
        const approval = execution?.accepted?.[gate]?.approval;
        artifacts[nodeId] = { nodeId, report, ...(approval && { approval }) };
      }
    } else {
      const projection = planningArtifactSummaries.find(({ key }) => key in artifact);
      const approval = latestApprovals.get(nodeId);
      if (projection) artifacts[nodeId] = { ...projection.describe(artifact),
        ...(nodes[nodeId].status === "succeeded" && approval?.basis === "layout" && { approval }) };
    }
  }
  let shellLock;
  const active = currentInstance && workflowInstanceInRun(run, currentInstance, analysis);
  if (active && (active.typeId === "layout" || active.typeId === "build") && workflowIsInterior(run, active.id, analysis)) {
    const scene = history.workflowState();
    if (scene.shellLock) {
      const { baseMarker, partIds } = scene.shellLock;
      const guideByPart = new Map(scene.ownership.map(part => [part.partId, part.guideId]));
      const parts = bounded(partIds.map(partId => ({ partId, guideId: guideByPart.get(partId) })), 64, 5_000);
      shellLock = { baseMarker, parts, partCount: partIds.length };
    }
  }
  const latestFeedback = run.currentInstance && execution?.feedback?.[run.currentInstance];
  const feedback = execution?.feedback && Object.fromEntries(bounded(
    [...(latestFeedback ? [[run.currentInstance, latestFeedback]] : []),
      ...Object.entries(execution.feedback).filter(([node]) => node !== run.currentInstance)], 8, 6_000));
  const { checkReceipts, replication, waivers, ...summary } = run;
  const receiptSummary = bounded(waivers ?? [], 32, 8_000);
  const { stopReason, reviewRepair } = progress;
  return { ...revision, status, protocol, ...(stopReason && { stopReason }), run: { ...summary, humanApproval, ...workflowGraphSummary(run, analysis), currentInstance, nodes, artifacts, pinnedReports,
    ...(reviewRepair && { reviewRepair }),
    ...(replication?.acceptance && { replicationAcceptance: replication.acceptance }),
    ...(waivers && { waivers: receiptSummary, waiverCount: waivers.length, waiversTruncated: receiptSummary.length < waivers.length }),
    ...(feedback && { feedback }), ...(shellLock && { shellLock }) } };
}

const instanceRoles = { base: "base", reference: "reference", brief: "plan", palette: "plan", layout: "layout", build: "build", review: "commit" };

function instancePorts<K extends WorkflowTypeId>(instance: NodeInstance<K>) {
  const { inputs, outputs } = workflowModuleRegistry[instance.typeId].ports(instance.config);
  return { inputs: inputs.map(port => port.type), outputs };
}

/** Public graph discovery. Isolated critic queries use their own evidence-only projection. */
export function workflowGraphSummary(run: ExecutionRow["run"], analysis = analyzeWorkflowRunGraph(run)) {
  const { graph, compiled } = analysis;
  const reference = workflowReferenceNode(run);
  const scopeId = workflowRunScope(run);
  const instances = compiled.order.map(id => {
    const state = workflowInstanceState(run, id);
    const status = { scopeId, enabled: state?.enabled ?? false, status: state?.status ?? "disabled" };
    const instance = analysis.instance(id);
    const interiorBasis = compiled.interiorBasis[id];
    return { ...instance, ...instancePorts(instance), role: instanceRoles[instance.typeId], ...status,
      ...(interiorBasis && { interiorBasis }) };
  });
  const recipients = graph.edges.filter(edge => edge.from === reference?.nodeId && edge.type === "STYLE_REFERENCE").map(edge => edge.to);
  const artifact = workflowReferenceFor(run);
  const pack = recipients.length && artifact ? validateReplicationReferencePack(artifact.reference) : undefined;
  const styleReference = pack?.mode === "style" ? { recipients, references: pack.references,
    cues: pack.checklist.map(item => item.label) } : undefined;
  return { instances, connections: graph.edges, ...(styleReference && { styleReference }) };
}
