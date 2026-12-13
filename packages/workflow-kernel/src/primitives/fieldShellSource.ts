import { isPlainWorkflowRecord } from "../../../core/src/workflowGeometry.ts";
import { programLimits } from "../agentProgramsModel.ts";
import { finiteInRange, integerInRange } from "../workflowNumbers.ts";

type Axis = "x" | "z";
type Rect = readonly [x0: number, z0: number, x1: number, z1: number];
type Knot = readonly [offset: number, lift: number];
type Roof = { kind: "hip"; eaveY: number; ridgeAxis: Axis; rise: number; cornerLift: number }
  | { kind: "profiledGable"; eaveY: number; ridgeAxis: Axis; profile: Knot[]; depthRise: number };
type HeightPair = { kind: "heightPair"; top: number[][]; bottom: number[][] };
type Opening = { kind: "rect" | "upper"; xz: Rect };
type GablePatch = { xz: Rect; surface: Extract<Roof, { kind: "profiledGable" }> };
type Surface = { top: (x: number, z: number) => number; ridge: (x: number, z: number) => boolean };
const limit = programLimits.maxPlotAxis;
const maxFeatures = 8;

export function fieldFields(input: unknown, fields: readonly string[], label: string) {
  if (!isPlainWorkflowRecord(input) || Object.keys(input).some(key => !fields.includes(key))) {
    throw new TypeError(`Invalid fieldShell ${label}.`);
  }
  return input;
}

function number(value: unknown, label: string, min = -limit, max = limit) {
  if (!finiteInRange(value, min, max)) throw new RangeError(`Invalid fieldShell ${label}.`);
  return value;
}

function cell(value: unknown) {
  if (!integerInRange(value, -2 * limit, 2 * limit)) throw new RangeError("fieldShell XZ bounds must be integer cells.");
  return value;
}

function rect(input: unknown, label: string): Rect {
  if (!Array.isArray(input) || input.length !== 4) throw new TypeError(`fieldShell ${label} needs four XZ bounds.`);
  const [x0, z0, x1, z1] = input.map(cell);
  if (x0 >= x1 || z0 >= z1 || x1 - x0 > limit || z1 - z0 > limit) {
    throw new RangeError(`Invalid fieldShell ${label} bounds.`);
  }
  return [x0, z0, x1, z1];
}

function footprint(input: unknown): Rect {
  if (!Array.isArray(input) || input.length !== 4) throw new TypeError("fieldShell needs a four-corner rectangular footprint.");
  const points = input.map(vertex => {
    if (!Array.isArray(vertex) || vertex.length !== 2) throw new TypeError("fieldShell footprint vertices are XZ pairs.");
    return vertex.map(cell);
  });
  const xs = points.map(([x]) => x), zs = points.map(([, z]) => z);
  const bounds = rect([Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)], "footprint");
  const corners = new Set<string>();
  for (const [index, [x, z]] of points.entries()) {
    const [nextX, nextZ] = points[(index + 1) % 4];
    if ((x === nextX) === (z === nextZ) || (x !== bounds[0] && x !== bounds[2]) || (z !== bounds[1] && z !== bounds[3])) {
      throw new TypeError("fieldShell footprint must list the four rectangle corners in cyclic order.");
    }
    corners.add(`${x},${z}`);
  }
  if (corners.size !== 4) throw new TypeError("fieldShell footprint corners must be distinct.");
  return bounds;
}

function insideRect([x0, z0, x1, z1]: Rect, x: number, z: number) {
  return x0 <= x && x < x1 && z0 <= z && z < z1;
}

function featureRect(input: unknown, outer: Rect, label: string) {
  const value = rect(input, label);
  if (!insideRect(outer, value[0], value[1]) || !insideRect(outer, value[2] - 1, value[3] - 1)) {
    throw new RangeError(`fieldShell ${label} must lie within the footprint.`);
  }
  return value;
}

function features<T>(input: unknown, parse: (value: unknown) => T): T[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > maxFeatures) throw new RangeError(`fieldShell supports at most ${maxFeatures} features per list.`);
  return input.map(parse);
}

