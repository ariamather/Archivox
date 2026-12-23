import { readHistoryEntryMeta, SceneHistory, validateWorkflowSceneState, type SceneHistorySnapshot,
  type ScenePart } from "../../core/src/index.ts";
import { readPartChange } from "../../core/src/parts.ts";
import { loftHistoryBudget } from "../../core/src/workflowGuideProfiles.ts";
import { checkJavaCompound } from "@voxel-studio/schematic/nbt-limits";
import { entryLimits, maxArchiveBytes, maxAssets, maxContainers, maxHistoryBlockRows, maxHistorySteps, maxJsonDepth,
  maxParts, ProjectArchiveBudgetError, readArchive, zipEndBytes, type EntryName } from "./archive.ts";
import type { PortableAsset, PortableProject, PortableRecipe } from "./index.ts";
import { readInspection } from "./inspection.ts";
import { readScopedProgramOptions } from "./programRecipe.ts";
import { isProjectWorkflowMode, readReferenceAssets } from "./referenceAssets.ts";
import { storedSourceFormats, type StoredSourceFormat } from "./sourceFormat.ts";
import type { ByteSource, FileLimits } from "./v6Container.ts";
import { byteView, MAX_V6_IO_BYTES, MAX_V6_SMALL_RECORD_BYTES } from "./v6Records.ts";

const format = "voxel-studio-project";
const formatVersion = 5;

const maxDimension = 0xffff;
const maxIdLength = 512;
const maxTitleLength = 1024;
export const maxStateLength = 2048;
const maxEdits = maxHistorySteps;
const maxBlocks = maxHistoryBlockRows;
export const maxEntityBytes = 32 * 1024 * 1024;
const air = "minecraft:air";
const blockState = /^[a-z0-9_.-]+:[a-z0-9_./-]+(?:\[[^=[\],\s]+=[^=[\],\s]+(?:,[^=[\],\s]+=[^=[\],\s]+)*\])?$/u;
const decoder = new TextDecoder("utf-8", { fatal: true });

type Size = PortableProject["size"];
type StoredBlock = SceneHistorySnapshot["base"][number];
type StoredAsset = Omit<PortableAsset, "blocks"> & { blocks: StoredBlock[] };

export function invalid(label: string): never {
  throw new TypeError(`工程包中的${label}无效。`);
}

export function record(value: unknown, label: string, allowed?: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(label);
  if (allowed && Object.keys(value).some((key) => !allowed.includes(key))) invalid(label);
  return value as Record<string, unknown>;
}

function list(value: unknown, label: string, max: number): unknown[] {
  if (!Array.isArray(value)) invalid(label);
  if (value.length > max) throw new RangeError(`工程包中的${label}数量超出限制。`);
  return value;
}

function whole(value: unknown, label: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalid(label);
  return value + 0;
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || value.length > max || !value.trim() || value.includes("\0")) invalid(label);
  return value;
}

function sizeOf(value: unknown): Size {
  const { width, height, length } = record(value, "尺寸", ["width", "height", "length"]);
  return {
    width: whole(width, "宽度", 1, maxDimension),
    height: whole(height, "高度", 1, maxDimension),
    length: whole(length, "长度", 1, maxDimension),
  };
}

function point({ x, y, z }: Record<string, unknown>, bounds: Size) {
  return {
    x: whole(x, "横向坐标", 0, bounds.width - 1),
    y: whole(y, "高度坐标", 0, bounds.height - 1),
    z: whole(z, "纵向坐标", 0, bounds.length - 1),
  };
}

function jsonValue(entry: () => Uint8Array, name: EntryName): unknown {
  const bytes = entry();
  try {
    const source = decoder.decode(bytes);
    jsonComplexityCheck()(source);
    return JSON.parse(source) as unknown;
  } catch (error) {
    throw new TypeError(`工程包条目 ${name} 的 JSON 无效。`, { cause: error });
  }
}

