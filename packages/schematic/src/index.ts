import {
  compress,
  getTagType,
  Int16,
  Int32,
  read,
  TAG,
  TAG_TYPE,
  write,
  type CompoundTag,
  type ListTag,
} from "nbtify";
import type { SceneBlock, ScenePart } from "../../core/src/index.ts";
import type { LitematicaRegion } from "./litematica.ts";
import { upgradeLegacySponge } from "./sponge-legacy.ts";
import { checkJavaCompound, checkNbtByteLength, inflateSchematic, MAX_SCHEMATIC_FILE_BYTES } from "./nbt-limits.ts";

export { MAX_SCHEMATIC_FILE_BYTES } from "./nbt-limits.ts";
export const MAX_SCHEMATIC_CELLS = 1_000_000;

export interface SchematicSize {
  readonly width: number;
  readonly height: number;
  readonly length: number;
}

export interface SchematicDocument {
  readonly title?: string;
  readonly size: SchematicSize;
  readonly offset: readonly [number, number, number];
  readonly dataVersion: number;
  readonly sourceSpongeVersion?: number;
  readonly blocks: SceneBlock[];
  readonly warnings: readonly string[];
  readonly parts?: readonly ScenePart[];
  readonly regions?: readonly LitematicaRegion[];
  /** Keep original compound tags so a block edit carries through metadata, biomes, and entities. */
  readonly original?: CompoundTag;
}

const AIR = "minecraft:air";
const MAX_NBT_INT = 0x7fff_ffff;
const DEFAULT_DATA_VERSION = 3465; // Minecraft Java 1.20.1
const JAVA_NBT = { endian: "big", compression: null, bedrockLevel: false } as const;
const RESOURCE_LOCATION = /^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/;
const BLOCK_STATE = /^(?:([a-z0-9_.-]+):)?[a-z0-9_./-]+(?:\[[^=[\],\s]+=[^=[\],\s]+(?:,[^=[\],\s]+=[^=[\],\s]+)*\])?$/u;

export function createSchematic(
  size: SchematicSize,
  dataVersion = DEFAULT_DATA_VERSION,
): SchematicDocument {
  checkSize(size);
  checkDataVersion(dataVersion);
  return { size: { ...size }, offset: [0, 0, 0], dataVersion, blocks: [], warnings: [] };
}

export async function decodeSchematic(bytes: Uint8Array): Promise<SchematicDocument> {
  let root = await readSchematicRoot(bytes);
  const warnings: string[] = [];
  let sourceSpongeVersion: number | undefined;
  if (root.Schematic === undefined && root.Version instanceof Int32) {
    const version = root.Version.valueOf();
    if (version !== 1 && version !== 2) throw new Error(`Unsupported Sponge schematic version ${version}. Expected version 1, 2 or 3.`);
    const upgraded = upgradeLegacySponge(root, version);
    root = upgraded.root;
    sourceSpongeVersion = version;
    warnings.push(...upgraded.warnings);
  }
  const schematic = compound(root.Schematic, "Schematic");
  const version = nbtInt(schematic.Version, "Version");
  if (version !== 3) throw new Error(`Unsupported Sponge schematic version ${version}. Expected version 1, 2 or 3.`);

  const dataVersion = nbtInt(schematic.DataVersion, "DataVersion");
  const size = schematicSize(schematic);
  const volume = checkSize(size);
  const offset = schematic.Offset === undefined ? [0, 0, 0] as const : vector(schematic.Offset, "Offset");
  const namespaces = new Set<string>();
  const blocks = schematic.Blocks === undefined
    ? []
    : await decodeBlocks(compound(schematic.Blocks, "Blocks"), size, volume, namespaces);

  if (dataVersion < 0) warnings.push("The source schematic has an unknown Minecraft data version.");
  if (namespaces.size) {
    warnings.push(`Preserved block data from custom namespaces: ${[...namespaces].sort().join(", ")}.`);
  }
  if (schematic.Biomes !== undefined) warnings.push("Biome data is retained for export.");
  if (Array.isArray(schematic.Entities) && schematic.Entities.length) {
    warnings.push("Non-block entities are retained for export.");
  }
  return { size, offset, dataVersion, blocks, warnings, original: root, sourceSpongeVersion: sourceSpongeVersion ?? 3 };
}

