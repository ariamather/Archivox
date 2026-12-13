import type { SceneBlock } from "../../core/src/index.ts";
import { asCompound, Int8, readBlockEntity, writeBlockEntity, type CompoundTag } from "../../schematic/src/block-entity.ts";
import { java1201PropertyDomains, javaBlockState } from "../../schematic/src/java-catalog.ts";
import { acceptsBlockProperty, formatBlockState, propertyToken, parseBlockState, type BlockStateProperties } from "./blockstates.ts";
import { isHorizontalDirection, reflectCopiedPropertiesX, reflectHorizontalX, rotateHorizontal, rotateCopiedProperties,
  type CopiedStateCatalogEntry, type HorizontalDirection, type QuarterTurn } from "./state-rotation.ts";
import { templateProfile, type TemplatePiece, type TemplateProfile, type TemplateVector } from "./template-profiles.ts";
import { isNamespacedBlockId } from "./resource-values.ts";

export type TemplateBox = TemplatePiece & { material: string; key: string };
export type TemplateAppearance = { boxes: TemplateBox[]; octants?: number };
export type TemplateCell = {
  key: string;
  position?: TemplateVector;
  enabled: boolean;
  material: string;
  itemId?: string;
};
export type TemplateBlock = {
  properties: BlockStateProperties;
  propertyValues: TemplateProfile["properties"];
  cells: TemplateCell[];
};
export type TemplateTurn = -1 | 1 | 2;
type OctantTransform = (x: number, z: number) => [number, number];
const templateTurns = new Map<TemplateTurn, { quarterTurn: QuarterTurn; octant: OctantTransform }>([
  [-1, { quarterTurn: 3, octant: (x, z) => [z, 1 - x] }],
  [1, { quarterTurn: 1, octant: (x, z) => [1 - z, x] }],
  [2, { quarterTurn: 2, octant: (x, z) => [1 - x, 1 - z] }],
]);
export function isTemplateTurn(value: unknown): value is TemplateTurn {
  return templateTurns.has(value as TemplateTurn);
}

export type TemplateEdit = {
  properties?: BlockStateProperties;
  cells?: Record<string, { enabled?: boolean; material?: string; itemId?: string }>;
  turns?: TemplateTurn;
};

type TemplateData = {
  id: string;
  profile: TemplateProfile;
  properties: BlockStateProperties;
  root?: CompoundTag;
  data: CompoundTag;
  slots: CompoundTag;
};

const templateDataVersion = 3465;

export function blockTemplate(state: string, dataVersion = templateDataVersion) {
  return dataVersion === templateDataVersion ? templateProfile(state.split("[", 1)[0]) : undefined;
}

function readTemplateState(state: string, dataVersion?: number) {
  const parsed = parseBlockState(state);
  if (!parsed) return;
  const profile = blockTemplate(parsed.id, dataVersion);
  if (profile) return { ...parsed, profile };
}

export function templateBrushState(state: string, dataVersion = templateDataVersion): string {
  const template = readTemplateState(state, dataVersion);
  if (!template?.profile.placementSlot) return state;
  const { id, properties, profile } = template;
  if (profile.slots.some(({ key }) => Object.hasOwn(properties, key))) return state;
  return formatBlockState(id, { ...properties, [template.profile.placementSlot]: "true" }, state);
}

function compoundField(parent: CompoundTag, key: string): CompoundTag | undefined {
  if (!Object.hasOwn(parent, key)) return undefined;
  const field = asCompound(parent[key]);
  if (!field) throw new Error(`方块实体字段 ${key} 的格式无效。`);
  return field;
}

function validMaterialProperties(entries: [string, unknown][]): entries is [string, string][] {
  return entries.every(([key, value]) => propertyToken.test(key) && typeof value === "string" && propertyToken.test(value));
}

