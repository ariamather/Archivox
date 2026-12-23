import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { HistoryPoint } from "../../core/src/historyReplay.ts";
import { baseHistoryMetadata, freezeHistoryValue, HistoryEntity, HistoryStep, readHistoryEntryMeta, type HistoryMetadata,
  type StepMetadata, type StepPage, type WorkflowStateRef } from "../../core/src/historySteps.ts";
import { readPartChange, samePart, type ScenePart } from "../../core/src/parts.ts";
import { SCENE_PAGE_SIZE, SCENE_PAGE_VOLUME, scenePageCoordsFromKey, scenePageKey, scenePagePosition,
  type ScenePageCoords, type ScenePageKey, type ScenePageSnapshot } from "../../core/src/renderProtocol.ts";
import { ScenePage } from "../../core/src/scenePage.ts";
import { isRecord, sameEntity, validCoordinates } from "../../core/src/sceneValues.ts";
import { createPageReader, createPageReaderSync, pageCellAddress, writePage, writePageSync, type DecodedPage,
  type InternPageRecord, type InternPageRecordSync, type PageResidentOptions } from "./pageCodec.ts";
import { byteView, canonicalJsonBytes, checkedV6Length, checkRecordRawLength, compareBytes, hashToBytes, MAX_V6_IO_BYTES,
  parseCanonicalJson, recordRef, sameRecordRef, type Hash, type RecordReader, type RecordRef } from "./v6Records.ts";
import { DEFAULT_V6_FILE_LIMITS } from "./v6Container.ts";

export const V6_HISTORY_STEP = 6;
export const V6_HISTORY_CHECKPOINT = 7;
export const DEFAULT_V6_HISTORY_WORKING_BYTES = 256 * 1024 ** 2;

export type WriteHistoryWorkflow = (state: WorkflowStateRef) => Promise<Hash>;
export type ReadHistoryWorkflow = (hash: Hash) => Promise<WorkflowStateRef>;
export type WriteHistoryWorkflowSync = (state: WorkflowStateRef) => Hash;
export type ReadHistoryWorkflowSync = (hash: Hash) => WorkflowStateRef;
type RecordReaderSync = (ref: RecordRef) => Uint8Array;

export interface V6HistoryCheckpoint {
  readonly id: string;
  readonly version: number;
  readonly blockCount: number;
  readonly pageCount: number;
  readonly pageDirectory: RecordRef;
  readonly metadata: HistoryMetadata;
}

export interface V6HistoryBranch {
  readonly baseId: string;
  readonly cursor: number;
  readonly cursorId: string;
  readonly latest: number;
  readonly latestId: string;
}

export interface V6HistoryReadOptions extends PageResidentOptions {
  /** Cumulative bytes resolved through the record reader in this operation. Workflow and other
   * caller-owned lookups must participate in the caller's file-wide expansion budget.
   */
  readonly maxExpandedBytes?: number;
  /** Estimated bytes for one decoded step or checkpoint metadata, including branch IDs during iteration.
   * Defaults to 256 MiB. Independent workflow resolver allocations and results retained by the caller have their own budgets.
   */
  readonly maxHistoryWorkingBytes?: number;
  readonly signal?: AbortSignal;
}

const VERSION = 1;
const PAGE_DIRECTORY = 2;
const PAGE = 3;
const DICTIONARY = 4;
const BLOCK_ENTITY = 5;
const INLINE = 0;
const SHARDED = 1;
const SLICE = 2;
const TAG_BYTES = 2;
const SLICE_BYTES = MAX_V6_IO_BYTES - TAG_BYTES;
const SHARD_HEADER_BYTES = 42;
const REF_BYTES = 36;
const STEP_HEADER_BYTES = 48;
const CHECKPOINT_HEADER_BYTES = 64;
const PAGE_ROW_BYTES = 25 + 2 * REF_BYTES;
const ORDER_ROW_BYTES = 6;
const ORDER_BATCH = 4096;
const ORDER_WORKING_BYTES = 11; // Float64 codes, Uint16 change indices, and rounded-up seen bits.
const PAGE_WORKING_BYTES = 384; // Page key, identity set, descriptors, coords and arrays.
const SPARSE_CELL_WORKING_BYTES = 256; // Draft and final rows plus sparse dictionary slots.
const METADATA_ROW_WORKING_BYTES = 256; // List slots, row objects and identity/parent tables.
const ID_WORKING_BYTES = 96; // Retained branch identity and Set slot, before string payload.
const MAX_EXPANDED = Number(DEFAULT_V6_FILE_LIMITS.maxExpandedBytes);
const MAX_U32 = 0xffffffff;
const MIN_PAGE_COORD = Math.floor(Number.MIN_SAFE_INTEGER / SCENE_PAGE_SIZE);
const MAX_PAGE_COORD = Math.floor(Number.MAX_SAFE_INTEGER / SCENE_PAGE_SIZE);
// A single S1 part can carry 200,000 positions with three safe integer coordinates each.
const MAX_JSON_FIELD_BYTES = 32 * 1024 ** 2;

function invalid(field: string, code = "history_chain_invalid"): never {
  throw Object.assign(new RangeError(`Invalid v6 history ${field}`), { code });
}

function natural(value: number, field: string, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) invalid(field);
  return value;
}

class HistoryWorkingSet {
  readonly #limit: number;
  #used = 0;

