import type { PartBox, Position } from "../../../core/src/parts.ts";
import { maxPlotAxis } from "../../../agent-tools/src/build-limits.ts";
import { maxStep, playerRadius } from "../buildCollision.ts";
import { workflowDoor, type WorkflowShape } from "../workflowGeometryShapes.ts";
import { knownFieldShape } from "./fieldFormMaterials.ts";

export type FieldClearanceRoute = Readonly<{ name: string; points: readonly Position[] }>;
export type FieldClearanceDraft = Readonly<{ read(position: Position): string | undefined; visit(): void }>;

export const maxFieldClearancePoints = 8192;
const headroom = 2;
const maxKnownShapeHeight = 1.5;
const r = playerRadius;
type Interval = readonly [number, number];

function body(from: Position, to: Position, bottom: number, top: number): PartBox {
  return { min: { x: Math.min(from.x, to.x) - r, y: bottom, z: Math.min(from.z, to.z) - r },
    max: { x: Math.max(from.x, to.x) + r, y: top, z: Math.max(from.z, to.z) + r } };
}

function overlap(a: PartBox, b: PartBox): boolean {
  return a.min.x < b.max.x && b.min.x < a.max.x && a.min.y < b.max.y && b.min.y < a.max.y &&
    a.min.z < b.max.z && b.min.z < a.max.z;
}

function atCell({ min, max }: PartBox, { x, y, z }: Position): PartBox {
  return { min: { x: x + min.x, y: y + min.y, z: z + min.z }, max: { x: x + max.x, y: y + max.y, z: z + max.z } };
}

function supports(shape: WorkflowShape): boolean {
  return !/(?:_fence|_wall|_pane|iron_bars)$/u.test(shape.id);
}

function dynamic(shape: WorkflowShape): boolean {
  return workflowDoor(shape.id) || /(?:_trapdoor|_fence_gate|:(?:water|lava))$/u.test(shape.id) ||
    shape.properties.waterlogged === "true";
}

function spansTravel(intervals: Interval[], start: number, end: number): boolean {
  intervals.sort((a, b) => a[0] - b[0]);
  let covered = start;
  for (const [min, max] of intervals) {
    if (min >= covered) return false;
    covered = Math.max(covered, max);
    if (covered > end) return true;
  }
  return false;
}

function validPoint({ x, y, z }: Position): boolean {
  return [x, y, z].every(value => Number.isFinite(value) && value >= 0 && value <= maxPlotAxis);
}

function verifySegment(draft: FieldClearanceDraft, route: string, from: Position, to: Position) {
  const dx = Math.abs(from.x - to.x), dz = Math.abs(from.z - to.z), rise = Math.abs(from.y - to.y);
  if (dx > 1 || dz > 1 || dx && dz || rise > maxStep || rise && !dx && !dz) {
    throw new Error(`Field route ${route} needs cardinal moves of up to one block and lifts of at most ${maxStep}.`);
  }
  const failure = (message: string) => new Error(`Field route ${route} ${message} from (${from.x},${from.y},${from.z}) to (${to.x},${to.y},${to.z}).`);
  const low = from.y <= to.y ? from : to;
  const highest = Math.max(from.y, to.y);
  const sweep = body(from, to, highest, highest + headroom);
  const lift = body(low, low, low.y, sweep.max.y);
  const axis = dx ? "x" : "z", cross = dx ? "z" : "x";
  const intervals: Interval[] = [];
  let startSupported = false, endSupported = false;

  for (let x = Math.floor(sweep.min.x); x < sweep.max.x; x++) {
    for (let z = Math.floor(sweep.min.z); z < sweep.max.z; z++) {
      // A fence or wall can enter the body from the row below the feet.
      for (let y = Math.ceil(low.y - maxKnownShapeHeight); y < sweep.max.y; y++) {
        draft.visit();
        const cell = { x, y, z }, state = draft.read(cell);
        if (state === undefined) continue;
        const shape = knownFieldShape(state);
        if (!shape || dynamic(shape)) throw failure(`has an unverified collision state at (${x},${y},${z})`);
        for (const local of shape.walkBoxes) {
          const box = atCell(local, cell);
          if (overlap(box, sweep) || (rise && overlap(box, lift))) throw failure("has less than 2.0 blocks of swept headroom");
          if (!supports(shape) || box.max.y !== from.y && box.max.y !== to.y ||
              box.min[cross] >= sweep.max[cross] || box.max[cross] <= sweep.min[cross]) continue;
          const min = box.min[axis] - r, max = box.max[axis] + r;
          intervals.push([min, max]);
          startSupported ||= box.max.y === from.y && from[axis] > min && from[axis] < max;
          endSupported ||= box.max.y === to.y && to[axis] > min && to[axis] < max;
        }
      }
    }
  }
  if (!startSupported || !endSupported || !spansTravel(intervals, Math.min(from[axis], to[axis]), Math.max(from[axis], to[axis]))) {
    throw failure("is missing tread or landing support");
  }
}

/** Verify exact standing and swept two-block clearance on the final, connected draft. */
export function verifyFieldClearance(routes: readonly FieldClearanceRoute[], draft: FieldClearanceDraft): void {
  let count = 0;
  for (const { name, points } of routes) {
    if (!name.trim() || name.length > 256 || !points.length) throw new RangeError("Field clearance needs a named route with feet positions.");
    count += points.length;
    if (count > maxFieldClearancePoints) throw new RangeError(`Field clearance exceeds ${maxFieldClearancePoints} feet positions.`);
    if (!points.every(validPoint)) throw new RangeError(`Field route ${name} has invalid feet positions.`);
  }
  for (const { name, points } of routes) {
    if (points.length === 1) verifySegment(draft, name, points[0], points[0]);
    for (let index = 1; index < points.length; index++) verifySegment(draft, name, points[index - 1], points[index]);
  }
}
