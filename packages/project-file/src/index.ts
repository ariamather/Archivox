import { validateExportHistory } from "./historyExportOffer.ts";
import { readInspection, type InspectionSettings } from "./inspection.ts";
import { storedSourceFormats, type StoredSourceFormat } from "./sourceFormat.ts";
import { readHistoryEntryMeta, SceneHistory, validateWorkflowSceneState, type Position, type SceneBlock,
  type SceneHistorySnapshot, type ScenePart } from "../../core/src/index.ts";
import { readPartChange } from "../../core/src/parts.ts";
import { loftHistoryBudget } from "../../core/src/workflowGuideProfiles.ts";
import { checkEntrySize, entryLimits, maxAssets, maxParts, maxContainers, maxJsonDepth, measureArchive, ProjectArchiveBudgetError, readArchive, writeArchive, type Entries, type EntryName } from "./archive.ts";
import { isProjectWorkflowMode, readReferenceAssets, type ProjectWorkflowMode, type ReferenceAsset } from "./referenceAssets.ts";
import { encodeHistoryEntry, maxHistoryBlockRows, maxHistorySteps, measureProjectHistory,
  projectAtCurrentCursor, ProjectHistoryBudgetError } from "./historyExport.ts";
import { readScopedProgramOptions, type ScopedProgramOptions } from "./programRecipe.ts";

export { ProjectArchiveBudgetError, MAX_PROJECT_FILE_BYTES, maxArchiveBytes, maxInflatedBytes, entryLimits, maxHistoryBlockRows, maxHistorySteps,
  maxHistoryBytes, maxContainers, maxJsonDepth, maxParts, maxArchiveEntries, archiveEntryBound, zipEndBytes, type EntryName } from "./archive.ts";
export type { StoredSourceFormat } from "./sourceFormat.ts";
export type { ProjectWorkflowMode, ReferenceAsset, ReferenceAssetMetadata } from "./referenceAssets.ts";
export { measureProjectHistory, normalizedRowBytes, projectAtCurrentCursor, projectHistoryBudgetDescription, ProjectHistoryBudgetError,
  type ProjectHistoryBudgetItem } from "./historyExport.ts";

type Size = { width: number; height: number; length: number };

export type PortableAsset = {
  id: string;
  title: string;
  width: number;
  length: number;
  height?: number;
  blocks: SceneBlock[];
  version?: number;
  lineageId?: string;
  sourceId?: string;
  sourceProjectId?: string;
  sourceProjectTitle?: string;
  sourceVersion?: number;
  created?: number;
};

export type PortableProject = {
  sourceProjectId: string;
  /** Saved write revision of the source project at export time. */
  sourceRevision: number;
  title: string;
  size: Size;
  snapshot: SceneHistorySnapshot;
  source?: Uint8Array;
  sourceFormat?: StoredSourceFormat;
  inspection?: InspectionSettings;
  recipes?: PortableRecipe[];
  workflowMode?: ProjectWorkflowMode;
  referenceAssets?: ReferenceAsset[];
  assets: PortableAsset[];
};

type RecipeBox = { from: Position; to: Position };
export type PortableRecipe = {
  marker: string;
  recipe: { code: string; seed: number; parts: { name: string; bounds: RecipeBox; own?: RecipeBox; writes: number }[] } &
    ({ source: "program"; engine: "scoped_v2"; catalogHash: string; options: ScopedProgramOptions } |
      { source?: "gmv1"; engine?: never; catalogHash?: never; options?: never });
};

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
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

type StoredBlock = SceneHistorySnapshot["base"][number];
type StoredAsset = Omit<PortableAsset, "blocks"> & { blocks: StoredBlock[] };

function invalid(label: string): never {
  throw new TypeError(`工程包中的${label}无效。`);
}

