import type { SceneBlock, SceneHistory, SceneHistorySnapshot } from "./index.ts";
import { clonePart, readPartChange, samePart, type PartChange, type Position, type ScenePart } from "./parts.ts";
import type { WorkflowSceneState } from "./workflow.ts";
import { checkGuideParents } from "./workflowPlanning.ts";
import { sameWorkflowValue, validateWorkflowSceneState } from "./workflowScene.ts";

export interface SerializedSceneBlock extends Omit<SceneBlock, "entity"> {
  entity?: number[];
}

export interface HistoryEntryMeta {
  id?: string;
  label?: string;
  author?: "agent" | "user";
  time?: number;
  marker?: string;
  title?: { before: string; after: string };
}

/** One immutable storage node's payload, in v1 snapshot encoding. */
export interface SceneEditSnapshot {
  blocks: SerializedSceneBlock[];
  partChanges?: PartChange[];
  meta?: HistoryEntryMeta;
  workflow?: WorkflowSceneState;
}

export interface SceneHead {
  readonly cursor: number;
  readonly latestVersion: number;
  readonly revision: number;
  readonly blockRevision: number;
}

export interface ScenePatchInput {
  blocks?: readonly SceneBlock[];
  partChanges?: readonly PartChange[];
  meta?: HistoryEntryMeta;
  workflow?: WorkflowSceneState;
}

type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;
type Delta<T> = { before: T; after: T };

/** A transition against a particular draft head. Missing block values represent air. */
export type ScenePatch = DeepReadonly<{
  from: SceneHead;
  to: SceneHead;
  cells: (Delta<SerializedSceneBlock | undefined> & { position: Position })[];
  parts: (Delta<ScenePart | undefined> & { id: string })[];
  workflow?: Delta<WorkflowSceneState>;
} & ({ kind: "append"; at: number; edit: SceneEditSnapshot } | { kind: "move" })>;

/** Copies the storage payload for an append. Cursor moves only write a head. */
export function exportPatchEdit(patch: Extract<ScenePatch, { kind: "append" }>): SceneEditSnapshot;
export function exportPatchEdit(patch: ScenePatch): SceneEditSnapshot | undefined;
export function exportPatchEdit(patch: ScenePatch): SceneEditSnapshot | undefined {
  return patch.kind === "append" ? structuredClone(patch.edit) as SceneEditSnapshot : undefined;
}

export const AIR = "minecraft:air";
const blockStatePattern = /^[a-z0-9_.-]+:[a-z0-9_./-]+(?:\[[^=[\],\s]+=[^=[\],\s]+(?:,[^=[\],\s]+=[^=[\],\s]+)*\])?$/u;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

export function readHistoryEntryMeta(input: unknown): HistoryEntryMeta {
  if (!isRecord(input)) throw new TypeError("Invalid history entry metadata");
  const result: HistoryEntryMeta = {};
  for (const key of ["id", "label", "marker"] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !value.trim() || value.length > (key === "label" ? 1024 : 256)) throw new TypeError("Invalid history " + key);
    result[key] = value;
  }
  if (input.author !== undefined) {
    if (input.author !== "agent" && input.author !== "user") throw new TypeError("Invalid history author");
    result.author = input.author;
  }
  if (input.time !== undefined) {
    if (!isInteger(input.time) || input.time < 0) throw new TypeError("Invalid history time");
    result.time = input.time;
  }
  if (input.title !== undefined) {
    if (!isRecord(input.title)) throw new TypeError("Invalid history title");
    const { before, after } = input.title;
    if (typeof before !== "string" || typeof after !== "string" || !before.trim() || !after.trim() ||
        Math.max(before.length, after.length) > 1024 || before === after) throw new TypeError("Invalid history title change");
    result.title = { before, after };
  }
  return result;
}

export function titleMetadata(before: string, after: string, metadata?: Omit<HistoryEntryMeta, "title">): HistoryEntryMeta {
  return { ...metadata, title: { before, after } };
}

