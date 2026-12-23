export { maxPlotAxis } from "../../core/src/workflowNumbers.ts";
export const maxPlotCells = 67_108_864;
export const maxPlacedBlocks = 10_000_000;

export function checkVisits(visits: bigint, limit: number, operation: string): void {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError(`${operation} visit limit must be a non-negative safe integer.`);
  }
  if (typeof visits !== "bigint" || visits < 0n) {
    throw new RangeError(`${operation} visits must be a non-negative bigint.`);
  }
  if (visits > BigInt(limit)) {
    throw new RangeError(`${operation} visits ${visits} cells, exceeding the ${limit} cell limit.`);
  }
}
