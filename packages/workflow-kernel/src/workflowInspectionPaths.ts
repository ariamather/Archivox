import type { InteriorLayoutSpec, WorkflowAssessment } from "../../core/src/workflow.ts";
import type { PartBox, Position } from "../../core/src/parts.ts";
import {
  add, center, compare, contains, directions, distance, floor, horizontalDirections, intersect, isDoorVoxel, key, maxInspectionFloodCells, maxInspectionStanceCache, maxStep,
  playerHeight, playerRadius, point, solidVoxel, union, WorkflowGeometryLimit, type WorkflowGeometry,
} from "./workflowGeometry.ts";
import { blockerOwner, doorwayBoxes, issueAt, missingInput, repairTarget, voxelAtFeet, type WorkflowRuleContext } from "./workflowInspectionRules.ts";
import { appendIndexed, axes, boxSpan, horizontalAxes } from "../../core/src/workflowGeometry.ts";
import { finiteInRange } from "./workflowNumbers.ts";

export function enclosureBounds(context: WorkflowRuleContext): PartBox | undefined {
  const structural = ["mass", "shell", "roof", "foundation", "floor"] as const;
  const boxes = structural.flatMap(kind => context.spatial.macroGuidesOf(kind).flatMap(guide => guide.boxes));
  const envelope = union([...boxes, ...context.spatial.storeys.map(storey => storey.floor),
    ...context.spatial.guidesOf("room").flatMap(guide => guide.boxes)]);
  return envelope && intersect(envelope, context.geometry.bounds);
}

