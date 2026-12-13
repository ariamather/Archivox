import { choice, containsBox, covers, finite, invalid, list, lowerBound, ownData, record, type Extents } from "./workflowGeometry.ts";
import type { PartBox, Position } from "./parts.ts";
import type { WorkflowLoftProfile, WorkflowLoftSlice } from "./workflow.ts";

export type LoftCenter = Readonly<{ x: number; z: number }>;
export type EvaluatedLoftSlice = Required<WorkflowLoftSlice>;
export type LoftProfileBudget = (slices: number, work: number) => void;

const radians = Math.PI / 180;
const maxSlices = 64;
const maxYaw = 1440;
// Keep integer box faces and horizontal half-cell boundaries representable.
const maxCoordinate = 2 ** 51;
export const loftMeridianAngles = [0, 90, 180, 270] as const;

export function loftProfileBudget(path: string, maxSliceCount: number, maxWork: number): LoftProfileBudget {
  let slices = 0, work = 0;
  return (moreSlices, moreWork) => {
    slices += moreSlices;
    work += moreWork;
    if (slices > maxSliceCount || work > maxWork) invalid(path, "loft profile budget exceeded");
  };
}

/** Budgets normalized copies as well as geometric validation across the retained history. */
export const loftHistoryBudget = () => loftProfileBudget("workflow history", 262_144, 8_000_000);

export function loftBoxCenter(boxes: readonly PartBox[]): LoftCenter {
  const midpoint = (axis: "x" | "z") => {
    const min = Math.min(...boxes.map(box => box.min[axis]));
    return min + (Math.max(...boxes.map(box => box.max[axis])) - min) / 2;
  };
  return { x: midpoint("x"), z: midpoint("z") };
}

function resolve({ y, cx, cz, rx, rz, yaw }: WorkflowLoftSlice, center: LoftCenter): EvaluatedLoftSlice {
  return { y, cx: cx ?? center.x, cz: cz ?? center.z, rx, rz, yaw: yaw ?? 0 };
}

function interpolate(a: EvaluatedLoftSlice, b: EvaluatedLoftSlice, y: number): EvaluatedLoftSlice {
  if (y <= a.y) return a;
  if (y >= b.y) return b;
  const t = (y - a.y) / (b.y - a.y);
  const mix = (key: "cx" | "cz" | "rx" | "rz" | "yaw") => a[key] + (b[key] - a[key]) * t;
  return { y, cx: mix("cx"), cz: mix("cz"), rx: mix("rx"), rz: mix("rz"), yaw: mix("yaw") };
}

/** Linear parameters, with finite heights outside the profile clamped to its end slice. */
export function evaluateLoftSlice(profile: WorkflowLoftProfile, y: number, fallbackCenter?: LoftCenter): EvaluatedLoftSlice {
  y = finite(y, "loft sample height");
  const center = profile.center ?? fallbackCenter;
  if (!center && profile.slices.some(slice => slice.cx === undefined || slice.cz === undefined)) {
    invalid("loft profile", "a fallback center is required for unresolved slices");
  }
  const at = (index: number) => resolve(profile.slices[index], center!);
  const next = lowerBound(profile.slices, slice => slice.y >= y);
  if (next === 0) return at(0);
  if (next === profile.slices.length) return at(next - 1);
  return interpolate(at(next - 1), at(next), y);
}

function sinCos(degrees: number): readonly [sin: number, cos: number] {
  const reduced = degrees % 360;
  const wrapped = reduced < 0 ? reduced + 360 : reduced;
  switch (wrapped) {
    case 0: return [0, 1];
    case 90: return [1, 0];
    case 180: return [0, -1];
    case 270: return [-1, 0];
    default: return [Math.sin(wrapped * radians), Math.cos(wrapped * radians)];
  }
}

