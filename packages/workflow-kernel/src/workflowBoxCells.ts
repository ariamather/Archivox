import type { PartBox } from "../../core/src/parts.ts";

/** Inclusive cell bounds, in the same Y/Z/X order as candidate writes and inspection evidence. */
export function forEachBoxCell(box: PartBox, visit: (x: number, y: number, z: number) => void): void {
  findBoxCell(box, (x, y, z) => { visit(x, y, z); });
}

/** Return the first result from the same scan used for a complete cell traversal. */
export function findBoxCell<T>({ min, max }: PartBox, visit: (x: number, y: number, z: number) => T | undefined): T | undefined {
  for (let y = min.y; y <= max.y; y++) for (let z = min.z; z <= max.z; z++) for (let x = min.x; x <= max.x; x++) {
    const found = visit(x, y, z);
    if (found !== undefined) return found;
  }
}
