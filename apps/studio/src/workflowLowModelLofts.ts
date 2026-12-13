import { BufferGeometry, Color, DoubleSide, Float32BufferAttribute, LineBasicMaterial, LineSegments, Mesh, MeshBasicMaterial } from "three";
import { loftBoxCenter, loftFacePoint, loftPointAt, sampleLoftProfile,
  type EvaluatedLoftSlice } from "../../../packages/core/src/workflowGuideProfiles.ts";
import type { WorkflowGuide } from "../../../packages/core/src/workflow.ts";
import type { Position } from "../../../packages/core/src/parts.ts";

export const maxModelTriangles = 65_536;
export const maxModelLines = 8192;
export const maxLoftRings = 1536;
const maxLoftTriangles = 49_152;
const maxLoftLines = 7168;
const maxSides = 24;
const meridians = 4;

export type WorkflowLoftModelPlan = {
  samples: ReadonlyMap<string, readonly EvaluatedLoftSlice[]>;
  sides: number;
  triangles: number;
  lines: number;
};

/** Preflight shared ring/edge/triangle budgets before producing model vertices, colors or masks. */
export function planWorkflowLowModelLofts(guides: readonly WorkflowGuide[]): WorkflowLoftModelPlan {
  const profiled = guides.filter(guide => guide.loftProfile);
  const count = profiled.length;
  const samples = new Map<string, EvaluatedLoftSlice[]>();
  if (!count) return { samples, sides: 0, triangles: 0, lines: 0 };
  const sides = Math.min(maxSides, 4 * Math.floor((maxLoftLines / count - meridians) / 8));
  const ringLimit = Math.min(128, Math.floor(maxLoftRings / count), Math.floor(maxLoftTriangles / (2 * sides * count)),
    1 + Math.floor((maxLoftLines / count - 2 * sides) / meridians));
  if (sides < 8 || ringLimit < 2) throw new RangeError("Workflow low model has too many loft profiles.");
  let triangles = 0, lines = 0;
  for (const { guideId, boxes, loftProfile } of profiled) {
    const rings = sampleLoftProfile(loftProfile!, ringLimit, loftBoxCenter(boxes));
    samples.set(guideId, rings);
    triangles += 2 * sides * (rings.length - 1) + 2 * (sides - 2);
    lines += 2 * sides + meridians * (rings.length - 1);
  }
  return { samples, sides, triangles, lines };
}

export function buildWorkflowLoftMesh(guideId: string, rings: readonly EvaluatedLoftSlice[], sides: number, tint: string,
  meridianLines: readonly { from: Position; to: Position }[]) {
  const positions: number[] = [], colors: number[] = [], indices: number[] = [], wire: number[] = [];
  const edgePoint = (vertex: number) => {
    const index = vertex * 3;
    wire.push(positions[index], positions[index + 1], positions[index + 2]);
  };
  const color = new Color();
  const last = (rings.length - 1) * sides;
  for (const ring of rings) for (let side = 0; side < sides; side++) {
    const point = loftPointAt(ring, side * 360 / sides);
    const { x, y, z } = loftFacePoint(point);
    positions.push(x, y, z);
    color.set(tint).multiplyScalar(0.78 + 0.17 * (point.nx - point.nz));
    colors.push(color.r, color.g, color.b);
  }
  for (let row = 0; row < last; row += sides) for (let side = 0; side < sides; side++) {
    const a = row + side, b = row + (side + 1) % sides, c = a + sides, d = b + sides;
    indices.push(a, c, b, b, c, d);
  }
  for (let side = 1; side < sides - 1; side++) indices.push(0, side, side + 1, last, last + side + 1, last + side);
  for (const row of [0, last]) for (let side = 0; side < sides; side++) {
    edgePoint(row + side);
    edgePoint(row + (side + 1) % sides);
  }
  for (const { from, to } of meridianLines) wire.push(from.x, from.y, from.z, to.x, to.y, to.z);

  const surface = new BufferGeometry();
  surface.setAttribute("position", new Float32BufferAttribute(positions, 3));
  surface.setAttribute("color", new Float32BufferAttribute(colors, 3));
  surface.setIndex(indices);
  const outline = new BufferGeometry();
  outline.setAttribute("position", new Float32BufferAttribute(wire, 3));
  const mesh = new Mesh(surface, new MeshBasicMaterial({ vertexColors: true, side: DoubleSide }));
  const features = new LineSegments(outline, new LineBasicMaterial({ color: "#235578", depthTest: false }));
  mesh.name = guideId;
  features.name = guideId;
  features.renderOrder = 1;
  return { mesh, features, mask(selected: boolean) {
    mesh.material.vertexColors = false;
    mesh.material.color.set(selected ? 0xffffff : 0);
    mesh.material.needsUpdate = true;
    features.material.color.copy(mesh.material.color);
  }, dispose() {
    surface.dispose();
    outline.dispose();
    mesh.material.dispose();
    features.material.dispose();
  } };
}
