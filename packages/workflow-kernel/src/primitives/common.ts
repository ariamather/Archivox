import { finiteInRange, integerInRange } from "../workflowNumbers.ts";
import { isWorkflowObject } from "../../../core/src/workflowGeometry.ts";
import type { Position } from "../../../core/src/parts.ts";
import { programLimits } from "../agentProgramsModel.ts";

export type PlanarPoint = Pick<Position, "x" | "z">;
export type Options = Record<string, unknown>;
export type Paint = (state: unknown) => (position: Position) => void;
export type PrimitiveBudget = { visit(): void; check(): void };
export type PrimitiveScan = (low: number, high: number, sample: (coordinate: number) => void) => void;

export const maxControls = 32;
export const epsilon = 1e-9;
export const axisLimit = programLimits.maxPlotAxis;

export function object(value: unknown): Options {
  if (!isWorkflowObject(value)) throw new TypeError("Expected a voxel geometry object.");
  return value;
}

export function options(value: unknown, allowed: readonly string[]): Options {
  if (value === undefined || value === null) return {};
  const result = object(value);
  for (const key of Object.keys(result)) {
    if (!allowed.includes(key)) throw new TypeError(`Unknown voxel geometry option ${key}.`);
  }
  return result;
}

export function number(value: unknown, label: string, min: number, max: number): number {
  if (!finiteInRange(value, min, max)) {
    throw new RangeError(`${label} must be a finite number from ${min} to ${max}.`);
  }
  return value;
}

export function integer(value: unknown, label: string, max: number): number {
  const result = number(value, label, 1, max);
  if (!Number.isInteger(result)) throw new RangeError(`${label} must be a whole number.`);
  return result;
}

export function length(value: unknown, label: string): number {
  const result = number(value, label, 0, axisLimit);
  if (result === 0) throw new RangeError(`${label} must be positive.`);
  return result;
}

export const coordinate = (value: unknown) => number(value, "Workflow coordinates", -2 * axisLimit, 2 * axisLimit);
export const point = (x: unknown, y: unknown, z: unknown): Position => ({ x: coordinate(x), y: coordinate(y), z: coordinate(z) });

export function point3(value: unknown): Position {
  const [x, y, z] = coordinates(value, ["x", "y", "z"]);
  return point(x, y, z);
}

export function pointXZ(value: unknown): PlanarPoint {
  const [x, z] = coordinates(value, ["x", "z"]);
  return { x: coordinate(x), z: coordinate(z) };
}

function coordinates(value: unknown, axes: readonly (keyof Position)[]): readonly unknown[] {
  if (Array.isArray(value) && value.length === axes.length) return value;
  const fields = object(value);
  return axes.map(axis => fields[axis]);
}

export function list(value: unknown, label: string, min: number, max: number): unknown[] {
  if (!Array.isArray(value) || !integerInRange(value.length, min, max)) {
    throw new RangeError(`${label} needs ${min} to ${max} entries.`);
  }
  return value;
}

export const mix = (a: number, b: number, t: number) => a * (1 - t) + b * t;
export const lerp = (a: Position, b: Position, t: number): Position => ({ x: mix(a.x, b.x, t), y: mix(a.y, b.y, t), z: mix(a.z, b.z, t) });
export const nearest = (n: number) => Math.round(n) + 0;
export const squared = (n: number) => n * n;
export const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

export const wallOptions = ["hollow", "wallThickness"];

export function wall(options: Options): number | undefined {
  const { hollow, wallThickness } = options;
  if (hollow !== undefined && typeof hollow !== "boolean") throw new TypeError("hollow must be a boolean.");
  const thickness = wallThickness === undefined ? 1 : length(wallThickness, "wallThickness");
  return (hollow ?? (wallThickness !== undefined)) ? thickness : undefined;
}

export function primitiveScan(budget: PrimitiveBudget): PrimitiveScan {
  return function scan(low: number, high: number, sample: (coordinate: number) => void): void {
    const last = Math.floor(high);
    for (let coordinate = Math.ceil(low); coordinate <= last; coordinate++) {
      budget.visit();
      sample(coordinate);
    }
  };
}
