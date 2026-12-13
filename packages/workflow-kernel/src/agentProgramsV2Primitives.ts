import { primitiveScan, type Paint, type PrimitiveBudget } from "./primitives/common.ts";
import { curvePrimitives } from "./primitives/curves.ts";
import { shellPrimitives } from "./primitives/shells.ts";

/** Rasterizes in local voxel coordinates. All writes go through the caller's scoped placement rules. */
export function workflowPrimitives(paint: Paint, budget: PrimitiveBudget) {
  const scan = primitiveScan(budget);
  return { ...curvePrimitives(paint, budget, scan), ...shellPrimitives(paint, budget, scan) };
}
