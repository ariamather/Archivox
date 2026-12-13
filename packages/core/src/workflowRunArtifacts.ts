import { workflowRootScope, workflowRunScope } from "./workflowScope.ts";
import type { WorkflowArtifact, WorkflowCandidate, WorkflowInspectionReport, WorkflowNodeId, WorkflowNodeState, WorkflowRun, WorkflowSize } from "./workflow.ts";
import { isInteriorLayout, workflowConnectedSource, type WorkflowGraph, type WorkflowPortType } from "./workflowGraph.ts";
import { type WorkflowGraphAnalysis } from "./workflowGraphAnalysis.ts";
import type { NodeInstance, ProtocolProjectionFacets } from "./workflowModules/types.ts";
import { invalid, matchingFields, readOptional, sameWorkflowValue } from "./workflowGeometry.ts";
import { validateWorkflowDelivery, type WorkflowDelivery } from "./workflowInspection.ts";
import { workflowPlanningInputsFrom } from "./workflowPlanningProjection.ts";

/** Read-side subset for a workflow graph. */
type ProjectionArtifact<B extends string, G extends string> = Partial<Omit<ProtocolProjectionFacets, "candidate" | "report">> & {
  nodeId?: string;
  scopeId?: string;
  approved?: boolean;
  candidate?: WorkflowCandidate<B>;
  report?: WorkflowInspectionReport<G, string>;
};

export type WorkflowProjectionRun<B extends string = string, G extends string = string> =
  Pick<WorkflowRun, "runId" | "scopeId" | "projectId" | "baseMarker" | "preset" | "originTemplate" | "shellSource" | "shellDiffApproval" | "waivers"> & {
    graph: WorkflowGraph;
    currentInstance: string | null;
    nodes: Readonly<Record<string, Pick<WorkflowNodeState, "enabled" | "status"> & Partial<Pick<WorkflowNodeState, "engine" | "inspection">>>>;
    artifacts: Readonly<Partial<Record<string, ProjectionArtifact<B, G>>>>;
  };

function scopedArtifact<B extends string, G extends string>(run: WorkflowProjectionRun<B, G>, id: string,
  scopeId = workflowRunScope(run)) {
  const artifact = run.artifacts[id];
  if (!artifact || (artifact.scopeId ?? workflowRootScope) !== scopeId) return;
  if (artifact.nodeId === id) return artifact as ProjectionArtifact<B, G> & { nodeId: string };
}

function approvedScopedArtifact<B extends string, G extends string>(run: WorkflowProjectionRun<B, G>, id: string) {
  if (isApprovedNode(run.nodes[id])) return scopedArtifact(run, id);
}

function isApprovedNode(node: WorkflowProjectionRun["nodes"][string] | undefined) {
  return node?.enabled && node.status === "succeeded";
}

function reviewMacroDelivery(run: WorkflowProjectionRun, gate: string, analysis?: WorkflowGraphAnalysis) {
  const inputs = workflowPlanningInputsFrom(gate, projectionInputSource(run, analysis));
  if (!inputs.candidate || !inputs.macro) return;
  const layout = approvedScopedArtifact(run, inputs.macro);
  if (!layout?.macro) invalid(`${gate}.delivery`, `requires approved macro guides from ${inputs.macro}`);
  return layout.delivery;
}

function sameDelivery(left: WorkflowDelivery, right: WorkflowDelivery) {
  if (left.kind !== "walkable" || right.kind !== "walkable") return left.kind === right.kind;
  const targets = new Map(right.targets.map(target => [target.id, target]));
  return sameWorkflowValue(left.entry, right.entry) && left.targets.length === right.targets.length &&
    left.targets.every(target => sameWorkflowValue(target, targets.get(target.id)));
}

/** Resolve the approved macro declaration and the review's own declaration against the live project. */
export function workflowReviewDelivery(run: WorkflowProjectionRun, gate: string, size?: WorkflowSize, analysis?: WorkflowGraphAnalysis) {
  const review = run.graph.instances.find(instance => instance.id === gate);
  if (review?.typeId !== "review") invalid(`${gate}.delivery`, "expected a review instance");
  const read = (value: unknown) => readOptional(value, "delivery", raw => validateWorkflowDelivery(raw, size));
  const macro = read(reviewMacroDelivery(run, gate, analysis));
  const configured = read(review.config.delivery);
  if (macro && configured && !sameDelivery(macro, configured)) {
    invalid(`${gate}.delivery`, "conflicts with the approved macro delivery");
  }
  return macro ?? configured ?? { kind: "structure" as const };
}