export function jsonComplexityCheck() {
  // Bound the allocations of the JSON parser before reading an untrusted
  // document. Every allowed block uses at most one object and one byte array.
  let containers = 0;
  let depth = 0;
  let quoted = false;
  let peak = 0;
  const scan = (source: string) => {
    for (let index = 0; index < source.length; index++) {
      const char = source.charCodeAt(index);
      if (char === 34) quoted = !quoted;
      else if (quoted && char === 92) index++;
      else if (!quoted && (char === 91 || char === 123)) {
        depth++;
        peak = Math.max(peak, depth);
        containers++;
        if (depth > maxJsonDepth || containers > maxContainers) throw new RangeError("工程包的 JSON 结构超出限制。");
      } else if (!quoted && (char === 93 || char === 125)) depth--;
    }
  };
  return Object.assign(scan, { usage: () => ({ containers, depth: peak }) });
}

function budgetFor(entry: EntryName) {
  let blockCount = 0;
  let jsonBytes = 0;
  return (newBlocks: number, minimumBytes: number) => {
    blockCount += newBlocks;
    jsonBytes += minimumBytes;
    // history.json is bounded by its exact UTF-8 size on input and output.
    if (blockCount > maxBlocks) throw new RangeError(`工程包条目 ${entry} 的容量超出限制。`);
    if (entry !== "history.json" && jsonBytes > entryLimits[entry]) {
      throw new ProjectArchiveBudgetError(`工程包条目 ${entry} 的容量超出限制。`, entry + " bytes", jsonBytes, entryLimits[entry]);
    }
  };
}

const blockKeys = ["x", "y", "z", "state", "entity"];

function readBlocks(
  value: unknown, bounds: Size, allowAir: boolean,
  reserve: ReturnType<typeof budgetFor>,
): StoredBlock[] {
  const blocks = list(value, "方块", maxBlocks);
  reserve(blocks.length, 0);
  const positions = new Set<string>();
  return Array.from(blocks, (value) => {
    const block = record(value, "方块", blockKeys);
    const { x, y, z } = point(block, bounds);
    const key = `${x},${y},${z}`;
    if (positions.has(key)) invalid("重复的方块坐标");
    positions.add(key);

    const { state, entity } = block;
    if (typeof state !== "string" || state.length > maxStateLength || blockState.exec(state)?.[0] !== state ||
      (state === air && (!allowAir || entity !== undefined))) invalid("方块状态");
    // These are lower bounds on JSON size. Also check the actual UTF-8 bytes
    // after serialization to account for escapes and multi-byte characters.
    reserve(0, 27 + String(x).length + String(y).length + String(z).length + state.length);
    if (entity === undefined) return { x, y, z, state };

    const bytes = list(entity, "方块实体字节", maxEntityBytes);
    reserve(0, 11 + 2 * bytes.length);
    for (const byte of bytes) whole(byte, "方块实体字节", 0, 255);
    return { x, y, z, state, entity: bytes as number[] };
  });
}

function partHistory(value: unknown, editCount: number, bounds: Size,
  reserve: ReturnType<typeof budgetFor>): NonNullable<SceneHistorySnapshot["partEdits"]> {
  let lastSlot = -1;
  let total = 0;
  return Array.from(list(value, "部件记录", editCount), (value) => {
    const { at, changes } = record(value, "部件记录", ["at", "changes"]);
    const slot = whole(at, "部件的编辑位置", lastSlot + 1, editCount - 1);
    lastSlot = slot;
    const ids = new Set<string>();
    const group = list(changes, "部件改动", maxParts);
    total += group.length;
    if (!group.length || total > maxParts) invalid("部件改动数量");

    return { at: slot, changes: Array.from(group, (value) => {
      const item = record(value, "部件改动",
        ["id", "removed", "name", "min", "max", "manual", "parent", "group", "note", "boxes", "cells", "blocks"]);
      const { id: rawId, removed, name: rawName, min, max } = item;
      const id = text(rawId, "部件标识", maxIdLength);
      if (ids.has(id)) invalid("重复的部件标识");
      ids.add(id);
      if (removed === true) {
        if (Object.keys(item).some(key => key !== "id" && key !== "removed")) invalid("部件删除记录");
        reserve(0, 24 + id.length);
        return { id, removed: true };
      }
      if (removed !== undefined) invalid("部件改动");
      const name = text(rawName, "部件名称", maxTitleLength);
      const keys = ["x", "y", "z"];
      const first = point(record(min, "部件起点", keys), bounds);
      const last = point(record(max, "部件终点", keys), bounds);
      if (first.x > last.x || first.y > last.y || first.z > last.z) invalid("部件范围");
      const boxes = item.boxes === undefined ? undefined : list(item.boxes, "部件范围", 64).map(value => {
        const box = record(value, "部件范围", ["min", "max"]);
        return { min: point(record(box.min, "部件范围起点", keys), bounds),
          max: point(record(box.max, "部件范围终点", keys), bounds) };
      });
      const cells = item.cells === undefined ? undefined : list(item.cells, "部件格子", 200_000).map(cell =>
        point(record(cell, "部件格子", keys), bounds));
      const part = readPartChange({ id, name, min: first, max: last, manual: item.manual, parent: item.parent,
        group: item.group, note: item.note, boxes, cells, blocks: item.blocks });
      if ("removed" in part) return invalid("部件改动");
      reserve(0, 68 + id.length + name.length + (boxes?.length ?? 0) * 80 + (cells?.length ?? 0) * 40 +
        (part.blocks?.reduce((total, block) => total + block.length + 4, 0) ?? 0) +
        (part.note?.length ?? 0) + (part.parent?.length ?? 0) + (part.group?.length ?? 0));
      return part;
    }) };
  });
}

