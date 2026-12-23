import { sameUnitVersion, unitVersion, type UnitVersion } from "../../../packages/agent-tools/src/unit-binding.ts";
import type { WorkflowArtifact, WorkflowRun } from "../../../packages/core/src/workflow.ts";

export type WorkflowUnitCandidates = Record<string, UnitVersion>;

export function captureWorkflowUnitCandidates(previous: WorkflowUnitCandidates | undefined, run: WorkflowRun,
  submitted: WorkflowArtifact | undefined, unit?: UnitVersion): WorkflowUnitCandidates | undefined {
  const current = submitted && "candidate" in submitted ? submitted.candidate.candidateId : undefined;
  if (!previous && (!current || !unit)) return;
  const entries: [string, UnitVersion][] = [];
  for (const artifact of Object.values(run.artifacts)) {
    if (!artifact || !("candidate" in artifact)) continue;
    const { candidateId } = artifact.candidate;
    const guard = candidateId === current ? unit : previous?.[candidateId];
    if (guard) entries.push([candidateId, unitVersion(guard)]);
  }
  if (entries.length) return Object.fromEntries(entries);
}

export function matchesWorkflowUnitCandidate(candidates: WorkflowUnitCandidates | undefined, candidateId: string, unit?: UnitVersion) {
  return sameUnitVersion(candidates?.[candidateId], unit);
}
