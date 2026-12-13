export const fieldFallbackKinds = ["unapproved", "backing", "unavailable", "no_improvement", "domain", "ownership"] as const;
export type FieldFallback = typeof fieldFallbackKinds[number];
type MaterialFallback = "missing_form" | "catalog_mismatch" | "property_domain";

export type WorkflowDiagnostics = Readonly<{
  visits: number;
  writes: number;
  plannedCells: number;
  candidateTests: number;
  peakScratchBytes: number;
  fallbackReasons: Readonly<Record<FieldFallback, number>>;
  materialReasons: Readonly<Record<MaterialFallback, number>>;
}>;

export function workflowDiagnostics() {
  let plannedCells = 0, candidateTests = 0, scratchBytes = 0, peakScratchBytes = 0;
  const fallbackReasons = { unapproved: 0, backing: 0, unavailable: 0, no_improvement: 0, domain: 0, ownership: 0 };
  const materialReasons = { missing_form: 0, catalog_mismatch: 0, property_domain: 0 };
  return {
    adjustBytes(bytes: number) {
      scratchBytes += bytes;
      peakScratchBytes = Math.max(peakScratchBytes, scratchBytes);
    },
    plan(cells: number) { plannedCells += cells; },
    candidates(count: number) { candidateTests += count; },
    fallback(reason: FieldFallback) { fallbackReasons[reason]++; },
    material(reason: MaterialFallback) { materialReasons[reason]++; },
    summary: (visits: number, writes: number): WorkflowDiagnostics => ({
      visits, writes, plannedCells, candidateTests, peakScratchBytes,
      fallbackReasons: { ...fallbackReasons }, materialReasons: { ...materialReasons },
    }),
  };
}
