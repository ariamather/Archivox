import { workflowArtifactWith, workflowPlanningFacets, workflowReviewPair, type WorkflowProjectionContext } from "../../../packages/core/src/workflowRunArtifacts.ts";
import { runInspectionVerdict } from "../../../packages/core/src/workflowAssessment.ts";
import { interiorMatchesShell } from "../../../packages/core/src/workflowPlanning.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";
import type { projectRunToProtocol } from "../../../packages/core/src/workflowProtocolProjection.ts";
import { type WorkflowInstanceId } from "../../../packages/core/src/workflowGraph.ts";
import { workflowHumanApproval, type WorkflowCandidate, type WorkflowRun, type WorkflowSceneState } from "../../../packages/core/src/workflow.ts";
import { workflowModuleRegistry, type NodeInstance, type WorkflowContractContext, type WorkflowNodeAgentContract,
  type WorkflowTypeId } from "../../../packages/core/src/workflowModules/index.ts";
import type { WorkflowReviewVerdict } from "../../../packages/core/src/workflowModules/types.ts";
import type { ReferenceAssetMetadata } from "../../../packages/project-file/src/referenceAssets.ts";
import type { PartBox, Position } from "../../../packages/core/src/parts.ts";
import { assetReference } from "./workflowReplicationInputs.ts";
import { workflowEffectiveGate } from "./workflowHumanGate.ts";
import { workflowInspectionResourceFingerprint } from "./workflowInspectionWorker.ts";
import { analyzeWorkflowRunGraph } from "../../../packages/core/src/workflowRunProjection.ts";
import { buildUsesPlot, workflowCandidateSource, workflowInstanceInRun, workflowRunConfig } from "./workflowRunGraph.ts";
import { workflowBuildScope, type WorkflowBuildShell, type WorkflowBuildBounds } from "./workflowBuildScope.ts";
import { mapPosition } from "../../../packages/core/src/workflowGeometry.ts";
import { interiorShellReview } from "./workflowExecutionInterior.ts";
import { workflowConstructionBaseline } from "./workflowConstructionBaseline.ts";
import { workflowOrdinaryReviewRepairStop, workflowReviewBuildRoute, workflowReviewFeedback, workflowShellReviewPending } from "./workflowServiceRouting.ts";
import type { workflowLayoutRepairOptions } from "./workflowLayoutRepairPolicy.ts";
import { starterMaterials } from "./workflowStarter.ts";

type ContractData = Omit<WorkflowContractContext<unknown>, "instanceId" | "config">;
type Protocol = ReturnType<typeof projectRunToProtocol>;
type InspectionVerdict = NonNullable<Protocol["review"]>["verdict"];
export type ContractProjection = Partial<Pick<Protocol, "brief" | "candidate">> & {
  review?: { report: { candidateId: string; resourceFingerprint?: string }; verdict: InspectionVerdict } | null;
};

/** Bind per-node report metadata to the live candidate when the protocol shows another node. */
export async function workflowContractInspection(run: WorkflowRun, id: WorkflowInstanceId,
  report: { candidateId: string; resourceFingerprint?: string; verdict: InspectionVerdict } | undefined,
  binding: WorkflowProjectionContext, previews: Parameters<typeof workflowInspectionResourceFingerprint>[0],
  dataVersion: number | undefined, analysis: WorkflowGraphAnalysis): Promise<ContractProjection> {
  if (!report) return { review: null };
  const resourceFingerprint = report.resourceFingerprint === undefined ? undefined :
    await workflowInspectionResourceFingerprint(previews, dataVersion, binding.catalogHash);
  const pair = workflowReviewPair(run, id, { ...binding, resourceFingerprint }, analysis);
  return { review: pair?.report?.candidateId === report.candidateId ? { report, verdict: report.verdict } : null };
}

function describe<K extends WorkflowTypeId>(instance: NodeInstance<K>, data: ContractData) {
  return workflowModuleRegistry[instance.typeId].contract({ instanceId: instance.id, config: instance.config, ...data });
}

function currentReview(run: WorkflowRun, id: WorkflowInstanceId, candidate: WorkflowCandidate, analysis: WorkflowGraphAnalysis,
  projection?: ContractProjection) {
  const report = projection === undefined ? workflowReviewPair(run, id, {}, analysis)?.report : undefined;
  const review = projection === undefined && report ? { report, verdict: runInspectionVerdict(run, report, undefined, analysis) } : projection?.review;
  return review?.report.candidateId === candidate.candidateId ? review : undefined;
}

