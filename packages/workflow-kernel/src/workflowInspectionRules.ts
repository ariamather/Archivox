import type { PartBox, Position } from "../../core/src/parts.ts";
import type {
  WorkflowAssessment, WorkflowDelivery, InspectionLevel, InspectionRule, InteriorLayoutSpec, MacroSpatialSpec, RolePaletteBinding, WorkflowGuide, WorkflowIssue,
} from "../../core/src/workflow.ts";
import {
  add, boundsOf, compare, contains, doorCounterpartY, expandBounds, floor, fronts, intersect, isDoorVoxel, key, maxStep, pairedDoor, playerHeight, playerRadius, point, solidVoxel, union,
  type WorkflowGeometry, type WorkflowVoxel,
} from "./workflowGeometry.ts";
import { facingVector, mirroredShapeKey, workflowThreshold } from "./workflowGeometryShapes.ts";
import { forEachBoxCell } from "./workflowBoxCells.ts";
import { floatingSolid, traverseFloating } from "./workflowFloating.ts";
import type { WorkflowBuildPhase } from "./agentProgramsV2Model.ts";
import { appendIndexed, containsBox, frontFrame, horizontalAxes, perpendicularAxis } from "../../core/src/workflowGeometry.ts";

export interface WorkflowInspectionExemptions {
  /** Placed cells inside these boxes count as ground anchors. */
  anchors?: readonly PartBox[];
  /** A detached component is exempt when all its cells belong to these boxes/parts or have supported attachment semantics. */
  floatingBoxes?: readonly PartBox[];
  floatingPartIds?: readonly string[];
  /** Rooms or masses intentionally exposed outdoors. */
  openAirGuideIds?: readonly string[];
  /** Cells of intentionally open exterior vents, doors, windows or other apertures. */
  enclosureOpenings?: readonly PartBox[];
}

export interface WorkflowInspectionRepairIds<Id extends string = string> {
  build: Id;
  layout?: Id;
  exterior?: Id;
}

export interface WorkflowRuleContext {
  geometry: WorkflowGeometry;
  /** Rule-local census. Units are occupied cells, door lanes/reservations, traffic treads,
   * protected seeds, occupied mirror pairs, and circulation destinations respectively. */
  progress: WorkflowAssessment["rules"][InspectionRule];
  assessment: WorkflowAssessment;
  delivery: WorkflowDelivery;
  phase: WorkflowBuildPhase;
  repair: WorkflowInspectionRepairIds;
  macro?: MacroSpatialSpec;
  interior?: InteriorLayoutSpec;
  spatial: ReturnType<typeof inspectionSpatialIndex>;
  palette?: RolePaletteBinding;
  exemptions?: WorkflowInspectionExemptions;
  reservedOpenings?: readonly PartBox[];
  doorLevel: InspectionLevel;
  doorSweep: InspectionLevel;
  emit: (issue: WorkflowIssue<string>) => void;
}

export function missingInput(context: WorkflowRuleContext, reason: string) {
  Object.assign(context.progress, { status: "missing_input", reason });
}

export function repairTarget({ repair }: WorkflowRuleContext, target: keyof WorkflowInspectionRepairIds) {
  return repair[target] ?? repair.build;
}

export function repairNode(context: WorkflowRuleContext, voxel?: WorkflowVoxel, planning = false): string {
  const layout = context.phase === "interior" && (planning || context.spatial.structuralGuideIds.has(voxel?.guideId));
  return repairTarget(context, layout ? "layout" : "build");
}

export function blockerOwner(context: WorkflowRuleContext, blocker?: WorkflowVoxel, fallback?: WorkflowVoxel) {
  return { repairNode: repairNode(context, blocker ?? fallback), partId: blocker?.partId ?? fallback?.partId };
}

export function inspectionGuides({ macro, interior }: Pick<WorkflowRuleContext, "macro" | "interior">) {
  return [...macro?.guides ?? [], ...interior?.guides ?? []];
}