/** Angle zero is the rotated +X axis. Positive yaw turns +X toward +Z. */
export function loftPointAt(slice: EvaluatedLoftSlice, angleDeg: number): Position & { nx: number; nz: number } {
  const [sin, cos] = sinCos(finite(angleDeg, "loft point angle"));
  const [s, c] = sinCos(slice.yaw);
  const x = slice.rx * cos, z = slice.rz * sin;
  const scale = Math.min(slice.rx, slice.rz);
  const u = sin === 0 ? cos : cos * (scale / slice.rx);
  const v = cos === 0 ? sin : sin * (scale / slice.rz);
  const length = Math.hypot(u, v);
  const nx = u / length, nz = v / length;
  return { x: slice.cx + x * c - z * s, y: slice.y, z: slice.cz + x * s + z * c,
    nx: nx * c - nz * s, nz: nx * s + nz * c };
}

/** The horizontal support half-width in an arbitrary world direction (unit angle in degrees). */
export function loftHalfWidth(slice: EvaluatedLoftSlice, directionDeg: number): number {
  const [s, c] = sinCos(finite(directionDeg, "loft support direction") % 360 - slice.yaw);
  return Math.hypot(slice.rx * c, slice.rz * s);
}

/** Render space has its origin on a horizontal cell face. Vertical profile heights are already face heights. */
export const loftFacePoint = ({ x, y, z }: Position): Position => ({ x: x + 0.5, y, z: z + 0.5 });

function chordError(a: EvaluatedLoftSlice, b: EvaluatedLoftSlice, section: EvaluatedLoftSlice) {
  const t = (section.y - a.y) / (b.y - a.y);
  return Math.max(...loftMeridianAngles.map(angle => {
    const first = loftPointAt(a, angle), last = loftPointAt(b, angle), sample = loftPointAt(section, angle);
    return Math.hypot(sample.x - (first.x + (last.x - first.x) * t), sample.z - (first.z + (last.z - first.z) * t));
  }));
}

function splitLoftSpan(a: EvaluatedLoftSlice, b: EvaluatedLoftSlice, keys: readonly EvaluatedLoftSlice[]) {
  const inside = keys.filter(key => a.y < key.y && key.y < b.y);
  const span = [a, ...inside, b];
  let error = 0, split: EvaluatedLoftSlice | undefined;
  function consider(section: EvaluatedLoftSlice, estimate: number) {
    if (a.y < section.y && section.y < b.y && estimate > error) {
      error = estimate;
      split = section;
    }
  }
  for (const key of inside) consider(key, chordError(a, b, key));
  for (let index = 1; index < span.length; index++) {
    const start = span[index - 1], end = span[index];
    const mid = interpolate(start, end, start.y + (end.y - start.y) / 2);
    const turn = Math.abs(end.yaw - start.yaw) * radians;
    const radius = Math.max(start.rx, start.rz, end.rx, end.rz);
    // The rotation term detects even whole turns whose midpoint and endpoints coincide.
    const rotation = radius * turn ** 2 / 8;
    consider(mid, Math.max(rotation, chordError(a, b, mid)));
  }
  return { a, b, error, split };
}

/** Deterministic error-prioritized rings, always including both ends. Ring count is a caller budget. */
export function sampleLoftProfile(profile: WorkflowLoftProfile, ringLimit: number, fallbackCenter?: LoftCenter): EvaluatedLoftSlice[] {
  if (!Number.isInteger(ringLimit) || ringLimit < 2 || ringLimit > 128) invalid("loft rings", "expected a budget of 2–128 rings");
  const keys = profile.slices.map(({ y }) => evaluateLoftSlice(profile, y, fallbackCenter));
  const spans = [splitLoftSpan(keys[0], keys[keys.length - 1], keys)];
  while (spans.length + 1 < ringLimit) {
    let largest = 0;
    for (let i = 1; i < spans.length; i++) if (spans[i].error > spans[largest].error) largest = i;
    const { a, b, split, error } = spans[largest];
    if (!split || error <= 1 / 64) break;
    spans.splice(largest, 1, splitLoftSpan(a, split, keys), splitLoftSpan(split, b, keys));
  }
  return [spans[0].a, ...spans.map(span => span.b)];
}

