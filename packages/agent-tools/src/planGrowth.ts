import type { Position, SceneBlock } from "../../core/src/index.ts";
import { AIR, positionOf } from "../../core/src/sceneOverlay.ts";
import { axes } from "../../core/src/workflowGeometry.ts";
import { maxPlotAxis } from "./build-limits.ts";

export type PlotSize = Readonly<{ width: number; height: number; length: number }>;
export type Growth = { size: PlotSize; axes: readonly (typeof axes[number])[] };
export type GrowthDecision = { ok: true; plan: Growth } |
  { ok: false; code: "NEGATIVE" | "INVALID" | "AXIS" | "FIXED"; at: Position };

const dimensions = { x: "width", y: "height", z: "length" } as const;

/** Plans growth from a valid plot size and authorized, normalized net writes. */
export function planGrowth(old: PlotSize, expandable: boolean, netWrites: Iterable<SceneBlock>): GrowthDecision {
  const size = { ...old };
  const limit = expandable ? {
    width: Math.max(old.width, maxPlotAxis),
    height: Math.max(old.height, maxPlotAxis),
    length: Math.max(old.length, maxPlotAxis),
  } : old;

  for (const block of netWrites) {
    if (!axes.every(axis => Number.isSafeInteger(block[axis]))) {
      return { ok: false, code: "INVALID", at: positionOf(block) };
    }
    if (Math.min(block.x, block.y, block.z) < 0) {
      return { ok: false, code: "NEGATIVE", at: positionOf(block) };
    }
    if (block.state === AIR) continue;
    for (const axis of axes) {
      const dimension = dimensions[axis];
      const coordinate = block[axis];
      if (coordinate >= limit[dimension]) {
        return { ok: false, code: expandable ? "AXIS" : "FIXED", at: positionOf(block) };
      }
      size[dimension] = Math.max(size[dimension], coordinate + 1);
    }
  }
  return { ok: true, plan: { size, axes: axes.filter(axis => size[dimensions[axis]] > old[dimensions[axis]]) } };
}
