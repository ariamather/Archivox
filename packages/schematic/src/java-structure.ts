import { Int32, type CompoundTag } from "nbtify";
import type { SceneBlock } from "../../core/src/index.ts";
import {
  AIR, blockIndex, blockPosition, blockState, checkExchangeBytes, checkExchangeSize, compoundList, countState, crossFormatWarnings,
  customNamespaceWarning, exportBlockEntity, importBlockEntity, intList, JAVA_1201_DATA_VERSION, nbtCompound,
  nbtInt, nbtList, nbtListVector, paletteState, paletteTag, readJavaNbt, sceneBlock, sizeOf, sizeVector,
  summarizeStates, validatedBlocks, writeJavaNbt, type BlueprintExportOptions, type BlueprintExportResult,
} from "./exchange-common.ts";
import type { SchematicDocument } from "./index.ts";
import { checkNbtByteLength, inflateSchematic } from "./nbt-limits.ts";

const AIR_STATES = new Set([AIR, "minecraft:cave_air", "minecraft:void_air"]);
const STRUCTURE_VOID = "minecraft:structure_void";
const MAX_STRUCTURE_NBT_ENTRIES = 1_000_000;
// Compound, state Int, position List and three coordinate Ints.
const ENTRIES_PER_BLOCK = 6;
const BLOCK_ENTRY_BYTES = 36;
const STRUCTURE_BLOCK_DIMENSION = 48;
const CREATE_DEFAULT_UPLOAD_BYTES = 256_000;

/** Vanilla structure block / structure template, with one selected palette. */
export async function decodeJavaStructure(bytes: Uint8Array): Promise<SchematicDocument> {
  const root = await readJavaNbt(bytes, false, MAX_STRUCTURE_NBT_ENTRIES);
  const size = sizeOf(nbtListVector(root.size, "size"));
  const volume = checkExchangeSize(size);
  const warnings: string[] = [];
  let paletteTag = root.palette;
  if (root.palettes !== undefined) {
    const alternatives = nbtList(root.palettes, "palettes");
    if (paletteTag !== undefined || alternatives.length === 0) throw new Error("Java 结构模板的调色板无效。");
    paletteTag = alternatives[0] as typeof root.palette;
    if (alternatives.length > 1) warnings.push(`采用第一组调色板，其他 ${alternatives.length - 1} 组随机变体未导入。`);
  }
  if (root.entities !== undefined) {
    const count = nbtList(root.entities, "entities").length;
    if (count) warnings.push(`未导入 ${count} 个普通实体。`);
  }
  const dataVersion = root.DataVersion === undefined ? -1 : nbtInt(root.DataVersion, "DataVersion");
  if (dataVersion < 0) warnings.push("结构文件未声明 Java 数据版本，保留源方块状态。");
  const palette = nbtList(paletteTag, "palette").map(paletteState);
  const clauses = nbtList(root.blocks, "blocks");
  if (clauses.length > volume) throw new Error("结构的方块条数超过包围盒体积。");
  const seen = new Set<number>();
  const blocks: SceneBlock[] = [];
  for (const item of clauses) {
    const block = nbtCompound(item, "blocks entry");
    const position = nbtListVector(block.pos, "pos");
    const index = blockIndex(position, size);
    if (seen.has(index)) throw new Error(`结构文件中的方块位置重复 (${position.join(", ")})。`);
    seen.add(index);
    const paletteIndex = nbtInt(block.state, "state");
    const state = palette[paletteIndex];
    if (state === undefined) throw new Error(`结构模板引用不存在的调色板编号 ${paletteIndex}。`);
    if (state === AIR) {
      if (block.nbt !== undefined) throw new Error("结构模板把方块实体放在空气格。");
      continue;
    }
    const entity = block.nbt === undefined ? undefined : await importBlockEntity(block.nbt, position);
    blocks.push(sceneBlock(position, state, entity));
  }
  if (clauses.length < volume) warnings.push(`模板中缺省的 ${volume - clauses.length} 格在工作室显示为空。`);
  customNamespaceWarning(blocks, warnings);
  return { size, offset: [0, 0, 0], dataVersion, blocks, warnings };
}

