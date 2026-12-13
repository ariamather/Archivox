import { appendIndexed, axes, boxCorners, boxEdges, boxFaces, boxLimit, cellFaceBounds, containsBox, containsPoint, frontFrame, frontTopEdge,
  guideLimit, horizontalAxes, perpendicularAxis } from "../../../packages/core/src/workflowGeometry.ts";
import {
  BufferGeometry, Color, DoubleSide, Float32BufferAttribute, Group, LineBasicMaterial, LineSegments, Mesh, MeshBasicMaterial,
} from "three";
import type { PartBox, Position } from "../../../packages/core/src/parts.ts";
import type { MacroSpatialSpec, WorkflowFront, WorkflowGuide } from "../../../packages/core/src/workflow.ts";
import { loftFacePoint, loftOutlineLines, type EvaluatedLoftSlice } from "../../../packages/core/src/workflowGuideProfiles.ts";
import { buildWorkflowLoftMesh, maxModelLines, maxModelTriangles, planWorkflowLowModelLofts } from "./workflowLowModelLofts.ts";

export type WorkflowGuideLine = { guideId: string; from: Position; to: Position };
type WorkflowRoofLine = WorkflowGuideLine & { fromGuide?: boolean };
export type WorkflowLowModelLayout = {
  guides: readonly WorkflowGuide[];
  front: WorkflowFront;
  eaveY?: number;
  bays?: Readonly<NonNullable<MacroSpatialSpec["bays"]>>;
  roofRidges?: readonly WorkflowRoofLine[];
  columnAxes?: readonly (WorkflowGuideLine & { width?: number })[];
  stepEdges?: readonly WorkflowGuideLine[];
  loftMeridians?: (samples: ReadonlyMap<string, readonly EvaluatedLoftSlice[]>) => readonly WorkflowGuideLine[];
};

const maxModelBoxes = 4096;
const materialColors = {
  mass: "#a1aebb", shell: "#a1aebb", roof: "#6a809a", foundation: "#8c979f", floor: "#aeb8ba",
  stair: "#b5a793", opening: "#527181", room: "#88949b", corridor: "#88949b", mechanical: "#826c89",
};
const columnColor = "#724c22";
const ridgeColor = "#235578";
const stepColor = "#872f58";
const faceShades = [0.7, 0.85, 0.62, 1, 0.8, 0.93];
const massKinds = new Set<WorkflowGuide["kind"]>(["mass", "shell"]);
const stepKinds = new Set<WorkflowGuide["kind"]>(["foundation", "stair"]);
const outlineKinds = new Set<WorkflowGuide["kind"]>(["opening", "room", "corridor", "mechanical"]);

function requirePositiveDimension(value: number, message: string) {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(message);
}

function renderGeometry(positions: number[], colors: number[]) {
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setAttribute("color", new Float32BufferAttribute(colors, 3));
  return geometry;
}

