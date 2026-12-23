import type { SceneHistory } from "../../../packages/core/src/index.ts";
import { runInspectionVerdict, workflowHumanApproval, workflowRunScope } from "../../../packages/core/src/workflow.ts";
import { replicationAcceptanceEligible, reviewReplicationBuild } from "../../../packages/core/src/workflowReplication.ts";
import { workflowScopeMatchesShell, sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { workflowExistingShell, type ExecutionRow, type WorkflowProject } from "./workflowExecutionStorage.ts";
import type { ReplicationAuthority } from "./workflowReplicationContract.ts";
import { buildReviewContext, replicationState } from "./workflowReplicationPolicyAuthority.ts";
import { currentCritic } from "./workflowReplicationPolicyReview.ts";
import { currentWaivers } from "./workflowReplicationPolicyWaivers.ts";
import { verifyReplicationReviewCandidate } from "./workflowReplicationServiceView.ts";
import { workflowCandidateSource, workflowShellReview } from "./workflowRunGraph.ts";
import { requireStrictShell } from "./workflowReplicationRunPolicy.ts";
import { isWorkflowAutomaticApproval } from "./workflowApprovalAuthority.ts";
import { openWorkflowHistory, projectWorkflowReviewHistory, type WorkflowHistoryRead } from "./workflowHistoryRead.ts";

export async function requireCommittedReplicationShell(row: ExecutionRow, project: WorkflowProject, history: SceneHistory,
  readAuthority: () => Promise<ReplicationAuthority>, signal: AbortSignal, readHistory: WorkflowHistoryRead) {
  const { run } = row;
  const { revision } = history;
  const state = replicationState(run);
  const gate = workflowShellReview(run);
  const producer = gate && workflowCandidateSource(run, gate);
  const acceptance = gate ? row.execution?.accepted?.[gate] : undefined;
  const { shellLock, scopeLock } = history.workflowState();
  const marker = workflowExistingShell(history);
  const receipt = state.evidence?.receipt;
  const error = () => new Error("Strict interior requires the current G2 receipt and its approved shell lock.");
  if (!gate || run.nodes[gate].status !== "succeeded" || !marker || marker !== row.shellMarker || marker !== acceptance?.marker ||
      !workflowScopeMatchesShell(history.workflowState(), workflowRunScope(run)) || shellLock?.baseMarker !== marker || !receipt ||
      !run.checkReceipts?.some(entry => entry.nodeId === producer && entry.scopeId === receipt.scopeId &&
        sameWorkflowValue(entry.receipt, receipt))) throw error();
  const projected = await projectWorkflowReviewHistory(row, history, project.generation, readHistory, gate);
  const review = verifyReplicationReviewCandidate(row, project, projected);
  if (review.pending) throw error();
  const retained = review.position === history.version ? history.workflowState() : await readHistory(async (reader, stop) =>
    (await openWorkflowHistory(reader, stop)).workflow(review.position));
  if (!sameWorkflowValue(retained.shellLock, shellLock) || !sameWorkflowValue(retained.scopeLock, scopeLock)) throw error();
  const { context, candidate, report } = await buildReviewContext(await readAuthority(), false);
  requireStrictShell(row, marker);
  if (acceptance.candidateId !== candidate.candidateId || acceptance.verdict !== "pass" ||
      !sameWorkflowValue(receipt.hashes, context.hashes)) throw error();
  if (state.acceptance?.basis === "structural") {
    const approval = acceptance.approval;
    const applied = row.execution?.history?.find(entry => entry.marker === marker && entry.nodeId === gate && entry.position === review.position);
    if (approval?.basis !== "structural" || !isWorkflowAutomaticApproval(approval, approval.caller) ||
        approval.candidateId !== candidate.candidateId || approval.resourceFingerprint !== report.resourceFingerprint ||
        !sameWorkflowValue(applied?.approval, approval) || applied && "reverted" in applied && applied.reverted) throw error();
  }
  const checked = await reviewReplicationBuild(context, receipt, {
    critic: currentCritic(context, state), waivers: await currentWaivers(context, state),
  });
  if (history.revision !== revision) throw error();
  if (!sameWorkflowValue(checked.receipt, receipt) || !replicationAcceptanceEligible(workflowHumanApproval(run), state.acceptance,
      candidate.candidateId, checked, report, runInspectionVerdict(run, report).eligible)) throw error();
  signal.throwIfAborted();
  return marker;
}
