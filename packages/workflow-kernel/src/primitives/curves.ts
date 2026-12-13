import type { Position } from "../../../core/src/parts.ts";
import { programLimits } from "../agentProgramsModel.ts";
import { buildAxes } from "../buildInspection.ts";
import {
  axisLimit, clamp01, epsilon, integer, length, lerp, list, maxControls, mix, nearest, number, options, point, point3,
  squared, wall, wallOptions, type Options, type Paint, type PrimitiveBudget, type PrimitiveScan,
} from "./common.ts";

type Sample = (t: number) => Position;

const maxSteps = 16_384;

// Authored coordinates are at most two axes from zero, and both a curve's excursion and its radius add at most one axis.
const sweptOrigin = 4 * axisLimit + 2;
const sweptWidth = 2 * sweptOrigin + 1;

function sweepKey({ x, y, z }: Position): number {
  return x + sweptOrigin + sweptWidth * (z + sweptOrigin + sweptWidth * (y + sweptOrigin));
}

function sweepPosition(key: number): Position {
  const row = Math.floor(key / sweptWidth);
  return { x: key % sweptWidth - sweptOrigin, y: Math.floor(row / sweptWidth) - sweptOrigin, z: row % sweptWidth - sweptOrigin };
}

const archStyles = new Map<unknown, string>([
  ["parabolic", "parabolic"], ["pointed", "pointed"], ["gothic", "pointed"],
  ["elliptical", "elliptical"], ["round", "elliptical"], ["semicircle", "elliptical"],
  ["circular", "circular"], ["segmental", "circular"],
]);

/** Preserve the authored anchors exactly, independent of floating-point curve evaluation. */
function anchored(from: Position, to: Position, interior: Sample): Sample {
  return t => {
    if (t === 0) return from;
    if (t === 1) return to;
    return interior(t);
  };
}

const sweepOptions = ["radius", "thickness", "steps", ...wallOptions];

function sweepSettings(options: Options) {
  const { radius, thickness, steps } = options;
  if (radius !== undefined && thickness !== undefined) throw new TypeError("Choose radius or thickness for a voxel sweep.");
  return {
    radius: radius !== undefined ? number(radius, "radius", 0, axisLimit) : thickness !== undefined ? length(thickness, "thickness") / 2 : 0,
    steps: steps === undefined ? undefined : integer(steps, "steps", maxSteps),
    wallThickness: wall(options),
  };
}

