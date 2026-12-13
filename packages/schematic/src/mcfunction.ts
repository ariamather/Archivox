import type { SceneBlock } from "../../core/src/index.ts";
import {
  AIR, checkExchangeBytes, countState, crossFormatWarnings, summarizeStates, validatedBlocks,
  type BlueprintExportOptions, type BlueprintExportResult, type Vector,
} from "./exchange-common.ts";
import type { SchematicDocument } from "./index.ts";
import { javaBlockState } from "./java-catalog.ts";

const MAX_FILL_VOLUME = 32_768;
const MAX_COMMANDS = 65_536;
const AIR_IDS = new Set([AIR, "minecraft:cave_air", "minecraft:void_air"]);

function relative(position: Vector) {
  return position.map((n) => n === 0 ? "~" : `~${n}`).join(" ");
}

/** A function file for data/<namespace>/functions/<name>.mcfunction in Java 1.20.1. */
export function encodeMcFunction(
  document: SchematicDocument, blocks: readonly SceneBlock[], options: BlueprintExportOptions,
): BlueprintExportResult {
  const states = validatedBlocks(document, blocks);
  const commands: string[] = [];
  const warnings = crossFormatWarnings(document);
  const unsupported = new Map<string, number>();
  const usable: SceneBlock[] = [];
  let entityCount = 0;
  let voidCount = 0;
  let clearCommands = 0;
  function append(command: string) {
    if (commands.length >= MAX_COMMANDS) throw new Error("Java 1.20.1 函数超过默认的 65,536 条命令上限。请使用蓝图。");
    commands.push(command);
  }

  if (options.clearBeforePlace) {
    const { width, height, length } = document.size;
    for (let x = 0; x < width; x += 128) {
      for (let z = 0; z < length; z += 128) {
        const endX = Math.min(x + 128, width);
        const endZ = Math.min(z + 128, length);
        const layer = (endX - x) * (endZ - z);
        const heightPerFill = Math.floor(MAX_FILL_VOLUME / layer);
        for (let y = 0; y < height; y += heightPerFill) {
          const endY = Math.min(y + heightPerFill, height);
          append(`fill ${relative([x, y, z])} ${relative([endX - 1, endY - 1, endZ - 1])} ${AIR}`);
          clearCommands++;
        }
      }
    }
  }

  const exports = new Map<string, string | undefined>();
  for (const block of blocks) {
    const state = states.get(block.state)!;
    if (block.entity !== undefined) entityCount++;
    if (AIR_IDS.has(state.name)) continue;
    if (state.name === "minecraft:structure_void") {
      voidCount++;
      continue;
    }
    if (!exports.has(block.state)) exports.set(block.state, javaBlockState(state)?.state);
    const executable = exports.get(block.state);
    if (executable === undefined) {
      countState(unsupported, block.state);
      continue;
    }
    usable.push({ x: block.x, y: block.y, z: block.z, state: executable });
  }
  usable.sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x);
  for (let i = 0; i < usable.length; i++) {
    const start = usable[i]!;
    let end = start;
    while (end.x - start.x + 1 < MAX_FILL_VOLUME) {
      const next = usable[i + 1];
      if (!next || next.y !== start.y || next.z !== start.z || next.x !== end.x + 1 || next.state !== start.state) break;
      end = next;
      i++;
    }
    const from = relative([start.x, start.y, start.z]);
    if (start === end) append(`setblock ${from} ${start.state}`);
    else append(`fill ${from} ${relative([end.x, end.y, end.z])} ${start.state}`);
  }
  if (entityCount) warnings.push(`未导出 ${entityCount} 个方块实体的附属数据。箱子内容、标牌文字和命令方块内容会丢失。`);
  if (unsupported.size) warnings.push(`未导出 Java 1.20.1 原版无法识别的方块状态。 ${summarizeStates(unsupported)}。`);
  if (voidCount) warnings.push(`省略 ${voidCount} 格结构空位${clearCommands ? "，清理模式将这些格设为空气" : ""}。`);
  if (document.offset.some((n) => n !== 0)) warnings.push("使用执行位置作为建筑最小角，源蓝图偏移没有写入函数。");
  warnings.push(clearCommands
    ? "函数先清空包围盒，再放置方块。放置遵循游戏的方块更新和已加载区块。"
    : "函数仅放置可用方块，空格保留原地形。放置遵循游戏的方块更新和已加载区块。");

  return {
    bytes: checkExchangeBytes(new TextEncoder().encode([
      "# Archivox, Minecraft Java 1.20.1",
      "# Put this file in data/<namespace>/functions/<name>.mcfunction.",
      "# Run the function at the minimum X/Y/Z corner of the build.",
      ...commands,
      "",
    ].join("\n"))),
    warnings,
    command: "/execute positioned <x> <y> <z> run function <namespace>:<name>",
  };
}
