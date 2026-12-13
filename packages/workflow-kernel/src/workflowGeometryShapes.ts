import type { Position, PartBox } from "../../core/src/parts.ts";
import { blockCatalogData } from "./blockCatalogData.ts";
import { parseBlockState } from "../../mod-resources/src/blockstates.ts";
import { blockTemplate } from "../../mod-resources/src/block-templates.ts";
import { blockPreviewGeometry, type BlockPreviewResource } from "../../mod-resources/src/models.ts";
import { integerInRange } from "./workflowNumbers.ts";

export type HorizontalAxis = "x" | "z";
type Cardinal = "north" | "east" | "south" | "west";
const cardinal = ["north", "east", "south", "west"] as const;
const offsets: Record<Cardinal, Position> = {
  north: { x: 0, y: 0, z: -1 }, east: { x: 1, y: 0, z: 0 },
  south: { x: 0, y: 0, z: 1 }, west: { x: -1, y: 0, z: 0 },
};

export function facingVector(facing: string | undefined): Position {
  return offsets[facing as Cardinal] ?? offsets.north;
}

const box = (x: number, y: number, z: number, x1: number, y1: number, z1: number): PartBox =>
  ({ min: { x, y, z }, max: { x: x1, y: y1, z: z1 } });
const cube = box(0, 0, 0, 1, 1, 1);
const catalogCubes = new Set(blockCatalogData.blocks.filter(row => row[5].includes("full")).map(row => row[0]));
const thickness = 3 / 16;

export interface WorkflowShape {
  id: string;
  properties: Readonly<Record<string, string>>;
  boxes: readonly PartBox[];
  walkBoxes: readonly PartBox[];
  passable: boolean;
  glass: boolean;
  full: boolean;
  height: number;
  approximation?: "preview" | "unmodeled";
}

export function workflowDoor(name: string): boolean {
  return name.endsWith("_door") || name === "door";
}

const thinLayer = /(?:^|:)\w+_(?:carpet|pressure_plate)$/;
const snowLayer = /(?:^|:)snow$/;

export function bottomStair({ id, properties }: WorkflowShape): boolean {
  return id.endsWith("_stairs") && properties.half !== "top";
}

export function workflowThreshold(shape: WorkflowShape): boolean {
  const { id, properties } = shape;
  return thinLayer.test(id) || snowLayer.test(id) || bottomStair(shape)
    || id.endsWith("_slab") && (properties.type === undefined || properties.type === "bottom");
}

const panels: Record<Cardinal, PartBox> = {
  east: box(0, 0, 0, thickness, 1, 1), west: box(1 - thickness, 0, 0, 1, 1, 1),
  south: box(0, 0, 0, 1, 1, thickness), north: box(0, 0, 1 - thickness, 1, 1, 1),
};
const sidePanel = (side: string) => panels[side as Cardinal] ?? panels.north;

function doorPanel(properties: WorkflowShape["properties"]): PartBox {
  const facing = cardinal.indexOf(properties.facing as Cardinal);
  const turn = properties.open === "true" ? (properties.hinge === "right" ? 3 : 1) : 0;
  return sidePanel(cardinal[(Math.max(0, facing) + turn) % 4]);
}

function stairs(p: WorkflowShape["properties"]): PartBox[] {
  const inverted = p.half === "top";
  const parts = [box(0, inverted ? 0.5 : 0, 0, 1, inverted ? 1 : 0.5, 1)];
  const direction = facingVector(p.facing);
  const turn = p.shape ?? "straight";
  for (const x of [0, 0.5]) for (const z of [0, 0.5]) {
    const front = direction.x * (x - 0.25) + direction.z * (z - 0.25) > 0;
    const left = direction.z * (x - 0.25) - direction.x * (z - 0.25) > 0;
    const inside = left === turn.endsWith("left");
    if (turn.startsWith("inner") ? front || inside : turn.startsWith("outer") ? front && inside : front) {
      parts.push(box(x, inverted ? 0 : 0.5, z, x + 0.5, inverted ? 0.5 : 1, z + 0.5));
    }
  }
  return parts;
}

