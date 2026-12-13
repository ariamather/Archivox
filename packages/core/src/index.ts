import { clonePart, readPartChange, samePart, type ScenePart, type PartChange, type Position } from "./parts.ts";
import { validateWorkflowSceneState } from "./workflowScene.ts";
import { loftHistoryBudget, type LoftProfileBudget } from "./workflowGuideProfiles.ts";
import type { WorkflowSceneState } from "./workflow.ts";
import { AIR, coordinateKey, copyBlock, encodeBlock, exportEdit, isInteger, isRecord, prepareEdit, prepareMove,
  positionOf, readBlock, readHistoryEntryMeta, sameEntity, sceneHistoryAccess, sortedBlocks, titleAtVersion, titleMetadata,
  type HistoryEdit, type HistoryEffects, type HistoryEntryMeta, type HistoryView, type SceneEditSnapshot, type SceneHead,
  type SerializedSceneBlock } from "./sceneOverlay.ts";
export type { ScenePart, PartChange, PartBox, Position } from "./parts.ts";
export { SceneOverlay, SceneOverlayConflictError, exportPatchEdit, readHistoryEntryMeta,
  type HistoryEntryMeta, type SceneEditSnapshot, type SceneHead, type ScenePatch, type ScenePatchInput,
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

export class SceneHistory {
  readonly #base: Map<string, SceneBlock>;
  readonly #current = new Map<string, SceneBlock>();
  readonly #baseParts: ScenePart[];
  readonly #baseWorkflow: WorkflowSceneState;
  readonly #guideParents = new Map<string, string | undefined>();
  #workflow: WorkflowSceneState;
  readonly #parts = new Map<string, ScenePart>();
  readonly #edits: HistoryEdit[] = [];
  #cursor = 0;
  #revision = 0;
  #blockRevision = 0;
  readonly #view: HistoryView = {
    block: key => this.#current.get(key),
    part: id => this.#parts.get(id),
    workflow: () => this.#workflow,
    guideParent: id => this.#guideParents.has(id) ? this.#guideParents.get(id) : null,
  };

  constructor(blocks: readonly SceneBlock[] = [], parts: readonly ScenePart[] = [], workflow?: WorkflowSceneState,
    reserveHistory?: LoftProfileBudget) {
    if (!Array.isArray(parts)) throw new TypeError("Invalid base parts");
    for (const entry of parts) {
      const part = readPartChange(entry);
      if ("removed" in part || this.#parts.has(part.id)) throw new TypeError("Invalid base part");
      this.#parts.set(part.id, part);
    }
    this.#baseParts = Array.from(this.#parts.values(), clonePart);
    for (const value of blocks) {
      const block = readBlock(value);
      this.#setBlock(coordinateKey(block), block);
    }
    this.#base = new Map(this.#current);
    this.#baseWorkflow = this.#workflow = workflow === undefined ? { guides: [], ownership: [] }
      : validateWorkflowSceneState(workflow, undefined, reserveHistory);
    for (const { guideId, parentId } of this.#baseWorkflow.guides) this.#guideParents.set(guideId, parentId);
  }

  get canUndo(): boolean {
    return this.#cursor > 0;
  }

  get canRedo(): boolean {
    return this.#cursor < this.#edits.length;
  }

  /** Current position in the retained history. Initial blocks are version zero. */
  get blockCount(): number { return this.#current.size; }

  get version(): number {
    return this.#cursor;
  }

  get latestVersion(): number {
    return this.#edits.length;
  }

  /** Increases once on each successful edit or history movement. */
  get revision(): number {
    return this.#revision;
  }

  /** Increases once when the visible block states or entity bytes change. */
  get blockRevision(): number { return this.#blockRevision; }

  get head(): SceneHead {
    return Object.freeze({ cursor: this.#cursor, latestVersion: this.#edits.length, revision: this.#revision,
      blockRevision: this.#blockRevision });
  }

  /** Visits independent copies without sorting the scene. */
  forEachBlock(visit: (block: SceneBlock) => void): void {
    for (const block of this.#current.values()) visit(copyBlock(block));
  }

  /** Returns independent copies in coordinate order (x, then y, then z). */
  blocks(): SceneBlock[] {
    return sortedBlocks(this.#current.values());
  }

  /** Reads a layer of a retained version without moving the scene cursor. */
  layerAtVersion(version: number, y: number): SceneBlock[] {
    this.#checkVersion(version);
    const fromBase = version < Math.abs(this.#cursor - version);
    const start = fromBase ? 0 : this.#cursor;
    const layer = new Map<string, SceneBlock>();
    for (const [key, block] of fromBase ? this.#base : this.#current) {
      if (block.y === y) layer.set(key, block);
    }
    const forward = start <= version;
    const step = forward ? 1 : -1;
    for (let at = start; at !== version; at += step) {
      const { blocks } = this.#edits[forward ? at : at - 1];
      for (const [key, delta] of blocks) {
        if ((delta.after ?? delta.before)!.y !== y) continue;
        const block = forward ? delta.after : delta.before;
        if (block) layer.set(key, block);
        else layer.delete(key);
      }
    }
    return sortedBlocks(layer.values());
  }

  changeCounts(version: number) {
    this.#checkVersion(version);
    const edit = this.#edits[version - 1];
    const blocks = edit?.blocks.size ?? 0;
    const added = edit?.added ?? 0;
    const removed = edit?.removed ?? 0;
    return { blocks, added, removed, changed: blocks - added - removed, parts: edit?.parts.size ?? 0 };
  }

  entryMeta(position: number): HistoryEntryMeta | undefined {
    this.#checkVersion(position);
    const meta = this.#edits[position - 1]?.meta;
    return meta && readHistoryEntryMeta(meta);
  }

  *changedPositions(position: number): Iterable<Position> {
    this.#checkVersion(position);
    const edit = this.#edits[position - 1];
    if (edit) for (const { before, after } of edit.blocks.values()) yield positionOf((after ?? before)!);
  }

  titleAtVersion(title: string, target: number) {
    this.#checkVersion(target);
    return titleAtVersion(title, this.#cursor, target, this.#editAt);
  }

  /** Reads a page of an edit's retained block and named-part changes. */
  changesAtVersion(version: number, offset: number, limit: number): SceneHistoryChange[] {
    this.#checkVersion(version);
    if (!isInteger(offset) || !isInteger(limit) || offset < 0 || limit < 0) throw new RangeError("Invalid edit page");
    const edit = this.#edits[version - 1];
    if (!edit || limit === 0) return [];
    const changes: SceneHistoryChange[] = [];
    let index = 0;
    for (const { before, after } of edit.blocks.values()) {
      if (index++ < offset) continue;
      changes.push({ kind: "block", position: positionOf((after ?? before)!), before: before?.state,
        after: after?.state, entityChanged: !sameEntity(before?.entity, after?.entity) });
      if (changes.length === limit) return changes;
    }
    for (const { before, after } of edit.parts.values()) {
      if (index++ < offset) continue;
      changes.push({ kind: "part", before: before && clonePart(before), after: after && clonePart(after) });
      if (changes.length === limit) break;
    }
    return changes;
  }

  blockAt(position: Position): SceneBlock | undefined {
    const block = this.#current.get(coordinateKey(position));
    return block && copyBlock(block);
  }

  parts(): ScenePart[] {
    return Array.from(this.#parts.values(), clonePart).sort((a, b) => a.id.localeCompare(b.id));
  }

  partAt(id: string): ScenePart | undefined {
    const part = this.#parts.get(id);
    return part && clonePart(part);
  }

  /** Returns an independent copy of the plans, guide registry, shell lock and ownership at the cursor. */
  workflowState(): WorkflowSceneState {
    return structuredClone(this.#workflow);
  }

  /** Atomically applies blocks and a complete workflow state. Returns true only when a history entry is recorded. */
  applyWorkflow(changes: readonly SceneBlock[], state: WorkflowSceneState, metadata: HistoryEntryMeta): boolean {
    return this.#apply(changes, [], metadata, validateWorkflowSceneState(state));
  }

  /**
   * Applies the final write at each coordinate as one edit. `minecraft:air`
   * removes the block. Other writes replace the entire block and entity, so
   * omitting `entity` clears any existing block entity.
   */
  apply(changes: readonly SceneBlock[], partChanges: readonly PartChange[] = [], metadata?: HistoryEntryMeta): boolean {
    return this.#apply(changes, partChanges, metadata);
  }

  /** Records a reversible title change without touching block data. */
  retitle(before: string, after: string, metadata?: Omit<HistoryEntryMeta, "title">): boolean {
    return before !== after && this.apply([], [], titleMetadata(before, after, metadata));
  }

  #apply(changes: readonly SceneBlock[], partChanges: readonly PartChange[], metadata?: HistoryEntryMeta, state?: WorkflowSceneState): boolean {
    const edit = prepareEdit(this.#view, this.head, changes, partChanges, metadata, state);
    if (!edit) return false;
    this.#commit(this.#cursor + 1, edit, edit);
    return true;
  }

  undo(): boolean {
    return this.canUndo && this.restoreVersion(this.#cursor - 1);
  }

  redo(): boolean {
    return this.canRedo && this.restoreVersion(this.#cursor + 1);
  }

  /** Moves to a retained version and leaves the edit sequence intact. */
  restoreVersion(version: number): boolean {
    this.#checkVersion(version);
    if (this.#cursor === version) return false;

    this.#commit(version, prepareMove(this.#cursor, version, this.#editAt));
    return true;
  }

  /** Exports just the node ending at this retained version, including any redo node. */
  exportEdit(version: number): SceneEditSnapshot | undefined {
    this.#checkVersion(version);
    return version ? exportEdit(this.#editAt(version)) : undefined;
  }

  exportSnapshot(): SceneHistorySnapshot {
    return this.#exportSnapshot(this.head, this.#editAt);
  }

  #exportSnapshot(head: SceneHead, editAt: (version: number) => HistoryEdit): SceneHistorySnapshot {
    const edits: SceneHistorySnapshot["edits"] = [];
    const entryMeta: NonNullable<SceneHistorySnapshot["entryMeta"]> = [];
    const partEdits: NonNullable<SceneHistorySnapshot["partEdits"]> = [];
    const workflowEdits: NonNullable<SceneHistorySnapshot["workflowEdits"]> = [];
    for (let at = 0; at < head.latestVersion; at++) {
      const { blocks, partChanges, meta, workflow } = exportEdit(editAt(at + 1));
      edits.push(blocks);
      if (partChanges) partEdits.push({ at, changes: partChanges });
      if (meta) entryMeta.push({ at, meta });
      if (workflow) workflowEdits.push({ at, state: workflow });
    }
    return {
      formatVersion: 1,
      cursor: head.cursor,
      revision: head.revision,
      ...(this.#baseParts.length ? { baseParts: this.#baseParts.map(clonePart) } : {}),
      base: Array.from(this.#base.values(), encodeBlock),
      edits,
      ...(partEdits.length ? { partEdits } : {}),
      ...(entryMeta.length ? { entryMeta } : {}),
      ...((this.#baseWorkflow.guides.length || this.#baseWorkflow.ownership.length || this.#baseWorkflow.macro ||
        this.#baseWorkflow.interior || this.#baseWorkflow.shellLock || this.#baseWorkflow.scopeLock)
        ? { baseWorkflow: structuredClone(this.#baseWorkflow) } : {}),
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
    const workflowEdits = new Map<number, WorkflowSceneState>();
    if (snapshot.workflowEdits !== undefined) {
      if (!Array.isArray(snapshot.workflowEdits)) throw new TypeError("Invalid workflow edit history");
      for (const batch of snapshot.workflowEdits) {
        if (!isRecord(batch) || !isInteger(batch.at) || batch.at < 0 || batch.at >= edits.length ||
            workflowEdits.has(batch.at) || Object.keys(batch).some(key => key !== "at" && key !== "state")) throw new TypeError("Invalid workflow edit");
        workflowEdits.set(batch.at, validateWorkflowSceneState(batch.state, undefined, reserveHistory));
      }
    }
    edits.forEach((edit, at) => {
      if (!history.#apply(decodeBlocks(edit), partEdits.get(at) ?? [], metadata.get(at), workflowEdits.get(at))) {
        throw new TypeError("Snapshot contains an empty edit");
      }
    });
    history.restoreVersion(cursor);
    history.#revision = revision;
    // A v1 snapshot only preserves enough information to derive a revision from the retained path.
    if (blockRevision !== undefined) history.#blockRevision = blockRevision;
    return history;
  }

  [sceneHistoryAccess]() {
    return {
      ...this.#view,
      editAt: this.#editAt,
      blocks: () => this.#current.entries(),
      parts: () => this.#parts.entries(),
      exportSnapshot: (head: SceneHead, editAt: (version: number) => HistoryEdit) => this.#exportSnapshot(head, editAt),
      commit: (cursor: number, effects: HistoryEffects, edit?: HistoryEdit) => this.#commit(cursor, effects, edit),
    };
  }

  #editAt = (version: number): HistoryEdit => this.#edits[version - 1];

  #checkVersion(version: number): void {
    if (!isInteger(version) || version < 0 || version > this.#edits.length) {
      throw new RangeError("Version is outside the retained scene history");
    }
  }

  #setBlock(key: string, block: SceneBlock | undefined): void {
    if (block === undefined || block.state === AIR) this.#current.delete(key);
    else this.#current.set(key, block);
  }

  #commit(cursor: number, effects: HistoryEffects, edit?: HistoryEdit): void {
    if (this.#revision === Number.MAX_SAFE_INTEGER) throw new RangeError("Scene revision limit reached");
    if (edit) {
      this.#edits.length = this.#cursor;
      this.#edits.push(edit);
    }
    for (const [key, { after }] of effects.blocks) this.#setBlock(key, after);
    for (const [id, { after }] of effects.parts) {
      if (after) this.#parts.set(id, after);
      else this.#parts.delete(id);
    }
    for (const [id, parent] of effects.guideParents) {
      if (parent === null) this.#guideParents.delete(id);
      else this.#guideParents.set(id, parent);
    }
    if (effects.workflow) this.#workflow = effects.workflow.after;
    this.#cursor = cursor;
    this.#revision++;
    if (effects.blocks.size) this.#blockRevision++;
  }
}