function readMaterial(material: CompoundTag | undefined) {
  if (!material) return undefined;
  if (!isNamespacedBlockId(material.Name)) throw new Error("复制材料的方块 ID 无效。");
  const entries = Object.entries(compoundField(material, "Properties") ?? {});
  if (!validMaterialProperties(entries)) throw new Error("复制材料的方块属性格式无效。");
  return { id: material.Name, properties: Object.fromEntries(entries) };
}

function effectiveProperties(profile: TemplateProfile, properties: BlockStateProperties): BlockStateProperties {
  return Object.fromEntries(Object.entries(profile.properties).map(([key, values]) => [key, properties[key] ?? values[0]]));
}

async function readTemplateData(block: SceneBlock, dataVersion?: number): Promise<TemplateData | undefined> {
  const parsed = readTemplateState(block.state, dataVersion);
  if (!parsed) return undefined;
  const { profile } = parsed;
  const properties = effectiveProperties(profile, parsed.properties);
  if (Object.entries(properties).some(([key, value]) => !acceptsBlockProperty(profile.properties, key, value)) ||
      profile.slots.some(({ key, position }) => position && Object.hasOwn(parsed.properties, key) &&
        !["true", "false"].includes(parsed.properties[key]))) throw new Error("方块属性与此模板不兼容。");
  const root = block.entity && await readBlockEntity(block.entity);
  if (root && root.Id !== profile.storage.entityId) throw new Error("此方块实体与模板不匹配。已保留原始数据。");
  const data = root && compoundField(root, "Data") || {};
  const slots = profile.storage.slotsKey ? compoundField(data, profile.storage.slotsKey) ?? {} : data;
  return { ...parsed, root, data, slots };
}

function slotData(template: TemplateData, key: string): CompoundTag | undefined {
  return template.profile.storage.slotsKey ? compoundField(template.slots, key) : template.slots;
}

function describe(template: TemplateData): TemplateBlock {
  const { profile } = template;
  const { materialKey, itemKey, defaultMaterial } = profile.storage;
  return {
    properties: effectiveProperties(profile, template.properties), propertyValues: profile.properties,
    cells: profile.slots.map(({ key, position }) => {
      const slot = slotData(template, key) ?? {};
      const item = compoundField(slot, itemKey)?.id;
      const material = readMaterial(compoundField(slot, materialKey));
      return {
        key, position, enabled: !position || template.properties[key] === "true",
        material: material ? formatBlockState(material.id, material.properties) : defaultMaterial,
        itemId: typeof item === "string" && item !== "minecraft:air" ? item : undefined,
      };
    }),
  };
}

export async function readTemplateBlock(block: SceneBlock, dataVersion?: number): Promise<TemplateBlock | undefined> {
  const template = await readTemplateData(block, dataVersion);
  return template && describe(template);
}

export async function readTemplateAppearance(block: SceneBlock, dataVersion?: number): Promise<TemplateAppearance | undefined> {
  const template = await readTemplateData(block, dataVersion);
  if (!template) return undefined;
  const { properties, cells } = describe(template);
  const boxes: TemplateBox[] = [];
  let octants = 0;
  for (const [index, { enabled, material, key, position }] of cells.entries()) {
    if (!enabled) continue;
    if (position) octants |= 1 << index;
    for (const piece of template.profile.slots[index].pieces(properties)) boxes.push({ ...piece, material, key });
  }
  return { boxes, ...(template.profile.placementSlot && { octants }) };
}

export function readMaterialEdit(state: string) {
  if (typeof state !== "string" || state.length > 512) throw new Error("无效的复制材料状态。");
  const parsed = parseBlockState(state);
  if (!parsed || Object.hasOwn(parsed.properties, "__proto__") ||
    !validMaterialProperties(Object.entries(parsed.properties))) throw new Error("请输入完整的方块 ID 或方块状态。");
  return parsed;
}

