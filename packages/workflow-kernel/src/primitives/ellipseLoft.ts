import type { PartBox, Position } from "../../../core/src/parts.ts";
import type { WorkflowLoftProfile } from "../../../core/src/workflow.ts";
import { axes } from "../../../core/src/workflowGeometry.ts";
import { evaluateLoftSlice, loftHalfWidth, loftPointAt, type EvaluatedLoftSlice } from "../../../core/src/workflowGuideProfiles.ts";
import type { Basis } from "../agentProgramsV2Transform.ts";
import { options, primitiveScan, squared, wall, wallOptions, type Paint, type PrimitiveBudget } from "./common.ts";

// Keep samples at a numeric boundary stable when evaluating rotated sections.
const boundTolerance = 1e-9;
const ellipseTolerance = 1e-12;

function ellipseContains(rx: number, rz: number, x: number, z: number) {
  return rx > 0 && rz > 0 &&
    squared(x / rx) + squared(z / rz) <= 1 + ellipseTolerance;
}

function rasterSection(slice: EvaluatedLoftSlice, y: number, inset: number | undefined, put: ReturnType<Paint>,
  scan: ReturnType<typeof primitiveScan>) {
  const { cx, cz, rx, rz } = slice;
  const { nx: c, nz: s } = loftPointAt(slice, 0);
  const hx = loftHalfWidth(slice, 0), hz = loftHalfWidth(slice, 90);
  scan(cz - hz - boundTolerance, cz + hz + boundTolerance, z => {
    scan(cx - hx - boundTolerance, cx + hx + boundTolerance, x => {
      const dx = x - cx, dz = z - cz;
      const u = dx * c + dz * s, v = dz * c - dx * s;
      if (!ellipseContains(rx, rz, u, v)) return;
      if (inset !== undefined && ellipseContains(rx - inset, rz - inset, u, v)) return;
      put({ x: x + 0, y: y + 0, z: z + 0 });
    });
  });
}

/** Samples cell centers in the profile's own frame at Y face heights. */
export function paintEllipseLoft(profile: WorkflowLoftProfile, state: unknown, input: unknown, paint: Paint, budget: PrimitiveBudget) {
  const opts = options(input, ["axis", "interpolation", ...wallOptions]);
  if (opts.axis !== undefined && opts.axis !== "y" || opts.interpolation !== undefined && opts.interpolation !== "linear") {
    throw new TypeError("Elliptical lofts require the Y axis and linear interpolation.");
  }
  const inset = wall(opts);
  const put = paint(state);
  const scan = primitiveScan(budget);
  const first = profile.slices[0].y, last = profile.slices[profile.slices.length - 1].y;
  scan(first - 0.5, last - 0.5, y => {
    // The canonical evaluator does bounded slice validation and a binary search.
    for (const _ of profile.slices) budget.visit();
    rasterSection(evaluateLoftSlice(profile, y + 0.5), y, inset, put, scan);
  });
}

function peakCosine(first: number, last: number, angle: number) {
  const low = Math.min(first, last) - angle, high = Math.max(first, last) - angle;
  if (Math.ceil(low / 180) <= Math.floor(high / 180)) return 1;
  return Math.max(Math.abs(Math.cos(low * Math.PI / 180)), Math.abs(Math.cos(high * Math.PI / 180)));
}

function spanSupport(slice: EvaluatedLoftSlice, other: EvaluatedLoftSlice, direction: number) {
  const major = Math.max(slice.rx, slice.rz), minor = Math.min(slice.rx, slice.rz);
  if (major === minor) return major;
  const peak = direction - (slice.rx >= slice.rz ? 0 : 90);
  const p = peakCosine(slice.yaw, other.yaw, peak);
  return Math.hypot(major * p, minor * Math.sqrt(1 - p * p));
}

/** Bound each continuous span against world cell faces, including between the raster layers. */
export function assertEllipseEnvelope(profile: WorkflowLoftProfile, box: PartBox, basis: Basis,
  world: (local: Position) => Position, budget: PrimitiveBudget) {
  const sections = profile.slices.map(({ y }) => {
    for (const _ of profile.slices) budget.visit();
    const slice = evaluateLoftSlice(profile, y);
    return { slice, center: world({ x: slice.cx, y: y - 0.5, z: slice.cz }) };
  });
  for (let i = 1; i < sections.length; i++) {
    const from = sections[i - 1], to = sections[i];
    for (const axis of axes) {
      budget.visit();
      const x = basis[0][axis], z = basis[2][axis];
      const projection = Math.min(1, Math.hypot(x, z)), angle = Math.atan2(z, x) * 180 / Math.PI;
      // At a fixed yaw, the support is convex in the interpolated radii. Bound both
      // endpoints over the whole yaw span to also cover the interpolated centers.
      for (const [end, other] of [[from, to], [to, from]]) {
        const half = projection * spanSupport(end.slice, other.slice, angle);
        const center = end.center[axis];
        if (half > Math.min(center - (box.min[axis] - 0.5), box.max[axis] + 0.5 - center)) {
          throw new RangeError("Inline ellipse loft envelope leaves the project bounds.");
        }
      }
    }
  }
}
