import { integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import type { Position, SceneBlock, ScenePart } from "../../../packages/core/src/index.ts";
import { partHierarchy } from "./partHierarchy.ts";

type Column = { x: number; z: number; ys: number[] };
type Row = { x: number; columns: Column[] };
const fluidsAndAir = new Set(["minecraft:water", "minecraft:lava", "minecraft:air", "minecraft:cave_air", "minecraft:void_air"]);

function indexColumns(blocks: readonly SceneBlock[]) {
  const grouped = new Map<number, Map<number, Column>>();
  for (const { x, y, z, state } of blocks) {
    if (fluidsAndAir.has(state.split("[", 1)[0])) continue;
    let row = grouped.get(x);
    if (!row) grouped.set(x, row = new Map());
    let column = row.get(z);
    if (!column) row.set(z, column = { x, z, ys: [] });
    column.ys.push(y);
  }
  return [...grouped].sort(([a], [b]) => a - b).map(([x, row]): Row => ({
    x,
    columns: [...row.values()].sort((a, b) => a.z - b.z).map(column => ({
      ...column, ys: column.ys.sort((a, b) => a - b),
    })),
  }));
}

function firstAtLeast<T>(ordered: readonly T[], threshold: number, number: (item: T) => number) {
  let low = 0, high = ordered.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (number(ordered[middle]) < threshold) low = middle + 1;
    else high = middle;
  }
  return low;
}

function supportsForPart({ min, max }: ScenePart, rows: readonly Row[]) {
  const columns: { at: Position; ground: number }[] = [];
  let base = Infinity;
  const rowStart = firstAtLeast(rows, min.x, row => row.x);
  for (let index = rowStart; index < rows.length && rows[index].x <= max.x; index++) {
    const { columns: row } = rows[index];
    const start = firstAtLeast(row, min.z, column => column.z);
    for (let i = start; i < row.length && row[i].z <= max.z; i++) {
      const { x, z, ys } = row[i];
      const first = firstAtLeast(ys, min.y, y => y);
      const y = ys[first];
      if (y === undefined || y > max.y) continue;
      base = Math.min(base, y);
      // The previous occupied cell lies below the named part's box.
      columns.push({ at: { x, y, z }, ground: ys[first - 1] ?? -1 });
    }
  }
  return { base: Number.isFinite(base) ? base : min.y, columns };
}

function findOverhang(part: ScenePart, path: string, rows: readonly Row[], tolerance: number) {
  const { base, columns } = supportsForPart(part, rows);
  let overhanging = 0, deepestDrop = 0;
  let bounds: { from: Position; to: Position } | null = null;
  const samples: Position[] = [];
  for (const { at, ground } of columns) {
    const drop = base - ground - 1;
    if (drop <= tolerance) continue;
    overhanging++;
    deepestDrop = Math.max(deepestDrop, drop);
    if (samples.length < 5) samples.push(at);
    if (!bounds) bounds = { from: { ...at }, to: { ...at } };
    else {
      for (const axis of ["x", "y", "z"] as const) {
        bounds.from[axis] = Math.min(bounds.from[axis], at[axis]);
        bounds.to[axis] = Math.max(bounds.to[axis], at[axis]);
      }
    }
  }
  return { part: path, id: part.id, base, overhanging, columns: columns.length, deepestDrop, bounds, samples };
}

function integer(value: unknown, min: number, max: number) {
  if (!integerInRange(value, min, max)) {
    throw new Error(`Expected an integer between ${min} and ${max}.`);
  }
  return value;
}

export function checkAgentMaterialSupport(
  { projectId, revision, blocks, parts }: { projectId: string; revision: number; blocks: readonly SceneBlock[]; parts: readonly ScenePart[] },
  args: Record<string, unknown>,
) {
  if (!parts.length) throw new Error("This build has no named parts yet. Name its parts before checking support.");
  const tolerance = integer(args.tolerance ?? 0, 0, 64);
  const limit = integer(args.limit ?? 40, 1, 256);
  const prefixes = args.parts ?? [];
  if (!Array.isArray(prefixes) || prefixes.length > 32 || prefixes.some(value => typeof value !== "string" || !value || value.length > 240)) {
    throw new Error("Use up to 32 named part path prefixes.");
  }

  const { ordered, parentOf } = partHierarchy(parts);
  const groups = new Set(ordered.flatMap(part => parentOf(part)?.id ?? []));
  const paths = new Map<string, string>();
  const descendants = new Set<string>();
  for (const part of ordered) {
    const parent = parentOf(part);
    const parentPath = parent && paths.get(parent.id);
    const path = !parentPath || part.name.startsWith(parentPath + "/") ? part.name : parentPath + "/" + part.name;
    paths.set(part.id, path);
    for (let separator = path.lastIndexOf("/"); separator >= 0; separator = path.lastIndexOf("/", separator - 1)) {
      if (separator === 0) break;
      descendants.add(path.slice(0, separator));
    }
  }
  const selected = ordered.filter(part => {
    const path = paths.get(part.id) ?? part.name;
    if (groups.has(part.id) || descendants.has(path)) return false;
    return !prefixes.length || prefixes.some(prefix => path === prefix || path.startsWith(prefix + "/") || part.id === prefix);
  });
  const rows = selected.length ? indexColumns(blocks) : [];
  const flagged = selected.map(part => findOverhang(part, paths.get(part.id) ?? part.name, rows, tolerance))
    .filter(result => result.overhanging > 0).sort((a, b) => b.overhanging - a.overhanging || a.part.localeCompare(b.part));
  const reported = [];
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const part of flagged.slice(0, limit)) {
    bytes += encoder.encode(JSON.stringify(part)).length + 1;
    if (bytes > 26 * 1024) break;
    reported.push(part);
  }
  return {
    projectId, revision, checkedParts: selected.length, overhangingParts: flagged.length, parts: reported,
    ...reported.length < flagged.length && { truncated: true },
    note: "Column support is measured from the named part's lowest occupied level. Plot level zero passes, and liquids do not support a column.",
  };
}
