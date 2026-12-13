import { shellDiffApproved, shellCandidateApproved } from "../../../packages/core/src/workflowShellConflict.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";
import type { WorkflowCandidate, WorkflowCommitNode, WorkflowRun } from "../../../packages/core/src/workflow.ts";
import { WorkflowInputError } from "./workflowEndpoint.ts";
import { requireStrictShell } from "./workflowReplicationRunPolicy.ts";
import { invalidateDownstream } from "./workflowRunInvalidation.ts";
import { pendingInspection } from "./workflowRunReview.ts";
import { compiledRunGraph, workflowCandidateSource, workflowHasFeedback, workflowRequireAttempt, workflowRunConfig } from "./workflowRunGraph.ts";
import type { StoredWorkflowRun, WorkflowRunCommand, WorkflowTransitionContext } from "./workflowRunState.ts";

const invalid = (message: string) => new Error(message);

export function requireShellApproval(candidate: WorkflowCandidate, run: WorkflowRun) {
  if (candidate.shellConflictDiff && !shellCandidateApproved(candidate, run)) {
    throw new WorkflowInputError("Approve the current shell difference before committing.", undefined, { reason: "shell_conflict" });
  }
}

export function applyShellDiffDecision(row: StoredWorkflowRun, command: WorkflowRunCommand, context: WorkflowTransitionContext) {
  const { run } = row, { nodeId, action, operation } = command, { caller } = context;
  const decision = context.shellDecision;
  if (workflowRunConfig(run, nodeId, "review")?.shellDiff !== "review" ||
      action !== "update" || caller !== "user" || !decision) throw invalid("Shell changes require a Studio user at the current review.");
  if (run.preset === "replication") requireStrictShell(row, context.approvedShellMarker);
  const gate = nodeId as WorkflowCommitNode;
  const { candidate } = pendingInspection(run, gate, context.projectGeneration);
  const diff = candidate.shellConflictDiff;
  if (!diff || decision.opId !== command.opId || !shellCandidateApproved(candidate, run, decision)) throw invalid("The shell difference or its base has changed.");
  if (shellDiffApproved(diff, run.shellDiffApproval)) throw invalid("This shell difference has already been approved.");
  if (operation === "approveShellDiff") run.shellDiffApproval = { ...decision };
  else {
    const producer = workflowCandidateSource(run, gate);
    if (!producer || !workflowHasFeedback(run, gate, producer)) throw invalid(`请先恢复 ${gate} 的施工返修连接。`);
    const target = run.nodes[producer];
    workflowRequireAttempt(run, target);
    const parts = [...new Set(diff.cells.map(cell => cell.partId))].sort();
    invalidateDownstream(row, producer, parts);
    target.stalePartIds = parts;
    target.status = "ready";
    delete target.inputHash;
    delete target.error;
    delete run.shellDiffApproval;
  }
}

export function clearStaleShellDiffApproval(run: WorkflowRun, analysis?: WorkflowGraphAnalysis) {
  if (!run.shellDiffApproval) return;
  const { order, inputs } = compiledRunGraph(run, analysis);
  const current = order.some(id => {
    const producer = inputs[id]?.CANDIDATE_SCENE;
    return producer && run.nodes[producer]?.status === "succeeded" &&
      ["awaiting_review", "succeeded"].includes(run.nodes[id]?.status ?? "") && workflowRunConfig(run, id, "review")?.shellDiff === "review";
  });
  if (!current) delete run.shellDiffApproval;
}
