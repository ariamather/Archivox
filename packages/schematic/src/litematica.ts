import { Int32, type CompoundTag } from "nbtify";
import type { SceneBlock } from "../../core/src/index.ts";
import {
  AIR, blockIndex, blockPosition, checkExchangeSize, checkSignedVector, compoundList, crossFormatWarnings,
  customNamespaceWarning, exportBlockEntity, importBlockEntity, JAVA_1201_DATA_VERSION, MAX_EXCHANGE_CELLS,
  nbtCompound, nbtInt, nbtList, nbtVector, paletteState, paletteTag, readJavaNbt, sceneBlock, sizeOf,
  sizeVector, validatedBlocks, vectorTag, writeJavaNbt, type BlueprintExportOptions, type BlueprintExportResult, type Vector,
} from "./exchange-common.ts";
import type { SchematicDocument, SchematicSize } from "./index.ts";

export const STRUCTURE_VOID = "minecraft:structure_void";
export const MAX_LITEMATICA_REGIONS = 1_024;

export interface LitematicaRegion {
  readonly name: string;
  /** Positions are relative to the placement origin, including negative axes. */
  readonly position: Vector;
  readonly size: Vector;
}

export interface RegionBox {
  readonly min: Vector;
  readonly max: Vector;
}

export interface Geometry extends RegionBox {
  readonly size: SchematicSize;
  readonly volume: number;
}

export function translate([x, y, z]: Vector, [dx, dy, dz]: Vector): Vector {
  return [x + dx, y + dy, z + dz];
}

export function normalize([x, y, z]: Vector, [dx, dy, dz]: Vector): Vector {
  return [x - dx, y - dy, z - dz];
}

export function regionGeometry(region: LitematicaRegion): Geometry {
  checkSignedVector(region.position);
  checkSignedVector(region.size);
  if (region.size.some(n => n === 0)) throw new Error("Litematica 区域尺寸不能为零。");
  const { position: [x, y, z], size: [w, h, l] } = region;
  const end: Vector = [x + w - Math.sign(w), y + h - Math.sign(h), z + l - Math.sign(l)];
  checkSignedVector(end);
  const min: Vector = [Math.min(x, end[0]), Math.min(y, end[1]), Math.min(z, end[2])];
  const max: Vector = [Math.max(x, end[0]), Math.max(y, end[1]), Math.max(z, end[2])];
  const size = sizeOf([Math.abs(w), Math.abs(h), Math.abs(l)]);
  return { min, max, size, volume: size.width * size.height * size.length };
}

export function boundsOf(geometries: readonly RegionBox[]) {
  const min: Vector = [
    Math.min(...geometries.map((region) => region.min[0])),
    Math.min(...geometries.map((region) => region.min[1])),
    Math.min(...geometries.map((region) => region.min[2])),
  ];
  const max: Vector = [
    Math.max(...geometries.map((region) => region.max[0])),
    Math.max(...geometries.map((region) => region.max[1])),
    Math.max(...geometries.map((region) => region.max[2])),
  ];
  const size = sizeOf(translate(normalize(max, min), [1, 1, 1]));
  return { min, max, size };
}

export function contains(box: RegionBox, [x, y, z]: Vector) {
  return box.min[0] <= x && x <= box.max[0] &&
    box.min[1] <= y && y <= box.max[1] && box.min[2] <= z && z <= box.max[2];
}

export function intersects(a: RegionBox, b: RegionBox) {
  return a.min[0] <= b.max[0] && b.min[0] <= a.max[0] &&
    a.min[1] <= b.max[1] && b.min[1] <= a.max[1] && a.min[2] <= b.max[2] && b.min[2] <= a.max[2];
}

export function cellBits(size: number) { return Math.max(2, Math.ceil(Math.log2(size))); }

