import type { WorkflowInspectionInput } from "./workflowInspection.ts";

export const maxSnapshotRows = 1_000_000;
export const maxOwnershipSpans = 1_000_000;

function inspectionRows(input: WorkflowInspectionInput, baseRows: number) {
  return baseRows + (input.changes?.length ?? 0);
}

export function snapshotSize(input: WorkflowInspectionInput, baseRows = input.blocks.length) {
  let spans: number | undefined;
  return {
    rows: inspectionRows(input, baseRows),
    countSpans: () => spans ??= input.candidate.ownership.reduce((count, part) => count + part.spans.length, 0),
  };
}

function exceedsMemory({ rows, countSpans }: ReturnType<typeof snapshotSize>) {
  return rows > maxSnapshotRows || countSpans() > maxOwnershipSpans;
}

/** A published count can prove rejection without materializing blocks. Admitted inputs use their actual length. */
export function boundedSnapshotSize(input: WorkflowInspectionInput, knownRows?: number) {
  const snapshot = snapshotSize(input, knownRows);
  if (knownRows !== undefined && !exceedsMemory(snapshot)) snapshot.rows = inspectionRows(input, input.blocks.length);
  return snapshot;
}

export function snapshotLimit(snapshot: ReturnType<typeof snapshotSize>, budget: number) {
  if (snapshot.rows > budget) return "Geometry visit budget exhausted before this rule completed.";
  if (exceedsMemory(snapshot)) return "The candidate exceeds the inspection snapshot memory limit.";
}
