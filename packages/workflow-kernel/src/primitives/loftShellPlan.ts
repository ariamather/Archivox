import type { Position } from "../../../core/src/parts.ts";
import { loftThroatWidth } from "./loftShellAccess.ts";
import { inLoftPhase, type FaceLoftOptions } from "./loftShellOptions.ts";
import type { LoftShellSection } from "./loftShellSections.ts";
import { floodColumns, worldColumns, type WorldColumns } from "./worldColumns.ts";

export const cavityCell = 1;
export const firstPortCell = 2;
export const firstMaterialCell = 32;
type Visit = () => void;
type Port = { id: string; rows: Map<number, number[]>; count: number; first: number; minWidth: number; capSide?: 4 | 5 };
type CavitySpan = { first: number; last: number; width: number };

const pointText = ({ x, y, z }: Position) => `Y=${y}, world (${x},${y},${z})`;
function fail(reason: string, grid: WorldColumns, at: number): never {
  throw new RangeError(`Face loft ${reason} at ${pointText(grid.position(at))}.`);
}

function rasterBounds(sections: LoftShellSection[]) {
  const min = { ...sections[0].bounds.min }, max = { ...sections[0].bounds.max };
  for (const { bounds } of sections) {
    if (bounds.min.x > bounds.max.x || bounds.min.z > bounds.max.z) {
      throw new RangeError(`Face loft section collapsed at ${pointText(bounds.min)}.`);
    }
    min.x = Math.min(min.x, bounds.min.x); min.z = Math.min(min.z, bounds.min.z);
    max.x = Math.max(max.x, bounds.max.x); max.z = Math.max(max.z, bounds.max.z);
  }
  max.y = sections.at(-1)!.bounds.max.y;
  return { min, max };
}

function rasterEnvelope(grid: WorldColumns, sections: LoftShellSection[], visit: Visit) {
  const envelope = new Uint8Array(grid.size);
  const starts: number[] = [];
  for (const { bounds: { min, max }, sample } of sections) {
    let start = -1;
    for (let z = min.z; z <= max.z; z++) for (let x = min.x; x <= max.x; x++) {
      visit();
      const hit = sample(x, z);
      if (!hit) continue;
      const at = grid.index({ x, y: min.y, z });
      envelope[at] = hit.inner ? 2 : 1;
      if (start < 0) start = at;
    }
    if (start < 0) throw new RangeError(`Face loft section collapsed at ${pointText(min)}.`);
    starts.push(start);
  }
  return { envelope, starts };
}

/** The shoulder occupies the exposed layer, within its envelope. A shared interface must retain air. */
function shoulders(grid: WorldColumns, envelope: Uint8Array, visit: Visit) {
  const inset = new Uint8Array(grid.size);
  const core = new Uint8Array(grid.size);
  for (let at = grid.plane; at < grid.size - grid.plane; at++) {
    visit();
    if (envelope[at] === 2 && envelope[at + 1] && envelope[at - 1] &&
        envelope[at + grid.offsets[2]] && envelope[at + grid.offsets[3]]) inset[at] = 1;
  }
  for (let column = 0; column < grid.plane; column++) {
    const { x, z } = grid.position(column);
    grid.intervals(grid.index({ x, y: grid.min.y, z }), at => !!envelope[at], visit, ({ low, high }) => {
      const begin = grid.index({ x, y: low, z }), end = begin + (high - low) * grid.plane;
      for (let at = begin; at < end; at += grid.plane) {
        visit();
        if (!inset[at] || at === begin && low > grid.min.y || at === end - grid.plane && high <= grid.max.y) continue;
        // Match the opposite wall by one shared face, without propagating the shoulder through more layers.
        const below = at - grid.plane, above = at + grid.plane;
        if (envelope[below] && !inset[below] || envelope[above] && !inset[above]) continue;
        core[at] = 1;
      }
    });
  }
  return core;
}

/** A width N cavity contains a cross of N consecutive cells along both world X and world Z. */
function hasCross(grid: WorldColumns, at: number, width: number, accepts: (at: number) => boolean, visit: Visit) {
  if (!accepts(at)) return false;
  for (let side = 0; side < 4; side += 2) {
    let run = 1;
    for (let direction = side; direction <= side + 1; direction++) {
      let next = at;
      while (run < width) {
        visit();
        next = grid.adjacent(next, direction);
        if (next < 0 || !accepts(next)) break;
        run++;
      }
    }
    if (run < width) return false;
  }
  return true;
}

