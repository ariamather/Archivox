import { finiteInRange, integerInRange } from "./workflowNumbers.ts";
import type { PartBox, Position } from "./parts.ts";
import type { WorkflowFront, WorkflowSize } from "./workflow.ts";

export const axes = ["x", "y", "z"] as const;
export const horizontalAxes = ["x", "z"] as const;
export const perpendicularAxis = { x: "z", z: "x" } as const;
export const fronts = ["+x", "-x", "+z", "-z"] as const satisfies readonly WorkflowFront[];
export const boxLimit = 64;
export const guideLimit = 256;

const frontFrames = {
  "+x": { normal: "x", lateral: perpendicularAxis.x, sign: 1, edge: "max" },
  "-x": { normal: "x", lateral: perpendicularAxis.x, sign: -1, edge: "min" },
  "+z": { normal: "z", lateral: perpendicularAxis.z, sign: 1, edge: "max" },
  "-z": { normal: "z", lateral: perpendicularAxis.z, sign: -1, edge: "min" },
} as const satisfies Record<WorkflowFront, {
  normal: typeof horizontalAxes[number]; lateral: typeof horizontalAxes[number]; sign: 1 | -1; edge: keyof PartBox;
}>;

export const frontFrame = (front: WorkflowFront) => frontFrames[front];

export function frontTopEdge(box: PartBox, front: WorkflowFront) {
  const { normal, lateral, edge } = frontFrame(front);
  const from = { ...box.min, y: box.max.y, [normal]: box[edge][normal] };
  return { from, to: { ...from, [lateral]: box.max[lateral] } };
}

export function mapPosition(read: (axis: keyof Position) => number): Position {
  return { x: read("x"), y: read("y"), z: read("z") };
}

export const boxEdges = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]] as const;
export const boxFaces = [[0, 4, 6, 2], [1, 3, 7, 5], [0, 1, 5, 4], [2, 6, 7, 3], [0, 2, 3, 1], [4, 5, 7, 6]] as const;

export function cellFaceBounds({ min, max }: PartBox): PartBox {
  return { min, max: mapPosition(axis => max[axis] + 1) };
}

export const boxSpan = (box: PartBox, axis: keyof Position) => box.max[axis] - box.min[axis] + 1;

export function invalid(path: string, message: string): never {
  throw new TypeError(`${path}: ${message}`);
}

export function isWorkflowObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPlainWorkflowRecord(value: unknown): value is Record<string, unknown> {
  return isWorkflowObject(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

export function object(input: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
  if (!isWorkflowObject(input)) invalid(path, "expected an object");
  for (const key of Object.keys(input)) {
    if (!keys.includes(key)) invalid(`${path}.${key}`, "unknown field");
  }
  return input as Record<string, unknown>;
}

export function ownData(input: object, key: PropertyKey, path: string, message: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(input, key);
  if (!descriptor?.enumerable || !("value" in descriptor)) invalid(path, message);
  return descriptor.value;
}

export function record(input: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
  if (!isPlainWorkflowRecord(input)) invalid(path, "expected a plain object");
  const normalized: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !keys.includes(key)) invalid(path, "unknown field");
    normalized[key] = ownData(input, key, path, "expected an enumerable data field");
  }
  return normalized;
}

export function sameWorkflowValue(before: unknown, after: unknown): boolean {
  if (before === after) return true;
  if (Array.isArray(before)) {
    return Array.isArray(after) && before.length === after.length && before.every((item, index) => sameWorkflowValue(item, after[index]));
  }
  if (!isWorkflowObject(before) || !isWorkflowObject(after)) return false;
  const keys = Object.keys(before);
  return keys.length === Object.keys(after).length && keys.every(key => Object.hasOwn(after, key) && sameWorkflowValue(before[key], after[key]));
}

export function matchingFields<K extends PropertyKey>(first: Partial<Record<K, unknown>>, second: Partial<Record<K, unknown>>,
  fields: readonly K[]) {
  return fields.every(field => first[field] === second[field]);
}

export function list(input: unknown, path: string, max: number, min = 0): unknown[] {
  if (!Array.isArray(input) || input.length < min || input.length > max) invalid(path, `expected ${min}–${max} entries`);
  return input;
}

/** Preserves the sparse-array behavior of the historical planning and ownership readers. */
export function readList<T>(input: unknown, path: string, max: number, read: (value: unknown, path: string) => T, min = 0): T[] {
  return list(input, path, max, min).map((value, index) => read(value, `${path}[${index}]`));
}

