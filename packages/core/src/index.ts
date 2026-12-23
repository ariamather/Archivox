import { clonePart, readPartChange, type ScenePart, type PartChange, type Position } from "./parts.ts";
import { loftHistoryBudget, type LoftProfileBudget } from "./workflowGuideProfiles.ts";
import type { WorkflowSceneState } from "./workflow.ts";
import { historyParts, legacyHistoryEdit, sceneHistoryAccess, type HistoryEntryMeta, type SceneEditSnapshot,
  type SceneHead, type ScenePatchInput } from "./sceneOverlay.ts";
import { AIR, coordinateKey, encodeBlock, isInteger, isRecord, readBlock, type SerializedSceneBlock } from "./sceneValues.ts";
import { baseHistoryMetadata, exportHistoryEdit, exportWorkflowState, historyToken, prepareStep, readHistoryEntryMeta, stepChanges,
  titleAtVersion, titleMetadata, workflowStateRef, type HistoryMetadata, type HistoryStep, type StepContext, type WorkflowStateRef } from "./historySteps.ts";
import { assertHistoryVersion, captureHistoryRoot, coldReplayPlan, historyPath, HistoryStore, layerBlocks, pointFromColdReplay,
  pointFromReplay, prepareRootMove, replay, type HistoryPoint, type MovePlan, type ReplayResult, type ReplaySource } from "./historyReplay.ts";
import { checkColdConfirmation, checkColdHeadAdoption, checkColdMove, checkHistorySelection, orderedReplayPoint, ownColdHistoryHead, sameColdHistoryHead,
  type ColdHistoryEndpoint, type ColdHistoryHead, type ColdHistoryMoveBinding } from "./historyCold.ts";
import { prepareColdRootMove } from "./historyColdPatch.ts";
import { ScenePageRoot, type PageReplacement, type Stop } from "./scenePageRoot.ts";
import { SCENE_PAGE_VOLUME, scenePageCoords, scenePageKey, scenePageLocalIndex, type ScenePageKey,
  type SceneQueryRevision } from "./renderProtocol.ts";
export type { ScenePart, PartChange, PartBox, Position } from "./parts.ts";
export { SceneOverlay, SceneOverlayConflictError, exportPatchEdit, readHistoryEntryMeta,
  type HistoryEntryMeta, type PendingSceneAppend, type SceneEditSnapshot, type SceneHead, type ScenePatch, type ScenePatchInput,
  type SerializedSceneBlock } from "./sceneOverlay.ts";
export * from "./workflow.ts";
export * from "./workflowGraph.ts";
export * from "./workflowTemplates.ts";
export { projectRunToProtocol } from "./workflowProtocolProjection.ts";
export { workflowCurrentInstance } from "./workflowRunProjection.ts";
export * from "./workflowModules/index.ts";
export { applyWorkflowGuidePatch, createWorkflowPlot, validateMacroSpatialSpec, validateInteriorLayoutSpec,
  type WorkflowGuidePatch, type InteriorValidationContext } from "./workflowPlanning.ts";
export { shellLockPartIds, validatePartOwnership } from "./workflowOwnership.ts";
export { validateWorkflowSceneState } from "./workflowScene.ts";
export * from "./renderProtocol.ts";
export { ScenePageIndex, type ScenePageSource, type ScenePageMemoryUsage, type ScenePageUpdate } from "./scenePageIndex.ts";

export { ScenePageRoot, createCandidatePageRoot } from "./scenePageRoot.ts";
export { ScenePageDirectory } from "./scenePageDirectory.ts";

export interface SceneBlock {
  x: number;
  y: number;
  z: number;
  state: string;
  /** Opaque typed NBT bytes, owned independently of the caller. */
  entity?: Uint8Array;
}

export interface SceneHistorySnapshot {
  formatVersion: 1;
  cursor: number;
  revision: number;
  base: SerializedSceneBlock[];
  edits: SerializedSceneBlock[][];
  baseParts?: ScenePart[];
  partEdits?: { at: number; changes: PartChange[] }[];
  entryMeta?: { at: number; meta: HistoryEntryMeta }[];
  baseWorkflow?: WorkflowSceneState;
  workflowEdits?: { at: number; state: WorkflowSceneState }[];
}