export async function encodeSchematic(
  document: SchematicDocument,
  blocks: readonly SceneBlock[],
): Promise<Uint8Array> {
  const { size, offset, dataVersion, original } = document;
  const volume = checkSize(size);
  checkDataVersion(dataVersion);
  if (offset.length !== 3 || offset.some((value) => !isNbtInt(value))) {
    throw new Error("Offset must contain three signed 32-bit integers.");
  }

  const source = original ? compound(original.Schematic, "Schematic") : undefined;
  const schematic: CompoundTag = {
    ...source,
    Version: new Int32(3),
    DataVersion: new Int32(dataVersion),
    Width: new Int16(size.width),
    Height: new Int16(size.height),
    Length: new Int16(size.length),
  };
  if (!source || source.Offset !== undefined || offset.some((value) => value !== 0)) {
    schematic.Offset = new Int32Array(offset);
  }
  if (!source || source.Blocks !== undefined || blocks.length > 0) {
    const sourceBlocks = source?.Blocks === undefined ? undefined : compound(source.Blocks, "Blocks");
    schematic.Blocks = await encodeBlocks(blocks, size, volume, sourceBlocks);
  }
  if (source?.Biomes !== undefined && source.Width !== undefined && source.Height !== undefined && source.Length !== undefined) {
    const previous = schematicSize(source);
    const previousVolume = checkSize(previous);
    if (volume > previousVolume && size.width >= previous.width && size.height >= previous.height && size.length >= previous.length) {
      schematic.Biomes = expandBiomes(source.Biomes, previous, size, previousVolume, volume);
    }
  }
  const raw = await write({ ...original, Schematic: schematic }, { ...JAVA_NBT, rootName: "" });
  checkJavaCompound(raw);
  const bytes = await compress(raw, "gzip");
  checkFileSize(bytes);
  return bytes;
}

function schematicSize(schematic: CompoundTag): SchematicSize {
  return {
    width: unsignedShort(schematic.Width, "Width"),
    height: unsignedShort(schematic.Height, "Height"),
    length: unsignedShort(schematic.Length, "Length"),
  };
}

function expandBiomes(tag: unknown, previous: SchematicSize, size: SchematicSize, previousVolume: number, volume: number): CompoundTag {
  const biomes = compound(tag, "Biomes");
  const palette = new Set<number>();
  for (const [name, entry] of Object.entries(compound(biomes.Palette, "Biomes.Palette"))) {
    const id = nbtInt(entry, `Biome palette entry ${name}`);
    if (id < 0 || palette.has(id)) throw new Error(`Invalid or duplicate biome palette index ${id}.`);
    palette.add(id);
  }
  const data = biomes.Data;
  if (!(data instanceof Int8Array) && !(data instanceof Uint8Array)) {
    throw new Error("Biomes.Data must be an NBT Byte Array.");
  }
  if (data.length < previousVolume || data.length > 5 * previousVolume) {
    throw new Error("Biomes.Data length is inconsistent with the source volume.");
  }
  let cursor = 0;
  const nextBiome = () => {
    let id = 0;
    for (let shift = 0; ; shift += 7) {
      const signedByte = data[cursor++];
      if (signedByte === undefined) throw new Error("Biomes.Data ends before the source volume is filled.");
      const byte = signedByte & 0xff;
      if (shift === 28 && byte > 0x07) throw new Error("Biomes.Data contains an invalid palette VarInt.");
      id |= (byte & 0x7f) << shift;
      if (byte < 0x80) break;
    }
    if (!palette.has(id)) throw new Error(`Biomes.Data references missing palette index ${id}.`);
  };

  nextBiome();
  const fill = data.subarray(0, cursor);
  const expanded = new Uint8Array(data.length + (volume - previousVolume) * fill.length);
  cursor = 0;
  let destination = 0;
  // Preserve each original X row at the same Y/Z, then fill to the new width.
  for (let y = 0; y < size.height; y++) for (let z = 0; z < size.length; z++) {
    const rowWidth = y < previous.height && z < previous.length ? previous.width : 0;
    const rowStart = cursor;
    for (let x = 0; x < rowWidth; x++) nextBiome();
    expanded.set(data.subarray(rowStart, cursor), destination);
    destination += cursor - rowStart;
    for (let x = rowWidth; x < size.width; x++) {
      expanded.set(fill, destination);
      destination += fill.length;
    }
  }
  if (cursor !== data.length) throw new Error("Biomes.Data has more entries than the source volume.");
  return { ...biomes, Data: expanded };
}

