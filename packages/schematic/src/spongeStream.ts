export const spongeEntityWarning = "Non-block entities are retained for export.";
import { Float32, getTagType, Int16, Int32, TAG, TAG_TYPE, type CompoundTag, type ListTag, type Tag } from "nbtify";
import { MUtf8Encoder } from "mutf-8";
import type { Position, SceneBlock } from "../../core/src/index.ts";
import { SCENE_PAGE_SIZE, scenePageLocalIndex } from "../../core/src/renderProtocol.ts";
import { readBlockEntity, writeBlockEntity } from "./block-entity.ts";
import { AIR, blockIndex, blockPosition, checkSignedVector, nbtCompound, nbtInt, sceneBlock, type Vector } from "./exchange-common.ts";
import type { SchematicSize } from "./index.ts";
import { fields, gzipNbt, header, IO_CHUNK, limit, MiB, readNbtStream, type NbtPath } from "./nbtStream.ts";
import { isAir } from "./placement.ts";
import type { DecodeContext, DecodedStream, EncodingContext, Loss, PreparedEncoding, TargetProfile } from "./preflight.ts";

const MAX_AXIS = 65535;
const REGULAR_VOLUME = 16_000_000;
const EXTENDED_VOLUME = 64_000_000;
const PAGE_BYTES = 4096 * 128;
const END = Uint8Array.of(TAG.END);
const RESOURCE_LOCATION = /^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/;
const BLOCK_STATE = /^(?:([a-z0-9_.-]+):)?[a-z0-9_./-]+(?:\[[^=[\],\s]+=[^=[\],\s]+(?:,[^=[\],\s]+=[^=[\],\s]+)*\])?$/u;

export function spongeSize(tag: CompoundTag): SchematicSize {
  function dimension(name: string) {
    const value = tag[name];
    if (!(value instanceof Int16)) throw new Error(`${name} must be an NBT Short.`);
    return value.valueOf() & MAX_AXIS;
  }
  return { width: dimension("Width"), height: dimension("Height"), length: dimension("Length") };
}

export function spongeVector(tag: unknown, name: string): [number, number, number] {
  if (!(tag instanceof Int32Array) || tag.length !== 3) throw new Error(`${name} must be an NBT Int Array with three values.`);
  return [tag[0], tag[1], tag[2]];
}

export function spongeBlockState(state: string): string {
  if (typeof state !== "string") throw new Error("Block state must be a string.");
  const match = BLOCK_STATE.exec(state);
  if (!match || match[0] !== state) throw new Error(`Invalid block state ${JSON.stringify(state)}.`);
  return match[1] === undefined ? `minecraft:${state}` : state;
}

export function spongeBlockEntityPosition(entity: CompoundTag): [number, number, number] {
  if (typeof entity.Id !== "string" || !RESOURCE_LOCATION.test(entity.Id)) {
    throw new Error("Block entity Id must be a Minecraft resource location.");
  }
  if (entity.Data !== undefined && getTagType(entity.Data) !== TAG.COMPOUND) throw new Error("Block entity Data must be an NBT Compound.");
  return spongeVector(entity.Pos, "Block entity Pos");
}

function volumeOf(size: SchematicSize, profile: Pick<TargetProfile, "tier" | "streaming">) {
  for (const axis of ["width", "height", "length"] as const) {
    const dimension = size[axis];
    limit(axis, dimension, MAX_AXIS);
    if (!dimension) throw Object.assign(new Error(`Invalid Sponge ${axis}`), {
      code: "FORMAT_LIMIT", metric: axis, actual: dimension, limit: 1,
    });
  }
  const volume = size.width * size.height * size.length;
  limit("volume", volume, profile.tier === "extended" ? EXTENDED_VOLUME : REGULAR_VOLUME);
  if (!profile.streaming) limit("volume", volume, 1_000_000, "STREAMING_REQUIRED");
  return volume;
}

function localIndex(position: Position, size: SchematicSize) {
  const { x, y, z } = position;
  try {
    return blockIndex([x, y, z], size);
  } catch (error) {
    throw Object.assign(error as Error, { at: { x, y, z } });
  }
}

function paletteOf(tag: unknown, key: string, parseName: (name: string) => string, budget = Infinity) {
  const palette = new Map<number, string>();
  const compound = nbtCompound(tag, key);
  for (const name in compound) {
    const id = nbtInt(compound[name], key);
    if (id < 0 || palette.has(id)) throw new Error(`Invalid or duplicate ${key} index ${id}`);
    limit("paletteBytes", (palette.size + 1) * 48, budget, "WORKING_SET");
    palette.set(id, parseName(name));
  }
  return palette;
}

