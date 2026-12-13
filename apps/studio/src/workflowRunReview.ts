import { workflowArtifactWith } from "../../../packages/core/src/workflowRunArtifacts.ts";
import { workflowCurrentInstance } from "../../../packages/core/src/workflowRunProjection.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";
import { type WorkflowArtifact, type WorkflowCandidate, type WorkflowCommitNode, type WorkflowRun } from "../../../packages/core/src/workflow.ts";
import { workflowCandidateSource, workflowSucceededArtifact } from "./workflowRunGraph.ts";

const invalid = (message: string) => new Error(message);

export function pendingCandidate(run: WorkflowRun, nodeId: WorkflowCommitNode, analysis?: WorkflowGraphAnalysis) {
  const producer = workflowCandidateSource(run, nodeId, analysis);
  const artifact = workflowSucceededArtifact(run, producer);
  if (!artifact || !("candidate" in artifact)) {
    throw invalid(`${nodeId} requires a current construction candidate.`);
  }
  return artifact.candidate;
}

export function requireCandidateBase(candidate: WorkflowCandidate, generation: number, marker: string) {
  if (candidate.baseGeneration !== generation || candidate.baseMarker !== marker) {
    throw invalid("Workflow candidate base changed; regenerate the candidate against the current project.");
  }
}

export function checkReport(run: WorkflowRun, artifact: Extract<WorkflowArtifact, { report: unknown }>, generation: number,
  analysis?: WorkflowGraphAnalysis) {
  const { report, nodeId } = artifact;
  const candidate = pendingCandidate(run, nodeId, analysis);
  if (report?.nodeId !== nodeId || report.candidateId !== candidate.candidateId || report.assessment?.source === "scene") {
    throw invalid("Inspection report does not match the current candidate.");
  }
  requireCandidateBase(candidate, generation, run.baseMarker);
  return candidate;
}

export function pendingInspection(run: WorkflowRun, node: WorkflowCommitNode, generation: number, analysis?: WorkflowGraphAnalysis) {
  const artifact = workflowArtifactWith(run, node, "report");
  if (workflowCurrentInstance(run, analysis) !== node || run.nodes[node].status !== "awaiting_review" || !artifact) {
    throw invalid("The candidate or saved inspection has expired.");
  }
  return { report: artifact.report, candidate: checkReport(run, artifact, generation, analysis) };
}