export function workflowReviewVerdicts(run: WorkflowRun, id: WorkflowInstanceId, candidate: WorkflowCandidate | undefined,
  analysis: WorkflowGraphAnalysis, projection?: ContractProjection, route = workflowReviewBuildRoute(run, id, analysis)): WorkflowReviewVerdict[] {
  if (!candidate || workflowShellReviewPending(run, candidate)) return [];
  const review = currentReview(run, id, candidate, analysis, projection);
  if (!workflowHumanApproval(run) && !review?.report.resourceFingerprint) return [];
  const verdicts: WorkflowReviewVerdict[] = [];
  if (review?.verdict.eligible) verdicts.push("pass");
  if (!route.issue && !workflowOrdinaryReviewRepairStop(run, id, analysis)) verdicts.push("fail");
  return verdicts;
}

type ContractOptions = {
  start?: Position;
  asset?: ReferenceAssetMetadata;
  projection?: ContractProjection;
  repair?: ReturnType<typeof workflowLayoutRepairOptions>;
  analysis?: WorkflowGraphAnalysis;
  reviewGuidance?: Pick<ContractData, "reviewTemplate" | "candidateSceneTools">;
  offersCommand?: (id: WorkflowInstanceId | undefined, action: "approve" | "rerun") => boolean;
  reconcileLayout?: boolean;
  baseline?: { marker: string; generation: number; catalogHash?: string };
  buildBounds?: WorkflowBuildBounds;
  buildShell?: WorkflowBuildShell;
  buildScope?: ReturnType<typeof workflowBuildScope>;

};

/** Read-time guidance for workflow.step.input, including the verdicts available at a pending review. */
export function workflowNodeContract(nodeId: WorkflowInstanceId, run: WorkflowRun, readScene: () => WorkflowSceneState,
  { start, asset, projection, repair, analysis = analyzeWorkflowRunGraph(run), reviewGuidance, offersCommand, reconcileLayout = false,
    baseline, buildBounds, buildShell, buildScope }: ContractOptions = {}): WorkflowNodeAgentContract {
  const instance = workflowInstanceInRun(run, nodeId, analysis);
  const { approval, awaitingReview, humanApproval, requiresHuman } = workflowEffectiveGate(run, nodeId, undefined, analysis);
  const approvalContext = { approval, humanApproval, requiresHuman: requiresHuman || reconcileLayout };
  if (instance.typeId === "reference") {
    return describe(instance, { ...approvalContext, reference: asset && assetReference(asset, "+z") });
  }
  const planning = projection?.brief ?? workflowPlanningFacets(run, instance, false, analysis);
  const plan = planning.plan ?? undefined;
  if (instance.typeId === "palette") {
    return describe(instance, { plan, materials: starterMaterials,
      planConnected: analysis.compiled.inputs[nodeId]?.SEMANTIC_PLAN !== undefined });
  }
  if (instance.typeId === "layout") {
    const { config } = instance;
    const port = config.scope === "exterior" ? "MACRO_GUIDES" : "INTERIOR_GUIDES";
    const catalogBuild = analysis.graph.edges.some(edge => edge.from === nodeId && edge.type === port &&
      workflowRunConfig(run, edge.to, "build", analysis)?.materials === "catalog");
    return describe(instance, { ...approvalContext, catalogBuild, start, guides: planning.macro?.guides,
      shellMarker: config.basis === "shell" ? readScene().shellLock?.baseMarker : undefined });
  }
  if (instance.typeId === "build") {
    return buildContract(instance, run, readScene(), planning, analysis, { baseline, buildBounds, buildShell, buildScope });
  }
  if (instance.typeId === "review") {
    if (approval === "G2") return describe(instance, approvalContext);
    const producer = workflowCandidateSource(run, nodeId, analysis);
    const candidate = workflowArtifactWith(run, producer, "candidate")?.candidate;
    const route = workflowReviewBuildRoute(run, nodeId, analysis);
    const offersApproval = offersCommand ? offersCommand(nodeId, "approve") : awaitingReview;
    const allowedVerdicts = offersApproval ? workflowReviewVerdicts(run, nodeId, candidate, analysis, projection, route) : [];
    const contract = describe(instance, { ...approvalContext, candidateId: candidate?.candidateId, allowedVerdicts, ...reviewGuidance,
      styleReference: styleReference(planning.reference), shellConflictDiff: projection?.candidate === undefined ? candidate?.shellConflictDiff : projection.candidate?.shellConflictDiff });
    const hint = awaitingReview && route.issue ? offersCommand?.(producer, "rerun")
      ? `${route.issue} To revise the candidate, use workflow.step with nodeId=${producer} and action=rerun, at most once for the affected parts, then execute construction and inspect again.`
      : `${route.issue} An authorized Studio user must intervene before construction can be retried.` : contract.hint;
    const feedback = workflowReviewFeedback(run, nodeId, analysis);
    const optional = ["feedback: string (1–2048)"];
    if (feedback?.build) optional.push(`partIds: current candidate part IDs at ${feedback.build}`);
    const guide = repair?.guides?.[0];
    let source = feedback?.layout ? repair?.issue : undefined;
    if (repair?.target) {
      optional.push(`guideIds: guide IDs at ${repair.target}, instead of partIds`);
      source = `Select guides from ${repair.target}, such as ${guide?.guideId}.`;
    }
    return { ...contract, hint, rerun: { required: [], optional, exampleInput: guide ? { guideIds: [guide.guideId] } : {}, source } };
  }
  return describe(instance, {});
}

