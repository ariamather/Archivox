import { acceptsBlockProperty, formatSortedBlockState, ownValue, parseBlockState, type BlockStateProperties } from "./blockstates.ts";
import { integerInRange } from "../../core/src/workflowNumbers.ts";

export const horizontalDirections = ["north", "east", "south", "west"] as const;
export type HorizontalDirection = typeof horizontalDirections[number];
export type QuarterTurn = 0 | 1 | 2 | 3;
export type BlockStateDomains = Readonly<Record<string, readonly string[]>>;
export type RotationCycle = readonly [string, string, string, string];
export type BlockRotationCatalogEntry = {
  states: BlockStateDomains;
  rotationCycles?: readonly RotationCycle[];
  status?: "asset" | "registry";
};
export type CopiedStateCatalogEntry = Partial<Pick<BlockRotationCatalogEntry, "rotationCycles" | "states">> & {
  defaults?: Readonly<BlockStateProperties>;
};

export const horizontalOffsets: Readonly<Record<HorizontalDirection, { x: number; z: number }>> = {
  north: { x: 0, z: -1 }, east: { x: 1, z: 0 }, south: { x: 0, z: 1 }, west: { x: -1, z: 0 },
};

/** Returns true for one of the four horizontal Minecraft directions. */
export function isHorizontalDirection(value: unknown): value is HorizontalDirection {
  return horizontalDirections.includes(value as HorizontalDirection);
}

/** Returns a horizontal direction rotated clockwise viewed from above. */
export function rotateHorizontal(direction: HorizontalDirection, turns: QuarterTurn): HorizontalDirection {
  return horizontalDirections[(horizontalDirections.indexOf(direction) + turns) % 4];
}

const railShapes = ["north_south", "east_west", "south_east", "south_west", "north_west", "north_east"];

const ascendingRail = /^ascending_(north|east|south|west)$/u;

function mapRail(value: string, mapSide: (side: HorizontalDirection) => HorizontalDirection): string {
  const slope = value.match(ascendingRail);
  if (slope) return "ascending_" + mapSide(slope[1] as HorizontalDirection);
  const sides = value.split("_").filter(isHorizontalDirection).map(mapSide);
  return railShapes.find(shape => sides.length === 2 && shape.split("_").every(side => sides.includes(side as HorizontalDirection))) ?? value;
}

function rotateRail(value: string, turns: QuarterTurn): string {
  return mapRail(value, side => rotateHorizontal(side, turns));
}

export function reflectHorizontalX(direction: HorizontalDirection): HorizontalDirection {
  return horizontalDirections[(4 - horizontalDirections.indexOf(direction)) % 4];
}

const facingFields = ["facing", "horizontal_facing", "direction", "vertical_direction", "orientation"];
const axisFields = ["axis", "horizontal_axis"];
const directionalPropertyName = /facing|direction|orientation|rotation|axis/u;
const horizontalAxes = [["x", "z"], ["north_south", "east_west"]] as const;
const directions = [...horizontalDirections, "up", "down"];
const tankWindows = ["window_ne", "window_se", "window_sw", "window_nw"];
const fluidTanks = new Set(["create:fluid_tank", "create:creative_fluid_tank"]);
const unsupportedTrackShapes = new Set(["create:track", "create:cart_assembler", "create:controller_rail"]);
const stairShapes = new Set(["straight", "inner_left", "inner_right", "outer_left", "outer_right"]);

function mapFacing(value: string, mapSide: (side: HorizontalDirection) => HorizontalDirection): string | undefined {
  const sides = value.split("_");
  if (sides.every(side => directions.includes(side))) {
    return sides.map(side => isHorizontalDirection(side) ? mapSide(side) : side).join("_");
  }
}

function rotateFacing(value: string, turns: QuarterTurn): string | undefined {
  return mapFacing(value, side => rotateHorizontal(side, turns));
}

function swapAxis(value: string, [first, second]: readonly [string, string]): string {
  if (value === first) return second;
  if (value === second) return first;
  return value;
}

