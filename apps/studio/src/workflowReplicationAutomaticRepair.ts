import { workflowArtifactWith } from "../../../packages/core/src/workflowRunArtifacts.ts";
import { workflowHumanApproval, workflowRootScope, type WorkflowCandidate, type WorkflowNodeId, type WorkflowSize }
  from "../../../packages/core/src/workflow.ts";
import { advanceReplicationRetryProgress } from "../../../packages/core/src/workflowReplicationRetry.ts";
import type { ReplicationCheckResult } from "../../../packages/core/src/workflowReplicationTypes.ts";
import { workflowCurrentInstance } from "../../../packages/core/src/workflowRunProjection.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";
import { buildProjectBounds } from "../../../packages/agent-tools/src/build-edit.ts";
import { assertGuideBox } from "./buildContext.ts";
import { assertWorkflowPlanningRestart, type WorkflowRepairAuthority } from "./workflowLayoutRepairPolicy.ts";
import { replicationStages } from "./workflowReplicationStages.ts";
import type { StoredWorkflowRun } from "./workflowRunState.ts";
import { workflowRequireAttempt } from "./workflowRunGraph.ts";

export function layoutRepairProgress(run: StoredWorkflowRun["run"], result: ReplicationCheckResult) {
  const prior = run.replication?.retryLedger?.scopes.find(scope => scope.scopeId === workflowRootScope)
    ?.issues.find(issue => issue.route === "Layout" && issue.checkId === result.checkId);
  return advanceReplicationRetryProgress(prior, JSON.stringify([result.checkId, result.verdict, result.observed]));
}

export function requirePendingReplicationLayoutRepair(row: StoredWorkflowRun, nodeId: WorkflowNodeId, guideIds: readonly string[],
  generation: number, authority?: WorkflowRepairAuthority, size?: WorkflowSize, analysis?: WorkflowGraphAnalysis) {
  const { run } = row;
  if (run.preset !== "replication" || workflowHumanApproval(run) || nodeId !== replicationStages(run).layout ||
      workflowCurrentInstance(run, analysis) !== nodeId || run.nodes[nodeId].status !== "awaiting_review" ||
      row.sceneNodes?.includes(nodeId) || !authority?.scope || run.baseMarker !== authority.marker || generation !== authority.generation) {
    throw new Error("G1 repair requires the current unapplied automatic layout and its write scope.");
  }
  assertWorkflowPlanningRestart(row, nodeId, authority, analysis);
  workflowRequireAttempt(run, run.nodes[nodeId], analysis);
  const draft = workflowArtifactWith(run, nodeId, "macro");
  const guides = new Map(draft?.macro.guides.map(guide => [guide.guideId, guide]));
  if (!guideIds.length || new Set(guideIds).size !== guideIds.length || guideIds.some(id => !guides.has(id))) {
    throw new Error("G1 repair requires exact editable guides from the current layout.");
  }
  const scope = { ...authority.scope, ...(size && { projectBounds: buildProjectBounds(size) }) };
  for (const id of guideIds) guides.get(id)!.boxes.forEach(box => assertGuideBox(scope, box));
}

export function requireReplicationReinspection(run: StoredWorkflowRun["run"], nodeId: WorkflowNodeId, candidateId: string,
  analysis?: WorkflowGraphAnalysis) {
  if (run.preset !== "replication" || workflowHumanApproval(run) || replicationStages(run).review !== nodeId ||
      workflowCurrentInstance(run, analysis) !== nodeId || run.nodes[nodeId].status !== "awaiting_review") {
    throw new Error("Reinspection requires the current automatic G2 candidate.");
  }
  workflowRequireAttempt(run, run.nodes[nodeId], analysis);
  const prior = run.replication?.reinspection;
  const rounds = prior?.candidateId === candidateId ? prior.rounds : 0;
  if (!Number.isInteger(rounds) || rounds < 0 || rounds >= 2) throw new Error("G2 reinspection retry limit reached.");
  return { candidateId, rounds: rounds + 1 };
}

export function requireReplicationRepairPartScope(candidate: WorkflowCandidate, partIds: readonly string[],
  scope: WorkflowRepairAuthority["scope"]) {
  if (!scope?.writeMask && !scope?.writeRange) return;
  const selected = new Set(partIds);
  for (const part of candidate.ownership) for (const { start, length, under } of part.spans) {
    if (selected.has(part.partId) || under.some(layer => layer.partId && selected.has(layer.partId))) {
      assertGuideBox(scope, { min: start, max: { ...start, x: start.x + length - 1 } });
    }
  }
}
