import type { SceneBlock } from "./index.ts";
import type { Position } from "./parts.ts";

export const AIR = "minecraft:air";
const blockStatePattern = /^[a-z0-9_.-]+:[a-z0-9_./-]+(?:\[[^=[\],\s]+=[^=[\],\s]+(?:,[^=[\],\s]+=[^=[\],\s]+)*\])?$/u;

export interface SerializedSceneBlock extends Omit<SceneBlock, "entity"> {
  entity?: number[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

export function validCoordinates(x: number, y: number, z: number): boolean {
  return isInteger(x) && isInteger(y) && isInteger(z);
}

export function readBlock(value: unknown): SceneBlock {
  if (!isRecord(value)) throw new TypeError("Expected a scene block");
  const { x, y, z, state, entity } = value;
  if (!isInteger(x) || !isInteger(y) || !isInteger(z)) throw new RangeError("Scene coordinates must be safe integers");
  if (typeof state !== "string" || blockStatePattern.exec(state)?.[0] !== state) throw new TypeError("Expected a namespaced block state");
  if (entity !== undefined && !(entity instanceof Uint8Array)) throw new TypeError("Block entity must be Uint8Array NBT bytes");

  // Normalize negative zero to the same coordinate that JSON stores.
  const block: SceneBlock = { x: x + 0, y: y + 0, z: z + 0, state };
  if (entity !== undefined && state !== AIR) block.entity = new Uint8Array(entity);
  return block;
}

export function copyBlock({ entity, ...block }: SceneBlock): SceneBlock {
  return entity === undefined ? block : { ...block, entity: new Uint8Array(entity) };
}

export function encodeBlock({ entity, ...block }: SceneBlock): SerializedSceneBlock {
  return entity === undefined ? block : { ...block, entity: Array.from(entity) };
}

export function coordinateKey({ x, y, z }: Position): string {
  return `${x},${y},${z}`;
}

export type BlockValue = { readonly state: string; readonly entity?: ArrayLike<number> };

export function sameEntity(oldEntity?: ArrayLike<number>, newEntity?: ArrayLike<number>): boolean {
  if (oldEntity === newEntity) return true;
  if (oldEntity === undefined || newEntity === undefined || oldEntity.length !== newEntity.length) return false;
  for (let i = 0; i < oldEntity.length; i++) if (oldEntity[i] !== newEntity[i]) return false;
  return true;
}

export function sameBlock(before?: BlockValue, after?: BlockValue): boolean {
  return before === after || (before?.state === after?.state && sameEntity(before?.entity, after?.entity));
}

export function sortedBlocks(blocks: Iterable<SceneBlock>): SceneBlock[] {
  return Array.from(blocks, copyBlock).sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z);
}

export function positionOf({ x, y, z }: Position): Position {
  return { x, y, z };
}
