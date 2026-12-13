import type { PartBox, Position } from "./parts.ts";
import { matchingFields } from "./workflowGeometry.ts";

export type ShellSource = "imported_shell" | "shell_lock";
export const maxShellConflictCells = 65_536;

export interface ShellConflictCell {
  position: Position;
  before: string;
  after: string;
  /** Digest of the original and proposed NBT digests, in that order. */
  entityHash?: string;
  /** The interior part proposing this change. */
  partId: string;
  clusterId: string;
}

export interface ShellConflictCluster {
  id: string;
  bounds: PartBox;
  cellCount: number;
  sampleCoord: Position;
  touchesEntity: boolean;
}

export interface ShellConflictDiff {
  candidateId: string;
  baseMarker: string;
  baseGeneration: number;
  shellSource: ShellSource;
  diffDigest: string;
  cells: ShellConflictCell[];
  clusters: ShellConflictCluster[];
}

export interface ShellDiffApproval extends Pick<ShellConflictDiff, "candidateId" | "baseMarker" | "baseGeneration" | "diffDigest"> {
  opId: string;
}

type CandidateBinding = Pick<ShellConflictDiff, "candidateId" | "baseMarker" | "baseGeneration">;
export const shellCandidateBindingFields = Object.freeze(["candidateId", "baseMarker", "baseGeneration"] as const);

export function shellDiffMatchesCandidate(candidate: CandidateBinding | null | undefined, diff?: CandidateBinding) {
  return !!candidate && !!diff && matchingFields(candidate, diff, shellCandidateBindingFields);
}

/** A receipt authorizes exactly one candidate at one guarded base. */
export function shellDiffApproved(diff: ShellConflictDiff | undefined, approval: ShellDiffApproval | undefined) {
  return !!approval?.opId && approval.diffDigest === diff?.diffDigest && shellDiffMatchesCandidate(approval, diff);
}

/** Match the receipt to the current candidate and the run's live shell source. */
export function shellCandidateApproved(candidate: (CandidateBinding & { shellConflictDiff?: ShellConflictDiff }) | null | undefined,
  run?: { shellSource?: ShellSource; shellDiffApproval?: ShellDiffApproval }, approval = run?.shellDiffApproval) {
  const diff = candidate?.shellConflictDiff;
  return !!diff && diff.shellSource === run?.shellSource && shellDiffMatchesCandidate(candidate, diff) && shellDiffApproved(diff, approval);
}
