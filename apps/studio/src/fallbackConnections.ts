import { box16, cardinals, connection, turnBox, type BlockFacts, type Cardinal } from "@voxel/workflow-kernel/blockGeometry";
import type { PartBox } from "../../../packages/core/src/parts.ts";

function fence(b: BlockFacts): PartBox[] {
  const boxes = [box16(6, 0, 6, 10, 16, 10)];
  for (const dir of cardinals) if (connection(b, dir) !== "none") {
    boxes.push(turnBox(box16(7, 6, 0, 9, 9, 6), dir), turnBox(box16(7, 12, 0, 9, 15, 6), dir));
  }
  return boxes;
}

function gate(b: BlockFacts): PartBox[] {
  const drop = b.inWall ? 3 : 0;
  const part = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) =>
    turnBox(box16(x0, y0 - drop, z0, x1, y1 - drop, z1), b.facing);
  const boxes = [part(0, 5, 7, 2, 16, 9), part(14, 5, 7, 16, 16, 9)];
  if (b.open) {
    for (const x of [0, 14]) {
      boxes.push(part(x, 6, 1, x + 2, 15, 3),
        part(x, 6, 3, x + 2, 9, 7), part(x, 12, 3, x + 2, 15, 7));
    }
  } else {
    boxes.push(part(6, 6, 7, 10, 15, 9));
    for (const [start, end] of [[2, 6], [10, 14]]) {
      boxes.push(part(start, 6, 7, end, 9, 9), part(start, 12, 7, end, 15, 9));
    }
  }
  return boxes;
}

function wallHeight(b: BlockFacts, dir: Cardinal): number {
  const height = connection(b, dir);
  return height === "none" ? 0 : height === "low" ? 14 : 16;
}

function wall(b: BlockFacts): PartBox[] {
  const boxes = b.up ? [box16(4, 0, 4, 12, 16, 12)] : [];
  const end = b.up ? 4 : 5;
  for (const dir of cardinals) {
    const height = wallHeight(b, dir);
    if (height) boxes.push(turnBox(box16(5, 0, 0, 11, height, end), dir));
  }
  // With no post, split the join along its quadrants so perpendicular arms own disjoint volumes.
  if (!b.up) for (const [index, dir] of cardinals.entries()) {
    const height = Math.max(wallHeight(b, dir), wallHeight(b, cardinals[(index + 3) % 4]));
    if (height) boxes.push(turnBox(box16(5, 0, 5, 8, height, 8), dir));
  }
  return boxes;
}

function pane(b: BlockFacts): PartBox[] {
  const boxes = [box16(7, 0, 7, 9, 16, 9)];
  for (const dir of cardinals) if (connection(b, dir) !== "none") {
    boxes.push(turnBox(box16(7, 0, 0, 9, 16, 7), dir));
  }
  return boxes;
}

function bars(b: BlockFacts): PartBox[] {
  const boxes = [box16(7.5, 0, 7.5, 8.5, 16, 8.5)];
  for (const dir of cardinals) if (connection(b, dir) !== "none") {
    boxes.push(turnBox(box16(7.5, 2, 0, 8.5, 3, 7.5), dir),
      turnBox(box16(7.5, 13, 0, 8.5, 14, 7.5), dir), turnBox(box16(7.5, 3, 3.5, 8.5, 13, 4.5), dir));
  }
  return boxes;
}

const shapes = { fence, gate, wall, pane, bars } as const;

export function connectionVisual(b: BlockFacts): readonly PartBox[] {
  const draw = shapes[b.family as keyof typeof shapes];
  return draw ? draw(b) : [];
}