type WorkflowHistory = Pick<SceneHistorySnapshot, "baseWorkflow" | "workflowEdits">;

function readWorkflowHistory(input: unknown, bounds: Size, editCount: number): WorkflowHistory {
  const { baseWorkflow, workflowEdits } = record(input, "工作流历史", ["baseWorkflow", "workflowEdits"]);
  if (baseWorkflow === undefined && workflowEdits === undefined) invalid("工作流历史");
  let minimumBytes = 0;
  const reserveProfiles = loftHistoryBudget();
  function readState(input: unknown) {
    const { ownership } = record(input, "工作流状态");
    const parts = list(ownership, "工作流归属部件", 1024);
    minimumBytes += 32 + 75 * parts.length;
    for (const part of parts) {
      const spans = list(record(part, "工作流归属部件").spans, "工作流归属区段", maxBlocks);
      minimumBytes += 65 * spans.length;
      if (minimumBytes > entryLimits["workflow.json"]) invalid("工作流历史容量");
      for (const span of spans) {
        const { under, state } = record(span, "工作流归属区段");
        const layers = list(under, "工作流归属图层", 64);
        minimumBytes += 12 * layers.length + (typeof state === "string" ? state.length : 0);
        for (const layer of layers) {
          const { state } = record(layer, "工作流归属图层");
          if (typeof state === "string") minimumBytes += state.length;
        }
        if (minimumBytes > entryLimits["workflow.json"]) invalid("工作流历史容量");
      }
    }
    if (minimumBytes > entryLimits["workflow.json"]) invalid("工作流历史容量");
    return validateWorkflowSceneState(input, bounds, reserveProfiles);
  }
  const history: WorkflowHistory = {};
  if (baseWorkflow !== undefined) history.baseWorkflow = readState(baseWorkflow);
  if (workflowEdits !== undefined) {
    let previous = -1;
    const entries = list(workflowEdits, "工作流编辑记录", editCount);
    if (!entries.length) invalid("工作流编辑记录");
    history.workflowEdits = entries.map(input => {
      const { at, state } = record(input, "工作流编辑记录", ["at", "state"]);
      previous = whole(at, "工作流编辑位置", previous + 1, editCount - 1);
      return { at: previous, state: readState(state) };
    });
  }
  return history;
}