export function curvePrimitives(paint: Paint, budget: PrimitiveBudget, scan: PrimitiveScan) {
  function capsule(from: Position, to: Position, radius: number, visit: (position: Position, distanceSquared: number) => void): void {
    const delta = { x: to.x - from.x, y: to.y - from.y, z: to.z - from.z };
    const main = buildAxes.reduce((a, b) => Math.abs(delta[a]) >= Math.abs(delta[b]) ? a : b);
    const [u, v] = buildAxes.filter(axis => axis !== main);
    const projected = delta[main];
    const norm = squared(delta.x) + squared(delta.y) + squared(delta.z);
    const outer = radius * radius + epsilon;
    const cell = { x: 0, y: 0, z: 0 };
    // Restrict each slice to the part of the segment within radius of that slice.
    scan(Math.min(from[main], to[main]) - radius, Math.max(from[main], to[main]) + radius, n => {
      cell[main] = n;
      const center = projected ? (n - from[main]) / projected : 0;
      const spread = projected ? radius / Math.abs(projected) : 1;
      const start = clamp01(center - spread), end = clamp01(center + spread);
      const u0 = from[u] + delta[u] * start, u1 = from[u] + delta[u] * end;
      const v0 = from[v] + delta[v] * start, v1 = from[v] + delta[v] * end;
      const uMin = Math.ceil(Math.min(u0, u1) - radius), uMax = Math.floor(Math.max(u0, u1) + radius);
      const vMin = Math.ceil(Math.min(v0, v1) - radius), vMax = Math.floor(Math.max(v0, v1) + radius);
      for (let j = vMin; j <= vMax; j++) scan(uMin, uMax, i => {
        cell[u] = i;
        cell[v] = j;
        const x = cell.x - from.x, y = cell.y - from.y, z = cell.z - from.z;
        const t = norm ? clamp01((x * delta.x + y * delta.y + z * delta.z) / norm) : 0;
        const distance = squared(x - t * delta.x) + squared(y - t * delta.y) + squared(z - t * delta.z);
        if (distance <= outer) visit(cell, distance);
      });
    });
  }

  function sweep(state: unknown, settings: ReturnType<typeof sweepSettings>, sample: Sample, speed: number, straight = false): void {
    const { radius, wallThickness } = settings;
    const steps = straight ? 1 : settings.steps ?? Math.max(1, Math.ceil(speed));
    if (steps > maxSteps) throw new RangeError(`A voxel curve supports at most ${maxSteps} steps.`);
    budget.check();
    const put = paint(state);
    const innerRadius = wallThickness === undefined ? 0 : radius - wallThickness;
    // Inner capsules from adjacent segments must remove their cells from the entire sweep.
    const shell = innerRadius > 0 ? new Map<number, boolean>() : undefined;
    const seen = new Set<number>();
    function solid(position: Position): void {
      const key = sweepKey(position);
      if (seen.has(key)) return;
      seen.add(key);
      put(position);
    }
    function hollow(position: Position, distance: number): void {
      if (!shell) return;
      const key = sweepKey(position);
      if (distance <= squared(innerRadius) + epsilon) shell.set(key, false);
      else if (!shell.has(key)) shell.set(key, true);
      if (shell.size > programLimits.maxWrites) throw new RangeError("A hollow voxel sweep covers too many cells.");
    }
    let from = sample(0);
    scan(1, steps, i => {
      const to = sample(i / steps);
      if (radius > 0) capsule(from, to, radius, shell ? hollow : solid);
      if (!shell) {
        // Keep a connected centerline, including sub-voxel radii and coarse curve samples.
        const count = Math.max(1, Math.ceil(Math.max(...buildAxes.map(axis => Math.abs(to[axis] - from[axis])))));
        scan(0, count, j => {
          const { x, y, z } = lerp(from, to, j / count);
          solid({ x: nearest(x), y: nearest(y), z: nearest(z) });
        });
      }
      from = to;
    });
    if (shell) for (const [key, keep] of shell) {
      budget.visit();
      if (keep) put(sweepPosition(key));
    }
  }

  function line(x1: unknown, y1: unknown, z1: unknown, x2: unknown, y2: unknown, z2: unknown, state: unknown, input?: unknown): void {
    const from = point(x1, y1, z1), to = point(x2, y2, z2);
    sweep(state, sweepSettings(options(input, sweepOptions)), t => lerp(from, to, t), 0, true);
  }

  function bezier(inputPoints: unknown, state: unknown, input?: unknown): void {
    const points = list(inputPoints, "A Bézier curve", 2, maxControls).map(point3);
    const speed = (points.length - 1) * Math.max(...points.slice(1).map((p, i) =>
      Math.hypot(p.x - points[i].x, p.y - points[i].y, p.z - points[i].z)));
    const work = points.map(p => ({ ...p }));
    sweep(state, sweepSettings(options(input, sweepOptions)), anchored(points[0], points[points.length - 1], t => {
      for (const [i, p] of points.entries()) Object.assign(work[i], p);
      for (let remaining = work.length - 1; remaining > 0; remaining--) {
        budget.visit();
        for (let i = 0; i < remaining; i++) {
          const a = work[i], b = work[i + 1];
          a.x = mix(a.x, b.x, t);
          a.y = mix(a.y, b.y, t);
          a.z = mix(a.z, b.z, t);
        }
      }
      return { ...work[0] };
    }), speed);
  }

  function catenary(start: unknown, end: unknown, drop: unknown, state: unknown, input?: unknown): void {
    const from = point3(start), to = point3(end);
    const sag = number(drop, "sag", -axisLimit, axisLimit);
    const settings = sweepSettings(options(input, sweepOptions));
    if (!sag) return sweep(state, settings, t => lerp(from, to, t), 0, true);
    const span = Math.hypot(to.x - from.x, to.z - from.z);
    if (span < epsilon) throw new RangeError("A sagging catenary needs horizontal separation between its anchors.");
    const dy = to.y - from.y;
    const magnitude = Math.abs(sag);
    // Solve for u = span / (2a), using the vertical distance to the chord at its midpoint.
    let low = 0, high = 64;
    for (let i = 0; i < 60; i++) {
      budget.visit();
      const u = (low + high) / 2;
      const depth = Math.hypot(span * Math.sinh(u) / (2 * u), dy / 2) * Math.tanh(u / 2);
      if (depth < magnitude) low = u;
      else high = u;
    }
    const u = (low + high) / 2;
    const speed = Math.hypot(span, Math.abs(dy) * u / Math.tanh(u) + 2 * magnitude * u / Math.tanh(u / 2));
    sweep(state, settings, anchored(from, to, t => {
      const p = lerp(from, to, t);
      const v = (2 * t - 1) * u;
      p.y = (from.y + to.y) / 2 + dy / 2 * Math.sinh(v) / Math.sinh(u)
        + sag * (squared(Math.sinh(v / 2) / Math.sinh(u / 2)) - 1);
      return p;
    }), speed);
  }

  function arch(start: unknown, end: unknown, elevation: unknown, state: unknown, input?: unknown): void {
    const from = point3(start), to = point3(end);
    const rise = number(elevation, "rise", 0, axisLimit);
    const opts = options(input, [...sweepOptions, "style"]);
    const settings = sweepSettings(opts);
    const { style: requestedStyle = "parabolic" } = opts;
    const style = archStyles.get(requestedStyle);
    if (!style) throw new TypeError("Invalid voxel.arch style.");
    if (!rise) return sweep(state, settings, t => lerp(from, to, t), 0, true);
    const span = Math.hypot(to.x - from.x, to.z - from.z);
    const chord = Math.hypot(span, to.y - from.y);
    if (style === "parabolic") {
      return sweep(state, settings, t => ({ ...lerp(from, to, t), y: mix(from.y, to.y, t) + 4 * rise * t * (1 - t) }), chord + 4 * rise);
    }
    if (style === "pointed") {
      const angle = Math.PI / 3;
      return sweep(state, settings, t => ({ ...lerp(from, to, t),
        y: mix(from.y, to.y, t) + rise * Math.sin(2 * angle * Math.min(t, 1 - t)) / Math.sin(angle) }),
      chord + 2 * angle * rise / Math.sin(angle));
    }
    if (style === "elliptical") {
      return sweep(state, settings, anchored(from, to, t => {
        const angle = Math.PI * (t - 0.5);
        const p = lerp(from, to, (1 + Math.sin(angle)) / 2);
        return { ...p, y: p.y + rise * Math.cos(angle) };
      }), Math.PI * (chord / 2 + rise));
    }
    if (span < epsilon) throw new RangeError("A circular arch needs horizontal separation between its anchors.");
    const half = span / 2;
    const halfAngle = 2 * Math.atan2(rise, half);
    if (halfAngle < epsilon) return sweep(state, settings, t => lerp(from, to, t), 0, true);
    const speed = halfAngle * (chord / Math.sin(halfAngle) + 2 * rise / Math.tan(halfAngle / 2));
    sweep(state, settings, anchored(from, to, t => {
      const angle = halfAngle * (2 * t - 1);
      const along = (1 + Math.sin(angle) / Math.sin(halfAngle)) / 2;
      const { x, z } = lerp(from, to, along);
      return { x, y: mix(from.y, to.y, clamp01(along)) + rise * (1 - squared(Math.sin(angle / 2) / Math.sin(halfAngle / 2))), z };
    }), speed);
  }

  function helix(origin: unknown, size: unknown, elevation: unknown, revolutions: unknown, state: unknown, input?: unknown): void {
    const center = point3(origin);
    const radius = number(size, "Helix radius", 0, axisLimit);
    const height = number(elevation, "Helix height", -axisLimit, axisLimit);
    const turns = number(revolutions, "Helix turns", -maxSteps, maxSteps);
    const angle = 2 * Math.PI * turns;
    const settings = sweepSettings(options(input, sweepOptions));
    const steps = settings.steps ?? Math.ceil(Math.max(Math.hypot(radius * angle, height), 8 * Math.abs(turns)));
    sweep(state, { ...settings, steps: Math.max(1, steps) }, t => ({
      x: center.x + radius * Math.cos(angle * t), y: center.y + height * t, z: center.z + radius * Math.sin(angle * t),
    }), 0, radius === 0 || turns === 0);
  }

  return { line, bezier, catenary, arch, helix };
}