export function integer(input: unknown, path: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (!integerInRange(input, min, max)) invalid(path, "integer outside its range");
  return input + 0;
}

export function finite(input: unknown, path: string, min = -Infinity, max = Infinity): number {
  if (!finiteInRange(input, min, max)) invalid(path, "number outside its range");
  return input + 0;
}

export function booleanField(input: unknown, path: string): boolean {
  if (typeof input !== "boolean") invalid(path, "expected a boolean");
  return input;
}

export function isNonBlankText(value: unknown, max = Infinity): value is string {
  return typeof value === "string" && value.length <= max && Boolean(value.trim());
}

export function label(input: unknown, path: string, max = 256): string {
  if (!isNonBlankText(input, max) || input.includes("\0")) invalid(path, "invalid text");
  return input;
}

export function choice<const T extends string>(input: unknown, path: string, values: readonly T[]): T {
  if (!values.includes(input as T)) invalid(path, `expected ${values.join(", ")}`);
  return input as T;
}

type FieldReader = (value: unknown, path: string) => unknown;

/** Return the fields supplied by completed readers, keeping their declaration order. */
export function definedFields<T extends Record<string, unknown>>(value: T) {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

export function readOptional<T>(value: unknown, path: string, read: (value: unknown, path: string) => T): T | undefined {
  if (value !== undefined) return read(value, path);
}

export function readOptionalField<T>(value: Record<string, unknown>, key: string, path: string, read: (raw: unknown, path: string) => T) {
  if (value[key] !== undefined) return read(value[key], path);
}

/** Read present optional fields in schema order, preserving historical JSON shapes. */
export function optionalFields<T extends Record<string, FieldReader>>(value: Record<string, unknown>, path: string, readers: T) {
  const present = Object.entries(readers).filter(([key]) => value[key] !== undefined);
  return Object.fromEntries(present.map(([key, read]) => [key, read(value[key], path + "." + key)])) as {
    [K in keyof T]?: ReturnType<T[K]>;
  };
}

/** Validate the full record before applying the selected variant's field list. */
export function recordVariant<const K extends string>(variants: Record<K, readonly string[]>, tag = "kind") {
  const kinds = Object.keys(variants) as K[];
  const fields = [...new Set([tag, ...Object.values<readonly string[]>(variants).flat()])];
  return (input: unknown, path: string) => {
    const head = record(input, path, fields);
    const kind = choice(head[tag], path + "." + tag, kinds);
    const value = record(head, path, [tag, ...variants[kind]]);
    return { kind, value };
  };
}

export function uniqueBy<T>(values: readonly T[], key: (value: T) => string, path: string): Map<string, T> {
  const index = new Map<string, T>();
  for (const value of values) {
    const id = key(value);
    if (index.has(id)) invalid(path, `duplicate identifier ${id}`);
    index.set(id, value);
  }
  return index;
}

export function uniqueList<T>(values: T[], key: (value: T) => string, path: string): T[] {
  uniqueBy(values, key, path);
  return values;
}

const sha256Pattern = /^[0-9a-f]{64}$/u;

export function readSha256(input: unknown, path: string, message = "expected a lowercase SHA-256 digest"): string {
  if (typeof input !== "string" || input.length !== 64 || !sha256Pattern.test(input)) invalid(path, message);
  return input;
}

export function requireEntry<K, V>(index: ReadonlyMap<K, V>, key: K, path: string, message: string): V {
  const entry = index.get(key);
  if (entry === undefined) invalid(path, message);
  return entry;
}

/** Canonical row order for x-runs, with rows grouped by elevation and depth. */
export function compareRowPositions(a: Position, b: Position): number {
  return a.y - b.y || a.z - b.z || a.x - b.x;
}

/** Ordinal order, independent of the host locale. */
export const compareWorkflowText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function appendIndexed<K, V>(index: Map<K, V[]>, key: K, value: V) {
  const bucket = index.get(key);
  if (bucket) bucket.push(value);
  else index.set(key, [value]);
}

/** Index of the first entry satisfying a monotone predicate, or the row's length. */
export function lowerBound<T>(row: readonly T[], atOrAfter: (entry: T) => boolean): number {
  let lo = 0, hi = row.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (atOrAfter(row[mid])) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export type Extents = Position;

export function workflowExtents(size?: WorkflowSize): Extents {
  return size ? { x: integer(size.width, "size.width", 1), y: integer(size.height, "size.height", 1), z: integer(size.length, "size.length", 1) }
    : { x: Number.MAX_SAFE_INTEGER, y: Number.MAX_SAFE_INTEGER, z: Number.MAX_SAFE_INTEGER };
}

export function position(input: unknown, path: string, extents: Extents): Position {
  const value = object(input, path, axes);
  return readBoundedPosition(value, path, extents);
}

export const readBoundedPosition = (value: Record<string, unknown>, path: string, extents: Extents) =>
  mapPosition(axis => integer(value[axis], `${path}.${axis}`, 0, extents[axis] - 1));

const boxFields = ["min", "max"] as const;

export function box(input: unknown, path: string, extents: Extents): PartBox {
  return readBox(object(input, path, boxFields), path, extents, position);
}

export function strictBox(input: unknown, path: string, extents: Extents): PartBox {
  const value = record(input, path, boxFields);
  // Inspect both endpoint records before checking their coordinates.
  const points = { min: record(value.min, `${path}.min`, axes), max: record(value.max, `${path}.max`, axes) };
  return readBox(points, path, extents, readBoundedPosition);
}

function readBox<T>(value: Record<string, T>, path: string, extents: Extents,
  read: (input: T, path: string, extents: Extents) => Position): PartBox {
  const min = read(value.min, `${path}.min`, extents);
  const max = read(value.max, `${path}.max`, extents);
  if (axes.some(axis => min[axis] > max[axis])) invalid(path, "reversed closed bounds");
  return { min, max };
}

export function boxes(input: unknown, path: string, extents: Extents): PartBox[] {
  return readList(input, path, boxLimit, (value, at) => box(value, at, extents), 1);
}

export function containsPoint(box: PartBox, point: Position): boolean {
  return axes.every(axis => box.min[axis] <= point[axis] && point[axis] <= box.max[axis]);
}

export function intersects(first: PartBox, second: PartBox, dimensions: readonly (keyof Position)[] = axes): boolean {
  return dimensions.every(axis => first.min[axis] <= second.max[axis] && second.min[axis] <= first.max[axis]);
}

/** Bit 0 selects high X, bit 1 high Y, and bit 2 high Z. Callers supply face coordinates. */
export function boxCorners({ min, max }: PartBox): Position[] {
  const ends = [min, max];
  return Array.from({ length: 8 }, (_, i) => ({ x: ends[i & 1].x, y: ends[(i >> 1) & 1].y, z: ends[(i >> 2) & 1].z }));
}

export function containsBox(outer: PartBox, inner: PartBox, dimensions: readonly (keyof Position)[] = axes): boolean {
  return dimensions.every(axis => outer.min[axis] <= inner.min[axis] && inner.max[axis] <= outer.max[axis]);
}

export function samePosition(first: Position, second: Position): boolean {
  return matchingFields(first, second, axes);
}

/** The farthest cell reached by ordered closed intervals, starting at the requested first cell. */
export function coveredThrough(intervals: Iterable<readonly [number, number]>, first: number, last: number): number {
  let end = first - 1;
  for (const [start, finish] of intervals) {
    if (start > end + 1) break;
    end = Math.max(end, finish);
    if (end >= last) break;
  }
  return end;
}

/** Tests the union of closed boxes by sweeping their boundary planes, without visiting cells. */
export function covers(target: PartBox, sources: readonly PartBox[]): boolean {
  const overlapping = sources.filter(source => intersects(target, source));
  if (overlapping.some(source => containsBox(source, target))) return true;

  function boundaries(axis: "y" | "z", candidates: readonly PartBox[]): number[] {
    const starts = new Set([target.min[axis]]);
    for (const source of candidates) {
      if (source.min[axis] > target.min[axis]) starts.add(source.min[axis]);
      if (source.max[axis] < target.max[axis]) starts.add(source.max[axis] + 1);
    }
    return [...starts];
  }

  for (const y of boundaries("y", overlapping)) {
    const layer = overlapping.filter(source => source.min.y <= y && y <= source.max.y);
    for (const z of boundaries("z", layer)) {
      const row = layer.filter(source => source.min.z <= z && z <= source.max.z)
        .map(source => [source.min.x, source.max.x] as const).sort(([a], [b]) => a - b);
      if (coveredThrough(row, target.min.x, target.max.x) < target.max.x) return false;
    }
  }
  return true;
}