export function readSnapshot(value: unknown, bounds: Size, workflowEntry?: () => Uint8Array): SceneHistorySnapshot {
  const saved = record(value, "场景历史",
    ["formatVersion", "cursor", "revision", "base", "edits", "partEdits", "baseParts", "entryMeta"]);
  if (saved.formatVersion !== 1) invalid("场景历史版本");
  const edits = list(saved.edits, "编辑记录", maxEdits);
  const cursor = whole(saved.cursor, "历史位置", 0, edits.length);
  const reserve = budgetFor("history.json");
  const snapshot: SceneHistorySnapshot = {
    formatVersion: 1,
    cursor,
    revision: whole(saved.revision, "场景修订号", edits.length + (cursor < edits.length ? 1 : 0)),
    base: readBlocks(saved.base, bounds, false, reserve),
    edits: Array.from(edits, (edit) => readBlocks(edit, bounds, true, reserve)),
  };
  if (saved.baseParts !== undefined) {
    const initial = partHistory([{at:0, changes:saved.baseParts}], 1, bounds, reserve)[0].changes;
    if (initial.some(part => "removed" in part)) invalid("初始部件");
    snapshot.baseParts = initial as ScenePart[];
  }
  if (saved.partEdits !== undefined) snapshot.partEdits = partHistory(saved.partEdits, edits.length, bounds, reserve);
  if (saved.entryMeta !== undefined) snapshot.entryMeta = list(saved.entryMeta, "编辑信息", edits.length).map(value => {
    const { at, meta } = record(value, "编辑信息", ["at", "meta"]);
    return { at: whole(at, "编辑信息位置", 0, edits.length - 1), meta: readHistoryEntryMeta(meta) };
  });
  if (workflowEntry) {
    Object.assign(snapshot, readWorkflowHistory(jsonValue(workflowEntry, "workflow.json"), bounds, edits.length));
  }

  SceneHistory.fromSnapshot(snapshot);
  return snapshot;
}

const assetKeys = ["id", "title", "width", "height", "length", "blocks", "version", "lineageId", "sourceId",
  "sourceProjectId", "sourceProjectTitle", "sourceVersion", "created"] as const;

export function readAssets(value: unknown): StoredAsset[] {
  const reserve = budgetFor("assets.json");
  const ids = new Set<string>();
  const lineages = new Map<string, { title: string; versions: Set<number> }>();
  return Array.from(list(value, "工程素材", maxAssets), (value) => {
    const source = record(value, "素材", assetKeys);
    const { id, title, width, height, length, blocks, version, lineageId, sourceId,
      sourceProjectId, sourceProjectTitle, sourceVersion, created } = source;
    const bounds = sizeOf({ width, length, height: height === undefined ? maxDimension : height });
    const asset: StoredAsset = {
      id: text(id, "素材标识", maxIdLength), title: text(title, "素材名称", maxTitleLength),
      width: bounds.width, length: bounds.length,
      blocks: readBlocks(blocks, bounds, false, reserve),
    };
    if (asset.blocks.length === 0) invalid("空素材");
    if (height !== undefined) asset.height = bounds.height;
    if (version !== undefined) asset.version = whole(version, "素材版本", 1);
    if (lineageId !== undefined) asset.lineageId = text(lineageId, "素材版本组标识", maxIdLength);
    if (sourceId !== undefined) asset.sourceId = text(sourceId, "源素材标识", maxIdLength);
    if (sourceProjectId !== undefined) asset.sourceProjectId = text(sourceProjectId, "源素材工程标识", maxIdLength);
    if (sourceProjectTitle !== undefined) asset.sourceProjectTitle = text(sourceProjectTitle, "源素材工程名称", maxTitleLength);
    if (sourceVersion !== undefined) asset.sourceVersion = whole(sourceVersion, "源素材版本", 1);
    if (created !== undefined) asset.created = whole(created, "素材创建时间", 0);
    if (asset.sourceId === undefined && (asset.sourceProjectId !== undefined || asset.sourceProjectTitle !== undefined ||
      asset.sourceVersion !== undefined)) invalid("素材来源");
    if (ids.has(asset.id)) invalid("重复的素材标识");
    ids.add(asset.id);
    const groupId = asset.lineageId ?? asset.id;
    const versionNumber = asset.version ?? 1;
    const group = lineages.get(groupId) ?? { title: asset.title, versions: new Set<number>() };
    if (group.title !== asset.title) invalid("组内不一致的素材名称");
    if (group.versions.has(versionNumber)) invalid("重复的素材版本");
    group.versions.add(versionNumber);
    lineages.set(groupId, group);
    return asset;
  });
}

