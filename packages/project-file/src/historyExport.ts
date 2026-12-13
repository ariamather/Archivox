import { readHistoryEntryMeta, type SceneHistorySnapshot, type ScenePart } from "../../core/src/index.ts";
import { readPartChange } from "../../core/src/parts.ts";
import { AIR, coordinateKey } from "../../core/src/sceneOverlay.ts";
import { entryLimits, maxHistoryBlockRows, maxHistorySteps } from "./archive.ts";
import { rowFields } from "./encodedSize.ts";
import type { PortableProject } from "./index.ts";

export { maxHistoryBlockRows, maxHistorySteps } from "./archive.ts";
export { normalizedRowBytes } from "./encodedSize.ts";

export type ProjectHistoryBudgetItem = {
  kind: "blockRows" | "steps" | "historyBytes";
  value: number;
  limit: number;
};

const numberFormat = new Intl.NumberFormat("zh-CN");

export function projectHistoryBudgetDescription({ kind, value, limit }: ProjectHistoryBudgetItem): string {
  const label = { blockRows: "初始与编辑方块记录", steps: "历史步数", historyBytes: "history.json 的 UTF-8 字节数" }[kind];
  return `${label} ${numberFormat.format(value)}（上限 ${numberFormat.format(limit)}）`;
}

export class ProjectHistoryBudgetError extends RangeError {
  readonly exceeded: ProjectHistoryBudgetItem[];
  readonly mode: "full" | "current";

  constructor(exceeded: ProjectHistoryBudgetItem[], mode: "full" | "current") {
    const subject = mode === "current" ? "当前建筑本身超过工程包容量，无法仅导出当前建筑" : "完整历史超过工程包容量";
    super(`${subject}。${exceeded.map(projectHistoryBudgetDescription).join("；")}。`);
    this.name = "ProjectHistoryBudgetError";
    this.exceeded = exceeded;
    this.mode = mode;
  }
}

type Block = SceneHistorySnapshot["base"][number];

function* blockJson(row: Block): Generator<string> {
  // Project onto the wire schema before measuring. Keep even large entities in
  // small groups of JSON numbers, so preflight never builds the entry in memory.
  const block = rowFields(row);
  const { entity } = row;
  if (entity === undefined) {
    yield block;
    return;
  }
  if (!Array.isArray(entity)) throw new TypeError("工程包中的方块实体数据无效。");
  yield block.slice(0, -1) + ',"entity":[';
  const groupSize = 4096;
  for (let start = 0; start < entity.length; start += groupSize) {
    const group = JSON.stringify(entity.slice(start, start + groupSize));
    yield (start ? "," : "") + group.slice(1, -1);
  }
  yield "]}";
}

function* arrayJson<T>(rows: readonly T[], rowJson: (row: T) => Iterable<string>): Generator<string> {
  if (!Array.isArray(rows)) throw new TypeError("工程包中的场景历史无效。");
  yield "[";
  for (let index = 0; index < rows.length; index++) {
    if (index) yield ",";
    yield* rowJson(rows[index]);
  }
  yield "]";
}

function* historyJson(snapshot: SceneHistorySnapshot, normalized: boolean): Generator<string> {
  const { formatVersion, cursor, revision, base, edits, baseParts, partEdits, entryMeta } = snapshot;
  yield JSON.stringify({ formatVersion, cursor, revision }).slice(0, -1) + ',"base":';
  yield* arrayJson(base, blockJson);
  yield ',"edits":';
  yield* arrayJson(edits, edit => arrayJson(edit, blockJson));
  const partJson = (part: Parameters<typeof readPartChange>[0]) => [JSON.stringify(normalized ? part : readPartChange(part))];
  if (baseParts !== undefined) {
    yield ',"baseParts":';
    yield* arrayJson(baseParts, partJson);
  }
  if (partEdits !== undefined) {
    yield ',"partEdits":';
    yield* arrayJson(partEdits, function* ({ at, changes }) {
      yield JSON.stringify({ at }).slice(0, -1) + ',"changes":';
      yield* arrayJson(changes, partJson);
      yield "}";
    });
  }
  if (entryMeta !== undefined) {
    yield ',"entryMeta":';
    yield* arrayJson(entryMeta, ({ at, meta }) => [JSON.stringify({ at, meta: normalized ? meta : readHistoryEntryMeta(meta) })]);
  }
  yield "}";
}

