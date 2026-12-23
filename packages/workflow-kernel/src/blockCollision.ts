import type { PartBox } from "../../core/src/parts.ts";
import {
  box16, cardinals, catalogFull, connection, fullCell, glassBlock, lanternBoxes, panelBox, passableBlock,
  slabBox, stairBoxes, turnBox, type BlockFacts, type Family,
} from "./blockGeometry.ts";

type CollisionModel = (b: BlockFacts) => readonly PartBox[] | undefined;
const booleans = ["true", "false"];
const halves = ["bottom", "top"];

function valid(value: string | undefined, allowed: readonly string[]): boolean {
  return value === undefined || allowed.includes(value);
}

function facingIsValid(b: BlockFacts): boolean {
  return valid(b.properties.facing, cardinals);
}

function door(b: BlockFacts): readonly PartBox[] | undefined {
  const p = b.properties;
  if (facingIsValid(b) && valid(p.open, booleans) && valid(p.hinge, ["left", "right"]) && valid(p.half, ["upper", "lower"])) {
    return [panelBox(b)];
  }
}

function trapdoor(b: BlockFacts): readonly PartBox[] | undefined {
  const p = b.properties;
  if (facingIsValid(b) && valid(p.open, booleans) && valid(p.half, halves)) return [panelBox(b)];
}

const gateBar = box16(0, 0, 6, 16, 24, 10);

function gate(b: BlockFacts): readonly PartBox[] | undefined {
  const p = b.properties;
  if (facingIsValid(b) && valid(p.open, booleans) && valid(p.in_wall, booleans)) {
    return b.open ? [] : [turnBox(gateBar, b.facing)];
  }
}

function validConnections(b: BlockFacts, allowed: readonly string[]): boolean {
  return cardinals.every(direction => valid(b.properties[direction], allowed));
}

function connectedBoxes(b: BlockFacts, width: number, height: number): readonly PartBox[] | undefined {
  if (!validConnections(b, booleans)) return undefined;
  const low = 8 - width, high = 8 + width;
  const arm = box16(low, 0, 0, high, height, 8);
  const boxes = [box16(low, 0, low, high, height, high)];
  for (const direction of cardinals) {
    if (connection(b, direction) !== "none") boxes.push(turnBox(arm, direction));
  }
  return boxes;
}

const wallPost = box16(4, 0, 4, 12, 24, 12);
const wallArm = box16(5, 0, 0, 11, 24, 11);

function wall(b: BlockFacts): readonly PartBox[] | undefined {
  if (!validConnections(b, ["none", "low", "tall"]) || !valid(b.properties.up, booleans)) return undefined;
  const boxes = b.up ? [wallPost] : [];
  for (const direction of cardinals) {
    if (connection(b, direction) !== "none") boxes.push(turnBox(wallArm, direction));
  }
  return boxes;
}

const chestSingle = box16(1, 0, 1, 15, 14, 15);
const chestLeft = box16(1, 0, 1, 16, 14, 15);
const chestRight = box16(0, 0, 1, 15, 14, 15);
const chestBoxes = { single: chestSingle, left: chestLeft, right: chestRight };

function chest(b: BlockFacts): readonly PartBox[] | undefined {
  const types = b.name === "ender_chest" ? ["single"] : ["single", "left", "right"];
  if (facingIsValid(b) && valid(b.properties.type, types)) return [turnBox(chestBoxes[b.chest], b.facing)];
}

const bedBase = box16(0, 3, 0, 16, 9, 16);
const bedHead = [box16(0, 0, 0, 3, 3, 3), box16(13, 0, 0, 16, 3, 3)];
const bedFoot = [box16(0, 0, 13, 3, 3, 16), box16(13, 0, 13, 16, 3, 16)];

function bed(b: BlockFacts): readonly PartBox[] | undefined {
  if (facingIsValid(b) && valid(b.properties.part, ["head", "foot"])) {
    return [bedBase, ...(b.head ? bedHead : bedFoot)].map(box => turnBox(box, b.facing));
  }
}

function snow(b: BlockFacts): readonly PartBox[] | undefined {
  if (!Number.isFinite(b.layers)) return undefined;
  return b.layers === 1 ? [] : [box16(0, 0, 0, 16, 2 * (b.layers - 1), 16)];
}

function pressurePlate(b: BlockFacts): readonly PartBox[] | undefined {
  if (valid(b.properties.powered, booleans) && /^(?:[0-9]|1[0-5])$/.test(b.properties.power ?? "0")) return [];
}

function stairs(b: BlockFacts): readonly PartBox[] | undefined {
  const p = b.properties;
  if (facingIsValid(b) && valid(p.half, halves) &&
      valid(p.shape, ["straight", "inner_left", "inner_right", "outer_left", "outer_right"])) return stairBoxes(p);
}

function slab(b: BlockFacts): readonly PartBox[] | undefined {
  if (valid(b.properties.type, ["bottom", "top", "double"])) return [slabBox(b.properties)];
}

function sign(b: BlockFacts): readonly PartBox[] | undefined {
  if (Number.isFinite(b.rotation) && valid(b.properties.attached, booleans)) return [];
}

const signBeam = box16(0, 14, 6, 16, 16, 10);

function wallHangingSign(b: BlockFacts): readonly PartBox[] | undefined {
  if (facingIsValid(b)) return [turnBox(signBeam, b.facing)];
}

const carpet = box16(0, 0, 0, 16, 1, 16);
const models: Readonly<Record<Exclude<Family, "other">, CollisionModel>> = {
  door, trapdoor, gate, wall, chest, bed, snow, stairs, slab, sign, hangingSign: sign, wallHangingSign,
  fence: b => connectedBoxes(b, 2, 24),
  pane: b => connectedBoxes(b, 1, 16),
  bars: b => connectedBoxes(b, 1, 16),
  carpet: () => [carpet],
  plate: pressurePlate,
  wallSign: b => facingIsValid(b) ? [] : undefined,
  lantern: b => lanternBoxes(b.properties),
};

/** Returns exact or previously modeled local collision boxes, or undefined for an unmodeled state. */
export function vanillaCollision(b: BlockFacts): readonly PartBox[] | undefined {
  if (!b.vanilla) return undefined;
  if (b.family !== "other") return models[b.family](b);
  if (passableBlock(b.name)) return [];
  if (catalogFull(b.name) || glassBlock(b.name)) return [fullCell];
}
