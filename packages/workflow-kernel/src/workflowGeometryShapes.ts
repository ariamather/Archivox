import type { PartBox } from "../../core/src/parts.ts";
import { blockTemplate } from "../../mod-resources/src/block-templates.ts";
import { blockPreviewGeometry, type BlockPreviewResource } from "../../mod-resources/src/models.ts";
import {
  box16, catalogFull, connection, decodeBlockState, fullCell as cube, glassBlock, lanternBoxes,
  localBox as box, panelBox, passableBlock, shaftBox, slabBox, stairBoxes, thinLayer,
  vanillaFamily, type BlockFacts, type Props,
} from "./blockGeometry.ts";
import { stairOccupancy } from "./stairOccupancy.ts";
import { integerInRange } from "./workflowNumbers.ts";

export { facingVector } from "./blockGeometry.ts";
export type HorizontalAxis = "x" | "z";

export interface WorkflowShape {
  id: string;
  properties: Props;
  boxes: readonly PartBox[];
  walkBoxes: readonly PartBox[];
  passable: boolean;
  glass: boolean;
  full: boolean;
  height: number;
  approximation?: "preview" | "unmodeled";
  nonGridStair?: true;
}

export function workflowDoor(name: string): boolean {
  return name.endsWith("_door") || name === "door";
}

type ShapeState = Pick<WorkflowShape, "id" | "properties">;

export function bottomStair({ id, properties }: ShapeState): boolean {
  return id.endsWith("_stairs") && properties.half !== "top";
}

const arms = [
  ["north", "z", 0, 0.5], ["south", "z", 0.5, 1],
  ["west", "x", 0, 0.5], ["east", "x", 0.5, 1],
] as const;

function connections(b: BlockFacts): PartBox[] {
  const { name } = b;
  const pane = /(?:pane|iron_bars)$/.test(name), wall = name.endsWith("_wall");
  const width = pane ? 1 / 16 : wall ? 3 / 16 : 1 / 8;
  const lower = 0.5 - width, upper = 0.5 + width, height = pane ? 1 : 1.5;
  const boxes = wall && !b.up ? [] : [box(lower, 0, lower, upper, height, upper)];
  for (const [side, axis, start, end] of arms) {
    if (connection(b, side) === "none") continue;
    const arm = box(lower, 0, lower, upper, height, upper);
    arm.min[axis] = start;
    arm.max[axis] = end;
    boxes.push(arm);
  }
  return boxes;
}

/** Template material only changes appearance. Each occupied slot is a solid cuboid. */
function templateBoxes(id: string, properties: Props, dataVersion?: number) {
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

type StaticModel = (facts: BlockFacts) => PartBox[];
const staticModels: readonly (readonly [matches: (name: string) => boolean, model: StaticModel])[] = [
  [name => thinLayer.test(name), () => [box16(0, 0, 0, 16, 1, 16)]],
  [name => name === "snow", b => {
    const layers = Number(b.properties.layers ?? 1);
    return [box16(0, 0, 0, 16, integerInRange(layers, 1, 8) ? 2 * layers : 2, 16)];
  }],
  [name => name.endsWith("_slab"), b => [slabBox(b.properties)]],
  [name => name.endsWith("_stairs"), b => stairBoxes(b.properties)],
  [name => workflowDoor(name) || name.endsWith("_trapdoor"), b => [panelBox(b)]],
  [name => /(?:_glass_pane|^glass_pane|iron_bars|_fence|_wall)$/.test(name), connections],
  [name => name.endsWith("_bed"), () => [box16(0, 0, 0, 16, 9, 16)]],
  [name => /^(?:trapped_|ender_)?chest$/.test(name), () => [box16(1, 0, 1, 15, 14, 15)]],
  [name => /^(?:soul_)?lantern$/.test(name), b => lanternBoxes(b.properties)],
];

function staticBoxes(b: BlockFacts, passable: boolean, glass: boolean) {
  if (passable) return [];
  const model = staticModels.find(([matches]) => matches(b.name));
  if (model) return model[1](b);
  if (b.id === "create:shaft") return [shaftBox(b.properties)];
  if (catalogFull(b.name) || glass) return [cube];
}

type ShapeSources = {
  facts: BlockFacts;
  projection: WorkflowShape;
  template?: readonly PartBox[];
  preview?: readonly PartBox[];
};

/** Resolves template, resource and construction geometry from the same state. */
export function shapeSources(state: string, previews?: ReadonlyMap<string, BlockPreviewResource>, dataVersion?: number): ShapeSources {
  const facts = decodeBlockState(state);
  const { qualified, id, name, properties: p } = facts;
  const glass = glassBlock(name);
  const passable = passableBlock(name);
  const template = templateBoxes(id, p, dataVersion);
  const model = blockPreviewGeometry(previews?.get(id), qualified);
  const nonGridStair = !template && facts.family === "stairs" && model?.boxes.some(({ complex }) => complex);
  const preview = model?.boxes.length ? model.boxes.map(({ min, max }) => box(...min, ...max)) : undefined;
  const analytic = staticBoxes(facts, passable, glass);
  const boxes = template ?? preview ?? analytic ?? [cube];
  // Named movement uses known collision shapes even when the resource pack draws a different model.
  const measured = template ?? (id.startsWith("minecraft:") ? analytic : undefined);
  const walkBoxes = measured ?? boxes;
  const approximation = measured ? undefined : preview ? "preview" : "unmodeled";
  const full = boxes.length === 1 && (["x", "y", "z"] as const).every(axis => boxes[0].min[axis] === 0 && boxes[0].max[axis] === 1);
  const heightOf = (boxes: readonly PartBox[]) => boxes.reduce((highest, box) => Math.max(highest, box.max.y), 0);
  const height = Math.max(heightOf(boxes), heightOf(walkBoxes));
  const projection: WorkflowShape = { id, properties: p, boxes, walkBoxes, passable, glass, full, height, approximation,
    ...(nonGridStair && { nonGridStair: true }) };
  return { facts, projection, template, preview };
}

/** Returns the original cloneable construction and structure projection. */
export function workflowShape(state: string, previews?: ReadonlyMap<string, BlockPreviewResource>, dataVersion?: number): WorkflowShape {
  return shapeSources(state, previews, dataVersion).projection;
}

const mirrorDirections: Record<HorizontalAxis, Record<string, string>> = {
  x: { east: "west", west: "east" }, z: { north: "south", south: "north" },
};
const oppositeHands = new Map([["left", "right"], ["right", "left"]]);
/** Returns properties and occupied shape under a horizontal reflection in cell-center coordinates. */
export function mirroredShapeKey(shape: Pick<WorkflowShape, "id" | "properties" | "boxes" | "nonGridStair">, axis?: HorizontalAxis): string {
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
  if (vanillaFamily(shape.id) === "stairs" && !shape.nonGridStair) {
    const occupancy = stairOccupancy(shape.boxes, axis);
    if (occupancy !== undefined) return `${properties.join(",")}|oct:${occupancy}`;
  }
  const boxes = shape.boxes.map(({ min, max }) => {
    const low = { ...min }, high = { ...max };
    if (axis) { low[axis] = 1 - max[axis]; high[axis] = 1 - min[axis]; }
    return [low.x, low.y, low.z, high.x, high.y, high.z].map(value => Math.round(value * 1e5)).join(",");
  }).sort();
  return `${properties.join(",")}|${boxes.join(";")}`;
}
