import type { Position } from "../../../core/src/parts.ts";
import { rotateHorizontal, type HorizontalDirection } from "../../../mod-resources/src/state-rotation.ts";
import { blockState, stateParts } from "../../../schematic/src/exchange-common.ts";
import type { workflowMaterials } from "../agentProgramsV2Model.ts";
import { playerHeight } from "../buildCollision.ts";
import { buildPositionKey as key } from "../buildInspection.ts";
import { workflowShape } from "../workflowGeometryShapes.ts";
import { along, stairFields, stairInteger, stairPath, type StairExit, type StairLeg } from "./stairPath.ts";

type Carve = "none" | "own" | { apertureId: string };
type Materials = ReturnType<typeof workflowMaterials>;
type StairHost = {
  materials: Materials;
  groundY: number;
  visit: () => void;
  world?: (p: Position) => Position;
  read: (p: Position) => string;
  place: (p: Position, state: string) => boolean;
  clear: (p: Position, carve: Exclude<Carve, "none">) => string;
  assertAperture: (apertureId: string) => void;
};
type Floor = { position: Position; feet: number; sweepTop: number; state: string };
type Placement = Pick<Floor, "position" | "state">;
type Clearance = { position: Position; top: number };
type Row = { center: Position; facing: HorizontalDirection; uphill: HorizontalDirection; feet: number; sweepTop: number; riser: boolean };
type SpiralOutlet = Omit<StairExit, "depth"> & { midpoint: boolean; endExtension: number };
type Route = ReturnType<typeof stairPath>;
type Rail = { left?: string; right?: string; height: number };
type EntranceRaster = {
  floors: ReadonlyMap<string, Floor>;
  placements: ReadonlyMap<string, Placement>;
  clearance: ReadonlyMap<string, Clearance>;
  headroom: number;
};

const maxPlannedCells = 131_072;
const minimumHeadroom = 2;
const atY = (position: Position, y: number): Position => ({ ...position, y });
const riseScale = { stairs: 1, slab_ramp: 2 } as const;
const solid = (state: string) => workflowShape(state).boxes.length > 0;

function parseCarve(value: unknown): Carve {
  if (value === undefined || value === "none") return "none";
  if (value === "own") return "own";
  const { apertureId } = stairFields(value, ["apertureId"], "stair carve");
  if (typeof apertureId !== "string" || !apertureId.trim() || apertureId.length > 256 || apertureId.includes("\0")) {
    throw new TypeError("Stair carve needs a valid aperture ID.");
  }
  return { apertureId };
}

function normalizeSolid(input: unknown, materials: Materials, label: string) {
  const state = materials.normalize(input);
  if (!solid(state)) throw new TypeError(`${label} needs a solid block state.`);
  return state;
}

function parseRail(value: unknown, materials: Materials): Rail | undefined {
  if (value === undefined) return;
  if (typeof value === "string") {
    const state = normalizeSolid(value, materials, "Stair rail");
    return { left: state, right: state, height: 1 };
  }
  const { left, right, height = 1 } = stairFields(value, ["left", "right", "height"], "stair rail");
  if (left === undefined && right === undefined) throw new TypeError("Stair rail needs a left or right material.");
  return { left: left === undefined ? undefined : normalizeSolid(left, materials, "Stair left rail"),
    right: right === undefined ? undefined : normalizeSolid(right, materials, "Stair right rail"),
    height: stairInteger(height, 1, 3, "Stair rail height") };
}

function cube(input: unknown, materials: Materials, label: string) {
  const state = materials.normalize(input);
  const { name, properties } = stateParts(state);
  if (!materials.fullCube(name) && !(name.endsWith("_slab") && properties.type === "double")) {
    throw new TypeError(`${label} needs a full cube or double slab.`);
  }
  return state;
}

function treadMaterials(options: Record<string, unknown>, materials: Materials) {
  const { name, properties } = stateParts(materials.normalize(options.tread));
  const inputMode = options.mode === undefined || options.mode === "auto" ? (name.endsWith("_slab") ? "slab_ramp" : "stairs") : options.mode;
  if (inputMode !== "stairs" && inputMode !== "slab_ramp") throw new TypeError("Stair mode must be auto, stairs, or slab_ramp.");
  const mode = inputMode;
  const family = materials.family(name);
  function variant(form: "stairs" | "slab", props: Record<string, string>) {
    const id = name.endsWith(`_${form}`) ? name : family.forms[form];
    if (!id?.endsWith(`_${form}`)) throw new TypeError(`Stair material ${name} needs a catalog ${form} form.`);
    const qualified = id.includes(":") ? id : `minecraft:${id}`;
    const waterlogged = materials.domains(qualified)?.waterlogged?.includes("false") ? { waterlogged: "false" } : undefined;
    return materials.normalize(blockState(qualified, { ...(name === qualified && properties), ...props, ...waterlogged }), false);
  }
  const landing = options.landingState !== undefined ? cube(options.landingState, materials, "Stair landing")
    : materials.fullCube(name) ? blockState(name, properties) : variant("slab", { type: "double" });
  const support = options.support === undefined ? landing : cube(options.support, materials, "Stair support");
  const rising = new Map<HorizontalDirection, string>();
  function tread(row: Row) {
    if (!row.riser && Number.isInteger(row.feet)) return landing;
    const cached = rising.get(row.uphill);
    if (cached) return cached;
    const state = mode === "stairs" ? variant("stairs", { facing: row.uphill, half: "bottom", shape: "straight" })
      : variant("slab", { type: "bottom" });
    rising.set(row.uphill, state);
    return state;
  }
  return { scale: riseScale[mode], landing, support, tread };
}

