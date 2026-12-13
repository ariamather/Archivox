import { axisLimit, integer, length, list, number, options, point3 } from "./common.ts";
import { cycle } from "./loftShellSections.ts";

type Range = readonly [number, number];
export type Phase = { start: number; sweep: number; shift: number };
export type LoftOpening = { id: string; y: Range; phase: Phase; minWidth: number };

function pair(value: unknown, label: string, min: number, max: number): Range {
  const [lo, hi] = list(value, label, 2, 2);
  return [number(lo, label, min, max), number(hi, label, min, max)];
}

function span(value: unknown, label: string, min: number, max: number): Range {
  const range = pair(value, label, min, max);
  if (range[0] >= range[1]) throw new RangeError(`${label} must increase.`);
  return range;
}

function phaseOptions(value: unknown, rate: unknown): Phase {
  const [start, end] = value === undefined ? [0, 360] : pair(value, "Loft angle", 0, 360);
  const delta = end - start;
  const sweep = delta === 360 ? delta : cycle(delta);
  if (!sweep) throw new RangeError("A loft angular range must span a nonzero phase.");
  return { start, sweep, shift: rate === undefined ? 0 : number(rate, "Loft phase rate", -360, 360) };
}

export function inLoftPhase(phase: Phase, relativeY: number, angle: number): boolean {
  if (phase.sweep === 360) return true;
  const offset = cycle(angle - phase.start - phase.shift * relativeY);
  // Treat roundoff at each angular edge consistently across rotated sections.
  return offset <= 1e-9 || offset >= 360 - 1e-9 || offset < phase.sweep - 1e-9;
}

function cap(value: unknown) {
  if (value === undefined || value === "closed") return "closed";
  if (value === "open") return "open";
  throw new TypeError("Loft end caps must be 'open' or 'closed'.");
}

function name(value: unknown, used: Set<string>): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,48}$/u.test(value) || used.has(value)) {
    throw new TypeError("Loft cavities and openings need unique IDs of up to 48 letters, digits, underscores or hyphens.");
  }
  used.add(value);
  return value;
}

export function readFaceLoft(input: unknown) {
  const opts = options(input, ["axis", "interpolation", "style", "hollow", "wallThickness", "shell"]);
  if (opts.axis !== undefined && opts.axis !== "y") throw new TypeError("Face loft requires the Y axis.");
  if (opts.hollow !== undefined && opts.hollow !== true) throw new TypeError("Face loft requires a hollow shell.");
  if (opts.style !== undefined && opts.interpolation !== undefined && opts.style !== opts.interpolation) {
    throw new TypeError("Conflicting loft interpolation options.");
  }
  const shell = options(opts.shell, ["join", "caps", "minCavityWidth", "cavities", "openings", "bands"]);
  if (shell.join !== "face") throw new TypeError("Loft shell.join must be 'face'.");
  const caps = options(shell.caps, ["bottom", "top"]);
  const ids = new Set(["bottom", "top"]);
  const openings: LoftOpening[] = list(shell.openings ?? [], "Loft openings", 0, 16).map(value => {
    const open = options(value, ["id", "y", "angle", "phase", "minWidth"]);
    const y = span(open.y, "Loft opening world Y", 0, axisLimit);
    if (!y.every(Number.isInteger)) throw new RangeError("Loft openings need integer world Y layers.");
    if (open.angle === undefined) throw new TypeError("Loft openings need an angular range.");
    const phase = phaseOptions(open.angle, open.phase);
    if (phase.sweep === 360) throw new RangeError("A loft opening must leave part of the perimeter uncut.");
    return { id: name(open.id, ids), y, phase, minWidth: open.minWidth === undefined ? 1 : integer(open.minWidth, "Loft opening minWidth", 8) };
  });
  const cavities = list(shell.cavities ?? [], "Loft cavities", 0, 16).map(value => {
    const cavity = options(value, ["id", "at"]), at = point3(cavity.at);
    if (![at.x, at.y, at.z].every(Number.isInteger)) throw new RangeError("Loft cavity seeds need integer world cells.");
    return { id: name(cavity.id, ids), at };
  });
  const bands = list(shell.bands ?? [], "Loft bands", 0, 16).map(value => {
    const band = options(value, ["state", "depth", "angle", "phase", "y"]);
    const y = band.y === undefined ? undefined : span(band.y, "Loft band world Y", 0, axisLimit);
    const depth = band.depth === undefined ? [0, Infinity] as const : span(band.depth, "Loft band depth", 0, axisLimit);
    return { state: band.state, depth, y, phase: phaseOptions(band.angle, band.phase) };
  });
  return { style: opts.style ?? opts.interpolation ?? "linear", inset: opts.wallThickness === undefined ? 1 : length(opts.wallThickness, "wallThickness"),
    caps: { bottom: cap(caps.bottom), top: cap(caps.top) },
    minCavityWidth: shell.minCavityWidth === undefined ? undefined : integer(shell.minCavityWidth, "Loft minCavityWidth", 8),
    cavities, openings, bands };
}

export type FaceLoftOptions = ReturnType<typeof readFaceLoft>;