const arms = [
  ["north", "z", 0, 0.5], ["south", "z", 0.5, 1],
  ["west", "x", 0, 0.5], ["east", "x", 0.5, 1],
] as const;

function connections(name: string, p: WorkflowShape["properties"]): PartBox[] {
  const pane = /(?:pane|iron_bars)$/.test(name), wall = name.endsWith("_wall");
  const width = pane ? 1 / 16 : wall ? 3 / 16 : 1 / 8;
  const lower = 0.5 - width, upper = 0.5 + width, height = pane ? 1 : 1.5;
  const boxes = wall && p.up === "false" ? [] : [box(lower, 0, lower, upper, height, upper)];
  for (const [side, axis, start, end] of arms) {
    if (!["true", "low", "tall"].includes(p[side])) continue;
    const arm = box(lower, 0, lower, upper, height, upper);
    arm.min[axis] = start;
    arm.max[axis] = end;
    boxes.push(arm);
  }
  return boxes;
}

/** Template material only changes appearance. Each occupied slot is a solid cuboid. */
function templateBoxes(id: string, properties: Record<string, string>, dataVersion?: number) {
  const profile = blockTemplate(id, dataVersion);
  if (!profile) return;
  const effective = { ...properties };
  for (const [key, values] of Object.entries(profile.properties)) {
    effective[key] ??= values[0];
    if (!values.includes(effective[key])) return;
  }
  const boxes = [];
  for (const slot of profile.slots) {
    if (slot.position && effective[slot.key] !== "true") continue;
    const pieces = slot.pieces(effective);
    const low = (axis: number) => Math.min(...pieces.map(p => p.min[axis]));
    const high = (axis: number) => Math.max(...pieces.map(p => p.max[axis]));
    boxes.push(box(low(0), low(1), low(2), high(0), high(1), high(2)));
  }
  return profile.placementSlot && boxes.length === profile.slots.length ? [cube] : boxes;
}

type StaticModel = (p: WorkflowShape["properties"], name: string) => PartBox[];
const staticModels: readonly (readonly [matches: (name: string) => boolean, model: StaticModel])[] = [
  [name => thinLayer.test(name), () => [box(0, 0, 0, 1, 1 / 16, 1)]],
  [name => name === "snow", p => {
    const layers = Number(p.layers ?? 1);
    return [box(0, 0, 0, 1, integerInRange(layers, 1, 8) ? layers / 8 : 1 / 8, 1)];
  }],
  [name => name.endsWith("_slab"), p => {
    if (p.type === "double") return [cube];
    const bottom = p.type === "top" ? 0.5 : 0;
    return [box(0, bottom, 0, 1, bottom + 0.5, 1)];
  }],
  [name => name.endsWith("_stairs"), stairs],
  [workflowDoor, p => [doorPanel(p)]],
  [name => name.endsWith("_trapdoor"), p => {
    const bottom = p.half === "top" ? 1 - thickness : 0;
    return [p.open === "true" ? sidePanel(p.facing) : box(0, bottom, 0, 1, bottom + thickness, 1)];
  }],
  [name => /(?:_glass_pane|^glass_pane|iron_bars|_fence|_wall)$/.test(name), (p, name) => connections(name, p)],
  [name => name.endsWith("_bed"), () => [box(0, 0, 0, 1, 9 / 16, 1)]],
  [name => /^(?:trapped_|ender_)?chest$/.test(name), () => [box(1 / 16, 0, 1 / 16, 15 / 16, 14 / 16, 15 / 16)]],
  [name => /^(?:soul_)?lantern$/.test(name), p => {
    const y = p.hanging === "true" ? 0.35 : 0;
    return [box(0.28, y, 0.28, 0.72, y + 0.55, 0.72), box(0.43, y + 0.55, 0.46, 0.57, y + 0.64, 0.54)];
  }],
];

