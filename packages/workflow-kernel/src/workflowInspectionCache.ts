import type { WorkflowGeometry, WorkflowVoxel } from "./workflowGeometry.ts";

interface Region {
  id: string;
  cells: [string, string][];
  evidence: unknown[];
}
export interface InspectionCache {
  layout: string;
  candidateId: string;
  regions: Region[];
}

const maxText = 512_000;
const maxReads = 12_000;
const maxRegions = 128;
function signature(voxel?: WorkflowVoxel) {
  return voxel ? JSON.stringify([voxel.state, voxel.partId, voxel.guideId]) : "";
}

/** Cache exact dependency snapshots only for local rules. Connectivity and exterior flood fills still run globally. */
export class InspectionRegions {
  private readonly old: Map<string, Region>;
  private text: number;
  private reads = 0;
  readonly next: InspectionCache;

  constructor(layout: string, candidateId: string, previous?: InspectionCache) {
    this.old = new Map((previous?.layout === layout ? previous.regions : []).map(region => [region.id, region]));
    this.next = { layout, candidateId, regions: [] };
    // Legacy view callers track exact cell reads and re-label views for the current candidate.
    if (previous?.candidateId !== candidateId) this.old.delete("facade");
    this.text = layout.length;
  }

  run<T>(id: string, geometry: WorkflowGeometry, inspect: () => T[]): T[] {
    if (this.text >= maxText || this.reads >= maxReads || this.next.regions.length >= maxRegions) return inspect();
    const previous = this.old.get(id);
    if (previous && previous.cells.every(([key, state]) => {
      geometry.budget.visit();
      return signature(geometry.cellByKey(key)) === state;
    })) {
      this.remember(previous);
      return previous.evidence as T[];
    }
    const observed = new Map<string, string>();
    let remaining = maxText - this.text;
    const evidence = geometry.observeReads((key, voxel) => {
      if (remaining <= 0 || observed.has(key)) return;
      if (observed.size + this.reads >= maxReads) { remaining = 0; return; }
      const state = signature(voxel);
      remaining -= key.length + state.length;
      if (remaining > 0) observed.set(key, state);
    }, inspect);
    if (remaining > 0) this.remember({ id, cells: [...observed], evidence });
    return evidence;
  }

  private remember(region: Region) {
    const length = region.id.length + JSON.stringify(region.evidence).length
      + region.cells.reduce((sum, [key, state]) => sum + key.length + state.length, 0);
    if (this.text + length > maxText || this.reads + region.cells.length > maxReads) return;
    this.text += length;
    this.reads += region.cells.length;
    this.next.regions.push(region);
  }
}
