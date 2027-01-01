import { ScenePageRoot, type SceneBlock } from "../../core/src/index.ts";
import { historyToken } from "../../core/src/historySteps.ts";
import { SCENE_PAGE_VOLUME } from "@voxel/core/renderProtocol";
import { blockState, stateParts } from "@voxel-studio/schematic/nbt";
import { javaBlockState } from "../../schematic/src/java-catalog.ts";
import { MAX_Y, MIN_Y, worldHeightError } from "./terrain.ts";

interface StampMetadata {
  id: string;
  /** Facade used for the entrance and yaw. Blocks retain their supplied orientation. */
  front?: "north" | "south" | "east" | "west";
  /** A fixed reference point in source coordinates and its destination. */
  anchor?: StampTransform;
}

/** Replay stable source blocks synchronously in batches of at most one scene page. */
export interface PagedStamp extends StampMetadata {
  pages(): Iterable<StampPage>;
}

export interface RootStamp extends StampMetadata {
  root: ScenePageRoot;
}

export type Stamp = PagedStamp | RootStamp;
export type StampInput = Stamp;

export interface StampPage {
  readonly sequence: number;
  readonly blocks: readonly SceneBlock[];
}

export interface Position { x: number; y: number; z: number }
export interface Entrance extends Position { yaw: number }
/** The source reference and its destination define a translation on all three axes. */
export interface StampTransform { local: Position; world: Position }

export interface GalleryEntry {
  id: string;
  bounds: { min: Position; max: Position };
  entrance: Entrance;
  tp: string;
}

export interface WorldIndex {
  spawn: Entrance;
  stamps: GalleryEntry[];
}

const axes = ["x", "y", "z"] as const;
const worldBorder = 29_999_984;
const maxOccupiedBlocks = 500_000;

// Exact renames for Studio's canonical names and unambiguous legacy Java IDs.
const java1201Names = new Map([
  ["minecraft:iron_chain", "minecraft:chain"], ["minecraft:short_grass", "minecraft:grass"],
  ["minecraft:grass_path", "minecraft:dirt_path"], ["minecraft:sign", "minecraft:oak_sign"],
  ["minecraft:wall_sign", "minecraft:oak_wall_sign"],
]);

export class States {
  private canonical = new Map<string, string>();
  readonly namespaces = new Set<string>();

  requireResource(id: unknown) {
    if (typeof id !== "string") return;
    const namespace = /^([a-z0-9_.-]+):[a-z0-9_./-]+$/.exec(id)?.[1];
    if (!namespace || namespace === "minecraft") return;
    this.namespaces.add(namespace);
    if (namespace === "copycats") this.namespaces.add("create");
  }

  get(state: string) {
    const cached = this.canonical.get(state);
    if (cached !== undefined) return cached;
    const { name: inputName, properties } = stateParts(state);
    const name = java1201Names.get(inputName) ?? inputName;
    const result = blockState(name, properties);
    if (name.startsWith("minecraft:") && !javaBlockState({ name, properties })) {
      throw new Error(`Unsupported Java 1.20.1 vanilla block state: ${result}`);
    }
    this.requireResource(name);
    this.canonical.set(state, result);
    return result;
  }
}

export function isAir(state: string) {
  return state === "minecraft:air" || state === "minecraft:cave_air" || state === "minecraft:void_air";
}

function* blockPages(stamp: PagedStamp): Iterable<readonly SceneBlock[]> {
  let sequence = 0;
  for (const page of stamp.pages()) {
    if (page.sequence !== sequence++ || page.blocks.length > SCENE_PAGE_VOLUME) {
      throw new Error(`Invalid block page ${page.sequence} in stamp ${stamp.id}`);
    }
    yield page.blocks;
  }
}

function stampBlockLimit(id: string, at: Position, limit: number) {
  return Object.assign(new RangeError(`World export exceeds ${limit} occupied blocks in ${id} at ${at.x},${at.y},${at.z}`), {
    code: "WORKING_SET", stage: "preflight", format: "flat-world", metric: "occupiedBlocks",
    actual: limit + 1, limit, source: id, at, suggestion: "Export fewer blocks in one world.",
  });
}

function* stampBlocks(stamp: StampInput) {
  if ("root" in stamp) yield* stamp.root.blockValues();
  else for (const page of blockPages(stamp)) yield* page;
}