function biomeName(name: string) {
  if (!RESOURCE_LOCATION.test(name) || name.trim() !== name) throw new Error(`Invalid biome name ${name}`);
  return name;
}

function varIntLength(id: number) {
  let bytes = 1;
  for (; id > 127; id >>>= 7) bytes++;
  return bytes;
}

/** Holds the partial value when a Java NBT byte-array segment ends mid-VarInt. */
class VarInts {
  private id = 0;
  private shift = 0;
  private readonly label: string;

  constructor(label: string) {
    this.label = label;
  }

  read(byte: number): number {
    if (this.shift === 28 && byte > 7) throw new Error(`${this.label} contains an invalid palette VarInt`);
    const id = this.id | ((byte & 127) << this.shift);
    if (byte >= 128) {
      this.id = id;
      this.shift += 7;
      return -1;
    }
    this.id = this.shift = 0;
    return id;
  }

  finish() {
    if (this.shift) throw new Error(`${this.label} ends inside a palette VarInt`);
  }
}

function dataLength(name: string, length: number, volume: number) {
  limit(`${name}Bytes`, length, volume * 5);
  if (length < volume) throw new Error(`${name} has fewer entries than the schematic volume`);
}

function biomeData(tag: CompoundTag, volume: number, paletteBudget?: number) {
  const data = tag.Data;
  if (!(data instanceof Int8Array || data instanceof Uint8Array)) throw new Error("Biomes.Data must be an NBT Byte Array");
  dataLength("Biomes.Data", data.length, volume);
  const palette = paletteOf(tag.Palette, "biome palette", biomeName, paletteBudget);
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const reader = new VarInts("Biomes.Data");
  let cell = 0, offset = 0;
  const skipTo = (end: number) => {
    while (cell < end && offset < bytes.length) {
      const id = reader.read(bytes[offset++]);
      if (id < 0) continue;
      if (!palette.has(id)) throw new Error(`Biomes.Data references missing palette index ${id}`);
      cell++;
    }
    if (cell !== end) throw new Error("Biomes.Data ends before the source volume is filled");
    return offset;
  };
  const finish = () => {
    skipTo(volume);
    if (offset !== bytes.length) throw new Error("Biomes.Data has more entries than the source volume");
  };
  return { bytes, skipTo, finish };
}

function prepareBiomes(tag: CompoundTag, source: SchematicSize, size: SchematicSize, min: Position) {
  const volume = volumeOf(source, { tier: "extended", streaming: true });
  const { width, height, length } = size;
  const unchanged = min.x === 0 && min.y === 0 && min.z === 0 &&
    width === source.width && height === source.height && length === source.length;
  if (unchanged) {
    const { bytes, finish } = biomeData(tag, volume);
    finish();
    return { length: bytes.length, chunks: function* () { yield bytes; } };
  }

  // Source and target both advance in X/Z/Y order. Grown margins retain the
  // small-file convention of using the first source biome.
  function* runs() {
    const { bytes, skipTo, finish } = biomeData(tag, volume);
    const fill = bytes.subarray(0, skipTo(1));
    for (let y = min.y; y < min.y + height; y++) for (let z = min.z; z < min.z + length; z++) {
      const row = (y * source.length + z) * source.width;
      const copied = y < source.height && z < source.length ? Math.max(0, Math.min(width, source.width - min.x)) : 0;
      if (copied) {
        const first = row + min.x;
        const start = first === 0 ? 0 : skipTo(first);
        const end = skipTo(first + copied);
        yield { bytes: bytes.subarray(start, end), repeat: 1 };
      }
      if (copied < width) yield { bytes: fill, repeat: width - copied };
    }
    finish();
  }
  let byteLength = 0;
  for (const run of runs()) byteLength += run.bytes.length * run.repeat;
  function* chunks() {
    const buffer = new Uint8Array(IO_CHUNK);
    let used = 0;
    for (const { bytes, repeat } of runs()) for (let i = 0; i < repeat; i++) {
      for (let start = 0; start < bytes.length;) {
        const n = Math.min(bytes.length - start, buffer.length - used);
        buffer.set(bytes.subarray(start, start + n), used);
        used += n;
        start += n;
        if (used === buffer.length) {
          yield buffer;
          used = 0;
        }
      }
    }
    if (used) yield buffer.subarray(0, used);
  }
  return { length: byteLength, chunks };
}

