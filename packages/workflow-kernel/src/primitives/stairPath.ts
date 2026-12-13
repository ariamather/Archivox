import type { Position } from "../../../core/src/parts.ts";
import { isWorkflowObject } from "../../../core/src/workflowGeometry.ts";
import { horizontalDirections, horizontalOffsets, isHorizontalDirection, rotateHorizontal, type HorizontalDirection } from "../../../mod-resources/src/state-rotation.ts";
import { programLimits } from "../agentProgramsModel.ts";
import { integerInRange } from "../workflowNumbers.ts";

export type StairLeg = { from: Position; to: Position; facing: HorizontalDirection; uphill: HorizontalDirection; length: number;
  side?: { outward: HorizontalDirection; midpoint: number } };
export type StairExit = { at: Position; facing: HorizontalDirection; depth: number };
type SpiralLanding = { y: number; depth: number };
type Route = { legs: StairLeg[]; landings: SpiralLanding[]; exit?: StairExit };

export function stairFields(input: unknown, fields: readonly string[], label: string) {
  if (!isWorkflowObject(input)) throw new TypeError(`${label} must be an object.`);
  for (const key of Object.keys(input)) {
    if (!fields.includes(key)) throw new TypeError(`Unknown ${label} field ${key}.`);
  }
  return input;
}

export function stairInteger(value: unknown, min: number, max: number, label: string) {
  if (!integerInRange(value, min, max)) throw new RangeError(`${label} must be a whole number from ${min} to ${max}.`);
  return value;
}

const coordinate = (value: unknown) => stairInteger(value, -2 * programLimits.maxPlotAxis, 2 * programLimits.maxPlotAxis, "Stair coordinate");

function point(input: unknown): Position {
  if (Array.isArray(input) && input.length === 3) {
    return { x: coordinate(input[0]), y: coordinate(input[1]), z: coordinate(input[2]) };
  }
  const { x, y, z } = stairFields(input, ["x", "y", "z"], "stair point");
  return { x: coordinate(x), y: coordinate(y), z: coordinate(z) };
}

export function along(position: Position, facing: HorizontalDirection, distance: number, y = position.y): Position {
  const offset = horizontalOffsets[facing];
  return { x: position.x + offset.x * distance, y, z: position.z + offset.z * distance };
}

const cardinal = (index: number) => horizontalDirections[(index % 4 + 4) % 4];

function stairLeg(from: Position, to: Position): StairLeg {
  const dx = to.x - from.x, dz = to.z - from.z;
  if (Boolean(dx) === Boolean(dz)) throw new RangeError("Stair legs must have horizontal length along one cardinal axis.");
  const facing = dx ? (dx > 0 ? "east" : "west") : (dz > 0 ? "south" : "north");
  const uphill = to.y < from.y ? rotateHorizontal(facing, 2) : facing;
  return { from, to, facing, uphill, length: Math.abs(dx) + Math.abs(dz) };
}

function waypointLegs(points: readonly Position[]) {
  return points.slice(1).map((point, index) => stairLeg(points[index], point));
}

function straightOrSwitchback(input: unknown): Route {
  if (Array.isArray(input)) {
    stairInteger(input.length, 2, 33, "Stair waypoint count");
    return { legs: waypointLegs(input.map(point)), landings: [] };
  }
  const { from, to } = stairFields(input, ["from", "to"], "straight stair path");
  return { legs: [stairLeg(point(from), point(to))], landings: [] };
}

function spiralStart(input: unknown) {
  const angle = stairInteger(input, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, "Spiral start angle");
  if (angle % 90 !== 0) throw new RangeError("Spiral start angle must be a multiple of 90 degrees.");
  return (angle % 360 + 360) % 360 / 90;
}

function spiralLandings(input: unknown): SpiralLanding[] {
  if (!Array.isArray(input) || input.length > 32) throw new RangeError("Spiral landings need at most 32 entries.");
  const requested = new Set<number>();
  return input.map(entry => {
    const { y, depth } = stairFields(entry, ["y", "depth"], "spiral landing");
    const height = coordinate(y);
    if (requested.has(height)) throw new RangeError(`Duplicate spiral landing height ${height}.`);
    requested.add(height);
    return { y: height, depth: stairInteger(depth, 1, 32, "Stair exit depth") };
  });
}

function spiralLegs(origin: Position, height: number, radius: number, quarters: number, start: number) {
  const steps = 2 * Math.abs(quarters), winding = Math.sign(quarters);
  const points: Position[] = [];
  for (let index = 0; index <= steps; index++) {
    const side = start + Math.floor(index / 2) * winding;
    const middle = along(origin, cardinal(side), radius, origin.y + Math.floor(height * index / steps));
    points.push(index % 2 === 0 ? middle : along(middle, cardinal(side + winding), radius));
  }
  return waypointLegs(points).map((leg, index) => ({ ...leg, side: {
    outward: cardinal(start + Math.ceil(index / 2) * winding),
    midpoint: index % 2 === 0 ? 0 : leg.length,
  } }));
}

function spiralRoute(input: Record<string, unknown>, width: number): Route {
  const { center, baseY, rise, innerRadius, turns, startAngle = 0, landings = [] } = stairFields(input,
    ["kind", "center", "baseY", "rise", "innerRadius", "turns", "startAngle", "landings"], "spiral stair path");
  const { x, z } = stairFields(center, ["x", "z"], "spiral center");
  const origin = { x: coordinate(x), y: coordinate(baseY), z: coordinate(z) };
  const height = stairInteger(rise, 2, 256, "Spiral rise");
  const radius = stairInteger(innerRadius, 0, 128, "Spiral inner radius") + Math.floor(width / 2) + 1;
  if (typeof turns !== "number") throw new RangeError("Spiral turns must be nonzero quarter-turn increments.");
  const signedQuarters = stairInteger(turns * 4, -32, 32, "Spiral quarter turns");
  if (!signedQuarters) throw new RangeError("Spiral turns must be nonzero quarter-turn increments.");
  const start = 1 + spiralStart(startAngle);
  return { legs: spiralLegs(origin, height, radius, signedQuarters, start), landings: spiralLandings(landings) };
}

export function stairPath(input: unknown, width: number, exit: unknown): Route {
  const route = isWorkflowObject(input) && input.kind === "spiral" ? spiralRoute(input, width) : straightOrSwitchback(input);
  if (exit !== undefined) {
    const end = route.legs.at(-1)!;
    const { depth, facing = end.facing } = stairFields(exit, ["depth", "facing"], "stair exit");
    if (!isHorizontalDirection(facing)) throw new TypeError("Stair exit facing must be cardinal.");
    if (route.landings.some(candidate => candidate.y === end.to.y)) throw new RangeError("The stair top already has an exit.");
    route.exit = { at: end.to, facing, depth: stairInteger(depth, 1, 32, "Stair exit depth") };
  }
  return route;
}