export function measureStamps(stamps: readonly StampInput[], states: States, signal?: AbortSignal,
    limit = maxOccupiedBlocks) {
  if (!stamps.length) throw new Error("At least one stamp is required");
  const ids = new Set<string>();
  let occupiedBlocks = 0;
  const measured = stamps.map(stamp => {
    signal?.throwIfAborted();
    const { id } = stamp;
    if (!id.trim() || ids.has(id)) throw new Error(`Empty or duplicate stamp ID: ${id}`);
    ids.add(id);
    const start = occupiedBlocks;
    function* occupied() {
      for (const block of stampBlocks(stamp)) {
        const { x, y, z, state, entity } = block;
        if (occupiedBlocks % 256 === 0) signal?.throwIfAborted();
        if (!axes.every(axis => Number.isSafeInteger(block[axis]))) throw new Error(`Invalid block position in stamp ${id}`);
        if (isAir(states.get(state))) {
          if (entity !== undefined) throw new Error(`Air cannot carry a block entity at ${x},${y},${z} in ${id}`);
          continue;
        }
        if (++occupiedBlocks > limit) throw stampBlockLimit(id, { x, y, z }, limit);
        yield block;
      }
    }
    let root: ScenePageRoot;
    if ("root" in stamp) {
      for (const _ of occupied()) { /* Validate the pinned source without copying its pages. */ }
      root = stamp.root.blockCount === occupiedBlocks - start ? stamp.root :
        stamp.root.withChanges(airChanges(stamp.root, states), stamp.root.token, signal);
    } else {
      const token = historyToken(id, { cursor: 0, revision: 0, blockRevision: 0, latestVersion: 0 });
      root = ScenePageRoot.from({ forEachBlock(visit) { for (const block of occupied()) visit(block); } }, token, signal);
      if (root.blockCount !== occupiedBlocks - start) throw new Error(`Duplicate block in stamp ${id}`);
    }
    if (!root.bounds) throw new Error(`Stamp ${id} contains no occupied blocks`);
    const { minX, minY, minZ, maxX, maxY, maxZ } = root.bounds;
    const min = { x: minX, y: minY, z: minZ }, max = { x: maxX, y: maxY, z: maxZ };
    const size = { x: max.x - min.x + 1, y: max.y - min.y + 1, z: max.z - min.z + 1 };
    return { stamp, root, sourceBounds: { min, max }, size };
  });
  return { measured, occupiedBlocks };
}

function* airChanges(root: ScenePageRoot, states: States) {
  for (const block of root.blockValues()) {
    if (isAir(states.get(block.state))) yield { ...block, state: "minecraft:air" };
  }
}

function entrance(min: Position, max: Position, front: Stamp["front"]): Entrance {
  const x = min.x + Math.floor((max.x - min.x) / 2);
  const z = min.z + Math.floor((max.z - min.z) / 2);
  const y = min.y;
  switch (front) {
    case "north": return { x, y, z: min.z - 6, yaw: 0 };
    case "west": return { x: min.x - 6, y, z, yaw: -90 };
    case "east": return { x: max.x + 6, y, z, yaw: 90 };
    case undefined:
    case "south": return { x, y, z: max.z + 6, yaw: 180 };
    default: throw new Error(`Unknown facade: ${front}`);
  }
}

type MeasuredStamp = ReturnType<typeof measureStamps>["measured"][number];

function pack(measured: readonly MeasuredStamp[], baseY: number) {
  const plots = measured.filter(p => p.stamp.anchor === undefined).map(({ stamp, size }) => {
    return { id: stamp.id, width: Math.ceil(size.x / 16), depth: Math.ceil(size.z / 16), cx: 0, cz: 0 };
  });

  // Shelf packing in chunks. Reserve one full chunk between plots and rows.
  const area = plots.reduce((sum, p) => sum + (p.width + 1) * (p.depth + 1), 0);
  const rowLimit = Math.min(32, Math.ceil(Math.sqrt(area)));
  let nextX = 0, nextZ = 0, rowDepth = 0, width = 0;
  for (const p of plots) {
    if (nextX && nextX + p.width > rowLimit) {
      nextZ += rowDepth + 1;
      nextX = 0;
      rowDepth = 0;
    }
    p.cx = nextX;
    p.cz = nextZ;
    nextX += p.width + 1;
    rowDepth = Math.max(rowDepth, p.depth);
    width = Math.max(width, nextX - 1);
  }
  const centreX = Math.floor(width / 2), centreZ = Math.floor((nextZ + rowDepth) / 2);
  return new Map(plots.map(p => [p.id, { x: (p.cx - centreX) * 16, y: baseY, z: (p.cz - centreZ) * 16 }]));
}