function* unpackStates(words: BigInt64Array, palette: string[], volume: number) {
  const bits = cellBits(palette.length);
  const mask = (1n << BigInt(bits)) - 1n;
  if (words.length !== Math.ceil(bits * volume / 64)) throw new Error("Litematica BlockStates 的长度与尺寸或调色板不符。");
  for (let index = 0; index < volume; index++) {
    const bit = index * bits;
    const word = Math.floor(bit / 64);
    const offset = bit % 64;
    let value = BigInt.asUintN(64, words[word]!) >> BigInt(offset);
    if (offset + bits > 64) value |= words[word + 1]! << BigInt(64 - offset);
    const state = palette[Number(value & mask)];
    if (state === undefined) throw new Error("Litematica 格子引用了不存在的调色板编号。");
    yield state;
  }
}

function packStates(entries: ReadonlyMap<number, number>, paletteSize: number, volume: number) {
  const bits = cellBits(paletteSize);
  const words = new BigInt64Array(Math.ceil(bits * volume / 64));
  for (const [index, id] of entries) {
    const bit = index * bits;
    const word = Math.floor(bit / 64);
    const offset = bit % 64;
    words[word] |= BigInt(id) << BigInt(offset);
    if (offset + bits > 64) words[word + 1] |= BigInt(id) >> BigInt(64 - offset);
  }
  return words;
}