function knots(value: unknown): Knot[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > 32) throw new RangeError("fieldShell profile needs 2 to 32 knots.");
  let previous = -1;
  const profile = value.map((row): Knot => {
    if (!Array.isArray(row) || row.length !== 2) throw new TypeError("fieldShell profile knots are [offset,lift].");
    const t = number(row[0], "profile offset", 0, 1);
    if (t <= previous) throw new RangeError("fieldShell profile offsets must be strictly increasing.");
    previous = t;
    return [t, number(row[1], "profile lift", 0)];
  });
  if (profile[0][0] !== 0 || profile[profile.length - 1][0] !== 1) throw new RangeError("fieldShell profile must span offsets 0 to 1.");
  return profile;
}

function readRoof(value: unknown, bounds: Rect, patch = false): Roof {
  const raw = fieldFields(value, ["kind", "eaveY", "ridgeAxis", "profile", "depthRise", "rise", "cornerLift"], "roof");
  const { kind, ridgeAxis, depthRise = 0, cornerLift = 0 } = raw;
  if (ridgeAxis !== "x" && ridgeAxis !== "z") throw new TypeError("fieldShell ridgeAxis must be x or z.");
  const eaveY = number(raw.eaveY, "eaveY");
  if (kind === "profiledGable" && !Object.hasOwn(raw, "rise") && !Object.hasOwn(raw, "cornerLift")) {
    return { kind, ridgeAxis, eaveY, profile: knots(raw.profile), depthRise: number(depthRise, "depthRise") };
  }
  if (kind !== "hip" || patch || Object.hasOwn(raw, "profile") || Object.hasOwn(raw, "depthRise")) {
    throw new TypeError(patch ? "fieldShell upper gables require profiledGable surfaces." : "Invalid fieldShell roof kind or options.");
  }
  const xWidth = bounds[2] - bounds[0], zWidth = bounds[3] - bounds[1];
  if (ridgeAxis === "x" ? xWidth < zWidth : zWidth < xWidth) {
    throw new RangeError("fieldShell hip ridgeAxis must follow the long footprint axis (either axis on a square).");
  }
  return { kind, ridgeAxis, eaveY, rise: number(raw.rise, "rise", Number.MIN_VALUE), cornerLift: number(cornerLift, "cornerLift", 0) };
}

function readGrid(input: unknown, visit: () => void): number[][] {
  if (!Array.isArray(input) || input.length < 2 || input.length > 32) throw new RangeError("fieldShell height grids need 2 to 32 rows.");
  let width: number | undefined;
  return input.map(row => {
    if (!Array.isArray(row) || row.length < 2 || row.length > 32 || (width !== undefined && row.length !== width)) {
      throw new RangeError("fieldShell height grids need 2 to 32 equally sized columns.");
    }
    width = row.length;
    return row.map(value => { visit(); return number(value, "grid height"); });
  });
}

function readHeightPair(value: unknown, visit: () => void): HeightPair {
  const { top: rawTop, bottom: rawBottom } = fieldFields(value, ["kind", "top", "bottom"], "heightPair");
  const top = readGrid(rawTop, visit), bottom = readGrid(rawBottom, visit);
  if (top.length !== bottom.length || top[0].length !== bottom[0].length) {
    throw new RangeError("fieldShell top and bottom grids must have matching dimensions.");
  }
  for (const [z, row] of top.entries()) for (const [x, y] of row.entries()) {
    visit();
    if (y <= bottom[z][x]) throw new RangeError("fieldShell top height must exceed bottom at every control point.");
  }
  return { kind: "heightPair", top, bottom };
}

const unit = (value: number) => Math.max(0, Math.min(1, value));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

function coordinates(bounds: Rect) {
  const [x0, z0, x1, z1] = bounds;
  return (x: number, z: number) => [unit((x - x0 + 0.5) / (x1 - x0)), unit((z - z0 + 0.5) / (z1 - z0))] as const;
}

