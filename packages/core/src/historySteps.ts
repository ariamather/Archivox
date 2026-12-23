import type { SceneBlock, SceneHistoryChange } from "./index.ts";
import { clonePart, readPartChange, samePart, type PartChange, type Position, type ScenePart } from "./parts.ts";
import { SCENE_PAGE_VOLUME, scenePageCoords, scenePageCoordsFromKey, scenePageKey, scenePageLocalIndex, scenePagePosition,
  type ReadonlyScenePage, type ScenePageKey, type SceneQueryRevision } from "./renderProtocol.ts";
import { historyPageBytes, sameHistoryPage, type PageReplacement, type ScenePageRoot, type Stop } from "./scenePageRoot.ts";
import type { HistoryEntryMeta, SceneEditSnapshot, SceneHead, ScenePatch, ScenePatchInput } from "./sceneOverlay.ts";
import { AIR, coordinateKey, encodeBlock, isInteger, isRecord, readBlock, sameBlock, sameEntity } from "./sceneValues.ts";
import type { PartOwnershipRecord, WorkflowSceneState } from "./workflow.ts";
import type { LoftProfileBudget } from "./workflowGuideProfiles.ts";
import { checkGuideParents } from "./workflowPlanning.ts";
import { sameWorkflowValue, validateWorkflowSceneState } from "./workflowScene.ts";

export type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;
type Delta<T> = Readonly<{ before: T; after: T }>;
type GuideParent = string | undefined;
type PartDelta = Delta<ScenePart | undefined> & { readonly id: string };
type GuideDelta = Readonly<{ id: string; parent: GuideParent }>;
type BlockDelta = Delta<SceneBlock | undefined>;

export function freezeHistoryValue<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeHistoryValue(child);
    Object.freeze(value);
  }
  return value;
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

export type WorkflowPartRef = DeepReadonly<PartOwnershipRecord>;
export type WorkflowMetadata = DeepReadonly<Omit<WorkflowSceneState, "ownership">>;

/** Ownership records are in part-ID order. externalOrder preserves the original validation/legacy order. */
export interface WorkflowStateRef {
  readonly metadata: WorkflowMetadata;
  readonly ownership: readonly WorkflowPartRef[];
  readonly externalOrder: readonly string[];
}

const ownedWorkflows = new WeakSet<WorkflowStateRef>();

function compareIds(a: { partId: string }, b: { partId: string }) {
  const right = b.partId[Symbol.iterator]();
  for (const char of a.partId) {
    const next = right.next();
    if (next.done) return 1;
    const diff = char.codePointAt(0)! - next.value.codePointAt(0)!;
    if (diff) return diff;
  }
  return right.next().done ? 0 : -1;
}

export function workflowStateRef(state: WorkflowSceneState | undefined, before?: WorkflowStateRef,
  reserveHistory?: LoftProfileBudget): WorkflowStateRef {
  const { ownership, ...metadata } = state === undefined ? { guides: [], ownership: [] } :
    validateWorkflowSceneState(state, undefined, reserveHistory);
  const externalOrder = ownership.map(part => part.partId);
  return shareWorkflowState({ metadata, ownership: ownership.sort(compareIds), externalOrder }, before);
}

function shareWorkflowState(candidate: WorkflowStateRef, before?: WorkflowStateRef): WorkflowStateRef {
  const prior = new Map(before?.ownership.map(part => [part.partId, part]));
  const parts = candidate.ownership.map(part => {
    const old = prior.get(part.partId);
    return old && sameWorkflowValue(old, part) ? old : freezeHistoryValue(part);
  });
  const { metadata, externalOrder } = candidate;
  const sameParts = before?.ownership.length === parts.length && parts.every((part, index) => part === before.ownership[index]);
  const sameOrder = before && sameWorkflowValue(before.externalOrder, externalOrder);
  const sameMetadata = before && sameWorkflowValue(before.metadata, metadata);
  if (sameParts && sameOrder && sameMetadata) return before;
  const ref = Object.freeze({
    metadata: sameMetadata ? before.metadata : freezeHistoryValue(metadata),
    ownership: sameParts ? before!.ownership : Object.freeze(parts),
    externalOrder: sameOrder ? before.externalOrder : Object.freeze(externalOrder),
  });
  ownedWorkflows.add(ref);
  return ref;
}

