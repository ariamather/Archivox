import type { PartBox, Position } from "../../../core/src/parts.ts";
import { columnInterface, maxColumnCells, worldColumns, type ColumnInterval } from "./worldColumns.ts";
import type { FieldShellSource } from "./fieldShellSource.ts";

export const fieldCell = { sky: 1, upper: 2, cavity: 3, soffit: 4, side: 5, outer: 6, ridge: 7, skin: 8, body: 9 } as const;
export const maxFieldShellWrites = 32_768;
type MapPosition = (p: Position) => Position;

const roofAir = 1;

function worldFootprint([x0, z0, x1, z1]: FieldShellSource["bounds"], world: MapPosition): PartBox {
  const a = world({ x: x0, y: 0, z: z0 }), b = world({ x: x1 - 1, y: 0, z: z1 - 1 });
  return { min: { x: Math.min(a.x, b.x), y: a.y, z: Math.min(a.z, b.z) },
    max: { x: Math.max(a.x, b.x), y: a.y, z: Math.max(a.z, b.z) } };
}

function sampleColumns(source: FieldShellSource, world: MapPosition, local: MapPosition,
  visit: () => void, charge: (bytes: number) => void) {
  const bounds = worldFootprint(source.bounds, world);
  const { min, max } = bounds;
  const width = max.x - min.x + 1, depth = max.z - min.z + 1, size = width * depth;
  const pair = source.kind === "heightPair";
  const minimumRaster = (width + 2) * (depth + 2) * (pair ? 3 : 4 + roofAir);
  if (minimumRaster > maxColumnCells) throw new RangeError(`fieldShell needs at least ${minimumRaster} world column cells; the limit is ${maxColumnCells}.`);
  charge(size * 10);
  const flags = new Uint8Array(size), lows = new Int32Array(size), highs = new Int32Array(size), clean = new Uint8Array(size);
  function position(column: number, y: number): Position {
    return { x: min.x + column % width, y, z: min.z + Math.floor(column / width) };
  }
  function adjacent(column: number, side: number) {
    if (side === 0) return column % width < width - 1 ? column + 1 : -1;
    if (side === 1) return column % width > 0 ? column - 1 : -1;
    if (side === 2) return column + width < size ? column + width : -1;
    return column - width >= 0 ? column - width : -1;
  }
  let lowest = Infinity, highest = -Infinity;
  for (let column = 0; column < size; column++) {
    visit();
    const { x, z } = local(position(column, min.y));
    const opening = source.opening(x, z);
    if (opening) {
      flags[column] = opening === "rect" ? fieldCell.sky : fieldCell.upper;
      continue;
    }
    if (source.kind === "heightPair") {
      const interval = source.interval(x, z);
      highs[column] = interval.high + min.y;
      lows[column] = interval.low + min.y;
      flags[column] = fieldCell.outer;
    } else {
      highs[column] = Math.ceil(source.top(x, z)) + min.y;
      lows[column] = highs[column] - 2;
      flags[column] = source.ridge(x, z) ? fieldCell.ridge : fieldCell.outer;
      clean[column] = source.patchEdge(x, z) ? 0 : 1;
    }
    highest = Math.max(highest, highs[column] - 1);
  }
  if (highest === -Infinity) throw new RangeError("fieldShell must retain at least one occupied column.");
  for (let column = 0; column < size; column++) {
    visit();
    if (flags[column] < fieldCell.outer) continue;
    if (!pair) {
      for (let side = 0; side < 4; side++) {
        visit();
        const next = adjacent(column, side);
        if (next < 0 || flags[next] < fieldCell.outer) {
          clean[column] = 0;
          continue;
        }
        // Each pair of backing intervals overlaps at the lower backing's highest full cube.
        lows[column] = Math.min(lows[column], highs[next] - 2);
        if (highs[next] > highs[column] + 1) clean[column] = 0;
      }
    }
    lowest = Math.min(lowest, lows[column]);
  }
  return { bounds, size, pair, flags, lows, highs, clean, lowest, highest, position, adjacent };
}

