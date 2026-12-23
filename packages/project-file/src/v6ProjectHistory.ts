import type { HistoryPoint } from "../../core/src/historyReplay.ts";
import {
  applyStepMetadata, applyStepPages, baseHistoryMetadata, freezeHistoryValue, historyToken, sameWorkflowRef,
  type HistoryMetadata, type HistoryStep, type WorkflowStateRef,
} from "../../core/src/historySteps.ts";
import { readPartChange, samePart, type Position, type ScenePart } from "../../core/src/parts.ts";
import {
  SCENE_PAGE_SIZE, SCENE_PAGE_VOLUME, scenePageCoordsFromKey, scenePageKey, scenePagePosition,
  type ReadonlyScenePage, type ScenePageCoords, type ScenePageSnapshot, type SceneQueryRevision,
} from "../../core/src/renderProtocol.ts";
import { ScenePage } from "../../core/src/scenePage.ts";
import { historyPageBytes, sameHistoryPage, ScenePageRoot } from "../../core/src/scenePageRoot.ts";
import { isRecord } from "../../core/src/sceneValues.ts";
import { workflowExtents, type Extents } from "../../core/src/workflowGeometry.ts";
import { checkGuideParents } from "../../core/src/workflowPlanning.ts";
import { sameWorkflowValue, validateWorkflowSceneState } from "../../core/src/workflowScene.ts";
import type { DecodedPage, InternPageRecord, InternPageRecordSync, PageDirectoryEntry } from "./pageCodec.ts";
import { DEFAULT_V6_FILE_LIMITS } from "./v6Container.ts";
import {
  V6_HISTORY_CHECKPOINT, V6_HISTORY_STEP, type V6HistoryCheckpoint, type V6HistoryReadOptions,
} from "./v6History.ts";
import { createV6TitleContextVerifier, isV6HistoryId, type V6ProjectManifest } from "./v6Manifest.ts";
import {
  asyncReads, asyncWrites, mapResult, runAsync, runSync, scanRows, syncReads, syncWrites, waitFor,
  type LookupRecord, type Operation, type ReadCodecs, type ReadRecord, type Result, type Rows, type WriteCodecs,
} from "./v6ProjectHistoryIO.ts";
import { checkRecordRawLength, hashToBytes, sameRecordRef, type Hash, type RecordReader, type RecordRef } from "./v6Records.ts";
import { V6_SIDE_DATA_TYPE, V6_SIDE_REF_TABLE_TYPE } from "./v6SideRecords.ts";
import type { WorkflowRecordLookup, WorkflowRecordLookupSync } from "./v6Workflow.ts";

type ProjectSize = V6ProjectManifest["size"];
const PAGE_DIRECTORY = 2;
const MAX_EXPANDED = Number(DEFAULT_V6_FILE_LIMITS.maxExpandedBytes);
const MAX_REFS = DEFAULT_V6_FILE_LIMITS.maxRecords;
const DEFAULT_STATE_BYTES = 512 * 1024 ** 2;
const PARTS_KIND = "project-named-parts-v1";
const PART_ROWS = 64;
const INLINE_CELLS = 256;
const CELL_ROWS = 4096;
const MAX_PART_CELLS = 200_000; // S1 named-part limit.
const recipeMarker = /^program-[0-9a-f]{64}$/u;
const emptyMetadata = baseHistoryMetadata([], undefined);

export interface V6ProjectHistoryOptions extends V6HistoryReadOptions {
  /** Budget for replay state and identity indexes. Page and step scratch bounds apply separately. */
  readonly maxStateBytes?: number;
}

export interface VerifiedV6ProjectHistory {
  readonly base: HistoryMetadata;
  readonly current: HistoryMetadata;
  readonly blockCount: number;
  readonly pageCount: number;
  readonly cursorRecipeMarker?: string;
  /** First retained version carrying this recipe marker, including the redo tail. */
  recipeMarkerVersion(marker: string): number | undefined;
}

interface HistoryVisits {
  visitBase?(point: HistoryPoint): void;
  visitStep?(step: HistoryStep): void;
}

type HistoryReadAccess = {
  readonly codecs: ReadCodecs;
  readonly read: ReadRecord;
  readonly options: V6ProjectHistoryOptions;
};

function projectError(field: string, code?: "history_chain_invalid" | "history_budget_exceeded"): never {
  const error = new RangeError("Invalid v6 project history " + field);
  throw code ? Object.assign(error, { code }) : error;
}

function budget(value: number, maximum: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) projectError(field + " budget");
  return value;
}

function stateLimit(options: V6ProjectHistoryOptions) {
  return budget(options.maxStateBytes ?? DEFAULT_STATE_BYTES, MAX_EXPANDED, "replay state");
}

function chargeState(bytes: number, limit: number) {
  if (bytes > limit) projectError("replay state exceeds byte budget", "history_budget_exceeded");
}

function checkedRef(input: unknown, type: number): RecordRef {
  if (!isRecord(input) || Object.keys(input).length !== 3 || input.type !== type ||
      typeof input.hash !== "string" || typeof input.rawBytes !== "number" || input.rawBytes < 1) {
    projectError("expected record reference of type " + type);
  }
  checkRecordRawLength(type, input.rawBytes);
  hashToBytes(input.hash);
  return { type, hash: input.hash, rawBytes: input.rawBytes };
}

