import type { SceneBlock } from "../../core/src/index.ts";
import type { PartBox, Position } from "../../core/src/parts.ts";
import type { PartOwnershipRecord, WorkflowFront, WorkflowSize } from "../../core/src/workflow.ts";
import type { BlockPreviewResource } from "../../mod-resources/src/models.ts";
import { buildPositionKey as key, compareBuildPositions as compare, buildAxes, containsBuildPosition, wholeBuild } from "./buildInspection.ts";
import { fits, maxStep, playerHeight, playerRadius, type CollisionQuery } from "./buildCollision.ts";
import { bottomStair, workflowDoor } from "./workflowGeometryShapes.ts";
import { vanillaFamily, woodenDoor, type Family } from "./blockGeometry.ts";
import { inspectionShape, type InspectionShape } from "./inspectionShape.ts";
import { mapPosition } from "../../core/src/workflowGeometry.ts";
import { findBoxCell } from "./workflowBoxCells.ts";

export { buildAxes as axes, containsBuildPosition as contains };
export { maxStep, playerHeight, playerRadius };
export const epsilon = 1e-7;
// Flood storage uses a Uint32 queue plus a byte per cell for the return path.
export const maxInspectionFloodCells = Math.floor(96 * 1024 * 1024 / 5);
export const maxInspectionStanceCache = 200_000;
export const directions: readonly Position[] = [
  { x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 },
  { x: 0, y: 1, z: 0 }, { x: 0, y: -1, z: 0 },
];
export const isDoorVoxel = (voxel?: WorkflowVoxel): boolean => workflowDoor(voxel?.shape.id ?? "");
export const horizontalDirections = directions.slice(0, 4);
export const fronts: Record<WorkflowFront, Position> = { "+x": directions[0], "-x": directions[1], "+z": directions[2], "-z": directions[3] };
export { key };
export const point = (x: number, y: number, z: number): Position => ({ x, y, z });
export const floor = ({ x, y, z }: Position): Position => point(Math.floor(x), Math.floor(y), Math.floor(z));
export const add = (a: Position, b: Position, multiplier = 1): Position => point(a.x + b.x * multiplier, a.y + b.y * multiplier, a.z + b.z * multiplier);
export { compare };
export const distance = (a: Position, b: Position): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
export const center = ({ min, max }: PartBox): Position => point((min.x + max.x + 1) / 2, (min.y + max.y + 1) / 2, (min.z + max.z + 1) / 2);
export function expandBounds(bounds: PartBox, low: Position, high = low): void {
  for (const axis of buildAxes) {
    bounds.min[axis] = Math.min(bounds.min[axis], low[axis]);
    bounds.max[axis] = Math.max(bounds.max[axis], high[axis]);
  }
}

export function boundsOf<T = Position>(items: Iterable<T>, low: (item: T) => Position, high?: (item: T) => Position): PartBox | undefined;
export function boundsOf(items: Iterable<Position>): PartBox | undefined;
export function boundsOf<T>(items: Iterable<T>, low: (item: T) => Position = item => item as Position, high = low): PartBox | undefined {
  const bounds = { min: point(Infinity, Infinity, Infinity), max: point(-Infinity, -Infinity, -Infinity) };
  for (const item of items) expandBounds(bounds, low(item), high(item));
  if (bounds.min.x !== Infinity) return bounds;
}

export const union = (boxes: readonly PartBox[]) => boundsOf(boxes, box => box.min, box => box.max);

export function intersect(a: PartBox, b: PartBox): PartBox | undefined {
  const min = mapPosition(axis => Math.max(a.min[axis], b.min[axis]));
  const max = mapPosition(axis => Math.min(a.max[axis], b.max[axis]));
  return buildAxes.every(axis => min[axis] <= max[axis]) ? { min, max } : undefined;
}

export class WorkflowGeometryLimit extends Error {}

export class WorkflowGeometryBudget {
  readonly limit: number;
  private readonly signal?: AbortSignal;
  visited = 0;
  constructor(limit: number, signal?: AbortSignal) {
    this.limit = limit;
    this.signal = signal;
  }

