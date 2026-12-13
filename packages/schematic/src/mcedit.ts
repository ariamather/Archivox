import { Int16 } from "nbtify";
import type { SceneBlock } from "../../core/src/index.ts";
import legacyData from "./data/legacy-java-1.12.json" with { type: "json" };
import {
  AIR, blockPosition, blockState, checkExchangeSize, countState, JAVA_1201_DATA_VERSION,
  nbtCompound, nbtInt, nbtList, readJavaNbt, sceneBlock, stateParts, summarizeStates, type Vector,
} from "./exchange-common.ts";
import { javaBlockState } from "./java-catalog.ts";
import type { SchematicDocument } from "./index.ts";

const registry = legacyData as {
  states: Record<string, string>;
  names: Record<string, number>;
};
const offsets = {
  east: [1, 0, 0],
  west: [-1, 0, 0],
  north: [0, 0, -1],
  south: [0, 0, 1],
} as const satisfies Record<string, Vector>;
const counterclockwise = { north: "west", west: "south", south: "east", east: "north" } as const;
const opposite = { east: "west", west: "east", north: "south", south: "north" } as const;
type Direction = keyof typeof offsets;

function byteArray(value: unknown, key: string): Int8Array | Uint8Array {
  if (!(value instanceof Int8Array) && !(value instanceof Uint8Array)) throw new Error(`MCEdit ${key} 必须为 NBT Byte Array。`);
  return value;
}

function shortDimension(value: unknown, key: string): number {
  if (!(value instanceof Int16)) throw new Error(`MCEdit ${key} 必须为 NBT Short。`);
  return value.valueOf() & 0xffff;
}

function direction(value: string | undefined): Direction | undefined {
  return value && Object.hasOwn(offsets, value) ? value as Direction : undefined;
}

function stairCorner(
  block: SceneBlock, properties: Record<string, string>, stairs: ReadonlyMap<string, Record<string, string>>,
): string {
  const facing = direction(properties.facing);
  if (!facing) return "straight";
  function adjacent(side: Direction) {
    const [dx, , dz] = offsets[side];
    return stairs.get(`${block.x + dx},${block.y},${block.z + dz}`);
  }
  function perpendicular(to: Direction) {
    return facing !== to && facing !== opposite[to];
  }
  function separate(side: Direction) {
    const other = adjacent(side);
    return other?.facing !== facing || other?.half !== properties.half;
  }
  const front = adjacent(facing);
  const frontFacing = direction(front?.facing);
  if (front?.half === properties.half && frontFacing && perpendicular(frontFacing) && separate(opposite[frontFacing])) {
    return frontFacing === counterclockwise[facing] ? "outer_left" : "outer_right";
  }
  const back = adjacent(opposite[facing]);
  const backFacing = direction(back?.facing);
  if (back?.half === properties.half && backFacing && perpendicular(backFacing) && separate(backFacing)) {
    return backFacing === counterclockwise[facing] ? "inner_left" : "inner_right";
  }
  return "straight";
}