/** Floods exterior air on the integer grid and records one ingress path per protected seed. */
export function inspectEnclosure(context: WorkflowRuleContext): void {
  const { geometry, spatial, exemptions } = context;
  const envelope = enclosureBounds(context);
  if (!envelope) return missingInput(context, "no_envelope");
  const { min, max } = envelope;
  const positive = point(1, 1, 1);
  const region: PartBox = { min: point(min.x - 1, Math.max(0, min.y - 1), min.z - 1), max: add(max, positive) };
  const openGuides = new Set(exemptions?.openAirGuideIds);
  const rooms = spatial.guidesOf("room");
  const openTypes = new Set(["open_gallery", "balcony", "courtyard"]);
  const openAreas = spatial.guides.flatMap(guide => {
    const intent = guide.openingIntent?.trim().toLowerCase().replace(/[ -]+/g, "_");
    if (!openGuides.has(guide.guideId) && !openTypes.has(intent ?? "")) return [];
    openGuides.add(guide.guideId);
    return guide.boxes;
  });
  const isOpen = (position: Position) => openAreas.some(box => contains(box, position));
  const boundaryOpening = (box: PartBox) => horizontalAxes.some(axis => box.min[axis] <= min[axis] || box.max[axis] >= max[axis])
    || box.max.y >= max.y;
  const openings = [...exemptions?.enclosureOpenings ?? [], ...doorwayBoxes(context).filter(boundaryOpening)];
  const blockedCell = (position: Position) => {
    const voxel = geometry.voxel(position);
    return isDoorVoxel(voxel) || solidVoxel(voxel)
      || isOpen(position) || openings.some(box => contains(box, position));
  };
  const targets = new Map<string, string[]>();
  const seed = (box: PartBox, label: string, floorY?: number) => {
    context.progress.eligible++;
    const clipped = intersect(box, envelope);
    if (!clipped) return;
    const midpoint = floor(center(clipped));
    const y = floorY === undefined ? midpoint.y : Math.min(clipped.max.y, Math.max(clipped.min.y, Math.floor(floorY)));
    const offsets = [0, -1, 1, -2, 2];
    for (const dx of offsets) for (const dz of offsets) {
      geometry.budget.visit();
      const sample = point(midpoint.x + dx, y, midpoint.z + dz);
      if (!contains(clipped, sample) || blockedCell(sample)) continue;
      appendIndexed(targets, key(sample), label);
      return;
    }
  };
  if (rooms.length) {
    for (const guide of rooms) {
      if (openGuides.has(guide.guideId)) continue;
      const storey = spatial.storeyOf(guide.storeyId);
      const mainBox = guide.boxes.find(box => storey === undefined || finiteInRange(storey.surfaceY, box.min.y - 1, box.max.y + 1));
      if (mainBox) seed(mainBox, guide.name, storey?.surfaceY);
    }
  } else if (spatial.storeys.length) {
    for (const storey of spatial.storeys) {
      const high = Math.min(max.y, Math.ceil(storey.nextFloorBottomY) - 1);
      const low = Math.max(min.y, Math.ceil(storey.surfaceY));
      if (high >= low) seed({ min: { ...storey.floor.min, y: low }, max: { ...storey.floor.max, y: high } }, storey.storeyId, storey.surfaceY);
    }
  } else {
    for (const guide of spatial.guidesOf("mass")) if (!openGuides.has(guide.guideId) && guide.boxes[0]) seed(guide.boxes[0], guide.name);
  }
  const seeded = Array.from(targets.values()).reduce((count, labels) => count + labels.length, 0);
  if (seeded < context.progress.eligible) Object.assign(context.progress, { status: "unknown", reason: "no_protected_seed"});
  if (!targets.size) return;

  const width = boxSpan(region, "x"), depth = boxSpan(region, "z");
  const volume = width * depth * boxSpan(region, "y");
  if (volume > maxInspectionFloodCells) throw new WorkflowGeometryLimit("Enclosure exceeds the inspection flood memory limit.");
  // A queued cell stores a linear index and a one-byte direction back to its predecessor.
  const queue = new Uint32Array(volume), parent = new Uint8Array(volume);
  let count = 0;
  const indexOf = (p: Position) => ((p.y - region.min.y) * depth + p.z - region.min.z) * width + p.x - region.min.x;
  const positionOf = (index: number) => point(region.min.x + index % width, region.min.y + Math.floor(index / (width * depth)),
    region.min.z + Math.floor(index / width) % depth);
  const boundary = 7, blocked = 8;
  const enqueue = (sample: Position, predecessor: number) => {
    geometry.budget.visit();
    if (!contains(region, sample)) return;
    const id = indexOf(sample);
    if (parent[id]) return;
    if (blockedCell(sample)) { parent[id] = blocked; return; }
    parent[id] = predecessor;
    queue[count++] = id;
  };
  for (const axis of axes) {
    const [u, v] = axes.filter(other => other !== axis);
    for (const fixed of [region.min[axis], region.max[axis]]) {
      if (axis === "y" && fixed === 0) continue;
      for (let i = region.min[u]; i <= region.max[u]; i++) for (let j = region.min[v]; j <= region.max[v]; j++) {
        enqueue({ ...region.min, [axis]: fixed, [u]: i, [v]: j }, boundary);
      }
    }
  }
  for (let index = 0; index < count && targets.size; index++) {
    const sample = positionOf(queue[index]), id = key(sample);
    const labels = targets.get(id);
    if (labels) {
      const path: Position[] = [];
      let cursor = sample;
      while (true) {
        geometry.budget.visit();
        path.push(cursor);
        const predecessor = parent[indexOf(cursor)];
        if (predecessor === boundary) break;
        cursor = add(cursor, directions[predecessor - 1], -1);
      }
      path.reverse();
      let entrance = 0;
      for (let i = 1; i < path.length; i++) if (contains(envelope, path[i]) && !contains(envelope, path[i - 1])) entrance = i;
      const leak = path[entrance];
      const atLeak = geometry.voxel(leak);
      const neighbors = atLeak ? [] : directions.map(direction => geometry.voxel(add(leak, direction)));
      const exterior = context.phase !== "interior";
      const solids = exterior ? neighbors.filter(solidVoxel) : [];
      const exact = atLeak ?? (solids.length === 1 ? solids[0] : undefined);
      const owner = exterior && exact?.partId ? exact : atLeak ?? neighbors.find(voxel => !!voxel?.partId);
      const attribution = owner ? blockerOwner(context, owner) : { repairNode: repairTarget(context, "exterior"), partId: undefined };
      for (const label of labels) issueAt(context, "enclosure_seal", path.slice(entrance),
        `Outside air enters ${label} at (${leak.x}, ${leak.y}, ${leak.z}) in the closed-door inspection.`,
        { severity: "error", ...attribution, ...(exterior && { repairPositions: entrance > 0 && exact?.partId ? [exact.position] : [] }) },
        { min: leak, max: leak });
      context.progress.tested += labels.length;
      targets.delete(id);
    }
    for (let d = 0; d < directions.length; d++) enqueue(add(sample, directions[d]), d + 1);
  }
  context.progress.tested = seeded;
}