export function inspectionSpatialIndex(context: Pick<WorkflowRuleContext, "macro" | "interior">) {
  const guides = inspectionGuides(context);
  const byKind = (source: readonly WorkflowGuide[]) => {
    const groups = new Map<WorkflowGuide["kind"], WorkflowGuide[]>();
    for (const guide of new Map(source.map(guide => [guide.guideId, guide])).values()) {
      appendIndexed(groups, guide.kind, guide);
    }
    return (kind: WorkflowGuide["kind"]) => groups.get(kind) ?? [];
  };
  const macroGuides = context.macro?.guides ?? [];
  const combined = byKind(guides);
  const authored = byKind(macroGuides);
  const structural = new Set(["foundation", "shell", "roof", "floor"]);
  const structuralGuideIds = new Set<string | undefined>(macroGuides.filter(guide => structural.has(guide.kind)).map(guide => guide.guideId));
  const storeys = context.macro?.storeys ?? [];
  const byStorey = new Map<string | undefined, (typeof storeys)[number]>(
    storeys.map(storey => [storey.storeyId, storey] as const).reverse());
  type Portal = InteriorLayoutSpec["portals"][number];
  const byEndpoint = new Map<string, Portal[]>();
  for (const portal of context.interior?.portals ?? []) {
    for (const endpoint of new Set([portal.from, portal.to])) appendIndexed(byEndpoint, endpoint, portal);
  }
  const stairs = new Set(combined("stair").map(guide => guide.guideId));
  return {
    guides, storeys, structuralGuideIds,
    guidesOf: combined,
    macroGuidesOf: authored,
    portalsOf: (guideId: string) => byEndpoint.get(guideId) ?? [],
    storeyOf: (storeyId?: string) => byStorey.get(storeyId),
    stairPortal: (portal: Portal) => stairs.has(portal.from) || stairs.has(portal.to),
  };
}

export function doorwayBoxes(context: WorkflowRuleContext) {
  const { interior } = context;
  return [...context.spatial.guidesOf("opening").flatMap(guide => guide.boxes),
    ...interior?.permits.filter(permit => permit.purpose === "doorway" && permit.baseMarker === interior.baseMarker)
      .flatMap(permit => permit.boxes) ?? []];
}

export function issueAt(context: WorkflowRuleContext, rule: InspectionRule, positions: Position[], message: string,
  extra: Pick<WorkflowIssue<string>, "severity" | "repairNode" | "partId" | "repairPositions" | "observed" | "expected">, bounds?: PartBox): void {
  const extent = bounds ?? boundsOf(positions);
  if (extent) context.emit({ rule, bounds: extent, positions: positions.slice(0, 128), message, ...extra });
}

/** Emits one issue for each unsupported six-connected occupied component. */
export function inspectFloating(context: WorkflowRuleContext): void {
  const { geometry, exemptions, progress, spatial } = context;
  const anchors = [...spatial.guidesOf("foundation").flatMap(guide => guide.boxes), ...exemptions?.anchors ?? []];
  const exemptParts = new Set(exemptions?.floatingPartIds);
  const visited = new Set<WorkflowVoxel>();
  progress.eligible = geometry.voxels.reduce((count, voxel) => count + Number(floatingSolid(voxel)), 0);
  traverseFloating({
    seeds: geometry.voxels,
    voxelAt: (x, y, z) => geometry.voxelAt(x, y, z),
    claim: voxel => {
      if (visited.has(voxel)) return false;
      visited.add(voxel);
      return true;
    },
    visit: () => geometry.budget.visit(),
    anchor: voxel => anchors.some(box => contains(box, voxel.position)),
    exempt: voxel => (voxel.partId !== undefined && exemptParts.has(voxel.partId))
      || !!exemptions?.floatingBoxes?.some(box => contains(box, voxel.position)),
    sampleLimit: 128,
    complete: ({ blocks, bounds, positions, owner }, floating) => {
      progress.tested += blocks;
      if (!floating) return;
      issueAt(context, "floating_clusters", positions, `Detached component contains ${blocks} unsupported occupied cells.`,
        { severity: "error", ...blockerOwner(context, owner), observed: blocks, expected: 0 }, bounds);
    },
  });
}

type Door = { position: Position; direction: Position; voxel?: WorkflowVoxel };
const halfUp = point(0, 1, 0);
function forEachDoorCell(position: Position, normal: Position, depths: readonly number[], visit: (cell: Position) => void) {
  for (const depth of depths) for (let height = 0; height < 2; height++) {
    visit(add(add(position, normal, depth), halfUp, height));
  }
}
export const malformedDoorMessage = "Door leaf requires a matching lower and upper half.";
export const missingStairLandingMessage = "Traffic stair has no supported landing within one normal step.";

