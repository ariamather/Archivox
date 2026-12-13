import type { PartBox, Position } from "../../../core/src/parts.ts";
import type { WorkflowLoftProfile } from "../../../core/src/workflow.ts";
import { evaluateLoftSlice, loftHalfWidth, loftPointAt } from "../../../core/src/workflowGuideProfiles.ts";
import { clamp01, epsilon, squared, type PlanarPoint } from "./common.ts";
import { interpolatePolygonRing, polygonLoftSampler, readPolygonLoft } from "./loftPolygonSlices.ts";

type Sample = { inner: boolean; phase: number; depth: number };
type Section = { bounds: PartBox; sample(x: number, z: number): Sample | undefined };
type Visit = () => void;
type UprightPlacement = {
  world(local: Position): Position;
  vector(local: Position): Position;
};

export const cycle = (degrees: number) => (degrees % 360 + 360) % 360;
const degrees = 180 / Math.PI;
const bounds = (y: number, minX: number, maxX: number, minZ: number, maxZ: number): PartBox => ({
  min: { x: Math.ceil(minX - epsilon) + 0, y, z: Math.ceil(minZ - epsilon) + 0 },
  max: { x: Math.floor(maxX + epsilon) + 0, y, z: Math.floor(maxZ + epsilon) + 0 },
});

function ellipseSection(profile: WorkflowLoftProfile, y: number, inset: number, placement?: UprightPlacement): Section {
  const slice = evaluateLoftSlice(profile, y + 0.5);
  const { rx, rz } = slice;
  const { nx: c, nz: s } = loftPointAt(slice, 0);
  const center = { x: slice.cx, y, z: slice.cz };
  const { x: cx, y: worldY, z: cz } = placement?.world(center) ?? center;
  const uAxis = placement?.vector({ x: c, y: 0, z: s }) ?? { x: c, z: s };
  const vAxis = placement?.vector({ x: -s, y: 0, z: c }) ?? { x: -s, z: c };
  const hx = placement ? Math.hypot(rx * uAxis.x, rz * vAxis.x) : loftHalfWidth(slice, 0);
  const hz = placement ? Math.hypot(rx * uAxis.z, rz * vAxis.z) : loftHalfWidth(slice, 90);
  const ix = rx - inset, iz = rz - inset;
  return { bounds: bounds(worldY, cx - hx, cx + hx, cz - hz, cz + hz), sample(x, z) {
    const dx = x - cx, dz = z - cz;
    // Dot with the transformed authored axes to keep phase under a reflection.
    const u = dx * uAxis.x + dz * uAxis.z, v = dz * vAxis.z + dx * vAxis.x;
    const ru = u / rx, rv = v / rz;
    const fraction = Math.hypot(ru, rv);
    if (fraction > 1 + 1e-12) return;
    return { inner: ix > 0 && iz > 0 && squared(u / ix) + squared(v / iz) <= 1 + 1e-12,
      phase: cycle(Math.atan2(rv, ru) * degrees), depth: fraction ? Math.hypot(u, v) * (1 / fraction - 1) : Math.min(rx, rz) };
  } };
}

export function faceEllipseSections(profile: WorkflowLoftProfile, inset: number, visit: Visit, placement?: UprightPlacement): Section[] {
  const sections: Section[] = [];
  const first = Math.ceil(profile.slices[0].y - 0.5), last = Math.floor(profile.slices.at(-1)!.y - 0.5);
  for (let y = first; y <= last; y++) {
    for (const _ of profile.slices) visit();
    sections.push(ellipseSection(profile, y, inset, placement));
  }
  return sections;
}

const determinant = (a: PlanarPoint, b: PlanarPoint, c: PlanarPoint) =>
  (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);

function between(a: PlanarPoint, b: PlanarPoint, p: PlanarPoint) {
  return p.x >= Math.min(a.x, b.x) - epsilon && p.x <= Math.max(a.x, b.x) + epsilon &&
    p.z >= Math.min(a.z, b.z) - epsilon && p.z <= Math.max(a.z, b.z) + epsilon;
}