type Target = WorkflowAssessment["targets"][number];
type Goal = { label: string; point: Position; keys: Set<string>; settled: boolean; partId?: string; target?: Target };
type AddGoal = (label: string, center: Position, bounds: PartBox, probes: readonly Position[], target?: Target) => void;
const circulationStep = 1;
const lattice = (n: number) => Math.floor(n) + 0.5;
const routeOutcomes = [
  { status: "reached", reason: undefined },
  { status: "unknown", reason: "approximate_geometry" },
] as const;

function interiorGoals(context: WorkflowRuleContext, interior: InteriorLayoutSpec, goalAt: AddGoal) {
  const probeAround = (at: Position): Position[] => {
    const out = [at];
    for (const offset of [1, 2]) for (const direction of horizontalDirections) {
      out.push(add(at, direction, offset));
    }
    return out;
  };
  const { spatial } = context;
  for (const guide of spatial.guidesOf("room")) {
    const storey = spatial.storeyOf(guide.storeyId);
    const bounds = union(guide.boxes);
    if (!bounds) continue;
    const main = guide.boxes[0];
    const at = { ...center(main), y: storey?.surfaceY ?? main.min.y };
    const probes = [...probeAround(at), ...guide.boxes.slice(1, 8).map(box => ({ ...center(box), y: storey?.surfaceY ?? box.min.y }))]
      .filter(probe => guide.boxes.some(box => contains(box, { ...floor(probe), y: Math.max(box.min.y, Math.floor(probe.y)) })));
    goalAt(`room ${guide.name}`, at, { min: { ...bounds.min, y: Math.min(bounds.min.y, Math.floor(at.y)) }, max: bounds.max }, probes);
  }
  for (const portal of interior.portals) {
    const at = add(portal.position, point(0.5, 0, 0.5));
    const vertical = point(0, Number(spatial.stairPortal(portal)), 0);
    goalAt(`portal ${portal.portalId}`, at, { min: add(portal.position, vertical, -1), max: add(portal.position, vertical) }, [at]);
  }
  const stairBoxes = spatial.guidesOf("stair").flatMap(guide => guide.boxes);
  for (const storey of spatial.storeys) {
    const y = storey.surfaceY;
    const at = { ...center(storey.floor), y };
    const landings = stairBoxes.filter(box => box.min.y <= y && box.max.y >= y - 2).flatMap(box => {
      const midpoint = { ...center(box), y };
      return [midpoint, ...horizontalDirections.map(direction => add(midpoint, direction, circulationStep))];
    });
    const { min, max } = storey.floor;
    const corners = [point(min.x + 0.5, y, min.z + 0.5), point(max.x + 0.5, y, min.z + 0.5),
      point(min.x + 0.5, y, max.z + 0.5), point(max.x + 0.5, y, max.z + 0.5)];
    goalAt(`floor ${storey.storeyId}`, at, { min: { ...min, y: Math.floor(y - maxStep) }, max: { ...max, y: Math.floor(y + maxStep) } },
      [...landings, ...probeAround(at), ...corners]);
  }
  return interior.entry;
}

/** A named foot cell has exactly one horizontal probe. Its support height must lie inside the declared cell. */
function circulationGoals(context: WorkflowRuleContext, addGoal: AddGoal) {
  const layoutEntry = context.interior && interiorGoals(context, context.interior, addGoal);
  if (context.delivery.kind === "walkable") {
    const entry = point(...context.delivery.entry);
    if (layoutEntry && key(layoutEntry) !== key(entry)) {
      addGoal("layout entry", layoutEntry, context.geometry.bounds, [layoutEntry]);
    }
    for (const target of context.assessment.targets) {
      const at = point(...target.feet);
      addGoal(target.name, at, { min: at, max: at }, [at], target);
    }
    return entry;
  }
  return layoutEntry;
}