const inBlocks = (path: NbtPath, name: string) => path.length === 3 && path[0] === "Schematic" && path[1] === "Blocks" && path[2] === name;
const entityKey = (x: number, y: number, z: number) => x + 65536 * (z + 65536 * y);
function entityPosition(key: number): [number, number, number] {
  return [key % 65536, Math.floor(key / 65536 ** 2), Math.floor(key / 65536) % 65536];
}

export async function decodeSpongeStream(ctx: DecodeContext, legacy?: () => Promise<DecodedStream>): Promise<DecodedStream> {
  const { input, profile, limits, signal } = ctx;
  const byPosition = new Map<number, Uint8Array>();
  const readLimits = { ...limits, resident: limits.resident - PAGE_BYTES };
  limit("workingBytes", PAGE_BYTES, limits.resident, "WORKING_SET");
  let original: CompoundTag | undefined;
  let dataBytes: number | undefined, blockEntityBytes = 0;
  const firstScan = readNbtStream(input, readLimits, {
    arrays: path => inBlocks(path, "Data"),
    lists: (path, element) => {
      if (!inBlocks(path, "BlockEntities")) return false;
      if (element !== TAG.COMPOUND && element !== TAG.END) throw new Error("Blocks.BlockEntities must be a list of compounds");
      return true;
    },
  }, signal);
  for await (const event of firstScan) {
    if (event.kind === "array") {
      if (event.type !== TAG.BYTE_ARRAY) throw new Error("Blocks.Data must be an NBT Byte Array");
      dataBytes = event.length;
    } else if (event.kind === "item") {
      const entity = nbtCompound(event.value, "Block entity");
      const [x, y, z] = spongeBlockEntityPosition(entity);
      const at = { x, y, z };
      try {
        if ([x, y, z].some(n => n < 0 || n >= MAX_AXIS)) throw new Error("Block entity Pos is outside the Sponge dimensions");
        const key = entityKey(x, y, z);
        if (byPosition.has(key)) throw new Error("Duplicate block entity");
        const item = measureTag(entity, 4, limits.nodes);
        limit("entityBytes", item.bytes + 3, MiB, "BLOCK_ENTITY");
        const bytes = await writeBlockEntity(entity);
        limit("entityBytes", bytes.byteLength, MiB, "BLOCK_ENTITY");
        limit("totalEntityBytes", blockEntityBytes += bytes.byteLength, 64 * MiB, "BLOCK_ENTITY");
        byPosition.set(key, bytes);
        readLimits.resident -= 128 + bytes.byteLength;
        limit("workingBytes", limits.resident - readLimits.resident, limits.resident, "WORKING_SET");
      } catch (error) {
        throw Object.assign(error as Error, { at });
      }
    } else {
      original = event.value;
    }
  }
  if (!original) throw new Error("Missing Sponge NBT root");
  if (legacy && original.Schematic === undefined && original.Version instanceof Int32 &&
      [1, 2].includes(original.Version.valueOf())) return legacy();
  const schematic = nbtCompound(original.Schematic, "Schematic");
  const version = nbtInt(schematic.Version, "Version");
  if (version !== 3) throw new Error(`Unsupported Sponge schematic version ${version}. Expected version 3.`);
  const size = spongeSize(schematic);
  const volume = volumeOf(size, profile);
  const offset: Vector = schematic.Offset === undefined ? [0, 0, 0] : spongeVector(schematic.Offset, "Offset");
  const dataVersion = nbtInt(schematic.DataVersion, "DataVersion");
  const blocks = schematic.Blocks === undefined ? undefined : nbtCompound(schematic.Blocks, "Blocks");
  const warnings: string[] = [];
  if (dataVersion < 0) warnings.push("The source schematic has an unknown Minecraft data version.");
  const metadata = schematic.Metadata === undefined ? undefined : nbtCompound(schematic.Metadata, "Metadata");
  const title = typeof metadata?.Name === "string" ? metadata.Name : undefined;
  if (blocks) {
    if (dataBytes === undefined) throw new Error("Blocks.Data must be an NBT Byte Array");
    dataLength("Blocks.Data", dataBytes, volume);
    if (blocks.BlockEntities !== undefined && !Array.isArray(blocks.BlockEntities)) throw new Error("Blocks.BlockEntities must be a list of compounds");
    delete blocks.Data;
    delete blocks.BlockEntities;
  }
  const { resident } = measureTag(original, 0, limits.nodes);
  readLimits.resident -= resident;
  limit("workingBytes", limits.resident - readLimits.resident, limits.resident, "WORKING_SET");
  const palette = blocks && paletteOf(blocks.Palette, "block palette", name => {
    const state = spongeBlockState(name);
    return isAir(state) ? AIR : state;
  }, readLimits.resident);
  if (palette) {
    readLimits.resident -= palette.size * 48;
    const namespaces = new Set<string>();
    for (const state of palette.values()) {
      const namespace = state.slice(0, state.indexOf(":"));
      if (namespace !== "minecraft") namespaces.add(namespace);
    }
    if (namespaces.size) warnings.push(`Preserved block data from custom namespaces: ${[...namespaces].sort().join(", ")}.`);
  }
  for (const key of byPosition.keys()) {
    const [x, y, z] = entityPosition(key);
    localIndex({ x, y, z }, size);
  }
  if (schematic.Biomes !== undefined) {
    biomeData(nbtCompound(schematic.Biomes, "Biomes"), volume, readLimits.resident).finish();
    warnings.push("Biome data is retained for export.");
  }
  const entities = schematic.Entities === undefined ? undefined : entityList(schematic.Entities);
  if (entities?.length) {
    for (const entity of entities) placeEntity(entity, { x: 0, y: 0, z: 0 });
    warnings.push(spongeEntityWarning);
  }
  async function* pages() {
    signal?.throwIfAborted();
    if (!palette) return;
    let sequence = 0, index = 0;
    let batch: SceneBlock[] = [];
    const vars = new VarInts("Blocks.Data");
    // The first pass provides geometry and BEs regardless of NBT field order.
    // On replay, parse the trailer but keep only the active byte-array segment.
    const replay = readNbtStream(input, readLimits, { arrays: () => true, lists: () => true }, signal);
    for await (const event of replay) {
      if (event.kind !== "array" || !inBlocks(event.path, "Data")) continue;
      if (event.type !== TAG.BYTE_ARRAY || event.length !== dataBytes) throw new Error("Sponge block data changed during replay");
      for (const byte of event.data) {
        const id = vars.read(byte);
        if (id < 0) continue;
        if (index >= volume) throw new Error("Blocks.Data has more entries than the schematic volume");
        const state = palette.get(id);
        if (state === undefined) {
          const [x, y, z] = blockPosition(index, size);
          throw Object.assign(new Error(`Blocks.Data references missing palette index ${id}`), { at: { x, y, z } });
        }
        const current = index++;
        if (state === AIR) continue;
        const p = blockPosition(current, size);
        let entity: Uint8Array | undefined;
        if (byPosition.size) {
          const key = entityKey(...p);
          entity = byPosition.get(key);
          if (entity) byPosition.delete(key);
        }
        batch.push(sceneBlock(p, state, entity));
        if (batch.length === 4096) {
          yield { sequence: sequence++, blocks: batch };
          batch = [];
          signal?.throwIfAborted();
        }
      }
    }
    vars.finish();
    if (index !== volume) throw new Error("Blocks.Data ends before the schematic volume is filled");
    const remaining = byPosition.keys().next();
    if (!remaining.done) {
      const [x, y, z] = entityPosition(remaining.value);
      throw Object.assign(new Error("Blocks.BlockEntities references an air block"), { at: { x, y, z } });
    }
    if (batch.length) yield { sequence, blocks: batch };
    signal?.throwIfAborted();
  }
  return { title, size, offset, dataVersion, original, sourceSpongeVersion: 3, warnings, pages: pages() };
}

