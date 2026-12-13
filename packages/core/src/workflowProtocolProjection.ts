import { workflowHistoricalReviewPair, workflowPlanningFacets, workflowProjectionHeadMatches,
  workflowReviewPair, type WorkflowProjectionRun, type WorkflowProjectionContext } from "./workflowRunArtifacts.ts";
import { workflowEvidenceId } from "./workflowEvidenceId.ts";
import { workflowInspectionDecision } from "./workflowAssessment.ts";
import { type WorkflowGraphAnalysis } from "./workflowGraphAnalysis.ts";
import { currentWorkflowTemplate } from "./workflowPlanningProjection.ts";
import { isWorkflowFeedbackEdge } from "./workflowGraph.ts";
import { shellCandidateApproved } from "./workflowShellConflict.ts";
import type { NodeInstance } from "./workflowModules/types.ts";
import type { WorkflowCandidate, WorkflowInspectionReport } from "./workflow.ts";

export type { WorkflowProjectionContext, WorkflowProjectionRun } from "./workflowRunArtifacts.ts";

/** Summarize visible ownership and bind its template entities by part, position, length and stored byte digest. */
function candidateProjection(candidate: WorkflowCandidate<string>, paletteHash?: string) {
  const { candidateId, nodeId, projectId, baseMarker, baseGeneration, catalogHash, engine, affectedPartIds, summary, ownership } = candidate;
  const ownershipSummary = { partCount: ownership.length, spanCount: 0, cellCount: 0, entityCount: 0 };
  const entities: string[] = [];
  for (const { partId, spans } of ownership) {
    ownershipSummary.spanCount += spans.length;
    for (const { start, length, entityHash } of spans) {
      ownershipSummary.cellCount += length;
      if (entityHash !== undefined) {
        ownershipSummary.entityCount += length;
        entities.push(JSON.stringify([partId, start.x, start.y, start.z, length, entityHash]));
      }
    }
  }
  const entityHash = entities.length ? workflowEvidenceId(["visible-entities-v1", entities.sort()]) : null;
  return { nodeId, candidateId, projectId, baseMarker, baseGeneration, catalogHash: catalogHash ?? paletteHash ?? null,
    engine, affectedPartIds, summary, ownershipSummary, entityHash, shellConflictDiff: candidate.shellConflictDiff };
}

function reportProjection(report: WorkflowInspectionReport<string, string>) {
  const { nodeId, candidateId, resourceFingerprint, coverage, counts, emptyBuild, evidenceError } = report;
  return { nodeId, candidateId, resourceFingerprint, coverage, counts, emptyBuild, evidenceError };
}

/** Detach the public DTO and omit undefined fields, including in artifacts from earlier runs. */
function protocolSnapshot<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export interface WorkflowProjectionOptions {
  /** Use the cursor already computed for the returned node contract, including an explicit null. */
  currentInstance?: string | null;
  projectionNodeId?: string;
  archived?: boolean;
}

interface WorkflowProjectionSelection {
  instance?: NodeInstance;
  pair?: ReturnType<typeof workflowReviewPair>;
  facets?: ReturnType<typeof workflowPlanningFacets>;
  historical?: boolean;
}