/** Emits malformed leaves and obstructions for intended door lanes, grouping adjacent double leaves. */
export function inspectDoors(context: WorkflowRuleContext): void {
  const { geometry, doorLevel, doorSweep } = context;
  if (doorLevel === "off") return;
  const reported = new Set<WorkflowVoxel>();
  const openings = new Map(context.reservedOpenings?.map(box => [key(box.min) + ":" + key(box.max), box]));
  context.progress.eligible = openings.size;
  for (const box of openings.values()) {
    const bounds = geometry.occupiedBounds && intersect(box, geometry.occupiedBounds);
    if (bounds) forEachBoxCell(bounds, (x, y, z) => {
      geometry.budget.visit();
      const voxel = geometry.voxelAt(x, y, z);
      if (!voxel || reported.has(voxel) || isDoorVoxel(voxel)) return;
      reported.add(voxel);
      issueAt(context, "door_clearance", [voxel.position], "外壳施工占用了已批准的室内洞口或通行净空。",
        { severity: doorLevel, repairNode: repairTarget(context, "exterior"), partId: voxel.partId });
    });
    context.progress.tested++;
  }
  const doors = new Map<string, Door>();
  for (const voxel of geometry.doors) {
    geometry.budget.visit();
    const position = voxel.position, state = voxel.shape.properties;
    const upper = state.half === "upper";
    const counterpart = { ...position, y: doorCounterpartY(voxel) };
    const mate = geometry.voxel(counterpart);
    if (!pairedDoor(voxel, mate)) {
      if (!upper || mate?.shape.properties.half !== "lower" || !isDoorVoxel(mate)) {
        context.progress.eligible++;
        context.progress.tested++;
        issueAt(context, "door_clearance", [position, counterpart],
          malformedDoorMessage, { severity: doorLevel, ...blockerOwner(context, voxel) });
      }
      continue;
    }
    if (!upper) doors.set(key(position), { position, direction: facingVector(state.facing), voxel });
  }
  const interior = context.interior;
  const intendedDoors = doorwayBoxes(context);
  for (const portal of interior?.portals ?? []) {
    geometry.budget.visit();
    if (context.spatial.stairPortal(portal) || !intendedDoors.some(box => contains(box, portal.position))) continue;
    if (!isDoorVoxel(geometry.voxel(portal.position)) && !doors.has(key(portal.position))) {
      doors.set(key(portal.position), { position: portal.position, direction: fronts[portal.facing] });
    }
  }
  context.progress.eligible += doors.size;
  const checked = new Set<Door>();
  for (const door of [...doors.values()].sort((a, b) => compare(a.position, b.position))) {
    if (checked.has(door)) continue;
    const lanes = [door];
    checked.add(door);
    const normal = door.direction, side = point(-normal.z, 0, normal.x);
    const state = door.voxel?.shape;
    if (state) for (const sign of [-1, 1]) {
      const adjacent = doors.get(key(add(door.position, side, sign)));
      const other = adjacent?.voxel?.shape;
      if (!adjacent || checked.has(adjacent) || other?.id !== state.id || other.properties.facing !== state.properties.facing
        || !state.properties.hinge || other.properties.hinge === state.properties.hinge) continue;
      lanes.push(adjacent);
      checked.add(adjacent);
      break;
    }
    const blocked = new Map<string, Position>(), swept = new Map<string, Position>();
    for (const lane of lanes) {
      forEachDoorCell(lane.position, normal, [-1, 1], cell => {
        geometry.budget.visit();
        const voxel = geometry.voxel(cell);
        if (solidVoxel(voxel) && !workflowThreshold(voxel.shape)) {
          blocked.set(key(cell), cell);
        }
      });
    }
    const ignored = doorSweep === "off" ? undefined : new Set(blocked.keys());
    if (ignored) for (const lane of lanes) {
      forEachDoorCell(lane.position, normal, [-2, -1, 1, 2], cell => {
        const hit = geometry.obstruction(cell, add(cell, point(1, 1, 1)), "walk", ignored);
        if (hit) swept.set(key(hit.position), hit.position);
      });
      const entry = add(lane.position, point(0.5, 0, 0.5));
      const reachX = playerRadius + Math.abs(normal.x) * 2, reachZ = playerRadius + Math.abs(normal.z) * 2;
      const sweep = geometry.obstruction(point(entry.x - reachX, entry.y, entry.z - reachZ),
        point(entry.x + reachX, entry.y + playerHeight, entry.z + reachZ), "walk", ignored);
      if (sweep) swept.set(key(sweep.position), sweep.position);
    }
    const emitBlockers = (hits: Map<string, Position>, severity: "warning" | "error", depth: number, message: string) => {
      const positions = [...hits.values()].sort(compare);
      if (!positions.length) return;
      const blocker = geometry.voxel(positions[0]);
      issueAt(context, "door_clearance", positions, message,
        { severity, ...blockerOwner(context, blocker, door.voxel), expected: depth });
    };
    emitBlockers(blocked, doorLevel, 1, "A solid block obstructs the first cell in front of or behind the door.");
    if (doorSweep !== "off") emitBlockers(swept, doorSweep, 2, "The two-cell door clearance or player sweep is obstructed.");
    context.progress.tested += lanes.length;
  }
}