function writeMaterial(previous: CompoundTag | undefined, material: NonNullable<ReturnType<typeof parseBlockState>>): CompoundTag {
  const tag: CompoundTag = { ...previous, Name: material.id };
  if (Object.keys(material.properties).length) tag.Properties = material.properties;
  else delete tag.Properties;
  return tag;
}

function materialEdit(template: TemplateData, cell: TemplateCell, update: NonNullable<TemplateEdit["cells"]>[string]): CompoundTag | undefined {
  if (update.material === undefined && update.itemId === undefined) return undefined;
  const { storage } = template.profile;
  const material = readMaterialEdit(update.material ?? cell.material);
  const previous = slotData(template, cell.key) ?? {};
  const currentItem = compoundField(previous, storage.itemKey);
  const itemId = update.itemId ?? (material.id === parseBlockState(cell.material)?.id && cell.itemId ||
    (material.id === storage.defaultMaterial ? "minecraft:air" : material.id));
  if (!isNamespacedBlockId(itemId) || itemId.length > 256 || material.id === "minecraft:air") throw new Error("无效的复制材料物品 ID。");
  if (update.material === cell.material && itemId === cell.itemId) return undefined;
  return {
    ...previous,
    [storage.materialKey]: writeMaterial(compoundField(previous, storage.materialKey), material),
    [storage.itemKey]: currentItem?.id === itemId ? currentItem : { id: itemId, Count: new Int8(itemId === "minecraft:air" ? 0 : 1) },
    ...(storage.itemFlagKey && !Object.hasOwn(previous, storage.itemFlagKey) && { [storage.itemFlagKey]: new Int8(1) }),
  };
}

function rotateMaterial(slot: CompoundTag, key: string, turns: QuarterTurn): CompoundTag {
  const original = compoundField(slot, key);
  const material = readMaterial(original);
  if (!material) return slot;
  const properties = rotateCopiedProperties(material.id, material.properties, turns);
  return { ...slot, [key]: writeMaterial(original, { id: material.id, properties }) };
}

function permutedSlots(profile: TemplateProfile, octant: OctantTransform) {
  return profile.slots.map(({ key, position }) => {
    if (!position) throw new Error("方块部件缺少旋转坐标。");
    const [x, y, z] = position;
    const [nextX, nextZ] = octant(x, z);
    return { key, target: profile.slots[nextX + 2 * y + 4 * nextZ].key };
  });
}

function permutedTemplateProperties(profile: TemplateProfile, properties: BlockStateProperties,
  octant: OctantTransform, face: (side: HorizontalDirection) => HorizontalDirection) {
  const permuted = { ...properties };
  if (profile.placementSlot) {
    for (const { key } of profile.slots) delete permuted[key];
    for (const { key, target } of permutedSlots(profile, octant)) {
      if (Object.hasOwn(properties, key)) permuted[target] = properties[key];
    }
  } else {
    const facing = properties.facing ?? profile.properties.facing[0];
    if (isHorizontalDirection(facing)) permuted.facing = face(facing);
  }
  return permuted;
}

/** Rotate the shell by the same slot permutation used for its stored materials. */
export function rotatedTemplateProperties(profile: TemplateProfile, properties: BlockStateProperties, turns: TemplateTurn) {
  const { octant, quarterTurn } = templateTurns.get(turns)!;
  return permutedTemplateProperties(profile, properties, octant, side => rotateHorizontal(side, quarterTurn));
}

const reflectOctantX: OctantTransform = (x, z) => [1 - x, z];
type CopiedCatalog = (id: string) => CopiedStateCatalogEntry | undefined;

export function reflectedTemplatePropertiesX(profile: TemplateProfile, properties: BlockStateProperties) {
  return permutedTemplateProperties(profile, properties, reflectOctantX, reflectHorizontalX);
}