function makeGable(roof: Extract<Roof, { kind: "profiledGable" }>, bounds: Rect, visit: () => void): Surface {
  const uv = coordinates(bounds);
  const cross = roof.ridgeAxis === "x" ? 1 : 0;
  const width = bounds[cross + 2] - bounds[cross];
  const peak = Math.max(...roof.profile.map(([, lift]) => lift));
  return {
    top(x, z) {
      const t = uv(x, z);
      for (let i = 1; i < roof.profile.length; i++) {
        visit();
        const [b, high] = roof.profile[i];
        if (t[cross] > b) continue;
        const [a, low] = roof.profile[i - 1];
        return roof.eaveY + lerp(low, high, (t[cross] - a) / (b - a)) + roof.depthRise * t[1 - cross];
      }
      throw new RangeError("fieldShell profile sample lies outside its normalized extent.");
    },
    ridge(x, z) {
      const t = uv(x, z)[cross];
      return roof.profile.some(([knot, lift]) => {
        visit();
        return lift === peak && Math.abs(t - knot) * width <= 0.5 + 1e-10;
      });
    },
  };
}

function makeRoof(roof: Roof, bounds: Rect, visit: () => void): Surface {
  if (roof.kind === "profiledGable") return makeGable(roof, bounds, visit);
  const uv = coordinates(bounds);
  const along = roof.ridgeAxis === "x" ? 0 : 1;
  const width = bounds[along + 2] - bounds[along], depth = bounds[3 - along] - bounds[1 - along];
  function slope(t: readonly [number, number]) {
    const a = t[along], b = t[1 - along];
    return Math.min(1, Math.min(a, 1 - a) * width / (depth / 2), 2 * Math.min(b, 1 - b));
  }
  return {
    top(x, z) {
      const t = uv(x, z);
      return roof.eaveY + roof.rise * slope(t) + roof.cornerLift * (Math.abs(2 * t[0] - 1) * Math.abs(2 * t[1] - 1)) ** 2;
    },
    ridge(x, z) {
      const t = uv(x, z);
      return Math.abs(t[1 - along] - 0.5) * depth <= 0.5 + 1e-10 &&
        Math.min(t[along], 1 - t[along]) * width >= depth / 2 - 0.5 - 1e-10;
    },
  };
}

function decimalParts(value: number) {
  const [decimal, exponent = "0"] = String(value).split("e");
  const [whole, fraction = ""] = decimal.split(".");
  return { numerator: BigInt(whole + fraction), places: fraction.length - Number(exponent) };
}

function heightQuantizer(grid: number[][], [x0, z0, x1, z1]: Rect, ceiling: boolean,
  visit: () => void, charge: (bytes: number) => void) {
  let scale = 0;
  const decimals = grid.map(row => row.map(value => {
    visit();
    const parts = decimalParts(value);
    scale = Math.max(scale, parts.places);
    return parts;
  }));
  const width = grid[0].length, depth = grid.length;
  // Account both the decoded controls and their scaled rational representation.
  charge(width * depth * (144 + Math.ceil(scale / 2)) + 128 * depth);
  const controls = decimals.map(row => row.map(({ numerator, places }) => {
    visit();
    return numerator * 10n ** BigInt(scale - places);
  }));
  const spanX = 2 * (x1 - x0), spanZ = 2 * (z1 - z0);
  const denominator = BigInt(spanX * spanZ) * 10n ** BigInt(scale);
  return (x: number, z: number) => {
    visit();
    // Lattice centers are odd half-cell numerators relative to the footprint edges.
    const gx = (2 * (x - x0) + 1) * (width - 1), gz = (2 * (z - z0) + 1) * (depth - 1);
    const left = Math.floor(gx / spanX), front = Math.floor(gz / spanZ);
    const dx = gx - left * spanX, dz = gz - front * spanZ;
    const west = spanX - dx, north = spanZ - dz;
    const numerator = controls[front][left] * BigInt(west * north) + controls[front][left + 1] * BigInt(dx * north) +
      controls[front + 1][left] * BigInt(west * dz) + controls[front + 1][left + 1] * BigInt(dx * dz);
    const quotient = numerator / denominator;
    const remainder = numerator % denominator;
    return Number(quotient + (ceiling && remainder > 0n ? 1n : !ceiling && remainder < 0n ? -1n : 0n));
  };
}

