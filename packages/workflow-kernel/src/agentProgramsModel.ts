import { isNonBlankText, mapPosition } from "../../core/src/workflowGeometry.ts";
import { integerInRange } from "./workflowNumbers.ts";
import type { Position, SceneBlock } from "../../core/src/index.ts";
import { comparableBuildState, type BuildBlockCatalog } from "../../agent-tools/src/build-operations.ts";
import { AIR } from "@voxel-studio/schematic/nbt";
import { buildAxes, buildPositionKey, containsBuildPosition, type BuildVolume } from "./buildInspection.ts";
import type { WorkflowSize as Size } from "../../core/src/workflow.ts";

import { maxPlacedBlocks, maxPlotAxis, maxPlotCells } from "../../agent-tools/src/build-limits.ts";

export const programLimits = {
  maxSourceCharacters: 160_000, maxWrites: 8_000_000, timeoutMs: 8_000, maxParts: 256,
  maxChanges: maxPlacedBlocks, maxBlocks: maxPlacedBlocks, maxPlotAxis, maxPlotCells,
  maxUploadCells: 10_000_000, maxUploadVisits: 64_000_000, maxUploadBytes: 512 * 1024 * 1024,
};

/** A per-program cache with bounded retained state, even when the guest supplies unique keys. */
export function programCache<T, Args extends unknown[]>(resolve: (key: string, ...args: Args) => T) {
  const cache = new Map<string, T>();
  return (key: string, ...args: Args): T => {
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const value = resolve(key, ...args);
    if (cache.size < 4096) cache.set(key, value);
    return value;
  };
}

export function constructionBudget(deadline: number, label: "Program" | "Workflow", timeout: string, signal?: AbortSignal) {
  let writes = 0;
  let visits = 0;
  function check(): void {
    signal?.throwIfAborted();
    if (Date.now() >= deadline) throw new Error(timeout);
  }
  function visit(): void {
    if (++visits > programLimits.maxWrites * 4) throw new RangeError(`${label} visits too many cells.`);
    if ((visits & 511) === 0) check();
  }
  function write(): void {
    visit();
    if (++writes > programLimits.maxWrites) throw new RangeError(`${label} writes too many cells.`);
  }
  return { check, visit, write, get visits() { return visits; }, get writes() { return writes; } };
}

export interface ProgramScope {
  size: Size;
  expandable?: boolean;
  projectBounds: BuildVolume;
  writeRange: BuildVolume | null;
  writeMask?: ReadonlySet<string>;
  blocks: readonly SceneBlock[];
  blockCatalog?: BuildBlockCatalog;
  templateDataVersion?: number;
}

export interface WireBox { from: Position; to: Position }
export interface ProgramRegion { name: string; bounds: WireBox; own?: WireBox; writes: number }
export interface ProgramRecipe { code: string; seed: number; parts: ProgramRegion[] }
export interface ProgramDelta {
  changes: SceneBlock[];
  parts: ProgramRegion[];
  writes: number;
  cleared?: boolean;
  cells?: number;
}

export function validateProgramSource(code: string, seed: number, lengthError: string) {
  if (!isNonBlankText(code, programLimits.maxSourceCharacters)) throw new RangeError(lengthError);
  if (!integerInRange(seed, 0, 0xffffffff)) throw new RangeError("Seed must be an unsigned 32-bit integer.");
}

export function splitProgramPath(value: unknown) {
  if (typeof value !== "string" || value.length > 240) throw new TypeError("A part path must be a string of up to 240 characters.");
  const segments = value.split("/").map(segment => segment.trim());
  if (segments.some(segment => !segment || segment.length > 80)) throw new TypeError("Part path segments must have 1–80 characters.");
  return segments;
}

export function programPartId(path: string) { return `voxel-part:${path}`; }

export function unionWireBox(first: WireBox, second: WireBox): WireBox {
  const combined = { from: { ...first.from }, to: { ...first.to } };
  extendWireBox(combined, second.from, second.to);
  return combined;
}

export function pointWireBox(position: Position): WireBox {
  return { from: { ...position }, to: { ...position } };
}

export function extendWireBox(box: WireBox, position: Position, high = position) {
  for (const axis of buildAxes) {
    box.from[axis] = Math.min(box.from[axis], position[axis]);
    box.to[axis] = Math.max(box.to[axis], high[axis]);
  }
}

