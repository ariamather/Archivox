import type { PartBox, Position } from "../../core/src/parts.ts";
import {
  add, compare, doorCounterpartY, epsilon, floor, key, maxStep, pairedDoor, playerHeight, playerRadius, point, stepVolumes,
  type WorkflowGeometry, type WorkflowVoxel,
} from "./workflowGeometry.ts";

export type DoorLane = Readonly<{ position: Position; direction: Position; voxel?: WorkflowVoxel }>;

type Column = { heights: number[]; blockers: Position[] };
const normalStep = maxStep + epsilon;

function columnVolume(center: Position, direction: Position, height: number): PartBox {
  const dx = direction.x === 0 ? playerRadius : 0.5;
  const dz = direction.z === 0 ? playerRadius : 0.5;
  return { min: point(center.x - dx, height, center.z - dz),
    max: point(center.x + dx, height + playerHeight, center.z + dz) };
}

function blockersIn(g: WorkflowGeometry, volumes: readonly PartBox[], tread?: Position): Position[] {
  const blockers = new Map<string, Position>();
  const treadKey = tread && key(tread);
  for (const { min, max } of volumes) g.forEachObstruction(min, max, "walk", ({ position }) => {
    const id = key(position);
    if (id !== treadKey) blockers.set(id, position);
  });
  return [...blockers.values()];
}

function checkColumn(g: WorkflowGeometry, center: Position, direction: Position,
  heights: readonly number[], tread?: Position): Column {
  const clear: number[] = [];
  let blockers: Position[] = [];
  for (const height of heights) {
    const hits = blockersIn(g, [columnVolume(center, direction, height)], tread);
    if (hits.length === 0) clear.push(height);
    // Diagnose clearance above the highest measured foot surface if every height fails.
    blockers = hits;
  }
  return { heights: clear, blockers: clear.length ? [] : blockers };
}

function surfaces(g: WorkflowGeometry, at: Position, min: number, max: number): number[] {
  return g.surfaces(at.x, at.z, min, max + epsilon, "walk").filter(y => y >= min && y <= max);
}

function localColumn(g: WorkflowGeometry, center: Position, direction: Position, firstCell = false): Column {
  if (firstCell) {
    g.budget.visit();
    const voxel = g.voxel(floor(center));
    const shape = voxel?.shape;
    if (voxel && shape?.id.startsWith("minecraft:") && shape.id.endsWith("_stairs") &&
        !shape.collision.approximation && shape.properties.half !== "top") {
      return checkColumn(g, center, direction, [center.y + 0.5], voxel.position);
    }
  }
  const heights = surfaces(g, center, center.y - normalStep, center.y + normalStep);
  return checkColumn(g, center, direction, heights.length ? heights : [center.y]);
}

type SplitAttempt = { completedSteps: number; blockers: Position[] };

function clearsFeet(g: WorkflowGeometry, volumes: readonly PartBox[]): boolean {
  return volumes.every(({ min, max }) => {
    const footTop = max.y - playerHeight + 2 * epsilon;
    return !g.obstruction(min, { ...max, y: footTop }, "walk");
  });
}

function tryMidpoint(g: WorkflowGeometry, from: Position, to: Position): SplitAttempt | undefined {
  const rise = Math.abs(from.y - to.y);
  if (rise <= epsilon || rise > 1 + epsilon) return undefined;
  const mid = point((from.x + to.x) / 2, 0, (from.z + to.z) / 2);
  const high = Math.max(from.y, to.y), low = Math.min(from.y, to.y);
  let best: SplitAttempt | undefined;
  for (const y of surfaces(g, mid, high - normalStep, low + normalStep)) {
    const feet = { ...mid, y };
    const first = stepVolumes(from, feet), second = stepVolumes(feet, to);
    if (!first || !second) continue;
    const lift = blockersIn(g, first), landing = blockersIn(g, second);
    // A surface under a riser is not a viable foot path. Keep headroom hits on paths with room for the feet.
    if ((lift.length && !clearsFeet(g, first)) || (landing.length && !clearsFeet(g, second))) continue;
    const completedSteps = lift.length ? 0 : landing.length ? 1 : 2;
    const attempt = { completedSteps, blockers: [...lift, ...landing] };
    if (completedSteps === 2) return attempt;
    if (!best || completedSteps > best.completedSteps) best = attempt;
  }
  return best;
}