function staticBoxes(id: string, name: string, p: Record<string, string>, passable: boolean, glass: boolean) {
  if (passable) return [];
  const model = staticModels.find(([matches]) => matches(name));
  if (model) return model[1](p, name);
  if (id === "create:shaft") {
    const shaft = box(0.375, 0.375, 0.375, 0.625, 0.625, 0.625);
    const axis = p.axis === "x" || p.axis === "z" ? p.axis : "y";
    shaft.min[axis] = 0;
    shaft.max[axis] = 1;
    return [shaft];
  }
  if (catalogCubes.has(name) || glass) return [cube];
}

/** Returns cloneable local-space solid boxes, preferring the loaded block model when available. */
export function workflowShape(state: string, previews?: ReadonlyMap<string, BlockPreviewResource>, dataVersion?: number): WorkflowShape {
  const qualified = state.split("[", 1)[0].includes(":") ? state : `minecraft:${state}`;
  const { id, properties: p } = parseBlockState(qualified) ?? { id: qualified, properties: {} };
  const name = id.split(":").at(-1)!;
  const glass = /(?:^|_)(?:glass|glass_pane)$/.test(name);
  const passable = /^(?:air|cave_air|void_air|water|lava|redstone_wire|(?:.*_)?(?:torch|wall_torch)|tripwire|lever|vine|(?:cave_vines|weeping_vines|twisting_vines)(?:_plant)?|hanging_roots|glow_lichen)$/.test(name);
  const template = templateBoxes(id, p, dataVersion);
  const model = blockPreviewGeometry(previews?.get(id), qualified);
  const preview = model?.boxes.length ? model.boxes.map(({ min, max }) => box(...min, ...max)) : undefined;
  const analytic = staticBoxes(id, name, p, passable, glass);
  const boxes = template ?? preview ?? analytic ?? [cube];
  // Named movement uses known collision shapes even when the resource pack draws a different model.
  const measured = template ?? (id.startsWith("minecraft:") ? analytic : undefined);
  const walkBoxes = measured ?? boxes;
  const approximation = measured ? undefined : preview ? "preview" : "unmodeled";
  const full = boxes.length === 1 && (["x", "y", "z"] as const).every(axis => boxes[0].min[axis] === 0 && boxes[0].max[axis] === 1);
  const heightOf = (boxes: readonly PartBox[]) => boxes.reduce((highest, box) => Math.max(highest, box.max.y), 0);
  const height = Math.max(heightOf(boxes), heightOf(walkBoxes));
  return { id, properties: p, boxes, walkBoxes, passable, glass, full, height, approximation };
}

const mirrorDirections: Record<HorizontalAxis, Record<string, string>> = {
  x: { east: "west", west: "east" }, z: { north: "south", south: "north" },
};
const oppositeHands = new Map([["left", "right"], ["right", "left"]]);
/** Returns properties and occupied shape under a horizontal reflection in cell-center coordinates. */
export function mirroredShapeKey(shape: WorkflowShape, axis?: HorizontalAxis): string {
  const mapping = axis && mirrorDirections[axis];
  const swap = (value: string) => mapping?.[value] ?? value;
  const properties = Object.entries(shape.properties).map(([name, value]) => {
    if (axis && name === "rotation" && /^\d+$/.test(value)) value = String(((axis === "z" ? 8 : 0) - Number(value) + 32) % 16);
    else if (axis && ["hinge", "shape", "type"].includes(name) && !["north_south", "east_west"].includes(value)) {
      value = value.split("_").map(part => oppositeHands.get(part) ?? swap(part)).join("_");
    } else if (["facing", "orientation"].includes(name)) value = value.split("_").map(swap).join("_");
    const mirroredName = shape.id === "copycats:copycat_byte" ? name.replace(/north|south|east|west/g, swap) : swap(name);
    return `${mirroredName}=${value}`;
  }).sort();
  const boxes = shape.boxes.map(({ min, max }) => {
    const low = { ...min }, high = { ...max };
    if (axis) { low[axis] = 1 - max[axis]; high[axis] = 1 - min[axis]; }
    return [low.x, low.y, low.z, high.x, high.y, high.z].map(value => Math.round(value * 1e5)).join(",");
  }).sort();
  return `${properties.join(",")}|${boxes.join(";")}`;
}
