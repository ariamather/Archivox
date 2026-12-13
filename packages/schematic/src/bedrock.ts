import { zipSync, type Zippable } from "fflate";
import { Int8, Int32, TAG, TAG_TYPE, write, type CompoundTag } from "nbtify";
import type { SceneBlock } from "../../core/src/index.ts";
import data from "./data/bedrock-1.20.0.json" with { type: "json" };
import {
  AIR, checkExchangeBytes, compoundList, countState, crossFormatWarnings, intList, sizeVector, summarizeStates,
  validatedBlocks, type BlueprintExportOptions, type BlueprintExportResult, type Vector,
} from "./exchange-common.ts";
import type { SchematicDocument } from "./index.ts";
import { javaBlockState } from "./java-catalog.ts";

const MINECRAFT_VERSION = [1, 20, 0];
const STRUCTURE_LIMIT: Vector = [64, 384, 64];
const STRUCTURE_VOID = "minecraft:structure_void";
const STATES = data as unknown as {
  version: number;
  palette: readonly (readonly [name: string, states: Record<string, string | number | boolean>])[];
  javaToBedrock: readonly number[];
};
const AIR_INDEX = STATES.javaToBedrock[javaBlockState({ name: AIR, properties: {} })!.id]!;
const WATER_INDEX = STATES.javaToBedrock[javaBlockState({ name: "minecraft:water", properties: { level: "0" } })!.id]!;

interface BedrockChunk {
  readonly name: string;
  readonly offset: Vector;
  readonly size: Vector;
  readonly primary: Int32Array;
  readonly wet: Uint8Array;
}

function paletteTag(index: number): CompoundTag {
  const entry = STATES.palette[index];
  if (!entry) throw new Error("Bedrock 调色板缺少映射状态。");
  const [name, states] = entry;
  return {
    name: `minecraft:${name}`,
    version: new Int32(STATES.version),
    states: Object.fromEntries(Object.entries(states).map(([key, value]) => [
      key,
      typeof value === "boolean" ? new Int8(value ? 1 : 0) : typeof value === "number" ? new Int32(value) : value,
    ])),
  };
}

function nearInteger(coordinate: number) {
  return coordinate ? `~${coordinate}` : "~";
}

async function encodeStructure(chunk: BedrockChunk) {
  const empty = new Int32(-1);
  const paletteIds = new Map<number, Int32>();
  function localId(index: number) {
    const existing = paletteIds.get(index);
    if (existing !== undefined) return existing;
    const local = new Int32(paletteIds.size);
    paletteIds.set(index, local);
    return local;
  }
  // The wire arrays are Lists of Int, and nbtify expects boxed integers.
  // Reuse immutable palette entries instead of allocating a box per cell.
  const first = new Array<Int32>(chunk.primary.length);
  const second = new Array<Int32>(chunk.wet.length);
  for (let i = 0; i < first.length; i++) {
    const index = chunk.primary[i]!;
    first[i] = index < 0 ? empty : localId(index);
    second[i] = chunk.wet[i] ? localId(WATER_INDEX) : empty;
  }
  if (paletteIds.size === 0) localId(AIR_INDEX);
  const layers = Object.assign([
    Object.assign(first, { [TAG_TYPE]: TAG.INT }),
    Object.assign(second, { [TAG_TYPE]: TAG.INT }),
  ], { [TAG_TYPE]: TAG.LIST });
  const root: CompoundTag = {
    format_version: new Int32(1),
    size: intList(chunk.size),
    structure_world_origin: intList([0, 0, 0]),
    structure: {
      block_indices: layers,
      entities: compoundList(),
      palette: {
        default: {
          block_palette: compoundList([...paletteIds.keys()].map(paletteTag)),
          block_position_data: {},
        },
      },
    },
  };
  return checkExchangeBytes(await write(root, { endian: "little", rootName: "", compression: null, bedrockLevel: false }));
}

function additionalLoss(name: string, properties: Record<string, string>, losses: Map<string, number>) {
  if (name.endsWith("_stairs") && properties.shape && properties.shape !== "straight") {
    countState(losses, "转角楼梯的形状由 Bedrock 根据相邻方块计算");
  } else if (name === "minecraft:note_block" && properties.note !== "0") {
    countState(losses, "音符盒的音高需要 Bedrock 方块实体");
  } else if (name.endsWith("_bed") && name !== "minecraft:red_bed") {
    countState(losses, "床的染色需要 Bedrock 方块实体");
  } else if (name.endsWith("_banner")) {
    countState(losses, "旗帜的颜色与图案需要 Bedrock 方块实体");
  } else if (name.startsWith("minecraft:potted_")) {
    countState(losses, "花盆的植物需要 Bedrock 方块实体");
  } else if ((name === "minecraft:chest" || name === "minecraft:trapped_chest") && properties.type !== "single") {
    countState(losses, "双箱配对需要 Bedrock 方块实体");
  }
}

function chunkName(gx: number, gy: number, gz: number) {
  return `part_${gx}_${gy}_${gz}`;
}