function manifestOf(value: unknown) {
  const { sourceProjectId, sourceRevision, title, size, hasSource, sourceFormat, workflowMode } = record(value, "清单",
    ["format", "formatVersion", "sourceProjectId", "sourceRevision", "title", "size", "hasSource", "sourceFormat", "workflowMode"]);
  if (sourceFormat !== undefined && (!hasSource || !storedSourceFormats.includes(sourceFormat as StoredSourceFormat))) invalid("原始文件格式");
  if (typeof hasSource !== "boolean") invalid("原始蓝图声明");
  if (workflowMode !== undefined && !isProjectWorkflowMode(workflowMode)) invalid("工作流模式");
  return {
    format, formatVersion,
    ...(sourceFormat !== undefined && { sourceFormat: sourceFormat as StoredSourceFormat }),
    ...(workflowMode !== undefined && { workflowMode }),
    sourceProjectId: text(sourceProjectId, "源工程标识", maxIdLength),
    sourceRevision: whole(sourceRevision, "源工程写入修订号", 0),
    title: text(title, "工程名称", maxTitleLength),
    size: sizeOf(size),
    hasSource,
  };
}

function readRecipeSource(recipe: Record<string, unknown>) {
  const { source, engine, catalogHash, options } = recipe;
  if (source === "program") {
    if (engine !== "scoped_v2" || typeof catalogHash !== "string" || !/^[\da-f]{64}$/u.test(catalogHash)) invalid("程序引擎或材质目录");
    return { source, engine, catalogHash, options: readScopedProgramOptions(options) } as const;
  }
  if (source !== undefined && source !== "gmv1" || engine !== undefined || catalogHash !== undefined || options !== undefined) {
    invalid("建造程序来源");
  }
  return source === "gmv1" ? { source } as const : {};
}

export const maxRecipeCount = 1024;
export const maxRecipeSourceCharacters = 8_000_000;

function readRecipes(input: unknown, size: Size, snapshot: Pick<SceneHistorySnapshot, "entryMeta">): PortableRecipe[] {
  let sourceCharacters = 0;
  const retained = new Set(snapshot.entryMeta?.map(entry => entry.meta.marker));
  const markers = new Set<string>();

  function box(input: unknown) {
    const { from, to } = record(input, "程序区域", ["from", "to"]);
    const first = point(record(from, "程序区域起点", ["x", "y", "z"]), size);
    const last = point(record(to, "程序区域终点", ["x", "y", "z"]), size);
    if (first.x > last.x || first.y > last.y || first.z > last.z) invalid("程序区域");
    return { from: first, to: last };
  }

  return Array.from(list(input, "建造程序", maxRecipeCount), value => {
    const { marker: rawMarker, recipe: rawRecipe } = record(value, "建造程序", ["marker", "recipe"]);
    const marker = text(rawMarker, "建造程序标识", 80);
    if (!/^program-[0-9a-f]{64}$/.test(marker) || !retained.has(marker) || markers.has(marker)) invalid("建造程序历史标识");
    markers.add(marker);
    const input = record(rawRecipe, "建造程序内容", ["code", "seed", "parts", "source", "engine", "catalogHash", "options"]);
    const { code, seed, parts } = input;
    if (typeof code !== "string" || !code.trim() || code.length > 160_000) invalid("建造程序源码");
    const source = code;
    const recipeSource = readRecipeSource(input);
    sourceCharacters += source.length + (recipeSource.source === "program" ? JSON.stringify(recipeSource).length : 0);
    if (sourceCharacters > maxRecipeSourceCharacters) invalid("建造程序源码总量");
    const paths = new Set<string>();
    return { marker, recipe: { code: source, seed: whole(seed, "程序随机种子", 0, 0xffffffff), ...recipeSource,
      parts: Array.from(list(parts, "程序部件", 256), value => {
        const { name, bounds, own, writes } = record(value, "程序部件", ["name", "bounds", "own", "writes"]);
        const path = text(name, "程序部件路径", 240);
        if (paths.has(path) || path.split("/").some(segment => !segment || segment.trim() !== segment || segment.length > 80)) {
          invalid("程序部件路径");
        }
        paths.add(path);
        return { name: path, bounds: box(bounds), writes: whole(writes, "程序部件写入次数", 1),
          ...(own !== undefined && { own: box(own) }) };
      }),
    } };
  });
}

/** Decode a validated v5 ZIP into independent project data for migration. */
export function legacyV5Read(bytes: Uint8Array): PortableProject {
  return decodeLegacyV5Entries(readArchive(bytes));
}

