import {
  equalRef, recordCache, auditProjectRecordGeometry, measureProjectRecordCursor, decodeProjectPathNode,
  readProjectPathCheckpoint, readProjectPathStep, validateProjectPathCheckpoint, validateProjectPathStep,
  assertProjectHead, projectHeadRefsDigest, decodeProjectDeletion, prepareProjectRecordSides, assertProjectStage,
  decodeProjectCommit, matchesProjectExpected, sameProjectGuard, type ProjectRecordGeometryAudit,
  type ProjectRecordCursorObservation, type ProjectRecordSnapshotFrontier, type ProjectPathBase,
  type ProjectPathNodeCache, type ProjectPathRecord, type ProjectHead, type ProjectRecordRef, type Commit,
  type ProjectCommitReceipt, type ProjectTombstone, type Seal,
} from "./records.ts";
import {
  bumpRecordCounter, projectRecordStores as s, recordTx, indexKey, prefixCatalogKey, privatePrefixKey, readIndex,
  snapshotMeasurementCatalogKey, readRow, baseRecipeIndexKey, advanceRecordCounters, counterRequest, membershipBit,
  migrationProvisionalKey, projectIndexBranchIdentity, projectRecordFence, readTrieMember, recordCounters,
  streamProjectRecordMembers,
  type RecordWork, type StoreName, type StoredMember, type HeadScope, type MembershipNode, type RecordCounters,
  type RecordDatabase, type StoredHead, type StoredPin, type StoredRecord, type StoredStage,
} from "./idbPrimitives.ts";
import {
  sameRecordRef, checkRecordRawLength, isOptionalRecordType, parseCanonicalJson, recordRef, type RecordReader,
  type RecordRef,
} from "../../../../packages/project-file/src/v6Records.ts";
import {
  collectProjectRecords, matchesProjectRecordReply, type ProjectRecordHeadRoot, type ProjectRecordMark,
  type ProjectRecordMarkSnapshot, type ProjectRecordMembershipKind, type ProjectRecordMembershipRoot,
  type ProjectRecordReachRoot, type ProjectRecordReachReader, type ProjectRecordReachRole, type ProjectRecordSweepSource,
} from "./commit.ts";

export const maintenanceBatchSize = 128;
export const maintenanceEpochKey = ["recordMaintenance3", "epoch"];
export const scratchLeasePrefix = (kind: MaintenanceLeaseKind) => ["recordMaintenance3", kind];
type MaintenanceLeaseKind = "writer" | "collection";
type Lease = { renewedAt: number; expiresAt: number };
type Row<T> = { key: IDBValidKey; value: T };
const leaseMs = 120_000;

export function isMaintenanceId(value: unknown): value is string {
  return typeof value === "string" && /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/u.test(value);
}

export function maintenanceRange(prefix: IDBValidKey[], after?: IDBValidKey) {
  // The trailing NUL is the next string after the final prefix component.
  const last = prefix.at(-1);
  if (typeof last !== "string") throw new Error("Invalid project maintenance prefix.");
  return IDBKeyRange.bound(after ?? prefix, [...prefix.slice(0, -1), last + "\0"], after !== undefined, true);
}

export function maintenanceEpoch(row: Row<number> | undefined): number {
  if (row === undefined) return 0;
  if (!Number.isSafeInteger(row.value) || row.value <= 0) throw new Error("Invalid project maintenance epoch.");
  return row.value;
}

export function scratchLeaseKey(kind: MaintenanceLeaseKind, id: string) { return [...scratchLeasePrefix(kind), id]; }

export function isScratchLeaseLive(row: Row<Lease> | undefined, now: number): boolean {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid project maintenance clock.");
  if (row === undefined) return false;
  const lease = row.value;
  if (!lease || !Number.isSafeInteger(lease.renewedAt) || lease.renewedAt < 0 ||
      !Number.isSafeInteger(lease.expiresAt) || lease.expiresAt - lease.renewedAt !== leaseMs || now < lease.renewedAt) {
    throw new Error("Invalid project maintenance lease or clock.");
  }
  return now < lease.expiresAt;
}

export function leaseRequest(work: RecordWork, kind: MaintenanceLeaseKind, id: string) {
  return work.get<Row<Lease>>(s.indexes, scratchLeaseKey(kind, id));
}

export function epochRequest(work: RecordWork) { return work.get<Row<number>>(s.indexes, maintenanceEpochKey); }

export function advanceMaintenanceEpoch(work: RecordWork, epoch: number) {
  work.table(s.indexes).put({ key: maintenanceEpochKey, value: bumpRecordCounter(epoch) });
}

export class LostProjectMaintenanceLease extends Error {
  constructor() { super("Project IndexedDB preparation lost its maintenance lease."); }
}

/** A writer guards provisional metadata from marking through the publication CAS. A collection only guards its own marks. */
export class ProjectIdbMaintenanceLease {
  readonly id = crypto.randomUUID();
  readonly db: IDBDatabase;
  readonly kind: MaintenanceLeaseKind;
  readonly #key: string[];
  readonly #signal?: AbortSignal;
  #timer?: ReturnType<typeof setTimeout>;
  #closed = false;

  private constructor(db: IDBDatabase, kind: MaintenanceLeaseKind, signal?: AbortSignal) {
    this.db = db;
    this.kind = kind;
    this.#key = scratchLeaseKey(kind, this.id);
    this.#signal = signal;
  }

