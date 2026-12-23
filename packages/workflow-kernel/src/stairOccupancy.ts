import type { PartBox } from "../../core/src/parts.ts";

function halfGridInterval(min: number, max: number): boolean {
  return (min === 0 || min === 0.5) && (max === 0.5 || max === 1) && min < max;
}

/** Encodes the union of exact half-cell boxes, optionally reflected about the cell center. */
export function stairOccupancy(boxes: readonly PartBox[], axis?: "x" | "z"): number | undefined {
  if (boxes.length === 0) return undefined;
  const reflection = axis === "x" ? 1 : axis === "z" ? 4 : 0;
  let mask = 0;
  for (const { min, max } of boxes) {
    if (!halfGridInterval(min.x, max.x) || !halfGridInterval(min.y, max.y) || !halfGridInterval(min.z, max.z)) return undefined;
    for (let x = 2 * min.x; x < 2 * max.x; x++) {
      for (let y = 2 * min.y; y < 2 * max.y; y++) {
        for (let z = 2 * min.z; z < 2 * max.z; z++) {
          const octant = x | (y << 1) | (z << 2);
          mask |= 1 << (octant ^ reflection);
        }
      }
    }
  }
  return mask;
}