export function exportWorkflowState(ref: WorkflowStateRef): WorkflowSceneState {
  const parts = new Map(ref.ownership.map(part => [part.partId, part]));
  const { guides, ...plans } = ref.metadata;
  return structuredClone({ guides, ownership: ref.externalOrder.map(id => parts.get(id)!), ...plans }) as WorkflowSceneState;
}

export function sameWorkflowRef(a: WorkflowStateRef, b: WorkflowStateRef) {
  return a === b || sameWorkflowValue(a.externalOrder, b.externalOrder) &&
    sameWorkflowValue(a.metadata, b.metadata) && sameWorkflowValue(a.ownership, b.ownership);
}

/** The 2A record writer supplies canonical hashes. Chunk order is the byte-stream order. */
export interface WorkflowStateIndex<Hash extends string = string> {
  readonly metadata: WorkflowMetadata;
  readonly ownership: readonly Readonly<{ partId: string; chunks: readonly Hash[] }>[];
  readonly externalOrder: readonly string[];
}

export function workflowStateIndex<Hash extends string>(ref: WorkflowStateRef,
  chunksForPart: (part: WorkflowPartRef) => Iterable<Hash>): WorkflowStateIndex<Hash> {
  return Object.freeze({ metadata: ref.metadata, externalOrder: ref.externalOrder, ownership: Object.freeze(
    ref.ownership.map(part => Object.freeze({ partId: part.partId, chunks: Object.freeze([...chunksForPart(part)]) }))) });
}

export function workflowStepHashes<Hash extends string>(step: HistoryStep,
  hashIndex: (ref: WorkflowStateRef) => Hash): Delta<Hash> | undefined {
  const workflow = step.metadata.workflow;
  if (workflow) return { before: hashIndex(workflow.before), after: hashIndex(workflow.after) };
}

/** Split a canonical part byte stream without collecting the entire record. */
export function* workflowOwnershipChunks(bytes: Iterable<Uint8Array>, maxBytes = 4 * 1024 * 1024): Iterable<Uint8Array> {
  if (!isInteger(maxBytes) || maxBytes < 1 || maxBytes > 4 * 1024 * 1024) throw new RangeError("Invalid ownership record limit");
  let chunk = new Uint8Array(maxBytes);
  let used = 0;
  for (const part of bytes) {
    for (let offset = 0; offset < part.length;) {
      const count = Math.min(part.length - offset, maxBytes - used);
      chunk.set(part.subarray(offset, offset + count), used);
      used += count;
      offset += count;
      if (used === maxBytes) {
        yield chunk;
        chunk = new Uint8Array(maxBytes);
        used = 0;
      }
    }
  }
  if (used) yield chunk.slice(0, used);
}

export interface HistoryMetadata {
  readonly parts: ReadonlyMap<string, ScenePart>;
  readonly workflow: WorkflowStateRef;
  /** Includes removed guides until history rewinds their first introduction. */
  readonly guideParents: ReadonlyMap<string, GuideParent>;
  readonly title?: string;
  readonly entry?: HistoryEntryMeta;
}

export interface StepMetadata {
  readonly entry?: HistoryEntryMeta;
  readonly previousEntry?: HistoryEntryMeta;
  readonly parts: readonly PartDelta[];
  readonly workflow?: Delta<WorkflowStateRef>;
  readonly guideParents: readonly GuideDelta[];
  readonly title?: Delta<string | undefined>;
}