/** Alpha is the Java numeric-ID schematic family from before the flattening. */
export async function decodeMcEdit(bytes: Uint8Array): Promise<SchematicDocument> {
  const root = await readJavaNbt(bytes);
  if (root.Materials !== "Alpha") throw new Error("旧版 .schematic 仅支持 MCEdit Alpha Java 方块编号。");
  const version = root.DataVersion === undefined ? undefined : nbtInt(root.DataVersion, "DataVersion");
  if (version !== undefined && version > 1343) throw new Error("MCEdit Alpha 数字 ID 只适用于 Java 1.12.2 及更早版本。");
  const size = {
    width: shortDimension(root.Width, "Width"),
    height: shortDimension(root.Height, "Height"),
    length: shortDimension(root.Length, "Length"),
  };
  const volume = checkExchangeSize(size);
  const primary = byteArray(root.Blocks, "Blocks");
  const data = byteArray(root.Data, "Data");
  const extra = root.AddBlocks === undefined ? undefined : byteArray(root.AddBlocks, "AddBlocks");
  if (primary.length !== volume || data.length !== volume || (extra && extra.length > Math.ceil(volume / 2))) {
    throw new Error("MCEdit 的 Blocks、Data 或 AddBlocks 数组长度与建筑尺寸不符。");
  }
  const offsetKeys = ["WEOffsetX", "WEOffsetY", "WEOffsetZ"] as const;
  const offset: Vector = offsetKeys.some((key) => root[key] !== undefined)
    ? [nbtInt(root.WEOffsetX, "WEOffsetX"), nbtInt(root.WEOffsetY, "WEOffsetY"), nbtInt(root.WEOffsetZ, "WEOffsetZ")]
    : [0, 0, 0];

  const remapped = new Map<number, string>();
  if (root.SchematicaMapping !== undefined) {
    for (const [name, value] of Object.entries(nbtCompound(root.SchematicaMapping, "SchematicaMapping"))) {
      const id = value instanceof Int16 ? value.valueOf() & 0xffff : nbtInt(value, "SchematicaMapping ID");
      if (id < 0 || id > 4095 || remapped.has(id)) throw new Error("MCEdit 的 SchematicaMapping 包含无效或重复的 ID。");
      remapped.set(id, name);
    }
  }
  const classic = root.BlockIDs === undefined ? undefined : nbtCompound(root.BlockIDs, "BlockIDs");
  if (classic) throw new Error("此旧蓝图使用 BlockIDs 变体。可先用原版图工具转换为 Alpha Blocks／AddBlocks。");
  const unknown = new Map<string, number>();
  const blocks: SceneBlock[] = [];
  for (let index = 0; index < volume; index++) {
    const add = (extra?.[Math.floor(index / 2)] ?? 0) & 0xff;
    const high = (index % 2 === 0 ? add & 0x0f : add >>> 4) << 8;
    const id = (primary[index]! & 0xff) | high;
    const metadata = data[index]! & 0xff;
    const key = `${id}:${metadata}`;
    const sourceName = remapped.get(id);
    // Schematica can remap IDs. Resolve declared names through the numeric
    // vanilla registry before looking up their version-specific metadata.
    let originalId: number | undefined = id;
    if (sourceName !== undefined) {
      const vanillaName = sourceName.includes(":") ? sourceName : `minecraft:${sourceName}`;
      originalId = Object.hasOwn(registry.names, vanillaName) ? registry.names[vanillaName] : undefined;
    }
    const mappedState = originalId === undefined ? undefined : registry.states[`${originalId}:${metadata}`];
    if (mappedState === undefined) {
      countState(unknown, sourceName ? `${key} (${sourceName.slice(0, 100)})` : key);
      continue;
    }
    const state = `minecraft:${mappedState}`;
    if (state === AIR) continue;
    const block = sceneBlock(blockPosition(index, size), state);
    blocks.push(block);
  }

  const stairs = new Map<string, Record<string, string>>();
  let inferred = false;
  for (const block of blocks) {
    const state = stateParts(block.state);
    if (state.name.endsWith("_stairs")) stairs.set(`${block.x},${block.y},${block.z}`, state.properties);
    if (/(?:_pane|_wall|_fence|_door|_leaves)$/.test(state.name) || state.name === "minecraft:iron_bars") inferred = true;
  }
  for (const block of blocks) {
    const properties = stairs.get(`${block.x},${block.y},${block.z}`);
    if (properties) {
      const name = stateParts(block.state).name;
      const updated = javaBlockState({ name, properties: { ...properties, shape: stairCorner(block, properties, stairs) } });
      block.state = updated?.state ?? blockState(name, properties);
    }
  }

  const warnings = [
    version === undefined
      ? "使用 Java 1.12.2 的原版数字 ID 和数据值解释旧蓝图，输出为 Java 1.20.1 方块状态。"
      : `源 Java 数据版本 ${version}，使用 Java 1.12.2 数字 ID 表转换至 Java 1.20.1。`,
  ];
  if (unknown.size) warnings.push(`未导入无法识别的数字 ID／数据值，以下格子显示为空。 ${summarizeStates(unknown)}。`);
  if (inferred) warnings.push("旧版数字数据依赖周边方块和游戏逻辑，门、玻璃板、墙、栅栏及树叶的连接或生长状态可能需要游戏更新。");
  for (const [key, label] of [["Entities", "普通实体"], ["TileEntities", "旧版方块实体"]] as const) {
    if (root[key] === undefined) continue;
    const count = nbtList(root[key], key).length;
    if (count) warnings.push(`未导入 ${count} 个${label}。旧版容器、标牌、头颅和其他附属数据需要游戏的数据修复器。`);
  }
  return { size, offset, dataVersion: JAVA_1201_DATA_VERSION, blocks, warnings };
}