  /** Consumes one deterministic work unit or throws once the configured limit is reached. */
  visit(): void {
    this.signal?.throwIfAborted();
    if (this.visited >= this.limit) throw new WorkflowGeometryLimit("Workflow geometry visit budget exhausted.");
    this.visited++;
  }
}

export type WorkflowVoxel = { position: Position; shape: InspectionShape; state: string; partId?: string; guideId?: string };
type CollisionMode = "actual" | "walk" | "named" | "possible";
type Obstruction = { position: Position; bottom: number };
export type WorkflowRay = { hit?: { position: Position; distance: number }; glass: number };
const solidCell = { min: point(0, 0, 0), max: point(1, 1, 1) };
const air = /^(?:minecraft:)?(?:air|cave_air|void_air)$/;
const footprintAxes = ["x", "z"] as const;
const nonSupportingFamilies: ReadonlySet<Family> = new Set(["fence", "gate", "wall", "door", "pane", "bars"]);
const integerCell = (p: Position) => buildAxes.every(axis => Number.isInteger(p[axis]));
const within = (value: number, min: number, max: number) => value >= min && value <= max;
function overlapsLocalBox(low: Position, high: Position, position: Position, box: PartBox,
  dimensions: readonly (keyof Position)[] = buildAxes): boolean {
  return dimensions.every(axis => low[axis] < position[axis] + box.max[axis] - epsilon &&
    high[axis] > position[axis] + box.min[axis] + epsilon);
}

/** The lift at the lower foot, followed by the horizontal sweep at the higher foot. */
export function stepVolumes(from: Position, to: Position): readonly PartBox[] | undefined {
  if (Math.abs(to.y - from.y) > maxStep + epsilon) return undefined;
  const height = Math.max(from.y, to.y);
  const low = from.y < to.y ? from : to;
  const r = playerRadius, top = height + playerHeight;
  const volumes: PartBox[] = [];
  if (height > low.y) volumes.push({ min: point(low.x - r, low.y, low.z - r), max: point(low.x + r, top, low.z + r) });
  volumes.push({ min: point(Math.min(from.x, to.x) - r, height, Math.min(from.z, to.z) - r),
    max: point(Math.max(from.x, to.x) + r, top, Math.max(from.z, to.z) + r) });
  return volumes;
}
const doorHalves = new Map([["lower", "upper"], ["upper", "lower"]]);
export function doorCounterpartY({ position, shape }: WorkflowVoxel): number {
  return position.y + (shape.properties.half === "upper" ? -1 : 1);
}

export function solidVoxel(voxel: WorkflowVoxel | undefined): voxel is WorkflowVoxel {
  return !!voxel?.shape.full && !voxel.shape.passable;
}

export function pairedDoor(voxel: WorkflowVoxel, mate?: WorkflowVoxel) {
  if (mate?.shape.id !== voxel.shape.id) return false;
  const a = voxel.shape.properties, b = mate.shape.properties;
  return doorHalves.get(a.half) === b.half && doorHalves.has(a.half)
    && ["facing", "open", "hinge"].every(name => (a[name] ?? "") === (b[name] ?? ""));
}

export class WorkflowGeometry {
  readonly bounds: PartBox;
  readonly occupiedBounds: PartBox | undefined;
  readonly voxels: readonly WorkflowVoxel[];
  readonly doors: readonly WorkflowVoxel[];
  readonly stairs: readonly WorkflowVoxel[];
  readonly budget: WorkflowGeometryBudget;
  private readonly dataVersion?: number;
  private readonly previews?: ReadonlyMap<string, BlockPreviewResource>;
  private readonly cells = new Map<string | number, WorkflowVoxel>();
  private readonly indexSize?: WorkflowSize;
  private readonly shapes = new Map<string, InspectionShape>();
  private tallCollisionShapes = false;
  private tallStructureShapes = false;
  hasApproximateShapes = false;
  private readObserver?: (id: string, voxel: WorkflowVoxel | undefined) => void;