async function readSchematicRoot(bytes: Uint8Array): Promise<CompoundTag> {
  checkFileSize(bytes);
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    throw new Error("Expected a gzip-compressed Sponge .schem file.");
  }
  let raw: Uint8Array;
  try {
    raw = await inflateSchematic(bytes);
  } catch (cause) {
    const detail = cause instanceof Error ? ` ${cause.message}` : "";
    throw new Error(`Unable to read Sponge schematic NBT.${detail}`, { cause });
  }
  checkJavaCompound(raw);
  try {
    const { data } = await read(raw, { ...JAVA_NBT, rootName: true });
    return compound(data, "NBT root");
  } catch (cause) {
    throw new Error("Unable to read Sponge schematic NBT.", { cause });
  }
}

function checkFileSize(bytes: Uint8Array): void {
  if (bytes.byteLength > MAX_SCHEMATIC_FILE_BYTES) throw new Error("Schematic file exceeds the 32 MiB limit.");
}

async function decodeBlocks(
  container: CompoundTag,
  size: SchematicSize,
  volume: number,
  namespaces: Set<string>,
): Promise<SceneBlock[]> {
  const palette = new Map<number, string>();
  for (const [name, tag] of Object.entries(compound(container.Palette, "Blocks.Palette"))) {
    const state = blockState(name);
    const index = nbtInt(tag, `Palette entry ${name}`);
    if (index < 0 || palette.has(index)) throw new Error(`Invalid or duplicate palette index ${index}.`);
    palette.set(index, state);
  }

  const data = container.Data;
  if (!(data instanceof Int8Array) && !(data instanceof Uint8Array)) {
    throw new Error("Blocks.Data must be an NBT Byte Array.");
  }
  if (data.length < volume) throw new Error("Blocks.Data has fewer entries than the schematic volume.");
  const blockEntities = await decodeBlockEntities(container.BlockEntities, size);
  const usedStates = new Set<string>();
  const blocks: SceneBlock[] = [];
  const layer = size.width * size.length;
  let cursor = 0;
  for (let index = 0; index < volume; index++) {
    let id = 0;
    for (let shift = 0; ; shift += 7) {
      const signedByte = data[cursor++];
      if (signedByte === undefined) throw new Error("Blocks.Data ends before the schematic volume is filled.");
      const byte = signedByte & 0xff;
      if (shift === 28 && byte > 0x07) throw new Error("Blocks.Data contains an invalid palette VarInt.");
      id |= (byte & 0x7f) << shift;
      if (byte < 0x80) break;
    }
    const state = palette.get(id);
    if (state === undefined) throw new Error(`Blocks.Data references missing palette index ${id}.`);
    const entity = blockEntities.get(index);
    if (state === AIR) {
      if (entity) throw new Error("Blocks.BlockEntities references an air block.");
      continue;
    }

    usedStates.add(state);
    const inLayer = index % layer;
    const x = inLayer % size.width;
    const y = Math.floor(index / layer);
    const z = Math.floor(inLayer / size.width);
    blocks.push(entity ? { x, y, z, state, entity } : { x, y, z, state });
  }
  if (cursor !== data.length) throw new Error("Blocks.Data has more entries than the schematic volume.");
  for (const state of usedStates) addCustomNamespace(state, namespaces);
  return blocks;
}

async function decodeBlockEntities(tag: unknown, size: SchematicSize): Promise<Map<number, Uint8Array>> {
  const byIndex = new Map<number, Uint8Array>();
  if (tag === undefined) return byIndex;
  if (!Array.isArray(tag)) throw new Error("Blocks.BlockEntities must be an NBT list of compounds.");
  for (const entry of tag) {
    const entity = compound(entry, "Block entity");
    const [x, y, z] = validateBlockEntity(entity);
    const index = indexOf(x, y, z, size);
    if (byIndex.has(index)) throw new Error(`Duplicate block entity at (${x}, ${y}, ${z}).`);
    byIndex.set(index, await write(entity, { ...JAVA_NBT, rootName: "" }));
  }
  return byIndex;
}