/** Emits headroom and missing-landing issues along planned traffic stairs. */
export function inspectStairs(context: WorkflowRuleContext): void {
  const { geometry, spatial } = context;
  const guides = spatial.guidesOf("stair");
  if (!guides.length) return missingInput(context, "no_stair_guide");
  const missing = new Set<string>();
  const failures = new Map<string, { position: Position; clearance: number; tread: WorkflowVoxel }>();
  const roofGuides = new Set(spatial.guidesOf("roof").map(guide => guide.guideId));
  const stairGuides = new Set<string | undefined>(guides.map(guide => guide.guideId));
  const stairBoxes = guides.flatMap(guide => guide.boxes);
  const traffic = new Set(geometry.stairs.filter(voxel => {
    geometry.budget.visit();
    return !roofGuides.has(voxel.guideId ?? "") &&
      (stairGuides.has(voxel.guideId) || stairBoxes.some(box => contains(box, voxel.position)));
  }));
  context.progress.eligible = traffic.size;
  for (const voxel of traffic) {
    const p = voxel.position;
    const direction = facingVector(voxel.shape.properties.facing), side = point(-direction.z, 0, direction.x);
    const middle = add(p, point(0.5, 0, 0.5));
    const treads: Position[] = [];
    const treadsInRun = new Set([key(p)]);
    for (const depth of [-0.25, 0.25]) for (const sideways of [-0.18, 0, 0.18]) {
      const sample = add(add(middle, direction, depth), side, sideways);
      const local = add(sample, p, -1);
      const top = Math.max(...voxel.shape.boxes
        .filter(box => containsBox(box, { min: local, max: local }, horizontalAxes)).map(box => box.max.y));
      if (Number.isFinite(top)) treads.push({ ...sample, y: p.y + top });
    }
    for (const sign of [-1, 1]) {
      const adjacent = add(p, direction, sign);
      if ([sign, 0].some(dy => {
        const next = geometry.voxel({ ...adjacent, y: adjacent.y + dy });
        if (!next || !traffic.has(next) || next.shape.properties.facing !== voxel.shape.properties.facing) return false;
        treadsInRun.add(key(next.position));
        return true;
      })) continue;
      const expected = p.y + Number(sign > 0);
      const treadHeight = p.y + (sign > 0 ? 1 : 0.5);
      const x = adjacent.x + 0.5, z = adjacent.z + 0.5;
      const surfaces = geometry.surfaces(x, z, treadHeight - maxStep, treadHeight + maxStep, "walk")
        .sort((a, b) => Math.abs(a - expected) - Math.abs(b - expected));
      if (surfaces.length) treads.push(point(x, surfaces[0], z));
      else {
        const expectedCell = { ...adjacent, y: expected };
        const id = key(expectedCell);
        if (missing.has(id)) continue;
        missing.add(id);
        issueAt(context, "stair_headroom", [contains(geometry.bounds, expectedCell) ? expectedCell : p],
          missingStairLandingMessage,
          { severity: "error", ...blockerOwner(context, voxel) });
      }
    }
    for (const foot of treads) {
      const hit = geometry.obstruction(point(foot.x - playerRadius, foot.y, foot.z - playerRadius),
        point(foot.x + playerRadius, foot.y + 2, foot.z + playerRadius), "walk", treadsInRun);
      if (!hit) continue;
      const id = key(hit.position), clearance = Math.max(0, hit.bottom - foot.y);
      if (clearance < (failures.get(id)?.clearance ?? Infinity)) failures.set(id, { position: hit.position, clearance, tread: voxel });
    }
    context.progress.tested++;
  }
  for (const { position, clearance, tread } of failures.values()) {
    const blocker = geometry.voxel(position);
    issueAt(context, "stair_headroom", [position], "Traffic stair tread or landing requires 2.0 blocks of headroom.",
      { severity: "error", ...blockerOwner(context, blocker, tread),
        observed: clearance, expected: 2 });
  }
}