const encoder = new TextEncoder();

export function measureProjectHistory(snapshot: SceneHistorySnapshot) {
  if (!snapshot || !Array.isArray(snapshot.base) || !Array.isArray(snapshot.edits)) {
    throw new TypeError("工程包中的场景历史无效。");
  }
  let blockRows = snapshot.base.length;
  for (const edit of snapshot.edits) {
    if (!Array.isArray(edit)) throw new TypeError("工程包中的场景历史无效。");
    blockRows += edit.length;
  }
  const scratch = new Uint8Array(32 * 1024);
  let historyBytes = 0;
  for (const chunk of historyJson(snapshot, false)) {
    const { read, written } = encoder.encodeInto(chunk, scratch);
    historyBytes += read === chunk.length ? written : encoder.encode(chunk).byteLength;
  }
  const exceeded: ProjectHistoryBudgetItem[] = [
    { kind: "blockRows", value: blockRows, limit: maxHistoryBlockRows },
    { kind: "steps", value: snapshot.edits.length, limit: maxHistorySteps },
    { kind: "historyBytes", value: historyBytes, limit: entryLimits["history.json"] },
  ];
  return { historyBytes, exceeded: exceeded.filter(({ value, limit }) => value > limit) };
}

export function encodeHistoryEntry(snapshot: SceneHistorySnapshot, byteLength: number, inspectChunk: (chunk: string) => void): Uint8Array {
  const buffer = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of historyJson(snapshot, true)) {
    inspectChunk(chunk);
    const { read, written } = encoder.encodeInto(chunk, buffer.subarray(offset));
    if (read !== chunk.length) throw new RangeError("工程包条目 history.json 的大小超出限制。");
    offset += written;
  }
  if (offset !== byteLength) throw new TypeError("工程包条目 history.json 的大小与预检不一致。");
  return buffer;
}

function blocksAtCursor(snapshot: SceneHistorySnapshot) {
  if (snapshot.cursor === 0) return snapshot.base;
  const blocks = new Map<string, Block>();
  for (const block of snapshot.base) blocks.set(coordinateKey(block), block);
  for (let at = 0; at < snapshot.cursor; at++) for (const block of snapshot.edits[at]) {
    const key = coordinateKey(block);
    if (block.state === AIR) blocks.delete(key);
    else blocks.set(key, block);
  }
  return [...blocks.values()];
}

/** Projects the saved current cursor using the immutable v1 rows, without replaying or copying redo. */
export function projectAtCurrentCursor(project: PortableProject): PortableProject {
  const { snapshot } = project;
  const base = blocksAtCursor(snapshot);
  const parts = new Map<string, ScenePart>();
  for (const part of snapshot.baseParts ?? []) parts.set(part.id, part);
  for (const { at, changes } of snapshot.partEdits ?? []) {
    if (at >= snapshot.cursor) break;
    for (const change of changes) {
      if ("removed" in change) parts.delete(change.id);
      else parts.set(change.id, change);
    }
  }
  let baseWorkflow = snapshot.baseWorkflow;
  for (const { at, state } of snapshot.workflowEdits ?? []) {
    if (at >= snapshot.cursor) break;
    baseWorkflow = state;
  }

  // The current portable recipe needs an entry marker in v1. A new metadata-only
  // checkpoint carries the recipe link without its old edit or session receipt.
  let recipeMarker: string | undefined;
  let recipePosition = -1;
  for (const { at, meta } of snapshot.entryMeta ?? []) {
    if (at > recipePosition && at < snapshot.cursor && meta.marker?.startsWith("program-")) {
      recipeMarker = meta.marker;
      recipePosition = at;
    }
  }
  const recipe = project.recipes?.find(({ marker }) => marker === recipeMarker);
  return { ...project, recipes: recipe ? [{ marker: recipe.marker, recipe: recipe.recipe }] : undefined, snapshot: {
    formatVersion: 1,
    base,
    ...(parts.size && { baseParts: [...parts.values()] }),
    ...(baseWorkflow && { baseWorkflow }),
    ...(recipe && { entryMeta: [{ at: 0, meta: { marker: recipe.marker } }] }),
    edits: recipe ? [[]] : [],
    cursor: recipe ? 1 : 0,
    revision: recipe ? 1 : 0,
  } };
}
