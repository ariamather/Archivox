import { Int16, Int32, TAG, TAG_TYPE, type CompoundTag } from "nbtify";
import { checkExchangeSize, checkSignedVector, compoundList, nbtCompound, nbtInt, nbtList, type Vector } from "./exchange-common.ts";

const DEFAULT_V1_DATA_VERSION = 1631; // Java 1.13.2, also used by WorldEdit.
const ACTIVE_VERSION = 3;
const RESOURCE_LOCATION = /^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/;

function vector(value: unknown, key: string): Vector {
  if (!(value instanceof Int32Array) || value.length !== 3) throw new Error(`Sponge ${key} 必须是含三个整数的 NBT Int Array。`);
  return [value[0]!, value[1]!, value[2]!];
}

function dimension(value: unknown, key: string) {
  if (!(value instanceof Int16)) throw new Error(`Sponge ${key} 必须是 NBT Short。`);
  return value.valueOf() & 0xffff;
}

function readLegacyEntities(source: unknown, kind: "block" | "entity", absoluteMin?: Vector) {
  if (source === undefined) return undefined;
  const items = nbtList(source, "BlockEntities / Entities");
  return compoundList(items.map((item) => {
    const { Id, Pos, ...data } = nbtCompound(item, "BlockEntities / Entities entry");
    if (typeof Id !== "string") throw new Error("Sponge 实体缺少 Id。");
    // v1 examples used mixed-case vanilla IDs. The Java registry now uses
    // lowercase names. Custom namespaces retain their exact spelling.
    const identifier = !Id.includes(":") || Id.startsWith("minecraft:") ? Id.toLowerCase() : Id;
    if (!RESOURCE_LOCATION.test(identifier) || identifier.trim() !== identifier) throw new Error("Sponge 实体 Id 无效。");
    if (kind === "block") {
      vector(Pos, "BlockEntity.Pos");
      return { Id: identifier, Pos: Pos as Int32Array, Data: data };
    }
    if (!Array.isArray(Pos) || Pos.length !== 3 ||
        Pos.some((value) => typeof value !== "number" || !Number.isFinite(value))) {
      throw new Error("Sponge 实体的位置必须包含三个有限数。");
    }
    const position = absoluteMin ? Pos.map((v, index) => Number(v) - absoluteMin[index]!) : Pos;
    return { Id: identifier, Pos: Object.assign(position, { [TAG_TYPE]: TAG.DOUBLE }), Data: data };
  }));
}

function biomeColumns(palette: CompoundTag, data: Int8Array | Uint8Array, width: number, height: number, length: number) {
  const indices = new Set<number>();
  for (const [key, value] of Object.entries(palette)) {
    const index = nbtInt(value, "BiomePalette ID");
    if (!RESOURCE_LOCATION.test(key) || key.trim() !== key || index < 0 || indices.has(index)) {
      throw new Error("旧版 Sponge 群系调色板包含无效或重复的 ID。");
    }
    indices.add(index);
  }
  let cursor = 0;
  for (let column = 0; column < width * length; column++) {
    let id = 0;
    for (let shift = 0; ; shift += 7) {
      const signedByte = data[cursor++];
      if (signedByte === undefined) throw new Error("旧版 Sponge 群系列数不足。");
      const byte = signedByte & 0xff;
      if (shift === 28 && byte > 7) throw new Error("旧版 Sponge 群系包含无效的 VarInt。");
      id |= (byte & 0x7f) << shift;
      if (byte < 0x80) break;
    }
    if (!indices.has(id)) throw new Error(`旧版 Sponge 群系列引用不存在的编号 ${id}。`);
  }
  if (cursor !== data.length) throw new Error("旧版 Sponge 群系数组包含多余的列。");
  const result = new Uint8Array(data.length * height);
  for (let y = 0; y < height; y++) result.set(data, y * data.length);
  return result;
}

