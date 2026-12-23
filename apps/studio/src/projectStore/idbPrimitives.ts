import { canonicalJsonBytes, type RecordRef } from "../../../../packages/project-file/src/v6Records.ts";
import { projectDatabaseTransaction, type IdBWork } from "../projectIdb.ts";
import type { ProjectRecordSweepFence, ProjectRecordTransactionPin } from "./commit.ts";
import type { ProjectHead, ProjectRecordBaseRecipeKey, ProjectTombstone, Stage } from "./records.ts";

export const projectRecordStores = {
  records: "records", stages: "stages", seals: "seals", stageMembers: "stageMembers3", pins: "pins", migrations: "migrations", heads: "heads3", memberships: "memberships3", counters: "counters3", receipts: "receipts3", creations: "creations3", sides: "sides3", scopes: "headScopes3", identity: "identity3", snapshots: "snapshotIdentities3",
  indexes: "recordIndexes3", retention: "retention3", trie: "membershipTrie3",
} as const;

export type RecordDatabase = IDBDatabase;
export type StoreName = typeof projectRecordStores[keyof typeof projectRecordStores];
export type StoredRecord = RecordRef & { raw: Uint8Array; insertId: string };
export type StoredStage = { stageId: string; principal: string; lease: Stage; revision: number; count: number; bytes: number; addedBytes: number };
export type StoredMember = RecordRef & { owner: string; preparedScope?: true };
export type StoredHead = ProjectHead | ProjectTombstone;
export type StoredPin = ProjectRecordTransactionPin & {
  principal: string; scope: string; scopeCount: number; retained?: string; head: ProjectHead; purpose: "readerPin" | "exportPin";
};
export type HeadScope = { id: string; generation: number; refsDigest: string; scope: string; count: number; retained?: string };
export type MembershipNode = { id: string; sample: string; count: number } & (
  { ref: RecordRef } | { split: number; zero: string; one: string });
export type RecordCounters = { key: "state"; generation: number; leaseGeneration: number; identityEpoch: number };

export type RecordWork = IdBWork & {
  table(name: StoreName): IDBObjectStore;
  get<T>(name: StoreName, key: IDBValidKey): IDBRequest<T | undefined>;
};

export function recordTx<T>(db: RecordDatabase, stores: readonly string[], mode: IDBTransactionMode,
  start: (work: RecordWork, done: (value: T) => void) => void): Promise<T> {
  return projectDatabaseTransaction(db, [...new Set(stores)], mode, (work, done) => {
    const table = (name: StoreName) => work.transaction.objectStore(name);
    start({ ...work, table, get: <R>(name: StoreName, key: IDBValidKey) => table(name).get(key) as IDBRequest<R | undefined> }, done);
  });
}

export function readRow<T>(db: RecordDatabase, store: StoreName, key: IDBValidKey): Promise<T | undefined> {
  return recordTx(db, [store], "readonly", (work, done) => {
    const read = work.get<T>(store, key);
    work.after([read], () => done(read.result));
  });
}

export function counterRequest(work: RecordWork) { return work.get<RecordCounters>(projectRecordStores.counters, "state"); }

export function recordCounters(row: RecordCounters | undefined): RecordCounters {
  return row ?? { key: "state", generation: 0, leaseGeneration: 0, identityEpoch: 0 };
}

export function bumpRecordCounter(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value === Number.MAX_SAFE_INTEGER) {
    throw new RangeError("Project record counter exhausted.");
  }
  return value + 1;
}

export function advanceRecordCounters(work: RecordWork, previous: RecordCounters,
  changes: { roots?: boolean; leases?: boolean; identityEpoch?: number }) {
  work.table(projectRecordStores.counters).put({
    ...previous,
    generation: changes.roots ? bumpRecordCounter(previous.generation) : previous.generation,
    leaseGeneration: changes.leases ? bumpRecordCounter(previous.leaseGeneration) : previous.leaseGeneration,
    identityEpoch: changes.identityEpoch ?? previous.identityEpoch,
  } satisfies RecordCounters);
}