export function readBlock(value: unknown): SceneBlock {
  if (!isRecord(value)) throw new TypeError("Expected a scene block");
  const { x, y, z, state, entity } = value;
  if (!isInteger(x) || !isInteger(y) || !isInteger(z)) throw new RangeError("Scene coordinates must be safe integers");
  if (typeof state !== "string" || blockStatePattern.exec(state)?.[0] !== state) throw new TypeError("Expected a namespaced block state");
  if (entity !== undefined && !(entity instanceof Uint8Array)) throw new TypeError("Block entity must be Uint8Array NBT bytes");

  // Normalize negative zero to the same coordinate that JSON stores.
  const block: SceneBlock = { x: x + 0, y: y + 0, z: z + 0, state };
  if (entity !== undefined && state !== AIR) block.entity = new Uint8Array(entity);
  return block;
}

export function copyBlock({ entity, ...block }: SceneBlock): SceneBlock {
  return entity === undefined ? block : { ...block, entity: new Uint8Array(entity) };
}

export function coordinateKey({ x, y, z }: Position): string {
  return `${x},${y},${z}`;
}

export function sameEntity(oldEntity?: Uint8Array, newEntity?: Uint8Array): boolean {
  if (oldEntity === newEntity) return true;
  return oldEntity !== undefined && newEntity !== undefined && oldEntity.length === newEntity.length &&
    oldEntity.every((byte, index) => byte === newEntity[index]);
}

function sameBlock(before?: SceneBlock, after?: SceneBlock): boolean {
  return before === after || (before?.state === after?.state && sameEntity(before?.entity, after?.entity));
}

export function sortedBlocks(blocks: Iterable<SceneBlock>): SceneBlock[] {
  return Array.from(blocks, copyBlock).sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z);
}

export function encodeBlock({ entity, ...block }: SceneBlock): SerializedSceneBlock {
  return entity === undefined ? block : { ...block, entity: Array.from(entity) };
}

type GuideParent = string | undefined;
export type HistoryEffects = {
  blocks: Map<string, Delta<SceneBlock | undefined>>;
  parts: Map<string, Delta<ScenePart | undefined>>;
  workflow?: Delta<WorkflowSceneState>;
  /** Null removes a registry entry. Undefined is the parent of a root guide. */
  guideParents: Map<string, GuideParent | null>;
};
export type HistoryEdit = HistoryEffects & { meta?: HistoryEntryMeta; added: number; removed: number };

export interface HistoryView {
  block(key: string): SceneBlock | undefined;
  part(id: string): ScenePart | undefined;
  workflow(): WorkflowSceneState;
  guideParent(id: string): GuideParent | null;
}

/** Internal access to the owned scene. Public readers always return independent data. */
export const sceneHistoryAccess = Symbol("sceneHistoryAccess");

export function prepareEdit(view: HistoryView, head: SceneHead, changes: readonly SceneBlock[],
  partChanges: readonly PartChange[], metadata?: HistoryEntryMeta, state?: WorkflowSceneState): HistoryEdit | undefined {
  let workflow: HistoryEffects["workflow"];
  const guideParents = new Map<string, GuideParent | null>();
  if (state && !sameWorkflowValue(view.workflow(), state)) {
    const prior = new Map<string, GuideParent>();
    for (const { guideId, parentId } of state.guides) {
      const parent = view.guideParent(guideId);
      if (parent === null) guideParents.set(guideId, parentId);
      else prior.set(guideId, parent);
    }
    checkGuideParents(prior, state.guides);
    workflow = { before: view.workflow(), after: state };
  }

  let meta = metadata && readHistoryEntryMeta(metadata);
  const pending = new Map<string, SceneBlock | undefined>();
  for (const value of changes) {
    const block = readBlock(value);
    pending.set(coordinateKey(block), block.state === AIR ? undefined : block);
  }
  const blocks: HistoryEffects["blocks"] = new Map();
  let added = 0;
  let removed = 0;
  for (const [key, after] of pending) {
    const before = view.block(key);
    if (sameBlock(before, after)) continue;
    blocks.set(key, { before, after });
    if (!before) added++;
    if (!after) removed++;
  }

  const pendingParts = new Map<string, ScenePart | undefined>();
  for (const value of partChanges) {
    const change = readPartChange(value);
    pendingParts.set(change.id, "removed" in change ? undefined : change);
  }
  const parts: HistoryEffects["parts"] = new Map();
  for (const [id, after] of pendingParts) {
    const before = view.part(id);
    if (!samePart(before, after)) parts.set(id, { before, after });
  }
  if (!blocks.size && !parts.size && !workflow && !meta?.marker && !meta?.title) return;

  // A branched edit must never reuse the change ID of the discarded redo entry.
  if (!meta?.id && head.revision !== head.cursor) meta = { ...meta, id: "change-" + (head.revision + 1) };
  return { blocks, parts, workflow, guideParents, meta, added, removed };
}

