import { compress, getTagType, Int32, read, TAG, TAG_TYPE, write, type CompoundTag, type ListTag } from "nbtify";
import type { SceneBlock } from "../../core/src/index.ts";
import type { SchematicDocument, SchematicSize } from "./index.ts";
import type { Loss } from "./preflight.ts";
import { checkJavaCompound, inflateSchematic, MAX_SCHEMATIC_FILE_BYTES } from "./nbt-limits.ts";

export const AIR = "minecraft:air";
export const JAVA_1201_DATA_VERSION = 3465;
export const JAVA_NBT = { endian: "big", compression: null, bedrockLevel: false } as const;
export const MAX_EXCHANGE_CELLS = 1_000_000;
const BLOCK_ID = /^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/;
const STATE_TOKEN = /^[a-z0-9_.:+\/-]+$/;

export type Vector = readonly [number, number, number];

export interface BlueprintExportOptions {
  readonly title?: string;
  readonly clearBeforePlace?: boolean;
  readonly litematicaVersion?: number;
}

export interface BlueprintExportResult {
  readonly bytes: Uint8Array;
  readonly warnings: readonly string[];
  /** When present, this is the complete loss summary, independent of warning text. */
  readonly losses?: readonly Loss[];
  readonly command?: string;
}

export function checkExchangeBytes(bytes: Uint8Array) {
  if (!bytes.length) throw new Error("建筑文件为空。");
  if (bytes.byteLength > MAX_SCHEMATIC_FILE_BYTES) throw new Error("建筑文件超过 32 MiB。");
  return bytes;
}

export async function readJavaNbt(bytes: Uint8Array, gzipRequired = true, maxEntries?: number) {
  checkExchangeBytes(bytes);
  const gzipped = bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (!gzipped && gzipRequired) throw new Error("此格式使用 gzip 压缩的 Java NBT。");
  const raw = gzipped ? await inflateSchematic(bytes) : bytes;
  checkJavaCompound(raw, maxEntries);
  const { data } = await read(raw, { ...JAVA_NBT, rootName: true });
  return nbtCompound(data, "NBT");
}

export async function writeJavaNbt(root: CompoundTag, rawOutput = false, maxEntries?: number, rootName = "") {
  const raw = await write(root, { ...JAVA_NBT, rootName });
  checkJavaCompound(raw, maxEntries);
  return rawOutput ? raw : checkExchangeBytes(await compress(raw, "gzip"));
}

export function nbtCompound(value: unknown, label: string): CompoundTag {
  if (getTagType(value) !== TAG.COMPOUND) throw new Error(`${label} 必须是 NBT Compound。`);
  return value as CompoundTag;
}

export function nbtInt(value: unknown, label: string): number {
  if (!(value instanceof Int32)) throw new Error(`${label} 必须是 NBT Int。`);
  return value.valueOf();
}