  constructor(limit = DEFAULT_V6_HISTORY_WORKING_BYTES) {
    this.#limit = natural(limit, "working-set limit");
    if (!this.#limit) invalid("working-set limit");
  }

  get remaining() { return this.#limit - this.#used; }

  fork(): HistoryWorkingSet {
    const copy = new HistoryWorkingSet(this.#limit);
    copy.#used = this.#used;
    return copy;
  }

  check(bytes: number, field: string): void {
    if (bytes > this.remaining) {
      const message = `V6 history ${field} exceeds the working-set budget of ${this.#limit} bytes ` +
        `(needs ${bytes} bytes with ${this.remaining} bytes remaining). Raise maxHistoryWorkingBytes or use a smaller history range.`;
      throw Object.assign(new RangeError(message), { code: "history_budget_exceeded" });
    }
  }

  reserve(bytes: number, field: string): void {
    this.check(bytes, field);
    this.#used += bytes;
  }
}

function identity(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) invalid("identity");
  return value;
}

function checkRef(ref: RecordRef, type: number): RecordRef {
  if (!ref || ref.type !== type || ref.rawBytes < 1) invalid("record reference type or length");
  checkRecordRawLength(type, ref.rawBytes);
  hashToBytes(ref.hash);
  return Object.freeze({ type, hash: ref.hash, rawBytes: ref.rawBytes });
}

function putRef(raw: Uint8Array, at: number, ref: RecordRef): void {
  raw.set(hashToBytes(ref.hash), at);
  byteView(raw).setUint32(at + 32, ref.rawBytes, true);
}

function getRef(raw: Uint8Array, at: number, type: number): RecordRef {
  return checkRef({ type, hash: bytesToHex(raw.subarray(at, at + 32)), rawBytes: byteView(raw).getUint32(at + 32, true) }, type);
}

function optionalPageRef(raw: Uint8Array, at: number): RecordRef | null {
  if (raw.subarray(at, at + REF_BYTES).every(byte => byte === 0)) return null;
  return getRef(raw, at, PAGE);
}

type WriteRequest =
  | { kind: "record"; type: number; raw: Uint8Array }
  | { kind: "page"; snapshot: ScenePageSnapshot }
  | { kind: "workflow"; state: WorkflowStateRef };
type HistoryWrite<T> = Generator<WriteRequest, T, RecordRef | Hash | null>;

function* writeRecord(type: number, raw: Uint8Array): HistoryWrite<RecordRef> {
  const expected = recordRef(type, raw);
  return checkedInternResult(expected, (yield { kind: "record", type, raw }) as RecordRef);
}

function checkedInternResult(expected: RecordRef, actual: RecordRef): RecordRef {
  if (!sameRecordRef(expected, actual)) invalid("interned record reference");
  return actual;
}

async function runWrite<T>(encoder: HistoryWrite<T>, intern: InternPageRecord, workflow: WriteHistoryWorkflow,
  options?: PageResidentOptions): Promise<T> {
  const putPageRecord: InternPageRecord = async (type, raw) => checkedInternResult(recordRef(type, raw), await intern(type, raw));
  let next = encoder.next();
  while (!next.done) {
    const request = next.value;
    switch (request.kind) {
      case "record": next = encoder.next(await intern(request.type, request.raw)); break;
      case "page": next = encoder.next(await writePage(request.snapshot, putPageRecord, options)); break;
      case "workflow": next = encoder.next(await workflow(request.state)); break;
    }
  }
  return next.value;
}

function runWriteSync<T>(encoder: HistoryWrite<T>, intern: InternPageRecordSync, workflow: WriteHistoryWorkflowSync,
  options?: PageResidentOptions): T {
  const putPageRecord: InternPageRecordSync = (type, raw) => checkedInternResult(recordRef(type, raw), intern(type, raw));
  let next = encoder.next();
  while (!next.done) {
    const request = next.value;
    switch (request.kind) {
      case "record": next = encoder.next(intern(request.type, request.raw)); break;
      case "page": next = encoder.next(writePageSync(request.snapshot, putPageRecord, options)); break;
      case "workflow": next = encoder.next(workflow(request.state)); break;
    }
  }
  return next.value;
}

function readBudget({ maxExpandedBytes = MAX_EXPANDED, signal }: V6HistoryReadOptions) {
  let remaining = natural(maxExpandedBytes, "expansion limit", MAX_EXPANDED);
  if (!remaining) invalid("expansion limit");
  function charge(ref: RecordRef) {
    signal?.throwIfAborted();
    remaining -= ref.rawBytes;
    if (remaining < 0) invalid("expansion budget", "history_budget_exceeded");
  }
  function accept(ref: RecordRef, raw: Uint8Array) {
    signal?.throwIfAborted();
    if (!(raw instanceof Uint8Array) || raw.length !== ref.rawBytes) invalid("returned record length");
    return raw;
  }
  return { charge, accept };
}

function checkedReader(read: RecordReader, options: V6HistoryReadOptions): RecordReader {
  const budget = readBudget(options);
  return async ref => {
    budget.charge(ref);
    return budget.accept(ref, await read(ref));
  };
}

function checkedReaderSync(read: RecordReaderSync, options: V6HistoryReadOptions): RecordReaderSync {
  const budget = readBudget(options);
  return ref => {
    budget.charge(ref);
    return budget.accept(ref, read(ref));
  };
}

type ReadRequest =
  | { kind: "record"; ref: RecordRef }
  | { kind: "page"; ref: RecordRef; working: StepPageWorkingSet }
  | { kind: "workflow"; hash: Hash };
type HistoryRead<T> = Generator<ReadRequest, T, Uint8Array | DecodedPage | WorkflowStateRef>;

function* readRecord(ref: RecordRef): HistoryRead<Uint8Array> {
  return (yield { kind: "record", ref }) as Uint8Array;
}

function* readWorkflow(hash: Hash): HistoryRead<WorkflowStateRef> {
  return (yield { kind: "workflow", hash }) as WorkflowStateRef;
}

async function runRead<T>(decoder: HistoryRead<T>, read: RecordReader, workflow: ReadHistoryWorkflow,
  pageOptions?: V6HistoryReadOptions): Promise<T> {
  let pageWorking: StepPageWorkingSet;
  const pages = createPageReader(ref => {
    pageWorking.charge(ref);
    return read(ref);
  }, pageOptions?.maxExpandedBytes, pageOptions);
  let next = decoder.next();
  while (!next.done) {
    const request = next.value;
    switch (request.kind) {
      case "record": next = decoder.next(await read(request.ref)); break;
      case "page":
        pageWorking = request.working;
        next = decoder.next(await pages.readPage(request.ref));
        break;
      case "workflow": next = decoder.next(await workflow(request.hash)); break;
    }
  }
  return next.value;
}

function runReadSync<T>(decoder: HistoryRead<T>, read: RecordReaderSync, workflow: ReadHistoryWorkflowSync,
  pageOptions?: V6HistoryReadOptions): T {
  let pageWorking: StepPageWorkingSet;
  const pages = createPageReaderSync(ref => {
    pageWorking.charge(ref);
    return read(ref);
  }, pageOptions?.maxExpandedBytes, pageOptions);
  let next = decoder.next();
  while (!next.done) {
    const request = next.value;
    switch (request.kind) {
      case "record": next = decoder.next(read(request.ref)); break;
      case "page":
        pageWorking = request.working;
        next = decoder.next(pages.readPage(request.ref));
        break;
      case "workflow": next = decoder.next(workflow(request.hash)); break;
    }
  }
  return next.value;
}

function tagged(kind: number): Uint8Array {
  const raw = new Uint8Array(MAX_V6_IO_BYTES);
  raw[0] = VERSION;
  raw[1] = kind;
  return raw;
}

// Inline or one level of fixed-size slices in the same record type.
class BodyWriter {
  readonly #type: number;
  readonly #digest = sha256.create();
  readonly #refs: RecordRef[] = [];
  #raw = tagged(INLINE);
  #used = TAG_BYTES;
  #total = 0;

  constructor(type: number) { this.#type = type; }

  *push(part: Uint8Array): HistoryWrite<void> {
    this.#total = natural(this.#total + part.length, "body size", MAX_EXPANDED);
    for (let at = 0; at < part.length;) {
      if (this.#used === this.#raw.length) {
        yield* this.#writeSlice(this.#raw);
        this.#raw = tagged(SLICE);
        this.#used = TAG_BYTES;
      }
      const size = Math.min(this.#raw.length - this.#used, part.length - at);
      this.#raw.set(part.subarray(at, at + size), this.#used);
      this.#used += size;
      at += size;
    }
  }

  *#writeSlice(raw: Uint8Array): HistoryWrite<void> {
    raw[1] = SLICE;
    this.#digest.update(raw.subarray(TAG_BYTES));
    this.#refs.push(yield* writeRecord(this.#type, raw));
  }

  *finish(): HistoryWrite<RecordRef> {
    const raw = this.#raw.slice(0, this.#used);
    if (!this.#refs.length) return yield* writeRecord(this.#type, raw);
    yield* this.#writeSlice(raw);
    const root = new Uint8Array(SHARD_HEADER_BYTES + REF_BYTES * this.#refs.length);
    root.set([VERSION, SHARDED]);
    byteView(root).setBigUint64(TAG_BYTES, BigInt(this.#total), true);
    root.set(this.#digest.digest(), 10);
    this.#refs.forEach((ref, i) => putRef(root, SHARD_HEADER_BYTES + i * REF_BYTES, ref));
    return yield* writeRecord(this.#type, root);
  }
}

class BodySlices {
  readonly #root: Uint8Array;
  readonly #type: number;
  readonly #digest = sha256.create();
  #offset = SHARD_HEADER_BYTES;
  #remaining: number;

  constructor(root: Uint8Array, type: number, length: number) {
    this.#root = root;
    this.#type = type;
    this.#remaining = length;
  }

  *next(): HistoryRead<Uint8Array> {
    if (!this.#remaining) invalid("truncated slices");
    const size = Math.min(this.#remaining, SLICE_BYTES);
    const ref = getRef(this.#root, this.#offset, this.#type);
    if (ref.rawBytes !== size + TAG_BYTES) invalid("slice length");
    const raw = yield* readRecord(ref);
    if (raw[0] !== VERSION || raw[1] !== SLICE) invalid("slice version or kind");
    const bytes = raw.subarray(TAG_BYTES);
    this.#digest.update(bytes);
    this.#offset += REF_BYTES;
    this.#remaining -= size;
    return bytes;
  }

  finish(): void {
    if (this.#remaining) invalid("unexpected slice tail");
    if (compareBytes(this.#digest.digest(), this.#root.subarray(10, SHARD_HEADER_BYTES))) invalid("ordered slice digest");
  }
}

class BodyReader {
  #at = 0;
  #bytes: Uint8Array;
  #remaining: number;
  readonly #slices: BodySlices | undefined;

  constructor(length: number, bytes: Uint8Array, slices?: BodySlices) {
    this.#remaining = length;
    this.#bytes = bytes;
    this.#slices = slices;
  }

  get remaining() { return this.#remaining; }

  *take(length: number): HistoryRead<Uint8Array> {
    if (length > this.#remaining) invalid("truncated body");
    this.#remaining -= length;
    const end = this.#at + length;
    if (end <= this.#bytes.length) {
      const bytes = this.#bytes.subarray(this.#at, end);
      this.#at = end;
      return bytes;
    }
    const result = new Uint8Array(length);
    for (let used = 0; used < length;) {
      const size = Math.min(length - used, this.#bytes.length - this.#at);
      result.set(this.#bytes.subarray(this.#at, this.#at + size), used);
      this.#at += size;
      used += size;
      if (used < length) {
        if (!this.#slices) invalid("truncated slices");
        this.#bytes = yield* this.#slices.next();
        this.#at = 0;
      }
    }
    return result;
  }

  finish(): void {
    if (this.remaining || this.#at !== this.#bytes.length) invalid("unexpected body tail");
    this.#slices?.finish();
  }
}

function* readBody(type: number, ref: RecordRef, limit: number, working: HistoryWorkingSet): HistoryRead<BodyReader> {
  const root = checkRef(ref, type);
  working.reserve(root.rawBytes + 512, "record body");
  const raw = yield* readRecord(root);
  if (raw[0] !== VERSION) invalid("record version");
  if (raw[1] === INLINE && raw.length <= MAX_V6_IO_BYTES) {
    return new BodyReader(raw.length - TAG_BYTES, raw.subarray(TAG_BYTES));
  }
  if (raw[1] !== SHARDED || raw.length < SHARD_HEADER_BYTES) invalid("root kind or length");
  const length = checkedV6Length(byteView(raw).getBigUint64(TAG_BYTES, true), BigInt(limit), "history body size");
  if (length <= SLICE_BYTES || raw.length !== SHARD_HEADER_BYTES + Math.ceil(length / SLICE_BYTES) * REF_BYTES) {
    invalid("shard directory size");
  }
  working.reserve(2 * MAX_V6_IO_BYTES, "record slice buffers");
  return new BodyReader(length, new Uint8Array(0), new BodySlices(raw, type, length));
}

function* writeJson(body: BodyWriter, value: unknown): HistoryWrite<void> {
  const raw = canonicalJsonBytes(value);
  const length = new Uint8Array(4);
  byteView(length).setUint32(0, natural(raw.length, "JSON field size", MAX_JSON_FIELD_BYTES), true);
  yield* body.push(length);
  yield* body.push(raw);
}

// Charge raw capture before joining slices, then estimate the shape the JSON parser and validator will materialize.
function* readJson<T>(body: BodyReader, working: HistoryWorkingSet, decode: (value: unknown) => T): HistoryRead<T> {
  const length = natural(byteView(yield* body.take(4)).getUint32(0, true), "JSON field size", MAX_JSON_FIELD_BYTES);
  if (length > body.remaining) invalid("truncated metadata payload");
  working.reserve(4 * length, "metadata payload");
  const raw = yield* body.take(length);
  let opens = 0, separators = 0, quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const byte = raw[i];
    if (byte === 0x22) quoted = !quoted;
    else if (quoted && byte === 0x5c) i++;
    else if (!quoted && (byte === 0x7b || byte === 0x5b)) opens++;
    else if (!quoted && (byte === 0x2c || byte === 0x3a)) separators++;
  }
  working.check(6 * length + 96 * opens + 24 * separators, "metadata parsing");
  return decode(parseCanonicalJson(raw));
}

function exactJson(wire: unknown, value: unknown, field: string): void {
  if (compareBytes(canonicalJsonBytes(wire), canonicalJsonBytes(value))) invalid(field);
}

function entry(value: unknown) {
  if (value === null) return undefined;
  const result = readHistoryEntryMeta(value);
  exactJson(value, result, "entry metadata");
  return result;
}

function title(value: unknown): string | undefined {
  if (value === null) return undefined;
  if (typeof value !== "string" || value.length > 1024 || !value.trim()) invalid("title");
  return value;
}

function part(value: unknown): ScenePart {
  const result = readPartChange(value);
  if ("removed" in result) invalid("part value");
  exactJson(value, result, "part metadata");
  return freezeHistoryValue(result);
}

function tuple(value: unknown, length: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length !== length) invalid("metadata row");
  return value;
}

function workflowHash(value: unknown): Hash {
  if (typeof value !== "string") invalid("workflow hash");
  hashToBytes(value);
  return value;
}

function* stepInfo(step: HistoryStep): HistoryWrite<unknown> {
  const { entry, previousEntry, title, workflow } = step.metadata;
  return { id: step.id, parentId: step.parentId, entry: entry ?? null, previousEntry: previousEntry ?? null,
    title: title ? [title.before ?? null, title.after ?? null] : null,
    ...(workflow && { workflow: { before: workflowHash(yield { kind: "workflow", state: workflow.before }),
      after: workflowHash(yield { kind: "workflow", state: workflow.after }) } }) };
}

function readStepInfo(value: unknown) {
  if (!isRecord(value)) invalid("step metadata");
  const id = identity(value.id), parentId = identity(value.parentId);
  const { workflow } = value;
  if (id === parentId) invalid("step parent cycle");
  const current = entry(value.entry), previous = entry(value.previousEntry);
  let change: StepMetadata["title"];
  if (value.title !== null) {
    const [before, after] = tuple(value.title, 2);
    change = { before: title(before), after: title(after) };
  }
  if (change?.after !== current?.title?.after || (change !== undefined) !== (current?.title !== undefined)) invalid("entry title delta");
  let hashes: { before: Hash; after: Hash } | undefined;
  if (workflow !== undefined) {
    if (!isRecord(workflow)) invalid("workflow delta");
    hashes = { before: workflowHash(workflow.before), after: workflowHash(workflow.after) };
    if (hashes.before === hashes.after) invalid("workflow delta");
  }
  exactJson(value, { id, parentId, entry: current ?? null, previousEntry: previous ?? null,
    title: change ? [change.before ?? null, change.after ?? null] : null, ...(hashes && { workflow: hashes }) }, "step metadata fields");
  return { id, parentId, entry: current, previousEntry: previous, title: change, hashes };
}

function guideRow(wire: unknown): StepMetadata["guideParents"][number] {
  const [key, value] = tuple(wire, 2);
  const id = identity(key), parent = value === null ? undefined : identity(value);
  if (id === parent) invalid("guide parent cycle");
  return { id, parent };
}

function* readList<T>(body: BodyReader, working: HistoryWorkingSet, count: number, decode: (wire: unknown) => T,
  id: (value: T) => string): HistoryRead<T[]> {
  if (count > Math.floor(body.remaining / 5)) invalid("metadata row count");
  const list: T[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < count; i++) {
    const row = yield* readJson(body, working, decode);
    const key = id(row);
    if (seen.has(key)) invalid("duplicate metadata identity");
    seen.add(key);
    list.push(row);
  }
  return list;
}

function reserveMetadata(body: BodyReader, working: HistoryWorkingSet, count: number, geometryBytes = 0): void {
  if ((count + 1) * 5 + geometryBytes > body.remaining) invalid("metadata or geometry byte count");
  working.reserve(count * METADATA_ROW_WORKING_BYTES, "metadata row counts");
}

function partDelta(wire: unknown): StepMetadata["parts"][number] {
  const [key, from, to] = tuple(wire, 3);
  const id = identity(key), before = from === null ? undefined : part(from), after = to === null ? undefined : part(to);
  if ((before && before.id !== id) || (after && after.id !== id) || samePart(before, after)) invalid("part delta");
  return { id, before, after };
}

type Snapshot = ScenePageSnapshot | null;
type Sides = Readonly<{ before: Snapshot; after: Snapshot }>;
type SparsePage = Extract<StepPage, { kind: "sparse" }>;
type SparseRow = Readonly<{ index: number; before?: string; after?: string; beforeEntity?: HistoryEntity; afterEntity?: HistoryEntity }>;
type PageChanges = Readonly<{ indices: Uint16Array; added: number; removed: number; sparse?: readonly SparseRow[] }>;

function pageCoords(key: ScenePageKey): ScenePageCoords {
  const coords = scenePageCoordsFromKey(key);
  for (const axis of [coords.px, coords.py, coords.pz]) {
    if (!Number.isSafeInteger(axis) || axis < MIN_PAGE_COORD || axis > MAX_PAGE_COORD) invalid("page coordinate");
  }
  if (scenePageKey(coords) !== key) invalid("page key");
  return coords;
}

// Sparse sides contain only the non-air blocks at the changed indices. The existing page codec supplies
// their immutable dictionaries and BE references just as it does for full (dense) page sides.
function sparseSide(page: SparsePage, coords: ScenePageCoords, side: "before" | "after"): Snapshot {
  const palette: string[] = [];
  const ids = new Map<string, number>();
  const stateIds = new Uint16Array(SCENE_PAGE_VOLUME);
  const entities = [];
  let nonEmptyCount = 0, last = -1;
  for (const row of page.cells) {
    natural(row.index, "sparse local index", SCENE_PAGE_VOLUME - 1);
    if (row.index <= last) invalid("sparse index order");
    last = row.index;
    const id = natural(row[side], "sparse dictionary ID", page.dictionary.length);
    const entity = row[side === "before" ? "beforeEntity" : "afterEntity"];
    if (!id) {
      if (entity) invalid("sparse block entity on air");
      continue;
    }
    const state = page.dictionary[id - 1];
    let projected = ids.get(state);
    if (projected === undefined) {
      projected = palette.push(state);
      ids.set(state, projected);
    }
    stateIds[row.index] = projected;
    nonEmptyCount++;
    if (entity) entities.push({ index: row.index, bytes: entity.copy() });
  }
  return nonEmptyCount ? { ...coords, palette, stateIds, nonEmptyCount, entities } : null;
}

function inspectSides({ before, after }: Sides, sparse: boolean, captureRow?: (count: number) => void): PageChanges {
  const beforeBE = new Map(before?.entities?.map(({ index, bytes }) => [index, bytes]));
  const afterBE = new Map(after?.entities?.map(({ index, bytes }) => [index, bytes]));
  const indices = new Uint16Array(SCENE_PAGE_VOLUME);
  const rows: SparseRow[] | undefined = captureRow && [];
  let count = 0, added = 0, removed = 0;
  // Sparse sides are built directly from occupied cells or decoded by the page codec,
  // which checks the complete cell data against each side's independent occupancy.
  let beforeLeft = before?.nonEmptyCount ?? 0, afterLeft = after?.nonEmptyCount ?? 0;
  for (let index = 0; index < SCENE_PAGE_VOLUME && (!sparse || beforeLeft > 0 || afterLeft > 0); index++) {
    const from = before?.palette[before.stateIds[index] - 1], to = after?.palette[after.stateIds[index] - 1];
    if (from === undefined && to === undefined) continue;
    if (sparse) {
      if (from !== undefined) beforeLeft--;
      if (to !== undefined) afterLeft--;
    }
    const a = beforeBE.get(index), b = afterBE.get(index), equalBE = sameEntity(a, b);
    if (from === to && equalBE) {
      if (sparse) invalid("unchanged sparse cell");
      continue;
    }
    indices[count++] = index;
    if (from === undefined) added++;
    if (to === undefined) removed++;
    if (rows) {
      captureRow!(count);
      const beforeEntity = a && new HistoryEntity(a);
      rows.push({ index, before: from, after: to, beforeEntity, afterEntity: equalBE ? beforeEntity : b && new HistoryEntity(b) });
    }
  }
  if (sparse && (beforeLeft !== 0 || afterLeft !== 0)) invalid("sparse side occupancy");
  if (!count) invalid("empty page change");
  return { indices: indices.slice(0, count), added, removed, sparse: rows };
}

class ChangedOrder {
  readonly #pages: { indices: Uint16Array; seen: Uint8Array }[] = [];
  count = 0;
  added = 0;
  removed = 0;

  add({ indices, added, removed }: PageChanges) {
    this.count += indices.length;
    this.added += added;
    this.removed += removed;
    this.#pages.push({ indices, seen: new Uint8Array(Math.ceil(indices.length / 8)) });
  }

  claim(ordinal: number, index: number): number {
    const page = this.#pages[ordinal];
    if (!page) invalid("order page ordinal");
    const { indices, seen } = page;
    let low = 0, high = indices.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (indices[mid] < index) low = mid + 1;
      else high = mid;
    }
    const slot = low >>> 3, mask = 1 << (low & 7);
    if (indices[low] !== index || (seen[slot] & mask)) invalid("duplicate or unchanged cell in order");
    seen[slot] |= mask;
    return low;
  }

  checkCounts(header: { blockCount: number; added: number; removed: number }) {
    if (this.count !== header.blockCount || this.added !== header.added || this.removed !== header.removed) invalid("step change counts");
  }
}

function pageRow(coords: ScenePageCoords, sparse: boolean, before: RecordRef | null, after: RecordRef | null): Uint8Array {
  const raw = new Uint8Array(PAGE_ROW_BYTES), view = byteView(raw);
  view.setBigInt64(0, BigInt(coords.px), true);
  view.setBigInt64(8, BigInt(coords.py), true);
  view.setBigInt64(16, BigInt(coords.pz), true);
  raw[24] = sparse ? 0 : 1;
  if (before) putRef(raw, 25, before);
  if (after) putRef(raw, 25 + REF_BYTES, after);
  return raw;
}

function readPageRow(raw: Uint8Array) {
  const view = byteView(raw);
  const coord = (at: number) => {
    const axis = view.getBigInt64(at, true);
    if (axis < BigInt(MIN_PAGE_COORD) || axis > BigInt(MAX_PAGE_COORD)) invalid("page coordinate");
    return Number(axis);
  };
  const coords = { px: coord(0), py: coord(8), pz: coord(16) };
  const key = scenePageKey(coords);
  const before = optionalPageRef(raw, 25), after = optionalPageRef(raw, 25 + REF_BYTES);
  if (raw[24] > 1 || (!before && !after) || (before && after && before.hash === after.hash)) invalid("page change references or kind");
  return { key, coords, sparse: raw[24] === 0, before, after };
}

function sceneSnapshot(coords: ScenePageCoords, decoded: DecodedPage): ScenePageSnapshot {
  const stateIds = decoded.copyStateIds();
  // The lowest legal page starts one cell below the safe-integer range.
  if (Math.min(coords.px, coords.py, coords.pz) === MIN_PAGE_COORD) {
    stateIds.forEach((id, index) => {
      if (!id) return;
      const { x, y, z } = scenePagePosition(coords, index);
      if (!validCoordinates(x, y, z)) invalid("unsafe cell position");
    });
  }
  return { ...coords, nonEmptyCount: decoded.nonEmptyCount, palette: decoded.palette,
    stateIds, entities: decoded.copyBlockEntities() };
}

function* readPageSide(ref: RecordRef | null, coords: ScenePageCoords, working: StepPageWorkingSet): HistoryRead<Snapshot> {
  return ref && sceneSnapshot(coords, (yield { kind: "page", ref, working }) as DecodedPage);
}

function* writePageSide(snapshot: Snapshot): HistoryWrite<RecordRef | null> {
  return snapshot && ((yield { kind: "page", snapshot }) as RecordRef | null);
}

function corePage(snapshot: Snapshot) {
  return snapshot ? ScenePage.fromSnapshot(snapshot).seal()!.view : null;
}

type StepHeader = Pick<HistoryStep, "version" | "blockCount" | "added" | "removed" | "bytes" | "checkpointBytes"> & {
  pageCount: number; partCount: number; guideCount: number;
};

function stepHeader(step: HistoryStep): Uint8Array {
  const raw = new Uint8Array(STEP_HEADER_BYTES), view = byteView(raw);
  view.setBigUint64(0, BigInt(natural(step.version, "step version")), true);
  view.setBigUint64(8, BigInt(natural(step.bytes, "step bytes")), true);
  view.setBigUint64(16, BigInt(natural(step.checkpointBytes, "checkpoint bytes")), true);
  const counts = [step.pages.length, step.blockCount, step.added, step.removed, step.metadata.parts.length, step.metadata.guideParents.length];
  counts.forEach((count, i) => view.setUint32(24 + 4 * i, natural(count, "step count", MAX_U32), true));
  decodeStepHeader(raw);
  return raw;
}

function decodeStepHeader(raw: Uint8Array): StepHeader {
  const view = byteView(raw), size = (at: number) => checkedV6Length(view.getBigUint64(at, true), BigInt(Number.MAX_SAFE_INTEGER), "history step integer");
  const version = size(0), bytes = size(8), checkpointBytes = size(16);
  const pageCount = view.getUint32(24, true), blockCount = view.getUint32(28, true);
  const added = view.getUint32(32, true), removed = view.getUint32(36, true);
  if (!version || pageCount > blockCount || blockCount > pageCount * SCENE_PAGE_VOLUME || added + removed > blockCount) invalid("step header counts or version");
  return { version, bytes, checkpointBytes, pageCount, blockCount, added, removed,
    partCount: view.getUint32(40, true), guideCount: view.getUint32(44, true) };
}

function* orderBytes(step: HistoryStep, ordinals: ReadonlyMap<ScenePageKey, number>, order: ChangedOrder): Generator<Uint8Array> {
  for (let start = 0; start < step.blockCount; start += ORDER_BATCH) {
    const count = Math.min(ORDER_BATCH, step.blockCount - start);
    const raw = new Uint8Array(count * ORDER_ROW_BYTES), view = byteView(raw);
    for (let i = 0; i < count; i++) {
      const { x, y, z } = step.positionAt(start + i);
      const address = pageCellAddress(x, y, z), ordinal = ordinals.get(scenePageKey(address));
      if (ordinal === undefined) invalid("order position");
      order.claim(ordinal, address.index);
      view.setUint32(i * ORDER_ROW_BYTES, ordinal, true);
      view.setUint16(i * ORDER_ROW_BYTES + 4, address.index, true);
    }
    yield raw;
  }
}

/** Writes the S1 transaction, keeping both page forms and the original first-touch order. */
export function writeV6HistoryStep(step: HistoryStep, intern: InternPageRecord, writeWorkflow: WriteHistoryWorkflow,
  options: PageResidentOptions = {}): Promise<RecordRef> {
  return runWrite(encodeStep(step), intern, writeWorkflow, options);
}

export function writeV6HistoryStepSync(step: HistoryStep, intern: InternPageRecordSync, writeWorkflow: WriteHistoryWorkflowSync,
  options: PageResidentOptions = {}): RecordRef {
  return runWriteSync(encodeStep(step), intern, writeWorkflow, options);
}

function* encodeStep(step: HistoryStep): HistoryWrite<RecordRef> {
  const body = new BodyWriter(V6_HISTORY_STEP);
  yield* body.push(stepHeader(step));
  const info = yield* stepInfo(step);
  readStepInfo(info);
  yield* writeJson(body, info);
  for (const { id, before, after } of step.metadata.parts) yield* writeJson(body, [id, before ?? null, after ?? null]);
  for (const { id, parent } of step.metadata.guideParents) yield* writeJson(body, [id, parent ?? null]);
  const order = new ChangedOrder(), ordinals = new Map<ScenePageKey, number>();
  for (const page of step.pages) {
    const coords = pageCoords(page.key);
    if (ordinals.has(page.key)) invalid("duplicate page key");
    ordinals.set(page.key, ordinals.size);
    const sparse = page.kind === "sparse";
    const sides = sparse ? { before: sparseSide(page, coords, "before"), after: sparseSide(page, coords, "after") } :
      { before: page.before?.exportSnapshot() ?? null, after: page.after?.exportSnapshot() ?? null };
    const changes = inspectSides(sides, sparse);
    if (sparse && changes.indices.length !== page.cells.length) invalid("empty sparse cell");
    for (const side of [sides.before, sides.after]) if (side && scenePageKey(side) !== page.key) invalid("page side key");
    order.add(changes);
    const before = yield* writePageSide(sides.before);
    const after = yield* writePageSide(sides.after);
    yield* body.push(pageRow(coords, sparse, before, after));
  }
  order.checkCounts(step);
  for (const bytes of orderBytes(step, ordinals, order)) yield* body.push(bytes);
  return yield* body.finish();
}

class SparseDraft {
  readonly #key: ScenePageKey;
  readonly #rows: readonly SparseRow[];
  readonly #dictionary = new Map<string, number>();
  readonly #cells: SparsePage["cells"][number][];

  constructor(key: ScenePageKey, rows: readonly SparseRow[]) {
    this.#key = key;
    this.#rows = rows;
    this.#cells = new Array(rows.length);
  }

  claim(slot: number) {
    const { index, before, after, beforeEntity, afterEntity } = this.#rows[slot];
    this.#cells[slot] = { index, before: this.#id(before), after: this.#id(after), beforeEntity, afterEntity };
  }

  #id(state: string | undefined): number {
    if (state === undefined) return 0;
    const known = this.#dictionary.get(state);
    if (known !== undefined) return known;
    const id = this.#dictionary.size + 1;
    this.#dictionary.set(state, id);
    return id;
  }

  finish(): SparsePage {
    return freezeHistoryValue({ kind: "sparse", key: this.#key, dictionary: [...this.#dictionary.keys()], cells: this.#cells });
  }
}

// Only the retained charge crosses page rows. Both sides of the current row may coexist while it is converted.
class StepPageWorkingSet {
  readonly #step: HistoryWorkingSet;
  #temporary = SCENE_PAGE_VOLUME * Uint16Array.BYTES_PER_ELEMENT;
  #retained = 0;

  constructor(step: HistoryWorkingSet) { this.#step = step; }

  charge(ref: RecordRef): void {
    if (ref.type === PAGE) {
      this.#temporary += 32 * 1024 + 24 * ref.rawBytes;
    } else if (ref.type === DICTIONARY) {
      this.#temporary += 16 * ref.rawBytes;
      this.#retained += 2 * ref.rawBytes;
    } else if (ref.type === BLOCK_ENTITY) {
      this.#temporary += 5 * ref.rawBytes + 384;
      this.#retained += ref.rawBytes + 128;
    }
    this.#check("page, dictionary or block entity");
  }

  sparseCell(): void {
    this.#retained += SPARSE_CELL_WORKING_BYTES;
    this.#check("sparse cell rows");
  }

  retain(side: Snapshot, sparse: boolean): void {
    if (!side) return;
    this.#retained += 128 * side.palette.length;
    if (!sparse) {
      this.#retained += 2048;
      if (side.nonEmptyCount !== SCENE_PAGE_VOLUME || side.palette.length !== 1) {
        this.#retained += Math.min(8192, 64 * side.nonEmptyCount);
      }
    }
    this.#check("decoded page sides");
  }

  #check(field: string): void { this.#step.check(this.#temporary + this.#retained, field); }

  finish(): void { this.#step.reserve(this.#retained, "retained page data"); }
}

function geometryBytes(header: StepHeader): number {
  // The count fields are u32 and each wire row width is fixed, so products and their sum are safe integers.
  return header.pageCount * PAGE_ROW_BYTES + header.blockCount * ORDER_ROW_BYTES;
}

function* readStepPages(body: BodyReader, header: StepHeader, working: HistoryWorkingSet):
  HistoryRead<{ pages: StepPage[]; codes: Float64Array }> {
  if (body.remaining !== geometryBytes(header)) invalid("page or order byte count");
  const order = new ChangedOrder(), keys = new Set<ScenePageKey>(), staged: (StepPage | SparseDraft)[] = [];
  for (let i = 0; i < header.pageCount; i++) {
    const row = readPageRow(yield* body.take(PAGE_ROW_BYTES));
    if (keys.has(row.key)) invalid("duplicate page key");
    keys.add(row.key);
    const pageWorking = new StepPageWorkingSet(working);
    const before = yield* readPageSide(row.before, row.coords, pageWorking);
    const after = yield* readPageSide(row.after, row.coords, pageWorking);
    pageWorking.retain(before, row.sparse);
    pageWorking.retain(after, row.sparse);
    const delta = inspectSides({ before, after }, row.sparse, row.sparse ? count => {
      if (order.count + count > header.blockCount) invalid("step change counts");
      pageWorking.sparseCell();
    } : undefined);
    order.add(delta);
    if (order.count > header.blockCount || order.added > header.added || order.removed > header.removed) invalid("step change counts");
    staged.push(delta.sparse ? new SparseDraft(row.key, delta.sparse) :
      Object.freeze({ kind: "dense", key: row.key, before: corePage(before), after: corePage(after) }));
    pageWorking.finish();
  }
  order.checkCounts(header);
  const codes = new Float64Array(header.blockCount);
  for (let start = 0; start < codes.length; start += ORDER_BATCH) {
    const count = Math.min(ORDER_BATCH, codes.length - start);
    const view = byteView(yield* body.take(count * ORDER_ROW_BYTES));
    for (let i = 0; i < count; i++) {
      const at = i * ORDER_ROW_BYTES;
      const ordinal = view.getUint32(at, true), index = view.getUint16(at + 4, true);
      const slot = order.claim(ordinal, index);
      const page = staged[ordinal];
      if (page instanceof SparseDraft) page.claim(slot);
      codes[start + i] = ordinal * SCENE_PAGE_VOLUME + index;
    }
  }
  return { pages: staged.map(page => page instanceof SparseDraft ? page.finish() : page), codes };
}

export async function readV6HistoryStep(ref: RecordRef, read: RecordReader, workflow: ReadHistoryWorkflow,
  options: V6HistoryReadOptions = {}): Promise<HistoryStep> {
  const working = new HistoryWorkingSet(options.maxHistoryWorkingBytes);
  return runRead(decodeStep(ref, options, working), checkedReader(read, options), workflow, options);
}

/** Project entry identity and metadata from a content-verified step root and its prefix slices. */
export async function readV6HistoryStepEntry(ref: RecordRef, read: RecordReader, options: V6HistoryReadOptions = {}) {
  const working = new HistoryWorkingSet(options.maxHistoryWorkingBytes);
  return runRead(decodeStepEntry(ref, options, working), checkedReader(read, options), () => invalid("entry projection dependency"));
}

function* decodeStepEntry(ref: RecordRef, options: V6HistoryReadOptions, working: HistoryWorkingSet) {
  const body = yield* readBody(V6_HISTORY_STEP, ref, options.maxExpandedBytes ?? MAX_EXPANDED, working);
  const { version } = decodeStepHeader(yield* body.take(STEP_HEADER_BYTES));
  const { id, parentId, entry } = yield* readJson(body, working, readStepInfo);
  options.signal?.throwIfAborted();
  return Object.freeze({ id, parentId, version, entry });
}

export function readV6HistoryStepSync(ref: RecordRef, read: RecordReaderSync, workflow: ReadHistoryWorkflowSync,
  options: V6HistoryReadOptions = {}): HistoryStep {
  const working = new HistoryWorkingSet(options.maxHistoryWorkingBytes);
  return runReadSync(decodeStep(ref, options, working), checkedReaderSync(read, options), workflow, options);
}

function* decodeStep(ref: RecordRef, options: V6HistoryReadOptions, working: HistoryWorkingSet): HistoryRead<HistoryStep> {
  const body = yield* readBody(V6_HISTORY_STEP, ref, options.maxExpandedBytes ?? MAX_EXPANDED, working);
  const header = decodeStepHeader(yield* body.take(STEP_HEADER_BYTES));
  reserveMetadata(body, working, header.partCount + header.guideCount, geometryBytes(header));
  working.reserve(header.blockCount * ORDER_WORKING_BYTES + header.pageCount * PAGE_WORKING_BYTES +
    Math.min(ORDER_BATCH, header.blockCount) * ORDER_ROW_BYTES, "step page and cell order counts");
  const { hashes, id, parentId, ...info } = yield* readJson(body, working, readStepInfo);
  const parts = yield* readList(body, working, header.partCount, partDelta, row => row.id);
  const guideParents = yield* readList(body, working, header.guideCount, guideRow, row => row.id);
  if (guideParents.length && !hashes) invalid("guide parents without workflow delta");
  if (!header.blockCount && !parts.length && !hashes && !info.entry?.marker && !info.entry?.title) invalid("empty step");
  const { pages, codes } = yield* readStepPages(body, header, working);
  body.finish();
  const workflow = hashes && { before: yield* readWorkflow(hashes.before), after: yield* readWorkflow(hashes.after) };
  options.signal?.throwIfAborted();
  if (workflow && guideParents.length) {
    working.check(128 * (workflow.before.metadata.guides.length + workflow.after.metadata.guides.length), "workflow guide lookup");
    const prior = new Set(workflow.before.metadata.guides.map(guide => guide.guideId));
    const next = new Map(workflow.after.metadata.guides.map(guide => [guide.guideId, guide.parentId]));
    for (const { id, parent } of guideParents) {
      if (prior.has(id) || !next.has(id) || next.get(id) !== parent) invalid("guide parent delta");
    }
  }
  const metadata = { ...info, parts, guideParents, workflow };
  // The S1 constructor takes identity from the context. Only the metadata delta is available here.
  const context = { stepId: id, parentId, metadata: emptyMetadata };
  return new HistoryStep(context, header.version, pages, codes, metadata, header.bytes, header.added, header.removed, header.checkpointBytes);
}

const emptyMetadata = baseHistoryMetadata([], undefined);

type CheckpointHeader = Pick<V6HistoryCheckpoint, "version" | "blockCount" | "pageCount" | "pageDirectory"> & {
  partCount: number; guideCount: number;
};

function checkpointHeader(point: HistoryPoint, directory: RecordRef): Uint8Array {
  if (point.root.token.cursor !== point.version) invalid("checkpoint cursor");
  const raw = new Uint8Array(CHECKPOINT_HEADER_BYTES), view = byteView(raw);
  view.setBigUint64(0, BigInt(natural(point.version, "checkpoint version")), true);
  view.setBigUint64(8, BigInt(natural(point.root.blockCount, "checkpoint block count")), true);
  const counts = [point.root.pageCount, point.metadata.parts.size, point.metadata.guideParents.size];
  counts.forEach((count, i) => view.setUint32(16 + 4 * i, natural(count, "checkpoint count", MAX_U32), true));
  putRef(raw, 28, checkRef(directory, PAGE_DIRECTORY));
  return raw;
}

function decodeCheckpointHeader(raw: Uint8Array): CheckpointHeader {
  const view = byteView(raw), max = BigInt(Number.MAX_SAFE_INTEGER);
  const version = checkedV6Length(view.getBigUint64(0, true), max, "history checkpoint version");
  const blockCount = checkedV6Length(view.getBigUint64(8, true), max, "history checkpoint block count");
  const pageCount = view.getUint32(16, true);
  if (pageCount > blockCount || blockCount > pageCount * SCENE_PAGE_VOLUME) invalid("checkpoint counts");
  return { version, blockCount, pageCount, partCount: view.getUint32(20, true), guideCount: view.getUint32(24, true),
    pageDirectory: getRef(raw, 28, PAGE_DIRECTORY) };
}

function* encodeCheckpoint(point: HistoryPoint, directory: RecordRef): HistoryWrite<RecordRef> {
  const body = new BodyWriter(V6_HISTORY_CHECKPOINT);
  yield* body.push(checkpointHeader(point, directory));
  const { entry, title, parts, guideParents, workflow } = point.metadata;
  yield* writeJson(body, { id: identity(point.id), entry: entry ?? null, title: title ?? null,
    workflow: workflowHash(yield { kind: "workflow", state: workflow }) });
  for (const [id, part] of parts) {
    if (id !== part.id) invalid("checkpoint part identity");
    yield* writeJson(body, part);
  }
  for (const [id, parent] of guideParents) yield* writeJson(body, [id, parent ?? null]);
  return yield* body.finish();
}

/** The directory is the canonical type-2 directory for this point's pinned root. */
export function writeV6HistoryCheckpoint(point: HistoryPoint, pageDirectory: RecordRef, intern: InternPageRecord,
  writeWorkflow: WriteHistoryWorkflow): Promise<RecordRef> {
  return runWrite(encodeCheckpoint(point, pageDirectory), intern, writeWorkflow);
}

export function writeV6HistoryCheckpointSync(point: HistoryPoint, pageDirectory: RecordRef, intern: InternPageRecordSync,
  writeWorkflow: WriteHistoryWorkflowSync): RecordRef {
  return runWriteSync(encodeCheckpoint(point, pageDirectory), intern, writeWorkflow);
}

class HistoryMap<K, V> implements ReadonlyMap<K, V> {
  readonly #map: Map<K, V>;
  constructor(entries: Iterable<readonly [K, V]>) { this.#map = new Map(entries); Object.freeze(this); }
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

function checkGuideRegistry(guides: HistoryMetadata["guideParents"], workflow: WorkflowStateRef) {
  const complete = new Set<string>();
  for (const id of guides.keys()) {
    const path = new Set<string>();
    for (let at: string | undefined = id; at !== undefined && !complete.has(at); at = guides.get(at)) {
      if (path.has(at) || !guides.has(at)) invalid("checkpoint guide cycle or missing parent");
      path.add(at);
    }
    for (const key of path) complete.add(key);
  }
  for (const { guideId, parentId } of workflow.metadata.guides) {
    if (!guides.has(guideId) || guides.get(guideId) !== parentId) invalid("checkpoint workflow guide parent");
  }
}

function readCheckpointInfo(value: unknown) {
  if (!isRecord(value)) invalid("checkpoint metadata");
  const id = identity(value.id), current = entry(value.entry), name = title(value.title), hash = workflowHash(value.workflow);
  exactJson(value, { id, entry: current ?? null, title: name ?? null, workflow: hash }, "checkpoint metadata fields");
  return { id, current, name, hash };
}

/** Reads checkpoint metadata. Exhaust iterateV6CheckpointPages to verify its directory and page counts. */
export async function readV6HistoryCheckpoint(ref: RecordRef, read: RecordReader, workflow: ReadHistoryWorkflow,
  options: V6HistoryReadOptions = {}): Promise<V6HistoryCheckpoint> {
  return runRead(decodeCheckpoint(ref, options), checkedReader(read, options), workflow);
}

/** Reads checkpoint metadata. Exhaust iterateV6CheckpointPagesSync to verify its directory and page counts. */
export function readV6HistoryCheckpointSync(ref: RecordRef, read: RecordReaderSync, workflow: ReadHistoryWorkflowSync,
  options: V6HistoryReadOptions = {}): V6HistoryCheckpoint {
  return runReadSync(decodeCheckpoint(ref, options), checkedReaderSync(read, options), workflow);
}

function* decodeCheckpoint(ref: RecordRef, options: V6HistoryReadOptions): HistoryRead<V6HistoryCheckpoint> {
  const working = new HistoryWorkingSet(options.maxHistoryWorkingBytes);
  const body = yield* readBody(V6_HISTORY_CHECKPOINT, ref, options.maxExpandedBytes ?? MAX_EXPANDED, working);
  const { partCount, guideCount, ...header } = decodeCheckpointHeader(yield* body.take(CHECKPOINT_HEADER_BYTES));
  reserveMetadata(body, working, partCount + guideCount);
  const { id, current, name, hash } = yield* readJson(body, working, readCheckpointInfo);
  const parts = yield* readList(body, working, partCount, part, item => item.id);
  const guides = yield* readList(body, working, guideCount, guideRow, row => row.id);
  body.finish();
  const workflow = yield* readWorkflow(hash);
  options.signal?.throwIfAborted();
  const guideParents = new HistoryMap(guides.map(({ id, parent }) => [id, parent] as const));
  checkGuideRegistry(guideParents, workflow);
  const metadata: HistoryMetadata = Object.freeze({ parts: new HistoryMap(parts.map(item => [item.id, item] as const)),
    workflow, guideParents, title: name, entry: freezeHistoryValue(current) });
  return Object.freeze({ id, ...header, metadata });
}

/** Streams a checkpoint's verified snapshots in signed X/Y/Z page-directory order. */
export async function* iterateV6CheckpointPages(checkpoint: V6HistoryCheckpoint, readRecord: RecordReader,
  options: V6HistoryReadOptions = {}): AsyncGenerator<ScenePageSnapshot> {
  const pages = createPageReader(checkedReader(readRecord, options), options.maxExpandedBytes, options);
  const counts = checkpointCounts(checkpoint);
  for await (const { px, py, pz, page } of pages.readDirectory(checkpoint.pageDirectory)) {
    yield counts.add({ px, py, pz }, await pages.readPage(page));
  }
  counts.finish();
}

export function* iterateV6CheckpointPagesSync(checkpoint: V6HistoryCheckpoint, readRecord: RecordReaderSync,
  options: V6HistoryReadOptions = {}): Generator<ScenePageSnapshot> {
  const pages = createPageReaderSync(checkedReaderSync(readRecord, options), options.maxExpandedBytes, options);
  const counts = checkpointCounts(checkpoint);
  for (const { px, py, pz, page } of pages.readDirectory(checkpoint.pageDirectory)) {
    yield counts.add({ px, py, pz }, pages.readPage(page));
  }
  counts.finish();
}

function checkpointCounts(checkpoint: V6HistoryCheckpoint) {
  let pageCount = 0, blockCount = 0;
  function add(coords: ScenePageCoords, decoded: DecodedPage): ScenePageSnapshot {
    blockCount += decoded.nonEmptyCount;
    if (++pageCount > checkpoint.pageCount || blockCount > checkpoint.blockCount) invalid("checkpoint directory counts");
    return sceneSnapshot(coords, decoded);
  }
  function finish(): void {
    if (pageCount !== checkpoint.pageCount || blockCount !== checkpoint.blockCount) invalid("checkpoint directory counts");
  }
  return { add, finish };
}

/** Validate a version-ascending stream from base+1 through latest, including the redo tail. */
export async function* iterateV6HistorySteps(branch: V6HistoryBranch, refs: Iterable<RecordRef> | AsyncIterable<RecordRef>,
  readRecord: RecordReader, workflow: ReadHistoryWorkflow, options: V6HistoryReadOptions = {}): AsyncGenerator<HistoryStep> {
  const chain = historyChain(branch, options);
  const read = checkedReader(readRecord, options);
  for await (const ref of refs) {
    const step = await runRead(decodeStep(ref, options, chain.next()), read, workflow, options);
    chain.accept(step);
    yield step;
  }
  chain.finish();
}

export function* iterateV6HistoryStepsSync(branch: V6HistoryBranch, refs: Iterable<RecordRef>,
  readRecord: RecordReaderSync, workflow: ReadHistoryWorkflowSync, options: V6HistoryReadOptions = {}): Generator<HistoryStep> {
  const chain = historyChain(branch, options);
  const read = checkedReaderSync(readRecord, options);
  for (const ref of refs) {
    const step = runReadSync(decodeStep(ref, options, chain.next()), read, workflow, options);
    chain.accept(step);
    yield step;
  }
  chain.finish();
}

function historyChain(branch: V6HistoryBranch, options: V6HistoryReadOptions) {
  const { baseId, cursor, cursorId, latest, latestId } = branch;
  identity(baseId);
  identity(cursorId);
  identity(latestId);
  natural(cursor, "branch cursor", natural(latest, "branch latest"));
  if ((cursor === 0 && cursorId !== baseId) || (latest === 0 && latestId !== baseId)) invalid("branch anchors");
  const working = new HistoryWorkingSet(options.maxHistoryWorkingBytes);
  working.reserve(3 * ID_WORKING_BYTES + 2 * (baseId.length + cursorId.length + latestId.length), "branch anchors");
  working.check(Math.min(Number.MAX_SAFE_INTEGER + 1, ID_WORKING_BYTES * latest), "branch identity count");
  let version = 0, parent = baseId;
  const seen = new Set([baseId]);
  function next(): HistoryWorkingSet {
    if (++version > latest) invalid("unexpected step after latest version");
    return working.fork();
  }
  function accept(step: HistoryStep): void {
    if (seen.has(step.id)) invalid("step identity cycle or duplicate");
    if (step.version !== version || step.parentId !== parent) invalid("step version or missing parent");
    if ((version === cursor && step.id !== cursorId) || (version === latest && step.id !== latestId)) invalid("branch anchors");
    working.reserve(ID_WORKING_BYTES + 2 * step.id.length, "retained branch identities");
    seen.add(step.id);
    parent = step.id;
  }
  function finish(): void {
    if (version !== latest) invalid("missing step before latest version");
    options.signal?.throwIfAborted();
  }
  return { next, accept, finish };
}

export async function validateV6HistoryChain(branch: V6HistoryBranch, refs: Iterable<RecordRef> | AsyncIterable<RecordRef>,
  readRecord: RecordReader, readWorkflow: ReadHistoryWorkflow, options: V6HistoryReadOptions = {}): Promise<void> {
  for await (const _step of iterateV6HistorySteps(branch, refs, readRecord, readWorkflow, options)) {
    // Exhaust the stream to check every step and the terminal anchors.
  }
}

export function validateV6HistoryChainSync(branch: V6HistoryBranch, refs: Iterable<RecordRef>,
  readRecord: RecordReaderSync, readWorkflow: ReadHistoryWorkflowSync, options?: V6HistoryReadOptions): void {
  for (const _step of iterateV6HistoryStepsSync(branch, refs, readRecord, readWorkflow, options)) {
    // Exhaust the stream to check every step and the terminal anchors.
  }
}