export function planFieldShell(source: FieldShellSource, world: MapPosition, local: MapPosition, visit: () => void,
  charge: (bytes: number) => void) {
  const columns = sampleColumns(source, world, local, visit, charge);
  const { size, pair, flags, lows, highs, clean, position, adjacent, lowest, highest } = columns;
  const grid = worldColumns({
    min: { ...columns.bounds.min, y: lowest - (pair ? 0 : roofAir) },
    max: { ...columns.bounds.max, y: highest },
  });
  // Cell flags plus a roof-only cap per spatial cell; the latter also records all interior probe sites.
  charge(grid.size * (pair ? 1 : 2));
  const cells = new Uint8Array(grid.size), room = pair ? undefined : new Uint8Array(grid.size);
  const range = (column: number): readonly ColumnInterval[] =>
    column < 0 || flags[column] < fieldCell.outer ? [] : [{ low: lows[column], high: highs[column] }];
  function put(column: number, low: number, high: number, kind: number) {
    let at = grid.index(position(column, low));
    for (let y = low; y < high; y++, at += grid.plane) {
      visit();
      cells[at] = kind;
    }
  }
  for (let column = 0; column < size; column++) {
    visit();
    const flag = flags[column];
    if (flag < fieldCell.outer) {
      put(column, lowest, highest + 1, flag);
      continue;
    }
    const low = lows[column], high = highs[column];
    put(column, low, high, pair ? fieldCell.cavity : fieldCell.body);
    for (let side = 0; side < 4; side++) {
      visit();
      const next = adjacent(column, side);
      columnInterface(range(column), range(next), (interval, face) => {
        if (face === "left") put(column, interval.low, interval.high, fieldCell.side);
        if (pair && face === "shared") {
          // Join the cliff or overhang by one face, entirely within the design volume.
          if (high > highs[next]) put(column, interval.high - 1, interval.high, fieldCell.side);
          if (low < lows[next]) put(column, interval.low, interval.low + 1, fieldCell.side);
        }
      }, visit);
    }
    put(column, low, low + 1, fieldCell.soffit);
    const skin = flag === fieldCell.ridge ? fieldCell.ridge : !pair && clean[column] ? fieldCell.skin : fieldCell.outer;
    put(column, high - 1, high, skin);
  }
  if (room) {
    for (let column = 0; column < size; column++) {
      visit();
      const open = flags[column] < fieldCell.outer;
      const floor = grid.index(position(column, grid.min.y - 1));
      room[floor] = 1;
      for (let y = grid.min.y; y <= (open ? highest : lows[column] - 1); y++) {
        visit();
        const at = grid.index(position(column, y));
        room[at] = open ? 1 : 2;
        for (let side = 0; side < 4; side++) {
          visit();
          if (adjacent(column, side) === -1) room[grid.adjacent(at, side)] = 1;
        }
      }
    }
  }
  let writes = 0, plannedCells = 0;
  for (const cell of cells) {
    visit();
    if (cell) plannedCells++;
    if (cell >= fieldCell.soffit && ++writes > maxFieldShellWrites) {
      throw new RangeError(`fieldShell plans ${writes} writes; the per-call limit is ${maxFieldShellWrites}.`);
    }
  }
  return { cells, room, grid, writes, plannedCells };
}

export type FieldShellPlan = ReturnType<typeof planFieldShell>;

/** Nominate only backed tops away from the rim, openings and steep joins. */
export function nominatePairedTops({ cells, grid }: FieldShellPlan, visit: () => void) {
  const tops = new Uint8Array(grid.size);
  const { plane } = grid;
  const inside = (at: number) => cells[at] >= fieldCell.cavity;
  for (let at = 0; at < grid.size; at++) {
    visit();
    if (cells[at] !== fieldCell.outer || cells[at - plane] < fieldCell.soffit) continue;
    let side = 0;
    for (; side < 4; side++) {
      visit();
      const next = grid.adjacent(at, side);
      if (!inside(next - plane) || inside(next + 2 * plane)) break;
    }
    if (side === 4) tops[at] = 1;
  }
  return tops;
}
