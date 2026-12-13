import type { Position } from "../../core/src/parts.ts";
import type { createWorkflowOwnership } from "./agentProgramsOwnership.ts";
import { floodColumns, type WorldColumns } from "./primitives/worldColumns.ts";

type Ownership = ReturnType<typeof createWorkflowOwnership>;
type Visit = () => void;
type ProtectedRaster = {
  grid: WorldColumns;
  cells: Uint8Array;
  firstSolid: number;
  states: readonly string[];
  exterior?: Uint8Array;
  verifyAccess(air: (at: number) => boolean): void;
};

const maxProtectedCells = 262_144;
const maxProtectedPlans = 32;

/** Retain bounded world-cell contracts until all Guest operations and automatic connections have finished. */
export function protectedPlans(ownership: Ownership, visit: Visit, adjustBytes: (bytes: number) => void) {
  const checks: (() => void)[] = [];
  let retained = 0, loftBytes = 0;

  function checkCapacity(cells: number) {
    if (retained + cells > maxProtectedCells || checks.length >= maxProtectedPlans) {
      throw new RangeError(`Protected plan budget exceeded (${maxProtectedPlans} plans and ${maxProtectedCells} retained cells per job).`);
    }
  }

  function retain(cells: number, verify: () => void, commit: () => void) {
    checkCapacity(cells);
    commit();
    retained += cells;
    checks.push(verify);
  }

  function stage({ grid, cells, firstSolid, states, exterior, verifyAccess }: ProtectedRaster, priority: number,
    assertInScope: (p: Position) => void, contains: (p: Position) => boolean) {
    checkCapacity(grid.size);
    // Capture readable exterior cells before scopes unwind. Closed plans have no scene-side exterior dependency.
    const readable = exterior && new Uint8Array(grid.size);
    for (let at = 0; at < grid.size; at++) {
      visit();
      if (readable && exterior?.[at]) {
        const position = grid.position(at);
        if (contains(position) && ownership.protectedDomain(position, false)) readable[at] = 1;
      }
      if (!cells[at]) continue;
      const position = grid.position(at);
      assertInScope(position);
      ownership.protectedDomain(position);
      if (cells[at] < firstSolid) assertAir(position);
    }

    function* placements() {
      for (let at = 0; at < grid.size; at++) {
        visit();
        if (cells[at] >= firstSolid) yield { position: grid.position(at), state: states[cells[at] - firstSolid] };
      }
    }

    function* halo() {
      for (let at = 0; at < grid.size; at++) {
        visit();
        if (readable?.[at] && grid.boundary(at)) yield at;
      }
    }

    function access() {
      if (!readable) return;
      // A scene obstruction can cover many faces. Cache each permitted read for this verification pass.
      const status = new Uint8Array(grid.size);
      const actual = floodColumns(grid, halo(), at => {
        if (!readable[at]) return false;
        if (!status[at]) status[at] = ownership.protectedAir(grid.position(at)) ? 1 : 2;
        return status[at] === 1;
      }, visit);
      verifyAccess(at => actual.seen[at] === 1);
    }
    retain(grid.size, () => {
      for (let at = 0; at < grid.size; at++) {
        visit();
        const cell = cells[at];
        if (!cell) continue;
        const position = grid.position(at);
        if (cell < firstSolid) assertAir(position);
        else ownership.assertProtectedPlacement(position, states[cell - firstSolid], priority);
      }
      access();
    }, () => {
      access();
      ownership.writeProtectedGroup(placements(), priority);
    });
    const bytes = cells.byteLength + (exterior?.byteLength ?? 0) + (readable?.byteLength ?? 0);
    loftBytes += bytes;
    adjustBytes(bytes);
  }

  function assertAir(position: Position): void {
    if (!ownership.protectedAir(position)) {
      const { x, y, z } = position;
      throw new Error(`Protected plan air is obstructed at Y=${y}, world (${x},${y},${z}).`);
    }
  }

  return {
    stage, retain,
    verify: () => { for (const check of checks) check(); },
    dispose() {
      checks.length = 0;
      retained = 0;
      adjustBytes(-loftBytes);
      loftBytes = 0;
    },
  };
}
