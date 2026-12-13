import { isWorkflowObject as isRecord } from "../../core/src/workflowGeometry.ts";

const resourceId = /^(?:([a-z0-9_.-]+):)?([a-z0-9_./-]+)$/u;
const namespacedId = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/u;

/** Scene and NBT IDs require a namespace but may retain legacy path spelling. */
export const isNamespacedBlockId = (value: unknown): value is string =>
  typeof value === "string" && namespacedId.test(value);

export function resourceObject(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

export function validResourcePath(path: string): boolean {
  return path.split("/").every(part => !["", ".", ".."].includes(part));
}

/** Model and texture references may omit the vanilla namespace. */
export function resourceIdentifier(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 512) return;
  const match = resourceId.exec(value);
  if (match && validResourcePath(match[2])) return `${match[1] ?? "minecraft"}:${match[2]}`;
}

export type RotationDegrees = 0 | 90 | 180 | 270;
const quarterTurns: readonly unknown[] = [0, 90, 180, 270];

export function isRotationDegrees(value: unknown): value is RotationDegrees {
  return quarterTurns.includes(value);
}

export function readRotationDegrees(value: unknown = 0): RotationDegrees | undefined {
  return isRotationDegrees(value) ? value : undefined;
}