function rotateCuratedProperty(id: string, key: string, value: string, turns: QuarterTurn, copied = false): string {
  const unsupported = () => new Error(`unsupported_transform: ${id} has ${key}=${value}.`);
  if (facingFields.includes(key)) {
    const next = rotateFacing(value, turns);
    if (next === undefined) throw unsupported();
    return next;
  }
  if (axisFields.includes(key)) return turns % 2 ? swapAxis(value, horizontalAxes[0]) : value;
  if (key === "rotation") {
    if (!/^(?:[0-9]|1[0-5])$/u.test(value)) throw unsupported();
    return String((Number(value) + 4 * turns) % 16);
  }
  if (key === "shape") {
    if (unsupportedTrackShapes.has(id)) throw unsupported();
    if (fluidTanks.has(id)) {
      const index = tankWindows.indexOf(value);
      if (index >= 0) return tankWindows[(index + turns) % 4];
      if (["plain", "window"].includes(value)) return value;
    }
    if (/(?:^|[:_])rail$/u.test(id) && (!copied || railShapes.includes(value) || ascendingRail.test(value))) return rotateRail(value, turns);
    if (copied && !stairShapes.has(value)) throw unsupported();
  }
  if (key === "face" && isHorizontalDirection(value)) return rotateHorizontal(value, turns);
  if (directionalPropertyName.test(key)) throw unsupported();
  return value;
}

/** Copied material NBT has no catalog. Apply the common state rules and reject opaque shape encodings. */
export function rotateCopiedProperties(id: string, properties: BlockStateProperties, turns: QuarterTurn): BlockStateProperties {
  if (!turns) return properties;
  return Object.fromEntries(Object.entries(properties).map(([key, value]) =>
    isHorizontalDirection(key) ? [rotateHorizontal(key, turns), value] : [key, rotateCuratedProperty(id, key, value, turns, true)]));
}

const reflectedHands = new Map([
  ["left", "right"], ["right", "left"],
  ["inner_left", "inner_right"], ["inner_right", "inner_left"],
  ["outer_left", "outer_right"], ["outer_right", "outer_left"],
]);
const reflectedTankWindows = ["window_nw", "window_sw", "window_se", "window_ne"];
const booleanValues = ["true", "false"];
const copiedSideValues = [...booleanValues, "none", "low", "tall", "side", "up"];
const invariantCopiedFlags = new Set([
  "attached", "berries", "bloom", "can_summon", "conditional", "cracked", "disarmed", "drag", "enabled",
  "extended", "eye", "hanging", "has_book", "has_record", "in_wall", "inverted", "lit", "locked",
  "occupied", "open", "persistent", "powered", "short", "shrieking", "signal_fire", "snowy", "triggered",
  "unstable", "waterlogged",
]);
const invariantCopiedNumbers = new Set([
  "age", "candles", "charges", "delay", "distance", "dusted", "eggs", "flower_amount", "hatch",
  "honey_level", "layers", "level", "moisture", "note", "pickles", "power", "stage",
]);
const invariantCopiedDomains = new Map([
  ["attachment", ["floor", "ceiling", "single_wall", "double_wall"]],
  ["half", ["top", "bottom", "upper", "lower"]],
  ["axis", ["x", "y", "z"]], ["horizontal_axis", ["x", "z"]],
  ["leaves", ["none", "small", "large"]],
  ["part", ["head", "foot"]],
  ["sculk_sensor_phase", ["inactive", "active", "cooldown"]],
  ["thickness", ["tip_merge", "tip", "frustum", "middle", "base"]],
  ["tilt", ["none", "unstable", "partial", "full"]],
]);
const invariantCatalogProperties = new Map([
  ["minecraft:comparator", "mode"],
  ["minecraft:moving_piston", "type"],
  ["minecraft:note_block", "instrument"],
  ["minecraft:piston_head", "type"],
  ["minecraft:scaffolding", "bottom"],
  ["minecraft:structure_block", "mode"],
]);

