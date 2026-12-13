import { analyzeWorkflowRunGraph, workflowCurrentInstance } from "../../../packages/core/src/workflowRunProjection.ts";
import type { WorkflowArtifact } from "../../../packages/core/src/workflow.ts";
import { workflowDisplayNodeState } from "./workflowArtifacts.ts";
import type { ExecutionRow } from "./workflowExecutionStorage.ts";
import type { WorkflowDeltaOrigin } from "./workflowCompactDto.ts";
import { workflowDigest } from "./workflowRunState.ts";

function artifactValue(artifact: WorkflowArtifact) {
  if (!("candidate" in artifact)) return artifact;
  // The immutable candidate ID already binds its compiled changes and ownership.
  const { candidateId, baseMarker, baseGeneration, catalogHash, shellConflictDiff } = artifact.candidate;
  return [artifact.scopeId, candidateId, baseMarker, baseGeneration, catalogHash, shellConflictDiff?.diffDigest];
}

/** Retain digests instead of copying the initial graph and its potentially large artifacts. */
export async function workflowDeltaOrigin(row: ExecutionRow, stale = false,
  analysis = analyzeWorkflowRunGraph(row.run)): Promise<WorkflowDeltaOrigin> {
  const { run, execution } = row;
  const current = workflowCurrentInstance(run, analysis);
  const [graphFingerprint, nodes] = await Promise.all([
    workflowDigest(analysis.graph),
    Promise.all(analysis.compiled.order.map(async id => {
      const artifact = Object.hasOwn(run.artifacts, id) ? run.artifacts[id] : undefined;
      const display = workflowDisplayNodeState(row, id, current, stale, analysis);
      const evidenceStatus = artifact && ("candidate" in artifact || "report" in artifact) ? display.status : undefined;
      const candidateId = artifact && ("report" in artifact ? artifact.report.candidateId :
        "candidate" in artifact ? artifact.candidate.candidateId : undefined);
      const waivers = candidateId ? (run.waivers ?? []).filter(receipt => receipt.candidateId === candidateId) : [];
      const checks = (run.checkReceipts ?? []).filter(receipt => receipt.nodeId === id);
      const shellDecision = candidateId && run.shellDiffApproval?.candidateId === candidateId ? run.shellDiffApproval : undefined;
      const [state, fingerprint] = await Promise.all([
        workflowDigest([display, analysis.instance(id), execution?.feedback?.[id]]),
        artifact && workflowDigest([artifactValue(artifact), evidenceStatus, execution?.accepted?.[id], checks, waivers, shellDecision]),
      ]);
      return { id, state, ...(fingerprint && { artifact: fingerprint }) };
    })),
  ]);
  return { runVersion: run.runVersion, graphFingerprint, nodes };
}