function checkPosition({ x, y, z }: Position, extents: Extents, role: string) {
  if (x < 0 || y < 0 || z < 0 || x >= extents.x || y >= extents.y || z >= extents.z) {
    projectError(role + " outside local project size at " + [x, y, z].join(","));
  }
}

function checkedExtents(size: ProjectSize): Extents {
  if (!size) projectError("missing project size");
  return workflowExtents(size);
}

function checkPart(part: ScenePart, extents: Extents) {
  // S1 already checks that each sub-box and explicit cell lies inside the part.
  checkPosition(part.min, extents, "named part " + part.id);
  checkPosition(part.max, extents, "named part " + part.id);
}

function partBytes(part: ScenePart | undefined) {
  if (!part) return 0;
  const text = [part.id, part.name, part.parent, part.group, part.note, ...part.blocks ?? []];
  return 256 + text.reduce((sum, value) => sum + (value?.length ?? 0) * 2, 0) +
    (part.cells?.length ?? 0) * 64 + (part.boxes?.length ?? 0) * 160;
}

function namedPart(input: unknown, extents: Extents): ScenePart {
  const part = readPartChange(input);
  if ("removed" in part || !sameWorkflowValue(part, input)) projectError("named part fields");
  checkPart(part, extents);
  return freezeHistoryValue(part);
}

function sideOptions(options: V6HistoryReadOptions) {
  return { signal: options.signal, maxExpandedBytes: BigInt(budget(options.maxExpandedBytes ?? MAX_EXPANDED, MAX_EXPANDED, "expansion")) };
}

// A reference table validates each target before yielding it. Pass that one payload
// to its decoder and keep the target address available until the next row.
function listedRecords(root: RecordRef, expectedType: number, { codecs, read, options }: HistoryReadAccess, maxRefs = MAX_REFS) {
  let current: { ref: RecordRef; raw?: Uint8Array } | undefined;
  const refs = codecs.refs(root, ref => mapResult(read(ref), raw => {
    if (ref.type === expectedType) current = { ref, raw };
    return raw;
  }), { ...sideOptions(options), expectedType, maxRefs });
  return {
    refs,
    get currentRef() { return current?.ref; },
    read: (ref: RecordRef) => {
      if (!current?.raw || !sameRecordRef(current.ref, ref)) return read(ref);
      const { raw } = current;
      current.raw = undefined;
      return raw;
    },
  };
}

function* writePartRow(part: ScenePart, write: WriteCodecs, side: ReturnType<typeof sideOptions>): Operation<unknown[]> {
  if (!part.cells || part.cells.length <= INLINE_CELLS) return [part, null];
  const { cells, ...header } = part;
  const refs = yield* waitFor(write.refs(cellShards(), { ...side, expectedType: V6_SIDE_DATA_TYPE }));
  return [{ ...header, cells: cells.slice(0, INLINE_CELLS) }, { count: cells.length, refs }];

  function* cellShards(): Rows<RecordRef> {
    for (let offset = INLINE_CELLS; offset < cells.length; offset += CELL_ROWS) {
      yield { row: yield* waitFor(write.json(cells.slice(offset, offset + CELL_ROWS), side)) };
    }
  }
}

/** A type-10 JSON root names a type-9 list of type-10 JSON row shards in S1 part order. */
export async function writeV6ProjectNamedParts(parts: Iterable<ScenePart>, size: ProjectSize, intern: InternPageRecord,
  options: V6ProjectHistoryOptions = {}): Promise<RecordRef> {
  return runAsync(writeNamedParts(parts, size, asyncWrites(checkedIntern(intern, options)), options));
}

export function writeV6ProjectNamedPartsSync(parts: Iterable<ScenePart>, size: ProjectSize, intern: InternPageRecordSync,
  options: V6ProjectHistoryOptions = {}): RecordRef {
  return runSync(writeNamedParts(parts, size, syncWrites(checkedIntern(intern, options)), options));
}

function* writeNamedParts(parts: Iterable<ScenePart>, size: ProjectSize, write: WriteCodecs,
  options: V6ProjectHistoryOptions): Operation<RecordRef> {
  const extents = checkedExtents(size), limit = stateLimit(options), side = sideOptions(options);
  const ids = new Set<string>();
  let resident = 0;
  const refs = yield* waitFor(write.refs(partShards(), { ...side, expectedType: V6_SIDE_DATA_TYPE }));
  return yield* waitFor(write.json({ kind: PARTS_KIND, count: ids.size, refs }, side));

  function* partShards(): Rows<RecordRef> {
    let rows: unknown[] = [];
    for (const input of parts) {
      options.signal?.throwIfAborted();
      const part = namedPart(input, extents);
      if (ids.has(part.id) || ids.size === MAX_REFS) projectError("duplicate named part or too many parts");
      ids.add(part.id);
      resident += partBytes(part);
      chargeState(resident, limit);
      rows.push(yield* writePartRow(part, write, side));
      if (rows.length !== PART_ROWS) continue;
      yield { row: yield* waitFor(write.json(rows, side)) };
      rows = [];
    }
    if (rows.length) yield { row: yield* waitFor(write.json(rows, side)) };
  }
}

function jsonRows(value: unknown, count: number, role: string): unknown[] {
  if (!Array.isArray(value) || value.length !== count) projectError(role + " row count");
  return value;
}