function decodeLegacyV5Entries(entries: ReturnType<typeof readArchive>): PortableProject {
  const fields = record(jsonValue(entries.get("manifest.json")!, "manifest.json"), "清单");
  if (fields.format !== format) invalid("工程包格式");
  if (fields.formatVersion !== formatVersion) throw new TypeError("不支持此工程包清单版本。");
  const { sourceProjectId, sourceRevision, title, size, hasSource, sourceFormat, workflowMode } = manifestOf(fields);
  const sourceEntry = `source.${sourceFormat ?? "schem"}` as const;
  if (hasSource !== entries.has(sourceEntry) || [...entries.keys()].some(key => key.startsWith("source.") && key !== sourceEntry)) invalid("原始蓝图声明");

  const snapshot = readSnapshot(jsonValue(entries.get("history.json")!, "history.json"), size, entries.get("workflow.json"));
  const assets = readAssets(jsonValue(entries.get("assets.json")!, "assets.json")).map(({ blocks, ...asset }) => ({
    ...asset,
    blocks: blocks.map(({ entity, ...block }) => entity === undefined ? block : { ...block, entity: Uint8Array.from(entity) }),
  }));
  const project: PortableProject = { sourceProjectId, sourceRevision, title, size, snapshot, assets };
  if (workflowMode !== undefined) project.workflowMode = workflowMode;
  if (entries.has("references.json")) project.referenceAssets = readReferenceAssets(jsonValue(entries.get("references.json")!, "references.json"));
  if (hasSource) project.source = entries.get(sourceEntry)!();
  if (sourceFormat) project.sourceFormat = sourceFormat;
  if (entries.has("inspection.json")) project.inspection = readInspection(jsonValue(entries.get("inspection.json")!, "inspection.json"));
  if (entries.has("recipes.json")) project.recipes = readRecipes(jsonValue(entries.get("recipes.json")!, "recipes.json"), size, snapshot);
  return project;
}

type LegacyEntityBytes = readonly number[] | Uint8Array;

function hasLegacyEntity({ snapshot, assets }: PortableProject, matches: (entity: LegacyEntityBytes) => boolean): boolean {
  const hasMatch = ({ entity }: { entity?: LegacyEntityBytes }) => entity !== undefined && matches(entity);
  return snapshot.base.some(hasMatch) ||
    snapshot.edits.some(edit => edit.some(hasMatch)) ||
    assets.some(asset => asset.blocks.some(hasMatch));
}

/** Check the v6 single-entity limit across base, retained edits (including redo), and assets after v5 validation. */
export function legacyV5HasOversizedBlockEntity(project: PortableProject): boolean {
  return hasLegacyEntity(project, entity => entity.length > MAX_V6_SMALL_RECORD_BYTES);
}

function isMalformedEntity(entity: LegacyEntityBytes): boolean {
  const bytes = entity instanceof Uint8Array ? entity : Uint8Array.from(entity);
  try {
    checkJavaCompound(bytes);
    return false;
  } catch {
    return true;
  }
}

/** Strict v5 decoding preserves raw entity bytes. Writable conversion also requires valid v6 entity payloads. */
export function legacyV5ReadonlyReason(project: PortableProject): string | null {
  if (legacyV5HasOversizedBlockEntity(project)) return "旧版工程包含超过 1 MiB 的方块实体，只能以只读方式打开。";
  if (hasLegacyEntity(project, isMalformedEntity)) return "旧版工程包含无效的 Java NBT 方块实体，只能以只读方式打开。";
  return null;
}

export type OpenedLegacyV5Project = Readonly<{
  version: 5;
  project: PortableProject;
  readonlyReason: string | null;
  original: ByteSource;
  expandable: false;
  warnOnFirstV6Save: true;
}>;

const zipMagic = 0x0403_4b50;
const zipMagicBytes = 4;
const zipDirectoryHeaderBytes = 46;

function legacySourceLength(length: bigint, limits: FileLimits): number {
  const { maxFileBytes, maxExpandedBytes, maxRecords, maxDirectoryBytes } = limits;
  if ([maxFileBytes, maxExpandedBytes, maxDirectoryBytes].some(limit => typeof limit !== "bigint" || limit < 0n) ||
    !Number.isSafeInteger(maxRecords) || maxRecords < 0) throw new RangeError("Invalid v5 file limits");
  if (typeof length !== "bigint" || length < BigInt(zipMagicBytes)) throw new RangeError("Invalid v5 source length");
  if (length > maxFileBytes || length > BigInt(maxArchiveBytes)) throw new RangeError("v5 ZIP file exceeds byte limit");
  return Number(length);
}