function record(value: unknown, label: string, allowed?: readonly string[]): Record<string, unknown> {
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

function sizeOf(value: unknown, strict: boolean): Size {
  const { width, height, length } = record(value, "尺寸", strict ? ["width", "height", "length"] : undefined);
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

function jsonBytes(value: unknown, entry: EntryName): Uint8Array {
  const json = JSON.stringify(value);
  const bytes = encoder.encode(json);
  checkEntrySize(entry, bytes.byteLength);
  jsonComplexityCheck()(json);
  return bytes;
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

function jsonComplexityCheck() {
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
  value: unknown, bounds: Size, strict: boolean, nativeEntities: boolean, allowAir: boolean,
  reserve: ReturnType<typeof budgetFor>,
): StoredBlock[] {
  const blocks = list(value, "方块", maxBlocks);
  reserve(blocks.length, 0);
  const positions = new Set<string>();
  return Array.from(blocks, (value) => {
    const block = record(value, "方块", strict ? blockKeys : undefined);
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

    if (nativeEntities) {
      if (!(entity instanceof Uint8Array) || entity.byteLength > maxEntityBytes) invalid("方块实体数据");
      reserve(0, 11 + 2 * entity.length);
      return { x, y, z, state, entity: Array.from(entity) };
    }
    const bytes = list(entity, "方块实体字节", maxEntityBytes);
    reserve(0, 11 + 2 * bytes.length);
    for (const byte of bytes) whole(byte, "方块实体字节", 0, 255);
    return { x, y, z, state, entity: bytes as number[] };
  });
}

function partHistory(value: unknown, editCount: number, bounds: Size, strict: boolean,
  reserve: ReturnType<typeof budgetFor>): NonNullable<SceneHistorySnapshot["partEdits"]> {
  let lastSlot = -1;
  let total = 0;
  return Array.from(list(value, "部件记录", editCount), (value) => {
    const { at, changes } = record(value, "部件记录", strict ? ["at", "changes"] : undefined);
    const slot = whole(at, "部件的编辑位置", lastSlot + 1, editCount - 1);
    lastSlot = slot;
    const ids = new Set<string>();
    const group = list(changes, "部件改动", maxParts);
    total += group.length;
    if (!group.length || total > maxParts) invalid("部件改动数量");

    return { at: slot, changes: Array.from(group, (value) => {
      const item = record(value, "部件改动",
        strict ? ["id", "removed", "name", "min", "max", "manual", "parent", "group", "note", "boxes", "cells", "blocks"] : undefined);
      const { id: rawId, removed, name: rawName, min, max } = item;
      const id = text(rawId, "部件标识", maxIdLength);
      if (ids.has(id)) invalid("重复的部件标识");
      ids.add(id);
      if (removed === true) {
        if (strict && Object.keys(item).some(key => key !== "id" && key !== "removed")) invalid("部件删除记录");
        reserve(0, 24 + id.length);
        return { id, removed: true };
      }
      if (removed !== undefined) invalid("部件改动");
      const name = text(rawName, "部件名称", maxTitleLength);
      const keys = strict ? ["x", "y", "z"] : undefined;
      const first = point(record(min, "部件起点", keys), bounds);
      const last = point(record(max, "部件终点", keys), bounds);
      if (first.x > last.x || first.y > last.y || first.z > last.z) invalid("部件范围");
      const boxes = item.boxes === undefined ? undefined : list(item.boxes, "部件范围", 64).map(value => {
        const box = record(value, "部件范围", strict ? ["min", "max"] : undefined);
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

function readSnapshot(value: unknown, bounds: Size, strict: boolean, workflowEntry?: () => Uint8Array): SceneHistorySnapshot {
  const saved = record(value, "场景历史",
    strict ? ["formatVersion", "cursor", "revision", "base", "edits", "partEdits", "baseParts", "entryMeta"] : undefined);
  if (saved.formatVersion !== 1) invalid("场景历史版本");
  const edits = list(saved.edits, "编辑记录", maxEdits);
  const cursor = whole(saved.cursor, "历史位置", 0, edits.length);
  const reserve = budgetFor("history.json");
  const snapshot: SceneHistorySnapshot = {
    formatVersion: 1,
    cursor,
    revision: whole(saved.revision, "场景修订号", edits.length + (cursor < edits.length ? 1 : 0)),
    base: readBlocks(saved.base, bounds, strict, false, false, reserve),
    edits: Array.from(edits, (edit) => readBlocks(edit, bounds, strict, false, true, reserve)),
  };
  if (saved.baseParts !== undefined) {
    const initial = partHistory([{at:0, changes:saved.baseParts}], 1, bounds, strict, reserve)[0].changes;
    if (initial.some(part => "removed" in part)) invalid("初始部件");
    snapshot.baseParts = initial as ScenePart[];
  }
  if (saved.partEdits !== undefined) snapshot.partEdits = partHistory(saved.partEdits, edits.length, bounds, strict, reserve);
  if (saved.entryMeta !== undefined) snapshot.entryMeta = list(saved.entryMeta, "编辑信息", edits.length).map(value => {
    const { at, meta } = record(value, "编辑信息", ["at", "meta"]);
    return { at: whole(at, "编辑信息位置", 0, edits.length - 1), meta: readHistoryEntryMeta(meta) };
  });
  if (workflowEntry) {
    Object.assign(snapshot, readWorkflowHistory(jsonValue(workflowEntry, "workflow.json"), bounds, edits.length));
  } else if (!strict && (saved.baseWorkflow !== undefined || saved.workflowEdits !== undefined)) {
    Object.assign(snapshot, readWorkflowHistory({ baseWorkflow: saved.baseWorkflow, workflowEdits: saved.workflowEdits }, bounds, edits.length));
  }

  SceneHistory.fromSnapshot(snapshot);
  return snapshot;
}

const assetKeys = ["id", "title", "width", "height", "length", "blocks", "version", "lineageId", "sourceId",
  "sourceProjectId", "sourceProjectTitle", "sourceVersion", "created"] as const;

function readAssets(value: unknown, strict: boolean): StoredAsset[] {
  const reserve = budgetFor("assets.json");
  const ids = new Set<string>();
  const lineages = new Map<string, { title: string; versions: Set<number> }>();
  return Array.from(list(value, "工程素材", maxAssets), (value) => {
    const source = record(value, "素材", strict ? assetKeys : undefined);
    const { id, title, width, height, length, blocks, version, lineageId, sourceId,
      sourceProjectId, sourceProjectTitle, sourceVersion, created } = source;
    const bounds = sizeOf({ width, length, height: height === undefined ? maxDimension : height }, false);
    const asset: StoredAsset = {
      id: text(id, "素材标识", maxIdLength), title: text(title, "素材名称", maxTitleLength),
      width: bounds.width, length: bounds.length,
      blocks: readBlocks(blocks, bounds, strict, !strict, false, reserve),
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

function manifestOf(value: unknown, strict: boolean) {
  const { sourceProjectId, sourceRevision, title, size, hasSource, sourceFormat, workflowMode } = record(value, "清单",
    strict ? ["format", "formatVersion", "sourceProjectId", "sourceRevision", "title", "size", "hasSource", "sourceFormat", "workflowMode"] : undefined);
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
    size: sizeOf(size, strict),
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

function readRecipes(input: unknown, size: Size, snapshot: Pick<SceneHistorySnapshot, "entryMeta">, strict: boolean, usage = { sourceCharacters: 0 }): PortableRecipe[] {
  const retained = new Set(snapshot.entryMeta?.map(entry => entry.meta.marker));
  const markers = new Set<string>();

  function box(input: unknown): RecipeBox {
    const { from, to } = record(input, "程序区域", strict ? ["from", "to"] : undefined);
    const first = point(record(from, "程序区域起点", strict ? ["x", "y", "z"] : undefined), size);
    const last = point(record(to, "程序区域终点", strict ? ["x", "y", "z"] : undefined), size);
    if (first.x > last.x || first.y > last.y || first.z > last.z) invalid("程序区域");
    return { from: first, to: last };
  }

  return Array.from(list(input, "建造程序", maxRecipeCount), value => {
    const { marker: rawMarker, recipe: rawRecipe } = record(value, "建造程序", strict ? ["marker", "recipe"] : undefined);
    const marker = text(rawMarker, "建造程序标识", 80);
    if (!/^program-[0-9a-f]{64}$/.test(marker) || !retained.has(marker) || markers.has(marker)) invalid("建造程序历史标识");
    markers.add(marker);
    const input = record(rawRecipe, "建造程序内容", strict ? ["code", "seed", "parts", "source", "engine", "catalogHash", "options"] : undefined);
    const { code, seed, parts } = input;
    if (typeof code !== "string" || !code.trim() || code.length > 160_000) invalid("建造程序源码");
    const source = code;
    const recipeSource = readRecipeSource(input);
    usage.sourceCharacters += source.length + (recipeSource.source === "program" ? JSON.stringify(recipeSource).length : 0);
    if (usage.sourceCharacters > maxRecipeSourceCharacters) invalid("建造程序源码总量");
    const paths = new Set<string>();
    return { marker, recipe: { code: source, seed: whole(seed, "程序随机种子", 0, 0xffffffff), ...recipeSource,
      parts: Array.from(list(parts, "程序部件", 256), value => {
        const { name, bounds, own, writes } = record(value, "程序部件", strict ? ["name", "bounds", "own", "writes"] : undefined);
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

type ManifestInput = Pick<PortableProject, "sourceProjectId" | "sourceRevision" | "title" | "size" | "sourceFormat" | "workflowMode">;
function projectedManifest(project: ManifestInput, hasSource: boolean) {
  const { sourceProjectId, sourceRevision, title, size, sourceFormat, workflowMode } = project;
  return manifestOf({ sourceProjectId, sourceRevision, title, size, sourceFormat, workflowMode, hasSource }, false);
}
export function measureProjectedManifest(project: ManifestInput, hasSource: boolean) {
  return jsonBytes(projectedManifest(project, hasSource), "manifest.json").length;
}
/** Size of one validated recipe object without its enclosing list or delimiters. */
export function measureProjectedRecipe(record: PortableRecipe, size: Size) {
  const snapshot = { entryMeta: [{ at: 0, meta: { marker: record.marker } }] };
  const usage = { sourceCharacters: 0 };
  const json = JSON.stringify(readRecipes([record], size, snapshot, false, usage)[0]);
  const scan = jsonComplexityCheck();
  scan(json);
  return { bytes: encoder.encode(json).length, ...usage, ...scan.usage() };
}

/** Encodes building data, history and optional construction recipes as a portable ZIP. */
export function encodeProjectFile(project: PortableProject, mode: "full" | "current" = "full"): Uint8Array {
  return writeArchive(projectEntries(project, mode));
}

function projectEntries(project: PortableProject, mode: "full" | "current"): Entries {
  if (mode === "current") project = projectAtCurrentCursor(project);
  const { source, assets } = record(project, "工程");
  const { historyBytes, exceeded } = measureProjectHistory(project.snapshot);
  if (exceeded.length) throw new ProjectHistoryBudgetError(exceeded, mode);
  if (source !== undefined && !(source instanceof Uint8Array)) invalid("原始蓝图");
  const references = project.referenceAssets === undefined ? undefined : readReferenceAssets(project.referenceAssets);
  const manifest = projectedManifest(project, source !== undefined);
  const history = validateExportHistory(() => readSnapshot(project.snapshot, manifest.size, false));
  const sourceEntry = `source.${manifest.sourceFormat ?? "schem"}` as const;
  if (source) checkEntrySize(sourceEntry, source.byteLength);
  const { baseWorkflow, workflowEdits } = history;
  const entries: Entries = new Map();
  entries.set("manifest.json", jsonBytes(manifest, "manifest.json"));
  entries.set("history.json", encodeHistoryEntry(history, historyBytes, jsonComplexityCheck()));
  entries.set("assets.json", jsonBytes(readAssets(assets, false), "assets.json"));
  if (baseWorkflow !== undefined || workflowEdits !== undefined) {
    entries.set("workflow.json", jsonBytes({ baseWorkflow, workflowEdits }, "workflow.json"));
  }
  if (references !== undefined) entries.set("references.json", jsonBytes(references, "references.json"));
  if (project.inspection) entries.set("inspection.json", jsonBytes(readInspection(project.inspection), "inspection.json"));
  if (project.recipes?.length) {
    const recipes = validateExportHistory(() => readRecipes(project.recipes, manifest.size, history, false));
    entries.set("recipes.json", jsonBytes(recipes, "recipes.json"));
  }
  if (source) entries.set(sourceEntry, source);
  return entries;
}

/** Validate the proposed payload with precisely the writer's normalization, JSON and ZIP budgets.
 * The caller supplies a projected snapshot including its attachments, never a saved project ID.
 */
export function preflightProjectedProject(project: PortableProject, mode: "full" | "current") {
  return measureArchive(projectEntries(project, mode));
}

/** Parses a portable ZIP into independent data without opening a local project. */
export function decodeProjectFile(bytes: Uint8Array): PortableProject {
  const entries = readArchive(bytes);
  const fields = record(jsonValue(entries.get("manifest.json")!, "manifest.json"), "清单");
  if (fields.format !== format) invalid("工程包格式");
  if (fields.formatVersion !== formatVersion) throw new TypeError("不支持此工程包清单版本。");
  const { sourceProjectId, sourceRevision, title, size, hasSource, sourceFormat, workflowMode } = manifestOf(fields, true);
  const sourceEntry = `source.${sourceFormat ?? "schem"}` as const;
  if (hasSource !== entries.has(sourceEntry) || [...entries.keys()].some(key => key.startsWith("source.") && key !== sourceEntry)) invalid("原始蓝图声明");

  const snapshot = readSnapshot(jsonValue(entries.get("history.json")!, "history.json"), size, true, entries.get("workflow.json"));
  const assets = readAssets(jsonValue(entries.get("assets.json")!, "assets.json"), true).map(({ blocks, ...asset }) => ({
    ...asset,
    blocks: blocks.map(({ entity, ...block }) => entity === undefined ? block : { ...block, entity: Uint8Array.from(entity) }),
  }));
  const project: PortableProject = { sourceProjectId, sourceRevision, title, size, snapshot, assets };
  if (workflowMode !== undefined) project.workflowMode = workflowMode;
  if (entries.has("references.json")) project.referenceAssets = readReferenceAssets(jsonValue(entries.get("references.json")!, "references.json"));
  if (hasSource) project.source = entries.get(sourceEntry)!();
  if (sourceFormat) project.sourceFormat = sourceFormat;
  if (entries.has("inspection.json")) project.inspection = readInspection(jsonValue(entries.get("inspection.json")!, "inspection.json"));
  if (entries.has("recipes.json")) project.recipes = readRecipes(jsonValue(entries.get("recipes.json")!, "recipes.json"), size, snapshot, true);
  return project;
}