function roofShape(box: PartBox, roof: WorkflowGuide, eave: number | undefined, ridges: readonly WorkflowRoofLine[]) {
  const { min, max } = box;
  const profile = roof.roofProfile;
  const style = profile?.style?.toLowerCase() ?? "";
  const line = ridges.find(({ from, to }) => [from, to].every(p => containsPoint(box, p)));
  // Guide-derived lines describe the span and axis. Roof geometry still follows the pitch and style.
  const ridge = line?.fromGuide ? undefined : line;
  const { from, to } = line ?? { from: min, to: max };
  const axis = profile?.ridgeAxis ?? (Math.abs(to.x - from.x) >= Math.abs(to.z - from.z) ? "x" : "z");
  const side = perpendicularAxis[axis];
  const shed = /shed|mono/u.test(style), hip = /hip|pyramid/u.test(style);
  const pitched = [line, profile?.ridgeAxis, profile?.pitch, shed, hip, /gable/u.test(style)].some(Boolean);
  if (!pitched || /flat/u.test(style) || profile?.pitch === 0) return;

  const eaveY = profile?.eaveY ?? eave ?? min.y;
  const base = Math.min(max.y, Math.max(min.y, eaveY));
  const cross = max[side] - min[side];
  const peak = ridge ? (ridge.from.y + ridge.to.y) / 2
    : profile?.pitch === undefined ? max.y
    : base + cross * Math.abs(profile.pitch) / (shed ? 1 : 2);
  const top = Math.min(max.y, peak);
  if (top <= base) return;

  const at = (u: number, v: number, y: number): Position => ({ [axis]: u, [side]: v, y } as Position);
  const a = at(min[axis], min[side], base), b = at(max[axis], min[side], base);
  const c = at(max[axis], max[side], base), d = at(min[axis], max[side], base);
  const middle = ridge ? (ridge.from[side] + ridge.to[side]) / 2 : (min[side] + max[side]) / 2;
  const inset = hip ? Math.min(cross, max[axis] - min[axis]) / 2 : 0;
  const ridgeStart = ridge ? Math.min(ridge.from[axis], ridge.to[axis]) : min[axis] + inset;
  const ridgeEnd = ridge ? Math.max(ridge.from[axis], ridge.to[axis]) : max[axis] - inset;
  const left = at(ridgeStart, middle, top), right = at(ridgeEnd, middle, top);
  if (shed) {
    const highSide = ridge && middle < (min[side] + max[side]) / 2 ? min[side] : max[side];
    const highLeft = at(min[axis], highSide, top), highRight = at(max[axis], highSide, top);
    const [lowLeft, lowRight, bottomLeft, bottomRight] = highSide === min[side] ? [d, c, a, b] : [a, b, d, c];
    return { base, faces: [[lowLeft, lowRight, highRight, highLeft], [bottomLeft, highLeft, highRight, bottomRight],
      [bottomLeft, lowLeft, highLeft], [bottomRight, highRight, lowRight], [a, b, c, d]], ridge: [highLeft, highRight] as const };
  }
  return { base, faces: [[a, b, right, left], [right, c, d, left], [a, left, d], [b, c, right], [a, b, c, d]],
    ridge: [left, right] as const };
}