export type SceneHistoryChange =
  | { kind: "block"; position: Position; before?: string; after?: string; entityChanged: boolean }
  | { kind: "part"; before?: ScenePart; after?: ScenePart };

function decodeBlocks(values: unknown): SceneBlock[] {
  if (!Array.isArray(values)) throw new TypeError("Expected an array of snapshot blocks");
  return Array.from(values, (value: unknown) => {
    if (!isRecord(value)) throw new TypeError("Expected a snapshot block");
    const { x, y, z, state, entity } = value;
    if (entity === undefined) return readBlock({ x, y, z, state });

    if (!Array.isArray(entity)) throw new TypeError("Expected an array of NBT bytes");
    const bytes = Uint8Array.from(entity, (byte: unknown) => {
      if (!isInteger(byte) || byte < 0 || byte > 255) {
        throw new RangeError("NBT bytes must be integers between 0 and 255");
      }
      return byte;
    });
    return readBlock({ x, y, z, state, entity: bytes });
  });
}


export { prepareStep, workflowOwnershipChunks, workflowStateIndex, workflowStepHashes, exportWorkflowState,
  type HistoryMetadata, type HistoryStep, type PreparedStep, type StepContext, type StepMeter, type StepPage,
  type WorkflowMetadata, type WorkflowPartRef, type WorkflowStateIndex, type WorkflowStateRef } from "./historySteps.ts";
export { replay, readLayer, replayWithGeometry, transferReplayGeometry, replayTransferredGeometry, transferReplayPage, ReplayPageReader,
  HistoryCapacityError, type ColdMovePlan, type HistoryPoint, type MovePlan, type ReplayResult, type ReplaySource, type ReplayGeometryFrame,
  type ReplayGeometryResult, type ReplayPageFrame } from "./historyReplay.ts";
export type { ColdHistoryEndpoint, ColdHistoryHead, ColdHistoryMoveBinding } from "./historyCold.ts";
export { coldMovePageKeys } from "./historyColdPatch.ts";
export type { PageReplacement, Stop } from "./scenePageRoot.ts";

export interface PreparedHistoryMove {
  readonly point: HistoryPoint;
}

type ColdHistorySelection = {
  point: HistoryPoint;
  head: SceneHead;
  binding: ColdHistoryHead;
  allocateStepId: () => string;
};

let nextHistoryId = 0;
type ColdPreparedMove = { head: ColdHistoryHead; target: ColdHistoryEndpoint; stop: Stop; draft?: ReturnType<typeof prepareColdRootMove> };
const preparedMoves = new WeakMap<PreparedHistoryMove, { owner: object; revision: number; stop?: Stop; cold?: ColdPreparedMove }>();

/** v1 preserves base insertion order, including removal followed by reinsertion. Keep only packed page/slot addresses. */
class LegacyBaseOrder {
  readonly #pageKeys: ScenePageKey[] = [];
  #codes: Uint32Array | Float64Array;

