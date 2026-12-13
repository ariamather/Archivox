import type { Position } from "../../../core/src/parts.ts";
import {
  axisLimit, clamp01, coordinate, epsilon, integer, length, nearest,
  options, point3, squared, wall, wallOptions, type Paint, type PlanarPoint, type PrimitiveBudget, type PrimitiveScan,
} from "./common.ts";
import { interpolatePolygonRing, polygonLoftSampler, polygonProfile, readPolygonLoft } from "./loftPolygonSlices.ts";

const hemispheres = new Map<unknown, string>([
  [undefined, "whole"], [false, "whole"], [true, "upper"],
  ["upper", "upper"], ["top", "upper"], ["lower", "lower"], ["bottom", "lower"],
]);

function ellipse(rx: number, rz: number) {
  if (rx <= 0 || rz <= 0) return () => false;
  return (x: number, z: number, offset = 0) => offset + squared(x / rx) + squared(z / rz) <= 1 + epsilon;
}

function extrude(put: (p: Position) => void, bottom: number, height: number) {
  return (x: number, z: number) => {
    for (let y = bottom; y < bottom + height; y++) put({ x, y, z });
  };
}

export function shellPrimitives(paint: Paint, budget: PrimitiveBudget, scan: PrimitiveScan) {
  function cylinder(origin: unknown, radiusX: unknown, elevation: unknown, state: unknown, input?: unknown): void {
    const center = point3(origin);
    const rx = length(radiusX, "radiusX"), height = integer(elevation, "Cylinder height", axisLimit);
    const opts = options(input, ["radiusZ", ...wallOptions]);
    const rz = opts.radiusZ === undefined ? rx : length(opts.radiusZ, "radiusZ");
    const inset = wall(opts) ?? Infinity;
    const outer = ellipse(rx, rz), inner = ellipse(rx - inset, rz - inset);
    const column = extrude(paint(state), nearest(center.y), height);
    scan(center.z - rz, center.z + rz, z => {
      scan(center.x - rx, center.x + rx, x => {
        const dx = x - center.x, dz = z - center.z;
        if (outer(dx, dz) && !inner(dx, dz)) column(x, z);
      });
    });
  }

  function ellipsoid(origin: unknown, radiusX: unknown, radiusY: unknown, radiusZ: unknown, state: unknown, input?: unknown): void {
    const center = point3(origin);
    const rx = length(radiusX, "radiusX"), ry = length(radiusY, "radiusY"), rz = length(radiusZ, "radiusZ");
    const opts = options(input, ["hemisphere", ...wallOptions]);
    const hemisphere = hemispheres.get(opts.hemisphere);
    if (!hemisphere) throw new TypeError("Invalid voxel.ellipsoid hemisphere.");
    const inset = wall(opts) ?? Infinity;
    const inner = ellipse(rx - inset, rz - inset), innerY = ry - inset;
    const put = paint(state);
    scan(center.y - (hemisphere === "upper" ? 0 : ry), center.y + (hemisphere === "lower" ? 0 : ry), y => {
      const dy = y - center.y;
      const outerY = squared(dy / ry), innerSlice = innerY > 0 ? squared(dy / innerY) : Infinity;
      scan(center.z - rz, center.z + rz, z => {
        const dz = z - center.z;
        const remaining = 1 - outerY - squared(dz / rz);
        if (remaining < -epsilon) return;
        const xSpan = rx * Math.sqrt(Math.max(0, remaining) + epsilon);
        scan(center.x - xSpan, center.x + xSpan, x => {
          const dx = x - center.x;
          if (inner(dx, dz, innerSlice)) return;
          put({ x, y, z });
        });
      });
    });
  }

  function polygonCells(points: readonly PlanarPoint[], inset: number | undefined, emit: (x: number, z: number) => void): void {
    const zValues = points.map(p => p.z);
    const edges = points.map((from, i) => {
      const to = points[(i + 1) % points.length];
      const dx = to.x - from.x, dz = to.z - from.z;
      return { from, to, dx, dz, norm: squared(dx) + squared(dz) };
    });
    scan(Math.min(...zValues), Math.max(...zValues), z => {
      const intersections: number[] = [];
      const spans: [number, number][] = [];
      for (const { from, to, dx, dz } of edges) {
        budget.visit();
        const low = Math.min(from.z, to.z), high = Math.max(from.z, to.z);
        if (z < low || z > high) continue;
        if (dz === 0) spans.push([Math.min(from.x, to.x), Math.max(from.x, to.x)]);
        else {
          const x = from.x + (z - from.z) * dx / dz;
          if (z < high) intersections.push(x);
          else spans.push([x, x]);
        }
      }
      intersections.sort((a, b) => a - b);
      for (let i = 1; i < intersections.length; i += 2) spans.push([intersections[i - 1], intersections[i]]);
      const near = inset === undefined ? [] : edges.filter(({ from, to }) =>
        z >= Math.min(from.z, to.z) - inset && z <= Math.max(from.z, to.z) + inset);
      spans.sort((a, b) => a[0] - b[0]);
      let previous = -Infinity;
      for (const [min, max] of spans) {
        scan(Math.max(previous + 1, min - epsilon), max + epsilon, x => {
          previous = x;
          if (inset === undefined || near.some(({ from, dx, dz, norm }) => {
            budget.visit();
            const px = x - from.x, pz = z - from.z;
            const t = norm ? clamp01((px * dx + pz * dz) / norm) : 0;
            return squared(px - t * dx) + squared(pz - t * dz) < inset * inset;
          })) emit(x, z);
        });
      }
    });
  }

  function polygon(pointsXZ: unknown, y: unknown, elevation: unknown, state: unknown, input?: unknown): void {
    const points = polygonProfile(pointsXZ);
    const bottom = nearest(coordinate(y)), height = integer(elevation, "Polygon height", axisLimit);
    const inset = wall(options(input, wallOptions));
    polygonCells(points, inset, extrude(paint(state), bottom, height));
  }

  function loft(inputSlices: unknown, state: unknown, input?: unknown): void {
    const visit = () => budget.visit();
    const { first, last, spans } = readPolygonLoft(inputSlices, false, visit);
    const opts = options(input, ["style", "interpolation", ...wallOptions]);
    if (opts.style !== undefined && opts.interpolation !== undefined && opts.style !== opts.interpolation) {
      throw new TypeError("Conflicting loft interpolation options.");
    }
    const style = opts.style ?? opts.interpolation ?? "linear";
    if (style !== "linear" && style !== "smooth") throw new TypeError("Loft interpolation must be linear or smooth.");
    const inset = wall(opts);
    const put = paint(state);
    const sample = polygonLoftSampler(spans, style);
    scan(first, last, y => {
      const points = interpolatePolygonRing(sample(y), visit);
      polygonCells(points, inset, (x, z) => put({ x, y, z }));
    });
  }

  return { cylinder, ellipsoid, polygon, loft };
}