  static async open(db: IDBDatabase, kind: MaintenanceLeaseKind, signal?: AbortSignal) {
    const lease = new ProjectIdbMaintenanceLease(db, kind, signal);
    await recordTx<void>(db, [s.indexes], "readwrite", (work, done) => {
      const epoch = kind === "writer" ? epochRequest(work) : undefined;
      work.after([epoch], () => {
        signal?.throwIfAborted();
        const now = Date.now();
        work.table(s.indexes).add({ key: lease.#key, value: { renewedAt: now, expiresAt: now + leaseMs } });
        if (epoch) advanceMaintenanceEpoch(work, maintenanceEpoch(epoch.result));
        done();
      });
    });
    lease.#arm();
    return lease;
  }

  #arm() {
    if (this.#closed || this.#signal?.aborted) return;
    this.#timer = setTimeout(() => {
      void recordTx<void>(this.db, [s.indexes], "readwrite", (work, done) => {
        const epoch = this.kind === "writer" ? epochRequest(work) : undefined;
        work.after([epoch], () => this.check(work, () => {
          this.#signal?.throwIfAborted();
          const now = Date.now();
          work.table(s.indexes).put({ key: this.#key, value: { renewedAt: now, expiresAt: now + leaseMs } });
          if (epoch) advanceMaintenanceEpoch(work, maintenanceEpoch(epoch.result));
          done();
        }));
      }).then(() => this.#arm(), () => {});
    }, leaseMs / 4);
  }

  check(work: RecordWork, done: () => void) {
    const read = leaseRequest(work, this.kind, this.id);
    work.after([read], () => {
      if (this.#closed || !isScratchLeaseLive(read.result, Date.now())) throw new LostProjectMaintenanceLease();
      done();
    });
  }

  write<T>(stores: readonly StoreName[], start: (work: RecordWork, done: (value: T) => void) => void) {
    return recordTx<T>(this.db, [...stores, s.indexes], "readwrite", (work, done) => {
      this.check(work, () => {
        this.#signal?.throwIfAborted();
        start(work, done);
      });
    });
  }

  async close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    await recordTx<void>(this.db, [s.indexes], "readwrite", (work, done) => {
      work.table(s.indexes).delete(this.#key);
      done();
    });
  }
}

export function projectMetadataKeys(db: IDBDatabase, store: StoreName, range?: IDBKeyRange) {
  return recordTx<IDBValidKey[]>(db, [store], "readonly", (work, done) => {
    const request = work.table(store).openKeyCursor(range);
    const keys: IDBValidKey[] = [];
    work.after([request], function next() {
      const cursor = request.result;
      if (!cursor) return done(keys);
      keys.push(cursor.primaryKey);
      if (keys.length === maintenanceBatchSize) return done(keys);
      cursor.continue();
      work.after([request], next);
    });
  });
}

type Size = ProjectHead["summary"]["size"];
type Bounds = ProjectRecordGeometryAudit["bounds"];
type Workflow = Parameters<typeof readProjectPathStep>[2];
type Ref10 = ProjectRecordRef<10>;

export const historicalProjectSize: Size = Object.freeze({
  width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER, length: Number.MAX_SAFE_INTEGER,
});
export const pathIndexBatchSize = 64;
export type ProjectIndexPathEntry = Readonly<{ position: number; id: string; ref: RecordRef }>;
export type ProjectIndexPathScratch = Readonly<{
  write(entries: readonly ProjectIndexPathEntry[]): Promise<void>;
  read: ProjectIndexPathRead;
}>;
export type ProjectIndexPathRead = (positions: readonly number[]) => Promise<readonly ProjectIndexPathEntry[]>;
export type ProjectIndexPathSource = Readonly<{
  readIndex: ProjectIndexPathRead;
  preload(refs: readonly RecordRef[], visit?: (records: readonly RecordRef[]) => Promise<void>): Promise<void>;
  nodeCache?: ProjectPathNodeCache;
  verifyWindow?(entries: readonly ProjectIndexPathEntry[]): Promise<void>;
}>;

export type ProjectIndexPoint = Readonly<{
  base: ProjectPathBase; previous: ProjectPathRecord | null; record: ProjectPathRecord | null;
  checkpoint: ProjectHead["checkpoint"];
}>;
export type ProjectIndexGeometry = Readonly<{ geometry: ProjectRecordCursorObservation["geometry"]; bounds: Bounds }>;
export type ProjectIndexScope = Readonly<{ signal?: AbortSignal; assertCurrent(): Promise<void> }>;

function fail(field: string): never { throw new Error("Invalid project index " + field); }

function verifySelected(head: ProjectHead, record: ProjectPathRecord) {
  if (head.cursor === record.node.position &&
      (head.headEditId !== record.node.nodeId || !equalRef(head.refs.cursorNode, record.ref) ||
        !sameRecordRef(head.refs.current, record.node.root))) fail("selected path");
}

async function indexReverse(head: ProjectHead, title: string, read: RecordReader, scratch: ProjectIndexPathScratch,
  scope: ProjectIndexScope) {
  let ref: RecordRef | null = head.refs.tip;
  let id = head.latestEditId;
  let checkpointPosition = 0;
  let position = head.latestVersion;
  let pending: ProjectIndexPathEntry[] = [];
  while (ref) {
    scope.signal?.throwIfAborted();
    const record = decodeProjectPathNode(ref, await read(ref));
    const { node } = record;
    if (node.baseId !== head.baseId || node.position !== position || node.nodeId !== id) fail("reverse path binding");
    if (position === head.latestVersion) checkpointPosition = node.checkpointPosition;
    if (position === checkpointPosition && !equalRef(head.checkpoint, node.checkpoint ?? null)) fail("retained checkpoint");
    verifySelected(head, record);
    pending.push({ position, id: node.nodeId, ref: record.ref });
    if (pending.length === pathIndexBatchSize) {
      await scope.assertCurrent();
      await scratch.write(pending);
      pending = [];
    }
    position--;
    ref = node.previous;
    id = node.parentId;
  }
  if (position !== 0 || head.latestVersion && id !== head.baseId) fail("path boundary");
  if (pending.length) await scratch.write(pending);
  return { baseId: head.baseId, root: head.refs.base, title, checkpoint: checkpointPosition === 0 ? head.checkpoint : null } satisfies ProjectPathBase;
}

function checkJumpRefs(record: ProjectPathRecord, entries: ReadonlyMap<number, ProjectIndexPathEntry>) {
  const positions = record.node.jumps.map((_, ordinal) => record.node.position - 2 ** (ordinal + 1));
  for (const [i, position] of positions.entries()) {
    const target = entries.get(position);
    if (!target || !sameRecordRef(target.ref, record.node.jumps[i])) fail("jump ancestry");
  }
}

async function indexWindow(readIndex: ProjectIndexPathRead, positions: readonly number[]) {
  const ordered = [...positions].sort((left, right) => left - right);
  const batches: Promise<readonly ProjectIndexPathEntry[]>[] = [];
  for (let start = 0; start < ordered.length; start += pathIndexBatchSize) {
    batches.push(readIndex(ordered.slice(start, start + pathIndexBatchSize)));
  }
  const entries = (await Promise.all(batches)).flat();
  if (entries.length !== ordered.length || entries.some((entry, index) => entry.position !== ordered[index])) fail("path index batch");
  return new Map(entries.map(entry => [entry.position, entry]));
}

function jumpTargets(positions: readonly number[]) {
  const older = new Set<number>();
  for (const position of positions) {
    for (let distance = 2; distance < position; distance *= 2) {
      const target = position - distance;
      if (target < positions[0]) older.add(target);
    }
  }
  return [...older];
}

/** Walk the exact predecessor chain in bounded batches, independent of unverified skip links. */
export async function* walkProjectIndexPoints(head: ProjectHead, title: string, read: RecordReader,
  scratch: ProjectIndexPathScratch | ProjectIndexPathSource, scope: ProjectIndexScope): AsyncGenerator<ProjectIndexPoint> {
  assertProjectHead(head);
  await scope.assertCurrent();
  const indexed = "readIndex" in scratch ? scratch : undefined;
  const decode = (ref: RecordRef, raw: Uint8Array) => indexed?.nodeCache?.decode(ref, raw) ?? decodeProjectPathNode(ref, raw);
  // An ascending index is only a hint. The forward walk binds the previous links, jump targets,
  // selected cursor, and final tip to authenticated records.
  const tip = indexed && head.refs.tip && decode(head.refs.tip, await read(head.refs.tip));
  const base = "readIndex" in scratch ? { baseId: head.baseId, root: head.refs.base, title,
    checkpoint: tip && tip.node.checkpointPosition !== 0 ? null : head.checkpoint }
    : await indexReverse(head, title, read, scratch, scope);
  const readIndex = "readIndex" in scratch ? scratch.readIndex : scratch.read;
  let previous: ProjectPathRecord | null = null;
  let checkpoint = base.checkpoint as ProjectHead["checkpoint"];
  yield { base, previous, record: null, checkpoint };
  let position = 0;
  while (position < head.latestVersion) {
    scope.signal?.throwIfAborted();
    await scope.assertCurrent();
    const batch = Array.from({ length: Math.min(pathIndexBatchSize, head.latestVersion - position) }, (_, i) => position + i + 1);
    const entries = await indexWindow(readIndex, [...batch, ...jumpTargets(batch)]);
    const window = batch.map(ordinal => entries.get(ordinal)!);
    await Promise.all([indexed?.preload(window.map(row => row.ref)), indexed?.verifyWindow?.(window)]);
    for (const ordinal of batch) {
      scope.signal?.throwIfAborted();
      const row = entries.get(ordinal)!;
      const record = decode(row.ref, await read(row.ref));
      const { node } = record;
      if (node.position !== ++position || row.position !== position || node.baseId !== head.baseId || node.nodeId !== row.id ||
          node.parentId !== (previous?.node.nodeId ?? head.baseId) || !equalRef(node.previous, previous?.ref ?? null)) fail("forward path binding");
      verifySelected(head, record);
      checkJumpRefs(record, entries);
      if (node.checkpoint) checkpoint = node.checkpoint as ProjectRecordRef<7>;
      yield { base, previous, record, checkpoint };
      previous = record;
    }
  }
  if (!equalRef(previous?.ref ?? null, head.refs.tip) || (previous?.node.nodeId ?? null) !== head.latestEditId ||
      !equalRef(checkpoint, head.checkpoint)) fail("tip boundary");
  await scope.assertCurrent();
}

export async function readProjectIndexEdge(point: ProjectIndexPoint, read: RecordReader, workflow: Workflow,
  signal?: AbortSignal) {
  const { base, previous, record } = point;
  const node = record?.node;
  const step = record && await readProjectPathStep(record.node.step, read, workflow, { signal });
  if (record && step) validateProjectPathStep(base, previous, record, step);
  const checkpoint = node ? node.checkpoint : base.checkpoint;
  if (checkpoint) {
    const decoded = await readProjectPathCheckpoint(checkpoint, read, workflow, { signal });
    validateProjectPathCheckpoint(base, {
      record, token: { position: node?.position ?? 0, editId: node?.nodeId ?? null, path: record?.ref ?? null },
      root: node?.root ?? base.root, title: node?.title ?? base.title,
    }, decoded);
  }
  return step;
}

/** Supply the geometry measurer with a point-local, at-tip envelope derived from the checked prefix. */
export function projectIndexPointHead(head: ProjectHead, point: ProjectIndexPoint, size: Size): ProjectHead {
  const { record, base, checkpoint } = point;
  const cursor = record?.node.position ?? 0;
  const editId = record?.node.nodeId ?? null;
  const path = (record?.ref ?? null) as Ref10 | null;
  const root = (record?.node.root ?? base.root) as ProjectRecordRef<2>;
  const refs = { ...head.refs, current: root, cursorNode: path, tip: path, parts: null, workflow: null, attachments: null };
  const derived = { ...head, refs, root: root.hash, cursor, latestVersion: cursor, headEditId: editId, latestEditId: editId, revision: cursor, blockRevision: record?.node.touchedCount ?? 0, checkpoint,
    summary: { title: record?.node.title ?? base.title, size, updated: head.summary.updated },
    refsDigest: projectHeadRefsDigest(checkpoint, refs) };
  assertProjectHead(derived);
  return derived;
}

export function projectIndexGeometryFits(bounds: Bounds, size: Size) {
  return !bounds || bounds.max.x < size.width && bounds.max.y < size.height && bounds.max.z < size.length &&
    bounds.min.x >= 0 && bounds.min.y >= 0 && bounds.min.z >= 0;
}

export async function measureProjectIndexPoint(head: ProjectHead, point: ProjectIndexPoint, read: RecordReader,
  frontier: ProjectRecordSnapshotFrontier, scope: ProjectIndexScope): Promise<ProjectIndexGeometry> {
  const root = point.record?.node.root ?? point.base.root;
  const size = sameRecordRef(root, head.refs.current) ? head.summary.size : historicalProjectSize;
  const local = projectIndexPointHead(head, point, size);
  const audit = await auditProjectRecordGeometry(root, size, read, { signal: scope.signal });
  const observation = await measureProjectRecordCursor({ head: local, cursorGeometry: audit, readReachable: read, frontier, scope });
  return { geometry: observation.geometry, bounds: audit.bounds };
}

/** Retain a fixed amount of immutable raw data across the directory audit and measurement. */
export function cacheProjectIndexReads(read: RecordReader): RecordReader {
  const cache = recordCache(8 * 1024 ** 2, 256);
  return async ref => cache.get(ref.hash, ref)?.raw ?? cache.remember(ref, await read(ref));
}

export const collectionScratch = ["recordGc3", "pass"];
type GarbageStore = typeof s["indexes" | "memberships" | "trie" | "identity" | "snapshots"];
type Candidate = { store: GarbageStore; key: IDBValidKey };
type ScratchCandidate = { key: IDBValidKey; id: string };
type IndexMark = "alias" | "prefix" | "measurement" | "frontier" | "migration" | "trie";
function invalidGcMetadata(field: string): never { throw new Error("Invalid project IndexedDB maintenance " + field); }

export function storedMaintenanceId(value: unknown): string {
  if (!isMaintenanceId(value)) invalidGcMetadata("namespace ID");
  return value;
}

async function* keys(db: IDBDatabase, store: StoreName, signal?: AbortSignal, prefix?: string[]) {
  let after: IDBValidKey | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const range = prefix ? maintenanceRange(prefix, after) : after === undefined ? undefined : IDBKeyRange.lowerBound(after, true);
    const page = await projectMetadataKeys(db, store, range);
    for (const key of page) {
      signal?.throwIfAborted();
      yield key;
    }
    if (page.length < maintenanceBatchSize) return;
    after = page.at(-1);
  }
}

/** Independent metadata proof. A writer starting during the pass invalidates this proof even if it aborts. */
export class ProjectIdbMetadataSweep {
  readonly #prefix: string[];
  readonly #candidates: Candidate[] = [];
  readonly #scratch: ScratchCandidate[] = [];
  readonly #retire: (ScratchCandidate & { kind: MaintenanceLeaseKind })[] = [];
  readonly #pendingTrie = new Set<string>();
  #epoch?: number;
  #checkedAt?: number;

  readonly lease: ProjectIdbMaintenanceLease;
  readonly signal?: AbortSignal;

  constructor(lease: ProjectIdbMaintenanceLease, signal?: AbortSignal) {
    this.lease = lease;
    this.signal = signal;
    this.#prefix = [...collectionScratch, lease.id, "meta"];
  }

  get db() { return this.lease.db; }
  get enabled() { return this.#epoch !== undefined; }

  async capture() {
    const epoch = await recordTx<number>(this.db, [s.indexes], "readonly", (work, done) => {
      const request = epochRequest(work);
      work.after([request], () => done(maintenanceEpoch(request.result)));
    });
    this.#checkedAt = Date.now();
    for await (const key of keys(this.db, s.indexes, this.signal, scratchLeasePrefix("writer"))) {
      if (!Array.isArray(key) || key.length !== 3) invalidGcMetadata("writer lease key");
      const id = storedMaintenanceId(key[2]);
      if (await this.#live("writer", id)) return;
    }
    this.#epoch = epoch;
  }

  #markKey(kind: IndexMark, key: IDBValidKey) { return [...this.#prefix, kind, key]; }

  async seen(kind: IndexMark, key: IDBValidKey) {
    if (kind === "trie" && this.#pendingTrie.has(key as string)) return true;
    return !!await readRow(this.db, s.indexes, this.#markKey(kind, key));
  }

  async changed() {
    if (!this.enabled) return false;
    return await recordTx<boolean>(this.db, [s.indexes], "readonly", (work, done) => {
      const request = epochRequest(work);
      work.after([request], () => done(maintenanceEpoch(request.result) !== this.#epoch));
    });
  }

  async markTrieNode(id: string) {
    this.#pendingTrie.add(id);
    if (this.#pendingTrie.size >= maintenanceBatchSize) await this.#flushTrie();
  }

  async #flushTrie() {
    if (!this.#pendingTrie.size) return;
    await this.lease.write<void>([], (work, done) => {
      this.signal?.throwIfAborted();
      for (const id of this.#pendingTrie) work.table(s.indexes).put({ key: this.#markKey("trie", id), value: true });
      done();
    });
    this.#pendingTrie.clear();
  }

  mark(kind: IndexMark, key: IDBValidKey) {
    return this.lease.write<void>([], (work, done) => {
      this.signal?.throwIfAborted();
      work.table(s.indexes).put({ key: this.#markKey(kind, key), value: true });
      done();
    });
  }

  async markBranch(head: ProjectHead) {
    const migration = indexKey("migrationRetained", projectIndexBranchIdentity(head));
    const prefix = prefixCatalogKey(head);
    const measurement = snapshotMeasurementCatalogKey(head);
    const prefixRow = await readRow<{ value: unknown }>(this.db, s.indexes, prefix);
    const catalog = storedMaintenanceId(prefixRow?.value);
    await this.mark("alias", prefix);
    const measurementRow = await readRow<{ value: unknown }>(this.db, s.indexes, measurement);
    if (measurementRow !== undefined) {
      const id = storedMaintenanceId(measurementRow.value);
      await this.mark("alias", measurement);
      await this.mark("measurement", id);
      await this.mark("frontier", id);
    }
    await this.mark("alias", migration);
    return catalog;
  }

  async markPrefix(head: ProjectHead, catalog: string, ref: RecordRef | null,
    markTrie: (root: string, address: RecordRef) => Promise<void>) {
    const key = privatePrefixKey(catalog, head, ref);
    if (await this.seen("prefix", key)) return;
    const root = storedMaintenanceId(await readIndex(this.db, key));
    await markTrie(root, ref ?? head.refs.baseMetadata);
    await this.mark("prefix", key);
  }

  async #markPublishedFrontiers() {
    for await (const key of keys(this.db, s.indexes, this.signal, ["pageComplete"])) {
      if (!Array.isArray(key) || key.length !== 2 || typeof key[1] !== "string") invalidGcMetadata("page completion key");
      const value = await readIndex<unknown>(this.db, key);
      if (value !== true) await this.mark("frontier", storedMaintenanceId(value));
    }
  }

  #live(kind: MaintenanceLeaseKind, id: string) {
    return recordTx<boolean>(this.db, [s.indexes], "readonly", (work, done) => {
      const read = leaseRequest(work, kind, id);
      work.after([read], () => done(isScratchLeaseLive(read.result, Date.now())));
    });
  }

  async #identityActive(owner: string) {
    const snapshot = await readRow<{ stageId: string; active: boolean }>(this.db, s.snapshots, owner);
    if (!snapshot) return false;
    if (snapshot.stageId !== owner || typeof snapshot.active !== "boolean") invalidGcMetadata("identity descriptor");
    return snapshot.active;
  }

  async #coldIndex(key: IDBValidKey, markedRecord: (hash: string) => Promise<boolean>) {
    if (!Array.isArray(key)) invalidGcMetadata("index key");
    switch (key[0]) {
      case "snapshotPath": return key.length === 4 && isMaintenanceId(key[1]);
      case "snapshotMeasure": return key.length === 4 && isMaintenanceId(key[1]) && !await this.seen("measurement", key[1]);
      case "frontier": return key.length === 3 && isMaintenanceId(key[1]) && !await this.seen("frontier", key[1]);
      case "privatePrefix": return key.length === 3 && isMaintenanceId(key[1]) && !await this.seen("prefix", key);
      case "prefixCatalog":
      case "snapshotMeasureCatalog":
      case "migrationRetained": return key.length === 2 && typeof key[1] === "string" && !await this.seen("alias", key);
      case "retainedMarker": return key.length === 4 && typeof key[3] === "string" && !await markedRecord(key[3]);
      case "migrationShadow":
        return key.length >= 3 && isMaintenanceId(key[1]) && (key[2] === "publicationAudit" || !await this.seen("migration", key[1]));
      default: invalidGcMetadata("index family");
    }
  }

  async #find(store: GarbageStore, isCold: (key: IDBValidKey) => Promise<boolean>, prefix?: string[]) {
    let found = 0;
    for await (const key of keys(this.db, store, this.signal, prefix)) {
      if (await isCold(key)) {
        this.#candidates.push({ store, key });
        if (++found === maintenanceBatchSize) return;
      }
    }
  }

  async #oldCollectionScratch() {
    // Seek past every live pass, including this pass's own potentially large mark set.
    let after: IDBValidKey | undefined;
    let removed = 0;
    const prefix = collectionScratch;
    while (removed < maintenanceBatchSize) {
      this.signal?.throwIfAborted();
      const page = await projectMetadataKeys(this.db, s.indexes, maintenanceRange(prefix, after));
      if (!page.length) return;
      let live: string | undefined, dead: string | undefined;
      for (const key of page) {
        this.signal?.throwIfAborted();
        if (!Array.isArray(key) || key.length < 4 || !isMaintenanceId(key[2])) {
          after = key;
          continue;
        }
        const id = key[2];
        if (id !== live && id !== dead) {
          if (await this.#live("collection", id)) live = id;
          else dead = id;
        }
        if (id === live) {
          after = [...prefix, id + "\0"];
          break;
        }
        this.#scratch.push({ key, id });
        after = key;
        if (++removed === maintenanceBatchSize) return;
      }
    }
  }

  async plan(memberOwner: (owner: string) => Promise<boolean>, markedRecord: (hash: string) => Promise<boolean>) {
    await this.#oldCollectionScratch();
    if (!this.enabled) return;
    await this.#flushTrie();
    await this.#markPublishedFrontiers();
    for (const family of ["snapshotPath", "snapshotMeasure", "frontier", "privatePrefix", "prefixCatalog", "snapshotMeasureCatalog",
      "migrationRetained", "retainedMarker", "migrationShadow"]) {
      await this.#find(s.indexes, key => this.#coldIndex(key, markedRecord), [family]);
    }
    for (const kind of ["writer", "collection"] as const) {
      let found = 0;
      for await (const key of keys(this.db, s.indexes, this.signal, scratchLeasePrefix(kind))) {
        if (!Array.isArray(key) || key.length !== 3) invalidGcMetadata("lease key");
        const id = storedMaintenanceId(key[2]);
        if (await this.#live(kind, id)) continue;
        this.#retire.push({ key, id, kind });
        if (++found === maintenanceBatchSize) break;
      }
    }
    let previousOwner: string | undefined, retained = false;
    await this.#find(s.memberships, async key => {
      if (!Array.isArray(key) || typeof key[0] !== "string" || key.length !== 2) invalidGcMetadata("flat membership key");
      if (key[0] !== previousOwner) {
        previousOwner = key[0];
        retained = await memberOwner(previousOwner);
      }
      if (retained) return false;
      // Before preparation recorded provenance, an opaque flat owner could be a reserved auxiliary namespace.
      const row = await readRow<StoredMember>(this.db, s.memberships, key);
      if (row?.preparedScope === undefined) return false;
      if (row.preparedScope !== true || !isMaintenanceId(key[0]) || row.owner !== key[0] || row.hash !== key[1]) {
        invalidGcMetadata("prepared membership binding");
      }
      return true;
    });
    await this.#find(s.trie, async key => !await this.seen("trie", storedMaintenanceId(key)));
    await this.#find(s.identity, async key => {
      if (!Array.isArray(key) || typeof key[0] !== "string" || typeof key[1] !== "string" || key.length !== 2) invalidGcMetadata("identity key");
      const owner = key[1];
      return owner !== "" && !await this.#identityActive(storedMaintenanceId(owner)) && !await this.seen("migration", owner);
    });
    await this.#find(s.snapshots, async key => !await this.#identityActive(storedMaintenanceId(key)));
  }

  /** Repeat the writer epoch and scratch lease checks in the same transaction as deletion. */
  sweep(work: RecordWork, done: () => void) {
    if (!this.#candidates.length && !this.#scratch.length && !this.#retire.length) return done();
    const epoch = epochRequest(work);
    const leases = new Map<string, ReturnType<typeof leaseRequest>>();
    const readLease = (kind: MaintenanceLeaseKind, id: string) => {
      const key = kind + ":" + id;
      if (!leases.has(key)) leases.set(key, leaseRequest(work, kind, id));
    };
    for (const { kind, id } of this.#retire) readLease(kind, id);
    for (const { id } of this.#scratch) readLease("collection", id);
    work.after([epoch, ...leases.values()], () => {
      this.signal?.throwIfAborted();
      const now = Date.now();
      if (now < (this.#checkedAt ?? 0)) invalidGcMetadata("clock moved backwards");
      const live = (kind: MaintenanceLeaseKind, id: string) => isScratchLeaseLive(leases.get(kind + ":" + id)!.result, now);
      for (const { key, id } of this.#scratch) {
        if (!live("collection", id)) work.table(s.indexes).delete(key);
      }
      const current = maintenanceEpoch(epoch.result);
      if (this.#epoch === current &&
          !this.#retire.some(({ kind, id }) => kind === "writer" && live(kind, id))) {
        const retired = this.#retire.filter(({ kind, id }) => !live(kind, id));
        for (const { key } of retired) work.table(s.indexes).delete(key);
        for (const { store, key } of this.#candidates) work.table(store).delete(key);
        if (retired.length || this.#candidates.length) advanceMaintenanceEpoch(work, current);
      }
      done();
    });
  }
}

const namespace = "recordGc3";
const batchSize = 128;
const rootTables = () => [s.receipts, s.heads, s.pins, s.stages, s.migrations, s.retention] as const;
type RootTable = ReturnType<typeof rootTables>[number];
type MemberTable = typeof s.memberships | typeof s.stageMembers;
type ScratchRow<T> = { key: string[]; value: T };
type Owner = { owner: string; count: number };
type ExtensionPurpose = "extension" | "draft" | "recovery" | "fork" | "backup";
type DurablePurpose = "side" | "result" | "tombstone";
type DurableRoot = { key: string; purpose: DurablePurpose; receiptId: string; count: number; anchor: RecordRef; members: RecordRef[] };
type ExtensionRoot = { key: string; purpose: ExtensionPurpose } & Owner;
type MigrationRoot = { projectId: string; gc: Owner; pending?: Owner; publication?: { authority: string; sideOwner: string } };
type SavedReceipt = { id: string; control: Uint8Array; receipt: ProjectCommitReceipt };
type TrieSpan = { count: number; first: string; last: string; sample: string };
type ComponentAddress = { ref: RecordRef; component: "active" | "retained" };

class StaleCollection extends Error {}

function invalidGc(field: string): never { throw new Error("Invalid project IndexedDB collection " + field); }
function count(value: number): boolean { return Number.isSafeInteger(value) && value >= 0; }
function id(value: string): boolean { return typeof value === "string" && value.length > 0; }

function uuid(value: string): boolean {
  return typeof value === "string" && /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/u.test(value);
}

function hash(value: string): boolean { return typeof value === "string" && /^[\da-f]{64}$/u.test(value); }

function address(ref: RecordRef): RecordRef {
  if (!ref || !hash(ref.hash) ||
      !(Number.isInteger(ref.type) && ref.type >= 1 && ref.type <= 10 || isOptionalRecordType(ref.type))) invalidGc("record address");
  checkRecordRawLength(ref.type, ref.rawBytes);
  return { type: ref.type, hash: ref.hash, rawBytes: ref.rawBytes };
}

function checkRecord(row: StoredRecord | undefined, ref: RecordRef): Uint8Array {
  address(ref);
  if (!row || !id(row.insertId) || !sameRecordRef(row, ref) || !(row.raw instanceof Uint8Array) ||
      !sameRecordRef(recordRef(row.type, row.raw), ref)) invalidGc("record bytes for " + ref.hash);
  return row.raw;
}

function checkedCounters(row: RecordCounters | undefined) {
  const value = recordCounters(row);
  if (value.key !== "state" || !count(value.generation) || !count(value.leaseGeneration) || !count(value.identityEpoch)) {
    invalidGc("counters");
  }
  return value;
}

function sameFence(left: RecordCounters, right: RecordCounters) {
  return left.generation === right.generation && left.leaseGeneration === right.leaseGeneration;
}

function prefixRange(prefix: string[], after?: string) {
  return IDBKeyRange.bound(after === undefined ? prefix : [...prefix, after], [...prefix, []], after !== undefined, true);
}

export function retiredProjectStageKey(stageId: string) { return [namespace, "retiredStage", stageId]; }

/** All keys whose first component is the exact owner, including malformed second components. */
export function projectGcOwnerRange(owner: string) { return IDBKeyRange.bound([owner], [owner + "\0"], false, true); }

/** Shared by authorized cancellation and the expiry sweep. The caller owns the stage/lease counter update. */
export function retireProjectIdbStage(work: RecordWork, stageId: string) {
  work.table(s.indexes).add({ key: retiredProjectStageKey(stageId), value: true });
  work.table(s.stageMembers).delete(projectGcOwnerRange(stageId));
  work.table(s.seals).delete(stageId);
  work.table(s.stages).delete(stageId);
}

function checkStage(key: string, row: StoredStage) {
  assertProjectStage(row.lease);
  if (row.stageId !== key || row.lease.stageId !== key || !id(row.principal) || !count(row.count) ||
      !count(row.revision) || row.revision < row.count || !count(row.bytes) ||
      !count(row.addedBytes) || row.addedBytes > row.bytes) invalidGc("stage row");
}

/** Check radix splits and each independently stored subtree count as the leaves stream in key order. */
async function* trieMembers(db: RecordDatabase, key: string, after: number, signal?: AbortSignal,
  visit?: (id: string) => Promise<void>): AsyncGenerator<RecordRef, TrieSpan> {
  signal?.throwIfAborted();
  if (!uuid(key)) invalidGc("trie node ID");
  const node = await readRow<MembershipNode>(db, s.trie, key);
  if (!node || node.id !== key || !hash(node.sample) || !count(node.count)) invalidGc("trie node");
  if ("ref" in node) {
    const ref = address(node.ref);
    if (node.count !== 1 || node.sample !== ref.hash) invalidGc("trie leaf");
    await visit?.(key);
    yield ref;
    return { count: 1, first: ref.hash, last: ref.hash, sample: node.sample };
  }
  const { split } = node;
  if (!Number.isInteger(split) || split <= after || split >= 256 || node.count < 2 || node.zero === node.one) invalidGc("trie split");
  const zero = yield* trieMembers(db, node.zero, split, signal, visit);
  const one = yield* trieMembers(db, node.one, split, signal, visit);
  const offset = Math.floor(split / 4);
  const mask = 0xf << (4 - split % 4);
  const branchPrefix = (value: string) => {
    return value.slice(0, offset) === node.sample.slice(0, offset) &&
      ((Number.parseInt(value[offset], 16) ^ Number.parseInt(node.sample[offset], 16)) & mask) === 0;
  };
  if (zero.count + one.count !== node.count || ![zero.first, zero.last, one.first, one.last].every(branchPrefix) ||
      node.sample !== zero.sample && node.sample !== one.sample ||
      membershipBit(zero.first, split) || membershipBit(zero.last, split) ||
      !membershipBit(one.first, split) || !membershipBit(one.last, split)) invalidGc("trie subtree");
  await visit?.(key);
  return { count: node.count, first: zero.first, last: one.last, sample: node.sample };
}

function sameInventory(left: readonly RecordRef[], right: readonly RecordRef[]) {
  return left.length === right.length && left.every((ref, i) => sameRecordRef(ref, right[i]));
}

function durableKey(receiptId: string, purpose: DurablePurpose, position = 0) {
  return JSON.stringify([receiptId, purpose, position]);
}

function checkDurable(row: DurableRoot | undefined, key: string, receiptId: string, purpose: DurablePurpose, anchor: RecordRef): DurableRoot {
  if (!row || row.key !== key || row.receiptId !== receiptId || row.purpose !== purpose || !row.anchor ||
      !sameRecordRef(address(row.anchor), anchor) || !Array.isArray(row.members) || row.count !== row.members.length ||
      !row.members[0] || !sameRecordRef(address(row.members[0]), anchor)) invalidGc("receipt retention binding");
  return row;
}

function isExtension(purpose: unknown): purpose is ExtensionPurpose {
  return purpose === "extension" || purpose === "draft" || purpose === "recovery" || purpose === "fork" || purpose === "backup";
}

/** A root mutation invalidates this optimistic snapshot. Its keys and all unbounded mark state are on disk. */
class CollectionPass implements ProjectRecordSweepSource {
  readonly #prefix: string[];
  readonly #metadata: ProjectIdbMetadataSweep;
  readonly #pendingMarks = new Map<string, RecordRef>();
  readonly #expiredPins: string[] = [];
  #expiredStage?: string;
  #fence?: RecordCounters;
  #currentHead?: { key: string; verifyRole(ref: RecordRef, role: ProjectRecordReachRole): Promise<void>;
    markPath?: (ref: RecordRef) => Promise<void> };
  #scopes = 0;
  #seals = 0;
  #stageMembers = 0;

  readonly lease: ProjectIdbMaintenanceLease;
  readonly now: () => number;
  readonly signal?: AbortSignal;

  constructor(lease: ProjectIdbMaintenanceLease, now: () => number, signal?: AbortSignal) {
    this.lease = lease;
    this.now = now;
    this.signal = signal;
    this.#prefix = [...collectionScratch, lease.id];
    this.#metadata = new ProjectIdbMetadataSweep(lease, signal);
  }

  get db() { return this.lease.db; }

  #key(...parts: string[]) { return [...this.#prefix, ...parts]; }

  #checkSignal() { this.signal?.throwIfAborted(); }

  #assertFence(row: RecordCounters | undefined) {
    if (!this.#fence || !sameFence(this.#fence, checkedCounters(row))) throw new StaleCollection();
  }

  async isStale() {
    return !!this.#fence && !sameFence(this.#fence, checkedCounters(await readRow(this.db, s.counters, "state")));
  }

  metadataChanged() { return this.#metadata.changed(); }

  #readScratch<T>(...key: string[]) {
    return readRow<ScratchRow<T>>(this.db, s.indexes, this.#key(...key)).then(row => row?.value);
  }

  #writeScratch<T>(key: string[], value: T, mode: "add" | "put" = "add") {
    return this.lease.write<void>([], (work, done) => {
      this.#checkSignal();
      work.table(s.indexes)[mode]({ key: this.#key(...key), value });
      done();
    });
  }

  async cleanup() {
    const range = maintenanceRange(this.#prefix);
    for (;;) {
      const keys = await projectMetadataKeys(this.db, s.indexes, range);
      if (!keys.length) return;
      await recordTx<void>(this.db, [s.indexes], "readwrite", (work, done) => {
        for (const key of keys) work.table(s.indexes).delete(key);
        done();
      });
    }
  }

  async #captureKeys(store: RootTable, expected: number) {
    let after: string | undefined, seen = 0;
    for (;;) {
      this.#checkSignal();
      const keys = await recordTx<IDBValidKey[]>(this.db, [store, s.counters], "readonly", (work, done) => {
        const fence = counterRequest(work);
        const keys = work.table(store).getAllKeys(after === undefined ? undefined : IDBKeyRange.lowerBound(after, true), batchSize);
        work.after([fence, keys], () => {
          this.#assertFence(fence.result);
          done(keys.result);
        });
      });
      if (!keys.length) break;
      await this.lease.write<void>([], (work, done) => {
        this.#checkSignal();
        for (const key of keys) {
          if (typeof key !== "string" || !id(key) || after !== undefined && key <= after) invalidGc("root key order");
          work.table(s.indexes).add({ key: this.#key("root", store, key), value: key });
          after = key;
        }
        seen += keys.length;
        done();
      });
      if (keys.length < batchSize) break;
    }
    if (seen !== expected) invalidGc("root table count");
  }

  async capture(): Promise<ProjectRecordMarkSnapshot> {
    await this.#metadata.capture();
    const counted = [...rootTables(), s.scopes, s.seals, s.stageMembers] as const;
    const snapshot = await recordTx<Pick<ProjectRecordMarkSnapshot, "fence" | "now"> & { counts: number[] }>(
      this.db, [...counted, s.counters], "readonly", (work, done) => {
        this.#checkSignal();
        const counts = counted.map(store => work.table(store).count());
        const fence = counterRequest(work);
        work.after([...counts, fence], () => {
          this.#fence = checkedCounters(fence.result);
          done({ fence: projectRecordFence(this.#fence), now: this.now(), counts: counts.map(read => read.result) });
        });
      });
    const { counts, now, fence } = snapshot;
    for (const [i, store] of rootTables().entries()) await this.#captureKeys(store, counts[i]);
    const [scopes, seals, stageMembers] = counts.slice(rootTables().length);
    return { fence, now, rootCount: counts.slice(0, rootTables().length).reduce((sum, n) => sum + n, 0),
      roots: this.#roots(now, { scopes, seals, stageMembers }), mark: this.#mark };
  }

  async *#keys(store: RootTable): AsyncGenerator<string> {
    let after: string | undefined;
    for (;;) {
      this.#checkSignal();
      const rows = await recordTx<ScratchRow<string>[]>(this.db, [s.indexes], "readonly", (work, done) => {
        const read = work.table(s.indexes).getAll(prefixRange(this.#key("root", store), after), batchSize);
        work.after([read], () => done(read.result));
      });
      for (const { value } of rows) {
        this.#checkSignal();
        after = value;
        yield value;
      }
      if (rows.length < batchSize) return;
    }
  }

  async #rootRow<T>(store: RootTable, key: string) {
    return recordTx<T>(this.db, [store, s.counters], "readonly", (work, done) => {
      const fence = counterRequest(work);
      const row = work.get<T>(store, key);
      work.after([fence, row], () => {
        this.#assertFence(fence.result);
        if (!row.result) invalidGc("missing captured root");
        done(row.result);
      });
    });
  }

  async *#roots(now: number, totals: { scopes: number; seals: number; stageMembers: number }): AsyncGenerator<ProjectRecordReachRoot> {
    for (const [i, store] of rootTables().entries()) {
      for await (const id of this.#keys(store)) {
        const key = i + ":" + id;
        switch (store) {
          case s.receipts: yield await this.#receipt(id, key); break;
          case s.heads: yield await this.#head(id, key); break;
          case s.pins: yield await this.#pin(id, key, now); break;
          case s.stages: yield await this.#stage(id, key, now); break;
          case s.migrations: yield await this.#migration(id, key); break;
          case s.retention: yield await this.#retention(id, key); break;
        }
      }
    }
    if (this.#scopes !== totals.scopes || this.#seals !== totals.seals || this.#stageMembers !== totals.stageMembers) {
      invalidGc("orphan scope, seal or stage membership");
    }
  }

  readonly #mark: ProjectRecordMark = async (input, root, role) => {
    this.#checkSignal();
    const ref = address(input);
    if (role !== "membership") {
      if (this.#currentHead?.key !== root.key) invalidGc("head mark binding");
      await this.#currentHead.verifyRole(ref, role);
      if (role === "path") await this.#currentHead.markPath?.(ref);
    }
    const previous = this.#pendingMarks.get(ref.hash);
    if (previous && !sameRecordRef(previous, ref)) invalidGc("mark address collision");
    this.#pendingMarks.set(ref.hash, ref);
    if (this.#pendingMarks.size === batchSize) await this.#flushMarks();
  };

  async #flushMarks() {
    const marks = [...this.#pendingMarks.values()];
    if (!marks.length) return;
    await this.lease.write<void>([], (work, done) => {
      const reads = marks.map(ref => work.get<ScratchRow<RecordRef>>(s.indexes, this.#key("mark", ref.hash)));
      work.after(reads, () => {
        this.#checkSignal();
        for (const [i, ref] of marks.entries()) {
          const previous = reads[i].result;
          if (previous && !sameRecordRef(previous.value, ref)) invalidGc("mark address collision");
          if (!previous) work.table(s.indexes).add({ key: this.#key("mark", ref.hash), value: ref });
        }
        done();
      });
    });
    this.#pendingMarks.clear();
  }

  async #body(ref: RecordRef): Promise<Uint8Array> {
    this.#checkSignal();
    return checkRecord(await readRow<StoredRecord>(this.db, s.records, ref.hash), ref);
  }

  #memberSource(table: MemberTable, owner: string): ProjectRecordReachReader {
    return { read: async ref => {
      const member = await readRow<StoredMember>(this.db, table, [owner, ref.hash]);
      if (!member || member.owner !== owner || !sameRecordRef(address(member), ref)) invalidGc("scoped membership");
      return this.#body(ref);
    } };
  }

  #listedSource(members: ReadonlyMap<string, RecordRef>): ProjectRecordReachReader {
    return { read: ref => {
      const member = members.get(ref.hash);
      if (!member || !sameRecordRef(member, ref)) invalidGc("signed membership");
      return this.#body(ref);
    } };
  }

  #empty(key: string, expiresAt?: number): ProjectRecordMembershipRoot {
    return { kind: "membership", purpose: "extension", key, count: 0, members: [], source: this.#listedSource(new Map()), expiresAt };
  }

  async #claimOwner(owner: string, kind: "head" | "extension") {
    const previous = await this.#readScratch<string>("owner", owner);
    if (previous && (kind !== "head" || previous !== "head")) invalidGc("shared extension owner");
    if (!previous) await this.#writeScratch(["owner", owner], kind);
  }

  async #flatRoot(key: string, purpose: ProjectRecordMembershipKind, root: Owner): Promise<ProjectRecordMembershipRoot> {
    if (!id(root.owner) || !count(root.count)) invalidGc("extension owner inventory");
    await this.#claimOwner(root.owner, "extension");
    await this.#checkOwnerCount(s.memberships, root.owner, root.count);
    return { kind: "membership", purpose, key, count: root.count,
      members: streamProjectRecordMembers(this.db, s.memberships, root.owner, this.signal),
      source: this.#memberSource(s.memberships, root.owner) };
  }

  async #migration(id: string, key: string) {
    const row = await this.#rootRow<MigrationRoot>(s.migrations, id);
    if (row.projectId !== id || !row.gc || !uuid(row.gc.owner)) invalidGc("migration root");
    if (row.publication && (row.publication.authority !== "v3" || !uuid(row.publication.sideOwner))) invalidGc("migration side owner");
    if (row.pending !== undefined) {
      const { owner, count: expected } = row.pending;
      if (!uuid(owner) || !count(expected) || row.publication || owner === row.gc.owner) invalidGc("migration pending owner");
      const id = migrationProvisionalKey(owner);
      const root = await readRow<ExtensionRoot>(this.db, s.retention, id);
      if (!root || root.key !== id || root.purpose !== "extension" || root.owner !== owner || root.count !== expected) {
        invalidGc("migration pending retention binding");
      }
    }
    if (this.#metadata.enabled) {
      await this.#metadata.mark("migration", row.gc.owner);
      if (row.publication) {
        const owner = row.publication.sideOwner;
        const published = await readRow<{ stageId: string; active: boolean; migration?: { projectId: string } }>(this.db, s.snapshots, owner);
        if (published?.stageId !== owner || published.active !== true || published.migration?.projectId !== id) {
          invalidGc("migration side owner binding");
        }
        await this.#metadata.mark("migration", owner);
      }
    }
    return this.#flatRoot(key, "recovery", row.gc);
  }

  async #stage(id: string, key: string, now: number): Promise<ProjectRecordReachRoot> {
    const row = await this.#rootRow<StoredStage>(s.stages, id);
    checkStage(id, row);
    const [seal, retired] = await Promise.all([
      readRow<Seal>(this.db, s.seals, id), readRow(this.db, s.indexes, retiredProjectStageKey(id)),
    ]);
    if (retired !== undefined || seal && (seal.count !== row.count || seal.bytes !== row.bytes)) invalidGc("stage seal or retirement");
    await this.#checkOwnerCount(s.stageMembers, id, row.count);
    if (seal) this.#seals++;
    if (row.lease.expiresAt <= now) this.#expiredStage ??= id;
    return { kind: "stage", key, stage: row.lease, count: row.count, seal, members: this.#stageInventory(row), source: this.#memberSource(s.stageMembers, id) };
  }

  async *#stageInventory(row: StoredStage) {
    let bytes = 0;
    for await (const ref of streamProjectRecordMembers(this.db, s.stageMembers, row.stageId, this.signal)) {
      bytes += ref.rawBytes;
      this.#stageMembers++;
      yield ref;
    }
    if (bytes !== row.bytes) invalidGc("stage byte total");
  }

  async #receipt(id: string, key: string) {
    const row = await this.#rootRow<SavedReceipt>(s.receipts, id);
    const commit = decodeProjectCommit(row.control);
    if (row.id !== id || !matchesProjectRecordReply(commit, row.receipt) || row.receipt.id !== id) {
      invalidGc("receipt control binding");
    }
    await this.#receiptSides(id, commit, row.receipt);
    if (commit.result) {
      const members = await this.#receiptInventory(id, "result", commit.result);
      if (members.length !== 1) invalidGc("result inventory");
      parseCanonicalJson(await this.#body(commit.result));
    }
    if (commit.mutation.kind === "delete" && "kind" in commit.next) {
      const ref = commit.next.tombstone;
      const members = await this.#receiptInventory(id, "tombstone", ref);
      if (members.length !== 1) invalidGc("tombstone inventory");
      decodeProjectDeletion(ref, await this.#body(ref), commit);
      const current = await readRow<StoredHead>(this.db, s.heads, commit.projectId);
      if (!current || !("kind" in current) || current.kind !== "tombstone" || current.generation !== commit.next.generation ||
          !sameRecordRef(address(current.tombstone), ref)) invalidGc("missing receipt tombstone");
      await this.#writeScratch(["tombstone", commit.projectId], commit.next);
    }
    return this.#empty(key);
  }

  async #receiptInventory(receiptId: string, purpose: DurablePurpose, anchor: RecordRef, position = 0) {
    const key = durableKey(receiptId, purpose, position);
    const row = checkDurable(await readRow<DurableRoot>(this.db, s.retention, key), key, receiptId, purpose, anchor);
    const members = row.members.map(address);
    await this.#writeScratch(["durable", key], true);
    return members;
  }

  async #receiptSides(receiptId: string, commit: Commit, receipt: ProjectCommitReceipt) {
    if (!commit.sideRefs.length) return;
    const closures: RecordRef[][] = [];
    for (const [i, anchor] of commit.sideRefs.entries()) {
      closures.push(await this.#receiptInventory(receiptId, "side", anchor, i));
    }
    const { recordRefs, rows } = await prepareProjectRecordSides(commit, () => invalidGc("unscoped side record"), {
      signal: this.signal,
      readSide: index => this.#listedSource(new Map(closures[index].map(ref => [ref.hash, ref]))).read,
    });
    if (!closures.every((refs, i) => sameInventory(refs, recordRefs[i]))) invalidGc("exact signed side inventory");
    for (const row of rows) {
      if (row.store !== "workflowRuns") continue;
      const { run, archived } = row.value;
      if (!sameProjectGuard(receipt.replayGuard, { runId: run.runId, runVersion: run.runVersion, archived })) {
        invalidGc("receipt workflow guard");
      }
    }
  }

  async #retention(id: string, key: string): Promise<ProjectRecordMembershipRoot> {
    const row = await this.#rootRow<ExtensionRoot | DurableRoot>(s.retention, id);
    if (row.key !== id) invalidGc("retention key");
    if ("owner" in row && isExtension(row.purpose)) return this.#flatRoot(key, row.purpose, row);
    if (!("members" in row) || !await this.#readScratch("durable", id)) invalidGc("unknown or unbound retention root");
    const refs = row.members.map(address).sort((left, right) => left.hash < right.hash ? -1 : Number(left.hash > right.hash));
    return { kind: "membership", key, purpose: row.purpose, anchor: row.anchor, count: row.count, members: refs,
      source: this.#listedSource(new Map(refs.map(ref => [ref.hash, ref]))) };
  }

  async #head(id: string, key: string) {
    const head = await this.#rootRow<StoredHead>(s.heads, id);
    const scope = await readRow<HeadScope>(this.db, s.scopes, id);
    if ("kind" in head) {
      const signed = await this.#readScratch<ProjectTombstone>("tombstone", id);
      if (scope || !signed || head.kind !== "tombstone" || head.formatVersion !== 3 || head.id !== id ||
          signed.generation !== head.generation || !sameRecordRef(signed.tombstone, address(head.tombstone))) invalidGc("head tombstone");
      return this.#empty(key);
    }
    assertProjectHead(head);
    if (!scope || scope.id !== id || head.id !== id || scope.generation !== head.generation ||
        scope.refsDigest !== head.refsDigest) invalidGc("head scope binding");
    this.#scopes++;
    return this.#headRoot(key, head, scope.scope, scope.count, scope.retained);
  }

  async #pin(pinId: string, key: string, now: number) {
    const pin = await this.#rootRow<StoredPin>(s.pins, pinId);
    assertProjectHead(pin.head);
    if (pin.pinId !== pinId || pin.projectId !== pin.head.id || !id(pin.principal) || !count(pin.expiresAt) ||
        !matchesProjectExpected(pin.head, pin.expected) || !uuid(pin.scope) || !uuid(pin.retained!) || !count(pin.scopeCount) ||
        pin.purpose !== "readerPin" && pin.purpose !== "exportPin") invalidGc("pin binding");
    if (pin.expiresAt <= now) {
      if (this.#expiredPins.length < batchSize) this.#expiredPins.push(pinId);
      return this.#empty(key, pin.expiresAt);
    }
    return this.#headRoot(key, pin.head, pin.scope, pin.scopeCount, pin.retained);
  }

  async #auditComponent(members: AsyncIterable<RecordRef>, expected: number, root: { key: string; purpose: "project" }) {
    let seen = 0, previous = "";
    for await (const member of members) {
      this.#checkSignal();
      const ref = address(member);
      if (++seen > expected || ref.hash <= previous) invalidGc("head component inventory");
      await this.#body(ref);
      await this.#mark(ref, root, "membership");
      previous = ref.hash;
    }
    if (seen !== expected) invalidGc("incomplete head component");
  }

  #checkOwnerCount(table: MemberTable, owner: string, expected: number) {
    return recordTx<void>(this.db, [table], "readonly", (work, done) => {
      const size = work.table(table).count(projectGcOwnerRange(owner));
      work.after([size], () => {
        if (size.result !== expected) invalidGc("owner inventory count");
        done();
      });
    });
  }

  async #headRoot(key: string, head: ProjectHead, owner: string, activeCount: number, retained: string | undefined): Promise<ProjectRecordHeadRoot> {
    if (!uuid(owner) || retained === undefined || !uuid(retained) || !count(activeCount)) invalidGc("head inventory binding");
    await this.#claimOwner(owner, "head");
    await this.#checkOwnerCount(s.memberships, owner, activeCount);
    const tree = await readRow<MembershipNode>(this.db, s.trie, retained);
    if (!tree || !count(tree.count) || tree.count < 1) invalidGc("retained root count");
    const root = { key, purpose: "project" as const };
    const metadata = this.#metadata;
    await this.#auditComponent(streamProjectRecordMembers(this.db, s.memberships, owner, this.signal), activeCount, root);
    await this.#auditComponent(trieMembers(this.db, retained, -1, this.signal,
      metadata.enabled ? id => metadata.markTrieNode(id) : undefined), tree.count, root);
    const catalog = metadata.enabled ? await metadata.markBranch(head) : undefined;
    const markPath = catalog ? (ref: RecordRef | null) => metadata.markPrefix(head, catalog, ref,
      (id, address) => this.#auditPrefixTrie(id, address)) : undefined;
    await markPath?.(null);
    return { ...root, kind: "head", head, index: this.#headIndex(key), ...this.#headSource(key, head, owner, retained, markPath) };
  }

  async #auditPrefixTrie(id: string, ref: RecordRef) {
    const member = await recordTx<RecordRef | null>(this.db, [s.trie], "readonly", (work, done) =>
      readTrieMember(work, id, ref.hash, done));
    if (!member || !sameRecordRef(member, ref)) invalidGc("retained prefix address");
    await this.#markPrefixTrie(id);
  }

  async #markPrefixTrie(id: string, after = -1) {
    this.#checkSignal();
    if (!uuid(id)) invalidGc("prefix trie node ID");
    if (await this.#metadata.seen("trie", id)) return;
    const row = await readRow<MembershipNode>(this.db, s.trie, id);
    if (!row || row.id !== id || !hash(row.sample)) invalidGc("prefix trie node");
    if ("ref" in row) {
      if (row.count !== 1 || address(row.ref).hash !== row.sample) invalidGc("prefix trie leaf");
    } else {
      if (!count(row.count) || row.count < 2 || !Number.isInteger(row.split) ||
          row.split <= after || row.split >= 256 || row.zero === row.one) invalidGc("prefix trie split");
      await this.#markPrefixTrie(row.zero, row.split);
      await this.#markPrefixTrie(row.one, row.split);
    }
    await this.#metadata.markTrieNode(id);
  }

  #headIndex(root: string): ProjectRecordHeadRoot["index"] {
    return {
      claimNode: async id => {
        if (await this.#readScratch("node", root, id)) return false;
        await this.#writeScratch(["node", root, id], true);
        return true;
      },
      addMarker: marker => this.#writeScratch(["marker", root, marker], true, "put"),
      hasMarker: async marker => await this.#readScratch("marker", root, marker) === true,
      geometry: {
        get: ref => this.#readScratch("geometry", root, ref.hash),
        put: facts => this.#writeScratch(["geometry", root, facts.ref.hash], facts),
      },
    };
  }

  #headSource(key: string, head: ProjectHead, owner: string,
    retained: string, markPath?: (ref: RecordRef) => Promise<void>): Pick<ProjectRecordHeadRoot, "source" | "currentOnlyBaseRecipe"> {
    let observed: ComponentAddress | undefined;
    const scoped = async (hash: string, component?: ComponentAddress["component"]) => {
      const result = await recordTx<ComponentAddress>(this.db, [s.memberships, s.trie], "readonly", (work, done) => {
        const accept = (ref: RecordRef | null, component: ComponentAddress["component"]) => {
          if (!ref || ref.hash !== hash) invalidGc("head " + component + " membership");
          done({ ref: address(ref), component });
        };
        const fromTrie = () => readTrieMember(work, retained, hash, ref => accept(ref, "retained"));
        if (component === "retained") return fromTrie();
        const active = work.get<StoredMember>(s.memberships, [owner, hash]);
        work.after([active], () => {
          if (active.result && active.result.owner !== owner) invalidGc("active owner");
          if (active.result || component === "active") accept(active.result ?? null, "active");
          else fromTrie();
        });
      });
      observed = result;
      return result.ref;
    };
    this.#currentHead = { key, markPath, async verifyRole(ref, role) {
      const component = role === "currentParts" || role === "currentWorkflow" || role === "attachments" ? "active" : "retained";
      if (observed?.component === component && sameRecordRef(observed.ref, ref)) return;
      if (!sameRecordRef(await scoped(ref.hash, component), ref)) invalidGc("head component address");
    } };
    // The recipe codec reads its type-10 item root before the chunks, then calls the marker lookup.
    let item: ProjectRecordHeadRoot["head"]["refs"]["baseMetadata"] | undefined;
    return {
      source: {
        read: async ref => {
          if (!sameRecordRef(await scoped(ref.hash), ref)) invalidGc("head scoped address");
          if (ref.type === 10) item = { ...ref, type: 10 };
          return this.#body(ref);
        },
        lookupWorkflow: async hash => {
          const ref = await scoped(hash);
          if (ref.type !== 10) invalidGc("workflow scoped type");
          return { header: { ...ref, type: 10 }, raw: await this.#body(ref) };
        },
      },
      currentOnlyBaseRecipe: async marker => {
        if (!item) return false;
        const key = { baseId: head.baseId, base: head.refs.base, baseMetadata: head.refs.baseMetadata, marker, recipe: item };
        const index = baseRecipeIndexKey(key);
        const binding = await readIndex<typeof key>(this.db, index);
        return !!binding && baseRecipeIndexKey(binding)[1] === index[1];
      },
    };
  }

  async #candidates(limit: number) {
    const candidates: string[] = [];
    let after: string | undefined;
    for (;;) {
      this.#checkSignal();
      if (await this.isStale()) throw new StaleCollection();
      const rows = await recordTx<IDBValidKey[]>(this.db, [s.records, s.indexes], "readonly", (work, done) => {
        const page = work.table(s.records).getAllKeys(after === undefined ? undefined : IDBKeyRange.lowerBound(after, true), batchSize);
        work.after([page], () => {
          const reads = page.result.map(key => {
            if (typeof key !== "string" || !hash(key)) invalidGc("pool key");
            return work.table(s.indexes).getKey(this.#key("mark", key));
          });
          work.after(reads, () => {
            after = page.result.at(-1) as string | undefined;
            done(page.result.filter((_key, i) => reads[i].result === undefined));
          });
        });
      });
      for (const key of rows) {
        this.#checkSignal();
        const row = await readRow<StoredRecord>(this.db, s.records, key);
        if (!row || row.hash !== key) invalidGc("sweep candidate address");
        checkRecord(row, row);
        candidates.push(row.hash);
        if (candidates.length === limit) return candidates;
      }
      if (after === undefined) return candidates;
    }
  }

  async sweepIfCurrent(_snapshot: ProjectRecordMarkSnapshot, limit: number, canSweep: Parameters<ProjectRecordSweepSource["sweepIfCurrent"]>[2]) {
    await this.#flushMarks();
    await this.#metadata.plan(async owner => !!await this.#readScratch("owner", owner),
      async hash => !!await this.#readScratch("mark", hash));
    const candidates = await this.#candidates(Math.min(limit, batchSize));
    return this.#delete(candidates, canSweep);
  }

  async #delete(candidates: string[], canSweep: Parameters<ProjectRecordSweepSource["sweepIfCurrent"]>[2]) {
    const stageId = this.#expiredStage;
    const pins = this.#expiredPins;
    let transaction: IDBTransaction | undefined;
    const cancel = () => {
      try { transaction?.abort(); } catch { /* The transaction has finished. */ }
    };
    this.signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await recordTx<number>(this.db, [s.records, s.indexes, s.counters, s.stages, s.stageMembers, s.seals, s.pins, s.memberships, s.trie, s.identity, s.snapshots], "readwrite",
        (work, done) => {
          transaction = work.transaction;
          this.#checkSignal();
          const fence = counterRequest(work);
          const marks = candidates.map(hash => work.table(s.indexes).getKey(this.#key("mark", hash)));
          const stage = stageId === undefined ? undefined : work.get<StoredStage>(s.stages, stageId);
          const pinRows = pins.map(pinId => work.get<StoredPin>(s.pins, pinId));
          work.after([fence, stage, ...marks, ...pinRows], () => this.lease.check(work, () => {
            this.#checkSignal();
            const current = checkedCounters(fence.result);
            const now = this.now();
            if (!canSweep(projectRecordFence(current), now)) return done(0);
            if (marks.some(mark => mark.result !== undefined)) invalidGc("marked sweep candidate");
            if (stageId !== undefined) {
              const row = stage?.result;
              if (!row || row.lease.expiresAt > now) invalidGc("expired stage fence");
              retireProjectIdbStage(work, stageId);
            }
            for (const [i, pinId] of pins.entries()) {
              const row = pinRows[i].result;
              if (!row || row.expiresAt > now) invalidGc("expired pin fence");
              work.table(s.pins).delete(pinId);
            }
            for (const hash of candidates) work.table(s.records).delete(hash);
            if (candidates.length || stageId !== undefined || pins.length) {
              advanceRecordCounters(work, current, { roots: !!candidates.length || stageId !== undefined, leases: stageId !== undefined || !!pins.length });
            }
            this.#metadata.sweep(work, () => done(candidates.length));
          }));
        });
    } finally {
      this.signal?.removeEventListener("abort", cancel);
    }
  }
}

export async function collectProjectRecordsIdb(db: RecordDatabase, maxRecords: number, now: () => number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!count(maxRecords)) invalidGc("sweep limit");
  if (maxRecords === 0) return 0;
  const lease = await ProjectIdbMaintenanceLease.open(db, "collection", signal);
  const pass = new CollectionPass(lease, now, signal);
  try {
    return await collectProjectRecords(pass, maxRecords, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof StaleCollection || error instanceof LostProjectMaintenanceLease || await pass.isStale() ||
        await pass.metadataChanged()) return 0;
    throw error;
  } finally {
    try { await pass.cleanup(); }
    finally { await lease.close().catch(() => {}); }
  }
}