/** Reflect authored cells before the editor's turn codec writes the entity. */
export function reflectedTemplateCellsX(profile: TemplateProfile, cells: NonNullable<TemplateEdit["cells"]>, copiedCatalog?: CopiedCatalog) {
  const slots = profile.placementSlot ? permutedSlots(profile, reflectOctantX)
    : profile.slots.map(({ key }) => ({ key, target: key }));
  const reflected: NonNullable<TemplateEdit["cells"]> = {};
  for (const { key, target } of slots) {
    const cell = cells[key];
    if (!cell) continue;
    reflected[target] = cell.material === undefined ? cell : { ...cell, material: reflectedMaterialX(cell.material, copiedCatalog) };
  }
  return reflected;
}

function reflectedMaterialX(state: string, copiedCatalog: CopiedCatalog | undefined): string {
  const { id, properties } = readMaterialEdit(state);
  const catalog = id.startsWith("minecraft:")
    ? { defaults: javaBlockState({ name: id, properties: {} })?.properties, states: java1201PropertyDomains(id.slice("minecraft:".length)) }
    : copiedCatalog?.(id);
  return formatBlockState(id, reflectCopiedPropertiesX(id, properties, catalog));
}

export async function editTemplateBlock(block: SceneBlock, edit: TemplateEdit, dataVersion?: number): Promise<SceneBlock> {
  const template = await readTemplateData(block, dataVersion);
  if (!template) throw new Error("此方块没有可用的模板。");
  const { profile } = template;
  const { storage } = profile;
  const { cells, properties } = describe(template);
  let nextProperties = { ...template.properties };
  for (const [key, value] of Object.entries(edit.properties ?? {})) {
    if (!acceptsBlockProperty(profile.properties, key, value)) throw new Error(`未知方块属性或取值 ${key}。`);
    if (properties[key] !== value) nextProperties[key] = value;
  }

  let nextSlots = { ...template.slots };
  let changedData = false;
  for (const [key, update] of Object.entries(edit.cells ?? {})) {
    const cell = cells.find((candidate) => candidate.key === key);
    if (!cell) throw new Error(`未知的方块部件 ${key}。`);
    if (update.enabled !== undefined) {
      if (!cell.position || typeof update.enabled !== "boolean") throw new Error(`不能更改部件 ${key} 的占用状态。`);
      if (cell.enabled !== update.enabled) nextProperties[key] = String(update.enabled);
    }
    const slot = materialEdit(template, cell, update);
    if (!slot) continue;
    if (storage.slotsKey) nextSlots[key] = slot;
    else nextSlots = slot;
    changedData = true;
  }

  if (profile.placementSlot && !cells.some(({ key }) => nextProperties[key] === "true")) {
    throw new Error("请至少保留一个部件。可用“擦除”删除整个方块。");
  }
  const { turns } = edit;
  if (turns !== undefined) {
    const rotation = templateTurns.get(turns);
    if (!rotation) throw new Error("旋转量必须是 90° 或 180°。");
    nextProperties = rotatedTemplateProperties(profile, nextProperties, turns);
    if (profile.placementSlot) {
      const previous = { ...nextSlots };
      for (const { key } of cells) delete nextSlots[key];
      for (const { key, target } of permutedSlots(profile, rotation.octant)) {
        const slot = compoundField(previous, key);
        if (!slot) continue;
        nextSlots[target] = rotateMaterial(slot, storage.materialKey, rotation.quarterTurn);
        changedData = true;
      }
    } else if (template.root || changedData) {
      const rotated = rotateMaterial(nextSlots, storage.materialKey, rotation.quarterTurn);
      changedData ||= rotated !== nextSlots;
      nextSlots = rotated;
    }
  }

  const state = formatBlockState(template.id, nextProperties, block.state);
  if (!changedData) return state === block.state ? block : { ...block, state };
  const data = storage.slotsKey ? { ...template.data, [storage.slotsKey]: nextSlots } : nextSlots;
  const root = template.root ?? { Id: storage.entityId, Pos: new Int32Array([block.x, block.y, block.z]) };
  return { ...block, state, entity: await writeBlockEntity({ ...root, Data: data }) };
}