function entityList(tag: unknown) {
  if (!Array.isArray(tag)) throw new Error("Sponge Entities must be an NBT list of compounds");
  const element = (tag as ListTag<Tag>)[TAG_TYPE];
  if (element !== undefined && element !== TAG.COMPOUND && (tag.length || element !== TAG.END)) {
    throw new Error("Sponge Entities must be an NBT list of compounds");
  }
  return tag as ListTag<CompoundTag>;
}

function placeEntity(tag: CompoundTag, min: Position) {
  const entity = nbtCompound(tag, "Entity");
  const pos = entity.Pos;
  if (!Array.isArray(pos) || pos.length !== 3) throw new Error("Entity Pos must be a list of three floating-point coordinates");
  const type = getTagType(pos[0]);
  if (type !== TAG.FLOAT && type !== TAG.DOUBLE) throw new Error("Entity Pos must use NBT Float or Double");
  const values = pos.map(value => type === TAG.FLOAT ? Math.fround(Number(value)) : Number(value));
  const at = { x: values[0], y: values[1], z: values[2] };
  const shifted = [min.x, min.y, min.z].map((delta, i) => {
    if (getTagType(pos[i]) !== type) throw new Error("Mixed coordinate types in Entity Pos");
    const value = values[i];
    const moved = delta ? value - delta : value;
    const stored = type === TAG.FLOAT ? Math.fround(moved) : moved;
    if (!Number.isFinite(value) || stored + delta !== value) {
      throw Object.assign(new Error("Entity coordinate cannot be translated exactly"), {
        code: "LOSSY", metric: "entityPosition", actual: value, limit: "exact translation", at,
        suggestion: "Keep the declared Sponge dimensions to retain the entity position.",
      });
    }
    return type === TAG.FLOAT ? new Float32(stored) : stored;
  });
  return { ...entity, Pos: Object.assign(shifted, { [TAG_TYPE]: type }) };
}