async function encodeBlocks(
  blocks: readonly SceneBlock[],
  size: SchematicSize,
  volume: number,
  original: CompoundTag | undefined,
): Promise<CompoundTag> {
  const paletteIds = new Map([[AIR, 0]]);
  const blockIds = new Map<number, number>();
  const blockEntities: ListTag<CompoundTag> = [];
  blockEntities[TAG_TYPE] = TAG.COMPOUND;
  let byteLength = volume;
  let entityBytes = 0;
  for (const { x, y, z, state: block, entity } of blocks) {
    const index = indexOf(x, y, z, size);
    if (blockIds.has(index)) throw new Error(`Duplicate block at (${x}, ${y}, ${z}).`);
    const state = blockState(block);
    let id = paletteIds.get(state);
    if (id === undefined) {
      id = paletteIds.size;
      paletteIds.set(state, id);
    }
    blockIds.set(index, id);
    for (let remainder = id; remainder > 0x7f; remainder >>>= 7) byteLength++;

    if (entity !== undefined) {
      if (state === AIR) throw new Error("A block entity cannot be exported at an air block.");
      entityBytes += entity.byteLength;
      checkNbtByteLength(entityBytes);
      checkJavaCompound(entity);
      const { data } = await read(entity, { ...JAVA_NBT, rootName: true });
      const previous = compound(data, "Block entity");
      validateBlockEntity(previous);
      blockEntities.push({ ...previous, Pos: new Int32Array([x, y, z]) });
    }
  }
  const palette = Object.fromEntries([...paletteIds].map(([state, id]) => [state, new Int32(id)]));
  const data = new Uint8Array(byteLength);
  let cursor = 0;
  for (let index = 0; index < volume; index++) {
    let id = blockIds.get(index) ?? 0;
    while (id > 0x7f) {
      data[cursor++] = (id & 0x7f) | 0x80;
      id >>>= 7;
    }
    data[cursor++] = id;
  }
  return { ...original, Palette: palette, Data: data, BlockEntities: blockEntities };
}

function compound(tag: unknown, name: string): CompoundTag {
  if (getTagType(tag) !== TAG.COMPOUND) throw new Error(`${name} must be an NBT Compound.`);
  return tag as CompoundTag;
}

function nbtInt(tag: unknown, name: string): number {
  if (!(tag instanceof Int32)) throw new Error(`${name} must be an NBT Int.`);
  return tag.valueOf();
}

function unsignedShort(tag: unknown, name: string): number {
  if (!(tag instanceof Int16)) throw new Error(`${name} must be an NBT Short.`);
  return tag.valueOf() & 0xffff;
}

function vector(tag: unknown, name: string): [number, number, number] {
  if (!(tag instanceof Int32Array) || tag.length !== 3) {
    throw new Error(`${name} must be an NBT Int Array with three values.`);
  }
  return [tag[0]!, tag[1]!, tag[2]!];
}

function validateBlockEntity(entity: CompoundTag): [number, number, number] {
  if (typeof entity.Id !== "string" || !RESOURCE_LOCATION.test(entity.Id)) {
    throw new Error("Block entity Id must be a Minecraft resource location.");
  }
  if (entity.Data !== undefined) compound(entity.Data, "Block entity Data");
  return vector(entity.Pos, "Block entity Pos");
}

function blockState(state: string): string {
  if (typeof state !== "string") throw new Error("Block state must be a string.");
  const match = BLOCK_STATE.exec(state);
  if (!match || match[0] !== state) throw new Error(`Invalid block state ${JSON.stringify(state)}.`);
  return match[1] === undefined ? `minecraft:${state}` : state;
}

function addCustomNamespace(state: string, namespaces: Set<string>): void {
  const namespace = state.slice(0, state.indexOf(":"));
  if (namespace !== "minecraft") namespaces.add(namespace);
}

function checkSize({ width, height, length }: SchematicSize): number {
  if ([width, height, length].some((value) => !Number.isInteger(value) || value < 1 || value > 0xffff)) {
    throw new Error("Schematic dimensions must be integers between 1 and 65535.");
  }
  const volume = width * height * length;
  if (volume > MAX_SCHEMATIC_CELLS) throw new Error("Schematic region exceeds the 1,000,000 cell limit.");
  return volume;
}

function isNbtInt(value: number): boolean {
  return Number.isInteger(value) && value >= -0x8000_0000 && value <= MAX_NBT_INT;
}

function checkDataVersion(value: number): void {
  if (!isNbtInt(value)) throw new Error("DataVersion must be a signed 32-bit integer.");
}

function indexOf(x: number, y: number, z: number, size: SchematicSize): number {
  if (!Number.isInteger(x) || x < 0 || x >= size.width
    || !Number.isInteger(y) || y < 0 || y >= size.height
    || !Number.isInteger(z) || z < 0 || z >= size.length) {
    throw new Error(`Block position (${x}, ${y}, ${z}) is outside the schematic region.`);
  }
  return x + z * size.width + y * size.width * size.length;
}

export { decodeBlueprint, encodeBlueprint } from "./exchange.ts";
export type { BlueprintImportFormat, BlueprintExportFormat, BlueprintExportOptions, BlueprintExportResult } from "./exchange.ts";