function checkLegacyArchiveLimits(bytes: Uint8Array, count: number, limits: FileLimits): void {
  if (count > limits.maxRecords) throw new RangeError("v5 ZIP entry count exceeds limit");
  const view = byteView(bytes);
  const end = bytes.byteLength - zipEndBytes;
  const directoryBytes = view.getUint32(end + 12, true);
  if (BigInt(directoryBytes) > limits.maxDirectoryBytes) throw new RangeError("v5 ZIP directory exceeds byte limit");

  // readArchive already validated every header and local range, and ruled out extras and comments.
  // Check the aggregate declared output before any entry is inflated. Entry reads verify actual sizes and CRCs.
  let offset = view.getUint32(end + 16, true);
  let expanded = 0n;
  for (let index = 0; index < count; index++) {
    expanded += BigInt(view.getUint32(offset + 24, true));
    offset += zipDirectoryHeaderBytes + view.getUint16(offset + 28, true);
  }
  if (expanded > limits.maxExpandedBytes) throw new RangeError("v5 expanded ZIP exceeds byte limit");
}

async function copyLegacyChunk(read: ByteSource["read"], offset: number, target: Uint8Array, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const bytes = await read(BigInt(offset), target.byteLength);
  signal?.throwIfAborted();
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== target.byteLength) throw new TypeError("Invalid v5 source read length");
  target.set(bytes);
}

async function copyLegacyBytes(read: ByteSource["read"], length: number, signal?: AbortSignal): Promise<Uint8Array> {
  const prefix = new Uint8Array(zipMagicBytes);
  await copyLegacyChunk(read, 0, prefix, signal);
  signal?.throwIfAborted();
  if (byteView(prefix).getUint32(0, true) !== zipMagic) throw new TypeError("Invalid v5 ZIP magic");

  const bytes = new Uint8Array(length);
  bytes.set(prefix);
  for (let offset = prefix.length; offset < length; offset += MAX_V6_IO_BYTES) {
    await copyLegacyChunk(read, offset, bytes.subarray(offset, Math.min(length, offset + MAX_V6_IO_BYTES)), signal);
  }
  return bytes;
}

async function captureLegacyBytes(read: ByteSource["read"], length: number, signal?: AbortSignal): Promise<Uint8Array> {
  if (!signal) return copyLegacyBytes(read, length);
  // ByteSource does not accept a signal. Reject promptly while a read is pending and check again before copying it.
  let abort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([aborted, copyLegacyBytes(read, length, signal)]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function originalLegacySource(bytes: Uint8Array): ByteSource {
  const length = BigInt(bytes.byteLength);
  return Object.freeze({ length, async read(offset: bigint, size: number) {
    if (typeof offset !== "bigint" || offset < 0n || !Number.isSafeInteger(size) || size < 0 || offset + BigInt(size) > length) {
      throw new RangeError("Invalid original v5 source read region");
    }
    const start = Number(offset);
    return new Uint8Array(bytes.subarray(start, start + size));
  } });
}

/** Open a bounded v5 snapshot for migration or original-file retrieval. */
export async function openLegacyV5Source(input: ByteSource, limits: FileLimits, signal?: AbortSignal): Promise<OpenedLegacyV5Project> {
  signal?.throwIfAborted();
  const { maxFileBytes, maxExpandedBytes, maxRecords, maxDirectoryBytes } = limits;
  const capturedLimits = { maxFileBytes, maxExpandedBytes, maxRecords, maxDirectoryBytes };
  const length = legacySourceLength(input.length, capturedLimits);
  const bytes = await captureLegacyBytes(input.read.bind(input), length, signal);
  signal?.throwIfAborted();
  const entries = readArchive(bytes);
  checkLegacyArchiveLimits(bytes, entries.size, capturedLimits);
  const project = decodeLegacyV5Entries(entries);
  const readonlyReason = legacyV5ReadonlyReason(project);
  signal?.throwIfAborted();
  return { version: 5, project, readonlyReason, original: originalLegacySource(bytes), expandable: false, warnOnFirstV6Save: true };
}
