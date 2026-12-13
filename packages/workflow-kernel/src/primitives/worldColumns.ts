import type { PartBox, Position } from "../../../core/src/parts.ts";
import { axisLimit } from "./common.ts";

export type ColumnInterval = Readonly<{ low: number; high: number }>;
export type ColumnFace = "left" | "right" | "shared";

export const maxColumnCells = 131_072;

/** Columns contain sorted, disjoint half-open world Y intervals. Emit their face partition in Y order. */
export function columnInterface(left: readonly ColumnInterval[], right: readonly ColumnInterval[],
  emit: (range: ColumnInterval, face: ColumnFace) => void, visit = () => {}) {
  for (const column of [left, right]) {
    if (column.length > axisLimit) throw new RangeError(`A world column supports at most ${axisLimit} intervals.`);
    let stop = -Infinity;
    for (const { low, high } of column) {
      visit();
      if (!Number.isSafeInteger(low) || !Number.isSafeInteger(high) || low < stop || low >= high) {
        throw new RangeError("World column intervals must be sorted, disjoint half-open integer spans.");
      }
      stop = high;
    }
  }
  let a = 0, b = 0, onLeft = false, onRight = false, low = -Infinity;
  while (a < left.length * 2 || b < right.length * 2) {
    visit();
    const nextLeft = left[a >> 1], nextRight = right[b >> 1];
    const leftY = nextLeft ? onLeft ? nextLeft.high : nextLeft.low : Infinity;
    const rightY = nextRight ? onRight ? nextRight.high : nextRight.low : Infinity;
    const high = Math.min(leftY, rightY);
    if (low < high && (onLeft || onRight)) emit({ low, high }, onLeft && onRight ? "shared" : onLeft ? "left" : "right");
    if (leftY === high) { a++; onLeft = !onLeft; }
    if (rightY === high) { b++; onRight = !onRight; }
    low = high;
  }
}

/** A bounded local raster with one exterior halo. Within the hull all six neighbors can be indexed directly. */
export function worldColumns({ min, max }: PartBox) {
  const sx = max.x - min.x + 3, sz = max.z - min.z + 3, sy = max.y - min.y + 3;
  const plane = sx * sz, size = plane * sy;
  if (![min.x, min.y, min.z, max.x, max.y, max.z].every(Number.isSafeInteger) ||
      ![sx, sz, sy].every(n => n >= 3 && n <= axisLimit + 2) || size > maxColumnCells) {
    throw new RangeError(`World column raster needs ${size} cells; the limit is ${maxColumnCells}, including its halo.`);
  }
  const x0 = min.x - 1, z0 = min.z - 1, y0 = min.y - 1;
  const offsets = [1, -1, sx, -sx, plane, -plane] as const;
  function index({ x, y, z }: Position): number {
    return !Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(z) ||
      x < x0 || x >= x0 + sx || z < z0 || z >= z0 + sz || y < y0 || y >= y0 + sy ? -1
      : (y - y0) * plane + (z - z0) * sx + x - x0;
  }
  function position(at: number): Position {
    return { x: x0 + at % sx, y: y0 + Math.floor(at / plane), z: z0 + Math.floor(at % plane / sx) };
  }
  function adjacent(at: number, direction: number): number {
    const x = at % sx, z = Math.floor(at % plane / sx);
    if (direction === 0 && x === sx - 1 || direction === 1 && x === 0 || direction === 2 && z === sz - 1 ||
        direction === 3 && z === 0 || direction === 4 && at >= size - plane || direction === 5 && at < plane) return -1;
    return at + offsets[direction];
  }
  function boundary(at: number): boolean {
    const x = at % sx, z = Math.floor(at % plane / sx);
    return x === 0 || x === sx - 1 || z === 0 || z === sz - 1 || at < plane || at >= size - plane;
  }
  function intervals(at: number, occupied: (at: number) => boolean, visit: () => void, emit: (range: ColumnInterval) => void) {
    let low = 0;
    for (let y = min.y; y <= max.y + 1; y++, at += plane) {
      visit();
      if (y <= max.y && occupied(at)) {
        if (low === 0) low = y - y0;
      } else if (low) {
        emit({ low: y0 + low, high: y });
        low = 0;
      }
    }
  }
  return { min, max, plane, size, offsets, index, position, adjacent, boundary, intervals };
}

export type WorldColumns = ReturnType<typeof worldColumns>;

/** Flood with one fixed-size integer queue. Every examined cell and face is charged to the caller. */
export function floodColumns(grid: WorldColumns, start: number | Iterable<number>, accepts: (at: number) => boolean, visit: () => void) {
  const seen = new Uint8Array(grid.size), queue = new Uint32Array(grid.size);
  let count = 0;
  function enqueue(at: number) {
    if (at < 0 || at >= grid.size || seen[at] || !accepts(at)) return;
    seen[at] = 1;
    queue[count++] = at;
  }
  if (typeof start === "number") enqueue(start);
  else for (const at of start) { visit(); enqueue(at); }
  for (let head = 0; head < count; head++) {
    visit();
    for (let side = 0; side < 6; side++) {
      visit();
      enqueue(grid.adjacent(queue[head], side));
    }
  }
  return { seen, count };
}