const plotLimit = mapPosition(() => programLimits.maxPlotAxis - 1);

/** Ordinary plots retain their existing axes, even where an imported axis cannot grow further. */
export function programWriteLimit({ expandable, projectBounds }: Pick<ProgramScope, "expandable" | "projectBounds">): Position {
  return expandable ? mapPosition(axis => Math.max(projectBounds.max[axis], plotLimit[axis])) : projectBounds.max;
}

export function assertProgramWrite(scope: ProgramScope, position: Position, limit?: Position) {
  if (!validBuildPosition(position, limit) ||
      !scope.expandable && !containsBuildPosition(scope.projectBounds, position)) {
    throw new RangeError(`Position (${position.x},${position.y},${position.z}) must stay inside the project's build bounds.`);
  }
  const { writeRange, writeMask } = scope;
  if (writeRange && !containsBuildPosition(writeRange, position) || writeMask && !writeMask.has(buildPositionKey(position))) {
    throw new RangeError(`Position (${buildPositionKey(position)}) is outside the active write selection.`);
  }
}

export function validBuildPosition(position: Position, limit = plotLimit) {
  return buildAxes.every(axis => integerInRange(position[axis], 0, limit[axis]));
}

/** Computes and checks the closed upper corner of an expanded project. */
export function expandedProgramExtent(max: Position, position: Position): Position {
  const next = mapPosition(axis => Math.max(max[axis], position[axis]));
  if ((next.x + 1) * (next.y + 1) * (next.z + 1) > programLimits.maxPlotCells) {
    throw new RangeError("The expanded project exceeds the supported build volume.");
  }
  return next;
}

export function programBlockMap(blocks: readonly SceneBlock[]) {
  return new Map(blocks.map(block => [buildPositionKey(block), block]));
}

export function programSceneState(catalog?: BuildBlockCatalog) {
  const compare = programCache((_, block: SceneBlock | undefined) => comparableBuildState(block, catalog));
  return (block: SceneBlock | undefined) => {
    const stored = block?.state ?? AIR;
    if (!catalog || !stored.includes(":") || stored.startsWith("minecraft:")) return stored;
    return compare(stored, block);
  };
}

export function setProgramCell(scope: ProgramScope, base: ReadonlyMap<string, SceneBlock>, changes: Map<string, SceneBlock>,
  position: Position, state: string, compare: ReturnType<typeof programSceneState>) {
  assertProgramWrite(scope, position);
  const key = buildPositionKey(position);
  stageProgramCell(base, changes, key, position, state, compare);
}

/** Stages a write after the caller has checked its position against the active selection. */
export function stageProgramCell(base: ReadonlyMap<string, SceneBlock>, changes: Map<string, SceneBlock>, key: string,
  position: Position, state: string, compare: ReturnType<typeof programSceneState>) {
  const before = base.get(key);
  if (compare(before) === state) {
    changes.delete(key);
    return;
  }
  if (before?.entity !== undefined) throw new Error(`Position (${key}) contains a protected block entity.`);
  if (!changes.has(key) && changes.size >= programLimits.maxChanges) {
    throw new RangeError(`A local candidate can change at most ${programLimits.maxChanges} distinct cells.`);
  }
  changes.set(key, { ...position, state });
}

const pathPrefixes = new WeakMap<readonly string[], readonly string[]>();

export function recordProgramRegion(regions: Map<string, ProgramRegion>, path: readonly string[], position: Position) {
  let prefixes = pathPrefixes.get(path);
  if (!prefixes) {
    prefixes = path.map((_, i) => path.slice(0, i + 1).join("/"));
    pathPrefixes.set(path, prefixes);
  }
  for (let i = 0; i < prefixes.length; i++) {
    const name = prefixes[i];
    const own = i === prefixes.length - 1;
    const region = regions.get(name);
    if (region) {
      extendWireBox(region.bounds, position);
      if (own) {
        if (region.own) extendWireBox(region.own, position);
        else region.own = pointWireBox(position);
      }
      region.writes++;
      continue;
    }
    if (regions.size >= programLimits.maxParts) throw new RangeError(`Use at most ${programLimits.maxParts} named parts, counting path levels.`);
    regions.set(name, { name, bounds: pointWireBox(position), ...(own && { own: pointWireBox(position) }), writes: 1 });
  }
}
