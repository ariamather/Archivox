import { analyzeWorkflowRunGraph, workflowCurrentInstance } from "../../../packages/core/src/workflowRunProjection.ts";
import { workflowRunScope } from "../../../packages/core/src/workflowScope.ts";
import { pendingCandidate, requireCandidateBase } from "./workflowRunReview.ts";
import { workflowCandidateSource, workflowRunConfig } from "./workflowRunGraph.ts";
import type { ExecutionRow } from "./workflowExecutionStorage.ts";
import type { ConfirmedReadSnapshot, WorkflowReadStamp } from "./project/confirmedRead.ts";

type CandidateBinding = Pick<ConfirmedReadSnapshot, "projectId" | "marker"> & { head: Pick<ConfirmedReadSnapshot["head"], "generation"> };

export function activeCandidate(snapshot: CandidateBinding, row: ExecutionRow | undefined) {
  if (!row || row.archived || row.run.projectId !== snapshot.projectId || row.run.baseMarker !== snapshot.marker ||
      (row.execution?.generation ?? snapshot.head.generation) !== snapshot.head.generation) throw new Error("Workflow has no current candidate.");
  const { run } = row;
  const graph = analyzeWorkflowRunGraph(run);
  const gate = workflowCurrentInstance(run, graph);
  if (!gate || gate !== run.currentInstance || !workflowRunConfig(run, gate, "review", graph)) throw new Error("Workflow has no current candidate.");
  const candidate = pendingCandidate(run, gate, graph);
  requireCandidateBase(candidate, snapshot.head.generation, snapshot.marker);
  const producer = workflowCandidateSource(run, gate, graph);
  if (candidate.projectId !== snapshot.projectId || producer !== candidate.nodeId ||
      !run.nodes[producer].enabled || run.nodes[producer].engine !== candidate.engine ||
      row.execution?.accepted?.[gate]?.candidateId === candidate.candidateId) throw new Error("Workflow has no current candidate.");
  return candidate;
}

export function workflowStamp(row: ExecutionRow, snapshot: ConfirmedReadSnapshot): WorkflowReadStamp {
  const { runId, runVersion, baseMarker } = row.run;
  const stamp = { runId, runVersion, baseMarker, scopeId: workflowRunScope(row.run) };
  try {
    const candidate = activeCandidate(snapshot, row);
    return { ...stamp, candidateId: candidate.candidateId, candidateBaseMarker: candidate.baseMarker,
      candidateBaseGeneration: candidate.baseGeneration, producerId: candidate.nodeId, producerAttempt: row.run.nodes[candidate.nodeId].attempt };
  } catch { return stamp; }
}
