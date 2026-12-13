import type { PartBox, Position } from "../../core/src/parts.ts";
import type { InteriorLayoutSpec, MacroSpatialSpec, WorkflowFront, WorkflowGuide, WorkflowView } from "../../core/src/workflow.ts";
import { eyeHeight } from "./buildCollision.ts";
import {
  add, center, contains, distance, floor, fronts, intersect, key, point, union, type WorkflowGeometry,
} from "./workflowGeometry.ts";
import { inspectionSpatialIndex } from "./workflowInspectionRules.ts";
import type { HorizontalAxis } from "./workflowGeometryShapes.ts";
import type { InspectionRegions } from "./workflowInspectionCache.ts";

import type { WorkflowBuildPhase } from "./agentProgramsV2Model.ts";

type ViewInput = { candidateId: string; nodeId: string; phase: WorkflowBuildPhase; macro?: MacroSpatialSpec; interior?: InteriorLayoutSpec; regions?: InspectionRegions };
type Portal = InteriorLayoutSpec["portals"][number];
const dot = (a: Position, b: Position) => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a: Position, b: Position) => point(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);
const normalized = (p: Position) => {
  const length = Math.hypot(p.x, p.y, p.z);
  return length ? point(p.x / length, p.y / length, p.z / length) : point(0, 0, 0);
};
const fov = 75, maxRayLength = 48, nearDistance = 0.85;
const sectionNormal = (width: number, depth: number): HorizontalAxis => width >= depth ? "z" : "x";
const mechanicalAxisCenter = ({ from, to }: { from: Position; to: Position }) =>
  add(add(from, add(to, from, -1), 0.5), point(0.5, 0.5, 0.5));
// These offsets take the wide-angle samples in the same order as the shot's center ray.
const wideAngles = [-1, 0, 1].flatMap(x => [-1, 0, 1].filter(y => x !== 0 || y !== 0)
  .map(y => [x * 0.78, y * 0.61]));

type Framing = Pick<WorkflowView, "projection" | "eye" | "target" | "scale" | "fov">;
export function orthographicFraming(bounds: PartBox, direction: Position, aspect = 1): Framing {
  const target = center(bounds), facing = normalized(direction);
  const up = Math.abs(facing.y) > 0.99999 ? point(0, 0, -Math.sign(facing.y)) : point(0, 1, 0);
  const right = normalized(cross(up, facing)), screenUp = cross(facing, right);
  const radii = point(bounds.max.x + 1 - target.x, bounds.max.y + 1 - target.y, bounds.max.z + 1 - target.z);
  const extent = (axis: Position) => Math.abs(axis.x) * radii.x + Math.abs(axis.y) * radii.y + Math.abs(axis.z) * radii.z;
  const scale = Math.max(0.75, extent(right) / aspect, extent(screenUp)) * 1.1;
  const eye = add(target, facing, Math.hypot(radii.x, radii.y, radii.z) * 2 + 2);
  return { projection: "orthographic", eye, target, scale, fov: 36 };
}

/** Left and right are relative to the building facing its declared front. */
export function workflowElevationViews(bounds: PartBox, facing: WorkflowFront, id: string): WorkflowView[] {
  const front = fronts[facing], right = point(-front.z, 0, front.x);
  return ([
    ["front", "Front elevation", front],
    ["back", "Back elevation", add(point(0, 0, 0), front, -1)],
    ["left", "Left elevation", add(point(0, 0, 0), right, -1)],
    ["right", "Right elevation", right],
  ] as const).map(([side, label, direction]) => ({ ...orthographicFraming(bounds, direction), viewId: `${id}:elevation:${side}`, kind: "elevation", label }));
}

function halfPlane(bounds: PartBox, axis: HorizontalAxis, coordinate: number, front: Position, preferMin = true): {
  retainedHalfSpace: NonNullable<WorkflowView["retainedHalfSpace"]>; facing: Position;
} {
  const keep = front[axis] > 0 || front[axis] === 0 && preferMin ? "min" : "max";
  return { retainedHalfSpace: { axis, keep, coordinate: Math.min(bounds.max[axis], Math.max(bounds.min[axis], Math.floor(coordinate))) },
    facing: { ...point(0, 0, 0), [axis]: keep === "min" ? 1 : -1 } };
}

