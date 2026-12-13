import { maxPlotAxis, maxPlotCells } from "../../../packages/agent-tools/src/build-limits.ts";
import { editError } from "../../../packages/agent-tools/src/edit-transaction.ts";
import { integer, record } from "../../../packages/core/src/workflowGeometry.ts";
import type { Size } from "./scene.ts";
import type { Position } from "../../../packages/core/src/index.ts";

export function readProjectSize(raw: unknown): Size {
  const value = record(raw, "size", ["width", "height", "length"]);
  const width = integer(value.width, "size.width", 1, maxPlotAxis);
  const height = integer(value.height, "size.height", 1, maxPlotAxis);
  const length = integer(value.length, "size.length", 1, maxPlotAxis);
  if (width * height * length > maxPlotCells) {
    throw editError("invalid_project_size", `Plot ${width}×${height}×${length} exceeds the ${maxPlotCells} cell limit.`);
  }
  return { width, height, length };
}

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