export async function encodeBedrock(
  format: "mcpack" | "mcstructure", document: SchematicDocument, blocks: readonly SceneBlock[],
  options: BlueprintExportOptions,
): Promise<BlueprintExportResult> {
  const states = validatedBlocks(document, blocks);
  const size = sizeVector(document.size);
  if (format === "mcstructure" && size.some((axis, i) => axis > STRUCTURE_LIMIT[i]!)) {
    throw new Error("单个 .mcstructure 的上限为 64 × 384 × 64 格。请用 .mcpack 分片导出。");
  }
  const chunks = new Map<string, BedrockChunk>();
  function chunk(gx: number, gy: number, gz: number) {
    const name = chunkName(gx, gy, gz);
    const existing = chunks.get(name);
    if (existing) return existing;
    const offset: Vector = [gx * STRUCTURE_LIMIT[0], gy * STRUCTURE_LIMIT[1], gz * STRUCTURE_LIMIT[2]];
    const chunkSize: Vector = [
      Math.min(STRUCTURE_LIMIT[0], size[0] - offset[0]),
      Math.min(STRUCTURE_LIMIT[1], size[1] - offset[1]),
      Math.min(STRUCTURE_LIMIT[2], size[2] - offset[2]),
    ];
    const volume = chunkSize[0] * chunkSize[1] * chunkSize[2];
    const empty = options.clearBeforePlace ? AIR_INDEX : -1;
    const result: BedrockChunk = {
      name, offset, size: chunkSize,
      primary: new Int32Array(volume).fill(empty),
      wet: new Uint8Array(volume),
    };
    chunks.set(name, result);
    return result;
  }
  if (options.clearBeforePlace || format === "mcstructure") {
    for (let gx = 0; gx * STRUCTURE_LIMIT[0] < size[0]; gx++) {
      for (let gy = 0; gy * STRUCTURE_LIMIT[1] < size[1]; gy++) {
        for (let gz = 0; gz * STRUCTURE_LIMIT[2] < size[2]; gz++) chunk(gx, gy, gz);
      }
    }
  }

  const warnings = crossFormatWarnings(document);
  const unsupported = new Map<string, number>();
  const guessed = new Map<string, number>();
  const converted = new Map<string, ReturnType<typeof javaBlockState>>();
  let blockEntities = 0;
  for (const block of blocks) {
    if (block.entity !== undefined) blockEntities++;
    const source = states.get(block.state)!;
    if ([AIR, "minecraft:cave_air", "minecraft:void_air"].includes(source.name)) continue;
    if (!converted.has(block.state)) converted.set(block.state, javaBlockState(source));
    const state = converted.get(block.state);
    const palette = state ? STATES.javaToBedrock[state.id] : undefined;
    if (state === undefined || palette === undefined || palette < 0) {
      countState(unsupported, block.state);
      continue;
    }
    if (source.name === STRUCTURE_VOID && !options.clearBeforePlace) continue;
    additionalLoss(source.name, state.properties, guessed);
    const { x, y, z } = block;
    const target = chunk(Math.floor(x / STRUCTURE_LIMIT[0]), Math.floor(y / STRUCTURE_LIMIT[1]), Math.floor(z / STRUCTURE_LIMIT[2]));
    const [tx, ty, tz] = target.offset;
    const [, height, length] = target.size;
    // Z varies fastest in Bedrock, followed by Y and X.
    const cell = z - tz + length * (y - ty + height * (x - tx));
    target.primary[cell] = source.name === STRUCTURE_VOID ? -1 : palette;
    target.wet[cell] = state.properties.waterlogged === "true" ? 1 : 0;
  }
  if (chunks.size === 0) chunk(0, 0, 0);
  if (unsupported.size) warnings.push(`Bedrock 1.20.0 没有可用的转换，已省略以下方块。 ${summarizeStates(unsupported)}。`);
  if (guessed.size) warnings.push(`部分外观取决于 Bedrock 游戏状态。 ${summarizeStates(guessed)}。`);
  if (blockEntities) warnings.push(`未导出 ${blockEntities} 个 Java 方块实体。箱子内容、标牌文字和附属模组数据会丢失。`);
  if (document.offset.some((n) => n !== 0)) warnings.push("使用加载位置作为建筑最小角，源蓝图偏移没有写入 Bedrock 文件。");
  warnings.push(options.clearBeforePlace ? "空格会写入空气，结构空位保留原地形。" : "空格使用 Bedrock 的空位，保留加载处的地形。");
  if (format === "mcstructure") {
    return { bytes: await encodeStructure(chunks.values().next().value!), warnings };
  }

  const files: Zippable = {};
  const title = (options.title?.trim() || document.title || "Archivox").slice(0, 80);
  const packId = crypto.randomUUID();
  const namespace = `voxelstudio_${packId.slice(0, 8)}`;
  const command = `/function ${namespace}/build`;
  const manifest = {
    format_version: 2,
    header: {
      name: title,
      description: `Archivox · Place with ${command}`,
      uuid: packId,
      version: [1, 0, 0],
      min_engine_version: MINECRAFT_VERSION,
    },
    modules: [{ type: "data", uuid: crypto.randomUUID(), version: [1, 0, 0] }],
  };
  const text = new TextEncoder();
  files["manifest.json"] = text.encode(JSON.stringify(manifest, null, 2));
  const lines = [];
  for (const section of chunks.values()) {
    files[`structures/${namespace}/${section.name}.mcstructure`] = await encodeStructure(section);
    lines.push(`structure load ${namespace}:${section.name} ${section.offset.map(nearInteger).join(" ")}`);
  }
  files[`functions/${namespace}/build.mcfunction`] = text.encode(lines.join("\n") + "\n");
  warnings.push(`.mcpack 包含 ${chunks.size} 个结构分片。请在相应区块已加载时运行放置函数。`);
  if (size[1] > STRUCTURE_LIMIT[1]) warnings.push("建筑高度超出主世界的建造范围，游戏会限制实际可放置的高度。");
  return { bytes: checkExchangeBytes(zipSync(files, { level: 3 })), warnings, command };
}
