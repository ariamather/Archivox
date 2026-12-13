import { horizontalDirections as directions } from "./state-rotation.ts";
import { parseBlockState, type BlockStateProperties } from "./blockstates.ts";

export type TemplateVector = [number, number, number];
type Axis = 0 | 1 | 2;

export type TemplatePiece = {
  min: TemplateVector;
  max: TemplateVector;
  uvOffset: TemplateVector;
  faceMask: number;
};

type TemplateSlot = {
  key: string;
  position?: TemplateVector;
  pieces: (properties: BlockStateProperties) => TemplatePiece[];
};

type TemplateStorage = {
  entityId: string;
  materialKey: string;
  itemKey: string;
  slotsKey?: string;
  itemFlagKey?: string;
  defaultMaterial: string;
};

export type TemplateProfile = {
  storage: TemplateStorage;
  properties: Readonly<Record<string, readonly string[]>>;
  slots: readonly TemplateSlot[];
  placementSlot?: string;
};

export { directions };
const waterlogged = ["false", "true"] as const;
const allFaces = 0b111111;

function crop(min: TemplateVector, max: TemplateVector, move: TemplateVector, omit: number): TemplatePiece {
  return {
    min: min.map((value, axis) => (value + move[axis]) / 16) as TemplateVector,
    max: max.map((value, axis) => (value + move[axis]) / 16) as TemplateVector,
    uvOffset: move.map((value) => value === 0 ? 0 : -value / 16) as TemplateVector,
    faceMask: allFaces & ~omit,
  };
}

function face(axis: Axis, positive: boolean) {
  return 1 << (axis * 2 + Number(!positive));
}

const facingVectors: Record<string, [Axis, boolean]> = {
  east: [0, true], west: [0, false], up: [1, true], down: [1, false], south: [2, true], north: [2, false],
};

function panelPieces(properties: BlockStateProperties) {
  const [axis, positive] = facingVectors[properties.facing];
  return [false, true].map((back) => {
    const min: TemplateVector = [0, 0, 0];
    const max: TemplateVector = [16, 16, 16];
    const move: TemplateVector = [0, 0, 0];
    if (positive === back) min[axis] = back ? 14 : 15;
    else max[axis] = back ? 2 : 1;
    if (back) move[axis] = positive ? -13 : 13;
    return crop(min, max, move, face(axis, back !== positive));
  });
}

function stepPieces(properties: BlockStateProperties) {
  const [axis, positive] = facingVectors[properties.facing];
  const upper = properties.half === "top";
  return [false, true].flatMap((front) => [false, true].map((top) => {
    const min: TemplateVector = [0, top ? 12 : 0, 0];
    const max: TemplateVector = [16, top ? 16 : 4, 16];
    const move: TemplateVector = [0, top === upper ? 0 : upper ? 8 : -8, 0];
    if (positive !== front) min[axis] = 12;
    else max[axis] = 4;
    if (front) move[axis] = positive ? 8 : -8;
    return crop(min, max, move, face(axis, front === positive) | face(1, !top));
  }));
}

function octantPieces(position: TemplateVector) {
  return Array.from({ length: 8 }, (_, index) => {
    const half = [index & 1, (index >> 1) & 1, (index >> 2) & 1];
    const min = half.map((value) => value * 12) as TemplateVector;
    const max = min.map((value) => value + 4) as TemplateVector;
    const move = min.map((value, axis) => position[axis] * 8 + half[axis] * 4 - value) as TemplateVector;
    return crop(min, max, move, face(0, half[0] === 0) | face(1, half[1] === 0) | face(2, half[2] === 0));
  });
}

const createStorage: TemplateStorage = {
  entityId: "create:copycat", materialKey: "Material", itemKey: "Item", defaultMaterial: "create:copycat_base",
};

const byteSlots = Array.from({ length: 8 }, (_, index): TemplateSlot => {
  const x = index & 1;
  const y = (index >> 1) & 1;
  const z = (index >> 2) & 1;
  const position: TemplateVector = [x, y, z];
  return {
    key: `${y ? "top" : "bottom"}_${z ? "south" : "north"}${x ? "east" : "west"}`,
    position,
    pieces: () => octantPieces(position),
  };
});

// Runtime-only shapes in Create 6.0.8 and Copycats+ 3.0.7 for Java 1.20.1.
// Other JARs still use the static resource catalog and keep opaque NBT unchanged.
const templates = new Map<string, TemplateProfile>([
  ["create:copycat_panel", {
    storage: createStorage, properties: { facing: ["up", "down", ...directions], waterlogged },
    slots: [{ key: "material", pieces: panelPieces }],
  }],
  ["create:copycat_step", {
    storage: createStorage, properties: { facing: ["south", "west", "north", "east"], half: ["bottom", "top"], waterlogged },
    slots: [{ key: "material", pieces: stepPieces }],
  }],
  ["copycats:copycat_byte", {
    storage: {
      entityId: "copycats:multistate_copycat", slotsKey: "material_data", materialKey: "material", itemKey: "consumedItem",
      itemFlagKey: "enableCT", defaultMaterial: "create:copycat_base",
    },
    properties: { waterlogged }, slots: byteSlots, placementSlot: byteSlots[0].key,
  }],
]);

export function templateProfile(blockId: string) {
  return templates.get(blockId);
}

// Copycats+ 3.0.7 registers these properties in Java. Its blockstate JSON has a single empty variant.
export const byteRuntimeStates = Object.fromEntries(["waterlogged", ...byteSlots.map(slot => slot.key)]
  .map(key => [key, ["false", "true"]]));

export function assertOccupiedCopycatByte(state: string): void {
  if (state !== "copycats:copycat_byte" && !state.startsWith("copycats:copycat_byte[")) return;
  const properties = parseBlockState(state)?.properties;
  if (!byteSlots.some(({ key }) => properties?.[key] === "true")) {
    throw new Error("copycats:copycat_byte needs at least one occupied slot. Set a slot such as bottom_northwest=true.");
  }
}