function reflectCopiedShape(id: string, value: string): string | undefined {
  if (unsupportedTrackShapes.has(id)) return;
  if (fluidTanks.has(id)) {
    if (["plain", "window"].includes(value)) return value;
    return reflectedTankWindows[tankWindows.indexOf(value)];
  }
  if (/(?:^|[:_])rail$/u.test(id)) {
    if (railShapes.includes(value) || ascendingRail.test(value)) return mapRail(value, reflectHorizontalX);
  } else if (stairShapes.has(value)) return reflectedHands.get(value) ?? value;
}

function isEmptyDirectionalDetail(id: string, key: string, value: string): boolean {
  // The complete cake and empty positional slots leave no directional detail to remap.
  if (id === "minecraft:cake" && key === "bites") return value === "0";
  if (id === "minecraft:brewing_stand" && /^has_bottle_[0-2]$/u.test(key)) return value === "false";
  return id === "minecraft:chiseled_bookshelf" && /^slot_[0-5]_occupied$/u.test(key) && value === "false";
}

function isInvariantCopiedValue(id: string, key: string, value: string, domain?: readonly string[]): boolean {
  if (domain && !domain.includes(value)) return false;
  if (invariantCopiedFlags.has(key)) return booleanValues.includes(value);
  if (invariantCopiedNumbers.has(key)) return /^(?:0|[1-9][0-9]*)$/u.test(value);
  if (fluidTanks.has(id) && (key === "top" || key === "bottom")) return booleanValues.includes(value);
  if (invariantCopiedDomains.get(key)?.includes(value)) return true;
  if (invariantCatalogProperties.get(id) === key) return domain !== undefined;
  return isEmptyDirectionalDetail(id, key, value);
}

function reflectCopiedValue(id: string, key: string, value: string, domain?: readonly string[]): string | undefined {
  if (facingFields.includes(key)) return mapFacing(value, reflectHorizontalX);
  if (key === "rotation" && /^(?:[0-9]|1[0-5])$/u.test(value)) return String((16 - Number(value)) % 16);
  if (key === "shape") return reflectCopiedShape(id, value);
  if (key === "hinge" && ["left", "right"].includes(value)) return reflectedHands.get(value);
  if (key === "type") {
    if (["left", "right"].includes(value)) return reflectedHands.get(value);
    if (["single", "top", "bottom", "double"].includes(value)) return value;
  }
  if (key === "face") {
    if (["floor", "wall", "ceiling"].includes(value)) return value;
    if (directions.includes(value)) return isHorizontalDirection(value) ? reflectHorizontalX(value) : value;
  }
  if (directions.includes(key) && copiedSideValues.includes(value)) return value;
  if (isInvariantCopiedValue(id, key, value, domain)) return value;
}

function unsupportedCopiedProperty(id: string, key: string, value: string): Error {
  return new Error(`unsupported_transform: ${id} has ${key}=${value}.`);
}

function isCardinalRotationCycle(cycle: RotationCycle): boolean {
  return cycle.every((key, index) => isHorizontalDirection(key) && rotateHorizontal(key, 1) === cycle[(index + 1) % 4]);
}

function validateCopiedRotationCycles(id: string, properties: BlockStateProperties, cycles: readonly RotationCycle[] = []): void {
  for (const cycle of cycles) {
    // Quarter-turn order alone does not identify the reflection axis for opaque keys.
    if (isCardinalRotationCycle(cycle)) continue;
    const key = cycle.find(key => Object.hasOwn(properties, key));
    if (key !== undefined) throw unsupportedCopiedProperty(id, key, properties[key]);
    throw new Error(`unsupported_transform: ${id} has opaque rotation cycle ${cycle.join(", ")}.`);
  }
}