function uphillOrder({ from, to, length, facing, uphill }: StairLeg) {
  return facing === uphill ? { baseY: from.y, first: 0, step: 1 } : { baseY: to.y, first: length, step: -1 };
}

/** Sample the uphill raster while visiting rows in travel order. */
function legRows(leg: StairLeg, depth: number, scale: number, row: (r: Row, index: number) => void) {
  const { from, to, length, facing, uphill } = leg;
  const { baseY, first, step } = uphillOrder(leg);
  const risers = Math.abs(to.y - from.y) * scale;
  const available = Math.max(0, length + 1 - depth * 2);
  if (risers > available) throw new RangeError("Stair leg is too steep after reserving its landing depth.");
  const levelAt = (index: number) => available ? Math.floor(Math.min(available, Math.max(0, index + 1 - depth)) * risers / available) : 0;
  for (let index = 0, uphillIndex = first; index <= length; index++, uphillIndex += step) {
    const level = levelAt(uphillIndex);
    const feet = baseY + level / scale;
    // The approaching body lifts half a block within this column. Inspection also samples
    // the next stair's low half with a footprint that crosses back into this column.
    const sweepTop = levelAt(uphillIndex + 1) > level ? feet + 0.5 + (scale === 1 ? minimumHeadroom : playerHeight) : feet;
    row({ center: along(from, facing, index), facing, uphill, feet, sweepTop,
      riser: scale === 1 && level !== levelAt(uphillIndex - 1) }, index);
  }
}

function endpointExtension(route: Route, leg: StairLeg, index: number, outward: HorizontalDirection) {
  const forward = leg.facing === lateral(outward) ? 1 : -1;
  if (leg === route.legs[0] && index === 0) return -forward;
  if (leg === route.legs.at(-1) && index === leg.length) return forward;
  return 0;
}

function recordOutlet(outlets: SpiralOutlet[], route: Route, leg: StairLeg, row: Row, index: number) {
  if (!leg.side || row.riser || !Number.isInteger(row.feet)) return;
  const midpoint = index === leg.side.midpoint;
  if (!midpoint && (index === 0 || index === leg.length)) return;
  const facing = leg.side.outward;
  const endExtension = endpointExtension(route, leg, index, facing);
  outlets.push({ at: atY(row.center, row.feet), facing, midpoint, endExtension });
}

function addLegRows(route: Route, depth: number, scale: number, addRow: (row: Row) => void) {
  const candidates: SpiralOutlet[] = [];
  for (const leg of route.legs) legRows(leg, depth, scale, (row, index) => {
    addRow(row);
    if (route.landings.length) recordOutlet(candidates, route, leg, row, index);
  });
  return candidates;
}

function resolveExits(route: Route, candidates: SpiralOutlet[], fitsEntrance: (outlet: SpiralOutlet) => boolean): StairExit[] {
  const outlets = new Map<number, Omit<StairExit, "depth">>();
  for (const candidate of candidates) {
    const { at, facing, midpoint } = candidate;
    // Keep the last viable midpoint at this height, or the first viable row on a straight side.
    if (!midpoint && outlets.has(at.y)) continue;
    if (fitsEntrance(candidate)) outlets.set(at.y, { at, facing });
  }
  const exits = route.landings.map(({ y, depth }) => {
    const outlet = outlets.get(y);
    if (!outlet) {
      const heights = [...outlets.keys()].sort((a, b) => a - b);
      throw new RangeError(`Spiral landing ${y} needs a flat row on a straight side. Eligible heights: ${heights.join(", ")}.`);
    }
    return { ...outlet, depth };
  });
  if (route.exit) exits.push(route.exit);
  return exits;
}

function lateral(facing: HorizontalDirection) {
  return facing === "east" || facing === "west" ? "south" : "east";
}