export function upgradeLegacySponge(source: CompoundTag, version: number) {
  const {
    Version: _legacyVersion, DataVersion: oldDataVersion, Offset: oldOffset, PaletteMax: paletteMax,
    Palette, BlockData, BlockEntities, TileEntities, Entities, BiomePalette, BiomeData,
    BiomePaletteMax, Metadata, ...extra
  } = source;
  const size = {
    width: dimension(source.Width, "Width"),
    height: dimension(source.Height, "Height"),
    length: dimension(source.Length, "Length"),
  };
  checkExchangeSize(size);
  const warnings = [`已读取 Sponge v${version}，导出为 Sponge v3。`];
  const dataVersion = oldDataVersion === undefined && version === 1
    ? DEFAULT_V1_DATA_VERSION
    : nbtInt(oldDataVersion, "DataVersion");
  if (oldDataVersion === undefined) warnings.push("Sponge v1 未声明数据版本，采用 WorldEdit 的 Java 1.13.2 兼容版本。");

  const palette = nbtCompound(Palette, "Palette");
  if (paletteMax !== undefined && nbtInt(paletteMax, "PaletteMax") < Object.keys(palette).length) {
    throw new Error("旧版 Sponge 的 PaletteMax 小于调色板大小。");
  }
  if (BlockData === undefined) throw new Error("旧版 Sponge 缺少 BlockData。");
  if (BlockEntities !== undefined && TileEntities !== undefined) throw new Error("旧版 Sponge 同时声明了两组方块实体。");

  const metadata = Metadata === undefined ? {} : nbtCompound(Metadata, "Metadata");
  const min = oldOffset === undefined ? [0, 0, 0] as const : vector(oldOffset, "Offset");
  const worldEdit = metadata.WorldEdit === undefined ? {} : nbtCompound(metadata.WorldEdit, "Metadata.WorldEdit");
  let offset = min;
  let migratedMetadata = metadata;
  let worldEditCoordinates = false;
  if (metadata.WEOffsetX !== undefined || metadata.WEOffsetY !== undefined || metadata.WEOffsetZ !== undefined) {
    offset = [nbtInt(metadata.WEOffsetX, "WEOffsetX"), nbtInt(metadata.WEOffsetY, "WEOffsetY"), nbtInt(metadata.WEOffsetZ, "WEOffsetZ")];
    worldEditCoordinates = true;
  } else if (worldEdit.Offset !== undefined) {
    offset = vector(worldEdit.Offset, "WorldEdit.Offset");
    worldEditCoordinates = true;
  }
  if (worldEditCoordinates) {
    const origin = checkSignedVector([min[0] - offset[0], min[1] - offset[1], min[2] - offset[2]]);
    migratedMetadata = { ...metadata, WorldEdit: { ...worldEdit, Origin: new Int32Array(origin) } };
  }

  const blocks: CompoundTag = { Palette: palette, Data: BlockData };
  if (BlockEntities !== undefined || TileEntities !== undefined) {
    blocks.BlockEntities = readLegacyEntities(BlockEntities ?? TileEntities, "block");
  }
  const schematic: CompoundTag = {
    ...extra, Version: new Int32(ACTIVE_VERSION), DataVersion: new Int32(dataVersion),
    Offset: new Int32Array(offset), Metadata: migratedMetadata, Blocks: blocks,
  };
  if (Entities !== undefined) schematic.Entities = readLegacyEntities(Entities, "entity", worldEditCoordinates ? min : undefined);
  if (BiomeData !== undefined && BiomePalette === undefined) {
    warnings.push("群系使用无调色板的旧版数字 ID，转换为 v3 时未导出群系。");
  } else if (BiomeData !== undefined) {
    if (!(BiomeData instanceof Int8Array) && !(BiomeData instanceof Uint8Array)) {
      throw new Error("旧版 Sponge 的 BiomeData 必须是 NBT Byte Array。");
    }
    const biomes = nbtCompound(BiomePalette, "BiomePalette");
    if (BiomePaletteMax !== undefined && nbtInt(BiomePaletteMax, "BiomePaletteMax") < Object.keys(biomes).length) {
      throw new Error("旧版 Sponge 的 BiomePaletteMax 小于调色板大小。");
    }
    schematic.Biomes = { Palette: biomes, Data: biomeColumns(biomes, BiomeData, size.width, size.height, size.length) };
  }
  return { root: { Schematic: schematic } satisfies CompoundTag, warnings };
}