  constructor(size: WorkflowSize, blocks: readonly SceneBlock[], changes: readonly SceneBlock[] | undefined,
    ownership: readonly PartOwnershipRecord[], budget: WorkflowGeometryBudget, previews?: ReadonlyMap<string, BlockPreviewResource>, dataVersion?: number) {
    this.dataVersion = dataVersion;
    this.budget = budget;
    this.previews = previews;
    this.bounds = wholeBuild(size);
    if (Number.isSafeInteger(size.width * size.height * size.length)) this.indexSize = size;
    for (const layer of [blocks, changes ?? []]) for (const block of layer) {
      budget.visit();
      if (!containsBuildPosition(this.bounds, block) || !integerCell(block)) continue;
      const id = this.index(block.x, block.y, block.z);
      if (air.test(block.state)) { this.cells.delete(id); continue; }
      const shape = this.shape(block.state);
      this.cells.set(id, { position: point(block.x, block.y, block.z), shape, state: block.state });
    }
    for (const part of ownership) {
      budget.visit();
      for (const span of part.spans) {
        budget.visit();
        const end = Math.min(size.width, span.start.x + span.length);
        for (let x = Math.max(0, span.start.x); x < end; x++) {
          budget.visit();
          const voxel = this.voxel(point(x, span.start.y, span.start.z));
          if (voxel?.state === span.state) { voxel.partId = part.partId; voxel.guideId = part.guideId; }
        }
      }
    }
    this.voxels = [...this.cells.values()].sort((a, b) => compare(a.position, b.position));
    this.doors = this.voxels.filter(isDoorVoxel);
    this.stairs = this.voxels.filter(voxel => bottomStair(voxel.shape));
    this.occupiedBounds = boundsOf(this.voxels, voxel => voxel.position);
  }

  private index(x: number, y: number, z: number): string | number {
    const size = this.indexSize;
    return size ? (y * size.length + z) * size.width + x : `${x},${y},${z}`;
  }

  /** Returns the cached shape for a state within this geometry snapshot. */
  shape(state: string): InspectionShape {
    let shape = this.shapes.get(state);
    if (!shape) {
      shape = inspectionShape(state, this.previews, this.dataVersion);
      this.shapes.set(state, shape);
      this.hasApproximateShapes ||= !!shape.collision.approximation;
      this.tallCollisionShapes ||= shape.collision.height > 1;
      this.tallStructureShapes ||= shape.boxes.some(box => box.max.y > 1);
    }
    return shape;
  }

  /** Returns the visible cell and its matched ownership, if present. */
  voxel(position: Position): WorkflowVoxel | undefined {
    const { x, y, z } = position;
    if (integerCell(position)) return this.voxelAt(x, y, z);
    this.readObserver?.(key(position), undefined);
  }

  /** Looks up an integer cell without allocating a position for an empty probe. */
  voxelAt(x: number, y: number, z: number): WorkflowVoxel | undefined {
    const { max } = this.bounds;
    const voxel = within(x, 0, max.x) && within(y, 0, max.y) && within(z, 0, max.z)
      ? this.cells.get(this.index(x, y, z)) : undefined;
    this.readObserver?.(`${x},${y},${z}`, voxel);
    return voxel;
  }

  get hasTallShapes() { return this.tallCollisionShapes || this.tallStructureShapes; }

  /** Record the cells actually consulted by a local rule, including empty collision and sight probes. */
  observeReads<T>(observe: (id: string, voxel?: WorkflowVoxel) => void, work: () => T): T {
    const previous = this.readObserver;
    this.readObserver = observe;
    try { return work(); }
    finally { this.readObserver = previous; }
  }

  cellByKey(id: string) {
    if (!this.indexSize) return this.cells.get(id);
    const [x, y, z] = id.split(",").map(Number);
    return this.voxel({ x, y, z });
  }

  private collisionBoxes(voxel: WorkflowVoxel, mode: CollisionMode): readonly PartBox[] {
    const { id, properties, collision } = voxel.shape;
    if (mode === "actual" || !workflowDoor(id) || vanillaFamily(id) !== "door") return collision.boxes;
    const strict = mode === "named" || mode === "possible";
    if (strict) {
      const { x, z } = voxel.position;
      const mate = this.voxelAt(x, doorCounterpartY(voxel), z);
      if (!pairedDoor(voxel, mate)) return [solidCell];
    }
    if (!collision.approximation && properties.open !== "true" && woodenDoor(id)) {
      const p = { ...properties, open: "true" };
      const opened = `${id}[${Object.entries(p).map(([name, value]) => `${name}=${value}`).join(",")}]`;
      return this.shape(opened).collision.boxes;
    }
    return collision.boxes;
  }