/** Gzip Java StructureTemplate data for vanilla and Create. Positions are local to the template. */
export async function encodeJavaStructure(
  document: SchematicDocument, blocks: readonly SceneBlock[], options: BlueprintExportOptions,
): Promise<BlueprintExportResult> {
  const states = validatedBlocks(document, blocks);
  const sourceVersion = document.dataVersion;
  if (!Number.isInteger(sourceVersion) || sourceVersion < -0x8000_0000 || sourceVersion > 0x7fff_ffff) {
    throw new Error("Java 数据版本必须是有符号 32 位整数。");
  }
  const dataVersion = sourceVersion < 0 ? JAVA_1201_DATA_VERSION : sourceVersion;
  const warnings = crossFormatWarnings(document);
  if (sourceVersion < 0) {
    warnings.push(`源 Java 数据版本未知，按 ${dataVersion} 标记，方块和方块实体数据原样写入。`);
  } else if (sourceVersion > JAVA_1201_DATA_VERSION) {
    warnings.push(`保留较新的 Java 数据版本 ${sourceVersion} 和原始数据，Java 1.20.1 可能无法完整读取。`);
  } else if (sourceVersion < JAVA_1201_DATA_VERSION) {
    warnings.push(`保留源 Java 数据版本 ${sourceVersion}，Create 直接读取源状态，未进行版本转换。`);
  }

  const { size } = document;
  const dimensions = sizeVector(size);
  const volume = size.width * size.height * size.length;
  if (dimensions.some((dimension) => dimension > STRUCTURE_BLOCK_DIMENSION)) {
    warnings.push(`模板尺寸为 ${dimensions.join(" × ")}，超出 Java 1.20.1 原版结构方块手动选取保存范围时的单轴 48 格上限。`);
  }
  if (document.offset.some((n) => n !== 0)) warnings.push("模板以建筑最小角为放置原点，源偏移无法写入此格式。");
  if (document.parts?.length || (document.regions?.length ?? 0) > 1) {
    warnings.push("导出为单个模板，部件和区域分组无法写入此格式。");
  }

  const { javaBlockState } = await import("./java-catalog.ts");
  const normalizedStates = new Map<string, string>();
  const unsupportedStates = new Set<string>();
  for (const [state, parts] of states) {
    normalizedStates.set(state, blockState(parts.name, parts.properties));
    if (parts.name.startsWith("minecraft:") && !javaBlockState(parts)) unsupportedStates.add(state);
  }

  const clearAir = options.clearBeforePlace === true;
  const positions = new Map<number, SceneBlock | null>();
  const unsupportedCounts = new Map<string, number>();
  let structureVoids = 0;
  for (const block of blocks) {
    const { name } = states.get(block.state)!;
    if (block.entity !== undefined && (AIR_STATES.has(name) || name === STRUCTURE_VOID)) {
      throw new Error("空气或结构空位不能包含方块实体。");
    }
    if (name === AIR) continue;
    const index = blockIndex([block.x, block.y, block.z], size);
    if (name === STRUCTURE_VOID) {
      structureVoids++;
      if (clearAir) positions.set(index, null);
      continue;
    }
    positions.set(index, block);
    if (unsupportedStates.has(block.state)) countState(unsupportedCounts, normalizedStates.get(block.state)!);
  }

  const entryCount = clearAir ? volume - structureVoids : positions.size;
  if (entryCount * ENTRIES_PER_BLOCK > MAX_STRUCTURE_NBT_ENTRIES) {
    throw new Error("Java 结构模板超过 100 万个 NBT 条目。请缩小范围或使用稀疏导出。");
  }

  const paletteIds = new Map<string, Int32>();
  const palette: CompoundTag[] = [];
  const entries: CompoundTag[] = [];
  const occupiedIndices = clearAir ? undefined : [...positions.keys()].sort((a, b) => a - b);
  let nbtBytes = entryCount * BLOCK_ENTRY_BYTES;
  for (let cursor = 0; cursor < (occupiedIndices?.length ?? volume); cursor++) {
    const index = occupiedIndices?.[cursor] ?? cursor;
    const block = positions.get(index);
    if (block === null) continue;
    const position = blockPosition(index, size);
    const state = block ? normalizedStates.get(block.state)! : AIR;
    let id = paletteIds.get(state);
    if (id === undefined) {
      id = new Int32(palette.length);
      paletteIds.set(state, id);
      palette.push(paletteTag(state));
    }
    const entry: CompoundTag = { pos: intList(position), state: id };
    if (block?.entity !== undefined) {
      const bytes = checkExchangeBytes(block.entity);
      const raw = bytes[0] === 0x1f && bytes[1] === 0x8b ? await inflateSchematic(bytes) : bytes;
      nbtBytes += raw.byteLength;
      checkNbtByteLength(nbtBytes);
      // StructureTemplate uses saveWithId-style data. The containing entry supplies its position.
      const { x: _x, y: _y, z: _z, ...nbt } = await exportBlockEntity(raw, position);
      entry.nbt = nbt;
    }
    entries.push(entry);
  }

  if (unsupportedCounts.size) {
    warnings.push(`下列状态超出 Java 1.20.1 原版方块表，已原样写入。 ${summarizeStates(unsupportedCounts)}。`);
  }
  customNamespaceWarning([...paletteIds.keys()].map((state) => ({ state })), warnings);
  if (structureVoids) warnings.push(`省略 ${structureVoids} 个结构空位，放置时保留对应位置。`);
  if (!entryCount) warnings.push("模板中没有可放置的方块。");
  if (clearAir && volume - positions.size > 0) warnings.push("空格以空气写入。Create 创造模式打印是否清除空气格取决于服务端设置。");

  const bytes = await writeJavaNbt({
    DataVersion: new Int32(dataVersion),
    size: intList(dimensions),
    palette: compoundList(palette),
    blocks: compoundList(entries),
    entities: compoundList(),
  }, false, MAX_STRUCTURE_NBT_ENTRIES);
  if (bytes.byteLength > CREATE_DEFAULT_UPLOAD_BYTES) {
    warnings.push("文件超过 Create 6.0.8 蓝图上传的默认 256 KB 限制，需提高服务端上传上限。");
  }
  return { bytes, warnings };
}
