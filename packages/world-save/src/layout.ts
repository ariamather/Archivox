import type { SceneBlock } from "../../core/src/index.ts";
import { blockState, stateParts } from "../../schematic/src/exchange-common.ts";
import { javaBlockState } from "../../schematic/src/java-catalog.ts";
import { MAX_Y } from "./terrain.ts";

export interface Stamp {
  id: string;
  blocks: readonly SceneBlock[];
  /** Facade used for the entrance and yaw. Blocks retain their supplied orientation. */
  front?: "north" | "south" | "east" | "west";
}

export interface Position { x: number; y: number; z: number }
export interface Entrance extends Position { yaw: number }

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

function measure({ id, blocks }: Stamp, states: States) {
  const min = { x: Infinity, y: Infinity, z: Infinity };
  const max = { x: -Infinity, y: -Infinity, z: -Infinity };
  for (const { x, y, z, state, entity } of blocks) {
    if (![x, y, z].every(Number.isSafeInteger)) throw new Error(`Invalid block position in stamp ${id}`);
    const canonical = states.get(state);
    if (isAir(canonical)) {
      if (entity !== undefined) throw new Error(`Air cannot carry a block entity at ${x},${y},${z} in ${id}`);
      continue;
    }
    min.x = Math.min(x, min.x); min.y = Math.min(y, min.y); min.z = Math.min(z, min.z);
    max.x = Math.max(x, max.x); max.y = Math.max(y, max.y); max.z = Math.max(z, max.z);
  }
  if (min.x === Infinity) throw new Error(`Stamp ${id} contains no occupied blocks`);
  const size = { x: max.x - min.x + 1, y: max.y - min.y + 1, z: max.z - min.z + 1 };
  return { min, size };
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

export function layout(stamps: readonly Stamp[], baseY: number, states: States) {
  if (!stamps.length) throw new Error("At least one stamp is required");
  const ids = new Set<string>();
  const plots = stamps.map(stamp => {
    if (!stamp.id.trim() || ids.has(stamp.id)) throw new Error(`Empty or duplicate stamp ID: ${stamp.id}`);
    ids.add(stamp.id);
    const { min, size } = measure(stamp, states);
    if (baseY + size.y - 1 > MAX_Y) throw new Error(`Stamp ${stamp.id} exceeds build height ${MAX_Y}`);
    return { stamp, min, size, width: Math.ceil(size.x / 16), depth: Math.ceil(size.z / 16), cx: 0, cz: 0 };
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
  return plots.map(p => {
    const min = { x: (p.cx - centreX) * 16, y: baseY, z: (p.cz - centreZ) * 16 };
    const max = { x: min.x + p.size.x - 1, y: baseY + p.size.y - 1, z: min.z + p.size.z - 1 };
    const door = entrance(min, max, p.stamp.front);
    if ([min.x, min.z, max.x, max.z, door.x, door.z].some(v => Math.abs(v) >= 29_999_984)) {
      throw new Error(`Stamp ${p.stamp.id} exceeds the Minecraft world border`);
    }
    const entry: GalleryEntry = {
      id: p.stamp.id, bounds: { min, max }, entrance: door,
      tp: `/tp @s ${door.x + 0.5} ${door.y} ${door.z + 0.5} ${door.yaw} 0`,
    };
    return { stamp: p.stamp, sourceMin: p.min, entry };
  });
}
