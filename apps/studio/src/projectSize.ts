import { maxPlotAxis } from "../../../packages/agent-tools/src/build-limits.ts";
import { integer, record } from "../../../packages/core/src/workflowGeometry.ts";
import type { Size } from "./scene.ts";
import type { Position } from "../../../packages/core/src/index.ts";

/** Validates declared axes, including any larger axes already present in a legacy plot. */
export function readProjectSizeDeclaration(raw: unknown, previous?: Size): Size {
  const value = record(raw, "size", ["width", "height", "length"]);
  const width = integer(value.width, "size.width", 1, Math.max(maxPlotAxis, previous?.width ?? 0));
  const height = integer(value.height, "size.height", 1, Math.max(maxPlotAxis, previous?.height ?? 0));
  const length = integer(value.length, "size.length", 1, Math.max(maxPlotAxis, previous?.length ?? 0));
  return { width, height, length };
}

/** Counts declared cells exactly, including volumes beyond the safe number range. */
export function projectCellCount({ width, height, length }: Size): bigint {
  return BigInt(width) * BigInt(height) * BigInt(length);
}

/** Creation has no predecessor. Resizes can retain, but never extend, an oversized imported axis. */
export const readProjectSize = readProjectSizeDeclaration;

export const projectSizeAxes = { width: "x", height: "y", length: "z" } as const;
export const projectDimensions = ["width", "height", "length"] as const;

export function projectSizeFits(size: Size, available: Size) {
  return projectDimensions.every(dimension => size[dimension] <= available[dimension]);
}

export function sameProjectSize(a: Size, b: Size) {
  return projectDimensions.every(dimension => a[dimension] === b[dimension]);
}

export function projectViewportKey(session: string, { width, height, length }: Size) {
  return `${session}:${width}×${height}×${length}`;
}

export function projectContainsBox(size: Size, { min, max }: { min: Position; max: Position }) {
  return projectDimensions.every(dimension => {
    const axis = projectSizeAxes[dimension];
    return Number.isSafeInteger(min[axis]) && Number.isSafeInteger(max[axis]) &&
      min[axis] >= 0 && min[axis] <= max[axis] && max[axis] < size[dimension];
  });
}