function openForLanding(position: Position, raster: EntranceRaster, host: StairHost) {
  const support = atY(position, position.y - 1);
  if (raster.clearance.has(key(position)) || (support.y >= host.groundY && raster.clearance.has(key(support)))) return false;
  for (let dy = 1; dy <= raster.headroom; dy++) {
    host.visit();
    if (raster.placements.has(key(atY(position, position.y + dy)))) return false;
  }
  return true;
}

function fitsEntranceCell({ at, facing, endExtension }: SpiralOutlet, offset: number, raster: EntranceRaster,
  landing: string, host: StairHost) {
  const position = along(at, lateral(facing), offset, at.y - 1);
  const floor = raster.floors.get(key(position));
  if (floor) return floor.state === landing && floor.feet === at.y;
  // Only an endpoint outlet can complete a missing part of the entrance beyond the coil.
  return offset * endExtension > 0 && openForLanding(position, raster, host);
}

function flatEntrance(outlet: SpiralOutlet, raster: EntranceRaster, landing: string, low: number, high: number, host: StairHost) {
  for (let offset = low; offset <= high; offset++) {
    host.visit();
    if (!fitsEntranceCell(outlet, offset, raster, landing, host)) return false;
  }
  return true;
}

function railColumns(row: Row, rail: Rail, low: number, high: number) {
  const eastOrNorth = row.facing === "east" || row.facing === "north";
  return [
    { offset: low - 1, state: eastOrNorth ? rail.left : rail.right },
    { offset: high + 1, state: eastOrNorth ? rail.right : rail.left },
  ];
}

function checkPlanningSize(route: Route, width: number, headroom: number, rail: Rail | undefined) {
  const treadRows = route.legs.reduce((sum, leg) => sum + leg.length + 1, 0);
  const exitRows = route.landings.reduce((sum, exit) => sum + exit.depth + 1, 0) + (route.exit ? route.exit.depth + 1 : 0);
  const rows = treadRows + exitRows;
  const padCells = (route.legs.length - 1) * width * width;
  const estimate = (rows * width + padCells) * (Math.max(3, headroom) + 2) + (rail ? rows * 2 * (rail.height + 1) : 0);
  if (estimate > maxPlannedCells) throw new RangeError(`Stair run exceeds its ${maxPlannedCells}-cell planning budget.`);
}

function conflictLocation(route: Route, host: StairHost) {
  const reverses = route.legs.some((leg, index) => index > 0 && leg.facing === rotateHorizontal(route.legs[index - 1].facing, 2));
  const suggestion = reverses ? " A switchback needs a lateral landing leg to separate conflicting lanes." : "";
  return (position: Position) => `(${key(host.world?.(position) ?? position)}).${suggestion}`;
}

function reserveClearance({ position, feet, sweepTop }: Floor, headroom: number,
  clearance: Map<string, Clearance>, visit: StairHost["visit"]) {
  const top = Math.max(feet + headroom, sweepTop);
  for (let y = position.y + 1; y < Math.ceil(top); y++) {
    visit();
    const p = atY(position, y), id = key(p);
    clearance.set(id, { position: p, top: Math.max(top, clearance.get(id)?.top ?? top) });
  }
}

function floorPlacements(floors: Map<string, Floor>, support: string, clearance: Map<string, Clearance>,
  location: ReturnType<typeof conflictLocation>, host: StairHost) {
  const placements = new Map<string, Placement>(floors);
  for (const { position } of floors.values()) {
    host.visit();
    const below = atY(position, position.y - 1), id = key(below);
    if (below.y >= host.groundY && !placements.has(id)) placements.set(id, { position: below, state: support });
  }
  assertClearance(placements, clearance, location, host.visit);
  return placements;
}

function assertClearance(placements: ReadonlyMap<string, Placement>, clearance: Map<string, Clearance>,
  location: ReturnType<typeof conflictLocation>, visit: StairHost["visit"]) {
  for (const [id, { position }] of clearance) {
    visit();
    if (placements.has(id)) throw new RangeError(`Stair treads, landings or supports overlap reserved headroom at ${location(position)}`);
  }
}