function anchoredOrigin(id: string, anchor: StampTransform, sourceMin: Position): Position {
  const origin = { ...sourceMin };
  for (const axis of axes) {
    const local = anchor?.local?.[axis], world = anchor?.world?.[axis];
    const delta = world - local;
    if (![local, world, delta].every(Number.isSafeInteger)) {
      throw new Error(`Invalid anchor or translation on ${axis} in stamp ${id}`);
    }
    origin[axis] += delta;
  }
  return origin;
}

export function place(position: Position, local: Position, world: Position): Position {
  return { x: position.x - local.x + world.x, y: position.y - local.y + world.y, z: position.z - local.z + world.z };
}

export function layout(measured: readonly MeasuredStamp[], baseY: number, signal?: AbortSignal, minimumY = baseY) {
  const origins = pack(measured, baseY);
  const plots = measured.map(({ stamp, root, sourceBounds }) => {
    const { id, front, anchor } = stamp;
    const local = sourceBounds.min;
    const min = anchor === undefined ? origins.get(id)! : anchoredOrigin(id, anchor, local);
    const max = place(sourceBounds.max, local, min);
    if (min.y < minimumY) throw worldHeightError("minY", min.y, minimumY, id, min);
    if (max.y > MAX_Y) throw worldHeightError("maxY", max.y, MAX_Y, id, max);
    const door = entrance(min, max, front);
    door.y = Math.max(MIN_Y + 1, door.y);
    if ([min.x, min.z, max.x, max.z, door.x, door.z].some(v => !Number.isSafeInteger(v) || Math.abs(v) >= worldBorder)) {
      throw new Error(`Stamp ${id} or its entrance exceeds the Minecraft world border`);
    }
    const entry: GalleryEntry = {
      id, bounds: { min, max }, entrance: door,
      tp: `/tp @s ${door.x + 0.5} ${door.y} ${door.z + 0.5} ${door.yaw} 0`,
    };
    return { root, sourceBounds, transform: { local, world: min }, entry };
  });

  // Shelf corridors already keep automatic entrances clear. Fixed placements can cross them.
  if (origins.size !== plots.length) validateFixedPlots(plots, signal);
  return plots;
}

type Plot = ReturnType<typeof layout>[number];
export function sharedBounds(a: GalleryEntry["bounds"], b: GalleryEntry["bounds"]) {
  const box = { min: { ...a.min }, max: { ...a.max } };
  for (const axis of axes) {
    box.min[axis] = Math.max(a.min[axis], b.min[axis]);
    box.max[axis] = Math.min(a.max[axis], b.max[axis]);
    if (box.min[axis] > box.max[axis]) return;
  }
  return box;
}

function atWorld({ root, transform: { local, world } }: Plot, p: Position) {
  const { x, y, z } = place(p, world, local);
  return root.blockAt(x, y, z);
}

function validateFixedPlots(plots: readonly Plot[], signal?: AbortSignal) {
  for (const [i, plot] of plots.entries()) {
    const { root, entry, transform: { local, world } } = plot;
    for (let j = 0; j < i; j++) {
      signal?.throwIfAborted();
      const shared = sharedBounds(entry.bounds, plots[j].entry.bounds);
      if (!shared) continue;
      const min = place(shared.min, world, local), max = place(shared.max, world, local);
      root.forEachInBounds({ minX: min.x, minY: min.y, minZ: min.z, maxX: max.x, maxY: max.y, maxZ: max.z }, block => {
        const p = place(block, local, world);
        if (atWorld(plots[j], p)) throw new Error(`Duplicate block at ${p.x},${p.y},${p.z} in stamp ${entry.id}`);
      });
    }
    for (const { entry: { id, entrance: { x, y, z } } } of plots) {
      for (const height of [y, y + 1]) if (atWorld(plot, { x, y: height, z })) {
        throw new Error(`Stamp ${entry.id} obstructs the entrance of ${id} at ${x},${height},${z}`);
      }
    }
  }
}