export function workflowProjectedReviewDelivery(run: WorkflowProjectionRun, gate: string, size?: WorkflowSize, analysis?: WorkflowGraphAnalysis) {
  try {
    return workflowReviewDelivery(run, gate, size, analysis);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
}

function planningDelivery(run: WorkflowProjectionRun, instance: NodeInstance, historical: boolean,
  macro: ProjectionArtifact<string, string> | undefined, analysis?: WorkflowGraphAnalysis, size?: WorkflowSize) {
  if (macro?.macro && instance.typeId === "layout") return macro.delivery ?? { kind: "structure" as const };
  if (historical) return;
  const gate = instance.typeId === "review" ? instance.id : pairedReviewId(run.graph, instance, analysis);
  if (gate !== undefined) return workflowProjectedReviewDelivery(run, gate, size, analysis);
}

function pairedReviewId(graph: WorkflowGraph, instance: NodeInstance, analysis?: WorkflowGraphAnalysis) {
  if (instance.typeId !== "build") return;
  if (analysis) return analysis.candidateGate(instance.id);
  return graph.edges.find(edge => edge.from === instance.id && edge.type === "CANDIDATE_SCENE")?.to;
}

function visibleReference(run: WorkflowProjectionRun, id: string, artifact: ProjectionArtifact<string, string> | undefined) {
  const pack = artifact?.reference;
  const instance = run.graph.instances.find(instance => instance.id === id);
  if (instance?.typeId !== "reference" || pack?.mode !== instance.config.mode) return;
  if (pack.mode === "style" ? run.nodes[id]?.status === "succeeded" : artifact?.approved) return pack;
}

function planningReference(run: WorkflowProjectionRun, id: string | undefined, historical: boolean) {
  if (!id) return;
  const artifact = historical ? scopedArtifact(run, id) : approvedScopedArtifact(run, id);
  return visibleReference(run, id, artifact);
}

/** Each facet has an independent producer. Selecting a producer can also show its own approved output. */
export function workflowPlanningFacets(run: WorkflowProjectionRun, instance: NodeInstance, historical = false,
  analysis?: WorkflowGraphAnalysis, size?: WorkflowSize) {
  const inputs = workflowPlanningInputsFrom(instance.id, projectionInputSource(run, analysis));
  // A retained artifact identifies its own producer. A later rewire can no longer establish its old inputs.
  const artifact = (id: string | undefined) => {
    if (id === undefined) return;
    if (!historical) return approvedScopedArtifact(run, id);
    if (id === instance.id) return scopedArtifact(run, id);
  };
  const palette = artifact(instance.typeId === "palette" ? instance.id : inputs.palette)?.palette;
  const planId = instance.typeId === "brief" ? instance.id : inputs.brief;
  const plan = (!inputs.palette || palette ? artifact(planId)?.plan : undefined) ?? null;
  const macroArtifact = artifact(instance.typeId === "layout" && instance.config.scope === "exterior" ? instance.id : inputs.macro);
  const interiorArtifact = artifact(isInteriorLayout(instance) ? instance.id : inputs.interior);
  const baseArtifact = artifact(instance.typeId === "base" ? instance.id : inputs.shell);
  const reference = planningReference(run, instance.typeId === "reference" ? instance.id : historical ? undefined : inputs.reference, historical);
  return { planSourceId: plan ? planId! : null, plan, palette, macro: macroArtifact?.macro, interior: interiorArtifact?.interior,
    delivery: planningDelivery(run, instance, historical, macroArtifact, analysis, size),
    base: baseArtifact?.base, reference };
}

export { workflowRootScope, workflowRunScope };

export function workflowArtifactForNode(run: WorkflowRun, id: WorkflowNodeId, scopeId = workflowRunScope(run)): WorkflowArtifact | undefined {
  return scopedArtifact(run, id, scopeId) as WorkflowArtifact | undefined;
}

/** Return a scoped, producer-bound envelope only if it contains the requested module output. */
export function workflowArtifactWith<K extends keyof ProtocolProjectionFacets>(run: WorkflowRun, id: string | undefined, key: K,
  scopeId = workflowRunScope(run)) {
  if (id === undefined) return;
  const artifact = workflowArtifactForNode(run, id, scopeId);
  if (artifact && key in artifact) return artifact as Extract<WorkflowArtifact, Record<K, unknown>>;
}

export function approvedArtifact<Id extends WorkflowNodeId>(run: WorkflowRun, id: Id) {
  return approvedScopedArtifact(run, id) as WorkflowArtifact | undefined;
}

export interface WorkflowProjectionContext {
  size?: WorkflowSize;
  revision?: number;
  baseGeneration?: number;
  baseMarker?: string;
  resourceFingerprint?: string;
  catalogHash?: string;
  accepted?: Partial<Record<string, { candidateId: string; generation: number; marker: string; verdict: "pass"; scopeId?: string }>>;
}

function bindingMatches<T>(expected: T | undefined, value: T) {
  return expected === undefined || expected === value;
}

function generationMatches(context: WorkflowProjectionContext, generation: number) {
  return [context.revision, context.baseGeneration].every(value => bindingMatches(value, generation));
}

export function workflowProjectionHeadMatches(run: WorkflowProjectionRun, context: WorkflowProjectionContext) {
  return bindingMatches(context.baseMarker, run.baseMarker) &&
    (context.revision === undefined || bindingMatches(context.baseGeneration, context.revision));
}

function projectionInputSource(run: WorkflowProjectionRun, analysis?: WorkflowGraphAnalysis) {
  return analysis
    ? (id: string, port: WorkflowPortType) => analysis.compiled.inputs[id]?.[port]
    : (id: string, port: WorkflowPortType) => workflowConnectedSource(run.graph.edges, id, port);
}

function reportMatchesCandidate<G extends string>(report: WorkflowInspectionReport<G, string> | undefined, gate: string,
  candidateId: string): report is WorkflowInspectionReport<G, string> {
  return report != null && matchingFields(report, { nodeId: gate, candidateId }, ["nodeId", "candidateId"]) &&
    report.assessment?.source !== "scene";
}

/** Only a matching commit receipt can move a candidate from its construction base to the committed head. */
export function workflowReviewPair<B extends string, G extends string>(run: WorkflowProjectionRun<B, G>, gate: string,
  context: WorkflowProjectionContext = {}, analysis?: WorkflowGraphAnalysis) {
  if (!workflowProjectionHeadMatches(run, context)) return;
  const source = projectionInputSource(run, analysis);
  const build = source(gate, "CANDIDATE_SCENE");
  if (!build) return;
  const candidate = approvedScopedArtifact(run, build)?.candidate;
  if (!candidate || !run.nodes[gate]?.enabled) return;
  if (!sameWorkflowValue([candidate.nodeId, candidate.projectId, candidate.engine], [build, run.projectId, run.nodes[build].engine])) return;
  const paletteId = source(build, "ROLE_PALETTE");
  const palette = paletteId ? approvedScopedArtifact(run, paletteId)?.palette : undefined;
  if (paletteId && !palette) return;
  const boundCatalog = candidate.catalogHash ?? palette?.catalogHash;
  if (!bindingMatches(context.catalogHash, boundCatalog)) return;
  const report = scopedArtifact(run, gate)?.report;
  const matches = reportMatchesCandidate(report, gate, candidate.candidateId);
  // Older reports can still document an approval without a resource binding. Issuing waivers requires that binding.
  const resourcesChanged = report?.resourceFingerprint !== undefined && !bindingMatches(context.resourceFingerprint, report.resourceFingerprint);
  const currentReport = resourcesChanged ? undefined : report;
  const status = run.nodes[gate].status;
  if (status === "stale") return;
  if (status === "succeeded") {
    const receipt = context.accepted?.[gate];
    const generation = candidate.baseGeneration + 1;
    if (!matches || !generationMatches(context, generation) || !bindingMatches(receipt?.scopeId, workflowRunScope(run))) return;
    if (!sameWorkflowValue([receipt?.verdict, receipt?.candidateId, receipt?.marker, receipt?.generation],
      ["pass", candidate.candidateId, run.baseMarker, generation])) return;
    return { candidate, boundCatalog, report: currentReport, accepted: true };
  }
  if (candidate.baseMarker !== run.baseMarker || !generationMatches(context, candidate.baseGeneration)) return;
  if (status === "awaiting_review" && matches) return { candidate, boundCatalog, report: currentReport, accepted: false };
  return { candidate, boundCatalog, report: undefined, accepted: false };
}

/** Expose retained evidence only for an explicitly selected review with its stored candidate. */
export function workflowHistoricalReviewPair<B extends string, G extends string>(run: WorkflowProjectionRun<B, G>, gate: string, analysis?: WorkflowGraphAnalysis) {
  const build = projectionInputSource(run, analysis)(gate, "CANDIDATE_SCENE");
  if (!build) return;
  const candidate = scopedArtifact(run, build)?.candidate;
  const report = scopedArtifact(run, gate)?.report;
  if (!candidate || !matchingFields(candidate, { nodeId: build, projectId: run.projectId }, ["nodeId", "projectId"]) ||
      !reportMatchesCandidate(report, gate, candidate.candidateId)) return;
  return { candidate, report, boundCatalog: candidate.catalogHash, accepted: false };
}
