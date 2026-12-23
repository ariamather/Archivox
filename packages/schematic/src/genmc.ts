import type { SceneBlock, ScenePart } from "../../core/src/index.ts";
import genMcData from "./data/genmc-java.json" with { type: "json" };
import {
  blockIndex, blockState, checkExchangeBytes, checkExchangeSize, countState, crossFormatWarnings, JAVA_1201_DATA_VERSION,
  MAX_EXCHANGE_CELLS, sceneBlock, sizeOf, sizeVector, stateParts, summarizeStates, validatedBlocks,
  type BlueprintExportOptions, type BlueprintExportResult, type Vector,
} from "./exchange-common.ts";
import type { SchematicDocument } from "./index.ts";
import type { Loss } from "./preflight.ts";
import { javaBlockState } from "./java-catalog.ts";

const FORMAT = "genmcp-build";
const TARGET = "Minecraft Java 1.21.1+";
const MAX_AXIS = 768;
const MAX_PARTS = 256;
const AIR_NAMES = new Set(["air", "cave_air", "void_air"]);
const GENMC_ALIASES: Record<string, string> = { chain: "iron_chain", grass: "short_grass", grass_path: "dirt_path" };
const JAVA_ALIASES: Record<string, string> = { iron_chain: "chain", short_grass: "grass" };
const catalog = genMcData as unknown as Record<string, Record<string, readonly string[]>>;

function record(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`genMC 的 ${path} 必须是对象。`);
  return value as Record<string, unknown>;
}

function vector(value: unknown, path: string): Vector {
  const { x, y, z } = record(value, path);
  if (typeof x !== "number" || typeof y !== "number" || typeof z !== "number" ||
      !Number.isSafeInteger(x) || !Number.isSafeInteger(y) || !Number.isSafeInteger(z)) {
    throw new Error(`genMC 的 ${path} 必须包含整数 x、y、z。`);
  }
  return [x, y, z];
}

function pathName(name: unknown): string {
  if (typeof name !== "string" || name.length > 240) throw new Error("genMC 部件路径最长为 240 字符。");
  const segments = name.split("/").map((part) => part.trim());
  if (segments.some((segment) => !segment || segment.length > 80)) throw new Error("genMC 部件路径的各段须有 1 至 80 字符。");
  return segments.join("/");
}

function toObject([x, y, z]: Vector) { return { x, y, z }; }

function displayState(source: ReturnType<typeof stateParts>) {
  if (!source.name.startsWith("minecraft:")) return undefined;
  const raw = source.name.slice("minecraft:".length);
  const id = Object.hasOwn(GENMC_ALIASES, raw) ? GENMC_ALIASES[raw]! : raw;
  if (!Object.hasOwn(catalog, id)) return undefined;
  if (AIR_NAMES.has(id)) return "air";
  const accepted = catalog[id]!;
  for (const [key, value] of Object.entries(source.properties)) {
    if (!Object.hasOwn(accepted, key) || !accepted[key]!.includes(value)) return undefined;
  }
  return blockState(id, source.properties);
}

