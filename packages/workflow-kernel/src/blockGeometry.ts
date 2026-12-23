import type { PartBox, Position } from "../../core/src/parts.ts";
import { parseBlockState } from "../../mod-resources/src/blockstates.ts";
import { blockCatalogData } from "./blockCatalogData.ts";
import { integerInRange } from "./workflowNumbers.ts";

export type Cardinal = "north" | "east" | "south" | "west";
export type Props = Readonly<Record<string, string>>;
export type Family = "door" | "trapdoor" | "gate" | "fence" | "wall" | "pane" | "bars"
  | "snow" | "carpet" | "plate" | "chest" | "bed" | "sign" | "wallSign"
  | "hangingSign" | "wallHangingSign" | "stairs" | "slab" | "lantern" | "other";

export type BlockFacts = Readonly<{
  qualified: string; id: string; name: string; properties: Props;
  vanilla: boolean; family: Family; facing: Cardinal; open: boolean; rightHinge: boolean;
  top: boolean; inWall: boolean; up: boolean; layers: number; rotation: number;
  attached: boolean; chest: "single" | "left" | "right"; head: boolean;
}>;

export const cardinals = ["north", "east", "south", "west"] as const;
const offsets: Readonly<Record<Cardinal, Position>> = {
  north: { x: 0, y: 0, z: -1 }, east: { x: 1, y: 0, z: 0 },
  south: { x: 0, y: 0, z: 1 }, west: { x: -1, y: 0, z: 0 },
};

const families: readonly (readonly [RegExp, Family])[] = [
  [/_wall_hanging_sign$/, "wallHangingSign"], [/_hanging_sign$/, "hangingSign"],
  [/_wall_sign$/, "wallSign"], [/_sign$/, "sign"],
  [/_trapdoor$/, "trapdoor"], [/_door$/, "door"],
  [/_fence_gate$/, "gate"], [/_fence$/, "fence"], [/_wall$/, "wall"],
  [/^iron_bars$/, "bars"], [/(?:^|_)glass_pane$/, "pane"],
  [/^snow$/, "snow"], [/_carpet$/, "carpet"], [/_pressure_plate$/, "plate"],
  [/^(?:trapped_|ender_)?chest$/, "chest"], [/_bed$/, "bed"],
  [/_stairs$/, "stairs"], [/_slab$/, "slab"], [/^(?:soul_)?lantern$/, "lantern"],
];

const minecraft = "minecraft:";
const catalog: ReadonlyMap<string, { family: Family; full: boolean; wood: boolean; rotation?: string }> =
  new Map(blockCatalogData.blocks.map(([name, , , , defaults, tags, material]) => [
    name, { family: families.find(([pattern]) => pattern.test(name))?.[1] ?? "other",
      full: tags.includes("full"), wood: material === "wood", rotation: defaults.rotation },
  ]));

function vanillaEntry(id: string) {
  if (id.startsWith(minecraft)) return catalog.get(id.slice(minecraft.length));
}

export function vanillaFamily(id: string): Family {
  return vanillaEntry(id)?.family ?? "other";
}

export function woodenDoor(id: string): boolean {
  const entry = vanillaEntry(id);
  return entry?.family === "door" && entry.wood;
}

export function catalogFull(name: string): boolean {
  return catalog.get(name)?.full === true;
}

export const thinLayer = /(?:^|:)\w+_(?:carpet|pressure_plate)$/;
export const glassBlock = (name: string) => /(?:^|_)(?:glass|glass_pane)$/.test(name);
export const passableBlock = (name: string) =>
  /^(?:air|cave_air|void_air|water|lava|redstone_wire|(?:.*_)?(?:torch|wall_torch)|tripwire|lever|vine|(?:cave_vines|weeping_vines|twisting_vines)(?:_plant)?|hanging_roots|glow_lichen)$/.test(name);

function cardinal(value: string | undefined): Cardinal {
  return Object.hasOwn(offsets, value ?? "") ? value as Cardinal : "north";
}

export function facingVector(facing: string | undefined): Position {
  return offsets[cardinal(facing)];
}

function boundedInteger(value: string, min: number, max: number): number {
  const numeric = Number(value);
  return /^(?:0|[1-9]\d*)$/.test(value) && integerInRange(numeric, min, max) ? numeric : NaN;
}