export async function decodeLitematica(bytes: Uint8Array): Promise<SchematicDocument> {
  const root = await readJavaNbt(bytes);
  const version = nbtInt(root.Version, "Version");
  if (version < 4 || version > 7) throw new Error(`Litematica v${version} 超出已实现的格式范围（v4–v7）。`);
  const dataVersion = root.MinecraftDataVersion === undefined ? -1 : nbtInt(root.MinecraftDataVersion, "MinecraftDataVersion");
  const metadata = root.Metadata === undefined ? undefined : nbtCompound(root.Metadata, "Metadata");
  const title = typeof metadata?.Name === "string" ? metadata.Name : undefined;
  const regions = Object.entries(nbtCompound(root.Regions, "Regions")).map(([name, entry]) => {
    const tag = nbtCompound(entry, "Litematica region");
    const region = { name, position: nbtVector(tag.Position, "Position"), size: nbtVector(tag.Size, "Size") };
    return { tag, region, geometry: regionGeometry(region) };
  });
  if (!regions.length || regions.length > MAX_LITEMATICA_REGIONS) throw new Error("Litematica 文件必须有 1 至 1,024 个区域。");
  if (regions.reduce((total, { geometry }) => total + geometry.volume, 0) > MAX_EXCHANGE_CELLS) {
    throw new Error("Litematica 各区域累计体积超过 100 万格。");
  }
  const bounds = boundsOf(regions.map(({ geometry }) => geometry));
  checkExchangeSize(bounds.size);
  const blocks = new Map<number, SceneBlock>();
  let overlaps = 0;
  let conflicts = 0;
  let entities = 0;
  let ticks = 0;
  // Litematica stores regions in an unordered compound. Stable name order
  // resolves malformed overlaps reproducibly. Void and air never erase solids.
  regions.sort(({ region: a }, { region: b }) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const previousGeometries: Geometry[] = [];
  for (const { tag, geometry } of regions) {
    const palette = nbtList(tag.BlockStatePalette, "BlockStatePalette").map(paletteState);
    if (!palette.length || !(tag.BlockStates instanceof BigInt64Array)) throw new Error("Litematica 区域的调色板或 BlockStates 无效。");
    const tileEntities = new Map<number, CompoundTag>();
    for (const entry of tag.TileEntities === undefined ? [] : nbtList(tag.TileEntities, "TileEntities")) {
      const entity = nbtCompound(entry, "TileEntities entry");
      const index = blockIndex(nbtVector(entity, "TileEntities position"), geometry.size);
      if (tileEntities.has(index)) throw new Error("Litematica 区域包含重复的方块实体坐标。");
      tileEntities.set(index, entity);
    }
    for (const key of ["Entities", "PendingBlockTicks", "PendingFluidTicks"] as const) {
      if (tag[key] === undefined) continue;
      const count = nbtList(tag[key], key).length;
      if (key === "Entities") entities += count;
      else ticks += count;
    }
    const translation = normalize(geometry.min, bounds.min);
    const overlapping = previousGeometries.filter(previous => intersects(previous, geometry));
    previousGeometries.push(geometry);
    const keep = keepState(tag, palette);
    let localIndex = 0;
    for (const state of unpackStates(tag.BlockStates, palette, geometry.volume)) {
      const local = blockPosition(localIndex, geometry.size);
      const position = translate(local, translation);
      const index = blockIndex(position, bounds.size);
      const tile = tileEntities.get(localIndex++);
      if (overlapping.length) {
        const absolute = translate(local, geometry.min);
        if (overlapping.some(previous => contains(previous, absolute))) overlaps++;
      }
      if (state === AIR || state === keep) {
        if (tile !== undefined) throw new Error("Litematica 方块实体位于空气格。");
        continue;
      }
      if (tile && state === STRUCTURE_VOID) throw new Error("Litematica 方块实体位于结构空位。");
      const previous = blocks.get(index);
      if (previous && (state === STRUCTURE_VOID || previous.state !== STRUCTURE_VOID)) {
        if (state !== STRUCTURE_VOID && (state !== previous.state || tile || previous.entity)) conflicts++;
        continue;
      }
      const entity = tile === undefined ? undefined : await importBlockEntity(tile, position);
      blocks.set(index, sceneBlock(position, state, entity));
    }
  }
  const warnings: string[] = [];
  if (dataVersion < 0) warnings.push("Litematica 文件缺少 Java 数据版本，沿用源方块状态。");
  if (overlaps) warnings.push(`区域有 ${overlaps} 次重叠，其中 ${conflicts} 次方块或实体冲突，按区域名称顺序保留第一个实心方块。`);
  if (entities) warnings.push(`未导入 ${entities} 个普通实体。`);
  if (ticks) warnings.push(`未导入 ${ticks} 个计划的方块或流体刻。`);
  const values = [...blocks.values()];
  customNamespaceWarning(values, warnings);
  return { title, size: bounds.size, offset: bounds.min, dataVersion, blocks: values, warnings, regions: regions.map(({ region }) => region) };
}

export function keepState(tag: CompoundTag, palette: readonly string[]) {
  // The native palette encodes the skip behavior. This tag lets our readers
  // distinguish generated gaps from structure void cells in other schematics.
  if (tag.ArchivoxKeep === undefined) return undefined;
  const id = nbtInt(tag.ArchivoxKeep, "ArchivoxKeep");
  if (palette[id] !== STRUCTURE_VOID) throw new Error("Invalid Litematica keep state");
  return STRUCTURE_VOID;
}

function existingRegions(document: SchematicDocument, blocks: readonly SceneBlock[]) {
  const source = document.regions;
  if (!source?.length || source.length > MAX_LITEMATICA_REGIONS) return undefined;
  const geometries = source.map(regionGeometry);
  const bounds = boundsOf(geometries);
  if (bounds.min.some((n, axis) => n !== document.offset[axis]) ||
      sizeVector(bounds.size).some((n, axis) => n !== sizeVector(document.size)[axis])) return undefined;
  if (geometries.some((geometry, i) => geometries.slice(0, i).some(previous => intersects(previous, geometry)))) return undefined;
  const groups: SceneBlock[][] = source.map(() => []);
  for (const block of blocks) {
    const position = translate([block.x, block.y, block.z], bounds.min);
    const owner = geometries.findIndex(geometry => contains(geometry, position));
    if (owner < 0) return undefined;
    groups[owner]!.push(block);
  }
  return source.map((region, index) => ({ region, geometry: geometries[index]!, blocks: groups[index]! }));
}

export async function encodeLitematica(
  document: SchematicDocument, blocks: readonly SceneBlock[], options: BlueprintExportOptions,
): Promise<BlueprintExportResult> {
  const states = validatedBlocks(document, blocks);
  if (document.dataVersion < 0) {
    const { javaBlockState } = await import("./java-catalog.ts");
    if ([...states.values()].some((state) => state.name.startsWith("minecraft:") && !javaBlockState(state))) {
      throw new Error("建筑包含 Java 1.20.1 中无法验证的方块状态。请导出 Sponge v3 以保留这些状态。");
    }
  }
  const title = (options.title?.trim() || document.title || "Archivox").slice(0, 80);
  const primary = { name: title, position: document.offset, size: sizeVector(document.size) };
  const originalRegions = existingRegions(document, blocks);
  const regions = originalRegions ?? [{ region: primary, geometry: regionGeometry(primary), blocks }];
  const warnings = crossFormatWarnings(document);
  if (!originalRegions && document.regions && document.regions.length > 1) {
    warnings.push("导出为合并区域，因为源区域重叠、包围盒已变化或新增方块位于区域外。");
  }
  if (document.dataVersion > JAVA_1201_DATA_VERSION && options.litematicaVersion === undefined) {
    throw new Error("此 Litematica 导出面向 Java 1.20.1，源版本更新且没有降级映射。请导出 Sponge v3。");
  }
  if (document.dataVersion < JAVA_1201_DATA_VERSION && document.dataVersion !== -1) {
    warnings.push("Litematica 保留源 Java 数据版本，目标游戏读取时会按该版本转换。");
  }
  const regionTags = new Map<string, CompoundTag>();
  let totalVolume = 0;
  let totalBlocks = 0;
  for (const { region, geometry, blocks: regionBlocks } of regions) {
    const palette = new Map([[AIR, 0]]);
    const entries = new Map<number, number>();
    const tiles: CompoundTag[] = [];
    const min = normalize(geometry.min, document.offset);
    for (const block of regionBlocks) {
      const position = normalize([block.x, block.y, block.z], min);
      let id = palette.get(block.state);
      if (id === undefined) {
        id = palette.size;
        palette.set(block.state, id);
      }
      if (id) {
        entries.set(blockIndex(position, geometry.size), id);
        totalBlocks++;
      }
      if (block.entity !== undefined) {
        if (!id) throw new Error("空气方块不能包含方块实体。");
        tiles.push(await exportBlockEntity(block.entity, position));
      }
    }
    const label = region.name && region.name !== "__proto__" ? region.name : "Building";
    if (regionTags.has(label)) throw new Error("Litematica 区域名称重复。");
    regionTags.set(label, {
      Position: vectorTag(region.position),
      Size: vectorTag(region.size),
      BlockStatePalette: compoundList([...palette.keys()].map(paletteTag)),
      BlockStates: packStates(entries, palette.size, geometry.volume),
      TileEntities: compoundList(tiles),
      Entities: compoundList(),
      PendingBlockTicks: compoundList(),
      PendingFluidTicks: compoundList(),
    });
    totalVolume += geometry.volume;
  }
  customNamespaceWarning(blocks, warnings);
  return {
    bytes: await writeJavaNbt({
      Version: new Int32(options.litematicaVersion ?? 6),
      ...((options.litematicaVersion ?? 6) >= 6 ? { SubVersion: new Int32(1) } : {}),
      MinecraftDataVersion: new Int32(document.dataVersion > 0 ? document.dataVersion : JAVA_1201_DATA_VERSION),
      Metadata: {
        Name: title, Author: "Archivox", Description: "",
        EnclosingSize: vectorTag(sizeVector(document.size)),
        RegionCount: new Int32(regions.length), TotalVolume: new Int32(totalVolume),
        TotalBlocks: new Int32(totalBlocks), TimeCreated: 0n, TimeModified: BigInt(Date.now()),
      },
      Regions: Object.fromEntries(regionTags),
    }),
    warnings,
  };
}