  /** All collision probes share cell ordering, clipping, read tracking and visit accounting. */
  private findOccupiedCell<T>(low: Position, high: Position, below: number, probe: (voxel: WorkflowVoxel) => T | undefined) {
    const min = floor(low);
    min.y = Math.max(0, min.y - below);
    const max = mapPosition(axis => Math.ceil(high[axis]) - 1);
    return findBoxCell({ min, max }, (x, y, z) => {
      this.budget.visit();
      const voxel = this.voxelAt(x, y, z);
      return voxel ? probe(voxel) : undefined;
    });
  }

  /** Returns the first intersected occupied cell and the overlap's lowest height, in scan order. */
  obstruction(min: Position, max: Position, mode: CollisionMode = "actual", ignored?: ReadonlySet<string>): Obstruction | undefined {
    return this.findOccupiedCell(min, max, Number(this.tallCollisionShapes), voxel =>
      ignored?.has(key(voxel.position)) ? undefined : this.obstructionInVoxel(voxel, min, max, mode));
  }

  /** Visits each intersected voxel once in the same order as a first-hit query. */
  forEachObstruction(min: Position, max: Position, mode: CollisionMode, visit: (hit: Obstruction) => void): void {
    this.findOccupiedCell(min, max, Number(this.tallCollisionShapes), voxel => {
      const hit = this.obstructionInVoxel(voxel, min, max, mode);
      if (hit) visit(hit);
      return undefined;
    });
  }

  private obstructionInVoxel(voxel: WorkflowVoxel, min: Position, max: Position, mode: CollisionMode): Obstruction | undefined {
    if (mode === "possible" && voxel.shape.collision.approximation) return undefined;
    const { position } = voxel;
    let bottom = Infinity;
    for (const box of this.collisionBoxes(voxel, mode)) {
      if (overlapsLocalBox(min, max, position, box)) bottom = Math.min(bottom, position.y + box.min.y);
    }
    if (bottom !== Infinity) return { position, bottom };
  }

  /** Returns the collision predicate used by the Studio's character tests. */
  collision(mode: CollisionMode = "actual"): CollisionQuery {
    return (min, max) => !!this.obstruction(min, max, mode);
  }

  /** Identify an actual body collision above a support in this foot cell, when one exists. */
  standingBlocker(cell: Position, mode: CollisionMode) {
    const x = cell.x + 0.5, z = cell.z + 0.5;
    for (const y of this.surfaces(x, z, cell.y, cell.y + 1, mode)) {
      if (Math.floor(y) !== cell.y) continue;
      let blocker: WorkflowVoxel | undefined;
      fits(point(x, y, z), (min, max) => {
        const hit = this.obstruction(min, max, mode);
        if (hit) blocker = this.voxel(hit.position);
        return !!hit;
      });
      if (blocker) return blocker;
    }
  }

  /** Returns the shape surface heights supporting a player footprint in the requested interval. */
  surfaces(x: number, z: number, minY: number, maxY: number, mode: CollisionMode = "actual"): number[] {
    const heights = new Set<number>();
    const low = point(x - playerRadius, minY, z - playerRadius), high = point(x + playerRadius, maxY, z + playerRadius);
    this.findOccupiedCell(low, high, 2, voxel => {
      const { position, shape: { id, collision } } = voxel, { y } = position;
      if (!collision.approximation && nonSupportingFamilies.has(vanillaFamily(id))) return;
      // Uncertain support is confined to the possible frontier.
      if (mode === "possible" && collision.approximation && collision.boxes.length > 0) {
        for (const height of [y + 0.5, y + 1]) if (within(height, minY, maxY)) heights.add(height);
      }
      for (const box of this.collisionBoxes(voxel, mode)) {
        const top = y + box.max.y;
        if (within(top, minY - epsilon, maxY + epsilon) &&
          overlapsLocalBox(low, high, position, box, footprintAxes)) heights.add(top);
      }
    });
    return [...heights].sort((a, b) => a - b);
  }

