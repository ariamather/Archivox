import { checkedUnitReceipt, isSiteUnitAction, siteUnitKey, unitEvidenceError, type SiteUnitWrite, type UnitIndex } from "./siteUnitEvidence.ts";
import { verifySiteProposalWrite, type SiteProposalWrite } from "./siteProposal.ts";
import { agentEvidenceAddress, agentOperationRequestKey } from "./scope.ts";
import type { StoredAgentReceipt } from "./agentWrites.ts";
import {
  isHash, isCounter, isIdentifier, resolveProjectAttachments, PROJECT_RECORD_MEASUREMENT_VERSION,
  readProjectBaseMetadata, decodeProjectPathNode, readProjectPathCheckpoint, readProjectPathStep, assertProjectHead,
  recordCache, captureProjectCommit, sameSeal, projectRecordSideKey, decodeProjectCommit, projectHeadToken,
  matchesLiveGuard, sameProjectExpected, sameProjectGuard, ProjectStageSealAccumulator, verifyProjectRecordFrame, assertProjectStage,
  matchesProjectExpected, type ProjectHead, type Stage, type ProjectLiveStage,
  type ProjectRecordCursorKey, type ProjectRecordCursorObservation, type ProjectRecordHistoryKey,
  type ProjectRecordHistoryObservation, type ProjectRecordMeasurementIndex, type ProjectRecordPageKey,
  type ProjectRecordPageObservation, type ProjectRecordSnapshotFrontier, type ProjectRecordSnapshotPage,
  type ProjectPathRecord, type ProjectPathStep, type ProjectRecordRef, type ProjectRecordBaseRecipeKey,
  type PreparedProjectRecordSide, type Commit, type ProjectPinnedRead, type ProjectRecordSnapshotAuthority,
  type ProjectRecordSnapshotPath, type ProjectCommitReceipt, type ProjectCommitResult, type ProjectCreationReceipt,
  type ProjectRecovery, type Seal, type ProjectStagedReadSource, type VerifiedProjectRecord, type Expected,
  type ProjectRecordStore, type ProjectRecordStoreExtension, isProjectProgramEntryMarker, assertRecipePosition,
  invalidLiveRecipe, isProjectProgramMarker, type ProjectProgramPoint,
} from "./records.ts";
import type { ProjectRecordDraftCopySourceProof } from "./edits.ts";
import type { ProjectIdbDraftPublication } from "./operations.ts";
import type { ProjectLiveScope, StudioProjectReceiptScope, StudioAgentRequestQuery } from "./scope.ts";
import {
  sameRecordRef, canonicalJsonBytes, parseCanonicalJson, compareBytes, recordRef, type RecordRef, type RecordReader, type Hash, sha256Hex,
} from "../../../../packages/project-file/src/v6Records.ts";
import {
  PROJECT_DATABASE_NAME, openStudioDatabase, upgradeProjectStores,
} from "../projectIdb.ts";
import {
  MAX_PROJECT_RECORD_BATCH_ITEMS, MAX_PROJECT_RECORD_BATCH_RAW_BYTES, decideProjectCommit, planCapturedProjectCommit,
  recoverProjectRecordWrite, checkProjectRecordReplay, lookupProjectRecordCreation, projectRecordTransactionReadSet,
  type ProjectRecordTransactionPin, type ProjectCommitLive,
  type ProjectCommitPlannerBackend, type ProjectCommitPreflightScope, type ProjectCommitPublication,
  type ProjectCommitReadSet, type ProjectCommitReplayReads, type ProjectRecordCreationContext,
  type ProjectRecordSnapshotIdentityIndex, type ProjectRecordTransactionWrite, type ProjectRecordTransitionAuthority,
  projectSuccessorHead,
} from "./commit.ts";
import {
  ProjectIdbMaintenanceLease, cacheProjectIndexReads, historicalProjectSize, measureProjectIndexPoint,
  pathIndexBatchSize, projectIndexGeometryFits, readProjectIndexEdge, walkProjectIndexPoints,
  LostProjectMaintenanceLease, collectProjectRecordsIdb, projectGcOwnerRange, retiredProjectStageKey,
  retireProjectIdbStage, type ProjectIndexGeometry, type ProjectIndexPathEntry, type ProjectIndexPathScratch,
  type ProjectIndexPathSource, type ProjectIndexPoint, type ProjectIndexScope,
} from "./idbMaintenance.ts";
import {
  advanceRecordCounters, baseRecipeIndexKey, bumpRecordCounter, counterRequest, indexKey, memberRange, membershipBit,
  prefixCatalogKey, privatePrefixKey, projectRecordFence, projectRecordStores, readIndex, readRow, readTrieMember,
  recordCounters, recordTx, snapshotMeasurementCatalogKey,
  type HeadScope, type IndexValue, type MembershipNode, type RecordCounters, type RecordDatabase, type RecordWork,
  type StoreName, type StoredHead, type StoredMember, type StoredPin, type StoredRecord, type StoredStage,
} from "./idbPrimitives.ts";
import { readWorkflowIndex } from "../../../../packages/project-file/src/v6Workflow.ts";
import { readV6ProjectNamedParts } from "../../../../packages/project-file/src/v6ProjectHistory.ts";
import { createPageReader } from "../../../../packages/project-file/src/pageCodec.ts";
import { scenePageKey } from "../../../../packages/core/src/renderProtocol.ts";
import type { migrationIndexGeometry } from "./migration.ts";
import { sameWorkflowValue } from "../../../../packages/core/src/workflowScene.ts";
import type { ProjectCreationKey } from "../projectPersistenceProtocol.ts";
import { workflowViewKeys } from "../workflowSavedViews.ts";
import {
  type GuidanceSkill, guidanceLimits, assembleGuidance, validateGuidance, validateGuidanceLibrary,
  type GuidanceNodeDraft, type GuidancePin,
} from "../../../../packages/core/src/skills/guidance.ts";
import {
  builtinGuidanceSkills, historicalBuiltinGuidanceSkills, isBuiltinSkillId,
} from "../../../../packages/core/src/skills/builtins.ts";
import { isWorkflowInstance, type WorkflowInstanceId } from "../../../../packages/core/src/workflowGraph.ts";
import { entries, readDigest, record } from "../../../../packages/core/src/workflowReplicationValidation.ts";

const s = projectRecordStores;

const schema: Record<StoreName, string | string[]> = {
  records: "hash", stages: "stageId", seals: "stageId", stageMembers3: ["owner", "hash"], pins: "pinId", migrations: "projectId", heads3: "id", memberships3: ["owner", "hash"], counters3: "key", receipts3: "id", creations3: "opId",
  sides3: ["store", "id"], headScopes3: "id", identity3: ["id", "owner"], snapshotIdentities3: "stageId", recordIndexes3: "key", retention3: "key", membershipTrie3: "id",
};

function upgrade(request: IDBOpenDBRequest, version: number) {
  upgradeProjectStores(request, version);
  const db = request.result;
  for (const [name, keyPath] of Object.entries(schema)) db.createObjectStore(name, { keyPath });
  const tx = request.transaction!;
  tx.objectStore(projectRecordStores.pins).createIndex("expiresAt", "expiresAt");
  tx.objectStore(projectRecordStores.stages).createIndex("expiresAt", "lease.expiresAt");
  tx.objectStore(projectRecordStores.sides).createIndex("projectId", "projectId");
  tx.objectStore(projectRecordStores.sides).createIndex("byReplayGuard", ["projectId", "runVersion", "runId", "archiveKey"]);
  tx.objectStore(projectRecordStores.sides).createIndex("byProjectVersion", ["projectId", "runVersion"]);
  tx.objectStore(projectRecordStores.identity).createIndex("identity", "id");
}

/** Explicit v3 upgrade. The legacy entry point continues to request version 2. */
export function openProjectRecordsDatabase(name = PROJECT_DATABASE_NAME): Promise<RecordDatabase> {
  return openStudioDatabase(name, 3, upgrade);
}

/** Retained membership is a bounded-depth ordered trie. The caller reads its root count independently. */
export async function* streamProjectRecordTrie(db: RecordDatabase, root: string,
  signal?: AbortSignal): AsyncGenerator<RecordRef> {
  const pending = [{ id: root, after: -1 }];
  const prefetched = new Map<string, MembershipNode>();
  let previous = "";
  while (pending.length) {
    signal?.throwIfAborted();
    const refs = await recordTx<RecordRef[]>(db, [projectRecordStores.trie], "readonly", (work, done) => {
      const leaves: RecordRef[] = [];
      let remaining = 512;
      function next() {
        signal?.throwIfAborted();
        // A transaction can consume more branch reads without growing the leaf page or the read-ahead window.
        while (pending.length && leaves.length < 128) {
          const { id, after } = pending.at(-1)!;
          const row = prefetched.get(id);
          if (!row) break;
          pending.pop();
          prefetched.delete(id);
          if ("ref" in row) {
            if (row.count !== 1 || row.sample !== row.ref.hash || row.ref.hash <= previous) {
              throw new Error("Invalid project membership leaf order.");
            }
            previous = row.ref.hash;
            leaves.push(row.ref);
          } else {
            if (!Number.isInteger(row.split) || row.split <= after || row.split >= 256) {
              throw new Error("Invalid project membership branch.");
            }
            pending.push({ id: row.one, after: row.split }, { id: row.zero, after: row.split });
          }
        }
        if (!pending.length || leaves.length === 128 || remaining === 0) return done(leaves);
        // Read sibling branches together while consuming leaves in the original depth-first order.
        const ids = new Set<string>();
        const limit = Math.min(remaining, Math.max(1, 32 - prefetched.size));
        for (let index = pending.length - 1; index >= 0 && ids.size < limit; index--) {
          const { id } = pending[index];
          if (!prefetched.has(id)) ids.add(id);
        }
        const requests = Array.from(ids, id => ({ id, read: work.get<MembershipNode>(projectRecordStores.trie, id) }));
        remaining -= requests.length;
        work.after(requests.map(({ read }) => read), () => {
          for (const { id, read } of requests) {
            const row = read.result;
            if (!row || row.id !== id) throw new Error("Missing project membership node.");
            prefetched.set(id, row);
          }
          next();
        });
      }
      next();
    });
    for (const ref of refs) {
      signal?.throwIfAborted();
      yield ref;
    }
  }
}

const maxWindowHashes = 256;
const maxWindowReads = 2048;
const uuidTailLimit = 2 ** 48;
type Branch = Exclude<MembershipNode, { ref: RecordRef }>;

function differentBit(left: string, right: string) {
  for (let i = 0; i < 64; i++) {
    const bits = Number.parseInt(left[i], 16) ^ Number.parseInt(right[i], 16);
    if (bits) return i * 4 + Math.clz32(bits) - 28;
  }
  return 256;
}

/** Persistent binary radix tree. Immutable leaves and unchanged subtrees are shared by heads and pins. */
export class MembershipBuilder {
  readonly #pending = new Map<string, { row: MembershipNode; prefix: number; superseded?: true }>();
  readonly #recent = new Map<string, MembershipNode>();
  readonly #known = new Map<string, RecordRef>();
  #prefix = 0;
  #uuidPrefix = "";
  #uuidTail = uuidTailLimit;
  readonly db: RecordDatabase;
  root: string | undefined;
  readonly lease?: ProjectIdbMaintenanceLease;
  readonly cacheCapacity: number;
  readonly writeBatch: number;
  readonly orderedWrites: boolean;

  constructor(db: RecordDatabase, root: string | undefined, lease?: ProjectIdbMaintenanceLease,
    cacheCapacity = 8192, writeBatch = 128, orderedWrites = false) {
    this.db = db;
    this.root = root;
    this.lease = lease;
    this.cacheCapacity = cacheCapacity;
    this.writeBatch = writeBatch;
    this.orderedWrites = orderedWrites;
  }