export function nbtList(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} 必须是 NBT List。`);
  return value;
}

export function intList(values: Iterable<number>): ListTag<Int32> {
  return Object.assign(Array.from(values, (value) => new Int32(value)), { [TAG_TYPE]: TAG.INT });
}

export function compoundList(values: CompoundTag[] = []): ListTag<CompoundTag> {
  return Object.assign(values, { [TAG_TYPE]: TAG.COMPOUND });
}

export function nbtVector(value: unknown, label: string): Vector {
  const tag = nbtCompound(value, label);
  return [nbtInt(tag.x, `${label}.x`), nbtInt(tag.y, `${label}.y`), nbtInt(tag.z, `${label}.z`)];
}

export function nbtListVector(value: unknown, label: string): Vector {
  const list = nbtList(value, label);
  if (list.length !== 3) throw new Error(`${label} 必须有三个坐标。`);
  return [nbtInt(list[0], label), nbtInt(list[1], label), nbtInt(list[2], label)];
}

export function vectorTag([x, y, z]: Vector): CompoundTag {
  return { x: new Int32(x), y: new Int32(y), z: new Int32(z) };
}

export function sizeOf([width, height, length]: Vector): SchematicSize {
  return { width, height, length };
}

export function sizeVector(size: SchematicSize): Vector {
  return [size.width, size.height, size.length];
}

function exchangeDimensions(size: SchematicSize): Vector {
  const dimensions = sizeVector(size);
  if (dimensions.some((n) => !Number.isInteger(n) || n < 1 || n > 0xffff)) {
    throw new Error("建筑的各轴尺寸必须在 1 至 65,535 格之间。");
  }
  return dimensions;
}

export function checkExchangeSize(size: SchematicSize): number {
  const dimensions = exchangeDimensions(size);
  const volume = dimensions[0] * dimensions[1] * dimensions[2];
  if (volume > MAX_EXCHANGE_CELLS) throw new Error("建筑包围盒超过 100 万格。");
  return volume;
}

export function checkSignedVector(vector: Vector): Vector {
  if (vector.some((n) => !Number.isInteger(n) || n < -0x8000_0000 || n > 0x7fff_ffff)) {
    throw new Error("建筑的偏移或范围超出有符号 32 位坐标。");
  }
  return vector;
}

export function blockIndex([x, y, z]: Vector, { width, height, length }: SchematicSize): number {
  if (!Number.isInteger(x) || x < 0 || x >= width || !Number.isInteger(y) || y < 0 || y >= height ||
      !Number.isInteger(z) || z < 0 || z >= length) {
    throw new Error(`方块坐标 (${x}, ${y}, ${z}) 超出建筑范围。`);
  }
  return x + width * (z + length * y);
}

export function blockPosition(index: number, size: SchematicSize): Vector {
  const layer = size.width * size.length;
  return [index % size.width, Math.floor(index / layer), Math.floor((index % layer) / size.width)];
}

export function sceneBlock([x, y, z]: Vector, state: string, entity?: Uint8Array): SceneBlock {
  return entity ? { x, y, z, state, entity } : { x, y, z, state };
}

export function stateParts(state: string): { name: string; properties: Record<string, string> } {
  if (typeof state !== "string" || state.length > 1_024) throw new Error("方块状态必须是至多 1,024 字符的字符串。");
  const bracket = state.indexOf("[");
  const id = bracket === -1 ? state : state.slice(0, bracket);
  if (!BLOCK_ID.test(id) || id.trim() !== id) throw new Error(`无效的方块 ID ${JSON.stringify(id)}。`);
  const name = id.includes(":") ? id : `minecraft:${id}`;
  const properties = Object.create(null) as Record<string, string>;
  if (bracket !== -1) {
    if (!state.endsWith("]")) throw new Error(`无效的方块状态 ${JSON.stringify(state)}。`);
    for (const entry of state.slice(bracket + 1, -1).split(",")) {
      const [key, value, ...rest] = entry.split("=");
      if (!key || !value || !STATE_TOKEN.test(key) || !STATE_TOKEN.test(value) || key.trim() !== key ||
          value.trim() !== value || rest.length || Object.hasOwn(properties, key)) {
        throw new Error(`无效或重复的方块属性 ${JSON.stringify(entry)}。`);
      }
      properties[key] = value;
    }
  }
  return { name, properties };
}

export function blockState(name: string, properties: Readonly<Record<string, string>>) {
  const entries = Object.entries(properties).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return entries.length ? `${name}[${entries.map(([key, value]) => `${key}=${value}`).join(",")}]` : name;
}

export function paletteState(tag: unknown): string {
  const state = nbtCompound(tag, "Palette state");
  if (typeof state.Name !== "string") throw new Error("调色板中的 Name 必须是方块 ID。");
  const properties = Object.create(null) as Record<string, string>;
  if (state.Properties !== undefined) {
    for (const [key, value] of Object.entries(nbtCompound(state.Properties, "Properties"))) {
      if (typeof value !== "string") throw new Error("调色板中的属性值必须是字符串。");
      properties[key] = value;
    }
  }
  const tagState = stateParts(blockState(state.Name, properties));
  return blockState(tagState.name, tagState.properties);
}

export function paletteTag(state: string): CompoundTag {
  const { name, properties } = stateParts(state);
  const entries = Object.entries(properties);
  // NBTify's compounds have ordinary prototypes. Java's built-in property names
  // cannot trigger the __proto__ setter.
  if (Object.hasOwn(properties, "__proto__")) throw new Error("不支持名为 __proto__ 的方块属性。");
  return entries.length ? { Name: name, Properties: Object.fromEntries(entries) } : { Name: name };
}

export async function importBlockEntity(source: unknown, position: Vector): Promise<Uint8Array> {
  const { id, x: _x, y: _y, z: _z, ...data } = nbtCompound(source, "方块实体");
  if (typeof id !== "string" || !BLOCK_ID.test(id) || id.trim() !== id) {
    throw new Error("方块实体缺少有效的 Java id。");
  }
  const Id = id.includes(":") ? id : `minecraft:${id}`;
  return writeJavaNbt({ Id, Pos: new Int32Array(position), Data: data }, true);
}

export async function exportBlockEntity(bytes: Uint8Array, position: Vector): Promise<CompoundTag> {
  const source = await readJavaNbt(bytes, false);
  if (typeof source.Id !== "string" || !BLOCK_ID.test(source.Id) || source.Id.trim() !== source.Id) {
    throw new Error("工作室方块实体缺少有效的 Id。");
  }
  const data = source.Data === undefined ? {} : nbtCompound(source.Data, "方块实体 Data");
  return { ...data, id: source.Id, ...vectorTag(position) };
}

export function summarizeStates(counts: ReadonlyMap<string, number>): string {
  const entries = [...counts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const listed = entries.slice(0, 12).map(([key, count]) => `${key} × ${count}`);
  if (entries.length > listed.length) listed.push(`另有 ${entries.length - listed.length} 种`);
  return listed.join("、");
}

export function countState(counts: Map<string, number>, state: string): void {
  counts.set(state, (counts.get(state) ?? 0) + 1);
}

export function customNamespaceWarning(blocks: readonly Pick<SceneBlock, "state">[], warnings: string[]) {
  const namespaces = new Set<string>();
  for (const { state } of blocks) {
    const namespace = state.slice(0, state.indexOf(":"));
    if (namespace !== "minecraft") namespaces.add(namespace);
  }
  if (namespaces.size) warnings.push(`保留自定义命名空间的方块，游戏中需要相应模组。 ${[...namespaces].sort().slice(0, 12).join("、")}（${namespaces.size} 种）`);
}

export function crossFormatWarnings(document: SchematicDocument): string[] {
  const warnings: string[] = [];
  const sponge = document.original?.Schematic;
  if (sponge && getTagType(sponge) === TAG.COMPOUND) {
    const { Entities, Biomes } = sponge as CompoundTag;
    if (Array.isArray(Entities) && Entities.length) warnings.push(`未导出 ${Entities.length} 个普通实体。`);
    if (Biomes !== undefined) warnings.push("未导出群系数据。");
  }
  return warnings;
}

export function validatedBlocks(document: SchematicDocument, blocks: readonly SceneBlock[]) {
  checkExchangeSize(document.size);
  return validatedPlotBlocks(document, blocks);
}

/** Check the sparse scene in project coordinates, even when only a small region will be encoded. */
export function validatedPlotBlocks(document: SchematicDocument, blocks: readonly SceneBlock[]) {
  exchangeDimensions(document.size);
  checkSignedVector(document.offset);
  if (blocks.length > MAX_EXCHANGE_CELLS) throw new Error("建筑超过 100 万个方块。");
  const seen = new Set<number>();
  const states = new Map<string, ReturnType<typeof stateParts>>();
  for (const block of blocks) {
    const index = blockIndex([block.x, block.y, block.z], document.size);
    if (seen.has(index)) throw new Error(`方块坐标 (${block.x}, ${block.y}, ${block.z}) 重复。`);
    seen.add(index);
    if (!states.has(block.state)) states.set(block.state, stateParts(block.state));
  }
  return states;
}