export function decodeBlockState(state: string): BlockFacts {
  const qualified = state.split("[", 1)[0].includes(":") ? state : minecraft + state;
  const parsed = parseBlockState(qualified);
  const { id, properties } = parsed ?? { id: qualified, properties: {} };
  const name = id.split(":").at(-1)!;
  const entry = parsed && vanillaEntry(id);
  const family = entry ? entry.family : "other";
  return {
    qualified, id, name, properties, vanilla: !!entry, family, facing: cardinal(properties.facing),
    open: properties.open === "true", rightHinge: properties.hinge === "right",
    top: properties.half === (family === "door" ? "upper" : "top"),
    inWall: properties.in_wall === "true", up: properties.up !== "false",
    layers: boundedInteger(properties.layers ?? "1", 1, 8),
    rotation: boundedInteger(properties.rotation ?? (entry ? entry.rotation : undefined) ?? "0", 0, 15),
    attached: properties.attached === "true",
    chest: properties.type === "left" || properties.type === "right" ? properties.type : "single",
    head: properties.part === "head",
  };
}

export function connection(b: BlockFacts, dir: Cardinal): "none" | "low" | "tall" {
  const value = b.properties[dir];
  if (value === "tall") return "tall";
  return value === "low" || value === "true" ? "low" : "none";
}

export function localBox(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): PartBox {
  return { min: { x: x0, y: y0, z: z0 }, max: { x: x1, y: y1, z: z1 } };
}

export function box16(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): PartBox {
  return localBox(x0 / 16, y0 / 16, z0 / 16, x1 / 16, y1 / 16, z1 / 16);
}

export const fullCell = box16(0, 0, 0, 16, 16, 16);

export function turnBox(box: PartBox, facing: Cardinal): PartBox {
  let { min, max } = box;
  for (let turn = 0; turn < cardinals.indexOf(facing); turn++) {
    const rotated = localBox(1 - max.z, min.y, min.x, 1 - min.z, max.y, max.x);
    ({ min, max } = rotated);
  }
  return { min: { ...min }, max: { ...max } };
}

const closedPanel = box16(0, 0, 13, 16, 16, 16);

export function panelBox(b: BlockFacts): PartBox {
  if (b.name.endsWith("_trapdoor")) {
    if (b.open) return turnBox(closedPanel, b.facing);
    return b.top ? box16(0, 13, 0, 16, 16, 16) : box16(0, 0, 0, 16, 3, 16);
  }
  const facing = cardinals.indexOf(b.facing);
  const turn = b.open ? (b.rightHinge ? 3 : 1) : 0;
  return turnBox(closedPanel, cardinals[(facing + turn) % 4]);
}

export function stairBoxes(p: Props): PartBox[] {
  const inverted = p.half === "top";
  const parts = [localBox(0, inverted ? 0.5 : 0, 0, 1, inverted ? 1 : 0.5, 1)];
  const direction = facingVector(p.facing);
  const turn = p.shape ?? "straight";
  for (const x of [0, 0.5]) for (const z of [0, 0.5]) {
    const front = direction.x * (x - 0.25) + direction.z * (z - 0.25) > 0;
    const left = direction.z * (x - 0.25) - direction.x * (z - 0.25) > 0;
    const inside = left === turn.endsWith("left");
    if (turn.startsWith("inner") ? front || inside : turn.startsWith("outer") ? front && inside : front) {
      parts.push(localBox(x, inverted ? 0 : 0.5, z, x + 0.5, inverted ? 0.5 : 1, z + 0.5));
    }
  }
  return parts;
}

export function slabBox(p: Props): PartBox {
  if (p.type === "double") return fullCell;
  const bottom = p.type === "top" ? 8 : 0;
  return box16(0, bottom, 0, 16, bottom + 8, 16);
}

export function lanternBoxes(p: Props): PartBox[] {
  const y = p.hanging === "true" ? 0.35 : 0;
  return [localBox(0.28, y, 0.28, 0.72, y + 0.55, 0.72), localBox(0.43, y + 0.55, 0.46, 0.57, y + 0.64, 0.54)];
}

export function shaftBox(p: Props): PartBox {
  const shaft = box16(6, 6, 6, 10, 10, 10);
  const axis = p.axis === "x" || p.axis === "z" ? p.axis : "y";
  shaft.min[axis] = 0;
  shaft.max[axis] = 1;
  return shaft;
}