/** Index potential lift interfaces. Only existing, grounded landings on a clear shaft can enter
 * the uncertain frontier. A pulley is never evidence that a platform exists or operates. */
function liftProbes(geometry: WorkflowGeometry, stances: (x: number, z: number, y: number) => readonly Position[]) {
  const shafts = new Map<string, Position[]>();
  const around = [point(0, 0, 0), ...horizontalDirections];
  for (const { position, shape } of geometry.voxels) {
    if (shape.id !== "create:elevator_pulley") continue;
    appendIndexed(shafts, position.x + "," + position.z, position);
  }
  if (!shafts.size) return;
  const examined = new Set<Position>();
  return (from: Position, enqueue: (feet: Position, rank: number) => void) => {
    for (const offset of around) {
      const shaft = add(from, offset);
      const pulleys = shafts.get(Math.floor(shaft.x) + "," + Math.floor(shaft.z));
      if (!pulleys || !geometry.canStep(from, shaft, "possible")) continue;
      const clear = (a: number, b: number) => !geometry.obstruction(
        point(shaft.x - playerRadius, Math.min(a, b), shaft.z - playerRadius),
        point(shaft.x + playerRadius, Math.max(a, b) + playerHeight, shaft.z + playerRadius), "possible");
      for (const pulley of pulleys) {
        if (examined.has(pulley) || !clear(from.y, pulley.y)) continue;
        examined.add(pulley);
        for (const direction of [-1, 1]) {
          for (let y = from.y; y >= 0 && y <= geometry.occupiedBounds!.max.y + 1; y += direction) {
            geometry.budget.visit();
            if (!clear(y, y)) break;
            for (const side of around) {
              const at = add(shaft, side);
              for (const feet of stances(at.x, at.z, y)) {
                if (contains(geometry.bounds, floor(feet)) && geometry.canStep({ ...shaft, y }, feet, "possible")) enqueue(feet, 1);
              }
            }
          }
        }
      }
    }
  };
}