function continuousTop(grid: number[][], bounds: Rect) {
  const uv = coordinates(bounds);
  const maxX = grid[0].length - 1, maxZ = grid.length - 1;
  return (x: number, z: number) => {
    const [u, v] = uv(x, z);
    const gx = u * maxX, gz = v * maxZ;
    const left = Math.min(Math.floor(gx), maxX - 1), front = Math.min(Math.floor(gz), maxZ - 1);
    const near = lerp(grid[front][left], grid[front][left + 1], gx - left);
    const far = lerp(grid[front + 1][left], grid[front + 1][left + 1], gx - left);
    return lerp(near, far, gz - front);
  };
}

export function readFieldShellSource(input: unknown, visit: () => void, charge = (_bytes: number) => {}) {
  const value = fieldFields(input, ["axis", "footprint", "surface", "openings", "upperGables"], "source");
  if (value.axis !== undefined && value.axis !== "y") throw new TypeError("fieldShell axis must be y.");
  const bounds = footprint(value.footprint);
  const openings = features(value.openings, (entry): Opening => {
    const { kind, xz } = fieldFields(entry, ["kind", "xz"], "opening");
    if (kind !== "rect" && kind !== "upper") throw new TypeError("fieldShell opening kind must be rect or upper.");
    return { kind, xz: featureRect(xz, bounds, "opening") };
  });
  for (const [i, { xz: [x0, z0, x1, z1] }] of openings.entries()) {
    for (const { xz } of openings.slice(0, i)) {
      visit();
      if (x0 < xz[2] && xz[0] < x1 && z0 < xz[3] && xz[1] < z1) throw new RangeError("fieldShell openings must be disjoint.");
    }
  }
  const upperGables = features(value.upperGables, (entry): GablePatch => {
    const { xz, surface } = fieldFields(entry, ["xz", "surface"], "upper gable");
    const patch = featureRect(xz, bounds, "upper gable");
    return { xz: patch, surface: readRoof(surface, patch, true) as GablePatch["surface"] };
  });
  const kind = isPlainWorkflowRecord(value.surface) && value.surface.kind;
  function opening(x: number, z: number) {
    return openings.find(({ xz }) => { visit(); return insideRect(xz, x, z); })?.kind;
  }
  if (kind === "heightPair") {
    if (upperGables.length) throw new TypeError("fieldShell upper gables apply only to roofs.");
    const { top, bottom } = readHeightPair(value.surface, visit);
    const high = heightQuantizer(top, bounds, true, visit, charge);
    const low = heightQuantizer(bottom, bounds, false, visit, charge);
    return { kind: "heightPair" as const, bounds, opening, top: continuousTop(top, bounds),
      interval: (x: number, z: number) => ({ low: low(x, z), high: high(x, z) }) };
  }
  const base = makeRoof(readRoof(value.surface, bounds), bounds, visit);
  const patches = upperGables.map(({ xz, surface }) => ({ xz, ...makeGable(surface, xz, visit) }));
  function selected(x: number, z: number) {
    let chosen = base, top = base.top(x, z);
    for (const patch of patches) {
      visit();
      // Patch bounds are continuous cell-face bounds.
      if (!insideRect(patch.xz, x + 0.5, z + 0.5)) continue;
      const patchY = patch.top(x, z);
      if (patchY > top) { chosen = patch; top = patchY; }
    }
    return { chosen, top };
  }
  return {
    kind: "roof" as const, bounds, opening,
    top: (x: number, z: number) => selected(x, z).top,
    ridge: (x: number, z: number) => selected(x, z).chosen.ridge(x, z),
    patchEdge: (x: number, z: number) => patches.some(({ xz }) => {
      visit();
      return insideRect(xz, x, z) && (x === xz[0] || x === xz[2] - 1 || z === xz[1] || z === xz[3] - 1);
    }),
  };
}

export type FieldShellSource = ReturnType<typeof readFieldShellSource>;
