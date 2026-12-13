import { runInspectionVerdict } from "../../../packages/core/src/workflowAssessment.ts";
import { intersects } from "../../../packages/core/src/workflowGeometry.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";
import { workflowReviewPair, type WorkflowProjectionContext } from "../../../packages/core/src/workflowRunArtifacts.ts";
import { assertGuideBox } from "./buildContext.ts";
import type { ExecutionRow } from "./workflowExecutionStorage.ts";
import { workflowEffectiveGate } from "./workflowHumanGate.ts";
import { workflowLayoutRepairOptions, type WorkflowRepairAuthority } from "./workflowLayoutRepairPolicy.ts";
import { workflowAttemptIssue, workflowMissingInput, workflowRunConfig } from "./workflowRunGraph.ts";
import { workflowOrdinaryReviewRepairStop, workflowReviewFeedback } from "./workflowServiceRouting.ts";

function editable(scope: WorkflowRepairAuthority["scope"], box: Parameters<typeof assertGuideBox>[1]) {
  if (!scope) return true;
  try { assertGuideBox(scope, box); }
  catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return false;
  }
  return true;
}

/** Picks a bounded repair for a measured failure. Its regular rerun command still applies the live scope and CAS checks. */
export function workflowOrdinaryReviewProgress(row: ExecutionRow, current: string | null, binding: WorkflowProjectionContext,
  analysis: WorkflowGraphAnalysis, authority: WorkflowRepairAuthority) {
  const { run } = row;
  if (!current || !workflowRunConfig(run, current, "review", analysis)) return {};
  const gate = workflowEffectiveGate(run, current, current, analysis);
  if (gate.humanApproval || !gate.awaitingReview || gate.approval !== "approve") return {};
  const pair = workflowReviewPair(run, current, binding, analysis);
  const stopReason = workflowOrdinaryReviewRepairStop(run, current, analysis);
  if (stopReason?.code === "shell_conflict") return { stopReason };
  const { report, candidate } = pair ?? {};
  if (report?.resourceFingerprint && runInspectionVerdict(run, report, binding, analysis).eligible) return {};
  if (stopReason) return { stopReason };
  if (!candidate) return { stopReason: { code: "repair_unavailable", message: "The candidate no longer matches the review baseline." } };
  const build = candidate.nodeId;
  const issue = workflowAttemptIssue(run, run.nodes[build], analysis);
  if (issue) return { stopReason: { code: "retry_exhausted", message: issue } };
  const feedback = workflowReviewFeedback(run, current, analysis);
  const producerReady = run.nodes[build].enabled && workflowMissingInput(run, build, analysis) === undefined;
  if (producerReady && !feedback?.build && !feedback?.layout) {
    return { reviewRepair: { nodeId: build, action: "rerun" as const, input: {} } };
  }
  const findings = report?.issues.filter(row => row.severity === "error") ?? [];
  if (producerReady && feedback?.build === build && findings.length) {
    const affected = new Set(candidate.affectedPartIds);
    const part = findings.find(row => row.repairNode === build && row.partId && affected.has(row.partId) && editable(authority.scope, row.bounds));
    if (part?.partId) return { reviewRepair: { nodeId: current, action: "rerun" as const, input: { partIds: [part.partId] } } };
  }
  const layoutFinding = feedback?.layout && findings.find(row => row.repairNode === feedback.layout || row.repairNode === build);
  if (layoutFinding && run.preset !== "replication") {
    const { guides } = workflowLayoutRepairOptions(row, current, authority, analysis);
    const guide = guides?.find(guide => guide.boxes.some(box => intersects(box, layoutFinding.bounds)));
    if (guide) return { reviewRepair: { nodeId: current, action: "rerun" as const, input: { guideIds: [guide.guideId] } } };
  }
  return { stopReason: { code: "repair_unavailable", message: "The current inspection has no automatic repair in the active scope." } };
}
