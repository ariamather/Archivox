import type { PreparedHistoryMove, SceneBlock, SceneHistory, SceneHistorySnapshot } from "./index.ts";
import type { ColdHistoryHead } from "./historyCold.ts";
import { clonePart, type PartChange, type Position, type ScenePart } from "./parts.ts";
import { sameSceneHead, type SceneQueryRevision } from "./renderProtocol.ts";
import type { PageReplacement, ScenePageRoot } from "./scenePageRoot.ts";
import type { SerializedSceneBlock } from "./sceneValues.ts";
import type { WorkflowSceneState } from "./workflow.ts";
import { exportHistoryEdit, exportWorkflowState, movePatch, prepareStep, readHistoryEntryMeta, titleAtVersion, titleMetadata,
  type DeepReadonly, type HistoryMetadata, type HistoryStep } from "./historySteps.ts";
import { assertHistoryVersion, captureHistoryRoot, followHistory, historyPath, prepareRootMove, type HistoryPoint } from "./historyReplay.ts";

export { readHistoryEntryMeta, titleMetadata } from "./historySteps.ts";
export { AIR, coordinateKey, copyBlock, encodeBlock, isInteger, isRecord, positionOf, readBlock, sameEntity, sortedBlocks,
  type SerializedSceneBlock } from "./sceneValues.ts";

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

/** Internal compatibility readers used by the legacy capacity projection. */
export const sceneHistoryAccess = Symbol("sceneHistoryAccess");

export interface HistoryEdit {
  readonly blocks: { values(): Iterable<{ before: SceneBlock | undefined; after: SceneBlock | undefined }> };
  readonly parts: ReadonlyMap<string, { before: ScenePart | undefined; after: ScenePart | undefined }>;
  readonly meta?: HistoryEntryMeta;
  readonly workflow?: { before: WorkflowSceneState; after: WorkflowSceneState };
  snapshot(): SceneEditSnapshot;
}

export function exportEdit(edit: HistoryEdit): SceneEditSnapshot { return edit.snapshot(); }

const legacyEdits = new WeakMap<HistoryStep, HistoryEdit>();

export function legacyHistoryEdit(step: HistoryStep): HistoryEdit {
  const known = legacyEdits.get(step);
  if (known) return known;
  const edit = Object.freeze({
    blocks: Object.freeze({ values: () => step.blocks() }),
    snapshot: () => exportHistoryEdit(step),
    get parts() { return new Map(step.metadata.parts.map(({ id, before, after }) => [id, { before, after }])); },
    get meta() { return step.metadata.entry; },
    get workflow() {
      const delta = step.metadata.workflow;
      return delta && { before: exportWorkflowState(delta.before), after: exportWorkflowState(delta.after) };
    },
  });
  legacyEdits.set(step, edit);
  return edit;
}

export class SceneOverlayConflictError extends Error {
  constructor() { super("Confirmed scene history changed while drafts were pending"); }
}

type PendingStep = {
  patch: ScenePatch;
  point: HistoryPoint;
  pages: readonly PageReplacement[];
  append?: PendingSceneAppend;
  move?: PreparedHistoryMove;
  moveBefore?: HistoryPoint;
};

export interface PendingSceneAppend {
  readonly patch: Extract<ScenePatch, { kind: "append" }>;
  readonly step: HistoryStep;
  readonly afterRoot: ScenePageRoot;
  readonly before: HistoryPoint;
}

export type PendingSceneChange =
  | Readonly<{ kind: "append"; draft: PendingSceneAppend; after: HistoryPoint }>
  | Readonly<{ kind: "move"; patch: Extract<ScenePatch, { kind: "move" }>; prepared?: PreparedHistoryMove;
    before: HistoryPoint; after: HistoryPoint }>;

/** A FIFO draft over the confirmed history. Pending transitions share immutable pages. */
export class SceneOverlay {
  readonly #history: SceneHistory;
  readonly #source: ReturnType<SceneHistory[typeof sceneHistoryAccess]>;
  readonly #pending = new Map<number, PendingStep>();
  readonly #edits = new Map<number, HistoryStep>();
  #point: HistoryPoint;
  #head: SceneHead;
  #confirmedRevision: number;
  #checking?: { pending?: PendingStep };

  constructor(history: SceneHistory) {
    this.#history = history;
    this.#source = history[sceneHistoryAccess]();
    this.#point = this.#source.point();
    this.#head = history.head;
    this.#confirmedRevision = this.#head.revision;
  }