class HistoryMap<K, V> implements ReadonlyMap<K, V> {
  readonly #map: Map<K, V>;
  constructor(map: Map<K, V>) { this.#map = map; Object.freeze(this); }
  get size() { return this.#map.size; }
  get(key: K) { return this.#map.get(key); }
  has(key: K) { return this.#map.has(key); }
  entries() { return this.#map.entries(); }
  keys() { return this.#map.keys(); }
  values() { return this.#map.values(); }
  [Symbol.iterator]() { return this.entries(); }
  forEach(visit: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown) {
    for (const [key, value] of this) visit.call(thisArg, value, key, this);
  }
}

export function baseHistoryMetadata(parts: readonly ScenePart[], workflow: WorkflowSceneState | undefined,
  reserveHistory?: LoftProfileBudget): HistoryMetadata {
  if (!Array.isArray(parts)) throw new TypeError("Invalid base parts");
  const named = new Map<string, ScenePart>();
  for (const entry of parts) {
    const part = readPartChange(entry);
    if ("removed" in part || named.has(part.id)) throw new TypeError("Invalid base part");
    named.set(part.id, freezeHistoryValue(part));
  }
  const ref = workflowStateRef(workflow, undefined, reserveHistory);
  return Object.freeze({ parts: new HistoryMap(named), workflow: ref,
    guideParents: new HistoryMap(new Map(ref.metadata.guides.map(guide => [guide.guideId, guide.parentId]))) });
}

function namedPartChanges(before: ReadonlyMap<string, ScenePart>, changes: readonly PartChange[]) {
  const pending = new Map<string, ScenePart | undefined>();
  for (const input of changes) {
    const change = readPartChange(input);
    pending.set(change.id, "removed" in change ? undefined : freezeHistoryValue(change));
  }
  const parts: PartDelta[] = [];
  for (const [id, after] of pending) {
    const prior = before.get(id);
    if (!samePart(prior, after)) parts.push(Object.freeze({ id, before: prior, after }));
  }
  return Object.freeze(parts);
}

function prepareMetadata(before: HistoryMetadata, input: ScenePatchInput, context: StepContext) {
  if (context.validatedWorkflow && !ownedWorkflows.has(context.validatedWorkflow)) throw new TypeError("Unvalidated workflow reference");
  const after = context.validatedWorkflow ? shareWorkflowState(context.validatedWorkflow, before.workflow) :
    input.workflow === undefined ? before.workflow : workflowStateRef(input.workflow, before.workflow);
  const guideParents: GuideDelta[] = [];
  if (after !== before.workflow) {
    const guides = after.metadata.guides as WorkflowSceneState["guides"];
    checkGuideParents(before.guideParents, guides);
    for (const { guideId, parentId } of guides) if (!before.guideParents.has(guideId)) {
      guideParents.push(Object.freeze({ id: guideId, parent: parentId }));
    }
  }
  const entry = input.meta && readHistoryEntryMeta(input.meta);
  return {
    entry,
    previousEntry: before.entry,
    parts: namedPartChanges(before.parts, input.partChanges ?? []),
    workflow: after === before.workflow ? undefined : Object.freeze({ before: before.workflow, after }),
    guideParents: Object.freeze(guideParents),
    title: entry?.title && Object.freeze({ before: before.title, after: entry.title.after }),
  };
}

export function applyStepMetadata(before: HistoryMetadata, step: StepMetadata, forward: boolean, stop?: Stop): HistoryMetadata {
  const from = forward ? "before" : "after", to = forward ? "after" : "before";
  const priorEntry = forward ? step.previousEntry : step.entry;
  const entry = forward ? step.entry : step.previousEntry;
  if (!sameWorkflowValue(before.entry, priorEntry)) throw new RangeError("History entry metadata before mismatch");
  const parts = step.parts.length ? new Map(before.parts) : undefined;
  const guideParents = step.guideParents.length ? new Map(before.guideParents) : undefined;
  for (const part of step.parts) {
    stop?.throwIfAborted();
    if (!samePart(parts!.get(part.id), part[from])) throw new RangeError("History part before mismatch");
    const value = part[to];
    if (value) parts!.set(part.id, value);
    else parts!.delete(part.id);
  }
  for (const { id, parent } of step.guideParents) {
    if (guideParents!.has(id) === forward || !forward && guideParents!.get(id) !== parent) {
      throw new RangeError("History guide parent before mismatch");
    }
    if (forward) guideParents!.set(id, parent);
    else guideParents!.delete(id);
  }
  if (step.title && before.title !== step.title[from]) throw new RangeError("History title before mismatch");
  if (step.workflow && !sameWorkflowRef(before.workflow, step.workflow[from])) throw new RangeError("History workflow before mismatch");
  if (!parts && !guideParents && !step.workflow && !step.title && priorEntry === entry) return before;
  return Object.freeze({ parts: parts ? new HistoryMap(parts) : before.parts,
    guideParents: guideParents ? new HistoryMap(guideParents) : before.guideParents,
    workflow: step.workflow?.[to] ?? before.workflow, title: step.title ? step.title[to] : before.title, entry });
}

export function historyToken(projectId: string, head: SceneHead): SceneQueryRevision {
  return { projectId, cursor: head.cursor, confirmedGeneration: 0, confirmedRevision: head.revision,
    draftRevision: head.revision, blockRevision: head.blockRevision };
}

/** Immutable bytes shared by retained step sides. External readers get independent copies. */
export class HistoryEntity {
  readonly #bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.#bytes = new Uint8Array(bytes);
    Object.freeze(this);
  }
  get byteLength() { return this.#bytes.byteLength; }
  copy() { return new Uint8Array(this.#bytes); }
  matches(other: Uint8Array | undefined) { return sameEntity(this.#bytes, other); }
}

type SparseCell = Readonly<{
  index: number; before: number; after: number; beforeEntity?: HistoryEntity; afterEntity?: HistoryEntity;
}>;

export type StepPage = Readonly<{ key: ScenePageKey } & (
  { kind: "sparse"; dictionary: readonly string[]; cells: readonly SparseCell[] } |
  { kind: "dense"; before: ReadonlyScenePage | null; after: ReadonlyScenePage | null }
)>;

type PendingPage = { key: ScenePageKey; ordinal: number; cells: Map<number, BlockDelta> };
type PendingCell = { page: PendingPage; index: number };

/** Counts uncompressed canonical payload bytes. Codecs may supply a meter for already interned content. */
export interface StepMeter {
  page(page: ReadonlyScenePage): number;
  entity(entity: Uint8Array): number;
}

const hashBytes = 32;
const defaultMeter: StepMeter = {
  page: page => historyPageBytes(page),
  entity: entity => hashBytes + entity.byteLength,
};

export function utf8Length(text: string) {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code <= 0xffff ? 3 : 4;
  }
  return bytes;
}

const textBytes = (text: string) => 4 + utf8Length(text);
function jsonBytes(value: unknown): number {
  if (Array.isArray(value)) return 2 + Math.max(0, value.length - 1) +
    value.reduce((bytes, item) => bytes + (item === undefined ? 4 : jsonBytes(item)), 0);
  if (!isRecord(value)) return utf8Length(JSON.stringify(value) ?? "");
  let bytes = 1;
  for (const [key, field] of Object.entries(value)) {
    if (field !== undefined) bytes += jsonBytes(key) + jsonBytes(field) + 2;
  }
  return Math.max(2, bytes);
}

function sparsePage({ key, cells }: PendingPage) {
  const ids = new Map<string, number>();
  const id = (block?: SceneBlock) => {
    if (!block) return 0;
    const prior = ids.get(block.state);
    if (prior !== undefined) return prior;
    const next = ids.size + 1;
    ids.set(block.state, next);
    return next;
  };
  const rows = Array.from(cells, ([index, { before, after }]): SparseCell => {
    const beforeEntity = before?.entity && new HistoryEntity(before.entity);
    const afterEntity = after?.entity && (beforeEntity?.matches(after.entity) ? beforeEntity : new HistoryEntity(after.entity));
    return Object.freeze({ index, before: id(before), after: id(after), beforeEntity, afterEntity });
  }).sort((a, b) => a.index - b.index);
  return Object.freeze({ kind: "sparse" as const, key, dictionary: Object.freeze([...ids.keys()]), cells: Object.freeze(rows) });
}

function sparseBytes(page: PendingPage, meter: StepMeter) {
  const states = new Set<string>();
  let bytes = 4 + page.cells.size * 7; // dictionary count, then local index, dictionary IDs and flags
  for (const { before, after } of page.cells.values()) {
    if (before) states.add(before.state);
    if (after) states.add(after.state);
    if (before?.entity) bytes += meter.entity(before.entity);
    if (after?.entity) bytes += sameEntity(before?.entity, after.entity) ? hashBytes : meter.entity(after.entity);
  }
  for (const state of states) bytes += textBytes(state);
  return bytes;
}

function choosePage(page: PendingPage, root: ScenePageRoot, next: ScenePageRoot, meter: StepMeter) {
  const { key } = page;
  const before = root.page(key) ?? null, after = next.page(key) ?? null;
  const shared = textBytes(key) + 5 + page.cells.size * 6; // page tag/count and first-write order references
  const dense = 2 + Number(!!before) * hashBytes + Number(!!after) * hashBytes +
    (before ? meter.page(before) : 0) + (after ? meter.page(after) : 0);
  const sparse = sparseBytes(page, meter);
  return sparse <= dense ? { page: sparsePage(page), bytes: shared + sparse } :
    { page: Object.freeze({ kind: "dense" as const, key, before, after }), bytes: shared + dense };
}

function prepareCells(root: ScenePageRoot, blocks: readonly SceneBlock[]) {
  const pages = new Map<ScenePageKey, PendingPage>();
  const order: PendingCell[] = [];
  for (const value of blocks) {
    const block = readBlock(value);
    const coords = scenePageCoords(block.x, block.y, block.z);
    const key = scenePageKey(coords);
    let page = pages.get(key);
    if (!page) pages.set(key, page = { key, ordinal: -1, cells: new Map() });
    const index = scenePageLocalIndex(block.x, block.y, block.z);
    const prior = page.cells.get(index);
    if (!prior) order.push({ page, index });
    const before = prior ? prior.before : root.blockAt(block.x, block.y, block.z);
    page.cells.set(index, { before, after: block.state === AIR ? undefined : block });
  }
  const net = order.filter(({ page, index }) => {
    const { before, after } = page.cells.get(index)!;
    if (!sameBlock(before, after)) return true;
    page.cells.delete(index);
    return false;
  });
  const changed = [...pages.values()].filter(page => page.cells.size);
  changed.forEach((page, index) => { page.ordinal = index; });
  return { changed, net };
}

function* afterBlocks(cells: Iterable<PendingCell>) {
  for (const { page, index } of cells) {
    const { before, after } = page.cells.get(index)!;
    yield after ?? { x: before!.x, y: before!.y, z: before!.z, state: AIR };
  }
}

export class HistoryStep {
  readonly #order: Float64Array;
  readonly #coords: readonly ReturnType<typeof scenePageCoordsFromKey>[];
  readonly id: string;
  readonly parentId: string;
  readonly version: number;
  readonly pages: readonly StepPage[];
  readonly metadata: StepMetadata;
  readonly bytes: number;
  readonly added: number;
  readonly removed: number;
  readonly checkpointBytes: number;

  constructor(context: StepContext, version: number, pages: StepPage[], order: Float64Array, metadata: StepMetadata,
    bytes: number, added: number, removed: number, checkpointBytes: number) {
    this.id = context.stepId;
    this.parentId = context.parentId;
    this.version = version;
    this.pages = Object.freeze(pages);
    this.#coords = Object.freeze(pages.map(({ key }) => scenePageCoordsFromKey(key)));
    this.#order = order;
    this.metadata = freezeHistoryValue(metadata);
    this.bytes = bytes;
    this.added = added;
    this.removed = removed;
    this.checkpointBytes = checkpointBytes;
    Object.freeze(this);
  }
  get blockCount() { return this.#order.length; }
  positionAt(offset: number): Position {
    const code = this.#order[offset], page = Math.floor(code / SCENE_PAGE_VOLUME);
    return scenePagePosition(this.#coords[page], code % SCENE_PAGE_VOLUME);
  }
  blockAt(offset: number): BlockDelta {
    const code = this.#order[offset], page = Math.floor(code / SCENE_PAGE_VOLUME);
    return readStepBlock(this.pages[page], this.#coords[page], code % SCENE_PAGE_VOLUME);
  }
  *blocks() {
    for (let i = 0; i < this.blockCount; i++) yield this.blockAt(i);
  }
}

function sparseCell(page: Extract<StepPage, { kind: "sparse" }>, index: number) {
  let low = 0, high = page.cells.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (page.cells[mid].index < index) low = mid + 1;
    else high = mid;
  }
  const cell = page.cells[low];
  if (cell?.index !== index) throw new RangeError("History step order does not match its pages");
  return cell;
}

function readSparseBlock(position: Position, state: string | undefined, entity?: HistoryEntity): SceneBlock | undefined {
  return state === undefined ? undefined : { ...position, state, ...(entity && { entity: entity.copy() }) };
}

function readStepBlock(page: StepPage, coords: ReturnType<typeof scenePageCoordsFromKey>, index: number): BlockDelta {
  if (page.kind === "dense") return { before: page.before?.blockAt(index), after: page.after?.blockAt(index) };
  const cell = sparseCell(page, index);
  const pos = scenePagePosition(coords, index);
  return { before: readSparseBlock(pos, page.dictionary[cell.before - 1], cell.beforeEntity),
    after: readSparseBlock(pos, page.dictionary[cell.after - 1], cell.afterEntity) };
}

export interface StepContext {
  readonly metadata: HistoryMetadata;
  readonly stepId: string;
  readonly parentId: string;
  readonly meter?: StepMeter;
  readonly validatedWorkflow?: WorkflowStateRef;
}

export interface PreparedStep {
  readonly from: SceneHead;
  readonly to: SceneHead;
  readonly beforeRoot: ScenePageRoot;
  readonly afterRoot: ScenePageRoot;
  readonly state: HistoryMetadata;
  readonly step: HistoryStep;
  readonly patch: Extract<ScenePatch, { kind: "append" }>;
}

function stepMetadataBytes(metadata: StepMetadata) {
  const { entry, parts, guideParents, title, workflow } = metadata;
  let bytes = jsonBytes({ entry, parts, guideParents, title });
  if (workflow) {
    bytes += 2 * hashBytes + jsonBytes(workflow.after.metadata) + jsonBytes(workflow.after.externalOrder);
    const prior = new Set(workflow.before.ownership);
    for (const part of workflow.after.ownership) if (!prior.has(part)) bytes += jsonBytes(part);
  }
  return bytes;
}

export function measureHistoryCheckpoint(root: ScenePageRoot, metadata: HistoryMetadata) {
  return 96 + root.pageCount * (24 + 32) + metadata.parts.size * 32 + metadata.guideParents.size * 32;
}

export function prepareStep(root: ScenePageRoot, head: SceneHead, input: ScenePatchInput, context: StepContext): PreparedStep | undefined {
  if (root.token.cursor !== head.cursor || root.token.blockRevision !== head.blockRevision ||
      context.stepId === context.parentId) throw new RangeError("History step does not match its starting head");
  const metadata = prepareMetadata(context.metadata, input, context);
  const { net, changed } = prepareCells(root, input.blocks ?? []);
  if (!net.length && !metadata.parts.length && !metadata.workflow && !metadata.entry?.marker && !metadata.entry?.title) return;
  if (!metadata.entry?.id && head.revision !== head.cursor) metadata.entry = { ...metadata.entry, id: "change-" + (head.revision + 1) };
  const to = nextHistoryHead(head, head.cursor + 1, head.cursor + 1, net.length > 0);
  const afterRoot = root.withChanges(afterBlocks(net), historyToken(root.token.projectId, to));
  const pages = changed.map(page => choosePage(page, root, afterRoot, context.meter ?? defaultMeter));
  let added = 0, removed = 0;
  const order = Float64Array.from(net, ({ page, index }) => {
    const { before, after } = page.cells.get(index)!;
    if (!before) added++;
    if (!after) removed++;
    return page.ordinal * SCENE_PAGE_VOLUME + index;
  });
  const bytes = textBytes(context.stepId) + textBytes(context.parentId) + 8 + stepMetadataBytes(metadata) +
    pages.reduce((sum, page) => sum + page.bytes, 0);
  const state = applyStepMetadata(context.metadata, metadata, true);
  const step = new HistoryStep(context, to.cursor, pages.map(item => item.page), order, metadata, bytes, added, removed,
    measureHistoryCheckpoint(afterRoot, state));
  return { from: head, to, beforeRoot: root, afterRoot, state, step,
    patch: appendPatch(head, to, step) };
}

export function nextHistoryHead(from: SceneHead, cursor: number, latestVersion: number, blocksChanged: boolean): SceneHead {
  if (from.revision === Number.MAX_SAFE_INTEGER) throw new RangeError("Scene revision limit reached");
  return Object.freeze({ cursor, latestVersion, revision: from.revision + 1, blockRevision: from.blockRevision + Number(blocksChanged) });
}

export function applyStepPages(root: ScenePageRoot, step: Pick<HistoryStep, "pages">, forward: boolean,
  token: SceneQueryRevision, stop?: Stop, layerPage?: number) {
  return root.withPages(replayPages(root, step, forward, stop, layerPage), token, stop);
}

function* replayPages(root: ScenePageRoot, step: Pick<HistoryStep, "pages">, forward: boolean, stop?: Stop,
  layerPage?: number): Iterable<PageReplacement> {
  for (const page of step.pages) {
    stop?.throwIfAborted();
    const coords = scenePageCoordsFromKey(page.key);
    if (layerPage !== undefined && coords.py !== layerPage) continue;
    const current = root.page(page.key) ?? null;
    if (page.kind === "dense") {
      const before = forward ? page.before : page.after;
      if (!sameHistoryPage(current, before, stop)) throw new RangeError("History dense page before mismatch: " + page.key);
      yield { key: page.key, before: current, after: forward ? page.after : page.before };
      continue;
    }
    yield { key: page.key, before: current, after: root.rewritePage(page.key, replaySparseCells(page, coords, current, forward), stop) };
  }
}

function* replaySparseCells(page: Extract<StepPage, { kind: "sparse" }>, coords: ReturnType<typeof scenePageCoordsFromKey>,
  current: ReadonlyScenePage | null, forward: boolean): Iterable<SceneBlock> {
  for (const cell of page.cells) {
    const block = current?.blockAt(cell.index);
    const id = forward ? cell.before : cell.after;
    const entity = forward ? cell.beforeEntity : cell.afterEntity;
    if (block?.state !== page.dictionary[id - 1] || (entity ? !entity.matches(block?.entity) : block?.entity !== undefined)) {
      throw new RangeError("History sparse cell before mismatch: " + page.key);
    }
    const state = page.dictionary[(forward ? cell.after : cell.before) - 1] ?? AIR;
    const nextEntity = forward ? cell.afterEntity : cell.beforeEntity;
    yield { ...scenePagePosition(coords, cell.index), state, ...(nextEntity && { entity: nextEntity.copy() }) };
  }
}

export function* stepChanges(step: HistoryStep, offset: number, limit: number): Iterable<SceneHistoryChange> {
  const end = Math.min(step.blockCount + step.metadata.parts.length, offset + limit);
  for (let i = offset; i < end; i++) {
    if (i < step.blockCount) {
      const { before, after } = step.blockAt(i);
      yield { kind: "block", position: step.positionAt(i), before: before?.state, after: after?.state,
        entityChanged: !sameEntity(before?.entity, after?.entity) };
    } else {
      const { before, after } = step.metadata.parts[i - step.blockCount];
      yield { kind: "part", before: before && clonePart(before), after: after && clonePart(after) };
    }
  }
}

export function exportHistoryEdit(step: HistoryStep): SceneEditSnapshot {
  const { entry, parts, workflow } = step.metadata;
  return {
    blocks: Array.from(step.blocks(), ({ before, after }) => after ? encodeBlock(after) :
      { x: before!.x, y: before!.y, z: before!.z, state: AIR }),
    ...(parts.length ? { partChanges: parts.map(({ id, after }): PartChange => after ? clonePart(after) : { id, removed: true }) } : {}),
    ...(entry ? { meta: readHistoryEntryMeta(entry) } : {}),
    ...(workflow ? { workflow: exportWorkflowState(workflow.after) } : {}),
  };
}

export function titleAtVersion(title: string, from: number, to: number, stepAt: (version: number) => HistoryStep) {
  if (to < from) {
    for (let version = from; version > to; version--) title = stepAt(version).metadata.entry?.title?.before ?? title;
  } else {
    for (let version = from + 1; version <= to; version++) title = stepAt(version).metadata.entry?.title?.after ?? title;
  }
  return title;
}

export type PatchParts = ScenePatch["parts"];
type PatchCells = ScenePatch["cells"];
type PatchWorkflow = ScenePatch["workflow"];

function patchCell({ before, after }: BlockDelta): PatchCells[number] {
  const { x, y, z } = (after ?? before)!;
  return freezeHistoryValue({ position: { x, y, z }, before: before && encodeBlock(before), after: after && encodeBlock(after) });
}

function patchParts(parts: readonly PartDelta[]): PatchParts {
  return freezeHistoryValue(parts.map(({ id, before, after }) => ({ id, before, after })));
}

function patchWorkflow(workflow: Delta<WorkflowStateRef>): PatchWorkflow {
  return freezeHistoryValue({ before: exportWorkflowState(workflow.before), after: exportWorkflowState(workflow.after) });
}

function appendPatch(from: SceneHead, to: SceneHead, step: HistoryStep): Extract<ScenePatch, { kind: "append" }> {
  const { workflow } = step.metadata;
  const patch = {
    from, to, kind: "append" as const, at: from.cursor,
    get edit() { return freezeHistoryValue(exportHistoryEdit(step)); },
    get cells() { return Object.freeze(Array.from(step.blocks(), patchCell)); },
    get parts() { return patchParts(step.metadata.parts); },
  };
  return Object.freeze(workflow ? Object.defineProperty(patch, "workflow", { enumerable: true, get: () => patchWorkflow(workflow) }) : patch);
}

function moveCells(steps: readonly HistoryStep[], forward: boolean): PatchCells {
  const net = new Map<string, BlockDelta>();
  for (const step of steps) for (const delta of step.blocks()) {
    const key = coordinateKey((delta.before ?? delta.after)!);
    const prior = net.get(key);
    net.set(key, { before: prior ? prior.before : forward ? delta.before : delta.after, after: forward ? delta.after : delta.before });
  }
  return Object.freeze(Array.from(net.values()).filter(({ before, after }) => !sameBlock(before, after)).map(patchCell));
}

export function movePatch(from: SceneHead, to: SceneHead, steps: readonly HistoryStep[], before: HistoryMetadata, after: HistoryMetadata): ScenePatch {
  const forward = from.cursor < to.cursor;
  const changedParts = new Set<string>();
  for (const step of steps) for (const part of step.metadata.parts) changedParts.add(part.id);
  const parts = Array.from(changedParts, id => ({ id, before: before.parts.get(id), after: after.parts.get(id) }))
    .filter(part => !samePart(part.before, part.after));
  const workflow = sameWorkflowRef(before.workflow, after.workflow) ? undefined : { before: before.workflow, after: after.workflow };
  return makeMovePatch(from, to, steps, forward, parts, workflow);
}

function makeMovePatch(from: SceneHead, to: SceneHead, steps: readonly HistoryStep[], forward: boolean, parts: readonly PartDelta[],
  workflow?: Delta<WorkflowStateRef>): ScenePatch {
  const patch = { from, to, kind: "move" as const,
    get cells() { return from.blockRevision === to.blockRevision ? Object.freeze([]) : moveCells(steps, forward); },
    get parts() { return patchParts(parts); },
  };
  return Object.freeze(workflow ? Object.defineProperty(patch, "workflow", { enumerable: true, get: () => patchWorkflow(workflow) }) : patch);
}