function checkInterfaceRow(grid: WorldColumns, envelope: Uint8Array, core: Uint8Array, start: number,
  { first, last, width }: CavitySpan, visit: Visit) {
  const { y } = grid.position(start);
  const begin = (y - grid.min.y + 1) * grid.plane, hasNext = y < grid.max.y;
  let touching = !hasNext, enough = y < first || y >= last, here = y < first || y > last, firstOverlap = start;
  const shared = (at: number) => !!core[at] && !!core[at + grid.plane];
  for (let at = begin; at < begin + grid.plane; at++) {
    visit();
    if (!here && hasCross(grid, at, width, p => !!core[p], visit)) here = true;
    if (!hasNext || !envelope[at] || !envelope[at + grid.plane]) continue;
    if (!touching) firstOverlap = at;
    touching = true;
    if (!enough && hasCross(grid, at, width, shared, visit)) enough = true;
  }
  if (!touching) fail("sections are separated across the next Y face", grid, start);
  if (!enough) fail(`cavity collapsed across the next Y face (width ${width})`, grid, firstOverlap);
  if (!here) fail(`cavity collapsed within the layer (width ${width})`, grid, start);
}

function cavitySpan(grid: WorldColumns, { firstCavity, lastCavity }: ReturnType<typeof classify>, opts: FaceLoftOptions): CavitySpan {
  if (opts.minCavityWidth !== undefined) return { first: grid.min.y, last: grid.max.y, width: opts.minCavityWidth };
  // The cavity flood reports an empty chamber. Check face contact even in that case.
  if (firstCavity < 0) return { first: grid.max.y, last: grid.min.y, width: 1 };
  return {
    first: opts.caps.bottom === "open" ? grid.min.y : grid.position(firstCavity).y,
    last: opts.caps.top === "open" ? grid.max.y : grid.position(lastCavity).y,
    width: 1,
  };
}

function checkInterfaces(grid: WorldColumns, envelope: Uint8Array, core: Uint8Array, starts: number[],
  span: CavitySpan, visit: Visit) {
  for (const start of starts) checkInterfaceRow(grid, envelope, core, start, span, visit);
}

function port(id: string, minWidth = 1, capSide?: 4 | 5): Port {
  return { id, minWidth, capSide, rows: new Map(), count: 0, first: -1 };
}

function addPort(port: Port, y: number, at: number) {
  const row = port.rows.get(y);
  if (row) row.push(at);
  else port.rows.set(y, [at]);
  if (port.count++ === 0) port.first = at;
}

function classify(grid: WorldColumns, sections: LoftShellSection[], envelope: Uint8Array, core: Uint8Array,
  opts: FaceLoftOptions, visit: Visit) {
  const cells = new Uint8Array(grid.size);
  const ports = [port("bottom", opts.minCavityWidth, 5), port("top", opts.minCavityWidth, 4),
    ...opts.openings.map(spec => port(spec.id, spec.minWidth))];
  let solidCount = 0, cavityCount = 0, firstSolid = -1, firstCavity = -1, lastCavity = -1;
  for (const { bounds: { min: { y } }, sample } of sections) {
    const end = y === grid.min.y ? 0 : y === grid.max.y ? 1 : undefined;
    const openCap = end !== undefined && opts.caps[end === 0 ? "bottom" : "top"] === "open";
    const openings = opts.openings.map((spec, i) => ({ spec, tag: i + 2 })).filter(({ spec }) => spec.y[0] <= y && y < spec.y[1]);
    const bands = opts.bands.map((spec, i) => ({ spec, tag: i + 1 })).filter(({ spec }) => !spec.y || spec.y[0] <= y && y < spec.y[1]);
    const start = grid.index({ x: grid.min.x - 1, y, z: grid.min.z - 1 });
    for (let at = start; at < start + grid.plane; at++) {
      visit();
      if (!envelope[at]) continue;
      if (core[at] && end !== undefined && openCap) {
        cells[at] = end + firstPortCell; addPort(ports[end], y, at); continue;
      }
      if (core[at] && end === undefined) {
        cells[at] = cavityCell;
        if (cavityCount++ === 0) firstCavity = at;
        lastCavity = at;
        continue;
      }
      let material = 0, opening: number | undefined;
      if (end === undefined && (bands.length || openings.length)) {
        const { x, z } = grid.position(at), { phase, depth } = sample(x, z)!;
        for (const { spec, tag } of openings) {
          visit();
          if (!inLoftPhase(spec.phase, y - spec.y[0], phase)) continue;
          if (opening !== undefined) fail(`openings ${ports[opening].id} and ${spec.id} overlap`, grid, at);
          opening = tag;
        }
        if (opening === undefined) for (const { spec, tag } of bands) {
          visit();
          if (spec.depth[0] <= depth + 1e-9 && depth + 1e-9 < spec.depth[1] &&
              inLoftPhase(spec.phase, y - (spec.y?.[0] ?? grid.min.y), phase)) { material = tag; break; }
        }
      }
      if (opening !== undefined) { cells[at] = opening + firstPortCell; addPort(ports[opening], y, at); }
      else { cells[at] = firstMaterialCell + material; if (solidCount++ === 0) firstSolid = at; }
    }
  }
  return { cells, ports, solidCount, cavityCount, firstSolid, firstCavity, lastCavity };
}