function styleReference(pack: ReturnType<typeof workflowPlanningFacets>["reference"]) {
  if (pack?.mode === "style") return pack;
}

function readBuildScope(run: WorkflowRun, id: string, scene: WorkflowSceneState, analysis: WorkflowGraphAnalysis,
  { buildBounds, buildShell, buildScope }: ContractOptions) {
  if (buildScope || !buildBounds) return buildScope;
  try {
    return workflowBuildScope(run, id, scene, buildBounds, buildShell, analysis.compiled.inputs[id] ?? {});
  } catch {
    // A downstream contract can be requested before its inputs are available.
  }
}

function guideRanges(guides: readonly { guideId: string; boxes: readonly PartBox[] }[]) {
  return guides.map(({ guideId, boxes }) => {
    const min = mapPosition(axis => Math.min(...boxes.map(box => box.min[axis])));
    const max = mapPosition(axis => Math.max(...boxes.map(box => box.max[axis])));
    return { guideId, origin: min, bounds: { min, max } };
  });
}

function contractShellSource(scene: WorkflowSceneState, run: WorkflowRun) {
  if (scene.shellLock) return "shell_lock";
  if (scene.importedShellMarker) return "imported_shell";
  return run.shellSource;
}

function buildContract(instance: NodeInstance<"build">, run: WorkflowRun, scene: WorkflowSceneState,
  planning: Pick<ReturnType<typeof workflowPlanningFacets>, "macro" | "interior" | "plan" | "palette" | "reference">, analysis: WorkflowGraphAnalysis, options: ContractOptions) {
  const id = instance.id;
  const { stalePartIds } = run.nodes[id];
  const inputs = analysis.compiled.inputs[id] ?? {};
  const interior = instance.config.phase === "interior";
  const guidePort = interior ? "INTERIOR_GUIDES" : "MACRO_GUIDES";
  const scope = readBuildScope(run, id, scene, analysis, options);
  const plannedGuides = interior ? planning.interior?.guides : planning.macro?.guides;
  const guides = scope?.guides ?? (inputs[guidePort] === undefined ? undefined : plannedGuides);
  const { ownership } = workflowConstructionBaseline(run, id, scene, options.baseline);
  const view = scope?.scene ?? scene;
  const shellReviewId = interiorShellReview(run, id, view, analysis)?.gate;
  const permittedApertures = !!view.interior?.permits.length &&
    interiorMatchesShell(view.interior, view.shellLock?.baseMarker, view.shellLock?.partIds);
  const contract = describe(instance, { guides, ownership, stalePartIds, shellReviewId, shellSource: contractShellSource(view, run),
    defaultGuideId: scope?.defaultGuideId, implicitGuide: inputs[guidePort] === undefined,
    usesPlot: buildUsesPlot(run, id, analysis), permittedApertures, plan: planning.plan ?? undefined, palette: planning.palette,
    styleReference: styleReference(planning.reference) });
  return scope ? { ...contract, buildScope: { defaultGuideId: scope.defaultGuideId, guides: guideRanges(scope.guides) } } : contract;
}