function portalInside(portal: Portal, boxes: readonly PartBox[]): PointAlongPortal {
  const normal = fronts[portal.facing];
  const at = add(portal.position, point(0.5, 0, 0.5));
  const sign = [1, -1].find(side => {
    const cell = floor(add(at, normal, side));
    return boxes.some(box => contains(box, cell));
  }) ?? 1;
  return { at, inward: add(point(0, 0, 0), normal, sign) };
}
type PointAlongPortal = { at: Position; inward: Position };

function roomProbes(box: PartBox): Position[] {
  const { min, max } = box;
  const mid = center(box), dx = Math.min(1.35, (max.x - min.x + 1) / 2), dz = Math.min(1.35, (max.z - min.z + 1) / 2);
  const inner = [point(min.x + dx, mid.y, min.z + dz), point(max.x + 1 - dx, mid.y, max.z + 1 - dz),
    point(max.x + 1 - dx, mid.y, min.z + dz), point(min.x + dx, mid.y, max.z + 1 - dz)];
  const edges = inner.map((position, index) => point(index % 2 ? position.x : mid.x, mid.y, index % 2 ? mid.z : position.z));
  const grid: Position[] = [];
  for (const x of [0.2, 0.4, 0.6, 0.8]) for (const z of [0.2, 0.4, 0.6, 0.8]) {
    grid.push(point(min.x + x * (max.x - min.x + 1), mid.y, min.z + z * (max.z - min.z + 1)));
  }
  return [...inner, ...edges, mid, ...grid];
}

function roomEyes(geometry: WorkflowGeometry, room: WorkflowGuide, boxes: readonly PartBox[], surfaceY: number, portals: readonly Portal[]): Position[] {
  const probes: Position[] = [];
  for (const portal of portals) {
    const { at, inward } = portalInside(portal, boxes);
    const lateral = point(-inward.z, 0, inward.x);
    for (const depth of [0.8, 1.3, 1.8]) for (const side of [0, -0.45, 0.45]) probes.push(add(add(at, inward, depth), lateral, side));
  }
  for (const box of boxes) probes.push(...roomProbes(box));
  const seen = new Set<string>(), eyes: Position[] = [];
  for (const probe of probes) {
    geometry.budget.visit();
    const x = Math.round(probe.x * 16) / 16, z = Math.round(probe.z * 16) / 16;
    const id = `${x},${z}`;
    if (seen.has(id) || !boxes.some(box => contains(box, point(Math.floor(x), box.min.y, Math.floor(z))))) continue;
    seen.add(id);
    const stances = geometry.stances(x, z, surfaceY - 0.5, surfaceY + 0.5)
      .sort((a, b) => Math.abs(a.y - surfaceY) - Math.abs(b.y - surfaceY));
    const feet = stances.find(foot => room.boxes.some(box => contains(box, floor(foot)) ||
      contains(box, floor(add(foot, point(0, 1, 0))))));
    if (feet) eyes.push(add(feet, point(0, eyeHeight, 0)));
    if (eyes.length >= 24) break;
  }
  return eyes;
}

type Aim = { at: Position; cell?: Position; weight?: number };
type Shot = { eye: Position; target: Position; score: number; direction: Position };
function chooseShots(geometry: WorkflowGeometry, eyes: readonly Position[], targets: readonly Aim[]): Shot[] {
  const shots: Shot[] = [];
  for (const eye of eyes) {
    const aims = targets.flatMap(aim => {
      const intended = aim.cell ? aim.at : { ...aim.at, y: eye.y };
      const distanceToAim = distance(eye, intended), depth = Math.min(distanceToAim, maxRayLength);
      if (depth < 1.5 || aim.cell && distanceToAim > maxRayLength) return [];
      const score = Math.min(depth, 9) * 0.28 + (aim.weight ?? 0);
      return [{ aim, intended, depth, score }];
    }).sort((a, b) => b.score - a.score);
    // Competing shots need distinct eye positions. Probe each eye until one safe aim passes the wide-angle check.
    for (const { aim, intended, depth, score } of aims) {
      const direction = normalized(add(intended, eye, -1));
      const sight = geometry.ray(eye, direction, depth);
      if (sight.hit && (sight.hit.distance < nearDistance || (aim.cell ? key(sight.hit.position) !== key(aim.cell) : sight.hit.distance < depth - 0.1))) continue;
      const right = normalized(cross(direction, point(0, 1, 0))), up = cross(right, direction);
      let near = 0, spread = 0, glass = sight.glass;
      const reach = Math.max(4, depth);
      const rayLength = Math.min(maxRayLength, reach);
      for (const [x, y] of wideAngles) {
        const vector = add(add(direction, right, x), up, y);
        const ray = geometry.ray(eye, vector, rayLength);
        if (ray.hit && ray.hit.distance < nearDistance) near++;
        spread += Math.min(8, ray.hit?.distance ?? reach);
        glass += ray.glass;
      }
      if (near >= 4) continue;
      const target = add(eye, direction, sight.hit?.distance ?? depth);
      shots.push({ eye, target, direction, score: score + spread / 8 + Math.min(glass, 4) * 0.12 - near * 1.5 });
      break;
    }
  }
  shots.sort((a, b) => b.score - a.score);
  const best = shots[0];
  if (!best) return [];
  const distinct = shots.find(shot => shot.score >= best.score * 0.75 && dot(shot.direction, best.direction) <= 0.35
    && distance(shot.eye, best.eye) > 0.5);
  return distinct ? [best, distinct] : [best];
}