function composeChanges<T>(target: Map<string, Delta<T>>, source: Map<string, Delta<T>>, forward: boolean) {
  for (const [key, delta] of source) {
    const first = target.get(key);
    const before = first ? first.before : forward ? delta.before : delta.after;
    target.set(key, { before, after: forward ? delta.after : delta.before });
  }
}

export function prepareMove(from: number, to: number, editAt: (version: number) => HistoryEdit): HistoryEffects {
  const effects: HistoryEffects = { blocks: new Map(), parts: new Map(), guideParents: new Map() };
  const forward = from < to;
  const step = forward ? 1 : -1;
  for (let cursor = from; cursor !== to; cursor += step) {
    const edit = editAt(forward ? cursor + 1 : cursor);
    composeChanges(effects.blocks, edit.blocks, forward);
    composeChanges(effects.parts, edit.parts, forward);
    if (edit.workflow) {
      const { before, after } = edit.workflow;
      effects.workflow = { before: effects.workflow?.before ?? (forward ? before : after), after: forward ? after : before };
    }
    for (const [id, parent] of edit.guideParents) effects.guideParents.set(id, forward ? parent : null);
  }
  for (const [key, { before, after }] of effects.blocks) if (sameBlock(before, after)) effects.blocks.delete(key);
  for (const [id, { before, after }] of effects.parts) if (samePart(before, after)) effects.parts.delete(id);
  if (effects.workflow && sameWorkflowValue(effects.workflow.before, effects.workflow.after)) delete effects.workflow;
  return effects;
}

export function positionOf({ x, y, z }: Position): Position {
  return { x, y, z };
}

export function exportEdit(edit: HistoryEdit): SceneEditSnapshot {
  return {
    blocks: Array.from(edit.blocks.values(), ({ before, after }) => after ? encodeBlock(after) : { ...positionOf(before!), state: AIR }),
    ...(edit.parts.size ? { partChanges: Array.from(edit.parts, ([id, { after }]): PartChange => after ? clonePart(after) : { id, removed: true }) } : {}),
    ...(edit.meta ? { meta: readHistoryEntryMeta(edit.meta) } : {}),
    ...(edit.workflow ? { workflow: structuredClone(edit.workflow.after) } : {}),
  };
}

export function titleAtVersion(title: string, from: number, to: number, editAt: (version: number) => HistoryEdit): string {
  if (to < from) {
    for (let version = from; version > to; version--) title = editAt(version).meta?.title?.before ?? title;
  } else {
    for (let version = from + 1; version <= to; version++) title = editAt(version).meta?.title?.after ?? title;
  }
  return title;
}