function edgesMeet(a: PlanarPoint, b: PlanarPoint, c: PlanarPoint, d: PlanarPoint) {
  const [u, v, s, t] = [determinant(a, b, c), determinant(a, b, d), determinant(c, d, a), determinant(c, d, b)];
  return u * v < 0 && s * t < 0 || Math.abs(u) <= epsilon && between(a, b, c) ||
    Math.abs(v) <= epsilon && between(a, b, d) || Math.abs(s) <= epsilon && between(c, d, a) ||
    Math.abs(t) <= epsilon && between(c, d, b);
}

function polygonSection(points: readonly PlanarPoint[], y: number, inset: number, visit: Visit): Section {
  let perimeter = 0, area = 0;
  const edges = points.map((from, i) => {
    visit();
    const to = points[(i + 1) % points.length];
    const dx = to.x - from.x, dz = to.z - from.z, length = Math.hypot(dx, dz);
    const start = perimeter;
    perimeter += length;
    area += determinant(points[0], from, to);
    if (length <= epsilon) throw new RangeError(`Face loft polygon has a collapsed edge at Y=${y}, world (${from.x},${y},${from.z}).`);
    for (let j = 0; j < i - 1; j++) {
      visit();
      if (i === points.length - 1 && j === 0) continue;
      if (edgesMeet(from, to, points[j], points[j + 1])) {
        throw new RangeError(`Face loft polygon crosses itself at Y=${y}, world (${from.x},${y},${from.z}).`);
      }
    }
    const previous = points[(i + points.length - 1) % points.length];
    if (Math.abs(determinant(previous, from, to)) <= epsilon && (previous.x - from.x) * dx + (previous.z - from.z) * dz > 0) {
      throw new RangeError(`Face loft polygon doubles back at Y=${y}, world (${from.x},${y},${from.z}).`);
    }
    return { from, to, dx, dz, length, start };
  });
  if (Math.abs(area) <= epsilon) throw new RangeError(`Face loft has a collapsed polygon at Y=${y}, world (${points[0].x},${y},${points[0].z}).`);
  const xs = points.map(p => p.x), zs = points.map(p => p.z);
  return { bounds: bounds(y, Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)), sample(x, z) {
    let inside = false, distance = Infinity, perimeterAt = 0;
    for (const { from, to, dx, dz, length, start } of edges) {
      visit();
      const px = x - from.x, pz = z - from.z;
      if ((from.z > z) !== (to.z > z) && px < pz * dx / dz) inside = !inside;
      const t = clamp01((px * dx + pz * dz) / squared(length));
      const d = squared(px - t * dx) + squared(pz - t * dz);
      if (d < distance - epsilon) { distance = d; perimeterAt = start + t * length; }
    }
    if (!inside && distance > squared(epsilon)) return;
    return { inner: distance + epsilon >= squared(inset), phase: cycle(360 * perimeterAt / perimeter), depth: Math.sqrt(distance) };
  } };
}

export function facePolygonSections(input: unknown, style: unknown, inset: number,
  world: (local: Position) => Position, visit: Visit): Section[] {
  if (style !== "linear" && style !== "smooth") throw new TypeError("Loft interpolation must be linear or smooth.");
  const { first, last, spans } = readPolygonLoft(input, true, visit);
  const sample = polygonLoftSampler(spans, style);
  const layers: ReturnType<typeof sample>[] = [];
  let sectionEdges = 0;
  for (let y = first; y <= last; y++) {
    visit();
    const layer = sample(y);
    layers.push(layer);
    sectionEdges += layer.from.length;
  }
  if (sectionEdges > 16_384) throw new RangeError(`Face loft needs ${sectionEdges} polygon section edges; the limit is 16384.`);
  return layers.map(layer => {
    const points = interpolatePolygonRing(layer, visit).map(point => world({ ...point, y: layer.y }));
    return polygonSection(points, points[0].y, inset, visit);
  });
}

export type LoftShellSection = Section;