  constructor(length: number) { this.#codes = new Uint32Array(length); }

  read(blocks: readonly SceneBlock[], visit: (block: SceneBlock) => void) {
    const ids = new Map<ScenePageKey, number>();
    let i = 0;
    for (const value of blocks) {
      const block = readBlock(value);
      const key = scenePageKey(scenePageCoords(block.x, block.y, block.z));
      let page = ids.get(key);
      if (page === undefined) {
        page = ids.size;
        ids.set(key, page);
        this.#pageKeys.push(key);
      }
      const code = 2 * (page * SCENE_PAGE_VOLUME + scenePageLocalIndex(block.x, block.y, block.z));
      if (code >= 2 ** 32 && this.#codes instanceof Uint32Array) this.#codes = Float64Array.from(this.#codes);
      this.#codes[i++] = code + Number(block.state === AIR);
      visit(block);
    }
  }

  #netCodes() {
    const seen = new Set<number>();
    for (const code of this.#codes) {
      if (code % 2) seen.delete(code - 1);
      else seen.add(code);
    }
    return seen;
  }

  export(root: ScenePageRoot): SerializedSceneBlock[] {
    const codes = this.#codes.length === root.blockCount ? this.#codes : this.#netCodes();
    return Array.from(codes, code => {
      const slot = code / 2;
      return encodeBlock(root.page(this.#pageKeys[Math.floor(slot / SCENE_PAGE_VOLUME)])!.blockAt(slot % SCENE_PAGE_VOLUME)!);
    });
  }
}

export class SceneHistory {
  readonly #local?: { store: HistoryStore; baseOrder?: LegacyBaseOrder };
  readonly #allocateStepId?: () => string;
  #cold?: ColdHistoryHead;
  readonly #moveOwner = {};
  #point: HistoryPoint;
  #revision = 0;
  #blockRevision = 0;
  #nextStepId = 0;

  constructor(selection: ColdHistorySelection);
  constructor(blocks?: readonly SceneBlock[] | ScenePageRoot, parts?: readonly ScenePart[], workflow?: WorkflowSceneState,
    reserveHistory?: LoftProfileBudget, options?: { historyBytes?: number });
  constructor(blocks: readonly SceneBlock[] | ScenePageRoot | ColdHistorySelection = [],
    parts: readonly ScenePart[] = [], workflow?: WorkflowSceneState,
    reserveHistory?: LoftProfileBudget, { historyBytes }: { historyBytes?: number } = {}) {
    if ("point" in blocks) {
      const { point, head, binding, allocateStepId } = blocks;
      this.#cold = ownColdHistoryHead(binding);
      checkHistorySelection(point, head, this.#cold);
      if (typeof allocateStepId !== "function") throw new TypeError("Cold history requires a step identity allocator");
      this.#allocateStepId = allocateStepId;
      this.#point = Object.freeze({ ...point });
      this.#revision = head.revision;
      this.#blockRevision = head.blockRevision;
      return;
    }
    const lineage = "scene-" + (++nextHistoryId);
    const token = historyToken(lineage, { cursor: 0, latestVersion: 0, revision: 0, blockRevision: 0 });
    // A freshly decoded page root already owns its blocks. Only a legacy snapshot needs a flat base.
    const baseOrder = blocks instanceof ScenePageRoot ? undefined : new LegacyBaseOrder(blocks.length);
    const root = blocks instanceof ScenePageRoot ? captureHistoryRoot(blocks, token)
      : ScenePageRoot.from({ forEachBlock: visit => baseOrder!.read(blocks, visit) }, token);
    this.#point = Object.freeze({ id: lineage + ":0", version: 0, root, metadata: baseHistoryMetadata(parts, workflow, reserveHistory) });
    this.#local = { store: new HistoryStore(this.#point, historyBytes), baseOrder };
  }

  static fromHistoryPoint(point: HistoryPoint, head: SceneHead, binding: ColdHistoryHead, allocateStepId: () => string): SceneHistory {
    return new SceneHistory({ point, head, binding, allocateStepId });
  }

  get #store(): HistoryStore {
    if (!this.#local) throw new RangeError("This operation requires an authenticated cold history read");
    return this.#local.store;
  }

  /** Installs the receipt for a side write with the same selected scene and redo tail. */
  adoptColdHead(binding: ColdHistoryHead): void {
    if (!this.#cold) throw new RangeError("Scene history has no persisted branch binding");
    const head = ownColdHistoryHead(binding);
    checkColdHeadAdoption(this.#cold, head);
    if (!sameColdHistoryHead(this.#cold, head)) this.#cold = head;
  }

  get isColdBacked(): boolean { return this.#cold !== undefined; }
  get canUndo(): boolean { return this.version > 0; }
  get canRedo(): boolean { return this.version < this.latestVersion; }
  get blockCount(): number { return this.#point.root.blockCount; }
  get version(): number { return this.#point.version; }
  get latestVersion(): number { return this.#cold?.latestVersion ?? this.#store.latest; }
  get revision(): number { return this.#revision; }
  get blockRevision(): number { return this.#blockRevision; }

  get head(): SceneHead {
    return Object.freeze({ cursor: this.version, latestVersion: this.latestVersion, revision: this.revision,
      blockRevision: this.blockRevision });
  }

  capture(token: SceneQueryRevision): ScenePageRoot { return captureHistoryRoot(this.#point.root, token); }

  planMove(target: number): MovePlan {
    if (this.#cold && target === this.version) return Object.freeze({ kind: "same" });
    return this.#store.plan(target, this.#point);
  }

  replaySource(): ReplaySource { return this.#store.source(); }

  historyStats() {
    const store = this.#local?.store;
    return { hotRoots: store?.hotCount ?? 0, checkpoints: store?.checkpointCount ?? 0, retainedBytes: store?.retainedBytes ?? 0 };
  }

  /** Binds a request-local replay before awaiting the reader or Worker. The resulting draft has no I/O. */
  prepareColdMove(binding: ColdHistoryMoveBinding, source: ReplaySource, stop: Stop) {
    stop.throwIfAborted();
    const head = this.#cold;
    if (!head) throw new RangeError("Scene history has no persisted branch binding");
    checkColdMove(head, binding);
    const target = Object.freeze({ ...binding.to });
    if (target.version === head.cursor) return;
    const plan = coldReplayPlan(source, target, head, stop);
    return Object.freeze({ plan, finish: (result: ReplayResult, orderedMetadata?: HistoryMetadata) => {
      stop.throwIfAborted();
      if (this.#cold !== head) throw new RangeError("History changed while replay was pending");
      const point = pointFromColdReplay(result, plan, source, target.id, head.lineage, stop);
      if (plan.direction < 0 && !orderedMetadata) throw new RangeError("Reverse replay requires authenticated ordered metadata");
      const selected = orderedMetadata ? orderedReplayPoint(point, orderedMetadata, stop) : point;
      return this.#preparedMove(selected, head.revision, stop, { head, target, stop });
    } });
  }

  /** Pins the current revision across asynchronous reads. Call SceneOverlay.stageMove with the returned draft input. */
  async prepareMove(target: number, source: ReplaySource, stop: Stop): Promise<PreparedHistoryMove | undefined> {
    stop.throwIfAborted();
    const revision = this.revision;
    const plan = this.planMove(target);
    if (plan.kind === "same") return;
    if (plan.kind === "hot") return this.#preparedMove(this.#store.resolve(target, this.#point), revision, stop);
    const result = await replay(plan, source, stop);
    return this.prepareReplayMove(result, revision, stop);
  }

  /** Validates an already replayed result against this history and the original confirmed revision. */
  prepareReplayMove(result: ReplayResult, revision: number, stop?: Stop): PreparedHistoryMove {
    const point = pointFromReplay(result, result.target, this.#store.versionId, stop);
    return this.#preparedMove(point, revision, stop);
  }

  #preparedMove(point: HistoryPoint, revision: number, stop?: Stop, cold?: ColdPreparedMove) {
    stop?.throwIfAborted();
    if (revision !== this.revision) throw new RangeError("History changed while replay was pending");
    const move = Object.freeze({ point: Object.freeze(point) });
    preparedMoves.set(move, { owner: this.#moveOwner, revision, stop, cold });
    return move;
  }

  #acceptsMove(move: PreparedHistoryMove, target: number) {
    const binding = preparedMoves.get(move);
    binding?.stop?.throwIfAborted();
    if (binding?.owner !== this.#moveOwner || binding.revision !== this.revision || target !== move.point.version) return false;
    return this.#cold ? binding.cold?.head === this.#cold : this.#store.versionId(target) === move.point.id;
  }

  forEachBlock(visit: (block: SceneBlock) => void): void { this.#point.root.forEachBlock(visit); }

  /** Returns independent copies in X, Y, Z order. */
  blocks(): SceneBlock[] {
    const blocks: SceneBlock[] = [];
    this.forEachBlock(block => blocks.push(block));
    return blocks.sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z);
  }

  layerAtVersion(version: number, y: number): SceneBlock[] {
    assertHistoryVersion(version, this.latestVersion);
    if (!isInteger(y)) return [];
    const point = version === this.version ? this.#point : this.#store.resolve(version, this.#point, Math.floor(y / 16));
    return layerBlocks(point.root, y);
  }

  changeCounts(version: number) {
    assertHistoryVersion(version, this.latestVersion);
    const edit = this.#store.stepAt(version);
    const blocks = edit?.blockCount ?? 0, added = edit?.added ?? 0, removed = edit?.removed ?? 0;
    return { blocks, added, removed, changed: blocks - added - removed, parts: edit?.metadata.parts.length ?? 0 };
  }

  entryMeta(version: number): HistoryEntryMeta | undefined {
    assertHistoryVersion(version, this.latestVersion);
    if (version === 0) return;
    const entry = this.#cold && version === this.version ? this.#point.metadata.entry : this.#store.stepAt(version)?.metadata.entry;
    return entry && readHistoryEntryMeta(entry);
  }

  *changedPositions(version: number): Iterable<Position> {
    assertHistoryVersion(version, this.latestVersion);
    const edit = this.#store.stepAt(version);
    if (edit) for (let i = 0; i < edit.blockCount; i++) yield edit.positionAt(i);
  }

  titleAtVersion(title: string, target: number) {
    assertHistoryVersion(target, this.latestVersion);
    if (target === this.version) return title;
    return titleAtVersion(title, this.version, target, this.#store.stepAt);
  }

  changes(version: number, offset: number, limit: number): Iterable<SceneHistoryChange> {
    assertHistoryVersion(version, this.latestVersion);
    if (!isInteger(offset) || !isInteger(limit) || offset < 0 || limit < 0) throw new RangeError("Invalid edit page");
    return version ? stepChanges(this.#store.stepAt(version), offset, limit) : [];
  }

  changesAtVersion(version: number, offset: number, limit: number): SceneHistoryChange[] {
    return Array.from(this.changes(version, offset, limit));
  }

  blockAt(position: Position): SceneBlock | undefined { return this.#point.root.getBlock(position); }

  parts(): ScenePart[] { return historyParts(this.#point.metadata); }

  partAt(id: string): ScenePart | undefined {
    const part = this.#point.metadata.parts.get(id);
    return part && clonePart(part);
  }

  /** Returns an immutable, structurally shared reference for record writers. */
  workflowRef(): WorkflowStateRef { return this.#point.metadata.workflow; }

  workflowState(): WorkflowSceneState { return exportWorkflowState(this.workflowRef()); }

  applyWorkflow(blocks: readonly SceneBlock[], workflow: WorkflowSceneState, meta: HistoryEntryMeta): boolean {
    if (workflow === undefined) throw new TypeError("Invalid workflow");
    return this.#apply({ blocks, workflow, meta });
  }

  apply(blocks: readonly SceneBlock[], partChanges: readonly PartChange[] = [], meta?: HistoryEntryMeta): boolean {
    return this.#apply({ blocks, partChanges, meta });
  }

  retitle(before: string, after: string, metadata?: Omit<HistoryEntryMeta, "title">): boolean {
    return before !== after && this.apply([], [], titleMetadata(before, after, metadata));
  }

  #stepContext(point: HistoryPoint, validatedWorkflow?: WorkflowStateRef): StepContext {
    if (this.#allocateStepId) return { metadata: point.metadata, parentId: point.id, stepId: this.#allocateStepId(), validatedWorkflow };
    if (this.#nextStepId === Number.MAX_SAFE_INTEGER) throw new RangeError("Scene step ID limit reached");
    return { metadata: point.metadata, parentId: point.id, stepId: this.#point.root.token.projectId + ":" + (++this.#nextStepId),
      meter: this.#store.measureStep(point), validatedWorkflow };
  }

  #apply(input: ScenePatchInput, validatedWorkflow?: WorkflowStateRef): boolean {
    if (this.#cold) throw new RangeError("Cold history edits must be staged and confirmed with a receipt");
    const prepared = prepareStep(this.#point.root, this.head, input, this.#stepContext(this.#point, validatedWorkflow));
    if (!prepared) return false;
    const { step, to, afterRoot, state } = prepared;
    this.#commit({ id: step.id, version: to.cursor, root: afterRoot, metadata: state }, to, [], step);
    return true;
  }

  undo(): boolean { return this.canUndo && this.restoreVersion(this.version - 1); }
  redo(): boolean { return this.canRedo && this.restoreVersion(this.version + 1); }

  restoreVersion(version: number): boolean {
    assertHistoryVersion(version, this.latestVersion);
    if (this.version === version) return false;
    const target = this.#store.resolve(version, this.#point);
    const { head, point, pages } = prepareRootMove(this.#point, this.head, target, historyPath(this.version, version, this.#store.stepAt));
    this.#commit(point, head, pages);
    return true;
  }

  exportEdit(version: number): SceneEditSnapshot | undefined {
    assertHistoryVersion(version, this.latestVersion);
    return version ? exportHistoryEdit(this.#store.stepAt(version)) : undefined;
  }

  exportSnapshot(): SceneHistorySnapshot { return this.#exportSnapshot(this.head, this.#store.stepAt); }

  #exportSnapshot(head: SceneHead, stepAt: (version: number) => HistoryStep): SceneHistorySnapshot {
    const edits: SceneHistorySnapshot["edits"] = [];
    const entryMeta: NonNullable<SceneHistorySnapshot["entryMeta"]> = [];
    const partEdits: NonNullable<SceneHistorySnapshot["partEdits"]> = [];
    const workflowEdits: NonNullable<SceneHistorySnapshot["workflowEdits"]> = [];
    for (let at = 0; at < head.latestVersion; at++) {
      const { blocks, partChanges, meta, workflow } = exportHistoryEdit(stepAt(at + 1));
      edits.push(blocks);
      if (partChanges) partEdits.push({ at, changes: partChanges });
      if (meta) entryMeta.push({ at, meta });
      if (workflow) workflowEdits.push({ at, state: workflow });
    }
    const { parts, workflow } = this.#store.base.metadata;
    const { guides, macro, interior, shellLock, scopeLock } = workflow.metadata;
    return {
      formatVersion: 1,
      cursor: head.cursor,
      revision: head.revision,
      ...(parts.size ? { baseParts: Array.from(parts.values(), clonePart) } : {}),
      base: this.#local!.baseOrder?.export(this.#store.base.root) ?? Array.from(this.#store.base.root.blockValues(), encodeBlock),
      edits,
      ...(partEdits.length ? { partEdits } : {}),
      ...(entryMeta.length ? { entryMeta } : {}),
      ...(guides.length || workflow.ownership.length || macro || interior || shellLock || scopeLock
        ? { baseWorkflow: exportWorkflowState(workflow) } : {}),
      ...(workflowEdits.length ? { workflowEdits } : {}),
    };
  }

  static fromSnapshot(snapshot: unknown, { blockRevision }: { blockRevision?: number } = {}): SceneHistory {
    if (!isRecord(snapshot) || snapshot.formatVersion !== 1) {
      throw new TypeError("Unsupported scene history snapshot");
    }
    const { base, edits, cursor, revision } = snapshot;
    if (!Array.isArray(edits) || !isInteger(cursor) || cursor < 0 || cursor > edits.length) {
      throw new RangeError("Invalid scene history position");
    }
    const minimumRevision = edits.length + (cursor < edits.length ? 1 : 0);
    if (!isInteger(revision) || revision < minimumRevision) {
      throw new RangeError("Invalid scene history revision");
    }
    if (blockRevision !== undefined && (!isInteger(blockRevision) || blockRevision < 0 || blockRevision > revision)) {
      throw new RangeError("Invalid scene block revision");
    }

    const reserveHistory = loftHistoryBudget();
    const history = new SceneHistory(decodeBlocks(base), snapshot.baseParts as ScenePart[] | undefined,
      snapshot.baseWorkflow as WorkflowSceneState | undefined, reserveHistory);
    const partEdits = new Map<number, PartChange[]>();
    if (snapshot.partEdits !== undefined) {
      if (!Array.isArray(snapshot.partEdits)) throw new TypeError("Invalid part edit history");
      for (const batch of snapshot.partEdits) {
        if (!isRecord(batch) || !isInteger(batch.at) || batch.at < 0 || batch.at >= edits.length ||
            partEdits.has(batch.at) || !Array.isArray(batch.changes) || !batch.changes.length) throw new TypeError("Invalid part edit");
        partEdits.set(batch.at, batch.changes.map(readPartChange));
      }
    }
    const metadata = new Map<number, HistoryEntryMeta>();
    if (snapshot.entryMeta !== undefined) {
      if (!Array.isArray(snapshot.entryMeta)) throw new TypeError("Invalid history metadata");
      for (const entry of snapshot.entryMeta) {
        if (!isRecord(entry) || !isInteger(entry.at) || entry.at < 0 || entry.at >= edits.length || metadata.has(entry.at)) throw new TypeError("Invalid history metadata entry");
        metadata.set(entry.at, readHistoryEntryMeta(entry.meta));
      }
    }
    const workflowEdits = new Map<number, WorkflowStateRef>();
    let priorWorkflow = history.workflowRef();
    if (snapshot.workflowEdits !== undefined) {
      if (!Array.isArray(snapshot.workflowEdits)) throw new TypeError("Invalid workflow edit history");
      for (const batch of snapshot.workflowEdits) {
        if (!isRecord(batch) || !isInteger(batch.at) || batch.at < 0 || batch.at >= edits.length ||
            workflowEdits.has(batch.at) || batch.state === undefined ||
            Object.keys(batch).some(key => key !== "at" && key !== "state")) throw new TypeError("Invalid workflow edit");
        priorWorkflow = workflowStateRef(batch.state as WorkflowSceneState, priorWorkflow, reserveHistory);
        workflowEdits.set(batch.at, priorWorkflow);
      }
    }
    edits.forEach((edit, at) => {
      if (!history.#apply({ blocks: decodeBlocks(edit), partChanges: partEdits.get(at), meta: metadata.get(at) }, workflowEdits.get(at))) {
        throw new TypeError("Snapshot contains an empty edit");
      }
    });
    history.restoreVersion(cursor);
    history.#revision = revision;
    // A v1 snapshot only preserves enough information to derive a revision from the retained path.
    if (blockRevision !== undefined) history.#blockRevision = blockRevision;
    history.#point = Object.freeze({ ...history.#point, root: history.#point.root.withPages([], historyToken(history.#point.root.token.projectId, history.head)) });
    return history;
  }


  [sceneHistoryAccess]() {
    const history = this;
    return {
      point: () => this.#point,
      stepContext: (point: HistoryPoint) => this.#stepContext(point),
      stepAt: (version: number) => this.#store.stepAt(version),
      checkDraftAppend: (step: HistoryStep, stepAt: (version: number) => HistoryStep) => this.#local?.store.checkDraftAppend(step, stepAt),
      acceptsMove: (move: PreparedHistoryMove, version: number) => this.#acceptsMove(move, version),
      coldMove: (from: HistoryPoint, head: SceneHead, move: PreparedHistoryMove) => {
        const cold = preparedMoves.get(move)!.cold!;
        return cold.draft ??= prepareColdRootMove(from, head, move.point, cold.head.root !== cold.target.root, cold.stop);
      },
      resolve: (version: number) => this.#store.resolve(version, this.#point),
      editAt: (version: number) => {
        const step = this.#store.stepAt(version);
        return step && legacyHistoryEdit(step);
      },
      *blocks() { for (const block of history.#point.root.blockValues()) yield [coordinateKey(block), block] as const; },
      parts: () => this.#point.metadata.parts.entries(),
      workflow: () => this.workflowState(),
      exportSnapshot: (head: SceneHead, stepAt: (version: number) => HistoryStep) => this.#exportSnapshot(head, stepAt),
      commit: (point: HistoryPoint, head: SceneHead, pages: readonly PageReplacement[], step?: HistoryStep,
        move?: PreparedHistoryMove, binding?: ColdHistoryHead) => this.#commit(point, head, pages, step, move, binding),
    };
  }

  #commit(point: HistoryPoint, head: SceneHead, pages: readonly PageReplacement[], step?: HistoryStep,
    move?: PreparedHistoryMove, binding?: ColdHistoryHead): void {
    if (head.revision !== this.revision + 1 || point.version !== head.cursor) throw new RangeError("Scene transition is stale");
    if (this.#cold) {
      if (!binding) throw new RangeError("Cold history confirmation requires a matching receipt");
      const after = ownColdHistoryHead(binding);
      if (move && !this.#acceptsMove(move, head.cursor)) throw new RangeError("Cold history move is stale");
      checkColdConfirmation(this.#cold, after, head, point, move && preparedMoves.get(move)!.cold!.target);
      this.#cold = after;
    } else if (step) this.#store.append(this.#point, point, step);
    else this.#store.rememberMove(this.#point, point, pages);
    this.#point = Object.freeze(point);
    this.#revision = head.revision;
    this.#blockRevision = head.blockRevision;
  }
}