/** Batched world-space solids and overlay lines from the approved layout. Guide boxes use inclusive voxel bounds. */
export function buildWorkflowLowModel(layout: WorkflowLowModelLayout, measuredGuideIds?: ReadonlySet<string>) {
  const guides = new Map(layout.guides.map(guide => [guide.guideId, guide]));
  const boxes = layout.guides.reduce((count, guide) => count + (guide.loftProfile ? 0 : guide.boxes.length), 0);
  if (!guides.size || guides.size !== layout.guides.length || guides.size > guideLimit || boxes > maxModelBoxes ||
    layout.guides.some(guide => guide.loftProfile && guide.boxes.length > boxLimit)) {
    throw new RangeError("Workflow low model requires a bounded, non-empty guide layout.");
  }
  const lofts = planWorkflowLowModelLofts(layout.guides);
  const surfaces: number[] = [], surfaceColors: number[] = [], lines: number[] = [], lineColors: number[] = [];
  const mask = measuredGuideIds && { surfaces: [] as number[], lines: [] as number[] };
  const guideMask = (id: string) => Number(Boolean(measuredGuideIds?.has(id)));
  const color = new Color();
  const parentsWithMass = new Set<string>();
  const rootShells = layout.guides.filter(guide => guide.kind === "shell" && guide.parentId === undefined).flatMap(guide => guide.boxes);
  for (const guide of guides.values()) {
    if (!massKinds.has(guide.kind)) continue;
    for (let id = guide.parentId; id && !parentsWithMass.has(id); id = guides.get(id)?.parentId) parentsWithMass.add(id);
  }
  function face(guideId: string, points: Position[], tint: string, shade: number) {
    if (surfaces.length / 9 + points.length - 2 + lofts.triangles > maxModelTriangles) {
      throw new RangeError("Workflow low model has too many triangles.");
    }
    color.set(tint).multiplyScalar(shade);
    const selected = guideMask(guideId);
    for (let i = 1; i < points.length - 1; i++) for (const { x, y, z } of [points[0], points[i], points[i + 1]]) {
      surfaces.push(x, y, z);
      surfaceColors.push(color.r, color.g, color.b);
      mask?.surfaces.push(selected);
    }
  }
  function line(guideId: string, from: Position, to: Position, tint: string) {
    if (lines.length / 6 + lofts.lines >= maxModelLines) throw new RangeError("Workflow low model has too many guide lines.");
    color.set(tint);
    lines.push(from.x, from.y, from.z, to.x, to.y, to.z);
    lineColors.push(color.r, color.g, color.b, color.r, color.g, color.b);
    const selected = guideMask(guideId);
    mask?.lines.push(selected, selected);
  }
  function boxSolid(guideId: string, box: PartBox, tint: string) {
    const corners = boxCorners(box);
    boxFaces.forEach((indices, index) => face(guideId, indices.map(i => corners[i]), tint, faceShades[index]));
  }
  function outline(guideId: string, box: PartBox, tint: string) {
    const corners = boxCorners(box);
    for (const [a, b] of boxEdges) line(guideId, corners[a], corners[b], tint);
  }
  const roofRidges = layout.roofRidges ?? [], columnAxes = layout.columnAxes ?? [], stepEdges = layout.stepEdges ?? [];
  const allFeatures = [roofRidges, columnAxes, stepEdges];
  if (allFeatures.reduce((count, lines) => count + lines.length, 0) > maxModelLines) {
    throw new RangeError("Workflow low model has too many layout features.");
  }
  for (const features of allFeatures) for (const { guideId, from, to } of features) {
    if (!guides.has(guideId) || ![from, to].every(point => axes.every(axis => Number.isFinite(point[axis])))) {
      throw new TypeError("Workflow low-model features must contain finite points on a known guide.");
    }
  }
  const ridges = new Map<string, WorkflowRoofLine[]>();
  for (const ridge of roofRidges) appendIndexed(ridges, ridge.guideId, ridge);
  const roofs = layout.guides.filter(guide => guide.kind === "roof").flatMap(guide => guide.boxes.map(bounds => {
    const box = cellFaceBounds(bounds);
    const shape = roofShape(box, guide, layout.eaveY, ridges.get(guide.guideId) ?? []);
    return { guide, box, shape };
  }));
  const pitchedRoofs = roofs.flatMap(({ box, shape }) => shape ? [{ box, base: shape.base }] : []);
  const explicitSteps = new Set(stepEdges.map(edge => edge.guideId));
  for (const guide of layout.guides) {
    if (guide.kind === "roof" || guide.loftProfile) continue;
    const tint = materialColors[guide.kind];
    for (const bounds of guide.boxes) {
      const box = cellFaceBounds(bounds);
      const envelope = guide.kind === "mass" && (parentsWithMass.has(guide.guideId) || guide.parentId === undefined &&
        rootShells.some(shell => containsBox(bounds, shell)));
      if (outlineKinds.has(guide.kind) || envelope) {
        outline(guide.guideId, box, tint);
        continue;
      }
      // A full-width pitched roof supersedes the top of an enclosing body volume.
      if (massKinds.has(guide.kind)) for (const roof of pitchedRoofs) {
        if (roof.base > box.min.y && roof.base < box.max.y && containsBox(roof.box, box, horizontalAxes)) {
          box.max.y = roof.base;
        }
      }
      boxSolid(guide.guideId, box, tint);
      if (stepKinds.has(guide.kind) && !explicitSteps.has(guide.guideId)) {
        const { from, to } = frontTopEdge(box, guide.front ?? layout.front);
        line(guide.guideId, from, to, stepColor);
      }
    }
  }
  for (const { guide, box, shape } of roofs) {
    const { guideId } = guide;
    if (!shape) {
      boxSolid(guideId, box, materialColors.roof);
      continue;
    }
    if (shape.base > box.min.y) boxSolid(guideId, { min: box.min, max: { ...box.max, y: shape.base } }, materialColors.roof);
    shape.faces.forEach((points, index) => face(guideId, points, materialColors.roof, faceShades[index]));
    if (!ridges.get(guideId)?.some(ridge => !ridge.fromGuide)) line(guideId, ...shape.ridge, ridgeColor);
  }
  const explicitColumns = new Set(columnAxes.map(axis => axis.guideId));
  function column({ guideId, from, to }: WorkflowGuideLine, width: number) {
    requirePositiveDimension(width, "Workflow column width must be positive.");
    if (from.x === to.x && from.z === to.z && from.y !== to.y) {
      boxSolid(guideId, { min: { x: from.x - width / 2, y: Math.min(from.y, to.y), z: from.z - width / 2 },
        max: { x: from.x + width / 2, y: Math.max(from.y, to.y), z: from.z + width / 2 } }, "#c5a57e");
    }
    line(guideId, from, to, columnColor);
  }
  for (const { guideId, axis, stride, postWidth, exempt } of layout.bays ?? []) {
    const guide = guides.get(guideId);
    if (!guide || guide.loftProfile || exempt || explicitColumns.has(guideId)) continue;
    requirePositiveDimension(stride, "Workflow bay stride must be positive.");
    const { lateral, normal: across, edge } = frontFrame(guide.front ?? layout.front);
    if (axis !== lateral) continue;
    for (const bounds of guide.boxes) {
      const box = cellFaceBounds(bounds);
      const { min, max } = box;
      const depth = box[edge][across];
      const parts = Math.floor((max[axis] - min[axis] - postWidth) / stride) + 1;
      if (!Number.isSafeInteger(parts) || parts > maxModelLines) throw new RangeError("Workflow low model has too many bay axes.");
      for (let index = 0; index < parts; index++) {
        const from = { ...min, [axis]: min[axis] + postWidth / 2 + index * stride, [across]: depth };
        column({ guideId, from, to: { ...from, y: max.y } }, postWidth);
      }
    }
  }
  for (const axis of columnAxes) column(axis, axis.width ?? 0.75);
  for (const { guideId, from, to } of stepEdges) line(guideId, from, to, stepColor);
  for (const { guideId, from, to, fromGuide } of roofRidges) if (!fromGuide) line(guideId, from, to, ridgeColor);

  const loftWires = new Map<string, WorkflowGuideLine[]>();
  for (const line of layout.loftMeridians?.(lofts.samples) ?? []) {
    const rings = lofts.samples.get(line.guideId);
    if (!rings || (loftWires.get(line.guideId)?.length ?? 0) >= 4 * (rings.length - 1)) {
      throw new RangeError("Workflow loft meridians exceed their ring budget.");
    }
    appendIndexed(loftWires, line.guideId, line);
  }
  const loftModels = [...lofts.samples].map(([guideId, rings]) => {
    const tint = materialColors[guides.get(guideId)!.kind];
    const wire = loftWires.get(guideId) ?? loftOutlineLines(rings).map(({ from, to }) =>
      ({ guideId, from: loftFacePoint(from), to: loftFacePoint(to) }));
    return buildWorkflowLoftMesh(guideId, rings, lofts.sides, tint, wire);
  });
  const mesh = new Mesh(renderGeometry(surfaces, surfaceColors), new MeshBasicMaterial({ vertexColors: true, side: DoubleSide }));
  const features = new LineSegments(renderGeometry(lines, lineColors), new LineBasicMaterial({ vertexColors: true, depthTest: false }));
  features.renderOrder = 1;
  const object = new Group();
  object.add(mesh, features);
  for (const loft of loftModels) object.add(loft.mesh, loft.features);
  function useMask(geometry: BufferGeometry, values: readonly number[]) {
    const colors = geometry.getAttribute("color");
    values.forEach((value, vertex) => colors.setXYZ(vertex, value, value, value));
    colors.needsUpdate = true;
  }
  // The same geometry and depth ordering render white where selected guides are visible and black elsewhere.
  const markMeasuredGuides = mask && (() => {
    useMask(mesh.geometry, mask.surfaces);
    useMask(features.geometry, mask.lines);
    for (const loft of loftModels) loft.mask(Boolean(guideMask(loft.mesh.name)));
  });
  return { object, markMeasuredGuides, dispose() {
    for (const geometry of [mesh.geometry, features.geometry]) geometry.dispose();
    for (const material of [mesh.material, features.material]) material.dispose();
    for (const loft of loftModels) loft.dispose();
  } };
}
