import { box16, turnBox, type BlockFacts } from "@voxel/workflow-kernel/blockGeometry";
import type { PartBox } from "../../../packages/core/src/parts.ts";

function chest(b: BlockFacts): PartBox[] {
  const side = b.name === "ender_chest" ? "single" : b.chest;
  const x0 = side === "right" ? 0 : 1;
  const x1 = side === "left" ? 16 : 15;
  const latch = side === "left" ? 13 : side === "right" ? 1 : 7;
  return [box16(x0, 0, 1, x1, 14, 15), box16(latch, 7, 0, latch + 2, 11, 1)].map(box => turnBox(box, b.facing));
}

function bed(b: BlockFacts): PartBox[] {
  const z = b.head ? 0 : 13;
  const boxes = [box16(0, 3, 0, 16, 9, 16), box16(0, 0, z, 3, 3, z + 3), box16(13, 0, z, 16, 3, z + 3)];
  if (b.head) boxes.push(box16(2, 9, 1, 14, 10, 6));
  return boxes.map(box => turnBox(box, b.facing));
}

/** Slices a rotated strip along its dominant axis, preserving its diagonal empty corners. */
function signStrip(rotation: number, u0: number, u1: number, y0: number, y1: number, depth: number): PartBox[] {
  const cardinal = (["north", "east", "south", "west"] as const)[rotation / 4];
  if (cardinal) return [turnBox(box16(8 + u0, y0, 8 - depth, 8 + u1, y1, 8 + depth), cardinal)];
  const angle = rotation * Math.PI / 8;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const majorX = Math.abs(cos) >= Math.abs(sin);
  const major = majorX ? cos : sin, minor = majorX ? sin : cos;
  const count = Math.ceil((u1 - u0) / 2);
  const boxes = [];
  for (let i = 0; i < count; i++) {
    const start = u0 + i * (u1 - u0) / count;
    const end = u0 + (i + 1) * (u1 - u0) / count;
    const a = 8 + Math.min(start * major, end * major), b = 8 + Math.max(start * major, end * major);
    const c = 8 + Math.min(start * minor, end * minor) - depth, d = 8 + Math.max(start * minor, end * minor) + depth;
    boxes.push(majorX ? box16(a, y0, c, b, y1, d) : box16(c, y0, a, d, y1, b));
  }
  return boxes;
}

function standingSign(b: BlockFacts): PartBox[] {
  return [box16(7, 0, 7, 9, 8, 9), ...signStrip(b.rotation, -7, 7, 8, 14, 0.6)];
}

function hangingSign(b: BlockFacts): PartBox[] {
  const anchor = b.attached ? 2 : 4;
  return [...signStrip(b.rotation, -6, 6, 3, 10, 0.7),
    ...signStrip(b.rotation, -anchor - 1, -anchor, 10, 16, 0.5),
    ...signStrip(b.rotation, anchor, anchor + 1, 10, 16, 0.5)];
}

function wallSign(b: BlockFacts): PartBox[] {
  return [turnBox(box16(1, 5, 14, 15, 11, 16), b.facing)];
}

function wallHangingSign(b: BlockFacts): PartBox[] {
  return [box16(0, 14, 6, 16, 16, 10), box16(2, 3, 7, 14, 10, 9),
    box16(3, 10, 7, 4, 14, 9), box16(12, 10, 7, 13, 14, 9)].map(box => turnBox(box, b.facing));
}

const shapes = { bed, chest, sign: standingSign, hangingSign, wallSign, wallHangingSign } as const;

export function furnitureVisual(b: BlockFacts): readonly PartBox[] {
  const draw = shapes[b.family as keyof typeof shapes];
  return draw ? draw(b) : [];
}