/** A single grounded search. Exhaust certified routes before settling any path that depends on a proxy. */
export function inspectCirculation(context: WorkflowRuleContext): void {
  const { geometry, progress } = context;
  const named = context.delivery.kind === "walkable";
  const possible = geometry.hasApproximateShapes;
  const mode = possible ? "possible" : named ? "named" : "walk";
  const routeRank = (from: Position, to: Position) => Number(possible && geometry.approximateStep(from, to));
  const goals: Goal[] = [];
  const accessible = new Map<string, Goal[]>();
  const stanceCache = new Map<string, readonly Position[]>();
  const stances = (x: number, z: number, y: number): readonly Position[] => {
    const id = key(point(x, y, z));
    const cached = stanceCache.get(id);
    if (cached) return cached;
    const result = geometry.stances(x, z, y - circulationStep, y + circulationStep, mode);
    if (stanceCache.size < maxInspectionStanceCache) stanceCache.set(id, result);
    return result;
  };
  const entryCell = circulationGoals(context, (label, center, bounds, probes, target) => {
    const goal: Goal = { label, point: floor(center), keys: new Set(), settled: false, target };
    for (const probe of probes) {
      geometry.budget.visit();
      for (const feet of stances(lattice(probe.x), lattice(probe.z), probe.y)) {
        const id = key(feet);
        if (!contains(bounds, floor(feet)) || goal.keys.has(id)) continue;
        goal.keys.add(id);
        appendIndexed(accessible, id, goal);
        goal.partId ??= geometry.voxel(voxelAtFeet(feet))?.partId;
      }
      if (goal.keys.size >= 12) break;
    }
    goals.push(goal);
  });
  if (!entryCell) return missingInput(context, "no_interior");
  if (!goals.length) return missingInput(context, "no_targets");
  progress.eligible = goals.length;
  const entry = add(entryCell, point(0.5, 0, 0.5));
  const entryBounds = named ? { min: entryCell, max: entryCell } : geometry.bounds;
  const entries = stances(lattice(entry.x), lattice(entry.z), entry.y)
    .filter(feet => contains(entryBounds, floor(feet))).sort((a, b) => distance(a, entry) - distance(b, entry) || compare(a, b));
  const settle = (goal: Goal, status: Target["status"], reason?: string, blocker?: string) => {
    goal.settled = true;
    progress.tested++;
    if (status === "unknown") Object.assign(progress, { status, reason });
    if (goal.target) {
      Object.assign(goal.target, { status }, reason && { reason }, blocker && { blockingPartIds: [blocker] });
      context.assessment.reached += Number(status === "reached");
    }
  };
  const endpointBlocker = (p: Position) => named ? geometry.standingBlocker(p, mode) : geometry.voxel(p) ?? geometry.voxel(add(p, point(0, 1, 0)));
  if (!entries.length) {
    const partId = endpointBlocker(entryCell)?.partId;
    goals.forEach(goal => settle(goal, "blocked", "no_entry_stance", partId));
    issueAt(context, "circulation_reachability", [entryCell], "Entry has no supported, body-clear standing point.",
      { severity: "error", repairNode: repairTarget(context, named ? "exterior" : "layout"), partId });
    return;
  }

  const canCross = (from: Position, to: Position) => {
    if (geometry.canStep(from, to, mode)) return true;
    const rise = Math.abs(to.y - from.y);
    if (!finiteInRange(rise, Number.MIN_VALUE, circulationStep)) return false;
    const middle = point((from.x + to.x) / 2, (from.y + to.y) / 2, (from.z + to.z) / 2);
    return stances(middle.x, middle.z, middle.y).some(feet =>
      Math.abs(feet.y - middle.y) <= maxStep && geometry.canStep(from, feet, mode) && geometry.canStep(feet, to, mode));
  };
  const searchCells = Math.max(1024, 4 * geometry.voxels.length);
  // A tentative stance can be promoted before expansion if a fully modeled path reaches it.
  const queues: Position[][] = [[], []];
  const best = new Map<string, number>();
  const reachedAtRank = (id: string, rank: number) => (best.get(id) ?? Infinity) <= rank;
  const enqueue = (feet: Position, rank: number) => {
    const id = key(feet);
    if (reachedAtRank(id, rank)) return;
    if (queues[0].length + queues[1].length >= searchCells) throw new WorkflowGeometryLimit("Circulation exceeded the inspection search memory limit.");
    best.set(id, rank);
    queues[rank].push(feet);
  };
  for (const feet of named ? entries : entries.slice(0, 1)) enqueue(feet, routeRank(feet, feet));
  const possibleLift = possible ? liftProbes(geometry, stances) : undefined;
  let remaining = goals.filter(goal => goal.keys.size).length;
  for (const [rank, queue] of queues.entries()) {
    const { status, reason } = routeOutcomes[rank];
    for (let index = 0; index < queue.length && remaining; index++) {
      geometry.budget.visit();
      const from = queue[index], id = key(from);
      if (best.get(id) !== rank) continue;
      for (const goal of accessible.get(id) ?? []) if (!goal.settled) {
        settle(goal, status, reason);
        remaining--;
      }
      if (!remaining) break;
      possibleLift?.(from, enqueue);
      for (const direction of horizontalDirections) {
        const at = add(from, direction);
        if (!contains(geometry.bounds, floor(at))) continue;
        for (const to of stances(at.x, at.z, at.y)) {
          if (reachedAtRank(key(to), rank) || !contains(geometry.bounds, floor(to)) || !canCross(from, to)) continue;
          enqueue(to, rank || routeRank(from, to));
        }
      }
    }
  }
  for (const goal of goals) if (!goal.settled) {
    const available = goal.keys.size > 0;
    const blocker = named && available ? undefined : endpointBlocker(goal.point);
    settle(goal, "blocked", available ? "no_route" : "no_target_stance", blocker?.partId);
    issueAt(context, "circulation_reachability", [goal.point], available ? `No walkable path from the entry to ${goal.label}.`
      : `No supported, body-clear standing point for ${goal.label}.`,
    { severity: "error", ...blockerOwner(context, blocker), partId: blocker?.partId ?? (named ? undefined : goal.partId) });
  }
}