/** Emits per-bay mismatch ratios and representative mirror-pair coordinates. */
export function inspectFacade(context: WorkflowRuleContext): void {
  const { geometry, macro } = context;
  if (!macro) return missingInput(context, "no_macro");
  const roleById = new Map<string, string | null>();
  const mirrorRole = (voxel: WorkflowVoxel) => roleById.get(voxel.shape.id) ?? voxel.shape.id;
  for (const role of context.palette?.roles ?? []) for (const state of [role.state, ...Object.values(role.forms)]) {
    geometry.budget.visit();
    const id = geometry.shape(state).id;
    const previous = roleById.get(id);
    roleById.set(id, previous === undefined || previous === role.roleId ? role.roleId : null);
  }
  const guides = new Map(macro.guides.map(guide => [guide.guideId, guide]));
  const bays = macro.bays ?? [];
  const specified = new Set(bays.map(bay => bay.guideId));
  const implied = macro.guides.filter(guide => guide.symmetryIntent === true && !specified.has(guide.guideId)).map(guide => ({
    guideId: guide.guideId, axis: frontFrame(guide.front ?? macro.front).lateral,
    symmetryIntent: true, exempt: false,
  }));
  for (const bay of [...bays, ...implied]) {
    geometry.budget.visit();
    const guide = guides.get(bay.guideId);
    if (!guide || bay.exempt || (bay.symmetryIntent ?? guide.symmetryIntent) !== true) continue;
    const axis = bay.axis, normal = perpendicularAxis[axis];
    const direction = fronts[guide.front ?? macro.front][normal];
    let matched = 0, samples = 0;
    const failures: Position[] = [], faces: PartBox[] = [];
    const occupiedFailures: Position[] = [];
    let deviation: PartBox | undefined;
    let owner: WorkflowVoxel | undefined;
    let attributable = context.phase !== "interior";
    for (const box of guide.boxes) {
      geometry.budget.visit();
      const front = direction > 0 ? box.max[normal] : box.min[normal];
      const face = intersect(geometry.bounds, { min: { ...box.min, [normal]: front }, max: { ...box.max, [normal]: front } });
      if (!face) continue;
      const mid = (face.min[axis] + face.max[axis]) / 2;
      for (let y = face.min.y; y <= face.max.y; y++) for (let i = face.min[axis]; i <= mid; i++) {
        geometry.budget.visit();
        const a = { ...face.min, y, [axis]: i }, b = { ...a, [axis]: 2 * mid - i };
        if (faces.some(previous => previous.min[axis] + previous.max[axis] === 2 * mid &&
            containsBox(previous, { min: a, max: b }))) continue;
        const left = geometry.voxel(a), right = geometry.voxel(b);
        if (!left && !right) continue;
        samples++;
        context.progress.eligible++;
        context.progress.tested++;
        if (left && right && mirrorRole(left) === mirrorRole(right)
          && mirroredShapeKey(left.shape, axis) === mirroredShapeKey(right.shape)) {
          matched++;
        } else {
          owner ??= left?.partId ? left : right;
          if (attributable) {
            const occupied = [left, right].filter(voxel => voxel !== undefined);
            attributable = !!owner?.partId && failures.length + (i === mid ? 1 : 2) <= 128 &&
              occupied.every(voxel => voxel.partId === owner?.partId);
            if (attributable) occupiedFailures.push(...occupied.map(voxel => voxel.position));
          }
          if (failures.length < 128) {
            failures.push(a);
            if (i !== mid && failures.length < 128) failures.push(b);
          }
          if (!deviation) deviation = { min: { ...a }, max: { ...b } };
          else expandBounds(deviation, a, b);
        }
      }
      faces.push(face);
    }
    if (samples > 0 && matched === samples) continue;
    if (!samples) Object.assign(context.progress, { status: "unknown", reason: "no_occupied_pairs" });
    issueAt(context, "facade_symmetry", failures, samples ? `Facade ${guide.name} has ${matched}/${samples} matching mirror pairs.`
      : `Facade ${guide.name} has no occupied mirror pairs to evaluate.`,
    { severity: samples ? "warning" : "unknown", repairNode: repairTarget(context, "exterior"), partId: owner?.partId,
      ...(context.phase !== "interior" && { repairPositions: attributable ? occupiedFailures : [] }),
      expected: 1, ...(samples ? { observed: matched / samples } : {}) }, deviation ?? union(faces));
  }
}

export const voxelAtFeet = (position: Position): Position => floor(add(position, point(0, -1e-6, 0)));