  #load(id: string, hash: string, after: number, inserting: boolean): MembershipNode | Promise<MembershipNode> {
    const pending = this.#pending.get(id);
    if (pending) return pending.row;
    const node = this.#recent.get(id);
    if (node) {
      this.#remember(node);
      return node;
    }
    return this.#readPaths(id, [hash], after, inserting, 256 - after).then(found => {
      if (!found) throw new Error("Missing project membership node.");
      return found;
    });
  }

  /** Read the immutable routes shared by a window, using the same bounded cache as ordinary point reads. */
  async prefetch(refs: readonly RecordRef[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!this.root) return;
    const hashes = new Set<string>();
    for (const { hash } of refs) {
      if (!this.#known.has(hash)) hashes.add(hash);
      if (hashes.size === maxWindowHashes) break;
    }
    if (hashes.size) await this.#readPaths(this.root, [...hashes], -1, true, Math.min(maxWindowReads, this.cacheCapacity), signal);
    signal?.throwIfAborted();
  }

  #readPaths(root: string, hashes: string[], after: number, inserting: boolean, budget: number, signal?: AbortSignal) {
    return recordTx<MembershipNode | undefined>(this.db, [s.trie], "readonly", (work, done) => {
      let pending = 0;
      let first: MembershipNode | undefined;
      const visit = (node: MembershipNode, start: number, end: number, previous: number) => {
        if (node.id === root) first = node;
        if ("ref" in node) {
          if (node.count !== 1 || node.sample !== node.ref.hash) throw new Error("Corrupt project membership leaf.");
          return;
        }
        const { split } = node;
        if (!Number.isInteger(split) || split <= previous || split >= 256 || node.zero === node.one ||
            !Number.isSafeInteger(node.count) || node.count < 2) throw new Error("Corrupt project membership branch.");
        // Disjoint ranges keep in-flight requests on one bounded set of keys, including deep shared prefixes.
        let matched = start;
        for (let index = start; index < end; index++) {
          const hash = hashes[index];
          if (!inserting || differentBit(node.sample, hash) >= split) hashes[matched++] = hash;
        }
        let middle = start;
        for (let index = start; index < matched; index++) {
          const hash = hashes[index];
          if (membershipBit(hash, split)) continue;
          hashes[index] = hashes[middle];
          hashes[middle++] = hash;
        }
        seek(node.zero, start, middle, split);
        seek(node.one, middle, matched, split);
      };
      const seek = (id: string, start: number, end: number, previous: number) => {
        signal?.throwIfAborted();
        if (start === end || budget === 0) return;
        const staged = this.#pending.get(id);
        if (staged) return visit(staged.row, start, end, previous);
        const recent = this.#recent.get(id);
        if (recent) {
          this.#remember(recent);
          return visit(recent, start, end, previous);
        }
        budget--;
        pending++;
        const request = work.get<MembershipNode>(s.trie, id);
        work.after([request], () => {
          signal?.throwIfAborted();
          const row = request.result;
          if (!row || row.id !== id) throw new Error("Missing project membership node.");
          this.#remember(row);
          visit(row, start, end, previous);
          if (--pending === 0) done(first);
        });
      };
      seek(root, 0, hashes.length, after);
      if (!pending) done(first);
    });
  }

  #remember(node: MembershipNode) {
    this.#recent.delete(node.id);
    this.#recent.set(node.id, node);
    if (this.#recent.size > this.cacheCapacity) this.#recent.delete(this.#recent.keys().next().value!);
  }

  async has(ref: RecordRef) {
    const known = this.#known.get(ref.hash);
    if (known) return this.#confirm(known, ref);
    let node = this.root;
    let split = -1;
    while (node) {
      const loaded = this.#load(node, ref.hash, split, false);
      const current = loaded instanceof Promise ? await loaded : loaded;
      if ("ref" in current) {
        if (current.ref.hash !== ref.hash) return false;
        return this.#confirm(current.ref, ref);
      }
      if (current.split <= split || current.split >= 256) throw new Error("Corrupt project membership branch.");
      split = current.split;
      node = membershipBit(ref.hash, split) ? current.one : current.zero;
    }
    return false;
  }

  #confirm(known: RecordRef, ref: RecordRef) {
    if (!sameRecordRef(known, ref)) throw new Error("Inconsistent project membership address.");
    this.#known.delete(ref.hash);
    this.#known.set(ref.hash, ref);
    if (this.#known.size > 4096) this.#known.delete(this.#known.keys().next().value!);
    return true;
  }

  #nextId() {
    if (!this.orderedWrites) return crypto.randomUUID();
    // Keep provisional index keys local in IndexedDB while preserving the existing UUID shape.
    if (this.#uuidTail === uuidTailLimit) {
      const seed = crypto.randomUUID();
      this.#uuidPrefix = seed.slice(0, -12);
      this.#uuidTail = Number.parseInt(seed.slice(-12), 16);
    }
    return this.#uuidPrefix + (this.#uuidTail++).toString(16).padStart(12, "0");
  }

  #leaf(ref: RecordRef) {
    const id = this.#nextId();
    this.#pending.set(id, { row: { id, ref, sample: ref.hash, count: 1 }, prefix: this.#prefix });
    return id;
  }

  #branch(sample: string, split: number, zero: string, one: string, count: number) {
    if (!Number.isSafeInteger(count)) throw new RangeError("Project membership count overflow.");
    const id = this.#nextId();
    this.#pending.set(id, { row: { id, sample, split, zero, one, count }, prefix: this.#prefix });
    return id;
  }

  async #insert(root: string, ref: RecordRef): Promise<string> {
    const parents: Branch[] = [];
    let id = root, after = -1;
    for (;;) {
      const loaded = this.#load(id, ref.hash, after, true);
      const node = loaded instanceof Promise ? await loaded : loaded;
      const different = differentBit(node.sample, ref.hash);
      if (different <= after) throw new Error("Corrupt project membership prefix.");
      if ("ref" in node ? different < 256 : different < node.split) {
        const leaf = this.#leaf(ref);
        id = membershipBit(ref.hash, different) ? this.#branch(node.sample, different, id, leaf, node.count + 1)
          : this.#branch(node.sample, different, leaf, id, node.count + 1);
        break;
      }
      if ("ref" in node) {
        if (!sameRecordRef(node.ref, ref)) throw new Error("Inconsistent project membership address.");
        return root;
      }
      if (node.split <= after || node.split >= 256) throw new Error("Corrupt project membership branch.");
      parents.push(node);
      id = membershipBit(ref.hash, node.split) ? node.one : node.zero;
      after = node.split;
    }
    for (let index = parents.length - 1; index >= 0; index--) {
      const parent = parents[index];
      const pending = this.#pending.get(parent.id);
      if (pending?.prefix === this.#prefix) this.#pending.delete(parent.id);
      else if (pending) pending.superseded = true;
      this.#recent.delete(parent.id);
      id = membershipBit(ref.hash, parent.split) ? this.#branch(parent.sample, parent.split, parent.zero, id, parent.count + 1)
        : this.#branch(parent.sample, parent.split, id, parent.one, parent.count + 1);
    }
    return id;
  }

  async add(ref: RecordRef) {
    const known = this.#known.get(ref.hash);
    if (known) {
      this.#confirm(known, ref);
      return;
    }
    this.root = this.root ? await this.#insert(this.root, ref) : this.#leaf(ref);
    this.#confirm(ref, ref);
    if (this.#pending.size >= this.writeBatch) await this.flush();
  }

  preservePrefix() { this.#prefix++; }

  async flush() {
    if (!this.#pending.size) return;
    const write = (work: RecordWork, done: () => void) => {
      const trie = work.table(s.trie);
      for (const { row } of this.#pending.values()) trie.add(row);
      done();
    };
    if (this.lease) await this.lease.write<void>([s.trie], write);
    else await recordTx<void>(this.db, [s.trie], "readwrite", write);
    for (const { row, superseded } of this.#pending.values()) {
      if (!superseded) this.#remember(row);
    }
    this.#pending.clear();
  }
}

export const cursorIndexKey = (key: ProjectRecordCursorKey) => indexKey("cursor", key);
export const historyIndexKey = (key: ProjectRecordHistoryKey) => indexKey("history", key);
export const pageIndexKey = (key: ProjectRecordPageKey) => indexKey("page", key);
export const completePageIndexKey = (root: RecordRef) => indexKey("pageComplete", root);
export const parentPageIndexKey = (root: RecordRef) => indexKey("pageParent", root);
const frontierKey = (scope: string, key: ProjectRecordPageKey) => ["frontier", scope, pageIndexKey(key)[1]];
const scratchKey = (scope: string, key: [string, string]): IDBValidKey => ["snapshotMeasure", scope, ...key];
const migrationPageKey = (scope: string, { root, coords }: ProjectRecordPageKey) =>
  scratchKey(scope, ["migrationPage", root.hash + "/" + scenePageKey(coords)]);
const rootGeometryKey = (root: RecordRef) => indexKey("snapshotRootGeometry", root);

export function writeIndex<T>(work: RecordWork, key: IDBValidKey, value: T) {
  work.table(s.indexes).put({ key, value } satisfies IndexValue<T>);
}

function saveIndex<T>(db: RecordDatabase, key: IDBValidKey, value: T, lease?: ProjectIdbMaintenanceLease) {
  return saveIndexRows(db, [{ key, value }], lease);
}

function saveIndexRows(db: RecordDatabase, rows: readonly IndexValue<unknown>[], lease?: ProjectIdbMaintenanceLease) {
  return provisionalWrite<void>(db, [s.indexes], lease, (work, done) => {
    for (const { key, value } of rows) writeIndex(work, key, value);
    done();
  });
}

function bufferIndexRows(db: RecordDatabase, lease?: ProjectIdbMaintenanceLease, batchSize = membershipBatch) {
  const pending = new Map<string, IndexValue<unknown>>();
  async function flush() {
    if (!pending.size) return;
    await saveIndexRows(db, [...pending.values()], lease);
    pending.clear();
  }
  return {
    flush,
    async write(rows: readonly IndexValue<unknown>[]) {
      for (const row of rows) {
        pending.set(JSON.stringify(row.key), row);
        if (pending.size === batchSize) await flush();
      }
    },
    get<T>(key: IDBValidKey): T | undefined { return pending.get(JSON.stringify(key))?.value as T | undefined; },
  };
}

function provisionalWrite<T>(db: RecordDatabase, stores: readonly StoreName[], lease: ProjectIdbMaintenanceLease | undefined,
  start: (work: RecordWork, done: (value: T) => void) => void) {
  return lease ? lease.write(stores, start) : recordTx(db, stores, "readwrite", start);
}

export function snapshotFrontier(db: RecordDatabase, scope: string, lease?: ProjectIdbMaintenanceLease): ProjectRecordSnapshotFrontier {
  return {
    async readEarlier(key) { return await readIndex<ProjectRecordSnapshotPage>(db, frontierKey(scope, key)) ?? null; },
    write: page => saveIndex(db, frontierKey(scope, page.key), page, lease),
  };
}

export function pageIndexRow(key: ProjectRecordPageKey, page: ProjectRecordPageObservation["page"]): ProjectRecordPageObservation {
  return { key, page };
}

async function readPage(db: RecordDatabase, key: ProjectRecordPageKey, catalog: string | undefined) {
  let root = key.root;
  const seen = new Set<string>();
  // Large/sibling histories can reuse exactly the same directory hash. Resolve a cold miss from the pinned directory.
  while (seen.size < 16 && !seen.has(root.hash)) {
    seen.add(root.hash);
    const observation = await readIndex<ProjectRecordPageObservation>(db, pageIndexKey({ ...key, root }));
    if (observation) return pageIndexRow(key, observation.page);
    const complete = await readIndex<string | true>(db, completePageIndexKey(root));
    if (complete) {
      const page = typeof complete === "string" && await readIndex<ProjectRecordSnapshotPage>(db, frontierKey(complete, { ...key, root }));
      return pageIndexRow(key, page ? page.page : null);
    }
    if (catalog && await readIndex<boolean>(db, scratchKey(catalog, completePageIndexKey(root)))) {
      const address = { ...key, root };
      return recordTx<ProjectRecordPageObservation>(db, [s.indexes], "readonly", (work, done) => {
        const migrated = work.get<IndexValue<ProjectRecordRef<3>>>(s.indexes, migrationPageKey(catalog, address));
        const snapshot = work.get<IndexValue<ProjectRecordSnapshotPage>>(s.indexes, frontierKey(catalog, address));
        work.after([migrated, snapshot], () => done(pageIndexRow(key, migrated.result?.value ?? snapshot.result?.value.page ?? null)));
      });
    }
    const parent = await readIndex<ProjectRecordPageKey["root"]>(db, parentPageIndexKey(root));
    if (!parent) return;
    root = parent;
  }
}

function checkPinPath(key: ProjectRecordHistoryKey, pin: StoredPin) {
  if (key.baseId !== pin.head.baseId || !sameRecordRef(key.baseRoot, pin.head.refs.base) ||
      key.position > pin.head.latestVersion) throw new Error("Unscoped observation.");
}

export function measurementIndex(store: ProjectRecordsIdb, pin: StoredPin | null): ProjectRecordMeasurementIndex {
  const catalog = pin && readIndex<string>(store.db, snapshotMeasurementCatalogKey(pin.head));
  async function lookup<T>(key: [string, string]) {
    const direct = await readIndex<T>(store.db, key);
    if (direct !== undefined) return direct;
    const scope = await catalog;
    return scope ? readIndex<T>(store.db, scratchKey(scope, key)) : undefined;
  }
  return {
    async readCursor(key) {
      if (!pin) return;
      checkPinPath(key, pin);
      if (key.path && !await store.pinHasRecord(pin.pinId, key.path.hash)) return;
      const scope = await catalog;
      const proof = scope && await readIndex<ProjectIndexGeometry>(store.db, scratchKey(scope, rootGeometryKey(key.root)));
      if (proof && !projectIndexGeometryFits(proof.bounds, pin.head.summary.size)) return;
      return lookup<ProjectRecordCursorObservation>(cursorIndexKey(key));
    },
    async readHistory(key) {
      if (!pin) return;
      checkPinPath(key, pin);
      if (key.path && !await store.pinHasRecord(pin.pinId, key.path.hash)) return;
      return lookup<ProjectRecordHistoryObservation>(historyIndexKey(key));
    },
    async readPage(key) {
      if (!pin || !await store.pinHasRecord(pin.pinId, key.root.hash)) return;
      const indexed = await readPage(store.db, key, await catalog ?? undefined);
      if (indexed) return indexed;
      const reader = createPageReader(async ref => (await store.readPinRecord(pin.pinId, ref.hash, ref)).raw);
      const { px, py, pz } = key.coords;
      let matched: ProjectRecordPageObservation["page"] = null;
      for await (const row of reader.readDirectory(key.root)) {
        if (row.px === px && row.py === py && row.pz === pz) matched = row.page as ProjectRecordRef<3>;
      }
      const observation = pageIndexRow(key, matched);
      await saveIndex(store.db, pageIndexKey(key), observation);
      return observation;
    },
  };
}

type Ref10 = ProjectRecordRef<10>;
export type IndexSource = {
  read: RecordReader; lookupWorkflow: (hash: string) => ReturnType<ProjectRecordsIdb["getWorkflowRecord"]>;
  migrationPath?: ProjectIndexPathSource; snapshotPath?: ProjectIndexPathSource;
};

/** A mixed reader is private to a verified plan. It never falls through after failed byte verification. */
export function indexSource(store: ProjectRecordsIdb, live: ProjectLiveStage, pin: StoredPin | null,
  signal?: AbortSignal): IndexSource {
  async function read(hash: string, ref: RecordRef | null) {
    const staged = await store.readStageRecord(live, hash, ref, signal);
    if (staged) return staged;
    if (!pin) throw new Error("Missing scoped project index record.");
    return store.readPinRecord(pin.pinId, hash, ref, signal);
  }
  return {
    read: async ref => (await read(ref.hash, ref)).raw,
    async lookupWorkflow(hash) {
      const { header, raw } = await read(hash, null);
      if (header.type !== 10) throw new Error("Invalid workflow index record.");
      return { header: header as Ref10, raw };
    },
  };
}

export type PreparedHeadScope = Readonly<{
  scope: string; count: number; refsDigest: string; baseId: string; retained: string;
  /** New ordinary append prefix; a snapshot uses its private prefix catalog. */
  prefix: Prefix | null; catalog: string | null; inheritedPrefixCatalog?: string; inheritedMeasurementCatalog?: string;
}>;

const membershipBatch = 128;
const snapshotMembershipBatch = 512;
const migrationMembershipBatch = 2048;
type Prefix = { key: IDBValidKey; root: string };

/** Install only under an authoritative head CAS. The caller owns the head write and generation fence. */
export function installPreparedHeadScope(work: RecordWork, head: ProjectHead, prepared: PreparedHeadScope) {
  assertProjectHead(head);
  if (prepared.refsDigest !== head.refsDigest || prepared.baseId !== head.baseId) {
    throw new Error("Invalid prepared project membership binding.");
  }
  work.table(s.scopes).put({ id: head.id, generation: head.generation, refsDigest: head.refsDigest, scope: prepared.scope, count: prepared.count, retained: prepared.retained } satisfies HeadScope);
  if (prepared.prefix) writeIndex(work, prepared.prefix.key, prepared.prefix.root);
  const prefixCatalog = prepared.catalog ?? prepared.inheritedPrefixCatalog;
  if (prefixCatalog) writeIndex(work, prefixCatalogKey(head), prefixCatalog);
  if (prepared.inheritedMeasurementCatalog) {
    writeIndex(work, snapshotMeasurementCatalogKey(head), prepared.inheritedMeasurementCatalog);
  }
}

function findPrefix(db: RecordDatabase, catalog: string, head: ProjectHead, path: RecordRef | null) {
  return readIndex<string>(db, privatePrefixKey(catalog, head, path));
}

async function addGeometry(builder: MembershipBuilder, root: RecordRef, source: IndexSource) {
  if (await builder.has(root)) return;
  const read: RecordReader = async ref => {
    const raw = await source.read(ref);
    await builder.add(ref);
    return raw;
  };
  for await (const { page } of createPageReader(read).readDirectory(root)) {
    if (!await builder.has(page)) await createPageReader(read).readPage(page);
  }
}

function trackingSource(source: IndexSource, add: (ref: RecordRef) => Promise<void>) {
  const read: RecordReader = async ref => {
    const raw = await source.read(ref);
    await add(ref);
    return raw;
  };
  const workflow = (hash: string) => readWorkflowIndex(hash, async address => {
    const record = await source.lookupWorkflow(address);
    await add(record.header);
    return record;
  });
  return { read, workflow };
}

async function addPathPoint(builder: MembershipBuilder, item: ProjectPathRecord, source: IndexSource,
  signal?: AbortSignal, point?: ProjectIndexPoint, programPrefix?: ReturnType<typeof importProgramPrefixes>) {
  const { read, workflow } = trackingSource(source, ref => builder.add(ref));
  const step = point ? await readProjectIndexEdge(point, read, workflow, signal)
    : await readProjectPathStep(item.node.step, read, workflow, { signal });
  await builder.add(item.ref);
  if (!point && item.node.checkpoint) await readProjectPathCheckpoint(item.node.checkpoint, read, workflow, { signal });
  await addGeometry(builder, item.node.root, source);
  if (point) builder.preservePrefix();
  else await builder.flush();
  const marker = step?.step.metadata.entry?.marker;
  if (programPrefix) await programPrefix(item, marker);
  else {
    if (marker !== undefined) await saveIndex(builder.db, markerKey(item.node.baseId, marker, item.ref.hash),
      { path: item.ref, position: item.node.position }, builder.lease);
    await appendProgramPrefix(builder.db, item.node.baseId, item.ref, item.node.previous, item.node.position, marker,
      rows => saveIndexRows(builder.db, rows, builder.lease));
  }
  return step;
}

function importProgramPrefixes(db: RecordDatabase, buffered: ReturnType<typeof bufferIndexRows>, lease?: ProjectIdbMaintenanceLease) {
  let prior: ProgramPrefix = { position: 0, first: null, latest: null };
  return async ({ node, ref }: ProjectPathRecord, marker: string | undefined) => {
    const { baseId, position, previous } = node;
    if (marker !== undefined) await buffered.write([{ key: markerKey(baseId, marker, ref.hash), value: { path: ref, position } }]);
    const key = programPrefixKey(baseId, ref);
    if (isProjectProgramEntryMarker(marker)) {
      await buffered.flush();
      await appendProgramPrefix(db, baseId, ref, previous, position, marker, rows => saveIndexRows(db, rows, lease));
      prior = readCheckedRecipeIndexRow<ProgramPrefix>(key, await readRow(db, s.indexes, key));
    } else {
      if (prior.position !== position - 1) throw new Error("Invalid imported project prefix position.");
      prior = { ...prior, position };
      await buffered.write([checkedRecipeIndexRow(key, prior)]);
    }
  };
}

const markerKey = (baseId: string, marker: string, hash: string) => ["retainedMarker", baseId, marker, hash];

export async function lookupIndexedMarker(db: RecordDatabase, baseId: string, root: string | undefined,
  marker: string, through: number, signal?: AbortSignal) {
  if (!root) return null;
  let after = "";
  let first: number | null = null;
  const end = ["retainedMarker", baseId, marker, []];
  for (;;) {
    signal?.throwIfAborted();
    const rows = await recordTx<IndexValue<{ path: RecordRef; position: number }>[]>(db, [s.indexes], "readonly", (work, done) => {
      const range = IDBKeyRange.bound(markerKey(baseId, marker, after), end, true, true);
      const request = work.table(s.indexes).getAll(range, membershipBatch);
      work.after([request], () => done(request.result));
    });
    for (const { value } of rows) {
      after = value.path.hash;
      if (value.position > through || first !== null && value.position >= first) continue;
      const ref = await recordTx<RecordRef | null>(db, [s.trie], "readonly", (work, done) =>
        readTrieMember(work, root, value.path.hash, done));
      if (ref && sameRecordRef(ref, value.path)) first = value.position;
    }
    if (rows.length < membershipBatch) return first;
  }
}

const pathIndexKey = (owner: string, position: number): IDBValidKey => ["snapshotPath", owner, "position", position];

function pathScratch(db: RecordDatabase, owner: string, lease?: ProjectIdbMaintenanceLease): ProjectIndexPathScratch {
  return {
    write(entries) {
      return provisionalWrite<void>(db, [s.indexes], lease, (work, done) => {
        for (const entry of entries) {
          work.table(s.indexes).add({ key: pathIndexKey(owner, entry.position), value: entry } satisfies IndexValue<ProjectIndexPathEntry>);
          work.table(s.indexes).add({ key: ["snapshotPath", owner, "id", entry.id], value: entry.position } satisfies IndexValue<number>);
        }
        done();
      });
    },
    read(positions) {
      return recordTx(db, [s.indexes], "readonly", (work, done) => {
        const reads = positions.map(position => work.get<IndexValue<ProjectIndexPathEntry>>(s.indexes, pathIndexKey(owner, position)));
        work.after(reads, () => done(reads.map(read => {
          if (!read.result) throw new Error("Missing project path index position.");
          return read.result.value;
        })));
      });
    },
  };
}

async function clearPathScratch(db: RecordDatabase, owner: string) {
  const range = IDBKeyRange.bound(["snapshotPath", owner], ["snapshotPath", owner, []], false, true);
  for (;;) {
    const count = await recordTx<number>(db, [s.indexes], "readwrite", (work, done) => {
      const table = work.table(s.indexes);
      const keys = table.getAllKeys(range, pathIndexBatchSize * 2);
      work.after([keys], () => {
        for (const key of keys.result) table.delete(key);
        done(keys.result.length);
      });
    });
    if (count < pathIndexBatchSize * 2) return;
  }
}

async function* indexedPath(db: RecordDatabase, head: ProjectHead, title: string, read: RecordReader,
  scope: ProjectIndexScope, lease?: ProjectIdbMaintenanceLease, migrationPath?: ProjectIndexPathSource): AsyncGenerator<ProjectIndexPoint> {
  if (migrationPath) {
    yield* walkProjectIndexPoints(head, title, read, migrationPath, scope);
    return;
  }
  const owner = crypto.randomUUID();
  try {
    yield* walkProjectIndexPoints(head, title, read, pathScratch(db, owner, lease), scope);
  } finally {
    try { await clearPathScratch(db, owner); }
    catch (error) { if (!scope.signal?.aborted) throw error; }
  }
}

type MigrationIndex = Readonly<{
  geometry: typeof migrationIndexGeometry; frontier: string; scope: ProjectIndexScope;
  verifyWindow(entries: readonly ProjectIndexPathEntry[]): Promise<void>;
  verifyEdge(point: ProjectIndexPoint, step: ProjectPathStep | null): Promise<void>;
}>;

async function importPrefixes(db: RecordDatabase, head: ProjectHead, source: IndexSource, signal?: AbortSignal,
  lease?: ProjectIdbMaintenanceLease, migration?: MigrationIndex) {
  const catalog = crypto.randomUUID();
  const cached = source.snapshotPath || migration ? source : { ...source, read: cacheProjectIndexReads(source.read) };
  const indexed = source.migrationPath ?? source.snapshotPath;
  const cacheCapacity = source.migrationPath && !migration ? 32768 : 8192;
  const writeBatch = migration ? migrationMembershipBatch : indexed ? snapshotMembershipBatch : membershipBatch;
  // Migration transfers cached nodes to the larger write buffer and leaves room for the extra IDB clones.
  const retainedCache = cacheCapacity + membershipBatch - writeBatch - (migration ? writeBatch - snapshotMembershipBatch : 0);
  const builder = new MembershipBuilder(db, undefined, lease, retainedCache, writeBatch, Boolean(migration));
  const buffered = bufferIndexRows(db, lease, migration ? snapshotMembershipBatch : membershipBatch);
  const programPrefix = (source.migrationPath || source.snapshotPath) && importProgramPrefixes(db, buffered, lease);
  const { read, workflow } = trackingSource(cached, ref => builder.add(ref));
  const base = await readProjectBaseMetadata(read, head.refs.baseMetadata, head.summary.size);
  if (base.parts) await readV6ProjectNamedParts(base.parts, historicalProjectSize, read, { signal });
  if (base.workflow) await workflow(base.workflow.hash);
  const scope = migration?.scope ?? { signal, async assertCurrent() { signal?.throwIfAborted(); } };
  const measure = migration && snapshotIndexPointWriter(db, head, cached.read, migration.frontier, scope, buffered, true, lease, migration.geometry);
  const path = indexed && { ...indexed, verifyWindow: migration?.verifyWindow,
    preload: (refs: readonly RecordRef[]) => indexed.preload(refs, records => builder.prefetch(records, signal)) };
  for await (const point of indexedPath(db, head, base.title, cached.read, scope, lease, path)) {
    let step: ProjectPathStep | null;
    if (point.record) step = await addPathPoint(builder, point.record, cached, signal, point, programPrefix);
    else {
      step = await readProjectIndexEdge(point, read, workflow, signal);
      await addGeometry(builder, head.refs.base, cached);
      builder.preservePrefix();
    }
    await migration?.verifyEdge(point, step);
    await buffered.write([{ key: privatePrefixKey(catalog, head, point.record?.ref ?? null), value: builder.root }]);
    if (measure) await measure(point, step);
  }
  await builder.flush();
  await buffered.flush();
  if (!builder.root) throw new Error("Empty retained project membership.");
  return { root: builder.root, catalog };
}

type PreparedRetained = Pick<PreparedHeadScope, "prefix" | "catalog" | "inheritedMeasurementCatalog" | "inheritedPrefixCatalog"> & {
  root: string;
};

async function prepareRetained(db: RecordDatabase, head: ProjectHead, prior: StoredPin | null,
  source: IndexSource, signal?: AbortSignal, lease?: ProjectIdbMaintenanceLease, migration?: MigrationIndex): Promise<PreparedRetained> {
  if (prior?.retained && head.baseId === prior.head.baseId && sameRecordRef(head.refs.base, prior.head.refs.base) &&
      sameRecordRef(head.refs.baseMetadata, prior.head.refs.baseMetadata)) {
    const inheritedMeasurementCatalog = await readIndex<string>(db, snapshotMeasurementCatalogKey(prior.head));
    const inheritedPrefixCatalog = await readIndex<string>(db, prefixCatalogKey(prior.head));
    const inherit = { catalog: null, inheritedPrefixCatalog, inheritedMeasurementCatalog };
    const sameTip = head.refs.tip && prior.head.refs.tip ? sameRecordRef(head.refs.tip, prior.head.refs.tip)
      : head.refs.tip === prior.head.refs.tip;
    if (sameTip) {
      const left = head.checkpoint, right = prior.head.checkpoint;
      if (left && right ? !sameRecordRef(left, right) : left !== right) throw new Error("Invalid retained checkpoint binding.");
      return { ...inherit, root: prior.retained, prefix: null };
    }
    if (!inheritedPrefixCatalog) throw new Error("Missing prior project prefix catalog.");
    if (!head.refs.tip) throw new Error("Missing project base index.");
    const item = decodeProjectPathNode(head.refs.tip, await source.read(head.refs.tip));
    const predecessor = prior.head.refs.cursorNode;
    if (item.node.baseId !== head.baseId || item.node.position !== prior.head.cursor + 1 ||
        item.node.parentId !== (prior.head.headEditId ?? head.baseId) ||
        (predecessor && item.node.previous ? !sameRecordRef(predecessor, item.node.previous) : predecessor !== item.node.previous)) {
      throw new Error("Invalid appended project prefix binding.");
    }
    const parent = await findPrefix(db, inheritedPrefixCatalog, prior.head, item.node.previous);
    if (!parent) throw new Error("Missing prior project prefix.");
    const builder = new MembershipBuilder(db, parent, lease);
    await addPathPoint(builder, item, source, signal);
    if (!builder.root) throw new Error("Empty appended project membership.");
    return { ...inherit, root: builder.root, prefix: { key: privatePrefixKey(inheritedPrefixCatalog, head, head.refs.tip), root: builder.root } };
  }
  return { ...await importPrefixes(db, head, source, signal, lease, migration), prefix: null };
}

function saveMembers(db: RecordDatabase, owner: string, refs: readonly RecordRef[], lease?: ProjectIdbMaintenanceLease) {
  return provisionalWrite<number>(db, [s.memberships], lease, (work, done) => {
    let added = 0;
    const reads = refs.map(ref => work.get<StoredMember>(s.memberships, [owner, ref.hash]));
    work.after(reads, () => {
      for (const [i, ref] of refs.entries()) {
        const row = reads[i].result;
        if (row) {
          if (!sameRecordRef(row, ref)) throw new Error("Inconsistent project membership.");
        } else {
          work.table(s.memberships).add({ ...ref, owner, preparedScope: true } satisfies StoredMember);
          added++;
        }
      }
      done(added);
    });
  });
}

export async function prepareHeadScope(db: RecordDatabase, head: ProjectHead, source: IndexSource, prior: StoredPin | null,
  flattened: (key: ProjectRecordBaseRecipeKey) => Promise<boolean>, signal?: AbortSignal,
  lease?: ProjectIdbMaintenanceLease, migration?: MigrationIndex): Promise<PreparedHeadScope> {
  assertProjectHead(head);
  const { root: retained, ...catalogs } = await prepareRetained(db, head, prior, source, signal, lease, migration);
  const same = (left: RecordRef | null, right: RecordRef | null) => left && right ? sameRecordRef(left, right) : left === right;
  const sharedBase = prior?.head.baseId === head.baseId && same(prior.head.refs.base, head.refs.base) &&
    same(prior.head.refs.baseMetadata, head.refs.baseMetadata) ? prior.scope : undefined;
  if (sharedBase && prior?.retained && same(prior.head.refs.parts, head.refs.parts) &&
      same(prior.head.refs.workflow, head.refs.workflow) && same(prior.head.refs.attachments, head.refs.attachments)) {
    return { ...catalogs, scope: prior.scope, count: prior.scopeCount, refsDigest: head.refsDigest, baseId: head.baseId, retained };
  }
  const scope = crypto.randomUUID();
  const pending = new Map<string, RecordRef>();
  let count = 0;
  async function flush() {
    if (!pending.size) return;
    count += await saveMembers(db, scope, [...pending.values()], lease);
    pending.clear();
  }
  const { read, workflow } = trackingSource(source, async ref => {
    const old = pending.get(ref.hash);
    if (old && !sameRecordRef(old, ref)) throw new Error("Inconsistent project membership.");
    pending.set(ref.hash, ref);
    if (pending.size >= membershipBatch) await flush();
  });
  if (head.refs.parts) await readV6ProjectNamedParts(head.refs.parts, head.summary.size, read, { signal });
  if (head.refs.workflow) await workflow(head.refs.workflow.hash);
  const originBase = sharedBase === undefined ? undefined : await readRecipeOrigin(db, sharedBase);
  await indexRecipeAttachments(db, head, scope, read, flattened, originBase, signal, lease);
  await flush();
  return { ...catalogs, scope, count, refsDigest: head.refsDigest, baseId: head.baseId, retained };
}

async function indexRecipeAttachments(db: RecordDatabase, head: ProjectHead, scope: string,
  read: RecordReader, flattened: (key: ProjectRecordBaseRecipeKey) => Promise<boolean>, originBase: string | null | undefined, signal?: AbortSignal,
  lease?: ProjectIdbMaintenanceLease) {
  let recipe: Ref10 | undefined;
  let base: string | null = null;
  let baseCount = 0;
  const links: { marker: string; value: Ref10 }[] = [];
  const assets = {
    async hasRecipeMarker(marker: string) {
      const item = recipe;
      recipe = undefined;
      if (!item) throw new Error("Missing verified project recipe index address.");
      const isBase = await flattened({ baseId: head.baseId, base: head.refs.base, baseMetadata: head.refs.baseMetadata, marker, recipe: item });
      if (isBase && (originBase === undefined || originBase === marker)) {
        base = marker;
        baseCount++;
      }
      return isBase || await indexedFirstProgramMarker(db, head.baseId, head.refs.tip, head.latestVersion, marker) !== null;
    },
    visitRecipeItem({ marker, recipe }: { marker: string; recipe: Ref10 }) { links.push({ marker, value: recipe }); },
  };
  const { record } = await resolveProjectAttachments(head.refs.attachments, {
    mode: "full", size: head.summary.size, sourceFormat: head.summary.sourceFormat,
  }, read, { signal, assets, visit(ref, role) { if (role === "recipes" && ref.type === 10) recipe = ref as Ref10; } });
  const selected = baseCount === 1 ? base : null;
  await writeRecipeRoleIndex(scope, record?.descriptor.roles.recipes ?? null, links, selected, originBase === undefined ? selected : originBase,
    rows => saveIndexRows(db, rows, lease));
}

function snapshotIndexPointWriter(db: RecordDatabase, head: ProjectHead, read: RecordReader, frontierId: string,
  scope: ProjectIndexScope, buffered: ReturnType<typeof bufferIndexRows>, keepProofs: boolean,
  lease?: ProjectIdbMaintenanceLease, geometry?: typeof migrationIndexGeometry) {
  const frontier = snapshotFrontier(db, frontierId, lease);
  const measured = new Map<string, ProjectIndexGeometry>();
  const pageKey = (key: ProjectRecordPageKey) => migrationPageKey(frontierId, key);
  const migrating = geometry ? geometry(read, {
    write: page => buffered.write([{ key: pageKey(page.key), value: page.page }]),
    async read(keys) {
      return recordTx<(ProjectRecordPageObservation | undefined)[]>(db, [s.indexes], "readonly", (work, done) => {
        const requests = keys.map(key => work.get<IndexValue<ProjectRecordRef<3>>>(s.indexes, pageKey(key)));
        work.after(requests, () => done(requests.map(({ result }, index) => result && pageIndexRow(keys[index], result.value))));
      });
    },
    flush: buffered.flush,
  }, scope.signal, 8 * 1024 ** 2) : null;
  let historyBytes = 0;
  return async (point: ProjectIndexPoint, step: ProjectPathStep | null) => {
    scope.signal?.throwIfAborted();
    const node = point.record?.node;
    const root = (node?.root ?? head.refs.base) as ProjectRecordRef<2>;
    const ref = (point.record?.ref ?? null) as Ref10 | null;
    const position = node?.position ?? 0;
    historyBytes += step?.step.bytes ?? 0;
    if (!Number.isSafeInteger(historyBytes)) throw new RangeError("Project history charge overflow.");
    const key: ProjectRecordCursorKey = { baseId: head.baseId, baseRoot: head.refs.base, position, editId: node?.nodeId ?? null, path: ref, root, measurementVersion: PROJECT_RECORD_MEASUREMENT_VERSION };
    const historyKey: ProjectRecordHistoryKey = { baseId: key.baseId, baseRoot: key.baseRoot, position, editId: key.editId, path: ref };
    const geometryAddress = rootGeometryKey(root);
    const geometryKey = scratchKey(frontierId, geometryAddress);
    let proof = measured.get(geometryAddress[1]);
    if (!proof && !migrating) proof = buffered.get<ProjectIndexGeometry>(geometryKey) ?? await readIndex<ProjectIndexGeometry>(db, geometryKey);
    const rows: IndexValue<unknown>[] = [];
    if (!proof) {
      proof = migrating ? await migrating(root) : await measureProjectIndexPoint(head, point, read, frontier, scope);
      rows.push({ key: scratchKey(frontierId, completePageIndexKey(root)), value: true }, { key: geometryKey, value: proof });
    }
    if (keepProofs && !measured.has(geometryAddress[1])) {
      if (measured.size >= 512) measured.delete(measured.keys().next().value!);
      measured.set(geometryAddress[1], proof);
    }
    if (position === head.cursor && !projectIndexGeometryFits(proof.bounds, head.summary.size)) {
      throw new Error("Selected project index geometry is outside current bounds.");
    }
    const cursor: ProjectRecordCursorObservation = { key, geometry: proof.geometry };
    const history: ProjectRecordHistoryObservation = { key: historyKey, historyBytes };
    rows.push({ key: scratchKey(frontierId, cursorIndexKey(key)), value: cursor },
      { key: scratchKey(frontierId, historyIndexKey(historyKey)), value: history });
    await buffered.write(rows);
  };
}

/** Backfill authenticated prefixes of a newly imported snapshot. Ordinary lookups use immutable point rows. */
export async function backfillSnapshotIndexes(db: RecordDatabase, head: ProjectHead, source: IndexSource,
  frontierId: string, scope: ProjectIndexScope, lease?: ProjectIdbMaintenanceLease) {
  const read = source.snapshotPath ? source.read : cacheProjectIndexReads(source.read);
  const workflow = (hash: string) => readWorkflowIndex(hash, source.lookupWorkflow);
  const base = await readProjectBaseMetadata(read, head.refs.baseMetadata, head.summary.size);
  const buffered = bufferIndexRows(db, lease, source.snapshotPath ? snapshotMembershipBatch : membershipBatch);
  const measure = snapshotIndexPointWriter(db, head, read, frontierId, scope, buffered, source.snapshotPath !== undefined, lease);
  for await (const point of indexedPath(db, head, base.title, read, scope, lease, source.migrationPath ?? source.snapshotPath)) {
    await measure(point, await readProjectIndexEdge(point, read, workflow, scope.signal));
  }
  await buffered.flush();
}

type Guard = Commit["guard"];
type WorkflowSide = Exclude<PreparedProjectRecordSide, { store: "agentReceipts" }>;
type IndexedWorkflowSide = WorkflowSide & { projectId: string; runId: string; runVersion: number; archiveKey: number; };

class InvalidWorkflowIndex extends Error {}

function invalidGuard(field: string): never { throw new InvalidWorkflowIndex("Invalid project IndexedDB workflow " + field); }

function checkedGuard(runId: unknown, runVersion: unknown, archiveKey: unknown): NonNullable<Guard> {
  if (!isIdentifier(runId) || !isCounter(runVersion, 1) || (archiveKey !== 0 && archiveKey !== 1)) invalidGuard("guard");
  return { runId, runVersion, ...(archiveKey === 1 && { archived: true }) };
}

/** A replay key already contains the version. Only consult the primary key when
 * the index is empty, to distinguish a missing run from a malformed projection. */
export function indexedProjectWorkflowGuard(work: RecordWork, projectId: string) {
  const table = work.table(s.sides);
  const range = IDBKeyRange.bound([projectId], [projectId + "\0"], false, true);
  const replay = table.index("byReplayGuard").openKeyCursor(range);
  return { requests: [replay], read(done: (guard: Guard) => void) {
    const cursor = replay.result;
    if (!cursor) {
      const slot = table.getKey(["workflowRuns", projectId]);
      return work.after([slot], () => {
        if (slot.result !== undefined) invalidGuard("slot or index owner");
        done(null);
      });
    }
    const key = cursor.key;
    if (!Array.isArray(key) || key.length !== 4 || key[0] !== projectId ||
        indexedDB.cmp(cursor.primaryKey, ["workflowRuns", projectId])) invalidGuard("slot or index owner");
    const guard = checkedGuard(key[2], key[1], key[3]);
    const archive = table.getKey(["workflowArchives", guard.runId]);
    cursor.continue();
    work.after([replay, archive], () => {
      if (replay.result) invalidGuard("duplicate index entries");
      if (Boolean(guard.archived) !== Boolean(archive.result)) invalidGuard("archive binding");
      done(guard);
    });
  } };
}

/** Derive the persisted keys from the independently verified side row being published. */
export function projectWorkflowSideProjection(row: WorkflowSide, projectId: string): IndexedWorkflowSide {
  const { value } = row;
  const archived = "archived" in value ? value.archived : undefined;
  if (row.store !== "workflowRuns" || row.id !== projectId || value?.id !== projectId ||
      value.run?.projectId !== projectId || (archived !== undefined && typeof archived !== "boolean")) {
    invalidGuard("side payload binding");
  }
  const archiveKey = Number(archived === true);
  const { runId, runVersion } = checkedGuard(value.run.runId, value.run.runVersion, archiveKey);
  return { ...row, projectId, runId, runVersion, archiveKey };
}

/** Read only keys of stale views owned by this project inside the publication transaction. */
export function readStaleProjectRecordsIdbViewKeys(work: RecordWork, projectId: string, retained: ReadonlySet<string>,
  done: (keys: readonly IDBValidKey[]) => void) {
  const keys: IDBValidKey[] = [];
  const firstViewKey = ["workflowViews"];
  const request = work.table(s.sides).index("projectId").openKeyCursor(projectId);
  work.after([request], function next() {
    const cursor = request.result;
    if (!cursor) return done(keys);
    const key = cursor.primaryKey;
    if (indexedDB.cmp(key, firstViewKey) < 0) {
      // Receipts and archives sort before view keys. Seek past them without loading their values.
      cursor.continuePrimaryKey(projectId, firstViewKey);
    } else {
      if (!Array.isArray(key) || key[0] !== firstViewKey[0]) return done(keys);
      if (typeof key[1] !== "string" || !retained.has(key[1])) keys.push(key);
      cursor.continue();
    }
    work.after([request], next);
  });
}

/** A bounded cache for one verified live stage, shared by its snapshot replay and index builders. */
export function projectIdbSnapshotRead(store: ProjectRecordsIdb, live: ProjectLiveStage, signal: AbortSignal) {
  const cache = recordCache(8 * 1024 ** 2, 256);
  function check() {
    signal.throwIfAborted();
    const { stage } = live;
    const { authority } = store;
    if (stage.expiresAt <= store.now() || !authority.canStage(stage.projectId, stage.opId) ||
        (authority.canUseLease && !authority.canUseLease(stage))) throw new Error("Invalid project snapshot read lease.");
  }
  async function read(ref: RecordRef) {
    check();
    return cache.get(ref.hash, ref)?.raw ?? cache.remember(ref, await store.readStaged(live, ref, signal));
  }
  async function prefetch(refs: readonly RecordRef[]) {
    check();
    await cache.prefetch(refs, batch => store.readStagedBatch(live, batch, signal),
      MAX_PROJECT_RECORD_BATCH_RAW_BYTES, MAX_PROJECT_RECORD_BATCH_ITEMS);
  }
  return {
    read,
    async preload(refs: readonly RecordRef[], visit?: (records: readonly RecordRef[]) => Promise<void>) {
      await prefetch(refs);
      const edges: RecordRef[] = [];
      for (const ref of refs) {
        const raw = cache.get(ref.hash, ref)?.raw;
        if (!raw) break;
        const { node } = decodeProjectPathNode(ref, raw);
        edges.push(node.step, node.root);
        if (node.checkpoint) edges.push(node.checkpoint);
      }
      await prefetch(edges);
      if (visit) {
        check();
        await visit([...refs, ...edges]);
        check();
      }
    },
  };
}

type ReplayKeys = ProjectCommitReadSet["replay"];
type ObservedReplay = ProjectCommitReplayReads & { activeWorkflow: Commit["guard"] };
type Fresh = NonNullable<ProjectCommitLive["fresh"]>;
type Durable = ProjectRecordTransactionWrite["durable"];
export type SavedReceipt = Omit<Durable, "original"> & { id: string; control: Uint8Array; resultActor?: Fresh["agent"]; manualResize?: true };

export function visibleReceipt(entry: SavedReceipt | undefined, head: ProjectHead | null, active: Commit["guard"],
  origin?: Commit["origin"]) {
  if (!entry || origin && decodeProjectCommit(entry.control).origin !== origin) return null;
  const { receipt } = entry;
  return matchesProjectExpected(head, receipt.after) && matchesLiveGuard(receipt.replayGuard, active) ? receipt : null;
}

type SavedCreation = { opId: string; row: ProjectCreationReceipt; control: Uint8Array };
type EditAuthority = Pick<ProjectRecordTransitionAuthority, "manualTarget" | "workflow">;
type Identity = { id: string; owner: string };
type Snapshot = { stageId: string; index: ProjectRecordSnapshotIdentityIndex; active: boolean };
type PublishPlan = Extract<Awaited<ReturnType<typeof planCapturedProjectCommit>>, { status: "prepared" }>;
type TerminalPreparation = { primary: PreparedHeadScope | null; secondary: PreparedHeadScope | null };
type WithIdbSuccessor<T> = T & { successorPin?: StoredPin };
const replayStores = [s.heads, s.sides, s.receipts, s.creations] as const;
const publicationStores = [...replayStores, s.stages, s.seals, s.pins, s.identity, s.snapshots, s.counters, s.scopes, s.indexes, s.retention] as const;

/** The write context lives for one operation and never enters IndexedDB. */
export type ProjectWriteContext = Readonly<{
  authority: ProjectCommitReplayReads["authority"];
  libraryAction: ProjectCommitReplayReads["libraryAction"]; creation?: ProjectRecordCreationContext["authority"];
  edit?: EditAuthority; agent?: Fresh["agent"]; snapshot?: ProjectRecordSnapshotAuthority; siteUnit?: SiteUnitWrite; siteProposal?: SiteProposalWrite;
  path?: Pick<ProjectRecordSnapshotPath, "refs" | "nodeIds">;
  draftCopy?: { proof: ProjectRecordDraftCopySourceProof; publication: ProjectIdbDraftPublication };
  append?: { expected: Commit["expected"]; step: RecordRef; stepBytes: number };
}>;

export type ProjectRecordsIdbAuthority = Readonly<{
  principal: string;
  context?(operation: ReplayKeys["operation"]): ProjectWriteContext | undefined;
  canReadProject(projectId: string): boolean;
  canStage(projectId: string, opId: string): boolean;
  /** Resolve deadlines and lease identity from the same local authority if the route accepts remote requests. */
  canUseLease?(lease: Stage): boolean;
  creationAuthority?(opId: string): ProjectRecordCreationContext["authority"] | null;
  editAuthority?(context: ProjectWriteContext, head: ProjectHead): ProjectRecordTransitionAuthority;
  readShrinkProof?: ProjectCommitPreflightScope["transition"]["readShrinkProof"];
  lookupSnapshotRecipe?: ProjectCommitPreflightScope["links"]["lookupBaseRecipe"];
}>;

function invalidIdb(field: string): never { throw new Error("Invalid project IndexedDB " + field); }

function savedCreation(row: SavedCreation | undefined): NonNullable<ProjectRecordCreationContext["saved"]> | null {
  return row ? { row: row.row, original: decodeProjectCommit(row.control) } : null;
}

function readReplay(work: RecordWork, store: ProjectRecordsIdb, keys: ReplayKeys,
  done: (live: ObservedReplay, context: ProjectWriteContext | undefined) => void,
  preflight?: Commit) {
  const primary = work.get<StoredHead>(s.heads, keys.primary);
  const other = keys.secondary ? work.get<StoredHead>(s.heads, keys.secondary) : undefined;
  const receipt = work.get<SavedReceipt>(s.receipts, keys.receipt);
  const creation = keys.creation ? work.get<SavedCreation>(s.creations, keys.creation) : undefined;
  function finish(activeWorkflow: Commit["guard"]) {
    const access = store.authority.context?.(keys.operation);
    const saved = receipt.result;
    const authority = access?.authority ?? { ...keys.operation, read: false, write: false, route: "project" as const };
    const creationAuthority = access?.creation;
    done({ authority, libraryAction: saved ? saved.libraryAction : access?.libraryAction ?? null,
      receipt: saved?.receipt ?? null, effects: saved?.effects ?? null, primary: primary.result ?? null, activeWorkflow,
      ...(keys.secondary && { secondary: { id: keys.secondary, head: other?.result ?? null } }),
      ...(creationAuthority && { creation: { authority: creationAuthority, saved: savedCreation(creation?.result) } }),
    }, access);
  }
  work.after([primary, other, receipt, creation], () => {
    // Prepare against the requested guard. Only publication or a durable replay observes the actual slot.
    if (preflight && !receipt?.result && !creation?.result) return finish(preflight.guard);
    const run = indexedProjectWorkflowGuard(work, keys.activeWorkflow);
    work.after(run.requests, () => run.read(finish));
  });
}

function lookupReplay(store: ProjectRecordsIdb, keys: ReplayKeys, attempt?: CommitAttempt) {
  return recordTx<ProjectCommitReplayReads>(store.db, replayStores, "readonly", (work, done) => {
    readReplay(work, store, keys, (live, context) => {
      if (attempt) attempt.context = context;
      done(live);
    }, attempt?.input);
  });
}

export function readIdentity(work: RecordWork, id: string, done: (value: "present" | null) => void) {
  const cursor = work.table(s.identity).index("identity").openCursor(IDBKeyRange.only(id));
  work.after([cursor], function next() {
    const row = cursor.result;
    if (!row) return done(null);
    const { owner } = row.value as Identity;
    if (!owner) return done("present");
    const index = work.get<Snapshot>(s.snapshots, owner);
    work.after([index], () => {
      if (index.result?.active) return done("present");
      row.continue();
      work.after([cursor], next);
    });
  });
}

async function stageSnapshot(lease: ProjectIdbMaintenanceLease, index: ProjectRecordSnapshotIdentityIndex, ids: readonly string[], signal: AbortSignal) {
  // A fresh namespace avoids two preflights for the same sealed request changing each other's index.
  const stageId = crypto.randomUUID();
  const all = index.sharedPrefix === undefined ? [index.baseId, ...ids] : ids;
  for (let start = 0; start < all.length; start += 128) {
    await lease.write<void>([s.identity], (work, done) => {
      signal.throwIfAborted();
      for (const id of all.slice(start, start + 128)) work.table(s.identity).add({ id, owner: stageId } satisfies Identity);
      done();
    });
  }
  await lease.write<void>([s.snapshots], (work, done) => {
    signal.throwIfAborted();
    work.table(s.snapshots).add({ stageId, index, active: false } satisfies Snapshot);
    done();
  });
  return stageId;
}

function transactionPin(pin: StoredPin, expiresAt: number): ProjectRecordTransactionPin {
  const { pinId, projectId, expected } = pin;
  return { pinId, projectId, expected, expiresAt };
}

function stale(expected: ProjectHead | null, actual: ProjectHead | null | undefined) {
  return !sameProjectExpected(expected && projectHeadToken(expected), actual ? projectHeadToken(actual) : null) ||
    expected?.refsDigest !== actual?.refsDigest;
}

class CommitAttempt implements ProjectCommitPlannerBackend {
  pin: StoredPin | null = null;
  snapshotIndex: string | null = null;
  context: ProjectWriteContext | undefined;
  compactResult?: unknown;
  #draft: ProjectIdbDraftPublication | undefined;
  scope: ProjectCommitPreflightScope | undefined;
  maintenance?: ProjectIdbMaintenanceLease;
  readonly frontierId = crypto.randomUUID();
  readonly #flattened: ProjectRecordBaseRecipeKey[] = [];
  readonly #renewalAbort = new AbortController();
  readonly signal: AbortSignal;
  #lease: ProjectLiveStage | undefined;
  #snapshotRead?: ReturnType<typeof projectIdbSnapshotRead>;
  #snapshotPath?: ProjectRecordSnapshotPath;
  #renewing: Promise<void> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #stopping = false;
  #renewedAt = 0;

  readonly store: ProjectRecordsIdb;
  readonly input: Commit;
  readonly control: Uint8Array;

  constructor(store: ProjectRecordsIdb, { commit: input, control }: ReturnType<typeof captureProjectCommit>, signal?: AbortSignal) {
    this.control = control;
    this.store = store;
    this.input = input;
    this.signal = signal ? AbortSignal.any([signal, this.#renewalAbort.signal]) : this.#renewalAbort.signal;
    this.signal.addEventListener("abort", () => clearTimeout(this.#timer), { once: true });
  }

  readReplay(keys: ReplayKeys) { return lookupReplay(this.store, keys, this); }

  async openPreflight(input: Parameters<ProjectCommitPlannerBackend["openPreflight"]>[0]) {
    const { before, activeWorkflow } = input;
    const { store, input: commit, signal } = this;
    const maintenance = this.maintenance = await ProjectIdbMaintenanceLease.open(store.db, "writer", signal);
    const draft = this.context?.draftCopy;
    this.#draft = draft?.publication;
    const draftCopy = draft && { proof: draft.proof, source: draft.publication.source };
    const lease = await store.getStage(commit.seal.stageId, signal);
    if (!lease) invalidIdb("missing stage");
    this.#lease = lease;
    if (commit.result) this.compactResult = parseCanonicalJson(await store.readStaged(lease, commit.result, signal));
    if (before) {
      this.#renewedAt = store.now();
      this.pin = await store.createPin(projectHeadToken(before), before.id, "readerPin", lease.stage.expiresAt);
      this.#armRenewal();
    }
    const pin = this.pin;
    if (pin && stale(before, pin.head)) invalidIdb("prior head changed");
    const editAuthority = () => this.#editAuthority(before, activeWorkflow);
    const records: ProjectPinnedRead | null = pin && {
      projectId: pin.projectId, expected: pin.expected,
      read: async (ref, abort) => (await store.readPinRecord(pin.pinId, ref.hash, ref, abort)).raw,
      lookupWorkflow: (hash, abort) => { abort?.throwIfAborted(); return store.getWorkflowRecord(hash, pin.pinId); },
    };
    this.scope = {
      pinned: pin && records && { pin: transactionPin(pin, this.#lease!.stage.expiresAt), records },
      ...(draftCopy && { draftCopy }),
      stage: {
        now: () => store.now(),
        getStage: async () => lease,
        listStageRefs: (live, abort) => store.listStageRefs(live, abort),
        readStaged: (live, ref, abort) => this.#snapshotRead && sameLiveLease(this.#lease!, live)
          ? this.#snapshotRead.read(ref) : store.readStaged(live, ref, abort),
      },
      assertCurrent: () => signal.throwIfAborted(),
      snapshotAuthority: () => this.#snapshotAuthority(), snapshotPath: () => this.#snapshotPath, editAuthority,
      transition: {
        readStepBytes: (head, binding) => {
          const source = this.context?.append;
          return source && binding.opId === commit.opId && binding.digest === commit.digest &&
            sameProjectExpected(source.expected, projectHeadToken(head)) && sameRecordRef(source.step, binding.step)
            ? source.stepBytes : null;
        },
        readShrinkProof: store.authority.readShrinkProof,
        readPriorCounts: async head => {
          const cursor = await measurementIndex(store, pin).readCursor({
            baseId: head.baseId, baseRoot: head.refs.base, position: head.cursor, editId: head.headEditId,
            path: head.refs.cursorNode, root: head.refs.current, measurementVersion: 1,
          });
          return cursor ? { projectId: head.id, head: projectHeadToken(head), refsDigest: head.refsDigest,
            pages: cursor.geometry.pages, liveBlocks: cursor.geometry.liveBlocks } : null;
        },
      },
      links: {
        lookupRetainedMarker: query => this.#retainedMarker(query),
        lookupBaseRecipe: async query => {
          const key = await this.#lookupRecipe(query);
          if (key) this.#flattened.push(key);
          return key;
        },
      },
      measurements: measurementIndex(store, pin),
      snapshotFrontier: () => snapshotFrontier(store.db, this.frontierId, maintenance),
      readIdentityEpoch: async () => recordCounters(await readRow(store.db, s.counters, "state")).identityEpoch,
      readIdentity: async (id, epoch) => (await this.#identities([id], epoch))[0],
      readIdentities: (ids, epoch) => this.#identities(ids, epoch),
      prepareSnapshotIdentities: async (index, ids) => { this.snapshotIndex = await stageSnapshot(maintenance, index, ids, signal); },
    } satisfies ProjectCommitPreflightScope;
    return this.scope;
  }

  draftProofForPublication(row: StoredPin | undefined, now: number) {
    if (!this.#draft) return null;
    try {
      this.#draft.checkPin(row, now);
      return this.context!.draftCopy!.proof;
    } catch { return null; }
  }

  #armRenewal() {
    const { pin, store } = this;
    if (!pin || this.#stopping || this.signal.aborted || pin.expiresAt >= this.#lease!.stage.expiresAt) return;
    const delay = Math.max(1, Math.min(2_147_483_647, Math.floor((pin.expiresAt - store.now()) / 2)));
    this.#timer = setTimeout(() => {
      this.#renewing = store.renewPreflightPin(pin, this.#lease!.stage.expiresAt).then(renewed => {
        this.#renewedAt = store.now();
        this.pin = renewed;
        this.#armRenewal();
      }).catch(error => { this.#renewalAbort.abort(error); });
    }, delay);
  }

  async stopRenewal() {
    this.#stopping = true;
    clearTimeout(this.#timer);
    await this.#renewing;
  }

  projectLivePin(row: StoredPin | undefined, stage: ProjectLiveStage | null, now: number): ProjectRecordTransactionPin | null {
    const { pin, store } = this;
    if (!pin || !row || !this.#lease || !sameOwnedPreflightPin(row, pin) || row.expiresAt <= now ||
        now < this.#renewedAt || !store.authority.canReadProject(row.projectId) || !sameLiveLease(this.#lease, stage)) return null;
    // The planner sees the immutable authorization deadline. The actual rolling reader
    // lease is independently re-read above and can expire earlier.
    return transactionPin(row, this.#lease.stage.expiresAt);
  }

  #editAuthority(before: ProjectHead | null, activeWorkflow: Commit["guard"]): ProjectRecordTransitionAuthority {
    const { context, store } = this;
    if (!context || !before) invalidIdb("missing edit authority");
    if (store.authority.editAuthority) return store.authority.editAuthority(context, before);
    return { origin: context.authority.origin, activeWorkflow, session: null, manualTarget: context.edit?.manualTarget ?? null, workflow: context.edit?.workflow ?? null };
  }

  #snapshotAuthority() {
    const { context, store, signal } = this;
    if (context?.path) {
      const read = this.#snapshotRead = projectIdbSnapshotRead(store, this.#lease!, signal);
      this.#snapshotPath = { ...context.path, preload: read.preload };
    }
    return context?.snapshot ?? null;
  }

  #identities(ids: readonly string[], epoch: number): Promise<readonly ("present" | null)[]> {
    if (!ids.length) return Promise.resolve([]);
    return recordTx(this.store.db, [s.identity, s.snapshots, s.counters], "readonly", (work, done) => {
      const counters = counterRequest(work);
      work.after([counters], () => {
        if (recordCounters(counters.result).identityEpoch !== epoch) invalidIdb("identity epoch changed");
        const found = new Array<"present" | null>(ids.length);
        let remaining = ids.length;
        for (const [index, id] of ids.entries()) readIdentity(work, id, value => {
          found[index] = value;
          if (--remaining === 0) done(found);
        });
      });
    });
  }

  async #retainedMarker(query: Parameters<NonNullable<ProjectCommitPreflightScope["links"]["lookupRetainedMarker"]>>[0]) {
    const { pin, store } = this;
    if (!pin || query.pin.projectId !== pin.projectId || !sameProjectExpected(query.pin.expected, pin.expected) ||
        query.pin.refsDigest !== pin.head.refsDigest || query.through > pin.head.latestVersion) invalidIdb("marker scope");
    if (!pin.retained) invalidIdb("missing retained marker index");
    return lookupIndexedMarker(store.db, pin.head.baseId, pin.retained, query.marker, query.through, this.signal);
  }

  async #baseRecipe(key: Parameters<NonNullable<ProjectCommitPreflightScope["links"]["lookupBaseRecipe"]>>[0]["key"], pin = this.pin) {
    if (!pin || pin.head.baseId !== key.baseId || !sameRecordRef(pin.head.refs.base, key.base) ||
        !sameRecordRef(pin.head.refs.baseMetadata, key.baseMetadata)) return null;
    return await readIndex<typeof key>(this.store.db, baseRecipeIndexKey(key)) ?? null;
  }

  async #lookupRecipe(query: Parameters<NonNullable<ProjectCommitPreflightScope["links"]["lookupBaseRecipe"]>>[0]) {
    const { signal } = this;
    if (query.source.kind !== "snapshot") return this.#baseRecipe(query.key);
    if (!this.#draft) return await this.store.authority.lookupSnapshotRecipe?.(query, signal) ?? null;
    const found = await this.#baseRecipe(query.key, this.#draft.pin);
    if (found) await this.#draft.source.records.read(query.key.recipe, signal);
    return found;
  }

  async preparePublication(secondaryHead: ProjectHead | null): Promise<TerminalPreparation> {
    const { store, input, pin, signal, scope, maintenance } = this;
    const live = await store.getStage(input.seal.stageId, signal);
    if (!live || !scope || !maintenance) invalidIdb("missing publication scope");
    const source = this.#draft ? draftIndexSource(store, live, this.#draft, signal) : indexSource(store, live, pin, signal);
    const path = this.#snapshotPath;
    if (path && this.#snapshotRead && sameLiveLease(this.#lease!, live)) {
      source.read = this.#snapshotRead.read;
      source.snapshotPath = { preload: this.#snapshotRead.preload, async readIndex(positions) {
        return positions.map(position => ({ position, id: path.nodeIds[position - 1], ref: path.refs[position - 1] }));
      } };
    }
    const { next, mutation } = input;
    const primary = "kind" in next ? null : await this.#prepareHead(next, source, maintenance);
    const secondary = secondaryHead && await this.#prepareHead(secondaryHead, source, maintenance);
    if (!("kind" in next) && (mutation.kind === "create" || mutation.kind === "replace")) {
      await backfillSnapshotIndexes(store.db, next, source, this.frontierId, { signal, assertCurrent: async () => scope.assertCurrent() },
        maintenance);
    }
    await scope.assertCurrent();
    return { primary, secondary };
  }

  async #prepareHead(next: ProjectHead, source: ReturnType<typeof indexSource>,
    maintenance: ProjectIdbMaintenanceLease): Promise<PreparedHeadScope> {
    const prior = this.pin;
    if (prior?.retained && prior.head.refsDigest === next.refsDigest && prior.head.baseId === next.baseId) {
      const row = await readRow<HeadScope>(this.store.db, s.scopes, prior.projectId);
      if (row?.scope === prior.scope && row.retained === prior.retained) {
        return { ...row, retained: prior.retained, baseId: next.baseId, prefix: null, catalog: null };
      }
    }
    return prepareHeadScope(this.store.db, next, source, prior, async key => {
      if (this.#flattened.some(row => row.baseId === key.baseId && row.marker === key.marker &&
          sameRecordRef(row.base, key.base) && sameRecordRef(row.baseMetadata, key.baseMetadata) &&
          sameRecordRef(row.recipe, key.recipe))) return true;
      return !!await this.#baseRecipe(key);
    }, this.signal, maintenance);
  }

}

function draftIndexSource(store: ProjectRecordsIdb, live: ProjectLiveStage, draft: ProjectIdbDraftPublication,
  signal: AbortSignal): ReturnType<typeof indexSource> {
  async function read(hash: string, ref: RecordRef | null) {
    return await store.readStageRecord(live, hash, ref, signal) ?? draft.readRecord(hash, ref, signal);
  }
  return {
    read: async ref => (await read(ref.hash, ref)).raw,
    async lookupWorkflow(hash) {
      const { header, raw } = await read(hash, null);
      if (header.type !== 10) invalidIdb("draft index workflow record");
      return { header: header as ProjectRecordRef<10>, raw };
    },
  };
}

function sameLiveLease(bound: ProjectLiveStage, live: ProjectLiveStage | null): boolean {
  return !!live && exactLease(bound.stage, live.stage) && sameSeal(bound.seal, live.seal);
}

function checkedPublicationStage(store: ProjectRecordsIdb, row: StoredStage | undefined, seal: Seal | undefined,
  now: number): ProjectLiveStage | null {
  if (!row || !seal || row.principal !== store.authority.principal ||
      row.count !== seal.count || row.bytes !== seal.bytes) return null;
  const stage = row.lease;
  return Number.isSafeInteger(stage.expiresAt) && stage.expiresAt > now &&
    store.authority.canStage(stage.projectId, stage.opId) &&
    (!store.authority.canUseLease || store.authority.canUseLease(stage)) ? { stage, seal } : null;
}

function readFresh(work: RecordWork, attempt: CommitAttempt, keys: ProjectCommitReadSet["fresh"],
  done: (fresh: Fresh, counters: RecordCounters, draftPin: StoredPin | undefined) => void) {
  const { store } = attempt;
  const stage = work.get<StoredStage>(s.stages, keys.stage);
  const seal = work.get<Seal>(s.seals, keys.stage);
  const pin = keys.pin ? work.get<StoredPin>(s.pins, keys.pin) : undefined;
  const draftPin = keys.draftPin ? work.get<StoredPin>(s.pins, keys.draftPin) : undefined;
  const counters = counterRequest(work);
  const snapshot = attempt.snapshotIndex ? work.get<Snapshot>(s.snapshots, attempt.snapshotIndex) : undefined;
  const sides = keys.sides.map(key => work.table(s.sides).getKey([key.store, key.id]));
  const identity = keys.identities;
  work.after([stage, seal, pin, draftPin, counters, snapshot, ...sides], () => {
    const current = recordCounters(counters.result);
    function complete(occupancy: "present" | null) {
      const now = store.now();
      const live = checkedPublicationStage(store, stage.result, seal.result, now);
      const base = identity && "baseId" in identity && !keys.draftPin ? { id: identity.baseId, occupancy } : undefined;
      const node = identity && "nodeId" in identity ? { id: identity.nodeId, occupancy } : undefined;
      done({
        now, stage: live, pin: attempt.projectLivePin(pin?.result, live, now),
        // The planner checks geometry and the measured staged count before exposing the verified writes.
        budget: { addedBytes: stage.result?.addedBytes ?? 0, indexBytes: 0, temporaryBytes: 0, availableBytes: null },
        identities: { epoch: current.identityEpoch, snapshot: snapshot?.result?.active === false ? snapshot.result.index : null,
          ...(base && { base }), ...(node && { node }) },
        sides: new Map(keys.sides.map((key, i) => [projectRecordSideKey(key), sides[i].result === undefined ? null : "present"])),
      }, current, draftPin?.result);
    }
    if (identity && !keys.draftPin) readIdentity(work, "baseId" in identity ? identity.baseId : identity.nodeId, complete);
    else complete(null);
  });
}

function writeHead(work: RecordWork, head: StoredHead, prepared: PreparedHeadScope | null) {
  work.table(s.heads).put(head);
  if ("kind" in head) {
    work.table(s.scopes).delete(head.id);
  } else {
    if (!prepared) invalidIdb("missing prepared head membership");
    installPreparedHeadScope(work, head, prepared);
  }
}

function writePublicationIndexes(work: RecordWork, publication: ProjectCommitPublication, attempt: CommitAttempt) {
  const { measurements, snapshot } = publication;
  if (measurements.cursor) writeIndex(work, cursorIndexKey(measurements.cursor.key), measurements.cursor);
  if (measurements.history) writeIndex(work, historyIndexKey(measurements.history.key), measurements.history);
  const pages = measurements.pageChanges;
  if (pages) {
    if (!sameRecordRef(pages.root, pages.priorRoot)) writeIndex(work, parentPageIndexKey(pages.root), pages.priorRoot);
    for (const { px, py, pz, after } of pages.touchedPages) {
      const key = { root: pages.root, coords: { px, py, pz } };
      writeIndex(work, pageIndexKey(key), pageIndexRow(key, after));
    }
  }
  if (snapshot && measurements.cursor) {
    writeIndex(work, completePageIndexKey(measurements.cursor.key.root), attempt.frontierId);
    if ("kind" in attempt.input.next) invalidIdb("snapshot measurement head");
    writeIndex(work, snapshotMeasurementCatalogKey(attempt.input.next), attempt.frontierId);
  }
  for (const recipe of publication.flattenedRecipes) writeIndex(work, baseRecipeIndexKey(recipe), recipe);
}

export function verifyWebUnitCommit(work: RecordWork, proof: SiteUnitWrite, publish: () => void) {
  const { source, owner, opId, reservation, phase } = proof;
  const sourceRow = work.get<StoredHead>(s.heads, source);
  const author = indexedProjectWorkflowGuard(work, source);
  const site = work.get<{ siteRev: number; root: string }>(s.retention, "site:" + reservation.siteId);
  const index = work.get<{ value: UnitIndex }>(s.indexes, siteUnitKey(owner, opId));
  const query = { windowSessionId: owner, initiatingProjectId: source, logicalOpId: opId };
  const operationId = agentOperationRequestKey(query);
  const address = agentEvidenceAddress({ ...query, operationId }, operationId);
  const intent = phase === "register" ? undefined : work.get<{ value: StoredAgentReceipt }>(s.sides, ["agentReceipts", address.id]);
  const targetExpected = phase === "register" ? reservation.reusedExpected :
    phase === "settle" || phase === "checkout" ? proof.target : undefined;
  const targetWorkflow = phase === "register" ? reservation.reusedWorkflow :
    phase === "settle" || phase === "checkout" ? proof.targetWorkflow : undefined;
  const target = targetExpected && work.get<StoredHead>(s.heads, reservation.targetId);
  const targetGuard = target && indexedProjectWorkflowGuard(work, reservation.targetId);
  const checks = [sourceRow, site, index, ...author.requests, ...(intent ? [intent] : []), ...(target && targetGuard ? [target, ...targetGuard.requests] : [])];
  const commit = () => {
    proof.verifyCurrent();
    publish();
  };
  work.after(checks, () => {
    verifyWebUnitSource(sourceRow.result, site.result, proof);
    if (intent) verifyWebUnitIntent(intent.result?.value, index.result?.value, address, proof);
    author.read(observed => {
      if (!sameProjectGuard(observed, reservation.sourceWorkflow)) unitEvidenceError();
      if (!target || !targetGuard || !targetExpected) return commit();
      const head = liveHead(target.result);
      if (!head || head.summary.archived || head.root !== reservation.originalRoot ||
          !sameProjectExpected(projectHeadToken(head), targetExpected)) unitEvidenceError();
      targetGuard.read(observed => {
        if (!sameProjectGuard(observed, targetWorkflow ?? null)) unitEvidenceError();
        commit();
      });
    });
  });
}

function verifyWebUnitSource(source: StoredHead | undefined, site: { siteRev: number; root: string } | undefined,
  proof: SiteUnitWrite) {
  const { reservation, phase } = proof;
  const head = liveHead(source);
  if (!head || head.summary.archived || head.summary.workflowMode === "strict_replication" ||
      !sameProjectExpected(projectHeadToken(head), reservation.sourceExpected) ||
      site?.siteRev !== (phase === "settle" ? proof.siteRev : reservation.siteRev) ||
      site.root !== (phase === "settle" ? proof.siteRoot : reservation.siteRoot)) unitEvidenceError();
}

function verifyWebUnitIntent(row: StoredAgentReceipt | undefined, index: UnitIndex | undefined,
  address: ReturnType<typeof agentEvidenceAddress>, proof: SiteUnitWrite) {
  const { source, opId, digest, reservation } = proof;
  const operation = row?.operation;
  if (!index || index.sourceProjectId !== source || index.storageOpId !== address.opId || index.digest !== digest ||
      !operation || row?.id !== address.id || operation.digest !== digest || !sameWorkflowValue(operation.result, reservation)) unitEvidenceError();
  const receipt = checkedUnitReceipt(operation.receipt, "unknown");
  if (receipt.projectId !== source || receipt.opId !== opId || receipt.resultRef !== reservation.targetId ||
      receipt.siteId !== reservation.siteId || receipt.unitId !== reservation.unitId ||
      receipt.siteRev !== reservation.siteRev || receipt.action !== proof.action) unitEvidenceError();
}

function indexSiteUnit(work: RecordWork, attempt: CommitAttempt, write: ProjectRecordTransactionWrite) {
  const proof = attempt.context?.siteUnit;
  const row = write.sides.find(side => side.store === "agentReceipts")?.value as StoredAgentReceipt | undefined;
  if (!isSiteUnitAction(row?.operation?.receipt.action) && proof?.phase !== "register" && proof?.phase !== "settle") {
    proof?.verifyCurrent();
    return;
  }
  if (!proof || (proof.phase !== "register" && proof.phase !== "settle") || !row?.operation) unitEvidenceError();
  const { source, owner, opId, digest, reservation } = proof;
  const status = proof.phase === "register" ? "unknown" : "committed";
  const receipt = checkedUnitReceipt(row.operation.receipt, status);
  const query = { windowSessionId: owner, initiatingProjectId: source, logicalOpId: opId };
  const key = agentOperationRequestKey(query);
  const { id, opId: storageOpId } = agentEvidenceAddress({ ...query, operationId: key }, status === "unknown" ? key : key + ":done");
  const { input } = attempt;
  if (input.projectId !== source || input.opId !== storageOpId || input.origin !== "agent" || input.mutation.kind !== "none" ||
      write.sides.length !== 1 || row.id !== id || receipt.opId !== opId || receipt.projectId !== source ||
      row.operation.digest !== digest || receipt.action !== proof.action || receipt.resultRef !== reservation.targetId ||
      receipt.siteId !== reservation.siteId || receipt.unitId !== reservation.unitId ||
      receipt.siteRev !== (proof.phase === "settle" ? proof.siteRev : reservation.siteRev)) unitEvidenceError();
  proof.verifyCurrent();
  if (status === "unknown") {
    const value: UnitIndex = { sourceProjectId: source, storageOpId, digest };
    work.table(s.indexes).add({ key: siteUnitKey(owner, opId), value });
  }
}

function apply(work: RecordWork, write: ProjectRecordTransactionWrite, publication: ProjectCommitPublication,
  attempt: CommitAttempt, preparation: TerminalPreparation, counters: RecordCounters, control: Uint8Array,
  staleViews: readonly IDBValidKey[], fresh: Fresh, successor?: StoredPin) {
  indexSiteUnit(work, attempt, write);
  const { durable, primary, secondary, creation, identities } = write;
  const { original, receipt } = durable;
  if (primary) writeHead(work, primary, preparation.primary);
  if (successor) work.table(s.pins).add(successor);
  if (secondary) writeHead(work, secondary, preparation.secondary);
  // The tombstone fences the whole project side namespace. Keep archived run IDs reserved.
  if (write.deleteProjectId) work.table(s.sides).delete(["workflowRuns", write.deleteProjectId]);
  for (const key of staleViews) work.table(s.sides).delete(key);
  for (const [index, row] of write.sides.entries()) {
    const binding = "version" in row ? { binding: { receiptId: receipt.id, index, anchor: original.sideRefs[index] } } : {};
    if (row.store === "workflowRuns") {
      const projected = projectWorkflowSideProjection(row, original.projectId);
      const guard = durable.effects?.workflow;
      if (!guard || projected.runId !== guard.runId || projected.runVersion !== guard.runVersion ||
          projected.archiveKey !== Number(guard.archived === true)) invalidIdb("workflow publication projection");
      work.table(s.sides).put({ ...projected, ...binding });
    } else work.table(s.sides).add({ ...row, ...binding, projectId: original.projectId });
  }
  const resultActor = receipt.result && fresh.agent;
  work.table(s.receipts).add({ id: receipt.id, control, receipt, effects: durable.effects, libraryAction: durable.libraryAction, ...(resultActor && { resultActor }),
    ...(attempt.context?.edit?.manualTarget && original.mutation.kind === "update" && { manualResize: true }) } satisfies SavedReceipt);
  const actor = resultActor as ProjectIdbReceiptResultScope["agent"];
  if (actor?.initiatingProjectId && actor.requestDigest) {
    const side = write.sides.find(row => row.store === "agentReceipts");
    const logical = side && (side.value as { operation?: { receipt?: { opId?: string } } }).operation?.receipt?.opId;
    const owner = JSON.stringify([actor.initiatingProjectId, actor.windowSessionId]);
    const scope = { operation: { projectId: original.projectId, opId: original.opId, origin: original.origin }, agent: actor, creation: original.creation, libraryAction: durable.libraryAction ?? undefined };
    if (!logical || "op:" + sha256Hex(canonicalJsonBytes([owner, logical])) === actor.operationId) {
      const key = agentResultKey({ ...actor, initiatingProjectId: actor.initiatingProjectId });
      const value = { receipt, scope } satisfies AgentResultLookup;
      if (original.origin === "agent") work.table(s.indexes).add({ key, value });
      else writeIndex(work, key, value);
    }
  }
  if (creation) work.table(s.creations).add({ opId: creation.opId, row: creation, control } satisfies SavedCreation);
  if (identities?.kind === "append") work.table(s.identity).add({ id: identities.nodeId, owner: "" } satisfies Identity);
  if (identities?.kind === "snapshot") {
    if (!attempt.snapshotIndex) invalidIdb("snapshot index activation");
    work.table(s.snapshots).put({ stageId: attempt.snapshotIndex, index: identities.index, active: true } satisfies Snapshot);
  }
  writePublicationIndexes(work, publication, attempt);
  const retain = (purpose: string, index: number, members: readonly RecordRef[]) => {
    work.table(s.retention).add({ key: JSON.stringify([receipt.id, purpose, index]), receiptId: receipt.id, purpose, anchor: members[0], count: members.length, members });
  };
  publication.retention.sides.forEach((refs, i) => retain("side", i, refs));
  if (publication.retention.result) retain("result", 0, [publication.retention.result]);
  if (primary && "kind" in primary) retain("tombstone", 0, [primary.tombstone]);
  advanceRecordCounters(work, counters, { roots: true, leases: !!successor, identityEpoch: identities?.nextEpoch });
}

function successorPin(store: ProjectRecordsIdb, head: ProjectHead, bound: Pick<HeadScope, "scope" | "count" | "retained" | "refsDigest">,
  scope: ProjectLiveScope): StoredPin {
  scope.signal.throwIfAborted();
  if (!store.authority.canReadProject(head.id) || bound.refsDigest !== head.refsDigest || !bound.retained) invalidIdb("successor pin scope");
  return { pinId: crypto.randomUUID(), projectId: head.id, expected: projectHeadToken(head), expiresAt: store.pinDeadline(store.now()), head, scope: bound.scope, scopeCount: bound.count, retained: bound.retained, principal: store.authority.principal, purpose: "readerPin" };
}

function retainCurrentSuccessor<T>(work: RecordWork, store: ProjectRecordsIdb, input: Commit, live: ProjectCommitReplayReads,
  result: T, scope: ProjectLiveScope, done: (result: WithIdbSuccessor<T>) => void) {
  const head = projectSuccessorHead(input);
  if (live.libraryAction !== null) invalidIdb("successor replay route");
  const membership = work.get<HeadScope>(s.scopes, head.id);
  const counters = counterRequest(work);
  work.after([membership, counters], () => {
    const bound = membership.result;
    if (!sameWorkflowValue(live.primary, head) || !bound || bound.generation !== head.generation) invalidIdb("replay successor head");
    const pin = successorPin(store, head, bound, scope);
    work.table(s.pins).add(pin);
    advanceRecordCounters(work, recordCounters(counters.result), { leases: true });
    done({ ...result, successorPin: pin });
  });
}

class LostPublicationLease extends Error {}

function publishWrite(work: RecordWork, attempt: CommitAttempt, prepared: TerminalPreparation,
  replay: ProjectCommitReplayReads, fresh: Fresh, counters: RecordCounters, write: ProjectRecordTransactionWrite,
  publication: ProjectCommitPublication, done: (result: WithIdbSuccessor<ProjectCommitResult>) => void, staleViews: readonly IDBValidKey[],
  retain?: ProjectLiveScope, successor?: StoredPin) {
  const { control } = attempt;
  const { maintenance, store } = attempt;
  if (!maintenance) invalidIdb("missing maintenance lease");
  const publish = () => {
    const commit = () => {
      // Cleanup and the attached Site CAS can yield before the final writes.
      const now = store.now();
      if (attempt.signal.aborted || now >= (fresh.stage?.stage.expiresAt ?? 0) || attempt.pin && now >= attempt.pin.expiresAt) {
        throw new LostPublicationLease("Project commit lost its publication lease.");
      }
      retain?.signal.throwIfAborted();
      apply(work, write, publication, attempt, prepared, counters, control, staleViews, fresh, successor);
      store.options.afterQueuePublication?.(work.transaction);
      done({ status: "committed", receipt: write.durable.receipt, ...(successor && { successorPin: successor }) });
    };
    const layout = attempt.context?.siteProposal;
    if (layout && "enqueue" in layout) layout.enqueue(work, commit);
    else commit();
  };
  maintenance.check(work, () => {
    if (write.deleteProjectId) deleteProjectGuidanceIdb(work, write.deleteProjectId, publish);
    else publish();
  });
}

function bindFreshSuccessor(work: RecordWork, attempt: CommitAttempt, write: ProjectRecordTransactionWrite,
  primary: PreparedHeadScope | null, replay: ProjectCommitReplayReads, retain: ProjectLiveScope | undefined,
  publishPin: (pin?: StoredPin) => void) {
  if (!retain) return publishPin();
  if (replay.libraryAction !== null) invalidIdb("successor publication route");
  const head = projectSuccessorHead(attempt.input);
  if (!sameWorkflowValue(head, write.primary ?? replay.primary)) invalidIdb("fresh successor publication");
  if (primary) return publishPin(successorPin(attempt.store, head, primary, retain));
  const membership = work.get<HeadScope>(s.scopes, head.id);
  work.after([membership], () => {
    const bound = membership.result;
    if (!bound || bound.generation !== head.generation) invalidIdb("stationary successor membership");
    publishPin(successorPin(attempt.store, head, bound, retain));
  });
}

function publish(attempt: CommitAttempt, planned: PublishPlan, prepared: TerminalPreparation,
  retain?: ProjectLiveScope) {
  const { store } = attempt;
  const layout = attempt.context?.siteProposal;
  const stores = layout ? [...publicationStores, s.records, s.memberships] : publicationStores;
  return recordTx<WithIdbSuccessor<ProjectCommitResult>>(store.db, stores, "readwrite", (work, done) => {
    readReplay(work, store, planned.reads.replay, (replay, context) => {
      readFresh(work, attempt, planned.reads.fresh, (fresh, counters, draftPin) => {
        const draft = planned.reads.fresh.draftPin;
        const draftCopy = draft ? attempt.draftProofForPublication(draftPin, fresh.now) : undefined;
        const live = { ...replay, fresh: { ...fresh, draftCopy, agent: context?.agent } };
        const decision = decideProjectCommit(planned.preparation, live);
        if (retain && decision.status === "replayed") {
          return retainCurrentSuccessor(work, store, attempt.input, replay, decision, retain, done);
        }
        if (decision.status !== "write") return done(decision);
        const { write, publication } = decision;
        if (layout && (!("enqueue" in layout) || retain || context?.siteUnit || context?.draftCopy || context?.snapshot ||
            liveHead(replay.primary ?? undefined)?.summary.workflowMode === "strict_replication")) invalidIdb("layout publication route");
        verifySiteProposalWrite(write, attempt.compactResult, layout);
        if (context?.siteUnit?.phase === "import" && liveHead(write.primary ?? undefined)?.summary.workflowMode === "strict_replication") {
          return done({ status: "invalid", message: "Import this strict replication Unit in Studio." });
        }
        const writePublication = (staleViews: readonly IDBValidKey[]) => {
          const commit = () => bindFreshSuccessor(work, attempt, write, prepared.primary, replay, retain, pin =>
            publishWrite(work, attempt, prepared, replay, live.fresh, counters, write, publication,
              done, staleViews, retain, pin));
          if (context?.siteUnit) verifyWebUnitCommit(work, context.siteUnit, commit);
          else commit();
        };
        const run = write.sides.find(row => row.store === "workflowRuns");
        // Strict replication allows an Agent to claim a render only for a live replication run.
        if (attempt.input.origin === "agent" && attempt.input.mutation.kind === "none" &&
            liveHead(replay.primary ?? undefined)?.summary.workflowMode === "strict_replication") {
          const row = work.get<IndexedWorkflowSide>(s.sides, ["workflowRuns", attempt.input.projectId]);
          return work.after([row], () => {
            if (row.result?.value.run.preset !== "replication" || row.result.archiveKey) invalidIdb("active replication run");
            writePublication([]);
          });
        }
        if (!write.deleteProjectId && !run) return writePublication([]);
        const projectId = planned.reads.replay.activeWorkflow;
        let retained: ReadonlySet<string>;
        try { retained = run ? workflowViewKeys(run.value, projectId) : new Set(); }
        catch (error) { return done({ status: "invalid", message: String(error) }); }
        readStaleProjectRecordsIdbViewKeys(work, projectId, retained, writePublication);
      });
    });
  });
}

function replayWithSuccessor<T extends ProjectCommitResult | ProjectRecovery>(store: ProjectRecordsIdb, input: Commit,
  retain: ProjectLiveScope, decide: (live: ObservedReplay) => T) {
  const keys = projectRecordTransactionReadSet(input).replay;
  return recordTx<WithIdbSuccessor<T>>(store.db, [...replayStores, s.scopes, s.pins, s.counters], "readwrite", (work, done) => {
    readReplay(work, store, keys, live => {
      const result = decide(live);
      if (result.status !== "confirmed" && result.status !== "replayed") return done(result);
      return retainCurrentSuccessor(work, store, input, live, result, retain, done);
    });
  });
}

export class ProjectRecordsIdbCommit {
  readonly store: ProjectRecordsIdb;

  constructor(store: ProjectRecordsIdb) {
    this.store = store;
  }

  async commit(value: Commit, signal?: AbortSignal, retain?: ProjectLiveScope): Promise<WithIdbSuccessor<ProjectCommitResult>> {
    let attempt: CommitAttempt;
    try { attempt = new CommitAttempt(this.store, captureProjectCommit(value), signal); }
    catch (error) { return { status: "invalid", message: String(error) }; }
    const { input } = attempt;
    if (retain) projectSuccessorHead(input);
    try {
      const planned = await planCapturedProjectCommit(input, attempt, attempt.signal);
      if (planned.status !== "prepared") return retain && planned.status === "replayed" ? this.#replay(input, retain) : planned;
      let prepared: TerminalPreparation;
      try {
        prepared = await attempt.preparePublication(planned.secondary);
      } catch (error) {
        const replay = await lookupReplay(this.store, planned.reads.replay);
        const check = checkProjectRecordReplay(input, { ...replay, libraryAction: replay.libraryAction ?? undefined }, "write");
        if (check.status === "replayed") return retain ? this.#replay(input, retain) : check;
        if (check.status === "conflict" || check.status === "opIdReused" || check.status === "invalid") return check;
        throw error;
      }
      await this.store.options.beforePublish?.(input);
      await attempt.stopRenewal();
      return await publish(attempt, planned, prepared, retain);
    } catch (error) {
      if (error instanceof LostPublicationLease || error instanceof InvalidWorkflowIndex || error instanceof LostProjectMaintenanceLease) {
        return { status: "invalid", message: error.message };
      }
      throw error;
    } finally {
      await attempt.stopRenewal();
      if (attempt.pin) await this.store.releasePreflightPin(attempt.pin).catch(() => {});
      await attempt.maintenance?.close().catch(() => {});
    }
  }

  #replay(input: Commit, retain: ProjectLiveScope) {
    return replayWithSuccessor(this.store, input, retain, live => {
      const decision = checkProjectRecordReplay(input, { ...live, libraryAction: live.libraryAction ?? undefined }, "write");
      if (decision.status === "ready") {
        return { status: "invalid", message: "Project successor replay changed." } as const;
      }
      return decision;
    });
  }

  async recover(value: Commit, retain?: ProjectLiveScope): Promise<WithIdbSuccessor<ProjectRecovery>> {
    try {
      const { commit: input } = captureProjectCommit(value);
      const decide = (live: ProjectCommitReplayReads) => recoverProjectRecordWrite(input, {
        ...live, libraryAction: live.libraryAction ?? undefined, attemptSettled: live.authority.write ? true : undefined,
      });
      if (retain) {
        projectSuccessorHead(input);
        return await replayWithSuccessor(this.store, input, retain, decide);
      }
      return decide(await lookupReplay(this.store, projectRecordTransactionReadSet(input).replay));
    } catch { return { status: "unknown" } as const; }
  }

  async receipt(projectId: string, opId: string): Promise<ProjectCommitReceipt | null> {
    const { store } = this;
    if (!store.authority.canReadProject(projectId)) return null;
    return recordTx<ProjectCommitReceipt | null>(store.db, replayStores, "readonly", (work, done) => {
      const entry = work.get<SavedReceipt>(s.receipts, JSON.stringify([projectId, opId]));
      const head = work.get<StoredHead>(s.heads, projectId);
      const guard = indexedProjectWorkflowGuard(work, projectId);
      work.after([entry, head, ...guard.requests], () => guard.read(active =>
        done(visibleReceipt(entry.result, liveHead(head.result), active))));
    });
  }

  creationReceipt(key: ProjectCreationKey) {
    const { store } = this;
    key = structuredClone(key);
    return recordTx<ProjectCreationReceipt | { status: "opIdReused" } | null>(store.db, [s.creations], "readonly", (work, done) => {
      const row = work.get<SavedCreation>(s.creations, key.opId);
      work.after([row], () => {
        const authority = store.authority.creationAuthority?.(key.opId);
        const decision = authority && lookupProjectRecordCreation(key, { authority, saved: savedCreation(row.result) });
        done(decision?.status === "replayed" ? decision.receipt : decision?.status === "opIdReused" ? { status: "opIdReused" } : null);
      });
    });
  }
}

const defaultPinMs = 120_000;
const memberPageSize = 128;

export type ProjectRecordsIdbOptions = Readonly<{
  /** Explicit maintenance override for trusted composition. */
  collect?: (db: RecordDatabase, maxRecords: number, now: () => number, signal?: AbortSignal) => Promise<number>;
  now?: () => number; pinMs?: number;
  /** Called after preparation, before starting CAS. Test composition may pause an operation here. */
  beforePublish?: (input: Commit) => Promise<void>;
  /** Test composition may synchronously abort an actual publication transaction. */
  afterQueuePublication?: (transaction: IDBTransaction) => void;
}>;

export class ProjectRecordIntegrityError extends Error {
  constructor(field: string) { super("Invalid project IndexedDB " + field); }
}

function exactLease(left: Stage, right: Stage): boolean {
  return left.stageId === right.stageId && left.projectId === right.projectId &&
    left.opId === right.opId && left.expiresAt === right.expiresAt;
}

/** Compare a rolling lease row with the last row this particular commit owns. */
export function sameOwnedPreflightPin(left: StoredPin | undefined, right: StoredPin): boolean {
  return !!left && left.pinId === right.pinId && left.projectId === right.projectId && left.principal === right.principal &&
    left.purpose === "readerPin" && right.purpose === "readerPin" && left.expiresAt === right.expiresAt &&
    left.scope === right.scope && left.retained === right.retained && left.scopeCount === right.scopeCount &&
    left.head.id === right.head.id && left.head.refsDigest === right.head.refsDigest &&
    sameProjectExpected(left.head, right.head) && sameProjectExpected(left.expected, right.expected);
}

function validHash(hash: string) {
  if (!isHash(hash)) invalidIdb("record hash");
}

export function checkedRecord(row: StoredRecord | undefined, member: RecordRef): Uint8Array {
  if (!row || !sameRecordRef(row, member) || !(row.raw instanceof Uint8Array) ||
      !sameRecordRef(recordRef(row.type, row.raw), member)) throw new ProjectRecordIntegrityError("record bytes");
  return row.raw;
}

export function liveHead(row: StoredHead | undefined): ProjectHead | null {
  if (!row || "kind" in row) return null;
  assertProjectHead(row);
  return row;
}

function readScopedBody(work: RecordWork, member: RecordRef, hash: string, expected: RecordRef | null,
  done: (row: StoredRecord, ref: RecordRef) => void) {
  if (member.hash !== hash || (expected && !sameRecordRef(member, expected))) invalidIdb("scoped record address");
  const record = work.get<StoredRecord>(s.records, hash);
  const { type, rawBytes } = member;
  work.after([record], () => {
    if (!record.result) throw new ProjectRecordIntegrityError("missing scoped record");
    done(record.result, { type, hash, rawBytes });
  });
}

function readPinnedMember(work: RecordWork, pin: Pick<StoredPin, "scope" | "retained">, hash: string,
  done: (member: RecordRef | null) => void) {
  const direct = work.get<StoredMember>(s.memberships, [pin.scope, hash]);
  work.after([direct], () => {
    const member = direct.result;
    if (member) {
      if (member.owner !== pin.scope || member.hash !== hash) invalidIdb("pin member");
      return done(member);
    }
    readTrieMember(work, pin.retained, hash, done);
  });
}

/** Authenticated local capability. Construct in the local owner, never from a window or peer request. */
export class ProjectRecordsIdb implements ProjectRecordStore, ProjectRecordStoreExtension, ProjectStagedReadSource {
  readonly #commits: ProjectRecordsIdbCommit;
  readonly #principal: string;

  readonly db: RecordDatabase;
  readonly authority: ProjectRecordsIdbAuthority;
  readonly options: ProjectRecordsIdbOptions;

  constructor(db: RecordDatabase, authority: ProjectRecordsIdbAuthority,
    options: ProjectRecordsIdbOptions = {}) {
    this.db = db;
    this.authority = authority;
    this.options = options;
    if (db.version !== 3 || !authority.principal) invalidIdb("trusted store construction");
    this.#principal = authority.principal;
    this.#commits = new ProjectRecordsIdbCommit(this);
  }

  now() {
    const time = (this.options.now ?? Date.now)();
    if (!Number.isSafeInteger(time) || time < 0) invalidIdb("clock");
    return time;
  }

  close() { this.db.close(); }

  /** Head queries read metadata only. Record bodies are verified by their pinned readers. */
  async readHead(id: string) {
    if (!this.authority.canReadProject(id)) return null;
    return recordTx<ProjectHead | null>(this.db, [s.heads, s.scopes], "readonly", (work, done) => {
      const row = work.get<StoredHead>(s.heads, id);
      const scope = work.get<HeadScope>(s.scopes, id);
      work.after([row, scope], () => {
        const head = liveHead(row.result);
        if (head && (scope.result?.generation !== head.generation || scope.result.refsDigest !== head.refsDigest)) {
          invalidIdb("head membership");
        }
        done(head);
      });
    });
  }

  commit(input: Commit, signal?: AbortSignal, retain?: ProjectLiveScope) { return this.#commits.commit(input, signal, retain); }
  receipt(projectId: string, opId: string) { return this.#commits.receipt(projectId, opId); }
  recover(input: Commit, retain?: ProjectLiveScope) { return this.#commits.recover(input, retain); }
  creationReceipt(key: Parameters<ProjectRecordStoreExtension["creationReceipt"]>[0]) { return this.#commits.creationReceipt(key); }

  async fence() { return projectRecordFence(recordCounters(await readRow(this.db, s.counters, "state"))); }

  async collect(maxRecords: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(maxRecords) || maxRecords < 0) invalidIdb("sweep limit");
    if (maxRecords === 0) return 0;
    return (this.options.collect ?? collectProjectRecordsIdb)(this.db, maxRecords, () => this.now(), signal);
  }

  #requireStagePermission(lease: Stage) {
    if (!this.authority.canStage(lease.projectId, lease.opId) ||
        (this.authority.canUseLease && !this.authority.canUseLease(lease))) invalidIdb("stage authority");
  }

  #storedStageLease(row: StoredStage | undefined, lease?: Stage): StoredStage {
    if (!row || row.principal !== this.#principal || row.lease.expiresAt <= this.now() ||
        (lease && !exactLease(row.lease, lease))) invalidIdb("stage lease");
    return row;
  }

  #storedStage(row: StoredStage | undefined, lease?: Stage): StoredStage {
    const saved = this.#storedStageLease(row, lease);
    this.#requireStagePermission(saved.lease);
    return saved;
  }

  async stage(lease: Stage, frames: readonly Uint8Array[]) {
    lease = structuredClone(lease);
    assertProjectStage(lease);
    this.#requireStagePermission(lease);
    let batch = new Map<string, VerifiedProjectRecord>();
    let bytes = 0;
    if (!frames.length) return this.#writeBatch(lease, []);
    for (const frame of frames) {
      const record = verifyProjectRecordFrame(frame);
      const { ref, raw } = record;
      const duplicate = batch.get(ref.hash);
      if (duplicate) {
        if (!sameRecordRef(duplicate.ref, ref) || compareBytes(duplicate.raw, raw) !== 0) invalidIdb("record reuse");
        continue;
      }
      if (batch.size === MAX_PROJECT_RECORD_BATCH_ITEMS || bytes + raw.length > MAX_PROJECT_RECORD_BATCH_RAW_BYTES) {
        await this.#writeBatch(lease, [...batch.values()]);
        batch = new Map();
        bytes = 0;
      }
      batch.set(ref.hash, record);
      bytes += raw.length;
    }
    await this.#writeBatch(lease, [...batch.values()]);
  }

  #writeBatch(lease: Stage, batch: readonly VerifiedProjectRecord[]) {
    const { stageId } = lease;
    return recordTx<void>(this.db, [s.stages, s.seals, s.stageMembers, s.records, s.indexes, s.counters], "readwrite", (work, done) => {
      const row = work.get<StoredStage>(s.stages, stageId);
      const seal = work.get<Seal>(s.seals, stageId);
      const retired = work.table(s.indexes).getKey(retiredProjectStageKey(stageId));
      const counters = counterRequest(work);
      const records = batch.map(({ ref }) => work.get<StoredRecord>(s.records, ref.hash));
      const members = batch.map(({ ref }) => work.get<StoredMember>(s.stageMembers, [stageId, ref.hash]));
      work.after([row, seal, retired, counters, ...records, ...members], () => {
        this.#requireStagePermission(lease);
        if (lease.expiresAt <= this.now() || seal.result || retired.result !== undefined) invalidIdb("stage is closed");
        const current = recordCounters(counters.result);
        const apply = (saved: StoredStage) => {
          const next = this.#appendBatch(work, saved, batch, records, members);
          const created = row.result === undefined;
          if (created || next.count !== saved.count) {
            work.table(s.stages).put(next);
            advanceRecordCounters(work, current, { roots: true, leases: created });
          }
          done();
        };
        if (row.result) return apply(this.#storedStage(row.result, lease));
        const orphan = work.table(s.stageMembers).getKey(projectGcOwnerRange(stageId));
        work.after([orphan], () => {
          this.#requireStagePermission(lease);
          if (orphan.result !== undefined || lease.expiresAt <= this.now()) invalidIdb("stage has an orphan inventory or expired");
          apply({ stageId, principal: this.#principal, lease, revision: 0, count: 0, bytes: 0, addedBytes: 0 });
        });
      });
    });
  }

  #appendBatch(work: RecordWork, stage: StoredStage, batch: readonly VerifiedProjectRecord[],
    records: readonly IDBRequest<StoredRecord | undefined>[], members: readonly IDBRequest<StoredMember | undefined>[]) {
    const next = { ...stage };
    for (const [index, { ref, raw }] of batch.entries()) {
      const observed = records[index].result;
      if (observed && compareBytes(checkedRecord(observed, ref), raw) !== 0) invalidIdb("record reuse");
      const member = members[index].result;
      if (member) {
        if (!observed || member.owner !== stage.stageId || !sameRecordRef(member, ref)) invalidIdb("stage member identity");
        continue;
      }
      if (!observed) {
        work.table(s.records).add({ ...ref, raw, insertId: crypto.randomUUID() } satisfies StoredRecord);
        next.addedBytes += ref.rawBytes;
      }
      next.bytes += ref.rawBytes;
      next.count = bumpRecordCounter(next.count);
      next.revision = bumpRecordCounter(next.revision);
      work.table(s.stageMembers).add({ ...ref, owner: stage.stageId } satisfies StoredMember);
    }
    if (!Number.isSafeInteger(next.bytes) || !Number.isSafeInteger(next.addedBytes)) invalidIdb("stage byte total");
    this.#requireStagePermission(stage.lease);
    if (stage.lease.expiresAt <= this.now()) invalidIdb("stage lease");
    return next;
  }

  /** Retire the exact live lease, including its unpublished inventory or seal. Stage IDs are single-use. */
  cancelStage(lease: Stage): Promise<void> {
    lease = structuredClone(lease);
    assertProjectStage(lease);
    const { stageId } = lease;
    return recordTx(this.db, [s.stages, s.seals, s.stageMembers, s.indexes, s.counters], "readwrite", (work, done) => {
      const row = work.get<StoredStage>(s.stages, stageId);
      const counters = counterRequest(work);
      work.after([row, counters], () => {
        const saved = this.#storedStageLease(row.result, lease);
        // The operation can retire its own lease after its write authority ends.
        if (this.authority.canUseLease) {
          if (!this.authority.canUseLease(saved.lease)) invalidIdb("stage authority");
        } else this.#requireStagePermission(saved.lease);
        retireProjectIdbStage(work, stageId);
        advanceRecordCounters(work, recordCounters(counters.result), { roots: true, leases: true });
        done();
      });
    });
  }

  renewStage(lease: Stage, expiresAt: number): Promise<Stage> {
    lease = structuredClone(lease);
    assertProjectStage(lease);
    const renewed = { ...lease, expiresAt };
    assertProjectStage(renewed);
    if (expiresAt <= lease.expiresAt) invalidIdb("stage renewal");
    return recordTx(this.db, [s.stages, s.counters], "readwrite", (work, done) => {
      const row = work.get<StoredStage>(s.stages, lease.stageId);
      const counters = counterRequest(work);
      work.after([row, counters], () => {
        const stage = this.#storedStage(row.result, lease);
        this.#requireStagePermission(renewed);
        work.table(s.stages).put({ ...stage, lease: renewed, revision: bumpRecordCounter(stage.revision) });
        advanceRecordCounters(work, recordCounters(counters.result), { leases: true });
        done(renewed);
      });
    });
  }

  async seal(lease: Stage, delta: Hash): Promise<Seal> {
    lease = structuredClone(lease);
    assertProjectStage(lease);
    const stage = this.#storedStage(await readRow<StoredStage>(this.db, s.stages, lease.stageId), lease);
    const accumulator = new ProjectStageSealAccumulator(lease.stageId, delta);
    for await (const ref of this.#stageRefs(stage)) accumulator.add(ref);
    const seal = accumulator.finish();
    return recordTx(this.db, [s.stages, s.seals, s.counters], "readwrite", (work, done) => {
      const row = work.get<StoredStage>(s.stages, lease.stageId);
      const prior = work.get<Seal>(s.seals, lease.stageId);
      const counters = counterRequest(work);
      work.after([row, prior, counters], () => {
        const saved = this.#storedStage(row.result, lease);
        if (saved.revision !== stage.revision || saved.count !== seal.count || saved.bytes !== seal.bytes) invalidIdb("stage changed during seal");
        if (prior.result) {
          if (prior.result.delta !== delta || prior.result.root !== seal.root) invalidIdb("stage already sealed");
        } else {
          work.table(s.seals).add(seal);
          advanceRecordCounters(work, recordCounters(counters.result), { roots: true });
        }
        done(seal);
      });
    });
  }

  getStage(stageId: string, signal?: AbortSignal): Promise<ProjectLiveStage | null> {
    signal?.throwIfAborted();
    return recordTx(this.db, [s.stages, s.seals], "readonly", (work, done) => {
      const stage = work.get<StoredStage>(s.stages, stageId);
      const seal = work.get<Seal>(s.seals, stageId);
      work.after([stage, seal], () => {
        signal?.throwIfAborted();
        if (!stage.result || !seal.result || stage.result.lease.expiresAt <= this.now()) return done(null);
        done({ stage: this.#storedStage(stage.result).lease, seal: seal.result });
      });
    });
  }

  listStageRefs(live: ProjectLiveStage, signal?: AbortSignal) { return this.readStageRefs(live, signal); }

  async *readStageRefs(live: ProjectLiveStage, signal?: AbortSignal): AsyncGenerator<RecordRef> {
    live = structuredClone(live);
    const stage = this.#storedStage(await readRow<StoredStage>(this.db, s.stages, live.stage.stageId), live.stage);
    yield* this.#stageRefs(stage, live.seal, signal);
  }

  async *#stageRefs(snapshot: StoredStage, expected?: Seal, signal?: AbortSignal): AsyncGenerator<RecordRef> {
    let after: string | undefined;
    for (;;) {
      signal?.throwIfAborted();
      const rows = await this.#stageRefPage(snapshot, after, expected);
      for (const { type, hash, rawBytes } of rows) {
        signal?.throwIfAborted();
        this.#storedStage(snapshot);
        yield { type, hash, rawBytes };
      }
      if (rows.length < memberPageSize) return;
      after = rows.at(-1)!.hash;
    }
  }

  #stageRefPage(snapshot: StoredStage, after: string | undefined, expected?: Seal) {
    const { lease, stageId } = snapshot;
    return recordTx<StoredMember[]>(this.db, [s.stages, s.stageMembers, s.seals], "readonly", (work, done) => {
      const stage = work.get<StoredStage>(s.stages, stageId);
      const seal = expected && work.get<Seal>(s.seals, stageId);
      work.after([stage, seal], () => {
        if (this.#storedStage(stage.result, lease).revision !== snapshot.revision) invalidIdb("stage inventory changed");
        if (expected && !sameSeal(seal?.result, expected)) invalidIdb("stage seal changed");
        const members = work.table(s.stageMembers).getAll(memberRange(stageId, after), memberPageSize);
        work.after([members], () => done(members.result));
      });
    });
  }

  async readStaged(live: ProjectLiveStage, ref: RecordRef, signal?: AbortSignal) {
    const found = await this.readStageRecord(live, ref.hash, ref, signal);
    if (!found) invalidIdb("missing staged member");
    return found.raw;
  }

  async readStageRecord(live: ProjectLiveStage, hash: string, ref: RecordRef | null, signal?: AbortSignal) {
    validHash(hash);
    const [record] = await this.#readStage(live, [{ hash, ref }], signal);
    return record;
  }

  async readStagedBatch(live: ProjectLiveStage, refs: readonly RecordRef[], signal?: AbortSignal) {
    if (!refs.length || refs.length > MAX_PROJECT_RECORD_BATCH_ITEMS ||
        refs.reduce((bytes, ref) => bytes + ref.rawBytes, 0) > MAX_PROJECT_RECORD_BATCH_RAW_BYTES) invalidIdb("read batch size");
    const rows = await this.#readStage(live, refs.map(ref => ({ hash: ref.hash, ref })), signal);
    return rows.map(row => row?.raw ?? invalidIdb("scoped record membership"));
  }

  async #readStage(live: ProjectLiveStage, keys: { hash: string; ref: RecordRef | null }[], signal?: AbortSignal) {
    const { stageId } = live.stage;
    type Entry = readonly [StoredRecord, RecordRef] | null;
    const rows = await recordTx<Entry[]>(this.db, [s.stages, s.seals, s.stageMembers, s.records], "readonly", (work, done) => {
      const stage = work.get<StoredStage>(s.stages, stageId);
      const seal = work.get<Seal>(s.seals, stageId);
      const members = keys.map(({ hash }) => work.get<StoredMember>(s.stageMembers, [stageId, hash]));
      work.after([stage, seal, ...members], () => {
        this.#storedStage(stage.result, live.stage);
        if (!sameSeal(seal.result, live.seal)) invalidIdb("stage seal changed");
        const result = new Array<Entry>(keys.length);
        let remaining = keys.length;
        members.forEach(({ result: member }, index) => {
          const { hash, ref } = keys[index];
          function accept(row: Entry) {
            result[index] = row;
            if (!--remaining) done(result);
          }
          if (!member) return accept(null);
          if (member.owner !== stageId) invalidIdb("scoped record membership");
          readScopedBody(work, member, hash, ref, (row, address) => accept([row, address]));
        });
      });
    });
    signal?.throwIfAborted();
    return rows.map(row => row && { header: row[1], raw: checkedRecord(...row) });
  }

  async pin(expected: Expected, projectId: string, purpose: StoredPin["purpose"] = "readerPin"): Promise<string> {
    return (await this.createPin(structuredClone(expected), projectId, purpose)).pinId;
  }

  createPin(expected: Expected, projectId: string, purpose: StoredPin["purpose"] = "readerPin",
    expiresBy = Number.MAX_SAFE_INTEGER): Promise<StoredPin> {
    if (purpose !== "readerPin" && purpose !== "exportPin") invalidIdb("pin purpose");
    return recordTx(this.db, [s.heads, s.scopes, s.pins, s.counters], "readwrite", (work, done) => {
      const read = work.get<StoredHead>(s.heads, projectId);
      const scope = work.get<HeadScope>(s.scopes, projectId);
      const counters = counterRequest(work);
      work.after([read, scope, counters], () => {
        const head = liveHead(read.result);
        const bound = scope.result;
        if (!this.authority.canReadProject(projectId) || !head || !matchesProjectExpected(head, expected) ||
            !bound || bound.generation !== head.generation || bound.refsDigest !== head.refsDigest) invalidIdb("head pin binding");
        const pin: StoredPin = { pinId: crypto.randomUUID(), projectId, expected: projectHeadToken(head),
          expiresAt: this.pinDeadline(this.now(), expiresBy), head, scope: bound.scope, scopeCount: bound.count,
          retained: bound.retained, principal: this.#principal, purpose };
        work.table(s.pins).add(pin);
        advanceRecordCounters(work, recordCounters(counters.result), { leases: true });
        done(pin);
      });
    });
  }

  pinDeadline(now: number, expiresBy = Number.MAX_SAFE_INTEGER) {
    const ttl = this.options.pinMs ?? defaultPinMs;
    if (!Number.isSafeInteger(ttl) || ttl < 1 || !Number.isSafeInteger(expiresBy)) invalidIdb("pin deadline");
    const expiry = now + Math.min(ttl, expiresBy - now);
    if (!Number.isSafeInteger(expiry) || expiry <= now) invalidIdb("pin deadline");
    return expiry;
  }

  checkedPin(pin: StoredPin | undefined): StoredPin {
    if (!pin || pin.principal !== this.#principal || pin.expiresAt <= this.now() ||
        !this.authority.canReadProject(pin.projectId) ||
        !sameProjectExpected(pin.expected, projectHeadToken(pin.head))) invalidIdb("live pin");
    return pin;
  }

  async renewPin(pin: string) { await this.#changePin(pin, Number.MAX_SAFE_INTEGER); }
  async release(pin: string) { await this.#changePin(pin); }
  async releasePreflightPin(pin: StoredPin) { await this.#changePin(pin.pinId, undefined, pin); }

  // Readers and writers share the same lease. A writer's pin cannot outlive its stage.
  // Project and workflow CAS take place in the final publication transaction.
  async renewPreflightPin(pin: StoredPin, deadline: number) {
    const renewed = await this.#changePin(pin.pinId, deadline, pin);
    if (!renewed) invalidIdb("preflight pin renewal");
    return renewed;
  }

  #changePin(id: string, deadline?: number, expected?: StoredPin) {
    return recordTx<StoredPin | undefined>(this.db, [s.pins, s.counters], "readwrite", (work, done) => {
      const read = work.get<StoredPin>(s.pins, id);
      const counters = counterRequest(work);
      work.after([read, counters], () => {
        const row = read.result;
        if (row?.principal !== this.#principal || expected && !sameOwnedPreflightPin(row, expected)) {
          if (deadline !== undefined) invalidIdb("pin owner");
          return done(undefined);
        }
        let renewed;
        if (deadline !== undefined) {
          const expiresAt = Math.max(this.checkedPin(row).expiresAt, this.pinDeadline(this.now(), deadline));
          renewed = { ...row, expiresAt };
          work.table(s.pins).put(renewed);
        } else work.table(s.pins).delete(id);
        advanceRecordCounters(work, recordCounters(counters.result), { leases: true });
        done(renewed);
      });
    });
  }

  async getRecords(refs: readonly RecordRef[], pin: string): Promise<readonly Uint8Array[]> {
    const result: Uint8Array[] = [];
    for (const ref of structuredClone(refs)) result.push((await this.readPinRecord(pin, ref.hash, ref)).raw);
    this.checkedPin(await readRow<StoredPin>(this.db, s.pins, pin));
    return result;
  }

  async getWorkflowRecord(hash: Hash, pin: string) {
    const { header, raw } = await this.readPinRecord(pin, hash, null);
    if (header.type !== 10) invalidIdb("workflow record type");
    return { header: header as ProjectRecordRef<10>, raw };
  }

  async readPinRecord(pin: string, hash: Hash, ref: RecordRef | null, signal?: AbortSignal, bound?: StoredPin) {
    signal?.throwIfAborted();
    validHash(hash);
    const value = await recordTx<readonly [StoredRecord, RecordRef]>(
      this.db, [s.pins, s.memberships, s.trie, s.records], "readonly", (work, done) => {
        const read = work.get<StoredPin>(s.pins, pin);
        work.after([read], () => {
          const saved = this.checkedPin(read.result);
          if (bound && !sameOwnedPreflightPin(saved, { ...bound, expiresAt: saved.expiresAt })) invalidIdb("pinned record root changed");
          readPinnedMember(work, saved, hash, member => {
            if (!member) invalidIdb("scoped record membership");
            readScopedBody(work, member, hash, ref, (row, address) => done([row, address]));
          });
        });
      });
    signal?.throwIfAborted();
    return { header: value[1], raw: checkedRecord(...value) };
  }

  async pinHasRecord(pin: string, hash: Hash): Promise<boolean> {
    validHash(hash);
    return recordTx(this.db, [s.pins, s.memberships, s.trie], "readonly", (work, done) => {
      const read = work.get<StoredPin>(s.pins, pin);
      work.after([read], () => {
        readPinnedMember(work, this.checkedPin(read.result), hash, member => done(member !== null));
      });
    });
  }
}

export { sameSeal };

export async function openProjectRecordsIdb(authority: ProjectRecordsIdbAuthority,
  options: ProjectRecordsIdbOptions & { name?: string } = {}): Promise<ProjectRecordsIdb> {
  const db = await openProjectRecordsDatabase(options.name);
  try { return new ProjectRecordsIdb(db, authority, options); }
  catch (error) { db.close(); throw error; }
}

export type ProjectIdbReceiptResultScope = Pick<StudioProjectReceiptScope, "operation" | "agent" | "creation" | "libraryAction">;
export type AgentResultLookup = Readonly<{ receipt: ProjectCommitReceipt; scope: ProjectIdbReceiptResultScope }>;

export function agentResultKey({ windowSessionId, initiatingProjectId, operationId }: Omit<StudioAgentRequestQuery, "logicalOpId">) {
  return ["agentResultProof3", windowSessionId, initiatingProjectId, operationId];
}

type RecipeRef = ProjectRecordRef<10>;
type Value = number | RecipeRef;
type Leaf = Readonly<{ marker: string; value: Value }>;
type RecipeIdbIndexBranch = Readonly<{ bit: number; low: string; high: string }>;
type Node = RecipeIdbIndexBranch | Leaf;
type Row<T> = { key: IDBValidKey; value: T };
type Writer = (rows: readonly Row<unknown>[]) => Promise<void>;
type PathMarker = ProjectProgramPoint & Readonly<{ path: RecordRef }>;
export type ProgramPrefix = Readonly<{ position: number; first: string | null; latest: PathMarker | null }>;
export type RecipeRoleIndex = Readonly<{ role: RecordRef | null; root: string | null; base: string | null; originBase: string | null; }>;
const emptyPrefix: ProgramPrefix = Object.freeze({ position: 0, first: null, latest: null });
const nodeKey = (id: string) => ["liveRecipeNode", id];
export const programPrefixKey = (baseId: string, path: RecordRef) => ["liveProgramPrefix", baseId, path.hash, path.rawBytes];
export const liveRecipeRoleKey = (scope: string) => ["liveRecipeRole", scope];
function checksum(value: unknown) { return sha256Hex(canonicalJsonBytes(value)); }
type CheckedRow<T> = Readonly<{ body: T; checksum: string }>;
export function checkedRecipeIndexRow<T>(key: IDBValidKey, body: T): Row<CheckedRow<T>> {
  return { key, value: { body, checksum: checksum([key, body]) } };
}

export function readCheckedRecipeIndexRow<T>(key: IDBValidKey, row: Row<CheckedRow<T>> | undefined): T {
  if (!row || row.value.checksum !== checksum([key, row.value.body])) invalidLiveRecipe("missing or damaged index row");
  return row.value.body;
}

function markerBit(marker: string, bit: number) { return membershipBit(marker.slice(8), bit); }

function splitBit(left: string, right: string) {
  for (let index = 8; index < 72; index++) {
    const difference = Number.parseInt(left[index], 16) ^ Number.parseInt(right[index], 16);
    if (difference) return (index - 8) * 4 + Math.clz32(difference) - 28;
  }
  return invalidLiveRecipe("duplicate index marker");
}

function readNode(id: string, row: Row<Node> | undefined, after: number): Node {
  const node = row?.value;
  if (!node || checksum(node) !== id) return invalidLiveRecipe("missing or damaged index link");
  if ("marker" in node) {
    if (!isProjectProgramMarker(node.marker)) invalidLiveRecipe("index key");
  } else if (!Number.isInteger(node.bit) || node.bit <= after || node.bit >= 256 || node.low === node.high) {
    invalidLiveRecipe("index split");
  }
  return node;
}

function descend(node: RecipeIdbIndexBranch, marker: string) { return markerBit(marker, node.bit) ? node.high : node.low; }

function intern(node: Node, rows: Row<Node>[]) {
  const id = checksum(node);
  rows.push({ key: nodeKey(id), value: node });
  return id;
}

export function readRecipeIndexValue(work: RecordWork, root: string | null, marker: string,
  done: (value: Value | null) => void) {
  function seek(id: string, after: number) {
    const read = work.get<Row<Node>>(projectRecordStores.indexes, nodeKey(id));
    work.after([read], () => {
      const node = readNode(id, read.result, after);
      if ("marker" in node) done(node.marker === marker ? node.value : null);
      else seek(descend(node, marker), node.bit);
    });
  }
  if (root === null) done(null);
  else seek(root, -1);
}

async function insertFirst(db: RecordDatabase, root: string | null, marker: string, position: number, write: Writer) {
  const branches: { id: string; branch: RecipeIdbIndexBranch }[] = [];
  let id = root;
  let leaf: Leaf | null = null;
  while (id !== null) {
    const node = readNode(id, await readRow<Row<Node>>(db, projectRecordStores.indexes, nodeKey(id)), branches.at(-1)?.branch.bit ?? -1);
    if ("marker" in node) {
      leaf = node;
      break;
    }
    branches.push({ id, branch: node });
    id = descend(node, marker);
  }
  if (leaf?.marker === marker) {
    assertRecipePosition(leaf.value as number, position - 1, 1);
    return root;
  }
  const rows: Row<Node>[] = [];
  const next = intern({ marker, value: position }, rows);
  let updated = next;
  if (leaf && id !== null) {
    const bit = splitBit(marker, leaf.marker);
    while (branches.length && branches[branches.length - 1].branch.bit >= bit) id = branches.pop()!.id;
    updated = intern(markerBit(marker, bit) ? { bit, low: id, high: next } : { bit, low: next, high: id }, rows);
    for (const { branch } of branches.reverse()) {
      updated = intern(markerBit(marker, branch.bit) ? { ...branch, high: updated } : { ...branch, low: updated }, rows);
    }
  }
  await write(rows);
  return updated;
}

type PrefixReader = (key: IDBValidKey) => Promise<Row<CheckedRow<ProgramPrefix>> | undefined>;

export async function appendProgramPrefix(db: RecordDatabase, baseId: string, path: RecordRef, previous: RecordRef | null,
  position: number, marker: string | undefined, write: Writer) {
  const load: PrefixReader = key => readRow(db, projectRecordStores.indexes, key);
  const prior = previous ? programPrefixKey(baseId, previous) : null;
  const prefix = prior ? readCheckedRecipeIndexRow(prior, await load(prior)) : emptyPrefix;
  if (prefix.position !== position - 1) invalidLiveRecipe("prefix predecessor position");
  const point = isProjectProgramEntryMarker(marker) ? { marker, position, path } : null;
  const first = isProjectProgramMarker(marker) ? await insertFirst(db, prefix.first, marker, position, write) : prefix.first;
  await write([checkedRecipeIndexRow(programPrefixKey(baseId, path), { position, first, latest: point ?? prefix.latest })]);
}

export function readProgramPrefix(work: RecordWork, baseId: string, path: RecordRef | null, position: number,
  done: (prefix: ProgramPrefix) => void) {
  if (!path) {
    if (position !== 0) invalidLiveRecipe("missing retained path");
    return done(emptyPrefix);
  }
  const key = programPrefixKey(baseId, path);
  const request = work.get<Row<CheckedRow<ProgramPrefix>>>(projectRecordStores.indexes, key);
  work.after([request], () => {
    const prefix = readCheckedRecipeIndexRow(key, request.result);
    if (prefix.position !== position) invalidLiveRecipe("prefix position");
    if (prefix.latest) assertRecipePosition(prefix.latest.position, position, 1);
    done(prefix);
  });
}

export function indexedFirstProgramMarker(db: RecordDatabase, baseId: string, tip: RecordRef | null, latest: number, marker: string) {
  return recordTx<number | null>(db, [projectRecordStores.indexes], "readonly", (work, done) => {
    readProgramPrefix(work, baseId, tip, latest, prefix => {
      readRecipeIndexValue(work, prefix.first, marker, found => {
        if (found === null) return done(null);
        if (typeof found !== "number") invalidLiveRecipe("indexed marker ordinal");
        assertRecipePosition(found, latest, 1);
        done(found);
      });
    });
  });
}

export async function writeRecipeRoleIndex(scope: string, role: RecordRef | null, links: readonly Leaf[],
  base: string | null, originBase: string | null, write: Writer) {
  const entries = [...links].sort((a, b) => a.marker < b.marker ? -1 : Number(a.marker > b.marker));
  const rows: Row<Node>[] = [];
  function build(start: number, end: number): string {
    if (end === start + 1) return intern(entries[start], rows);
    const bit = splitBit(entries[start].marker, entries[end - 1].marker);
    let low = start + 1, high = end - 1;
    while (low < high) {
      const mid = low + Math.floor((high - low) / 2);
      if (markerBit(entries[mid].marker, bit)) high = mid;
      else low = mid + 1;
    }
    return intern({ bit, low: build(start, low), high: build(low, end) }, rows);
  }
  const root = entries.length ? build(0, entries.length) : null;
  for (let start = 0; start < rows.length; start += 128) await write(rows.slice(start, start + 128));
  await write([checkedRecipeIndexRow(liveRecipeRoleKey(scope), { role, root, base, originBase })]);
}

export function readRecipeRoleIndex(work: RecordWork, owner: string, role: RecordRef, done: (row: RecipeRoleIndex) => void) {
  const key = liveRecipeRoleKey(owner);
  const request = work.get<Row<CheckedRow<RecipeRoleIndex>>>(projectRecordStores.indexes, key);
  work.after([request], () => {
    const found = readCheckedRecipeIndexRow(key, request.result);
    if (!found.role || !sameRecordRef(found.role, role)) invalidLiveRecipe("role index binding");
    done(found);
  });
}

export async function readRecipeOrigin(db: RecordDatabase, owner: string) {
  const key = liveRecipeRoleKey(owner);
  const row = await readRow<Row<CheckedRow<RecipeRoleIndex>>>(db, projectRecordStores.indexes, key);
  return readCheckedRecipeIndexRow(key, row).originBase;
}

export const guidanceStores = { draft: "guidanceDraft", head: "guidanceSkillHead", blob: "guidanceSkillBlob", pin: "guidancePin", visible: "guidanceVisible" } as const;
type LiveGuidanceRowsRow<T> = { store: string; id: string; value: T };
const range = (store: string) => IDBKeyRange.bound([store], [store, []], false, true);
const memberKey = (hash: string, owner: string) => hash + "!" + owner;
const members = (store: string, hash: string) => IDBKeyRange.bound([store, hash + "!"], [store, hash + '"'], false, true);

export function readGuidanceRow<T>(work: RecordWork, store: string, id: string, done: (value: T | undefined) => void) {
  const read = work.get<LiveGuidanceRowsRow<T>>(projectRecordStores.sides, [store, id]);
  work.after([read], () => {
    const row = read.result;
    if (row && (row.store !== store || row.id !== id || !Object.hasOwn(row, "value"))) throw new Error("Invalid guidance row.");
    done(row?.value);
  });
}

export function putGuidanceRow<T>(work: RecordWork, store: string, id: string, value: T) {
  work.table(projectRecordStores.sides).put({ store, id, value });
}

export function readGuidanceDirectory(work: RecordWork, done: (heads: Map<string, string>, legacy: ReadonlySet<string>) => void) {
  const old = work.transaction.objectStore("skillHeads").getAll() as IDBRequest<SkillHead[]>;
  const live = work.table(projectRecordStores.sides).getAll(range(guidanceStores.head)) as IDBRequest<LiveGuidanceRowsRow<string | null>[]>;
  work.after([old, live], () => {
    const heads = new Map(old.result.map(({ skillId, contentHash }) => [skillId, contentHash]));
    const legacy = new Set(heads.keys());
    for (const row of live.result) {
      if (row.value === null) heads.delete(row.id);
      else heads.set(row.id, row.value);
    }
    done(heads, legacy);
  });
}

function collectBlob(work: RecordWork, hash: string, done: () => void) {
  const sides = work.table(projectRecordStores.sides);
  const visible = sides.getKey(members(guidanceStores.visible, hash));
  const pin = sides.getKey(members(guidanceStores.pin, hash));
  work.after([visible, pin], () => {
    if (visible.result === undefined && pin.result === undefined) sides.delete([guidanceStores.blob, hash]);
    done();
  });
}

export function writeGuidanceHead(work: RecordWork, id: string, hash: string | null, previous: string | undefined,
  legacy: boolean, done: () => void) {
  const sides = work.table(projectRecordStores.sides);
  if (hash !== null || legacy) putGuidanceRow(work, guidanceStores.head, id, hash);
  else sides.delete([guidanceStores.head, id]);
  if (hash !== null) putGuidanceRow(work, guidanceStores.visible, memberKey(hash, id), true);
  if (previous && previous !== hash) {
    sides.delete([guidanceStores.visible, memberKey(previous, id)]);
    return collectBlob(work, previous, done);
  }
  done();
}

export function writeGuidanceDraft(work: RecordWork, projectId: string, saved: GuidanceDraftRow | undefined,
  next: GuidanceDraftRow | undefined, done: () => void) {
  const sides = work.table(projectRecordStores.sides);
  const retained = new Set(next?.pinnedHashes);
  const dropped = (saved?.pinnedHashes ?? []).filter(hash => !retained.has(hash));
  if (next) {
    putGuidanceRow(work, guidanceStores.draft, projectId, next);
    for (const hash of retained) putGuidanceRow(work, guidanceStores.pin, memberKey(hash, projectId), true);
  } else sides.delete([guidanceStores.draft, projectId]);
  for (const hash of dropped) sides.delete([guidanceStores.pin, memberKey(hash, projectId)]);
  let pending = dropped.length;
  if (!pending) return done();
  for (const hash of dropped) collectBlob(work, hash, () => { if (--pending === 0) done(); });
}

export function deleteProjectGuidanceIdb(work: RecordWork, projectId: string, done: () => void) {
  readGuidanceRow<GuidanceDraftRow>(work, guidanceStores.draft, projectId, saved => {
    if (!saved) return done();
    checkedDraft(saved, projectId);
    writeGuidanceDraft(work, projectId, saved, undefined, done);
  });
}

export function checkPinQuota(work: RecordWork, done: () => void) {
  const sides = work.table(projectRecordStores.sides);
  const pins = sides.openKeyCursor(range(guidanceStores.pin));
  const hashes = new Set<string>();
  const add = (hash: string) => {
    if (!isHash(hash)) throw new Error("Invalid guidance pin hash.");
    hashes.add(hash);
    if (hashes.size > guidanceLimits.pinnedSkillVersions) throw new Error("已达到工程挂载版本上限，请先卸载不用的 Skill。");
  };
  work.after([pins], function nextLive() {
    const cursor = pins.result;
    if (!cursor) return readLegacyPinQuota(work, hashes, add, done);
    const key = cursor.primaryKey;
    if (!Array.isArray(key) || typeof key[1] !== "string" || key[1][64] !== "!") throw new Error("Invalid guidance pin key.");
    add(key[1].slice(0, 64));
    cursor.continue();
    work.after([pins], nextLive);
  });
}

function readLegacyPinQuota(work: RecordWork, hashes: ReadonlySet<string>, add: (hash: string) => void, done: () => void) {
  const pins = work.transaction.objectStore("guidanceDrafts").index("pinnedHashes").openKeyCursor();
  work.after([pins], function nextLegacy() {
    const cursor = pins.result;
    if (!cursor) return done();
    const hash = cursor.key, id = cursor.primaryKey;
    if (typeof hash !== "string" || typeof id !== "string") throw new Error("Invalid legacy guidance pin key.");
    const advance = () => { cursor.continue(); work.after([pins], nextLegacy); };
    if (hashes.has(hash)) return advance();
    const head = work.get<{ kind?: string }>(projectRecordStores.heads, id);
    const draft = work.table(projectRecordStores.sides).getKey([guidanceStores.draft, id]);
    const old = work.transaction.objectStore("projects").getKey(id);
    work.after([head, draft, old], () => {
      if (old.result !== undefined && head.result?.kind !== "tombstone" && draft.result === undefined) add(hash);
      advance();
    });
  });
}

export function readLiveSkill(work: RecordWork, hash: string, done: (skill: GuidanceSkill | undefined) => void) {
  readGuidanceRow<GuidanceSkill>(work, guidanceStores.blob, hash, value => done(value && checkedSkill(value, hash)));
}

export function retainLiveSkills(work: RecordWork, skills: readonly GuidanceSkill[], done: () => void) {
  let pending = skills.length;
  if (!pending) return done();
  for (const skill of skills) {
    readLiveSkill(work, skill.contentHash, existing => {
      if (!existing) work.table(projectRecordStores.sides).add({ store: guidanceStores.blob, id: skill.contentHash, value: skill });
      if (--pending === 0) done();
    });
  }
}

export type GuidanceNodes = Partial<Record<WorkflowInstanceId, GuidanceNodeDraft>>;
export type GuidanceState = { guidanceRevision: number; nodes: GuidanceNodes; library: GuidanceSkill[]; blobs: Record<string, GuidanceSkill> };
export type GuidanceDraft = Pick<GuidanceState, "guidanceRevision" | "nodes">;
export type GuidanceDraftRow = GuidanceDraft & { projectId: string; pinnedHashes: string[] };
export type SkillHead = Pick<GuidanceSkill, "skillId" | "contentHash">;
export type SkillInput = Omit<GuidanceSkill, "contentHash" | "skillId"> & { skillId?: string };
export type EmbeddedSkills = { current: GuidanceSkill[]; byHash: ReadonlyMap<string, GuidanceSkill> };
export const missingSkill = "找不到已挂载 Skill 的对应版本，请重新挂载后保存。";
export const guidanceConflict = "节点配置已在其它窗口更改，请重新载入后再保存。";
export const readOnlySkill = "内置 Skill 只读，无法修改或删除。";
export const guidancePins = (nodes: GuidanceNodes): GuidancePin[] => Object.values(nodes).flatMap(draft => draft?.skills ?? []);
export const pinnedUserHashes = (nodes: GuidanceNodes) => [...new Set(guidancePins(nodes)
  .filter(ref => !isBuiltinSkillId(ref.skillId)).map(ref => ref.contentHash))];

export async function embeddedSkills(): Promise<EmbeddedSkills> {
  const [builtins, historical] = await Promise.all([builtinGuidanceSkills(), historicalBuiltinGuidanceSkills()]);
  const current = builtins.map(({ defaultNodeTypes, ...skill }) => skill);
  return { current, byHash: new Map([...historical, ...current].map(skill => [skill.contentHash, skill])) };
}

export function checkBuiltinPin(pin: GuidancePin, embedded: EmbeddedSkills) {
  if (!isBuiltinSkillId(pin.skillId)) return;
  const skill = embedded.byHash.get(pin.contentHash);
  if (skill?.skillId !== pin.skillId || skill.name !== pin.name) throw new Error(missingSkill);
}

export function validateNodeDraft(input: unknown): asserts input is GuidanceNodeDraft {
  const fields = record(input, "node draft", ["additionalInstructions", "skills"]);
  if (typeof fields.additionalInstructions !== "string") throw new Error("节点配置字段无效。");
  entries(fields.skills, "node draft.skills", guidanceLimits.mountedSkills, (value, path) => {
    const pin = record(value, path, ["skillId", "contentHash", "name"]);
    readDigest(pin.contentHash, path);
    if (typeof pin.name !== "string" || typeof pin.skillId !== "string") throw new Error(missingSkill);
  });
}

export function validateGuidanceNodes(input: unknown): GuidanceNodes {
  const nodes = record(input, "node drafts", Object.keys(input as object));
  for (const [id, draft] of Object.entries(nodes)) {
    if (!isWorkflowInstance(id)) throw new Error("工作流节点无效。");
    validateNodeDraft(draft);
  }
  return nodes as GuidanceNodes;
}

export function checkedDraft(saved: GuidanceDraftRow | undefined, projectId: string): GuidanceDraft {
  if (saved === undefined) return { nodes: {}, guidanceRevision: 0 };
  const nodes = validateGuidanceNodes(saved.nodes);
  const hashes = pinnedUserHashes(nodes);
  if (saved.projectId !== projectId || !Number.isSafeInteger(saved.guidanceRevision) || saved.guidanceRevision < 1 ||
      !Array.isArray(saved.pinnedHashes) || hashes.length !== saved.pinnedHashes.length ||
      hashes.some(hash => !saved.pinnedHashes.includes(hash))) throw new Error("节点配置版本损坏。");
  return { nodes, guidanceRevision: saved.guidanceRevision };
}

const encoder = new TextEncoder();
export function checkedSkill(value: unknown, hash: string): GuidanceSkill {
  const skill = value as GuidanceSkill;
  validateGuidanceLibrary([skill]);
  const { content, description, name } = skill;
  if (skill.contentHash !== hash || sha256Hex(encoder.encode(JSON.stringify({ content, description, name }))) !== hash) {
    throw new Error("Skill 正文校验失败。");
  }
  return skill;
}

export function checkGuidanceState(state: GuidanceState, embedded: EmbeddedSkills) {
  if (!Number.isSafeInteger(state.guidanceRevision) || state.guidanceRevision < 0) throw new Error("节点配置版本损坏。");
  const nodes = validateGuidanceNodes(state.nodes);
  validateGuidanceLibrary(state.library.filter(skill => !isBuiltinSkillId(skill.skillId)));
  for (const [hash, blob] of Object.entries(state.blobs)) checkedSkill(blob, hash);
  for (const skill of state.library) {
    checkBuiltinPin(skill, embedded);
    checkedSkill(skill, skill.contentHash);
    if (!state.blobs[skill.contentHash]) throw new Error(missingSkill);
  }
  for (const [id, draft] of Object.entries(nodes)) {
    for (const pin of draft?.skills ?? []) checkBuiltinPin(pin, embedded);
    validateGuidance(assembleGuidance(id, draft, state.blobs));
  }
  return { ...state, nodes };
}

type Connection = Readonly<{ db: IDBDatabase; signal: AbortSignal }>;

let opening: Promise<Connection> | undefined;

/** Shared by all production Web library callers. The connection belongs to the runtime. */
export async function openProjectLiveIdbDatabase(): Promise<IDBDatabase> { return (await openProjectLiveIdbConnection()).db; }

export function openProjectLiveIdbConnection(): Promise<Connection> {
  if (opening) return opening;
  const pending = openProjectRecordsDatabase().then(db => {
    const lifetime = new AbortController();
    const close = () => {
      if (opening === pending) opening = undefined;
      lifetime.abort(new DOMException("The project database connection closed.", "AbortError"));
      db.close();
    };
    db.addEventListener("versionchange", close, { once: true });
    db.addEventListener("close", close, { once: true });
    return { db, signal: lifetime.signal };
  });
  opening = pending;
  void pending.catch(() => { if (opening === pending) opening = undefined; });
  return pending;
}