  /** Returns grounded, body-clear standing points at the actual shape top surfaces in the requested height interval. */
  stances(x: number, z: number, minY: number, maxY: number, mode: CollisionMode = "actual"): Position[] {
    const collides = this.collision(mode);
    const stances: Position[] = [];
    for (const height of this.surfaces(x, z, minY, maxY, mode)) {
      const feet = point(x, height, z);
      if ([feet, add(feet, point(0, 1, 0))].some(at => /:(?:water|lava)$/.test(this.voxel(floor(at))?.shape.id ?? ""))) continue;
      // surfaces() already proved that the footprint intersects a supporting shape at this height.
      if (fits(feet, collides)) stances.push(feet);
    }
    return stances;
  }

  /** Returns whether the full player's swept body can make a cardinal move with one normal step up or down. */
  canStep(from: Position, to: Position, mode: CollisionMode = "walk"): boolean {
    const volumes = stepVolumes(from, to);
    return volumes !== undefined && volumes.every(({ min, max }) => !this.obstruction(min, max, mode));
  }

  /** Includes supporting surfaces and head clearance along this edge only. */
  approximateStep(from: Position, to: Position) {
    const low = point(Math.min(from.x, to.x) - playerRadius, Math.min(from.y, to.y) - epsilon, Math.min(from.z, to.z) - playerRadius);
    const high = point(Math.max(from.x, to.x) + playerRadius, Math.max(from.y, to.y) + playerHeight, Math.max(from.z, to.z) + playerRadius);
    return this.findOccupiedCell(low, high, Number(this.tallCollisionShapes), ({ shape: { collision }, position }) => {
      if (collision.approximation && position.y + Math.max(1, collision.height) >= low.y) return true;
    }) === true;
  }

  /** Casts a finite solid-shape ray. Glass contributes to glass count without terminating the ray. */
  ray(origin: Position, vector: Position, maxDistance: number): WorkflowRay {
    const length = Math.hypot(vector.x, vector.y, vector.z);
    if (length <= epsilon || maxDistance <= 0) return { glass: 0 };
    const direction = mapPosition(axis => vector[axis] / length);
    const cell = floor(add(origin, direction, epsilon));
    const steps = mapPosition(axis => Math.sign(direction[axis]));
    const crossing = (axis: typeof buildAxes[number]) => steps[axis] ? (cell[axis] + Number(steps[axis] > 0) - origin[axis]) / direction[axis] : Infinity;
    const after = mapPosition(crossing);
    let glass = 0;
    const seenGlass = new Set<string>();
    for (let distance = 0; distance <= maxDistance + epsilon;) {
      this.budget.visit();
      const exit = Math.min(after.x, after.y, after.z, maxDistance);
      let hit: WorkflowRay["hit"];
      for (let below = 0; below <= Number(this.tallStructureShapes); below++) {
        const voxel = this.voxelAt(cell.x, cell.y - below, cell.z);
        if (!voxel || voxel.shape.passable) continue;
        const { position } = voxel;
        for (const box of voxel.shape.boxes) {
          const at = rayInterval(origin, direction, add(position, box.min), add(position, box.max), distance, exit);
          if (at === undefined) continue;
          if (voxel.shape.glass) {
            const id = key(position);
            if (!seenGlass.has(id)) { seenGlass.add(id); glass++; }
          } else if (!hit || at < hit.distance) hit = { position, distance: at };
        }
      }
      if (hit) return { hit, glass };
      if (exit >= maxDistance) break;
      distance = exit;
      for (const axis of buildAxes) if (after[axis] <= exit + epsilon) {
        cell[axis] += steps[axis];
        after[axis] += 1 / Math.abs(direction[axis]);
      }
    }
    return { glass };
  }
}

function rayInterval(origin: Position, direction: Position, min: Position, max: Position, enter: number, exit: number): number | undefined {
  for (const axis of buildAxes) {
    const delta = direction[axis];
    if (!delta) {
      if (origin[axis] < min[axis] || origin[axis] > max[axis]) return;
      continue;
    }
    const low = (min[axis] - origin[axis]) / delta, high = (max[axis] - origin[axis]) / delta;
    enter = Math.max(enter, Math.min(low, high));
    exit = Math.min(exit, Math.max(low, high));
    if (enter > exit + epsilon) return;
  }
  return enter;
}