export function projectRecordFence(row: RecordCounters): ProjectRecordSweepFence {
  return { generation: String(row.generation), leaseGeneration: String(row.leaseGeneration) };
}

export function memberRange(owner: string, after?: string): IDBKeyRange {
  return IDBKeyRange.bound([owner, after ?? ""], [owner, []], after !== undefined, true);
}

export const migrationProvisionalKey = (owner: string) => "migration-stage:" + owner;

export function membershipBit(hash: string, offset: number): number {
  return (Number.parseInt(hash[Math.floor(offset / 4)], 16) >> (3 - offset % 4)) & 1;
}

/** Indexed point lookup. Each child has a strictly larger split bit than its parent. */
export function readTrieMember(work: RecordWork, root: string | undefined, hash: string,
  done: (ref: RecordRef | null) => void, after = -1): void {
  if (!root) return done(null);
  const read = work.get<MembershipNode>(projectRecordStores.trie, root);
  work.after([read], () => {
    const row = read.result;
    if (!row || row.id !== root) throw new Error("Missing project membership node.");
    if ("ref" in row) {
      if (row.count !== 1 || row.sample !== row.ref.hash) throw new Error("Corrupt project membership leaf.");
      return done(row.ref.hash === hash ? row.ref : null);
    }
    if (!Number.isInteger(row.split) || row.split <= after || row.split >= 256 ||
        !Number.isSafeInteger(row.count) || row.count < 2) throw new Error("Corrupt project membership branch.");
    readTrieMember(work, membershipBit(hash, row.split) ? row.one : row.zero, hash, done, row.split);
  });
}

/** Internal collection/migration primitive. Bind the owner to the captured root before calling. */
export async function* streamProjectRecordMembers(db: RecordDatabase,
  table: typeof projectRecordStores.stageMembers | typeof projectRecordStores.memberships, owner: string,
  signal?: AbortSignal): AsyncGenerator<RecordRef> {
  let after: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const rows = await recordTx<StoredMember[]>(db, [table], "readonly", (work, done) => {
      const page = work.table(table).getAll(memberRange(owner, after), 128);
      work.after([page], () => done(page.result));
    });
    for (const row of rows) {
      signal?.throwIfAborted();
      if (row.owner !== owner || after && row.hash <= after) throw new Error("Invalid project member inventory.");
      const { type, hash, rawBytes } = row;
      after = hash;
      yield { type, hash, rawBytes };
    }
    if (rows.length < 128) return;
  }
}

export type IndexValue<T> = { key: IDBValidKey; value: T };
const decoder = new TextDecoder();
export const indexKey = (kind: string, key: unknown): [string, string] => [kind, decoder.decode(canonicalJsonBytes(key))];
export const baseRecipeIndexKey = (key: ProjectRecordBaseRecipeKey) => indexKey("baseRecipe", key);

/** Catalog identity follows the immutable history tip through cursor moves and project copies. */
export function projectIndexBranchIdentity(head: ProjectHead) {
  return [head.baseId, head.refs.base, head.refs.baseMetadata, head.refs.tip, head.checkpoint] as const;
}

export const snapshotMeasurementCatalogKey = (head: ProjectHead) => indexKey("snapshotMeasureCatalog", projectIndexBranchIdentity(head));
function baseKey(head: ProjectHead) { return [head.baseId, head.refs.base, head.refs.baseMetadata]; }
export const prefixCatalogKey = (head: ProjectHead) => indexKey("prefixCatalog", projectIndexBranchIdentity(head));
export const privatePrefixKey = (catalog: string, head: ProjectHead, path: RecordRef | null) =>
  ["privatePrefix", catalog, indexKey("prefix", [...baseKey(head), path])[1]];

export async function readIndex<T>(db: RecordDatabase, key: IDBValidKey) {
  return (await readRow<IndexValue<T>>(db, projectRecordStores.indexes, key))?.value;
}