const utf = new MUtf8Encoder();
const primitiveWidths = [0, 1, 2, 4, 8, 4, 8];
function textBytes(value: string) {
  if (value.startsWith("\uFEFF")) throw new Error("Unsupported NBT BOM");
  const length = utf.encode(value).length;
  limit("stringBytes", length, MAX_AXIS);
  return length;
}

// Count NBT nodes and estimate the largest leaf/list serialization and the
// retained metadata. Named compounds and byte arrays are written in segments.
function measureTag(tag: Tag, depth: number, maxNodes: number) {
  let nodes = 0, resident = 0, largest = 0;
  function count(n: number) { limit("nodes", nodes += n, maxNodes); }
  function visit(value: Tag, level: number, segmented: boolean): number {
    limit("depth", level, 128);
    count(1);
    resident += 80;
    const type = getTagType(value);
    let bytes = type === null ? 0 : primitiveWidths[type];
    if (type === TAG.COMPOUND) {
      bytes = 1;
      for (const key in value as CompoundTag) {
        if (!Object.hasOwn(value as CompoundTag, key) || key === "__proto__") throw new Error(`Invalid NBT field ${key}`);
        const length = textBytes(key);
        resident += length * 2;
        const child = (value as CompoundTag)[key];
        if (child === undefined) throw new Error(`Missing NBT value for ${key}`);
        const named = 3 + length + visit(child, level + 1, segmented);
        if (segmented) {
          const childType = getTagType(child);
          const chunk = childType === TAG.COMPOUND ? 3 + length : childType === TAG.BYTE_ARRAY ? 7 + length : named;
          largest = Math.max(largest, chunk);
        }
        bytes += named;
      }
    } else if (type === TAG.LIST) {
      const list = value as ListTag<Tag>;
      const element = list[TAG_TYPE] ?? getTagType(list[0]) ?? TAG.END;
      bytes = 5;
      for (const item of list) {
        if (getTagType(item) !== element) throw new Error("Mixed NBT list element types");
        bytes += visit(item, level + 1, false);
      }
    } else if (type === TAG.STRING) {
      const length = textBytes(value as string);
      bytes = 2 + length;
      resident += length * 2;
    } else if (type === TAG.BYTE_ARRAY || type === TAG.INT_ARRAY || type === TAG.LONG_ARRAY) {
      const array = value as Int8Array | Int32Array | BigInt64Array;
      if (type !== TAG.BYTE_ARRAY) count(array.length);
      resident += array.byteLength;
      bytes = 4 + array.byteLength;
    } else if (type === null) throw new Error("Invalid NBT tag");
    if (segmented && type !== TAG.COMPOUND && type !== TAG.BYTE_ARRAY) largest = Math.max(largest, bytes);
    return bytes;
  }
  const bytes = visit(tag, depth, true);
  return { nodes, resident, largest, bytes };
}

async function* namedFields(tags: CompoundTag): AsyncGenerator<Uint8Array> {
  for (const name in tags) {
    const tag = tags[name];
    if (tag instanceof Int8Array || tag instanceof Uint8Array) {
      yield header(TAG.BYTE_ARRAY, name, tag.length);
      yield new Uint8Array(tag.buffer, tag.byteOffset, tag.byteLength);
    } else if (getTagType(tag) === TAG.COMPOUND) {
      yield header(TAG.COMPOUND, name);
      yield* namedFields(tag as CompoundTag);
      yield END;
    } else {
      yield await fields({ [name]: tag });
    }
  }
}

