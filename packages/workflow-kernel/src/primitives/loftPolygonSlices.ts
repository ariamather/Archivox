import { clamp01, coordinate, epsilon, list, maxControls, mix, nearest, object, pointXZ, type PlanarPoint } from "./common.ts";

type Visit = () => void;
type Ring = { points: PlanarPoint[]; winding: number };
type Slice = Ring & { y: number };
type RingPair = { from: PlanarPoint[]; to: PlanarPoint[] };
type Span = { from: Slice; to: Slice; correspondence?: RingPair };
type Layer = RingPair & { y: number; t: number };
type Knot = { at: number; point: PlanarPoint };

const maxVertices = 128;
const sameXZ = (a: PlanarPoint, b: PlanarPoint) => a.x === b.x && a.z === b.z;

function readRing(input: unknown, visit?: Visit): Ring {
  const points = list(input, "A polygon profile", 3, maxVertices + 1).map(value => {
    visit?.();
    return pointXZ(value);
  });
  if (points.length > 3 && sameXZ(points[0], points[points.length - 1])) points.pop();
  if (points.length > maxVertices) throw new RangeError(`A polygon profile supports ${maxVertices} vertices.`);
  let area = 0;
  for (const [i, a] of points.entries()) {
    const b = points[(i + 1) % points.length];
    if (sameXZ(a, b)) throw new RangeError("A polygon profile cannot have duplicate adjacent vertices.");
    area += (a.x - points[0].x) * (b.z - points[0].z) - (b.x - points[0].x) * (a.z - points[0].z);
  }
  if (Math.abs(area) <= epsilon) throw new RangeError("A polygon profile needs a nonzero area.");
  return { points, winding: Math.sign(area) };
}

export function polygonProfile(input: unknown): PlanarPoint[] {
  return readRing(input).points;
}

function perimeterKnots(points: PlanarPoint[], visit: Visit): Knot[] {
  let length = 0;
  const knots = points.map((point, i) => {
    visit();
    const next = points[(i + 1) % points.length];
    const at = length;
    length += Math.hypot(next.x - point.x, next.z - point.z);
    return { at, point };
  });
  for (const knot of knots) {
    visit();
    knot.at /= length;
  }
  return knots;
}

function mixPoint(a: PlanarPoint, b: PlanarPoint, t: number): PlanarPoint {
  return { x: mix(a.x, b.x, t), z: mix(a.z, b.z, t) };
}

function samplePerimeter(knots: Knot[], next: number, at: number): PlanarPoint {
  const from = knots[next - 1], to = knots[next] ?? { at: 1, point: knots[0].point };
  if (at === from.at) return from.point;
  return mixPoint(from.point, to.point, (at - from.at) / (to.at - from.at));
}

function knotsMatch(left: Knot[], a: number, right: Knot[], b: number, tolerance: number): boolean {
  const from = left[a], to = right[b];
  if (!from || !to) return false;
  // Never pair across a neighboring knot, even when it lies within the roundoff tolerance.
  return from.at === to.at || Math.abs(from.at - to.at) <= tolerance * Math.min(from.at, to.at) &&
    (left[a + 1]?.at ?? 1) > to.at && (right[b + 1]?.at ?? 1) > from.at;
}

function correspond(from: PlanarPoint[], to: PlanarPoint[], visit: Visit): RingPair {
  const left = perimeterKnots(from, visit), right = perimeterKnots(to, visit);
  // The relative error from accumulating perimeter lengths grows with the number of edges.
  const tolerance = Number.EPSILON * (left.length + right.length);
  const paired: RingPair = { from: [], to: [] };
  let a = 0, b = 0;
  while (a < left.length || b < right.length) {
    visit();
    if (knotsMatch(left, a, right, b, tolerance)) {
      paired.from.push(left[a++].point);
      paired.to.push(right[b++].point);
      continue;
    }
    const leftAt = left[a]?.at ?? Infinity, rightAt = right[b]?.at ?? Infinity;
    const at = Math.min(leftAt, rightAt);
    if (leftAt < rightAt) a++;
    else b++;
    paired.from.push(samplePerimeter(left, a, at));
    paired.to.push(samplePerimeter(right, b, at));
  }
  return paired;
}

export function readPolygonLoft(input: unknown, requireWinding: boolean, visit: Visit) {
  const slices = list(input, "A loft", 2, maxControls).map(value => {
    visit();
    const slice = object(value);
    return { y: coordinate(slice.y), ...readRing(slice.pointsXZ ?? slice.points, visit) };
  });
  const spans: Span[] = [];
  for (let i = 1; i < slices.length; i++) {
    visit();
    const from = slices[i - 1], to = slices[i];
    if (from.y >= to.y) throw new RangeError("Loft slice Y coordinates must be strictly increasing.");
    const unequal = from.points.length !== to.points.length;
    if ((requireWinding || unequal) && from.winding !== to.winding) throw new RangeError("Loft slices need matching winding.");
    spans.push({ from, to, correspondence: unequal ? correspond(from.points, to.points, visit) : undefined });
  }
  return { first: nearest(slices[0].y), last: nearest(slices.at(-1)!.y), spans };
}

/** Sample nondecreasing raster heights, using the authored outline at a subdivided span's endpoints. */
export function polygonLoftSampler(spans: Span[], style: "linear" | "smooth") {
  let i = 0;
  return (y: number): Layer => {
    while (i < spans.length - 1 && y > spans[i].to.y) i++;
    const { from, to, correspondence } = spans[i];
    const ratio = clamp01((y - from.y) / (to.y - from.y));
    const t = style === "smooth" ? ratio * ratio * (3 - 2 * ratio) : ratio;
    if (!correspondence) return { y, t, from: from.points, to: to.points };
    if (ratio === 0) return { y, t, from: from.points, to: from.points };
    if (ratio === 1) return { y, t, from: to.points, to: to.points };
    return { y, t, ...correspondence };
  };
}

export function interpolatePolygonRing({ from, to, t }: Layer, visit: Visit): PlanarPoint[] {
  return from.map((point, i) => {
    visit();
    return mixPoint(point, to[i], t);
  });
}
