import { box16, decodeBlockState, panelBox, slabBox, type BlockFacts } from "@voxel/workflow-kernel/blockGeometry";
import { vanillaCollision } from "@voxel/workflow-kernel/blockCollision";
import type { PartBox } from "../../../packages/core/src/parts.ts";
import type { VoxelAxis, VoxelBox, VoxelShape } from "./voxelFaces.ts";
import { connectionVisual } from "./fallbackConnections.ts";
import { furnitureVisual } from "./fallbackFurniture.ts";

export function voxelBox({ min, max }: PartBox): VoxelBox {
  return { min: [min.x, min.y, min.z], max: [max.x, max.y, max.z] };
}

function box(x: number, y: number, z: number, width: number, height: number, length: number,
  tile?: string, stretch?: boolean): VoxelBox {
  return { min: [x, y, z], max: [x + width, y + height, z + length], tile, stretch };
}

function redstoneLamp(b: BlockFacts, transparent: boolean): VoxelShape {
  const tile = b.properties.lit === "true" ? "redstone-lamp-lit" : "redstone-lamp-unlit";
  return { id: b.id, transparent, full: true, boxes: [{ ...voxelBox(box16(0, 0, 0, 16, 16, 16)), tile }] };
}

const wireArms = [
  ["north", 0.375, 0, 0.25, 0.3125], ["south", 0.375, 0.6875, 0.25, 0.3125],
  ["west", 0, 0.375, 0.3125, 0.25], ["east", 0.6875, 0.375, 0.3125, 0.25],
] as const;

function redstoneWire(b: BlockFacts): VoxelShape {
  const power = Math.min(15, Math.max(0, Number.parseInt(b.properties.power ?? "0", 10) || 0));
  const tile = "redstone-wire-" + power;
  const dust = (x: number, z: number, width: number, length: number) =>
    ({ ...box(x, 0, z, width, 1 / 32, length, tile), faceMask: 1 << 2 });
  const boxes = [dust(0.3125, 0.3125, 0.375, 0.375)];
  for (const [side, x, z, w, l] of wireArms) {
    if (/^(?:side|up)$/.test(b.properties[side] ?? "")) boxes.push(dust(x, z, w, l));
  }
  return { id: b.id, transparent: true, boxes, passable: true };
}

function lantern(b: BlockFacts): VoxelShape {
  const y = b.properties.hanging === "true" ? 0.35 : 0;
  const boxes = [
    box(0.29, y, 0.29, 0.42, 0.09, 0.42, "lantern-metal", true),
    box(0.33, y + 0.09, 0.33, 0.34, 0.32, 0.34, "lantern-light", true),
    box(0.28, y + 0.41, 0.28, 0.44, 0.11, 0.44, "lantern-metal", true),
    box(0.43, y + 0.52, 0.46, 0.14, 0.12, 0.08, "lantern-metal", true),
  ];
  return { id: b.id, transparent: true, boxes };
}

const stairFront = { north: 3, east: 10, south: 12, west: 5 };
const stairLeft = { north: 5, east: 3, south: 10, west: 12 };

function stairShape(b: BlockFacts, transparent: boolean): VoxelShape {
  const turn = b.properties.shape ?? "straight";
  const front = stairFront[b.facing], left = stairLeft[b.facing];
  const side = turn.endsWith("left") ? left : left ^ 15;
  const step = turn.startsWith("inner") ? front | side : turn.startsWith("outer") ? front & side : front;
  const boxes: VoxelBox[] = [];
  let octants = 0;
  for (let index = 0; index < 8; index++) {
    const x = index & 1, y = (index >> 1) & 1, z = (index >> 2) & 1;
    if (y !== Number(b.top) && !(step & (1 << (x | (z << 1))))) continue;
    octants |= 1 << index;
    boxes.push(box(x / 2, y / 2, z / 2, 0.5, 0.5, 0.5));
  }
  return { id: b.id, transparent, boxes, octants };
}

/** Persisted v1 face counts must match project_record_measurements/faces.rs, including modded stair and slab suffixes. */
export function measurementVoxelShapeV1(state: string): VoxelShape {
  const b = decodeBlockState(state);
  const transparent = /(?:glass|leaves|ice|water)/.test(b.id);
  if (b.id === "minecraft:redstone_wire") return redstoneWire(b);
  if (b.id === "minecraft:lantern" || b.id === "minecraft:soul_lantern") return lantern(b);
  if (b.name.endsWith("_stairs")) return stairShape(b, transparent);
  if (b.name.endsWith("_slab") && b.properties.type !== "double") {
    return { id: b.id, transparent, boxes: [voxelBox(slabBox(b.properties))] };
  }
  return { id: b.id, transparent, full: true, boxes: [box(0, 0, 0, 1, 1, 1)] };
}

function simpleParts(b: BlockFacts): readonly PartBox[] | undefined {
  switch (b.family) {
    case "door": case "trapdoor": return [panelBox(b)];
    case "slab": return [slabBox(b.properties)];
    case "carpet": return [box16(0, 0, 0, 16, 1, 16)];
    case "snow": return Number.isFinite(b.layers) ? [box16(0, 0, 0, 16, b.layers * 2, 16)] : undefined;
    case "fence": case "gate": case "wall": case "pane": case "bars": return connectionVisual(b);
    case "sign": case "hangingSign": return Number.isFinite(b.rotation) ? furnitureVisual(b) : undefined;
    case "bed": case "chest": case "wallSign": case "wallHangingSign": return furnitureVisual(b);
    default: return undefined;
  }
}

const directions = [[0, 1], [0, -1], [1, 1], [1, -1], [2, 1], [2, -1]] as const;
const axes = [0, 1, 2] as const;

function enclosedFace(part: VoxelBox, other: VoxelBox, axis: VoxelAxis, sign: 1 | -1): boolean {
  const edge = (sign === 1 ? part.max : part.min)[axis];
  const neighbor = (sign === 1 ? other.min : other.max)[axis];
  return edge > 0 && edge < 1 && edge === neighbor &&
    axes.every(i => i === axis || other.min[i] <= part.min[i] && other.max[i] >= part.max[i]);
}

function exteriorFaces(part: VoxelBox, boxes: readonly VoxelBox[]) {
  let mask = 0;
  for (const [index, [axis, sign]] of directions.entries()) {
    if (!boxes.some(other => other !== part && enclosedFace(part, other, axis, sign))) mask |= 1 << index;
  }
  return mask === 63 ? part : { ...part, faceMask: mask };
}

const validatedFamilies: ReadonlySet<BlockFacts["family"]> = new Set(["door", "trapdoor", "gate", "wall", "fence", "pane", "bars"]);

export function fallbackVoxelShape(b: BlockFacts, transparent: boolean, axis?: VoxelAxis): VoxelShape | undefined {
  if (!b.vanilla) return undefined;
  // Use the kernel's state domains. An empty collision result still permits a visual fallback.
  if (validatedFamilies.has(b.family) && vanillaCollision(b) === undefined) return undefined;
  if (b.id === "minecraft:redstone_lamp") return redstoneLamp(b, transparent);
  if (b.id === "minecraft:redstone_wire") return redstoneWire(b);
  if (b.family === "lantern") return lantern(b);
  if (b.family === "stairs") return stairShape(b, transparent);
  const parts = simpleParts(b);
  if (!parts) return undefined;
  const boxes = parts.map(voxelBox);
  const full = boxes.length === 1 && boxes[0].min.every(n => n === 0) && boxes[0].max.every(n => n === 1);
  return { id: b.id, transparent, axis, boxes: boxes.map(part => exteriorFaces(part, boxes)), full };
}