  get pendingCount(): number { return this.#pending.size; }
  get nextPending(): ScenePatch | undefined { return this.#pending.get(this.#confirmedRevision + 1)?.patch; }
  belongsTo(history: SceneHistory): boolean { return this.#history === history; }

  /** Reads the exact queue head when preparing its durable append. */
  capturePendingAppend(patch: ScenePatch): PendingSceneAppend {
    this.#checkCurrent();
    const append = this.#pending.get(this.#confirmedRevision + 1)?.append;
    if (!append || append.patch !== patch) throw new RangeError("Append patch is not the next pending scene draft");
    return append;
  }

  /** Check one exact staged change before it becomes visible on the overlay. */
  stageChecked(stage: () => ScenePatch | undefined, check: (change: PendingSceneChange) => void): ScenePatch | undefined {
    this.#checkCurrent();
    if (this.#checking) throw new RangeError("A scene draft is already being checked");
    const checking: { pending?: PendingStep } = {};
    this.#checking = checking;
    try {
      const patch = stage(), pending = checking.pending;
      if (!patch && !pending) return;
      if (!pending || pending.patch !== patch) throw new RangeError("Expected one staged scene draft");
      const { append, move, moveBefore } = pending;
      const point = Object.freeze(pending.point);
      if (append) check(Object.freeze({ kind: "append", draft: append, after: point }));
      else if (patch.kind === "move" && moveBefore) {
        check(Object.freeze({ kind: "move", patch, prepared: move, before: moveBefore, after: point }));
      } else throw new RangeError("Scene draft is missing its original point");
      this.#checkCurrent();
      if (!sameSceneHead(this.#head, patch.from)) throw new SceneOverlayConflictError();
      this.#checking = undefined;
      return this.#stage(pending);
    } finally {
      this.#checking = undefined;
    }
  }
  get head(): SceneHead { this.#checkCurrent(); return this.#head; }
  get version(): number { return this.head.cursor; }
  get latestVersion(): number { return this.head.latestVersion; }
  get revision(): number { return this.head.revision; }
  get blockRevision(): number { return this.head.blockRevision; }
  get canUndo(): boolean { return this.version > 0; }
  get canRedo(): boolean { return this.version < this.latestVersion; }
  get blockCount(): number { this.#checkCurrent(); return this.#point.root.blockCount; }

  capture(token: SceneQueryRevision): ScenePageRoot {
    this.#checkCurrent();
    return captureHistoryRoot(this.#point.root, token);
  }

  blockAt(position: Position): SceneBlock | undefined {
    this.#checkCurrent();
    return this.#point.root.getBlock(position);
  }

  forEachBlock(visit: (block: SceneBlock) => void): void {
    this.#checkCurrent();
    this.#point.root.forEachBlock(visit);
  }

  blocks(): SceneBlock[] {
    const blocks: SceneBlock[] = [];
    this.forEachBlock(block => blocks.push(block));
    return blocks.sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z);
  }

  partAt(id: string): ScenePart | undefined {
    this.#checkCurrent();
    const part = this.#point.metadata.parts.get(id);
    return part && clonePart(part);
  }

  parts(): ScenePart[] {
    this.#checkCurrent();
    return historyParts(this.#point.metadata);
  }

  workflowState(): WorkflowSceneState {
    this.#checkCurrent();
    return exportWorkflowState(this.#point.metadata.workflow);
  }

  entryMeta(version: number): HistoryEntryMeta | undefined {
    assertHistoryVersion(version, this.latestVersion);
    if (this.#history.isColdBacked && version === this.#head.cursor) {
      const entry = this.#point.metadata.entry;
      return entry && readHistoryEntryMeta(entry);
    }
    const meta = version ? this.#stepAt(version).metadata.entry : undefined;
    return meta && readHistoryEntryMeta(meta);
  }

  titleAtVersion(title: string, target: number): string {
    assertHistoryVersion(target, this.latestVersion);
    return titleAtVersion(title, this.#head.cursor, target, this.#stepAt);
  }

  exportSnapshot(): SceneHistorySnapshot {
    return this.#source.exportSnapshot(this.head, this.#stepAt);
  }

  stageEdit(input: ScenePatchInput): ScenePatch | undefined {
    this.#checkCurrent();
    const prepared = prepareStep(this.#point.root, this.#head, input, this.#source.stepContext(this.#point));
    if (!prepared) return;
    const { patch, step, to, afterRoot, state } = prepared;
    const append = Object.freeze({ patch, step, afterRoot, before: this.#point });
    const point = Object.freeze({ id: step.id, version: to.cursor, root: afterRoot, metadata: state });
    return this.#stageAppend({ patch, point, append, pages: [] }, append);
  }

  /** Restages the trial overlay's exact append against the same history, draft head and root. */
  stagePreparedEdit(patch: ScenePatch, trial: SceneOverlay): ScenePatch {
    this.#checkCurrent();
    trial.#checkCurrent();
    const pending = trial.#pending.get(patch.to.revision), append = pending?.append;
    if (trial.#history !== this.#history || !pending || append?.patch !== patch || append.before.root !== this.#point.root ||
        append.before.id !== this.#point.id || !sameSceneHead(patch.from, this.#head)) throw new SceneOverlayConflictError();
    return this.#stageAppend(pending, append);
  }

  /** Adopt the detached move draft only while its source point and replay are still current. */
  stagePreparedMove(patch: ScenePatch, trial: SceneOverlay): ScenePatch {
    this.#checkCurrent();
    trial.#checkCurrent();
    const pending = trial.#pending.get(patch.to.revision);
    if (patch.kind !== "move" || trial.#history !== this.#history || pending?.patch !== patch ||
        pending.moveBefore !== this.#point || !sameSceneHead(patch.from, this.#head) ||
        pending.move && !this.#source.acceptsMove(pending.move, patch.to.cursor)) throw new SceneOverlayConflictError();
    return this.#stage(pending);
  }

  #stageAppend(pending: PendingStep, { step, patch }: PendingSceneAppend): ScenePatch {
    this.#source.checkDraftAppend(step, this.#stepAt);
    return this.#stage(pending);
  }

  stageRetitle(before: string, after: string, meta?: Omit<HistoryEntryMeta, "title">): ScenePatch | undefined {
    if (before === after) return;
    return this.stageEdit({ meta: titleMetadata(before, after, meta) });
  }

  /** A cold result can only stage against the head captured before the asynchronous request. */
  stageMove(version: number, prepared?: PreparedHistoryMove): ScenePatch | undefined {
    assertHistoryVersion(version, this.latestVersion);
    if (prepared && (this.pendingCount || !this.#source.acceptsMove(prepared, version))) throw new SceneOverlayConflictError();
    if (version === this.#head.cursor) return;
    if (this.#history.isColdBacked) {
      if (!prepared) throw new RangeError("Cold history moves require an authenticated replay");
      return this.#stage({ ...this.#source.coldMove(this.#point, this.#head, prepared), move: prepared, moveBefore: this.#point });
    }
    const path = Array.from(historyPath(this.#head.cursor, version, this.#stepAt));
    const target = prepared ? prepared.point : this.pendingCount ? followHistory(this.#point, version, this.#stepAt) : this.#source.resolve(version);
    const moved = prepareRootMove(this.#point, this.#head, target, path);
    return this.#stage({ patch: movePatch(this.#head, moved.head, path, this.#point.metadata, moved.point.metadata),
      point: moved.point, pages: moved.pages, move: prepared, moveBefore: this.#point });
  }

  /** Confirms the oldest draft after its matching durable write or receipt. */
  confirm(patch: ScenePatch, binding?: ColdHistoryHead): void {
    this.#checkCurrent();
    const key = this.#confirmedRevision + 1;
    const pending = this.#pending.get(key);
    if (!pending || pending.patch !== patch) throw new RangeError("Scene drafts must be confirmed in queue order");
    const step = pending.append?.step;
    this.#source.commit(pending.point, patch.to, pending.pages, step, pending.move, binding);
    this.#confirmedRevision = patch.to.revision;
    this.#pending.delete(key);
    if (step && this.#edits.get(patch.to.cursor) === step) this.#edits.delete(patch.to.cursor);
    if (!this.#pending.size) this.discard();
  }

  /** Drops all unconfirmed drafts and reattaches the preview to the confirmed head. */
  discard(): void {
    this.#pending.clear();
    this.#edits.clear();
    this.#point = this.#source.point();
    this.#head = this.#history.head;
    this.#confirmedRevision = this.#head.revision;
  }

  #stepAt = (version: number): HistoryStep => this.#edits.get(version) ?? this.#source.stepAt(version);

  #checkCurrent(): void {
    if (this.#confirmedRevision === this.#history.revision) return;
    if (this.#pending.size) throw new SceneOverlayConflictError();
    this.discard();
  }

  #stage(pending: PendingStep): ScenePatch {
    const { patch, point } = pending;
    if (this.#checking) {
      if (this.#checking.pending) throw new RangeError("Expected one staged scene draft");
      this.#checking.pending = pending;
      return patch;
    }
    if (pending.append) {
      if (this.#head.cursor < this.#head.latestVersion) {
        for (const version of this.#edits.keys()) if (version > this.#head.cursor) this.#edits.delete(version);
      }
      this.#edits.set(patch.to.cursor, pending.append.step);
    }
    this.#pending.set(patch.to.revision, pending);
    this.#head = patch.to;
    this.#point = Object.freeze(point);
    return patch;
  }
}

export function historyParts(metadata: HistoryMetadata) {
  return Array.from(metadata.parts.values(), clonePart).sort((a, b) => a.id.localeCompare(b.id));
}