function roomViews(geometry: WorkflowGeometry, input: ViewInput, spatial: ReturnType<typeof inspectionSpatialIndex>,
  room: WorkflowGuide, front: Position, id: string): WorkflowView[] {
  const storey = spatial.storeyOf(room.storeyId);
  const boxes = room.boxes.flatMap(box => {
    const clipped = intersect(box, geometry.bounds);
    return clipped ? [clipped] : [];
  });
  const bounds = union(boxes);
  if (!bounds) return [];
  const portals = spatial.portalsOf(room.guideId);
  const surfaceY = storey?.surfaceY ?? bounds.min.y;
  const eyes = roomEyes(geometry, room, boxes, surfaceY, portals);
  const main = boxes[0];
  const mainProbes = roomProbes(main).slice(0, 9);
  const targets: Aim[] = mainProbes.map(at => ({ at }));
  for (const axis of (input.interior?.mechanicalAxes ?? []).slice(0, 24)) {
    const at = mechanicalAxisCenter(axis);
    const cell = floor(at);
    if (boxes.some(box => contains(box, cell))) targets.unshift({ at, cell, weight: 1.3 });
    if (targets.length >= 12) break;
  }
  const fixtures = /:(?:(?:.*_)?chest|furnace|crafting_table|mechanical_press|mechanical_mixer|depot|millstone)$/;
  for (const probe of mainProbes) for (const dy of [0, 1]) {
    geometry.budget.visit();
    if (targets.length >= 12) break;
    const cell = point(Math.floor(probe.x), Math.floor(surfaceY) + dy, Math.floor(probe.z));
    const voxel = geometry.voxel(cell);
    if (voxel && fixtures.test(voxel.shape.id)) targets.unshift({ at: add(cell, point(0.5, 0.5, 0.5)), cell, weight: 0.7 });
  }
  const shots = chooseShots(geometry, eyes, targets);
  if (shots.length) return shots.map(({ eye, target }, index) => ({ viewId: `${id}:${index + 1}`, kind: "interior", guideId: room.guideId,
    label: `${room.name} interior ${index + 1}`, projection: "perspective", eye, target, fov,
    scale: distance(eye, target) * Math.tan(fov * Math.PI / 360) }));

  const portal = portals[0] && portalInside(portals[0], boxes);
  const facing = portal ? add(point(0, 0, 0), portal.inward, -1) : front;
  const axis = facing.x ? "x" : "z";
  const coordinate = portal ? Math.floor(portal.at[axis]) : facing[axis] > 0 ? bounds.max[axis] : bounds.min[axis];
  const cut = halfPlane(bounds, axis, coordinate, facing);
  const frame = orthographicFraming(bounds, cut.facing);
  if (portal) frame.eye = { ...add(portal.at, portal.inward, -distance(frame.eye, frame.target)), y: surfaceY + eyeHeight };
  return [{ ...frame, viewId: `${id}:fallback`, kind: "fallback", guideId: room.guideId, label: `${room.name} cutaway`,
    section: bounds, retainedHalfSpace: cut.retainedHalfSpace, diagnostic: eyes.length ? "no_visible_target" : "no_valid_eye",
    diagnosticPosition: floor({ ...(eyes[0] ?? (portal ? add(portal.at, portal.inward) : center(bounds))), y: surfaceY }) }];
}