function* readPartRow(wire: unknown, extents: Extents, access: HistoryReadAccess,
  reserve: (part: ScenePart, externalCells: number) => void): Operation<ScenePart> {
  const [header, cells] = jsonRows(wire, 2, "named part");
  const part = namedPart(header, extents);
  if (cells === null) {
    if ((part.cells?.length ?? 0) > INLINE_CELLS) projectError("named part requires sharded cells");
    reserve(part, 0);
    return part;
  }
  if (part.cells?.length !== INLINE_CELLS || !isRecord(cells) || Object.keys(cells).length !== 2 || typeof cells.count !== "number" ||
      !Number.isSafeInteger(cells.count) || cells.count <= INLINE_CELLS || cells.count > MAX_PART_CELLS) {
    projectError("named part cell shards");
  }
  reserve(part, cells.count - INLINE_CELLS);
  const count = cells.count;
  const listed = listedRecords(checkedRef(cells.refs, V6_SIDE_REF_TABLE_TYPE), V6_SIDE_DATA_TYPE, access,
    Math.ceil((count - INLINE_CELLS) / CELL_ROWS));
  const positions: Position[] = [...part.cells];
  const side = sideOptions(access.options);
  yield* scanRows(listed.refs, function* (ref) {
    const value = yield* waitFor(access.codecs.json(ref, listed.read, side));
    const rows = jsonRows(value, Math.min(CELL_ROWS, count - positions.length), "named part cells");
    for (const position of rows) positions.push(position as Position);
  });
  if (positions.length !== count) projectError("named part cell count");
  return namedPart({ ...part, cells: positions }, extents);
}

function* scanNamedParts(root: RecordRef, extents: Extents, access: HistoryReadAccess,
  reserve: (header: ScenePart, externalCells: number) => void, visit: (part: ScenePart) => void): Operation<void> {
  const { codecs, read, options } = access;
  const side = sideOptions(options), limit = stateLimit(options);
  const value = yield* waitFor(codecs.json(root, read, side));
  if (!isRecord(value) || value.kind !== PARTS_KIND || Object.keys(value).length !== 3 ||
      typeof value.count !== "number" || !Number.isSafeInteger(value.count) || value.count < 0 || value.count > MAX_REFS) {
    projectError("named parts root");
  }
  // The side reference codec permits a zero-row table with a positive maxRefs.
  const total = value.count;
  const listed = listedRecords(checkedRef(value.refs, V6_SIDE_REF_TABLE_TYPE), V6_SIDE_DATA_TYPE, access,
    Math.max(1, Math.ceil(total / PART_ROWS)));
  let count = 0;
  yield* scanRows(listed.refs, function* (ref) {
    const remaining = total - count;
    if (remaining === 0) projectError("unexpected named parts shard");
    const value = yield* waitFor(codecs.json(ref, listed.read, side));
    const rows = jsonRows(value, Math.min(PART_ROWS, remaining), "named parts shard");
    for (const row of rows) {
      count++;
      visit(yield* readPartRow(row, extents, access, (header, cells) => {
        chargeState(partBytes(header) + 64 * cells, limit);
        reserve(header, cells);
      }));
    }
  });
  if (count !== total) projectError("named part count");
}

function* readNamedParts(root: RecordRef, extents: Extents, access: HistoryReadAccess): Operation<{ parts: Map<string, ScenePart>; bytes: number }> {
  const parts = new Map<string, ScenePart>();
  const limit = stateLimit(access.options);
  let bytes = 0;
  yield* scanNamedParts(root, extents, access, (header, cells) => {
    if (parts.has(header.id)) projectError("duplicate named part " + header.id);
    bytes += partBytes(header) + 64 * cells;
    chargeState(bytes, limit);
  }, part => { parts.set(part.id, part); });
  return { parts, bytes };
}

/** Read the ordered parts from a type-10 project named-parts root. */
export async function readV6ProjectNamedParts(root: RecordRef, size: ProjectSize, read: RecordReader,
  options: V6ProjectHistoryOptions = {}): Promise<readonly ScenePart[]> {
  const { parts } = await runAsync(readNamedParts(root, checkedExtents(size), { codecs: asyncReads, read: checkedReads(read, options), options }));
  return Object.freeze([...parts.values()]);
}

function pageIsInterior(coords: ScenePageCoords, extents: Extents, role: string) {
  const first = scenePagePosition(coords, 0);
  checkPosition(first, extents, role);
  const edge = SCENE_PAGE_SIZE - 1;
  return first.x + edge < extents.x && first.y + edge < extents.y && first.z + edge < extents.z;
}

function checkPageCells(coords: ScenePageCoords, page: Pick<DecodedPage, "stateIdAt">, extents: Extents, role: string) {
  if (pageIsInterior(coords, extents, role)) return;
  for (let index = 0; index < SCENE_PAGE_VOLUME; index++) {
    if (page.stateIdAt(index)) checkPosition(scenePagePosition(coords, index), extents, role);
  }
}