function unsupportedPlacement(document: EncodingContext["document"]): Loss[] {
  const losses: Loss[] = [];
  if (document.parts?.length) losses.push({ kind: "parts", count: document.parts.length, samples: document.parts.slice(0, 5).map(part => part.name) });
  if (document.regions?.length) losses.push({ kind: "regions", count: document.regions.length, samples: document.regions.slice(0, 5).map(region => region.name) });
  if (document.entrance) losses.push({ kind: "entrance", count: 1, samples: [document.entrance] });
  return losses;
}

function entityPayload(bytes: Uint8Array) {
  const nameLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint16(1);
  return bytes.subarray(3 + nameLength);
}

export async function prepareSponge(ctx: EncodingContext): Promise<PreparedEncoding> {
  const { document, limits, min } = ctx;
  const { size, offset, dataVersion } = document;
  const volume = volumeOf(size, ctx.profile);
  if (offset.length !== 3) throw new Error("Offset must contain three signed 32-bit integers");
  checkSignedVector(offset);
  checkSignedVector([dataVersion, 0, 0]);
  const { Schematic: original, ...rootExtras } = document.original ?? {};
  const {
    Version: _version, DataVersion: _dataVersion, Width: _width, Height: _height, Length: _length, Offset: _offset,
    Blocks: originalBlocks, Biomes: originalBiomes, Entities: originalEntities, Metadata: originalMetadata, ...schematicExtras
  } = original === undefined ? {} : nbtCompound(original, "Schematic");
  const { Palette: _oldPalette, Data: _oldData, BlockEntities: _oldEntities, ...blockExtras } =
    originalBlocks === undefined ? {} : nbtCompound(originalBlocks, "Blocks");
  const { Data: _oldBiomeData, ...biomeExtras } = originalBiomes === undefined ? {} : nbtCompound(originalBiomes, "Biomes");
  const entities = originalEntities === undefined ? undefined : entityList(originalEntities);
  const sourceMetadata = originalMetadata === undefined ? undefined : nbtCompound(originalMetadata, "Metadata");
  const metadata = document.title === undefined ? sourceMetadata : { ...sourceMetadata, Name: document.title };
  const dimensions: CompoundTag = {
    Version: new Int32(3), DataVersion: new Int32(dataVersion), Width: new Int16(size.width),
    Height: new Int16(size.height), Length: new Int16(size.length), Offset: new Int32Array(offset),
  };
  const paletteIds = new Map([[AIR, 0]]);
  const aliases = new Map<string, number>();
  for (const state of ctx.palette) {
    const name = spongeBlockState(state);
    if (isAir(name)) continue;
    if (!paletteIds.has(name)) paletteIds.set(name, paletteIds.size);
    aliases.set(state, paletteIds.get(name)!);
  }
  const palette = Object.fromEntries(Array.from(paletteIds, ([name, id]) => [name, new Int32(id)]));
  const stats = measureTag({
    ...rootExtras, Schematic: { ...schematicExtras, ...dimensions, ...(metadata && { Metadata: metadata }),
      Blocks: { ...blockExtras, Palette: palette, Data: new Uint8Array(), BlockEntities: [] },
      ...(originalBiomes !== undefined && { Biomes: { ...biomeExtras, Data: new Uint8Array() } }),
      ...(entities && { Entities: [] }),
    },
  }, 0, limits.nodes);
  let entityWorkingBytes = 0;
  if (entities) for (const entity of entities) {
    const item = measureTag(placeEntity(entity, min), 3, limits.nodes);
    limit("nodes", stats.nodes += item.nodes, limits.nodes);
    stats.resident += item.resident;
    entityWorkingBytes = Math.max(entityWorkingBytes, 3 * item.resident);
  }
  const biomeArrayBytes = _oldBiomeData instanceof Int8Array || _oldBiomeData instanceof Uint8Array ? _oldBiomeData.byteLength : 0;
  const biomePaletteBytes = originalBiomes === undefined ? 0 : Object.keys(nbtCompound(biomeExtras.Palette, "biome palette")).length * 48;
  const metadataBytes = stats.resident + biomeArrayBytes + biomePaletteBytes;
  const scanWorkingBytes = Math.max(0, ctx.scanBytes - ctx.paletteBytes);
  const baseBytes = metadataBytes + aliases.size * 48 + paletteIds.size * 48 + scanWorkingBytes + 3 * IO_CHUNK;
  limit("workingBytes", baseBytes + Math.max(3 * stats.largest, entityWorkingBytes), limits.resident, "WORKING_SET");
  const biomes = originalBiomes === undefined ? undefined :
    prepareBiomes(originalBiomes as CompoundTag, spongeSize(original as CompoundTag), size, min);
  let blockDataLength = volume, blockEntityCount = 0, blockEntityBytes = 0;
  let lastIndex = -1, ordered = true;
  const { width } = size;
  const rowsPerBatch = Math.max(1, Math.min(Math.floor(1_048_576 / width),
    Math.floor((limits.resident - baseBytes - Math.max(3 * stats.largest, entityWorkingBytes)) / (width * 4))));
  const batchCells = rowsPerBatch * width;
  const occupiedBatches = new Set<number>();
  for await (const page of ctx.pages()) for (const block of page.blocks) {
    const id = aliases.get(block.state);
    const index = localIndex(block, size);
    if (id === undefined) throw Object.assign(new Error("Block state is missing from the measured palette"), { at: { x: block.x, y: block.y, z: block.z } });
    ordered &&= lastIndex < index;
    lastIndex = index;
    if (!ctx.source.root) {
      occupiedBatches.add(Math.floor(index / batchCells));
      limit("workingBytes", baseBytes + occupiedBatches.size * 40, limits.resident, "WORKING_SET");
    }
    blockDataLength += varIntLength(id) - 1;
    if (!block.entity) continue;
    try {
      limit("entityBytes", block.entity.length, MiB, "BLOCK_ENTITY");
      limit("totalEntityBytes", blockEntityBytes += block.entity.length, 64 * MiB, "BLOCK_ENTITY");
      const entity = await readBlockEntity(block.entity);
      const [x, y, z] = spongeBlockEntityPosition(entity);
      if (x !== block.x || y !== block.y || z !== block.z) throw new Error("Block entity Pos differs from its placed block");
      const item = measureTag(entity, 4, limits.nodes);
      limit("nodes", stats.nodes += item.nodes, limits.nodes);
      entityWorkingBytes = Math.max(entityWorkingBytes, item.resident + block.entity.length * 2);
      blockEntityCount++;
    } catch (error) {
      throw Object.assign(error as Error, { at: { x: block.x, y: block.y, z: block.z } });
    }
  }
  limit("expandedBytes", blockDataLength + (biomes?.length ?? 0) + blockEntityBytes, limits.expanded);
  const batchesNeeded = !ordered && !ctx.source.root;
  const workingBytes = baseBytes + occupiedBatches.size * 40 +
    Math.max(3 * stats.largest, entityWorkingBytes, batchesNeeded ? Math.min(batchCells, volume) * 4 : 0);
  limit("workingBytes", workingBytes, limits.resident, "WORKING_SET");

  async function* occupied(signal?: AbortSignal) {
    const pairs = new Uint32Array(8192);
    if (ordered) {
      for await (const page of ctx.pages(signal)) {
        let used = 0;
        for (const block of page.blocks) {
          pairs[used++] = localIndex(block, size);
          pairs[used++] = aliases.get(block.state)!;
        }
        if (used) yield pairs.subarray(0, used);
      }
      return;
    }
    let used = 0;
    const root = ctx.source.root;
    if (root) {
      // The pinned root can look up source-page X spans without replaying the whole source for each band.
      for (let y = 0; y < size.height; y++) for (let z = 0; z < size.length; z++) {
        signal?.throwIfAborted();
        const sy = min.y + y, sz = min.z + z;
        const py = Math.floor(sy / SCENE_PAGE_SIZE), pz = Math.floor(sz / SCENE_PAGE_SIZE);
        const row = width * (z + y * size.length);
        for (let x = 0; x < width;) {
          const sx = min.x + x;
          const count = Math.min(width - x, SCENE_PAGE_SIZE - (sx % SCENE_PAGE_SIZE));
          const page = root.pageAt(Math.floor(sx / SCENE_PAGE_SIZE), py, pz);
          if (page) {
            const local = scenePageLocalIndex(sx, sy, sz);
            for (let i = 0; i < count; i++) {
              const state = page.stateForId(page.stateIdAt(local + i));
              const id = state === undefined ? undefined : aliases.get(state);
              if (id === undefined) continue;
              pairs[used++] = row + x + i;
              pairs[used++] = id;
              if (used === pairs.length) {
                yield pairs;
                used = 0;
              }
            }
          }
          x += count;
        }
      }
      if (used) yield pairs.subarray(0, used);
      return;
    }
    const ids = new Uint32Array(Math.min(batchCells, volume));
    for (let start = 0; start < volume; start += batchCells) {
      if (!occupiedBatches.has(start / batchCells)) continue;
      ids.fill(0);
      const end = Math.min(start + batchCells, volume);
      for await (const page of ctx.pages(signal)) for (const block of page.blocks) {
        const index = localIndex(block, size);
        if (index >= start && index < end) {
          if (ids[index - start]) throw Object.assign(new Error("Duplicate Sponge block"), { at: { x: block.x, y: block.y, z: block.z } });
          ids[index - start] = aliases.get(block.state)!;
        }
      }
      for (let index = start; index < end; index++) {
        const id = ids[index - start];
        if (!id) continue;
        pairs[used++] = index;
        pairs[used++] = id;
        if (used === pairs.length) {
          yield pairs;
          used = 0;
        }
      }
    }
    if (used) yield pairs.subarray(0, used);
  }

  async function* blockData(signal?: AbortSignal) {
    const bytes = new Uint8Array(IO_CHUNK);
    let used = 0, cursor = 0, written = 0;
    function* pad(end: number) {
      while (cursor < end) {
        const count = Math.min(end - cursor, bytes.length - used);
        bytes.fill(0, used, used + count);
        used += count;
        cursor += count;
        if (used === bytes.length) {
          yield bytes;
          written += used;
          used = 0;
        }
      }
    }
    for await (const pairs of occupied(signal)) {
      for (let i = 0; i < pairs.length; i += 2) {
        const index = pairs[i];
        let id = pairs[i + 1];
        if (index < cursor || !id) throw new Error("Invalid Sponge block replay");
        if (index !== cursor) yield* pad(index);
        if (bytes.length - used < 5) {
          yield bytes.subarray(0, used);
          written += used;
          used = 0;
        }
        while (id >= 128) {
          bytes[used++] = (id & 127) | 128;
          id >>>= 7;
        }
        bytes[used++] = id;
        cursor++;
      }
    }
    yield* pad(volume);
    if (used) yield bytes.subarray(0, used);
    if (written + used !== blockDataLength) throw new Error("Sponge block replay changed the measured length");
  }

  async function* chunks(signal?: AbortSignal) {
    yield header(TAG.COMPOUND, "");
    yield* namedFields(rootExtras);
    yield header(TAG.COMPOUND, "Schematic");
    yield* namedFields(dimensions);
    if (metadata) yield* namedFields({ Metadata: metadata });
    yield* namedFields(schematicExtras);
    yield header(TAG.COMPOUND, "Blocks");
    yield* namedFields({ Palette: palette });
    yield* namedFields(blockExtras);
    yield header(TAG.BYTE_ARRAY, "Data", blockDataLength);
    yield* blockData(signal);
    yield header(TAG.LIST, "BlockEntities", blockEntityCount, TAG.COMPOUND);
    if (blockEntityCount) {
      let written = 0;
      for await (const page of ctx.pages(signal)) for (const block of page.blocks) if (block.entity) {
        yield entityPayload(block.entity);
        written++;
      }
      if (written !== blockEntityCount) throw new Error("Sponge block entity replay changed the measured count");
    }
    yield END;
    if (biomes) {
      yield header(TAG.COMPOUND, "Biomes");
      yield* namedFields(biomeExtras);
      yield header(TAG.BYTE_ARRAY, "Data", biomes.length);
      yield* biomes.chunks();
      yield END;
    }
    if (entities) {
      yield header(TAG.LIST, "Entities", entities.length, TAG.COMPOUND);
      for (const entity of entities) {
        yield* namedFields(placeEntity(entity, min));
        yield END;
      }
    }
    yield END;
    yield END;
  }
  return {
    volume, workingBytes, nodes: stats.nodes, losses: unsupportedPlacement(document),
    warnings: ctx.mode.air === "skip" && ctx.solidBlocks < volume ? ["放置 Sponge 蓝图时启用忽略空气，以保留源蓝图空位对应的目标方块。"] : [],
    async write(emit, signal) {
      const expanded = await gzipNbt(chunks(signal), emit, limits, signal);
      signal?.throwIfAborted();
      return expanded;
    },
  };
}