/** Four guide-local meridians, in the same coordinates as the input slices. */
export function loftOutlineLines(samples: readonly EvaluatedLoftSlice[]): { from: Position; to: Position }[] {
  const lines: { from: Position; to: Position }[] = [];
  for (const angle of loftMeridianAngles) {
    const points = samples.map(slice => loftPointAt(slice, angle));
    for (let index = 1; index < points.length; index++) {
      const { x, y, z } = points[index - 1];
      const to = points[index];
      lines.push({ from: { x, y, z }, to: { x: to.x, y: to.y, z: to.z } });
    }
  }
  return lines;
}

function peakProjection(start: number, end: number, peak: number): number {
  if (Math.ceil((start - peak) / 180) <= Math.floor((end - peak) / 180)) return 1;
  return Math.max(Math.abs(sinCos(start - peak)[1]), Math.abs(sinCos(end - peak)[1]));
}

function firstOverlappingCell(center: number, half: number) {
  const floor = Math.floor(center);
  const cell = center > floor + 0.5 ? floor + 1 : floor;
  return cell - Math.max(0, Math.ceil(half - (center - (cell - 0.5))));
}

function lastOverlappingCell(center: number, half: number) {
  const floor = Math.floor(center);
  const cell = center >= floor + 0.5 ? floor + 1 : floor;
  return cell + Math.max(0, Math.ceil(half - (cell + 0.5 - center)));
}

function segmentEnvelope(a: EvaluatedLoftSlice, b: EvaluatedLoftSlice, layer: number): PartBox {
  const rx = Math.max(a.rx, b.rx), rz = Math.max(a.rz, b.rz);
  const major = Math.max(rx, rz), minor = Math.min(rx, rz);
  const start = Math.min(a.yaw, b.yaw), end = Math.max(a.yaw, b.yaw);
  const peakX = rx >= rz ? 0 : 90;
  const radius = (peak: number) => {
    const p = peakProjection(start, end, peak);
    return major === minor || p === 1 ? major : Math.hypot(major * p, minor * Math.sqrt(1 - p * p));
  };
  const hx = radius(peakX), hz = radius(90 - peakX);
  // Compare radius against distances to faces before adding it to the world coordinate.
  // Exact tangency is allowed and any positive-width overlap requires coverage.
  return { min: { x: firstOverlappingCell(Math.min(a.cx, b.cx), hx), y: layer, z: firstOverlappingCell(Math.min(a.cz, b.cz), hz) },
    max: { x: lastOverlappingCell(Math.max(a.cx, b.cx), hx), y: layer, z: lastOverlappingCell(Math.max(a.cz, b.cz), hz) } };
}

function checkCoverage(slices: readonly EvaluatedLoftSlice[], boxes: readonly PartBox[], path: string, reserve: LoftProfileBudget) {
  // The active box union is constant between these face heights, even for a history with no size.
  const breaks = [...new Set(boxes.flatMap(({ min, max }) => [min.y, max.y + 1]))].sort((a, b) => a - b);
  for (let index = 1; index < slices.length; index++) {
    const a = slices[index - 1], b = slices[index];
    const heights = [a.y, ...breaks.filter(y => a.y < y && y < b.y), b.y];
    reserve(0, breaks.length + heights.length * boxes.length);
    for (let cut = 1; cut < heights.length; cut++) {
      const from = heights[cut - 1], to = heights[cut];
      const active = boxes.filter(box => box.min.y <= from && to <= box.max.y + 1);
      const target = segmentEnvelope(interpolate(a, b, from), interpolate(a, b, to), Math.floor(from));
      if (active.some(box => containsBox(box, target))) continue;
      reserve(0, active.length ** 2);
      if (!covers(target, active)) invalid(path, "loft envelope leaves the guide box union");
    }
  }
}

type LoftControlLimits = {
  minCenter: number;
  maxCenter: LoftCenter;
  minY: number;
  maxY: number;
  maxRadius: number;
};

function sliceCenter(slice: Record<string, unknown>, center: LoftCenter | undefined, axis: "x" | "z", at: string) {
  const key = `c${axis}`;
  if (Object.hasOwn(slice, key)) return slice[key];
  if (!center) invalid(at, "inline ellipse lofts require a center or centers in every slice");
  return center[axis];
}

