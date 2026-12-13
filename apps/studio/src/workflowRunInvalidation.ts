import { workflowRunScope, type WorkflowNodeId, type WorkflowNodeState, type WorkflowRun } from "../../../packages/core/src/workflow.ts";
import {  type WorkflowInstanceId } from "../../../packages/core/src/workflowGraph.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";
import { compiledRunGraph, workflowCandidateSource, workflowIsInterior, workflowRunConfig } from "./workflowRunGraph.ts";
import type { StoredWorkflowRun } from "./workflowRunState.ts";

export function workflowDownstreamOf(run: WorkflowRun, nodeId: WorkflowInstanceId, analysis?: WorkflowGraphAnalysis): Set<WorkflowNodeId> {
  return new Set(compiledRunGraph(run, analysis).downstream[nodeId]);
}

export function workflowAffectedNodes(run: WorkflowRun, nodeId: WorkflowInstanceId, analysis?: WorkflowGraphAnalysis) {
  return new Set([nodeId, ...workflowDownstreamOf(run, nodeId, analysis)]);
}

export function workflowRollbackNodes(run: WorkflowRun, nodeId: WorkflowNodeId, analysis?: WorkflowGraphAnalysis) {
  const restart = run.nodes[nodeId].status === "succeeded"
    ? workflowCandidateSource(run, nodeId, analysis) ?? nodeId : nodeId;
  return workflowAffectedNodes(run, restart, analysis);
}

export function mergeScope(node: WorkflowNodeState, partIds?: string[]) {
  const alreadyStale = node.status === "stale" || node.status === "ready" && node.attempt > 0;
  if (!partIds || alreadyStale && !node.stalePartIds) {
    delete node.stalePartIds;
  } else {
    node.stalePartIds = [...new Set([...node.stalePartIds ?? [], ...partIds])].sort();
  }
}

export function markStale(target: WorkflowNodeState, scope?: string[]) {
  if (target.attempt === 0) return;
  mergeScope(target, scope);
  delete target.staleGuideIds;
  target.status = "stale";
  delete target.error;
}

export function invalidateDownstream(row: StoredWorkflowRun, nodeId: WorkflowInstanceId, scope?: string[], analysis?: WorkflowGraphAnalysis) {
  const { run } = row;
  const downstream = workflowDownstreamOf(run, nodeId, analysis);
  const invalidated = new Set(downstream).add(nodeId);
  invalidateShellBinding(row, invalidated, analysis);
  const interiorScope = workflowIsInterior(run, nodeId, analysis) ? scope : undefined;
  for (const id of downstream) {
    markStale(run.nodes[id], interiorScope);
    if (run.preset === "replication" && !workflowIsInterior(run, id, analysis)) delete run.artifacts[id];
  }
  if (run.checkReceipts) {
    const scopeId = workflowRunScope(run);
    run.checkReceipts = run.checkReceipts.filter(receipt =>
      receipt.scopeId !== scopeId || !invalidated.has(receipt.nodeId));
  }
}

function invalidateShellBinding(row: StoredWorkflowRun, invalidated: ReadonlySet<string>, analysis?: WorkflowGraphAnalysis) {
  const { run } = row;
  const producers = [...invalidated].filter(id => isShellProducer(run, id, analysis));
  if (producers.some(id => run.nodes[id].status === "succeeded")) {
    delete row.shellMarker;
    delete row.strictShell;
  }
  if (producers.length && run.replication?.acceptance) {
    const { acceptance: _stale, ...replication } = run.replication;
    run.replication = replication;
  }
}

function isShellProducer(run: WorkflowRun, id: WorkflowInstanceId, analysis?: WorkflowGraphAnalysis) {
  return workflowRunConfig(run, id, "review", analysis)?.lock === "shell" || workflowRunConfig(run, id, "base", analysis) !== undefined;
}