function* scanProjectPages(ref: RecordRef, extents: Extents, { codecs, read, options }: HistoryReadAccess, role: string,
  visit: (snapshot: ScenePageSnapshot) => void): Operation<void> {
  const reader = codecs.pages(read, options);
  yield* scanRows(reader.readDirectory(checkedRef(ref, PAGE_DIRECTORY)), function* (entry) {
    const { px, py, pz, page } = entry;
    const coords = { px, py, pz };
    const interior = pageIsInterior(coords, extents, role);
    const decoded = yield* waitFor(reader.readPage(page));
    if (!interior) checkPageCells(coords, decoded, extents, role);
    visit({ ...coords, nonEmptyCount: decoded.nonEmptyCount, palette: decoded.palette,
      stateIds: decoded.copyStateIds(), entities: decoded.copyBlockEntities() });
  });
}

function pageBytes(page: ReadonlyScenePage | undefined) {
  // Includes directory and layer entries, sparse-map overhead and JS strings.
  return page ? 768 + 2 * historyPageBytes(page) + 32 * Math.min(page.nonEmptyCount, 64) + 64 * page.paletteSize : 0;
}

function* readRoot(ref: RecordRef, extents: Extents, access: HistoryReadAccess, token: SceneQueryRevision,
  role: string, reserved = 0): Operation<{ root: ScenePageRoot; bytes: number }> {
  const { options } = access;
  let root = ScenePageRoot.fromPages([], token, options.signal);
  let bytes = 0;
  const limit = stateLimit(options);
  yield* scanProjectPages(ref, extents, access, role, snapshot => {
    const page = ScenePage.fromSnapshot(snapshot).seal()!.view;
    bytes += pageBytes(page);
    chargeState(reserved + bytes, limit);
    root = root.withPages([{ key: scenePageKey(page), before: null, after: page }], token, options.signal);
  });
  return { root, bytes };
}

/** Decode a checked type-2 directory as an immutable S1 root in local project coordinates. */
export async function readV6ProjectRoot(ref: RecordRef, size: ProjectSize, read: RecordReader, token: SceneQueryRevision,
  options: V6ProjectHistoryOptions = {}): Promise<ScenePageRoot> {
  const access = { codecs: asyncReads, read: checkedReads(read, options), options };
  return (await runAsync(readRoot(ref, checkedExtents(size), access, token, "page root"))).root;
}

/** Encode the existing type-2 directory and type-3/4/5 pages with the signed page codec. */
export async function writeV6ProjectRoot(root: ScenePageRoot, intern: InternPageRecord,
  options: V6HistoryReadOptions = {}): Promise<RecordRef> {
  return runAsync(writeRoot(root, asyncWrites(checkedIntern(intern, options)), options));
}

export function writeV6ProjectRootSync(root: ScenePageRoot, intern: InternPageRecordSync,
  options: V6HistoryReadOptions = {}): RecordRef {
  return runSync(writeRoot(root, syncWrites(checkedIntern(intern, options)), options));
}

function* writeRoot(root: ScenePageRoot, write: WriteCodecs, options: V6HistoryReadOptions): Operation<RecordRef> {
  options.signal?.throwIfAborted();
  return yield* waitFor(write.directory(entries(), root.pageCount));

  function* entries(): Rows<PageDirectoryEntry> {
    const pages = Array.from(root.pageKeys(), key => root.page(key)!);
    pages.sort((a, b) => a.px - b.px || a.py - b.py || a.pz - b.pz);
    for (const page of pages) {
      options.signal?.throwIfAborted();
      const ref = yield* waitFor(write.page(page.exportSnapshot(), options));
      if (!ref) projectError("empty S1 page");
      yield { row: { px: page.px, py: page.py, pz: page.pz, page: ref } };
    }
  }
}

function* matchRoot(ref: RecordRef, expected: ScenePageRoot, extents: Extents, access: HistoryReadAccess,
  role: string): Operation<void> {
  let count = 0;
  yield* scanProjectPages(ref, extents, access, role, snapshot => {
    const key = scenePageKey(snapshot);
    const page = ScenePage.fromSnapshot(snapshot).seal()!.view;
    if (!sameHistoryPage(expected.page(key) ?? null, page, access.options.signal)) projectError(role + " mismatch at page " + key);
    count++;
  });
  if (count !== expected.pageCount) projectError(role + " page count mismatch");
}

function expansionMeter(options: V6HistoryReadOptions) {
  let remaining = budget(options.maxExpandedBytes ?? MAX_EXPANDED, MAX_EXPANDED, "expansion");
  return (ref: Pick<RecordRef, "type" | "rawBytes">) => {
    checkRecordRawLength(ref.type, ref.rawBytes);
    remaining -= ref.rawBytes;
    if (remaining < 0) projectError("logical expansion exceeds byte budget", "history_budget_exceeded");
  };
}

function checkedIntern(intern: InternPageRecord, options: V6HistoryReadOptions): InternPageRecord {
  const charge = expansionMeter(options);
  return (type, raw) => {
    options.signal?.throwIfAborted();
    charge({ type, rawBytes: raw.length });
    return mapResult(intern(type, raw), ref => {
      options.signal?.throwIfAborted();
      return ref;
    });
  };
}