function blockedColumn(g: WorkflowGeometry, center: Position, direction: Position, heights: readonly number[],
  starts: readonly number[]): Column {
  const directlyReachable = heights.filter(height => starts.some(start => Math.abs(height - start) <= normalStep));
  return { heights: [], blockers: checkColumn(g, center, direction,
    directlyReachable.length ? directlyReachable : [center.y]).blockers };
}

function reachableColumn(g: WorkflowGeometry, from: Position, starts: readonly number[],
  to: Position, direction: Position): Column {
  const min = Math.min(...starts) - 2 * normalStep, max = Math.max(...starts) + 2 * normalStep;
  const heights = surfaces(g, to, min, max);
  const candidates = heights.length ? heights : [to.y];
  const local = new Set(checkColumn(g, to, direction, candidates).heights);

  const reached: number[] = [];
  let directBlockers: Position[] | undefined;
  let split: (SplitAttempt & { height: number }) | undefined;
  for (const y of candidates) {
    const clear = local.has(y);
    for (const start of starts) {
      const source = { ...from, y: start }, target = { ...to, y };
      const volumes = stepVolumes(source, target);
      const hits = volumes && blockersIn(g, volumes);
      const midpoint = hits?.length === 0 ? undefined : tryMidpoint(g, source, target);
      if (clear && (hits?.length === 0 || midpoint?.completedSteps === 2)) {
        reached.push(y);
        break;
      }
      if (clear && hits?.length) directBlockers ??= hits;
      if (midpoint && (!split || midpoint.completedSteps > split.completedSteps)) split = { ...midpoint, height: y };
    }
  }
  if (reached.length) return { heights: reached, blockers: [] };
  if (split) {
    // An actual supported two-step attempt can reach above a tread hit at a lower trial height.
    const blockers = split.completedSteps === 2 ? blockersIn(g, [columnVolume(to, direction, split.height)]) : split.blockers;
    return { heights: [], blockers };
  }
  return directBlockers ? { heights: [], blockers: directBlockers } : blockedColumn(g, to, direction, heights, starts);
}

function sweepSide(g: WorkflowGeometry, entry: Position, normal: Position, sign: number): Position[] {
  const near = add(entry, normal, sign), far = add(entry, normal, 2 * sign);
  const approach = reachableColumn(g, entry, [entry.y], near, normal);
  const exit = approach.heights.length ? reachableColumn(g, near, approach.heights, far, normal) : localColumn(g, far, normal);
  return [...approach.blockers, ...exit.blockers];
}

function sweepPosition(g: WorkflowGeometry, hit: Position): Position {
  g.budget.visit();
  const upper = g.voxel(hit);
  if (upper?.shape.id === "minecraft:iron_door" && !upper.shape.collision.approximation &&
      upper.shape.properties.half === "upper" && upper.shape.properties.open !== "true") {
    g.budget.visit();
    const lower = g.voxelAt(hit.x, doorCounterpartY(upper), hit.z);
    if (lower && pairedDoor(upper, lower)) return lower.position;
  }
  return hit;
}

export function doorBlockers(g: WorkflowGeometry, lanes: readonly DoorLane[], sweep: boolean):
  { first: Position[]; swept: Position[] } {
  const first = new Map<string, Position>(), swept = new Map<string, Position>();
  for (const lane of lanes) {
    const entry = add(lane.position, point(0.5, 0, 0.5)), normal = lane.direction;
    for (const sign of [-1, 1]) {
      const near = localColumn(g, add(entry, normal, sign), normal, true);
      for (const hit of near.blockers) first.set(key(hit), hit);
    }
    if (!sweep) continue;
    const hits = [...blockersIn(g, [columnVolume(entry, normal, entry.y)]),
      ...sweepSide(g, entry, normal, -1), ...sweepSide(g, entry, normal, 1)];
    for (const hit of hits) swept.set(key(hit), hit);
  }
  const paired = new Map<string, Position>();
  for (const hit of swept.values()) {
    const position = sweepPosition(g, hit);
    if (!first.has(key(position))) paired.set(key(position), position);
  }
  return { first: [...first.values()].sort(compare),
    swept: [...paired.values()].sort(compare) };
}
