import { approvedArtifact, workflowReviewDelivery } from "../../../../packages/core/src/workflowRunArtifacts.ts";
import { workflowPlanningInputs } from "../../../../packages/core/src/workflowPlanningProjection.ts";
import type { WorkflowBuildNode, WorkflowCommitNode, WorkflowRun, WorkflowSize } from "../../../../packages/core/src/workflow.ts";
import { fields, string } from "../workflowArtifacts.ts";
import { workflowBuildScopeAt } from "../workflowExecutionInterior.ts";
import { workflowInspectionResourceFingerprint } from "../workflowInspectionWorker.ts";
import { pendingCandidate } from "../workflowRunReview.ts";
import { compiledRunGraph, workflowRunConfig, workflowRunEdges } from "../workflowRunGraph.ts";
import { plannedOpenings } from "../workflowStarterProgram.ts";
import { assertStrictInteriorScene } from "./interior.ts";
import { activePalette } from "./palette.ts";
import type { NodeConfigMap } from "../../../../packages/core/src/workflowModules/types.ts";
import type { WorkflowRunner } from "./types.ts";
import type { SceneBlock, ScenePageRoot, SceneQueryHandle } from "../../../../packages/core/src/index.ts";
import { maxSnapshotRows } from "@voxel/workflow-kernel/workflowInspection";
import { readForTool, readToolBase, SceneToolCapacityError, sceneToolBudget, workflowToolQuery } from "../sceneToolRead.ts";
import { reviewInspectionRoot, usesInspectionOverlay } from "../workflowInspectionOverlay.ts";

function inspectionRepair(run: WorkflowRun, node: WorkflowCommitNode, build: WorkflowBuildNode, phase: NodeConfigMap["build"]["phase"]) {
  const layout = compiledRunGraph(run).reviewFeedback[node]?.layout;
  if (!layout) return { build };
  return phase === "interior" ? { build, layout } : { build, exterior: layout };
}

export function reviewGeometry(query: SceneQueryHandle, pinned: () => ScenePageRoot, changes: readonly SceneBlock[],
  baseRows: number, spans: number, size: WorkflowSize, signal?: AbortSignal) {
  const budget = sceneToolBudget("workflow review", { signal, maxBlocks: maxSnapshotRows, entities: false });
  let blocks: readonly SceneBlock[] | undefined;
  if (usesInspectionOverlay(baseRows, changes.length, spans)) {
    try {
      const root = reviewInspectionRoot(pinned(), changes, size, signal);
      return { baseRows: root.blockCount, input: { get blocks() { return blocks ??= readForTool(root, null, budget); } } };
    } catch (error) {
      if (!(error instanceof SceneToolCapacityError)) throw error;
      // Keep the original incomplete report when the overlay cannot be admitted.
    }
  }
  return { baseRows, input: { get blocks() { return blocks ??= readToolBase(query, changes, budget); }, changes } };
}

export const reviewRunner: WorkflowRunner<"review", WorkflowCommitNode> = {
  prepare({ context, history, input, node }, config) {
    fields(input, ["candidateId"]);
    const candidateId = Object.hasOwn(input, "candidateId") ? string(input.candidateId, "input.candidateId") : undefined;
    return async ({ run, readPreviews, signal, inspectCandidate }) => {
      if (!inspectCandidate) throw new Error("Review requires a workflow inspector.");
      const candidate = pendingCandidate(run, node);
      if (candidateId !== undefined && candidateId !== candidate.candidateId) {
        throw new Error("Inspection requires the current construction candidate.");
      }
      const build = candidate.nodeId;
      const { phase } = workflowRunConfig(run, build, "build")!;
      const scope = await workflowBuildScopeAt(run, build, history.workflowState(), context, history);
      if (phase === "interior") assertStrictInteriorScene(run, build, scope.scene);
      const { macro } = workflowPlanningInputs(workflowRunEdges(run), build);
      const plan = macro && approvedArtifact(run, macro);
      const approvedMacro = plan && "macro" in plan ? plan.macro : undefined;
      const repair = inspectionRepair(run, node, build, phase);
      const palette = await activePalette(run, context, node, candidate);
      const previews = readPreviews?.();
      const resourceFingerprint = await workflowInspectionResourceFingerprint(previews, context.templateDataVersion, palette.catalogHash);
      const query = workflowToolQuery(context.query);
      const spans = candidate.ownership.reduce((total, part) => total + part.spans.length, 0);
      const geometry = reviewGeometry(query, () => history.pinnedRoot, candidate.changes, history.blockCount, spans, context.size, signal);
      const report = await inspectCandidate(Object.assign(geometry.input, { candidate, nodeId: node, phase, repair, source: "candidate" as const,
        snapshot: { source: "candidate" as const, candidateId: candidate.candidateId, baseGeneration: candidate.baseGeneration, baseMarker: candidate.baseMarker },
        delivery: workflowReviewDelivery(run, node, context.size), size: context.size, templateDataVersion: context.templateDataVersion,
        macro: approvedMacro, interior: "approvedInterior" in scope ? scope.approvedInterior : undefined,
        reservedOpenings: "preplannedInterior" in scope && scope.preplannedInterior ? plannedOpenings(scope.preplannedInterior) : undefined,
        palette, inspection: run.nodes[node].inspection ?? config.inspection, previews, resourceFingerprint }), { signal, baseRows: geometry.baseRows });
      return { artifact: { nodeId: node, report: { ...report, resourceFingerprint } } };
    };
  },
};
