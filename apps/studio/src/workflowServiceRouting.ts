import { workflowHumanApproval, type WorkflowCandidate, type WorkflowCommitNode, type WorkflowRun }
  from "../../../packages/core/src/workflow.ts";
import { shellCandidateApproved } from "../../../packages/core/src/workflowShellConflict.ts";
import { type WorkflowInstanceId } from "../../../packages/core/src/workflowGraph.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";
import { compiledRunGraph, workflowAttemptIssue, workflowCandidateSource, workflowRunConfig } from "./workflowRunGraph.ts";
import { workflowArtifactWith } from "../../../packages/core/src/workflowRunArtifacts.ts";
import { workflowEffectiveGate } from "./workflowHumanGate.ts";
import { WorkflowInputError } from "./workflowEndpoint.ts";

export function workflowCanReconcileLayout(run: WorkflowRun, id: WorkflowInstanceId, analysis?: WorkflowGraphAnalysis) {
  const layout = workflowRunConfig(run, id, "layout", analysis);
  return !run.nodes[id]?.staleGuideIds && !!layout && run.preset !== "replication" &&
    !(layout.scope === "interior" && run.shellSource === "imported_shell");
}

export function workflowReviewFeedback(run: WorkflowRun, id: WorkflowCommitNode, analysis?: WorkflowGraphAnalysis) {
  return compiledRunGraph(run, analysis).reviewFeedback[id];
}

export const workflowShellReviewPending = (run: WorkflowRun, candidate: WorkflowCandidate | undefined) =>
  !!candidate?.shellConflictDiff && !shellCandidateApproved(candidate, run);

export function workflowOrdinaryReviewRepairStop(run: WorkflowRun, id: WorkflowInstanceId | null, analysis?: WorkflowGraphAnalysis) {
  if (id === null || workflowHumanApproval(run) || !workflowRunConfig(run, id, "review", analysis)) return;
  const gate = workflowEffectiveGate(run, id, undefined, analysis);
  if (!gate.awaitingReview || gate.approval !== "approve") return;
  const producer = workflowCandidateSource(run, id, analysis);
  const candidate = workflowArtifactWith(run, producer, "candidate")?.candidate;
  if (workflowShellReviewPending(run, candidate)) {
    return { code: "shell_conflict", message: "The Studio user must decide the current shell difference." } as const;
  }
  const message = workflowAttemptIssue(run, run.nodes[id], analysis);
  if (message) return { code: "retry_exhausted", message } as const;
}

export function workflowRerunAffectsReview(run: WorkflowRun, target: WorkflowInstanceId,
  review: WorkflowInstanceId | null, analysis?: WorkflowGraphAnalysis) {
  return review !== null && (target === review || compiledRunGraph(run, analysis).downstream[target]?.includes(review));
}

type ReviewBuildRoute = { build: WorkflowInstanceId; issue?: never } | { build?: never; issue: string; reason: "retry_exhausted" | "repair_unavailable" };

export function workflowReviewBuildRoute(run: WorkflowRun, id: WorkflowCommitNode, analysis?: WorkflowGraphAnalysis): ReviewBuildRoute {
  const build = workflowReviewFeedback(run, id, analysis)?.build;
  const node = build === undefined ? undefined : run.nodes[build];
  if (!node?.enabled) {
    const connection = [id, workflowCandidateSource(run, id, analysis)].filter(Boolean).join(" → ");
    return { reason: "repair_unavailable", issue: `The paired construction feedback connection is unavailable. 请重新连接 ${connection} 的施工反馈。` };
  }
  const issue = workflowAttemptIssue(run, node, analysis);
  return issue === undefined ? { build: node.nodeId } : { reason: "retry_exhausted", issue };
}

export function requireLayoutRepairSource(run: WorkflowRun, id: WorkflowCommitNode, analysis?: WorkflowGraphAnalysis) {
  const graph = compiledRunGraph(run, analysis);
  const route = graph.reviewFeedback[id];
  if (route?.layout) return route.layout;
  const build = graph.inputs[id]?.CANDIDATE_SCENE;
  const expected = build && graph.inputs[build]?.MACRO_GUIDES;
  throw new WorkflowInputError(expected ? `Connect the ${id} → ${expected} inspection feedback before rerunning it. 请重新连接审查与布局。`
    : `Select guideIds for a free exterior layout rerun. Connect ${id} to one eligible ancestor layout with INSPECTION_REPORT, or use partIds for construction repair.`,
    undefined, { reason: "repair_unavailable", path: "input.guideIds", nodeId: id });
}