function stairGeometry(route: Route, depth: number, width: number, headroom: number,
  material: ReturnType<typeof treadMaterials>, rail: Rail | undefined, host: StairHost) {
  checkPlanningSize(route, width, headroom, rail);
  const location = conflictLocation(route, host);

  const floors = new Map<string, Floor>();
  const rowsForRails: Row[] = [];
  const low = -Math.floor((width - 1) / 2), high = Math.floor(width / 2);
  function addFloor(position: Position, feet: number, sweepTop: number, state: string) {
    host.visit();
    position = atY(position, Math.ceil(feet) - 1);
    const existing = floors.get(key(position));
    if (existing && (existing.state !== state || existing.feet !== feet)) {
      throw new RangeError(`Stair treads overlap at different elevations or orientations at ${location(position)}`);
    }
    const floor = { position, feet, sweepTop: Math.max(sweepTop, existing?.sweepTop ?? feet), state };
    floors.set(key(position), floor);
    return floor;
  }
  function addRow(row: Row, reserve?: (floor: Floor) => void) {
    if (rail) rowsForRails.push(row);
    const state = material.tread(row);
    for (let offset = low; offset <= high; offset++) {
      const floor = addFloor(along(row.center, lateral(row.facing), offset), row.feet, row.sweepTop, state);
      reserve?.(floor);
    }
  }

  const landingDepth = Math.max(depth, high + 1);
  const candidates = addLegRows(route, landingDepth, material.scale, addRow);
  for (let index = 1; index < route.legs.length; index++) {
    const { from, facing } = route.legs[index];
    if (lateral(route.legs[index - 1].facing) === lateral(facing)) continue;
    for (let dx = low; dx <= high; dx++) for (let dz = low; dz <= high; dz++) {
      addFloor({ x: from.x + dx, y: from.y, z: from.z + dz }, from.y, from.y, material.landing);
    }
  }
  const clearance = new Map<string, Clearance>();
  const reserve = (floor: Floor) => reserveClearance(floor, headroom, clearance, host.visit);
  for (const floor of floors.values()) reserve(floor);
  // The coil already reserves clearance for matching floors. Keep its raster for endpoint extensions.
  const coilPlacements = route.landings.length ? floorPlacements(floors, material.support, clearance, location, host) : new Map<string, Placement>();
  const raster = { floors, placements: coilPlacements, clearance, headroom };
  const exits = resolveExits(route, candidates, outlet => flatEntrance(outlet, raster, material.landing, low, high, host));
  for (const { at, facing, depth } of exits) for (let distance = 0; distance <= depth; distance++) {
    addRow({ center: along(at, facing, distance), facing, uphill: facing, feet: at.y, sweepTop: at.y, riser: false }, reserve);
  }

  const placements = floorPlacements(floors, material.support, clearance, location, host);
  if (rail) for (const row of rowsForRails) for (const { offset, state } of railColumns(row, rail, low, high)) {
    if (!state) continue;
    const base = along(row.center, lateral(row.facing), offset, Math.ceil(row.feet) - 1);
    const column = Array.from({ length: rail.height + 1 }, (_, dy) => {
      host.visit();
      return atY(base, base.y + dy);
    });
    // Leave the inside of turns and every exit lane open.
    if (column.some(p => clearance.has(key(p)) || placements.has(key(p)))) continue;
    for (const p of column) placements.set(key(p), { position: p, state: p.y === base.y ? material.support : state });
  }
  return { placements, clearance, location };
}

function blocksHeadroom(state: string, height: number) {
  if (/^(?:minecraft:)?(?:air|cave_air|void_air)$/u.test(state)) return false;
  if (/^(?:minecraft:)?(?:water|lava)(?:\[|$)/u.test(state)) return true;
  return workflowShape(state).boxes.some(box => box.min.y < height);
}

/** Build a shared tread, landing and rail plan before making any guarded writes. */
export function stairRun(host: StairHost, path: unknown, input: unknown, ...extra: unknown[]): void {
  if (extra.length) throw new TypeError("voxel.stairRun takes a path and options.");
  const options = stairFields(input, ["width", "mode", "tread", "landingState", "support", "rail", "headroom", "landingDepth", "carve", "exit"], "stair options");
  const width = stairInteger(options.width, 1, 32, "Stair width");
  const depth = stairInteger(options.landingDepth === undefined ? Math.max(2, width) : options.landingDepth, 2, 32, "Stair landing depth");
  const headroom = stairInteger(options.headroom === undefined ? 3 : options.headroom, minimumHeadroom, 8, "Stair headroom");
  const carve = parseCarve(options.carve);
  if (typeof carve === "object") host.assertAperture(carve.apertureId);
  const route = stairPath(path, width, options.exit);
  const material = treadMaterials(options, host.materials);
  const rail = parseRail(options.rail, host.materials);
  const { placements, clearance, location } = stairGeometry(route, depth, width, headroom, material, rail, host);
  for (const { position, state } of placements.values()) {
    if (!host.place(position, state)) throw new Error(`Stair placement was blocked at (${key(position)}).`);
  }
  for (const { position, top } of clearance.values()) {
    const height = top - position.y;
    if (!blocksHeadroom(host.read(position), height)) continue;
    if (carve === "none" || blocksHeadroom(host.clear(position, carve), height)) {
      throw new Error(`Stair headroom is blocked at ${location(position)}`);
    }
  }
}