function checkedReads(readRecord: ReadRecord, options: V6HistoryReadOptions, charge = expansionMeter(options)): ReadRecord {
  return ref => {
    options.signal?.throwIfAborted();
    charge(ref);
    return mapResult(readRecord(ref), bytes => {
      options.signal?.throwIfAborted();
      if (!(bytes instanceof Uint8Array) || bytes.length !== ref.rawBytes) projectError("record length for " + ref.hash);
      return bytes;
    });
  };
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

function baseMetadata(parts: Map<string, ScenePart>, workflow: WorkflowStateRef): HistoryMetadata {
  const guideParents = new Map(workflow.metadata.guides.map(guide => [guide.guideId, guide.parentId]));
  return Object.freeze({ parts: new HistoryMap(parts), workflow, guideParents: new HistoryMap(guideParents) });
}

function sameOrderedMap<T>(expected: ReadonlyMap<string, T>, actual: ReadonlyMap<string, T>,
  sameValue: (left: T, right: T) => boolean, signal?: AbortSignal) {
  if (expected.size !== actual.size) return false;
  const entries = expected.entries();
  for (const [id, value] of actual) {
    signal?.throwIfAborted();
    const { value: next } = entries.next();
    if (!next || id !== next[0] || !sameValue(value, next[1])) return false;
  }
  return true;
}

function validText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && !!value.trim() && !/[\0\p{Surrogate}]/u.test(value);
}