function selectProjection(run: WorkflowProjectionRun, context: WorkflowProjectionContext, options: WorkflowProjectionOptions,
  analysis?: WorkflowGraphAnalysis): WorkflowProjectionSelection {
  const instances = run.graph.instances;
  const headMatches = workflowProjectionHeadMatches(run, context);
  const currentInstance = options.currentInstance !== undefined ? options.currentInstance : run.currentInstance;
  const selectedId = options.projectionNodeId ?? currentInstance;
  const instance = instances.find(node => node.id === selectedId);
  if (options.projectionNodeId !== undefined && !instance) throw new Error("Unknown workflow projection node: " + options.projectionNodeId);
  const pairFor = (id: string) => workflowReviewPair(run, id, context, analysis);
  const facetsFor = (node: NonNullable<WorkflowProjectionSelection["instance"]>, historical = false) =>
    workflowPlanningFacets(run, node, historical, analysis, context.size);
  const edges = run.graph.edges;
  if (instance) {
    const gateFor = (build: string) => analysis ? analysis.candidateGate(build)
      : edges.find(edge => edge.type === "CANDIDATE_SCENE" && edge.from === build)?.to;
    const gate = instance.typeId === "review" ? instance.id : instance.typeId === "build" ? gateFor(instance.id) : undefined;
    const state = run.nodes[instance.id];
    const pair = gate ? pairFor(gate) : undefined;
    const historical = options.projectionNodeId !== undefined && (!headMatches || state?.status === "stale" || state?.enabled === false ||
      gate !== undefined && state?.status === "succeeded" && !pair);
    return { instance, pair: pair ?? (historical && gate ? workflowHistoricalReviewPair(run, gate, analysis) : undefined),
      facets: headMatches || historical ? facetsFor(instance, historical) : undefined, historical };
  }
  if (selectedId != null || !headMatches) return {};
  const nonterminal = new Set(edges.filter(edge => !isWorkflowFeedbackEdge(edge) && run.nodes[edge.to]?.enabled).map(edge => edge.from));
  const reviews = instances.flatMap(node => {
    if (node.typeId !== "review" || nonterminal.has(node.id)) return [];
    const pair = pairFor(node.id);
    return pair?.accepted ? [{ instance: node, pair }] : [];
  });
  if (reviews.length === 1) {
    const [{ instance, pair }] = reviews;
    return { instance, pair, facets: facetsFor(instance) };
  }
  const plans = instances.flatMap(node => {
    if (node.typeId !== "brief") return [];
    const facets = facetsFor(node);
    return facets.plan ? [{ instance: node, facets }] : [];
  });
  return plans.length === 1 ? plans[0] : {};
}

/** A read-only view over one cursor and its inputs. */
export function projectRunToProtocol(run: WorkflowProjectionRun, context: WorkflowProjectionContext = {}, options: WorkflowProjectionOptions = {},
  analysis?: WorkflowGraphAnalysis) {
  const { instance, pair, facets, historical } = selectProjection(run, context, options, analysis);
  const { plan = null, planSourceId = null, macro, delivery, palette, interior, base: importedBase, reference } = facets ?? {};
  const projectionNodeId = instance?.id ?? null;
  const projectionStatus = options.archived || historical ? "historical" : projectionNodeId === null ? "unselected" : "current";
  const selectableNodeIds = planSourceId === null ? run.graph.instances.map(node => node.id) : undefined;
  const candidate = pair ? candidateProjection(pair.candidate, pair.boundCatalog) : null;
  const report = pair?.report;
  const brief = { graphTemplate: currentWorkflowTemplate(run.graph), originTemplate: run.originTemplate,
    plan, macro, delivery, palette, interior, reference };
  const headGeneration = pair && pair.candidate.baseGeneration + Number(pair.accepted);
  const baseGeneration = context.baseGeneration ?? headGeneration ?? null;
  const base = { projectId: run.projectId, revision: context.revision ?? baseGeneration, baseMarker: run.baseMarker,
    baseGeneration, shellSource: run.shellSource, importedBase, catalogHash: context.catalogHash ?? candidate?.catalogHash ?? palette?.catalogHash ?? null };
  const diff = candidate?.shellConflictDiff;
  const approvedDiff = projectionStatus === "current" && shellCandidateApproved(candidate, run);
  const authorization = diff && projectionStatus === "current" && { shellDiffApproved: approvedDiff, ...(approvedDiff && { shellDiffApproval: run.shellDiffApproval }) };
  const binding = diff && { candidateId: diff.candidateId, baseMarker: diff.baseMarker, baseGeneration: diff.baseGeneration,
    diffDigest: diff.diffDigest, shellSource: diff.shellSource, cellCount: diff.cells.length, clusterCount: diff.clusters.length };
  const review = report && pair ? { report: reportProjection(report), assessment: report.assessment ?? null, accepted: pair.accepted,
    ...workflowInspectionDecision(run, report, context, analysis), ...authorization, shellConflictDiff: binding } : null;
  return protocolSnapshot({ projectionNodeId, planSourceId, projectionStatus, selectableNodeIds, brief, base,
    candidate: candidate && { ...candidate, ...authorization }, review });
}