/** Reflect only copied-state properties with established mirror semantics. */
export function reflectCopiedPropertiesX(id: string, properties: BlockStateProperties,
  catalog?: CopiedStateCatalogEntry): BlockStateProperties {
  const complete = { ...catalog?.defaults, ...properties };
  validateCopiedRotationCycles(id, complete, catalog?.rotationCycles);
  return Object.fromEntries(Object.entries(complete).map(([key, value]) => {
    const next = reflectCopiedValue(id, key, value, ownValue(catalog?.states, key));
    if (next === undefined) throw unsupportedCopiedProperty(id, key, value);
    return [isHorizontalDirection(key) ? reflectHorizontalX(key) : key, next];
  }));
}

function rotateImportedProperty(key: string, value: string, domain: readonly string[] | undefined, turns: QuarterTurn): string {
  if (!domain?.includes(value)) return value;
  if (facingFields.includes(key) && domain.every(side => {
    const next = rotateFacing(side, 1);
    return next !== undefined && domain.includes(next);
  })) return rotateFacing(value, turns) ?? value;
  if (axisFields.includes(key) && turns % 2) {
    for (const pair of horizontalAxes) {
      const allowed: readonly string[] = [...pair, "y"];
      if (pair.every(axis => domain.includes(axis)) && domain.every(axis => allowed.includes(axis))) return swapAxis(value, pair);
    }
  }
  return value;
}

export function hasMatchingRotationDomains(keys: readonly string[], domains: BlockStateDomains): boolean {
  const domain = ownValue(domains, keys[0]);
  // A whole cycle shares one domain so forward and inverse turns are representable.
  return !!domain?.length && keys.every(key => {
    const candidate = ownValue(domains, key);
    return candidate?.length === domain.length && domain.every(value => candidate.includes(value));
  });
}

function rotatePropertyGroup(keys: readonly string[], domains: BlockStateDomains, properties: BlockStateProperties,
  turns: QuarterTurn, destinations: Map<string, string>): void {
  if (!hasMatchingRotationDomains(keys, domains) || keys.some(key => destinations.has(key) ||
      Object.hasOwn(properties, key) && !acceptsBlockProperty(domains, key, properties[key]))) return;
  keys.forEach((key, index) => destinations.set(key, keys[(index + turns) % keys.length]));
}

/** Rotates a state around Y. Imported properties rotate when their catalog domains support the whole cycle. */
export function rotateBlockState(state: string, turns: QuarterTurn, catalogEntry?: (id: string) => BlockRotationCatalogEntry | undefined): string {
  if (!integerInRange(turns, 0, 3)) throw new RangeError("Invalid block state quarter turn.");
  const parsed = parseBlockState(state);
  if (!parsed) throw new TypeError(`Invalid block state ${state}.`);
  const { id, properties } = parsed;
  if (turns === 0) return formatSortedBlockState(id, Object.entries(properties));
  const vanilla = id.startsWith("minecraft:");
  const entry = vanilla ? undefined : catalogEntry?.(id);
  const domains = entry?.states;
  const curated = vanilla || id.startsWith("create:") && entry?.status === "registry";
  const destinations = new Map<string, string>();
  if (entry) {
    if (!curated) {
      for (const cycle of entry.rotationCycles ?? []) {
        if (cycle.length === 4 && new Set(cycle).size === 4) rotatePropertyGroup(cycle, entry.states, properties, turns, destinations);
      }
      rotatePropertyGroup(horizontalDirections, entry.states, properties, turns, destinations);
    }
    if (turns % 2) {
      for (const keys of horizontalAxes) rotatePropertyGroup(keys, entry.states, properties, turns, destinations);
    }
  }
  const entries = Object.entries(properties).map(([key, value]): [string, string] => {
    const target = curated && isHorizontalDirection(key) ? rotateHorizontal(key, turns) : destinations.get(key);
    if (target !== undefined) return [target, value];
    const domain = ownValue(domains, key);
    const next = curated ? rotateCuratedProperty(id, key, value, turns) : rotateImportedProperty(key, value, domain, turns);
    return [key, next];
  });
  return formatSortedBlockState(id, entries);
}