function checkClosedGeometry(grid: WorldColumns, plan: ReturnType<typeof classify>, opts: FaceLoftOptions, visit: Visit) {
  const { cells, solidCount, cavityCount, firstSolid, firstCavity } = plan;
  const shell = floodColumns(grid, firstSolid, at => cells[at] >= firstMaterialCell, visit);
  if (shell.count !== solidCount) {
    const at = cells.findIndex((cell, i) => { visit(); return cell >= firstMaterialCell && !shell.seen[i]; });
    fail("solid shell has a separated component", grid, at);
  }
  if (firstCavity < 0) fail("cavity collapsed between the caps", grid, firstSolid);
  const cavity = floodColumns(grid, firstCavity, at => cells[at] === cavityCell, visit);
  if (cavity.count !== cavityCount) {
    const at = cells.findIndex((cell, i) => { visit(); return cell === cavityCell && !cavity.seen[i]; });
    fail("cavity has a separated component", grid, at);
  }
  for (const { id, at } of opts.cavities) {
    const index = grid.index(at);
    if (index < 0 || !cavity.seen[index]) throw new RangeError(`Face loft cavity ${id} is not planned air at ${pointText(at)}.`);
  }
  const exterior = floodColumns(grid, 0, at => cells[at] === 0 || cells[at] === cavityCell, visit).seen;
  const leak = cells.findIndex((cell, i) => { visit(); return cell === cavityCell && exterior[i] !== 0; });
  if (leak >= 0) fail("cavity leaks with just its exact ports closed", grid, leak);
  return exterior;
}

function checkPort(grid: WorldColumns, cells: Uint8Array, port: Port, tag: number,
  exterior: (at: number) => boolean, visit: Visit) {
  const cut = floodColumns(grid, port.first, at => cells[at] === tag, visit);
  if (cut.count !== port.count) fail(`opening ${port.id} is separated across its layers`, grid, port.first);
  let entry = false, exit = false;
  for (const row of port.rows.values()) for (const at of row) for (const offset of grid.offsets) {
    visit();
    entry ||= exterior(at + offset);
    exit ||= cells[at + offset] === cavityCell;
  }
  if (!entry || !exit) fail(`opening ${port.id} has no exterior-to-cavity access`, grid, port.first);
  const inside = (at: number) => cells[at] === cavityCell;
  for (const row of port.rows.values()) {
    if (port.capSide === undefined) {
      const width = loftThroatWidth(grid, row, port.minWidth, exterior, inside, visit);
      if (width < port.minWidth) fail(`opening ${port.id} throat width ${width} is below ${port.minWidth}`, grid, row[0]);
    } else {
      const side = grid.offsets[port.capSide];
      const open = (at: number) => cells[at] === tag && exterior(at + side) && inside(at - side);
      if (!row.some(at => hasCross(grid, at, port.minWidth, open, visit))) {
        fail(`opening ${port.id} throat width is below ${port.minWidth}`, grid, row[0]);
      }
    }
  }
}

export function planFaceLoft(sections: LoftShellSection[], opts: FaceLoftOptions, visit: Visit) {
  if (sections.length < 3) throw new RangeError("Face loft needs at least three world Y layers for its cavity and caps.");
  const grid = worldColumns(rasterBounds(sections));
  for (const { id, y } of opts.openings) {
    if (y[0] <= grid.min.y || y[1] > grid.max.y) throw new RangeError(`Face loft opening ${id} must lie between its end layers.`);
  }
  const { envelope, starts } = rasterEnvelope(grid, sections, visit);
  const core = shoulders(grid, envelope, visit);
  const plan = classify(grid, sections, envelope, core, opts, visit);
  checkInterfaces(grid, envelope, core, starts, cavitySpan(grid, plan, opts), visit);
  for (const [i, { y, id }] of opts.openings.entries()) for (let layer = y[0]; layer < y[1]; layer++) {
    if (!plan.ports[i + 2].rows.has(layer)) fail(`opening ${id} has no cut cells`, grid, starts[layer - grid.min.y]);
  }
  const exterior = checkClosedGeometry(grid, plan, opts, visit);
  return {
    grid, cells: plan.cells, exterior: plan.ports.some(port => port.count) ? exterior : undefined,
    verifyAccess(available: (at: number) => boolean) {
      for (const [i, port] of plan.ports.entries()) {
        if (port.count) checkPort(grid, plan.cells, port, i + firstPortCell, available, visit);
      }
    },
  };
}