function readEllipseControls(input: unknown, path: string, limits: LoftControlLimits,
  reserve: LoftProfileBudget, fallback?: () => LoftCenter) {
  const value = record(input, path, ["kind", "center", "interpolation", "slices"]);
  const kind = choice(value.kind, `${path}.kind`, ["ellipse"]);
  const interpolation = Object.hasOwn(value, "interpolation")
    ? choice(value.interpolation, `${path}.interpolation`, ["linear"]) : "linear";
  const raw = list(value.slices, `${path}.slices`, maxSlices, 2);
  if (Reflect.ownKeys(raw).length !== raw.length + 1) invalid(`${path}.slices`, "expected a dense slice array");
  reserve(raw.length, 0);
  const readCenter = (input: unknown, at: string, axis: "x" | "z") =>
    finite(input, at, limits.minCenter, limits.maxCenter[axis]);
  let center = fallback?.();
  if (Object.hasOwn(value, "center")) {
    const at = `${path}.center`;
    const point = record(value.center, at, ["x", "z"]);
    center = { x: readCenter(point.x, `${at}.x`, "x"), z: readCenter(point.z, `${at}.z`, "z") };
  }
  const radius = (input: unknown, at: string) => {
    const result = finite(input, at, 0, limits.maxRadius);
    if (result === 0) invalid(at, "expected a positive radius");
    return result;
  };
  let previous = -Infinity;
  const slices = Array.from({ length: raw.length }, (_, index): EvaluatedLoftSlice => {
    const at = `${path}.slices[${index}]`;
    const slice = record(ownData(raw, index, at, "expected a data slice"), at, ["y", "cx", "cz", "rx", "rz", "yaw"]);
    const y = finite(slice.y, `${at}.y`, limits.minY, limits.maxY);
    if (y <= previous) invalid(`${at}.y`, "heights must be strictly increasing");
    previous = y;
    const cx = readCenter(sliceCenter(slice, center, "x", at), `${at}.cx`, "x");
    const cz = readCenter(sliceCenter(slice, center, "z", at), `${at}.cz`, "z");
    return { y, cx, cz, rx: radius(slice.rx, `${at}.rx`), rz: radius(slice.rz, `${at}.rz`),
      yaw: Object.hasOwn(slice, "yaw") ? finite(slice.yaw, `${at}.yaw`, -maxYaw, maxYaw) : 0 };
  });
  return { kind, interpolation, slices };
}

/** Strict reader for validated guide boxes. Returned slices always carry resolved, independent values. */
export function readLoftProfile(input: unknown, path: string, extents: Extents, boxes: readonly PartBox[],
  reserveLayout?: LoftProfileBudget): WorkflowLoftProfile {
  const reserveGuide = loftProfileBudget(path, maxSlices, 600_000);
  const reserve: LoftProfileBudget = (slices, work) => {
    reserveGuide(slices, work);
    reserveLayout?.(slices, work);
  };
  const profile = readEllipseControls(input, path, {
    minCenter: -0.5,
    maxCenter: { x: Math.min(extents.x - 0.5, maxCoordinate), z: Math.min(extents.z - 0.5, maxCoordinate) },
    minY: 0,
    maxY: Math.min(extents.y, maxCoordinate),
    maxRadius: Math.min(Math.max(extents.x, extents.z) / 2, maxCoordinate / 2),
  }, reserve, () => loftBoxCenter(boxes));
  checkCoverage(profile.slices, boxes, path, reserve);
  return profile;
}

/** Read signed inline controls before the caller projects and checks a world envelope. */
export function readLocalLoftProfile(input: unknown, path: string, axisLimit: number, reserve: LoftProfileBudget) {
  return readEllipseControls(input, path, {
    minCenter: -2 * axisLimit, maxCenter: { x: 2 * axisLimit, z: 2 * axisLimit },
    minY: -2 * axisLimit, maxY: 2 * axisLimit, maxRadius: axisLimit,
  }, reserve);
}