function count(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

function checkHistoryHeader(manifest: V6ProjectManifest) {
  const { baseId, sourceProjectId, sourceRevision, title, cursor, latestVersion, redo, revision, blockRevision } = manifest;
  if (!isV6HistoryId(baseId) || !validText(sourceProjectId, 512)) projectError("base or project identity");
  if (!validText(title, 1024) || manifest.mode === "full" && !validText(manifest.baseTitle, 1024)) projectError("title");
  if (![sourceRevision, cursor, latestVersion, redo, revision, blockRevision].every(count) ||
      latestVersion > MAX_REFS || cursor > latestVersion || redo !== latestVersion - cursor ||
      revision - Number(redo > 0) < latestVersion || blockRevision > revision) projectError("cursor or revision counters");
  if (cursor ? !isV6HistoryId(manifest.headEditId) : manifest.headEditId !== null) projectError("head edit identity");
  if (latestVersion ? !isV6HistoryId(manifest.latestEditId) : manifest.latestEditId !== null) projectError("latest edit identity");
  if ((cursor === latestVersion) !== (manifest.headEditId === manifest.latestEditId)) projectError("head/latest edit identity");
  if (manifest.mode === "current") {
    if (latestVersion || revision || manifest.baseTitle !== undefined || manifest.segments || manifest.checkpoints ||
        manifest.workflowRefs || manifest.baseParts || manifest.baseWorkflowIndex) projectError("current mode with history");
  } else {
    if (manifest.mode !== "full" || !!manifest.segments !== (latestVersion > 0) ||
        !latestVersion && manifest.workflowRefs) projectError("retained segments", "history_chain_invalid");
    if (cursor === 0 && (manifest.baseTitle !== title || !sameOptionalRef(manifest.baseParts, manifest.parts) ||
        !sameOptionalRef(manifest.baseWorkflowIndex, manifest.workflowIndex))) projectError("base/current metadata at cursor zero");
  }
  if (cursor === 0 && !sameRecordRef(manifest.baseRoot, manifest.currentRoot)) projectError("base/current root at cursor zero");
}

function sameOptionalRef(a: RecordRef | undefined, b: RecordRef | undefined) {
  return a && b ? sameRecordRef(a, b) : a === b;
}

type WorkflowResolution = {
  indexBytes: number;
  effective(ref: RecordRef | undefined): Result<WorkflowStateRef>;
  step(hash: Hash): Result<WorkflowStateRef>;
  checkpoint(hash: Hash): Result<WorkflowStateRef>;
  finish(): Operation<void>;
};

function* workflowResolution(manifest: V6ProjectManifest, access: HistoryReadAccess, lookup: LookupRecord,
  charge: (ref: RecordRef) => void): Operation<WorkflowResolution> {
  const { codecs, read, options } = access;
  const { signal } = options, limit = stateLimit(options);
  const historic = new Map<Hash, { ref: RecordRef; used: boolean }>();
  const cache = new Map<Hash, { ref: RecordRef; workflow: WorkflowStateRef }>();
  const direct = [manifest.baseWorkflowIndex, manifest.workflowIndex];
  let indexBytes = 0;
  if (manifest.workflowRefs) {
    const refs = codecs.refs(manifest.workflowRefs, read, { ...sideOptions(options), expectedType: V6_SIDE_DATA_TYPE });
    yield* scanRows(refs, function* (ref) {
      if (historic.has(ref.hash)) projectError("duplicate historical workflow reference " + ref.hash, "history_chain_invalid");
      indexBytes += 192;
      chargeState(indexBytes, limit);
      historic.set(ref.hash, { ref, used: false });
    });
  }

  function load(ref: RecordRef): Result<WorkflowStateRef> {
    signal?.throwIfAborted();
    checkedRef(ref, V6_SIDE_DATA_TYPE);
    const listed = historic.get(ref.hash);
    if (listed) {
      if (!sameRecordRef(listed.ref, ref)) projectError("historical workflow address " + ref.hash);
      listed.used = true;
    }
    const cached = cache.get(ref.hash);
    if (cached) {
      if (!sameRecordRef(cached.ref, ref)) projectError("workflow index address " + ref.hash);
      // The next workflow delta usually reuses this index as its before state.
      cache.delete(ref.hash);
      cache.set(ref.hash, cached);
      return cached.workflow;
    }
    let bytes = 0;
    const result = codecs.workflow(ref.hash, hash => {
      signal?.throwIfAborted();
      return mapResult(lookup(hash), resolved => {
        signal?.throwIfAborted();
        if (hash === ref.hash && !sameRecordRef(resolved.header, ref)) projectError("workflow index address " + hash);
        charge(resolved.header);
        bytes += resolved.header.rawBytes;
        chargeState(bytes + indexBytes, limit);
        return resolved;
      });
    });
    return mapResult(result, workflow => {
      validateWorkflowSceneState({ ...workflow.metadata, ownership: workflow.ownership }, manifest.size);
      signal?.throwIfAborted();
      if (cache.size === 2) cache.delete(cache.keys().next().value!);
      cache.set(ref.hash, { ref, workflow });
      return workflow;
    });
  }

  return {
    indexBytes,
    effective: (ref: RecordRef | undefined) => ref ? load(ref) : emptyMetadata.workflow,
    step: (hash: Hash) => {
      const ref = historic.get(hash)?.ref;
      if (!ref) projectError("missing historical workflow index " + hash + " in workflowRefs", "history_chain_invalid");
      return load(ref);
    },
    checkpoint: (hash: Hash) => {
      const ref = historic.get(hash)?.ref ?? direct.find(ref => ref?.hash === hash);
      if (!ref) projectError("missing checkpoint workflow index " + hash, "history_chain_invalid");
      return load(ref);
    },
    *finish() {
      for (const row of historic.values()) if (!row.used) yield* waitFor(load(row.ref));
    },
  };
}

function checkStepPayload(point: HistoryPoint, step: HistoryStep, extents: Extents, signal?: AbortSignal) {
  const { metadata } = step;
  if (!isV6HistoryId(step.id)) projectError("step identity", "history_chain_invalid");
  for (const { before, after } of metadata.parts) {
    signal?.throwIfAborted();
    if (before) checkPart(before, extents);
    if (after) checkPart(after, extents);
  }
  for (const page of step.pages) {
    signal?.throwIfAborted();
    const coords = scenePageCoordsFromKey(page.key);
    if (page.kind === "dense") {
      if (page.before) checkPageCells(coords, page.before, extents, "step before cell");
      if (page.after) checkPageCells(coords, page.after, extents, "step after cell");
    } else if (!pageIsInterior(coords, extents, "step page")) {
      for (const { index } of page.cells) checkPosition(scenePagePosition(coords, index), extents, "step cell");
    }
  }
  if (!metadata.workflow) return;
  const guides = metadata.workflow.after.metadata.guides as Parameters<typeof checkGuideParents>[1];
  const parents = point.metadata.guideParents;
  checkGuideParents(parents, guides);
  const introduced = guides.filter(guide => !parents.has(guide.guideId));
  if (introduced.length !== metadata.guideParents.length || introduced.some(({ guideId, parentId }, index) => {
    const delta = metadata.guideParents[index];
    return delta.id !== guideId || delta.parent !== parentId;
  })) projectError("guide parent registry delta mismatch", "history_chain_invalid");
}

function advance(point: HistoryPoint, step: HistoryStep, stepRef: RecordRef | undefined,
  { manifest, extents, options: { signal }, titleContext }: VerificationContext): HistoryPoint {
  try {
    const title = step.metadata.entry?.title;
    if (title) {
      const prior = point.metadata.title ?? manifest.baseTitle!;
      if (!validText(title.after, 1024)) projectError("entry title before/after mismatch", "history_chain_invalid");
      if (title.before !== prior) {
        if (!titleContext || !stepRef) projectError("entry title before/after mismatch", "history_chain_invalid");
        titleContext.add(step.version, stepRef, prior, title.before);
      }
    }
    checkStepPayload(point, step, extents, signal);
    const metadata = applyStepMetadata(point.metadata, step.metadata, true, signal);
    if (metadata.title !== (step.metadata.entry?.title?.after ?? point.metadata.title)) projectError("title delta mismatch", "history_chain_invalid");
    const root = applyStepPages(point.root, step, true, { ...point.root.token, cursor: step.version }, signal);
    return { id: step.id, version: step.version, root, metadata };
  } catch (error) {
    signal?.throwIfAborted();
    const detail = error instanceof Error ? ": " + error.message : "";
    const failure = new RangeError("Invalid v6 project history at step " + step.version + " (" + step.id + ")" + detail, { cause: error });
    throw isRecord(error) && typeof error.code === "string" ? Object.assign(failure, { code: error.code }) : failure;
  }
}

function rootsEqual(left: ScenePageRoot, right: ScenePageRoot, signal?: AbortSignal) {
  if (left.pageCount !== right.pageCount || left.blockCount !== right.blockCount) return false;
  for (const key of left.pageKeys()) {
    signal?.throwIfAborted();
    if (!sameHistoryPage(left.page(key) ?? null, right.page(key) ?? null, signal)) return false;
  }
  return true;
}

type VerificationContext = HistoryReadAccess & {
  readonly manifest: V6ProjectManifest;
  readonly extents: Extents;
  readonly workflows: WorkflowResolution;
  readonly titleContext: ReturnType<typeof createV6TitleContextVerifier>;
};

function checkpoints(context: VerificationContext) {
  const { manifest, codecs, workflows, options } = context;
  const listed = manifest.checkpoints && listedRecords(manifest.checkpoints, V6_HISTORY_CHECKPOINT,
    context, Math.min(MAX_REFS, manifest.latestVersion + 1));
  let previousVersion = -1;
  return {
    *next(): Operation<V6HistoryCheckpoint | undefined> {
      if (!listed) return;
      const row = yield* waitFor(listed.refs.next());
      if (row.done) return;
      const checkpoint = yield* waitFor(codecs.checkpoint(row.value, listed.read, workflows.checkpoint, options));
      if (checkpoint.version <= previousVersion || checkpoint.version > manifest.latestVersion) {
        projectError("checkpoint version order or range", "history_chain_invalid");
      }
      previousVersion = checkpoint.version;
      return checkpoint;
    },
    *close(): Operation<void> {
      if (listed) yield* waitFor(listed.refs.return());
    },
  };
}

function* matchCheckpoint(point: HistoryPoint, checkpoint: V6HistoryCheckpoint, context: VerificationContext): Operation<void> {
  const { extents, options } = context;
  const expected = point.metadata, actual = checkpoint.metadata;
  const role = "checkpoint at version " + point.version;
  if (checkpoint.id !== point.id || checkpoint.blockCount !== point.root.blockCount || checkpoint.pageCount !== point.root.pageCount) {
    projectError(role + " identity or counts mismatch", "history_chain_invalid");
  }
  if (expected.title !== actual.title || !sameWorkflowValue(expected.entry, actual.entry) ||
      !sameOrderedMap(expected.parts, actual.parts, samePart, options.signal) ||
      !sameOrderedMap(expected.guideParents, actual.guideParents, (a, b) => a === b, options.signal) ||
      !sameWorkflowRef(expected.workflow, actual.workflow)) projectError(role + " metadata mismatch", "history_chain_invalid");
  yield* matchRoot(checkpoint.pageDirectory, point.root, extents, context, role + " root");
}

function* matchCursor(point: HistoryPoint, context: VerificationContext): Operation<void> {
  const { manifest, extents, workflows } = context;
  const baseTitle = manifest.baseTitle ?? manifest.title;
  if ((point.metadata.title ?? baseTitle) !== manifest.title) projectError("effective cursor title mismatch");
  if (point.version === 0) return; // The header requires identical addresses and title at the base.
  yield* matchRoot(manifest.currentRoot, point.root, extents, context, "current root");
  const expectedParts = point.metadata.parts.values();
  if (manifest.parts) {
    yield* scanNamedParts(manifest.parts, extents, context, () => {}, actual => {
      const { value: expected } = expectedParts.next();
      if (!expected || expected.id !== actual.id || !samePart(expected, actual)) projectError("effective cursor parts mismatch");
    });
  }
  if (!expectedParts.next().done) projectError("effective cursor parts mismatch");
  const workflow = yield* waitFor(workflows.effective(manifest.workflowIndex));
  if (!sameWorkflowRef(point.metadata.workflow, workflow)) projectError("effective cursor workflow mismatch");
}

type HistoryVerification = { history: VerifiedV6ProjectHistory; derivedBlockRevision: number };

function* replayHistory(point: HistoryPoint, initialBytes: number, context: VerificationContext,
  visits: HistoryVisits): Operation<HistoryVerification> {
  const { manifest, codecs, workflows, options } = context;
  const { signal } = options, limit = stateLimit(options);
  const base = point.metadata;
  const markers = new Map<string, number>();
  let cursorRecipeMarker: string | undefined;
  let blockSteps = 0, identityBytes = workflows.indexBytes + 2 * manifest.baseId.length + 64;
  let liveBytes = initialBytes, cursorOnlyBytes = 0;
  chargeState(identityBytes + liveBytes, limit);
  let cursor: HistoryPoint | undefined;
  const points = checkpoints(context);
  try {
    let next = yield* points.next();
    if (next?.version === 0) {
      yield* matchCheckpoint(point, next, context);
      next = yield* points.next();
    }
    visits.visitBase?.(Object.freeze(point));
    signal?.throwIfAborted();
    if (manifest.cursor === 0) cursor = point;
    if (manifest.segments) {
      const listed = listedRecords(manifest.segments, V6_HISTORY_STEP, context, manifest.latestVersion);
      const branch = { baseId: manifest.baseId, cursor: manifest.cursor, cursorId: manifest.headEditId ?? manifest.baseId,
        latest: manifest.latestVersion, latestId: manifest.latestEditId ?? manifest.baseId };
      const steps = codecs.steps(branch, listed.refs, listed.read, workflows.step, options);
      yield* scanRows(steps, function* (step) {
        const previous = point;
        point = advance(previous, step, listed.currentRef, context);
        for (const { key } of step.pages) {
          const after = point.root.page(key), before = previous.root.page(key), retained = cursor?.root.page(key);
          liveBytes += pageBytes(after) - pageBytes(before);
          cursorOnlyBytes += pageBytes(retained) * (Number(retained === before) - Number(retained === after));
        }
        for (const { id, before, after } of step.metadata.parts) {
          const retained = cursor?.metadata.parts.get(id);
          liveBytes += partBytes(after) - partBytes(before);
          // The wire before value is equal to, but can be distinct from, the live object.
          cursorOnlyBytes += partBytes(retained) * (Number(retained === previous.metadata.parts.get(id)) - Number(retained === after));
        }
        identityBytes += 2 * step.id.length + 64 + 192 * step.metadata.guideParents.length;
        blockSteps += Number(step.blockCount > 0);
        const marker = step.metadata.entry?.marker;
        if (marker && recipeMarker.test(marker)) {
          if (!markers.has(marker)) {
            identityBytes += 2 * marker.length + 64;
            markers.set(marker, step.version);
          }
          if (step.version <= manifest.cursor) cursorRecipeMarker = marker;
        }
        chargeState(identityBytes + liveBytes + cursorOnlyBytes, limit);
        if (step.version === manifest.cursor) {
          yield* matchCursor(point, context);
          cursor = point;
        }
        if (next?.version === step.version) {
          yield* matchCheckpoint(point, next, context);
          next = yield* points.next();
        }
        visits.visitStep?.(step);
        signal?.throwIfAborted();
      });
    }
    if (next) projectError("checkpoint outside replayed path", "history_chain_invalid");
  } finally {
    yield* points.close();
  }
  context.titleContext?.finish();
  if (!cursor) projectError("missing cursor", "history_chain_invalid");
  const movedBlocks = manifest.redo > 0 && !rootsEqual(cursor.root, point.root, signal);
  const noBlockMove = manifest.redo > 0 && manifest.revision - manifest.latestVersion === 1 && !movedBlocks;
  const derivedBlockRevision = blockSteps + Number(movedBlocks);
  if (manifest.blockRevision < derivedBlockRevision ||
      manifest.revision - manifest.blockRevision < manifest.latestVersion - blockSteps + Number(noBlockMove)) {
    projectError("revision counters contradict replayed changes", "history_chain_invalid");
  }
  yield* workflows.finish();
  signal?.throwIfAborted();
  const history = Object.freeze({ base, current: cursor.metadata, blockCount: cursor.root.blockCount,
    pageCount: cursor.root.pageCount, cursorRecipeMarker, recipeMarkerVersion: (marker: string) => markers.get(marker) });
  return { history, derivedBlockRevision };
}

/**
 * Verify the project history closure of a decoded v6 manifest against stable, verified
 * record callbacks. Both readers are awaited serially, including workflow ownership chunks.
 */
export async function verifyV6ProjectHistory(manifest: V6ProjectManifest, readRecord: RecordReader,
  lookupByHash: WorkflowRecordLookup, options: V6ProjectHistoryOptions = {}): Promise<VerifiedV6ProjectHistory> {
  return (await runAsync(verifyHistory(manifest, readRecord, lookupByHash, options, asyncReads, {}))).history;
}

/**
 * Verify the same closure with stable, verified synchronous callbacks and optional DTO visits.
 * The derived counter counts net block/BE steps and the implied move from tip to cursor.
 * A native history can also retain revisions from discarded branches or additional cursor moves.
 */
export function verifyV6ProjectHistorySync(manifest: V6ProjectManifest, readRecord: (ref: RecordRef) => Uint8Array,
  lookupByHash: WorkflowRecordLookupSync, options: V6ProjectHistoryOptions & HistoryVisits = {}):
  VerifiedV6ProjectHistory & { readonly derivedBlockRevision: number } {
  const { history, derivedBlockRevision } = runSync(verifyHistory(manifest, readRecord, lookupByHash, options, syncReads, options));
  return Object.freeze({ ...history, derivedBlockRevision });
}

function* verifyHistory(manifest: V6ProjectManifest, readRecord: ReadRecord, lookupByHash: LookupRecord,
  options: V6ProjectHistoryOptions, codecs: ReadCodecs, visits: HistoryVisits): Operation<HistoryVerification> {
  options.signal?.throwIfAborted();
  const extents = checkedExtents(manifest.size), limit = stateLimit(options), charge = expansionMeter(options);
  const read = checkedReads(readRecord, options, charge);
  const access = { codecs, read, options };
  checkHistoryHeader(manifest);
  const titleContext = createV6TitleContextVerifier(manifest);
  const workflows = yield* workflowResolution(manifest, access, lookupByHash, charge);
  const partsRef = manifest.mode === "full" ? manifest.baseParts : manifest.parts;
  const workflowRef = manifest.mode === "full" ? manifest.baseWorkflowIndex : manifest.workflowIndex;
  const { parts, bytes: partsBytes } = partsRef
    ? yield* readNamedParts(partsRef, extents, access)
    : { parts: new Map<string, ScenePart>(), bytes: 0 };
  const metadata = baseMetadata(parts, yield* waitFor(workflows.effective(workflowRef)));
  const reserved = partsBytes + workflows.indexBytes;
  chargeState(reserved, limit);
  const token = historyToken(manifest.sourceProjectId, { cursor: 0, latestVersion: manifest.latestVersion, revision: 0, blockRevision: 0 });
  const { root, bytes } = yield* readRoot(manifest.baseRoot, extents, access, token, "base root", reserved);
  const base = { id: manifest.baseId, version: 0, root, metadata };
  return yield* replayHistory(base, bytes + partsBytes, { ...access, manifest, extents, workflows, titleContext }, visits);
}