function freeze<T extends object>(value: T): DeepReadonly<T> {
  if (!Object.isFrozen(value)) {
    for (const child of Object.values(value)) if (child !== null && typeof child === "object") freeze(child);
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}

function makePatch(from: SceneHead, to: SceneHead, effects: HistoryEffects, edit?: HistoryEdit): ScenePatch {
  const changes = {
    from,
    to,
    cells: Array.from(effects.blocks.values(), ({ before, after }) => ({ position: positionOf((after ?? before)!),
      before: before && encodeBlock(before), after: after && encodeBlock(after) })),
    parts: Array.from(effects.parts, ([id, { before, after }]) => ({ id, before: before && clonePart(before), after: after && clonePart(after) })),
    ...(effects.workflow && { workflow: structuredClone(effects.workflow) }),
  };
  return edit ? freeze({ ...changes, kind: "append" as const, at: from.cursor, edit: exportEdit(edit) })
    : freeze({ ...changes, kind: "move" as const });
}

export class SceneOverlayConflictError extends Error {
  constructor() { super("Confirmed scene history changed while drafts were pending"); }
}

type PendingStep = { patch: ScenePatch; effects: HistoryEffects; edit?: HistoryEdit };

/** A sparse, FIFO draft over a single confirmed history. */
export class SceneOverlay {
  readonly #history: SceneHistory;
  readonly #source: ReturnType<SceneHistory[typeof sceneHistoryAccess]>;
  readonly #pending = new Map<number, PendingStep>();
  readonly #edits = new Map<number, HistoryEdit>();
  readonly #blocks = new Map<string, SceneBlock | undefined>();
  readonly #parts = new Map<string, ScenePart | undefined>();
  readonly #guideParents = new Map<string, GuideParent | null>();
  readonly #view: HistoryView = {
    block: key => this.#blocks.has(key) ? this.#blocks.get(key) : this.#source.block(key),
    part: id => this.#parts.has(id) ? this.#parts.get(id) : this.#source.part(id),
    workflow: () => this.#workflow ?? this.#source.workflow(),
    guideParent: id => this.#guideParents.has(id) ? this.#guideParents.get(id) : this.#source.guideParent(id),
  };
  #workflow?: WorkflowSceneState;
  #head: SceneHead;
  #confirmedRevision: number;
  #blockCount: number;

  constructor(history: SceneHistory) {
    this.#history = history;
    this.#source = history[sceneHistoryAccess]();
    this.#head = history.head;
    this.#confirmedRevision = this.#head.revision;
    this.#blockCount = history.blockCount;
  }

  get pendingCount(): number { return this.#pending.size; }
  get nextPending(): ScenePatch | undefined { return this.#pending.get(this.#confirmedRevision + 1)?.patch; }
  get head(): SceneHead { this.#checkCurrent(); return this.#head; }
  get version(): number { return this.head.cursor; }
  get latestVersion(): number { return this.head.latestVersion; }
  get revision(): number { return this.head.revision; }
  get blockRevision(): number { return this.head.blockRevision; }
  get canUndo(): boolean { return this.version > 0; }
  get canRedo(): boolean { return this.version < this.latestVersion; }
  get blockCount(): number { this.#checkCurrent(); return this.#blockCount; }

  blockAt(position: Position): SceneBlock | undefined {
    this.#checkCurrent();
    const block = this.#view.block(coordinateKey(position));
    return block && copyBlock(block);
  }

  /** Visits independent copies without sorting the scene. */
  forEachBlock(visit: (block: SceneBlock) => void): void {
    for (const block of this.#visibleBlocks()) visit(copyBlock(block));
  }

  blocks(): SceneBlock[] { return sortedBlocks(this.#visibleBlocks()); }

  partAt(id: string): ScenePart | undefined {
    this.#checkCurrent();
    const part = this.#view.part(id);
    return part && clonePart(part);
  }

  parts(): ScenePart[] {
    this.#checkCurrent();
    const parts = new Map(this.#source.parts());
    for (const [id, part] of this.#parts) {
      if (part) parts.set(id, part);
      else parts.delete(id);
    }
    return Array.from(parts.values(), clonePart).sort((a, b) => a.id.localeCompare(b.id));
  }

  workflowState(): WorkflowSceneState {
    this.#checkCurrent();
    return structuredClone(this.#view.workflow());
  }

  entryMeta(version: number): HistoryEntryMeta | undefined {
    this.#checkVersion(version);
    const meta = version ? this.#editAt(version).meta : undefined;
    return meta && readHistoryEntryMeta(meta);
  }

  titleAtVersion(title: string, target: number): string {
    this.#checkVersion(target);
    return titleAtVersion(title, this.#head.cursor, target, this.#editAt);
  }

  /** Materializes a portable v1 snapshot when explicitly requested, e.g. to save a copy of a draft. */
  exportSnapshot(): SceneHistorySnapshot { return this.#source.exportSnapshot(this.head, this.#editAt); }

  stageEdit({ blocks = [], partChanges = [], meta, workflow }: ScenePatchInput): ScenePatch | undefined {
    this.#checkCurrent();
    const state = workflow === undefined ? undefined : validateWorkflowSceneState(workflow);
    const edit = prepareEdit(this.#view, this.#head, blocks, partChanges, meta, state);
    if (!edit) return;
    const version = this.#head.cursor + 1;
    return this.#stage(edit, version, version, edit);
  }

  stageRetitle(before: string, after: string, meta?: Omit<HistoryEntryMeta, "title">): ScenePatch | undefined {
    if (before === after) return;
    return this.stageEdit({ meta: titleMetadata(before, after, meta) });
  }

  stageMove(version: number): ScenePatch | undefined {
    this.#checkVersion(version);
    if (version === this.#head.cursor) return;
    const effects = prepareMove(this.#head.cursor, version, this.#editAt);
    return this.#stage(effects, version, this.#head.latestVersion);
  }

  /** Confirms the oldest draft after its matching durable write or receipt. */
  confirm(patch: ScenePatch): void {
    this.#checkCurrent();
    const key = this.#confirmedRevision + 1;
    const step = this.#pending.get(key);
    if (!step || step.patch !== patch) throw new RangeError("Scene drafts must be confirmed in queue order");
    if (this.#pending.size > 1) this.#rebasePreview(step.effects);
    this.#source.commit(patch.to.cursor, step.effects, step.edit);
    this.#confirmedRevision = patch.to.revision;
    this.#pending.delete(key);
    if (!this.#pending.size) {
      this.discard();
      return;
    }

    if (step.edit && this.#edits.get(patch.to.cursor) === step.edit) this.#edits.delete(patch.to.cursor);
  }

  #rebasePreview(effects: HistoryEffects): void {
    // Read the preview before advancing its fallback so later drafts retain their visible values.
    for (const [key, { after }] of effects.blocks) {
      const preview = this.#view.block(key);
      if (sameBlock(preview, after)) this.#blocks.delete(key);
      else this.#blocks.set(key, preview);
    }
    for (const [id, { after }] of effects.parts) {
      const preview = this.#view.part(id);
      if (samePart(preview, after)) this.#parts.delete(id);
      else this.#parts.set(id, preview);
    }
    for (const [id, after] of effects.guideParents) {
      const preview = this.#view.guideParent(id);
      if (preview === after) this.#guideParents.delete(id);
      else this.#guideParents.set(id, preview);
    }
    if (effects.workflow) {
      const preview = this.#view.workflow();
      this.#workflow = sameWorkflowValue(preview, effects.workflow.after) ? undefined : preview;
    }
  }

  /** Drops every unconfirmed draft and reattaches the preview to the current confirmed head. */
  discard(): void {
    this.#pending.clear();
    this.#edits.clear();
    this.#blocks.clear();
    this.#parts.clear();
    this.#guideParents.clear();
    this.#workflow = undefined;
    this.#head = this.#history.head;
    this.#confirmedRevision = this.#head.revision;
    this.#blockCount = this.#history.blockCount;
  }

  #editAt = (version: number): HistoryEdit => this.#edits.get(version) ?? this.#source.editAt(version);

  #checkCurrent(): void {
    if (this.#confirmedRevision === this.#history.revision) return;
    if (this.#pending.size) throw new SceneOverlayConflictError();
    this.discard();
  }

  #checkVersion(version: number): void {
    if (!isInteger(version) || version < 0 || version > this.latestVersion) throw new RangeError("Version is outside the retained scene history");
  }

  *#visibleBlocks(): Iterable<SceneBlock> {
    this.#checkCurrent();
    for (const [key, block] of this.#source.blocks()) if (!this.#blocks.has(key)) yield block;
    for (const block of this.#blocks.values()) if (block) yield block;
  }

  #stage(effects: HistoryEffects, cursor: number, latestVersion: number, edit?: HistoryEdit): ScenePatch {
    const from = this.#head;
    if (from.revision === Number.MAX_SAFE_INTEGER) throw new RangeError("Scene revision limit reached");
    const to = { cursor, latestVersion, revision: from.revision + 1, blockRevision: from.blockRevision + Number(effects.blocks.size > 0) };
    const patch = makePatch(from, to, effects, edit);
    if (edit) {
      if (from.cursor < from.latestVersion) {
        for (const version of this.#edits.keys()) if (version > from.cursor) this.#edits.delete(version);
      }
      this.#edits.set(cursor, edit);
    }
    for (const [key, { before, after }] of effects.blocks) {
      this.#blocks.set(key, after);
      this.#blockCount += Number(Boolean(after)) - Number(Boolean(before));
    }
    for (const [id, { after }] of effects.parts) this.#parts.set(id, after);
    for (const [id, parent] of effects.guideParents) this.#guideParents.set(id, parent);
    if (effects.workflow) this.#workflow = effects.workflow.after;
    this.#pending.set(to.revision, { patch, effects, edit });
    this.#head = patch.to;
    return patch;
  }
}
