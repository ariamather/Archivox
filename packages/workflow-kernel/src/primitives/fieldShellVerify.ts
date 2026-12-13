import { fieldCell, nominatePairedTops, type FieldShellPlan } from "./fieldShellPlan.ts";
import { floodColumns } from "./worldColumns.ts";

// One seal mask, two visited rasters and one flood queue can coexist.
export const fieldSealScratchBytes = 7;

function readBacking(plan: FieldShellPlan, solid: (at: number) => boolean, visit: () => void, fitTops?: Uint8Array) {
  const { grid, cells, room } = plan;
  const backing = new Uint8Array(grid.size);
  let first = -1, solids = 0;
  for (let at = 0; at < grid.size; at++) {
    visit();
    const cell = cells[at];
    if (cell < fieldCell.soffit) continue;
    const full = solid(at);
    if (fitTops?.[at] || room && (cell === fieldCell.outer || cell === fieldCell.ridge || cell === fieldCell.skin)) {
      if (!backing[at - grid.plane]) throw new Error("fieldShell top is missing its full collision seal backing.");
      // Keep every skin cell out of the proof, including the full-block finish.
      continue;
    }
    if (!full) throw new Error("fieldShell backing lost its full collision seal.");
    backing[at] = 1;
    first = at;
    solids++;
  }
  return { backing, first, solids };
}

function backingTopology({ grid, cells, room }: FieldShellPlan, { backing, first, solids }: ReturnType<typeof readBacking>,
  visit: () => void): { sealed: true } | { sealed: false; leakAt?: number } {
  const connected = floodColumns(grid, first, at => backing[at] === 1, visit);
  if (!solids || connected.count !== solids) {
    return { sealed: false };
  }

  function* exterior() {
    for (let at = 0; at < grid.size; at++) {
      visit();
      if (grid.boundary(at)) yield at;
    }
  }
  const outside = floodColumns(grid, exterior(), at => !backing[at] && room?.[at] !== 1, visit);
  for (let at = 0; at < grid.size; at++) {
    visit();
    if (outside.seen[at] && (cells[at] === fieldCell.cavity || room?.[at] === 2)) {
      return { sealed: false, leakAt: at };
    }
  }
  return { sealed: true };
}

export function preflightPairedTops(plan: FieldShellPlan, visit: () => void, charge: (bytes: number) => void) {
  const { size } = plan.grid;
  charge(size * (1 + fieldSealScratchBytes));
  const tops = nominatePairedTops(plan, visit);
  // Every planned face material has already passed the seal check.
  const backing = readBacking(plan, () => true, visit, tops);
  const { sealed } = backingTopology(plan, backing, visit);
  charge(-size * (sealed ? fieldSealScratchBytes : 1 + fieldSealScratchBytes));
  return sealed ? tops : undefined;
}

/** Check plan topology against a separate mask derived from the actual final draft. */
export function verifyFieldShell(plan: FieldShellPlan, solid: (at: number) => boolean, visit: () => void, fitTops?: Uint8Array) {
  const topology = backingTopology(plan, readBacking(plan, solid, visit, fitTops), visit);
  if (topology.sealed) return;
  if (topology.leakAt === undefined) throw new Error("fieldShell backing is not face-connected.");
  const { x, y, z } = plan.grid.position(topology.leakAt);
  throw new Error(`fieldShell backing leaks at world (${x},${y},${z}).`);
}