/** Emits stable, candidate-scoped camera specifications. Scales are orthographic half-heights in blocks. */
export function emitWorkflowViews(geometry: WorkflowGeometry, input: ViewInput, emit: (view: WorkflowView) => void,
  spatial = inspectionSpatialIndex(input)): void {
  const { candidateId, nodeId, macro, interior } = input;
  const id = `${encodeURIComponent(candidateId)}:${encodeURIComponent(nodeId)}`;
  const front = fronts[macro?.front ?? "-z"];
  const right = point(-front.z, 0, front.x);
  const structure = union([...(geometry.occupiedBounds ? [geometry.occupiedBounds] : []), ...macro?.guides.filter(guide => guide.kind === "mass").flatMap(guide => guide.boxes) ?? []]);
  const bounds = structure && intersect(structure, geometry.bounds) || geometry.bounds;
  if (input.phase !== "interior") {
    for (const [index, [f, s]] of [[1, 1], [1, -1], [-1, -1], [-1, 1]].entries()) {
      geometry.budget.visit();
      const direction = add(add(point(0, 1, 0), front, f), right, s);
      const label = `${f > 0 ? "Front" : "Rear"} ${s > 0 ? "right" : "left"}`;
      emit({ ...orthographicFraming(bounds, direction), viewId: `${id}:exterior:${index + 1}`, kind: "exterior", label });
    }
    for (const view of workflowElevationViews(bounds, macro?.front ?? "-z", id)) {
      geometry.budget.visit();
      emit(view);
    }
    return;
  }
  for (const storey of spatial.storeys) {
    geometry.budget.visit();
    const section = intersect(geometry.bounds, { min: { ...storey.floor.min, y: Math.ceil(storey.surfaceY) },
      max: { ...storey.floor.max, y: Math.ceil(storey.nextFloorBottomY) - 1 } });
    if (!section) continue;
    const floorId = `${id}:floor:${encodeURIComponent(storey.storeyId)}`;
    emit({ ...orthographicFraming(section, point(0, 1, 0)), viewId: `${floorId}:plan`, kind: "floor_plan", section, label: `${storey.storeyId} plan` });
    emit({ ...orthographicFraming(section, add(front, point(0, Math.sqrt(3), 0))), viewId: `${floorId}:oblique`, kind: "floor_oblique", section,
      label: `${storey.storeyId} 60° oblique` });
  }
  const emitSection = (guideId: string, label: string, mid: Position, axis: HorizontalAxis) => {
    const cut = halfPlane(bounds, axis, mid[axis], front);
    emit({ ...orthographicFraming(bounds, cut.facing), kind: "vertical_section", viewId: `${id}:section:${encodeURIComponent(guideId)}`,
      label, guideId, retainedHalfSpace: cut.retainedHalfSpace });
  };
  const cutGuides = new Set<string>();
  for (const stair of spatial.guidesOf("stair")) {
    geometry.budget.visit();
    const extent = union(stair.boxes);
    if (!extent) continue;
    const normal = sectionNormal(extent.max.x - extent.min.x, extent.max.z - extent.min.z);
    emitSection(stair.guideId, `${stair.name} vertical section`, center(extent), normal);
    cutGuides.add(stair.guideId);
  }
  for (const axis of interior?.mechanicalAxes ?? []) {
    geometry.budget.visit();
    if (cutGuides.has(axis.guideId)) continue;
    const normal = sectionNormal(Math.abs(axis.to.x - axis.from.x), Math.abs(axis.to.z - axis.from.z));
    emitSection(axis.guideId, `${axis.guideId} mechanical section`, mechanicalAxisCenter(axis), normal);
    cutGuides.add(axis.guideId);
  }
  for (const room of spatial.guidesOf("room")) {
    geometry.budget.visit();
    const suffix = ":room:" + encodeURIComponent(room.guideId);
    const inspect = () => roomViews(geometry, input, spatial, room, fronts[room.front ?? macro?.front ?? "-z"], suffix);
    const views = input.regions ? input.regions.run(suffix, geometry, inspect) : inspect();
    for (const view of views) emit({ ...view, viewId: id + view.viewId });
  }
}
