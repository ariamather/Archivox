import { Int8, Int16, Int32, TAG, TAG_TYPE, type CompoundTag } from "nbtify";
import type { SceneBlock } from "../../core/src/index.ts";
import {
  AIR, blockIndex, blockState, checkExchangeBytes, compoundList, countState, crossFormatWarnings, exportBlockEntity,
  JAVA_1201_DATA_VERSION, paletteTag, sizeVector, summarizeStates, validatedBlocks, vectorTag, writeJavaNbt,
  type BlueprintExportOptions, type BlueprintExportResult, type Vector,
} from "./exchange-common.ts";
import type { SchematicDocument } from "./index.ts";
import { checkJavaCompound, checkNbtByteLength, inflateSchematic } from "./nbt-limits.ts";

const MAX_BLUEPRINT_SHORT = 0x7fff;
const MAX_METADATA_NBT_ENTRIES = 250_000;
const AIR_STATES = new Set([AIR, "minecraft:cave_air", "minecraft:void_air"]);

/** A Structurize 1.0.826 decoration blueprint for Forge and Java 1.20.1. */
export async function encodeStructurize(
  document: SchematicDocument, blocks: readonly SceneBlock[], options: BlueprintExportOptions,
): Promise<BlueprintExportResult> {
  const dimensions = sizeVector(document.size);
  if (dimensions.some((dimension) => dimension > MAX_BLUEPRINT_SHORT)) {
    throw new Error("Structurize 蓝图的各轴尺寸最多为 32,767 格。");
  }
  if (!Number.isInteger(document.dataVersion) || document.dataVersion > JAVA_1201_DATA_VERSION) {
    throw new Error("此 Structurize 导出面向 Java 1.20.1，需要有效且不高于 3465 的数据版本。请导出 Sponge v3 保留更新版本的状态。");
  }
  const states = validatedBlocks(document, blocks);
  const dataVersion = document.dataVersion > 0 ? document.dataVersion : JAVA_1201_DATA_VERSION;
  const warnings = crossFormatWarnings(document);
  const javaBlockState = dataVersion === JAVA_1201_DATA_VERSION ? (await import("./java-catalog.ts")).javaBlockState : undefined;
  if (document.dataVersion <= 0) warnings.push("源建筑缺少 Java 数据版本，导出标记为 Java 1.20.1。");
  if (dataVersion < JAVA_1201_DATA_VERSION) warnings.push("保留源 Java 数据版本，Structurize 读取时会转换旧版数据。");

  const palette = new Map([[AIR, 0]]);
  const stateIds = new Map<string, number>();
  const requiredMods = new Set<string>();
  const uncheckedStates = new Set<string>();
  for (const [source, { name, properties }] of states) {
    const state = blockState(name, properties);
    let id = palette.get(state);
    if (id === undefined) {
      if (palette.size >= MAX_BLUEPRINT_SHORT) throw new Error("Structurize 蓝图的调色板最多包含 32,767 种状态。");
      id = palette.size;
      palette.set(state, id);
    }
    stateIds.set(source, id);
    const namespace = name.slice(0, name.indexOf(":"));
    if (namespace !== "minecraft" && namespace !== "structurize") requiredMods.add(namespace);
    if (javaBlockState && namespace === "minecraft" && !javaBlockState({ name, properties })) uncheckedStates.add(source);
  }

  const volume = dimensions[0] * dimensions[1] * dimensions[2];
  const packed = new Int32Array(Math.ceil(volume / 2));
  const uncheckedBlocks = new Map<string, number>();
  const pendingTiles: { position: Vector; bytes: Uint8Array }[] = [];
  for (const block of blocks) {
    const position: Vector = [block.x, block.y, block.z];
    const index = blockIndex(position, document.size);
    const slot = Math.floor(index / 2);
    // Structurize stores the first index in the high short, with X changing fastest, then Z, then Y.
    const id = stateIds.get(block.state)!;
    packed[slot] = packed[slot]! | (index % 2 === 0 ? id << 16 : id);
    if (uncheckedStates.has(block.state)) countState(uncheckedBlocks, block.state);
    if (block.entity === undefined) continue;
    if (AIR_STATES.has(states.get(block.state)!.name)) throw new Error("空气方块不能包含方块实体。");
    // The 1.20.1 reader iterates its tile list with a signed short counter.
    if (pendingTiles.length >= MAX_BLUEPRINT_SHORT) throw new Error("Structurize 蓝图最多包含 32,767 个方块实体。");
    pendingTiles.push({ position, bytes: block.entity });
  }

  let nbtBytes = packed.byteLength;
  let tileEntryCount = 0;
  const tiles: CompoundTag[] = [];
  for (const { position, bytes } of pendingTiles) {
    checkExchangeBytes(bytes);
    const raw = bytes[0] === 0x1f && bytes[1] === 0x8b ? await inflateSchematic(bytes) : bytes;
    nbtBytes += raw.byteLength;
    checkNbtByteLength(nbtBytes);
    tileEntryCount += checkJavaCompound(raw, MAX_METADATA_NBT_ENTRIES);
    if (tileEntryCount > MAX_METADATA_NBT_ENTRIES) throw new Error("Structurize 方块实体的 NBT 条目总数超过 25 万。");
    const [x, y, z] = position;
    const tile = await exportBlockEntity(raw, position);
    const id = tile.id as string;
    tiles.push({ ...tile, id: id.includes(":") ? id : `minecraft:${id}`, x: new Int16(x), y: new Int16(y), z: new Int16(z) });
  }

  if (blocks.length < volume) warnings.push(`包围盒内 ${volume - blocks.length} 个空格写为空气，放置时可能清除原有方块。`);
  if (palette.has("minecraft:structure_void")) warnings.push("保留结构空位状态；Structurize 在旋转或镜像时会跳过这些格。");
  if (document.offset.some((coordinate) => coordinate !== 0)) warnings.push("源蓝图偏移未导出，放置锚点位于结构最小角 (0, 0, 0)。");
  else warnings.push("放置锚点位于结构最小角 (0, 0, 0)。");
  if (document.parts?.length || document.regions?.length) warnings.push("导出为一个结构，未导出部件或区域分组。");
  const mods = [...requiredMods].sort();
  if (mods.length) warnings.push(`保留模组方块，游戏中需要相应模组。${mods.slice(0, 12).join("、")}（${mods.length} 种）`);
  if (uncheckedBlocks.size) {
    warnings.push(`保留 Java 1.20.1 原版目录无法验证的方块状态。目标注册表必须识别这些状态。${summarizeStates(uncheckedBlocks)}。`);
  }

  const [width, height, length] = dimensions;
  const name = (options.title?.trim() || document.title || "Archivox").slice(0, 80);
  return {
    bytes: await writeJavaNbt({
      version: new Int8(1),
      size_x: new Int16(width), size_y: new Int16(height), size_z: new Int16(length),
      palette: compoundList([...palette.keys()].map(paletteTag)),
      blocks: packed, tile_entities: compoundList(tiles), entities: compoundList(),
      required_mods: Object.assign(mods, { [TAG_TYPE]: TAG.STRING }),
      name, mcversion: new Int32(dataVersion),
      optional_data: { structurize: { primary_offset: vectorTag([0, 0, 0]) } },
    }, false, MAX_METADATA_NBT_ENTRIES + packed.length),
    warnings,
  };
}