export function decodeGenMc(bytes: Uint8Array): SchematicDocument {
  checkExchangeBytes(bytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (cause) {
    throw new Error("无法解析 UTF-8 genMC JSON。", { cause });
  }
  const root = record(parsed, "导出文件");
  if (root.format !== FORMAT || root.version !== 1) throw new Error("请选择 genMCP 建筑 JSON v1 文件。");
  const build = record(root.build, "build");
  const dimensions = vector(build.size, "size");
  if (dimensions.some((axis) => axis < 8 || axis > MAX_AXIS)) throw new Error("genMC 的各轴尺寸须在 8 至 768 格之间。");
  const size = sizeOf(dimensions);
  const volume = checkExchangeSize(size);
  if (typeof build.name !== "string" || !build.name.trim() || build.name.trim().length > 80 ||
      !Number.isSafeInteger(build.revision) || Number(build.revision) < 0 ||
      !Array.isArray(build.blocks) || build.blocks.length > Math.min(volume, MAX_EXCHANGE_CELLS)) {
    throw new Error("genMC 的名称、版本或方块列表无效。");
  }

  const title = build.name.trim();
  const seen = new Uint8Array(volume);
  const states = new Map<string, { id: string; known: boolean }>();
  const unknown = new Map<string, number>();
  const blocks: SceneBlock[] = [];
  for (const entry of build.blocks) {
    if (!Array.isArray(entry) || entry.length !== 4 || typeof entry[3] !== "string") {
      throw new Error("genMC 方块须为 [x, y, z, blockId]。");
    }
    if (entry.slice(0, 3).some((v) => typeof v !== "number" || !Number.isSafeInteger(v))) {
      throw new Error("genMC 方块坐标须为整数。");
    }
    const position = [entry[0], entry[1], entry[2]] as const;
    const index = blockIndex(position, size);
    if (seen[index]) throw new Error("genMC 方块列表含重复坐标。");
    seen[index] = 1;
    let state = states.get(entry[3]);
    if (state === undefined) {
      const source = stateParts(entry[3]);
      const canonical = displayState(source);
      if (canonical === "air" || source.name === "minecraft:air") throw new Error("genMC 建筑 JSON 使用稀疏方块表，不能显式包含空气。");
      const raw = stateParts(canonical ?? blockState(source.name, source.properties));
      const short = raw.name.slice("minecraft:".length);
      const name = raw.name.startsWith("minecraft:") && Object.hasOwn(JAVA_ALIASES, short)
        ? `minecraft:${JAVA_ALIASES[short]}`
        : raw.name;
      state = { id: blockState(name, raw.properties), known: Boolean(javaBlockState({ name, properties: raw.properties })) };
      states.set(entry[3], state);
    }
    if (!state.known) countState(unknown, state.id);
    blocks.push(sceneBlock(position, state.id));
  }

  const warnings: string[] = [];
  const parts: ScenePart[] = [];
  if (build.recipe !== undefined) {
    const recipe = record(build.recipe, "recipe");
    if (!Array.isArray(recipe.parts) || recipe.parts.length > MAX_PARTS) throw new Error("genMC 建造程序最多可有 256 个部件。");
    const names = new Set<string>();
    for (const entry of recipe.parts) {
      const part = record(entry, "recipe.parts");
      const name = pathName(part.name);
      const bounds = record(part.bounds, "part.bounds");
      const min = vector(bounds.from, "part.bounds.from");
      const max = bounds.to === undefined ? min : vector(bounds.to, "part.bounds.to");
      blockIndex(min, size);
      blockIndex(max, size);
      if (names.has(name) || min.some((coordinate, axis) => coordinate > max[axis]!)) {
        throw new Error("genMC 部件名称重复或边界顺序无效。");
      }
      names.add(name);
      parts.push({ id: `genmc-${parts.length + 1}`, name, min: toObject(min), max: toObject(max) });
    }
    if (typeof recipe.code === "string" && recipe.code.length) warnings.push("已读取部件边界，建造程序源码未加入项目。");
  }
  if (build.spawn !== undefined) warnings.push("未导入 genMC 的出生点设置。");
  if (unknown.size) warnings.push(`保留以下 Java 1.20.1 未注册的状态，面向该版本的导出可能省略它们。 ${summarizeStates(unknown)}。`);
  return { title, size, offset: [0, 0, 0], dataVersion: unknown.size ? -1 : JAVA_1201_DATA_VERSION, blocks, parts, warnings };
}

export function encodeGenMc(
  document: SchematicDocument, blocks: readonly SceneBlock[], options: BlueprintExportOptions,
  agent?: { revision: number; spawn?: {x: number; y: number; z: number; facing: "north" | "south" | "east" | "west"} },
): BlueprintExportResult {
  const states = validatedBlocks(document, blocks);
  const dimensions = sizeVector(document.size);
  if (dimensions.some((axis) => axis > MAX_AXIS)) throw new Error("genMC 建筑 JSON 的各轴最多为 768 格。");
  const padded: Vector = [Math.max(dimensions[0], 8), Math.max(dimensions[1], 8), Math.max(dimensions[2], 8)];
  const title = (options.title?.trim() || document.title || "Archivox").slice(0, 80);
  const out: Array<readonly [number, number, number, string]> = [];
  const translated = new Map<string, string | undefined>();
  const omitted = new Map<string, number>();
  const unknown = new Map<string, number>();
  const conversionWarnings = crossFormatWarnings(document);
  let entities = 0;
  for (const block of blocks) {
    if (block.entity !== undefined) entities++;
    if (!translated.has(block.state)) {
      const source = states.get(block.state)!;
      translated.set(block.state, displayState(source));
    }
    const state = translated.get(block.state);
    if (state === undefined && agent) {
      const source = states.get(block.state)!;
      out.push([block.x, block.y, block.z, blockState(source.name.replace(/^minecraft:/, ""), source.properties)]);
      countState(unknown, block.state);
    } else if (state === undefined) countState(omitted, block.state);
    else if (state !== "air") out.push([block.x, block.y, block.z, state]);
  }
  if (entities) conversionWarnings.push(`genMC JSON 未导出 ${entities} 个方块实体的附属数据。`);
  if (omitted.size) conversionWarnings.push(`已省略 genMC 当前方块表中的未知状态。 ${summarizeStates(omitted)}。`);
  const losses: Loss[] = conversionWarnings.map(message => ({ kind: "conversion", count: 1, samples: [message] }));
  const warnings = [...conversionWarnings];
  if (unknown.size) warnings.push(`保留了 genMC 当前方块表之外的状态。 ${summarizeStates(unknown)}。`);
  if (document.offset.some((n) => n)) warnings.push("genMC 使用局部坐标，未记录源蓝图偏移。");
  if (padded.some((n, axis) => n !== dimensions[axis])) warnings.push("genMC 要求每轴至少 8 格，已在尺寸不足的一端补空格。");

  const names = new Set<string>();
  const recipeParts = [];
  const skippedParts: string[] = [];
  for (const part of document.parts ?? []) {
    if (recipeParts.length >= MAX_PARTS) {
      skippedParts.push(part.name);
      continue;
    }
    try {
      const name = pathName(part.name);
      if (names.has(name)) throw new Error("部件路径重复。");
      const min = vector(part.min, "part.min");
      const max = vector(part.max, "part.max");
      blockIndex(min, document.size);
      blockIndex(max, document.size);
      if (min.some((coordinate, axis) => coordinate > max[axis]!)) throw new Error("部件边界顺序无效。");
      const writes = out.reduce((count, [x, y, z]) => count + Number(
        x >= min[0] && x <= max[0] && y >= min[1] && y <= max[1] && z >= min[2] && z <= max[2],
      ), 0);
      if (!writes) throw new Error("genMC 部件至少需要一个方块。");
      names.add(name);
      recipeParts.push({ name, bounds: { from: toObject(min), to: toObject(max) }, writes });
    } catch {
      skippedParts.push(part.name);
    }
  }
  if (skippedParts.length) {
    losses.push({ kind: "parts", count: skippedParts.length, samples: skippedParts });
    warnings.push(`有 ${skippedParts.length} 个部件不能转换为 genMC 的路径和有方块的边界。`);
  }
  return {
    losses,
    bytes: checkExchangeBytes(new TextEncoder().encode(JSON.stringify({
      format: FORMAT,
      version: 1,
      target: TARGET,
      build: {
        name: title,
        size: toObject(padded),
        revision: agent?.revision ?? 0,
        blocks: out,
        ...(recipeParts.length ? { recipe: { code: "", seed: 0, parts: recipeParts } } : {}),
        ...(agent?.spawn ? { spawn: agent.spawn } : {}),
      },
    }, null, agent ? 2 : undefined))),
    warnings,
  };
}
