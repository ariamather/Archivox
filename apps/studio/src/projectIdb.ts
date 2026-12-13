export { readWorkflowReadStampIdb, readGuardedReceiptIdb, type WorkflowReadStamp } from "./projectWorkflowStamp.ts";
import { receiptContext } from "./projectReplayGuard.ts";
import { commitRunGuard, indexedSideVersions, withIndexedRunGuard } from "./projectIndexedRun.ts";
import { readPersistenceLookup, type PersistenceLookup } from "./projectPersistenceLookup.ts";
import { prepareCursorMove, rememberCommittedAppend, rememberCursorPath } from "./projectIdbNavigation.ts";
import { createWorkflowIndexes } from "./projectWorkflowStamp.ts";
import { prepareSideRows } from "./projectPersistenceRows.ts";
import type { PersistenceTrace } from "./project/sessionPerformance.ts";
import {
  assertProjectHead, decodeProjectCommit, prepareCommitPlanner, hashProjectCommit,
  projectCommitEarlyResult, projectCommitReadSet, projectPath, projectReceiptId,
  isProjectCreationOpId, replayProjectCreation,
  type ProjectBase, type ProjectCommitReceipt, type ProjectCommitResult,
  type ProjectCreationKey, type ProjectCreationReceipt,
  type ProjectEdit, type ProjectHead, type ProjectHistoryQuery, type ProjectHistoryRead,
  type ProjectPayload, type ProjectRefs,
} from "./projectPersistenceProtocol.ts";
import { attachmentFields, attachmentKinds, collectProjectGarbageIdb, historyStores, projectCollectionStores } from "./projectGcIdb.ts";

export const workflowStores = ["workflowRuns", "workflowReceipts", "workflowArchives"] as const;
export const projectOwnedStores = ["agentReceipts", ...workflowStores, "workflowViews"] as const;
export const skillStores = ["skillHeads", "skillBlobs", "guidanceDrafts"] as const;

const commitStores = [...historyStores, "projectPayloads", "projectCommitReceipts"];
const creationStore = "projectCreationReceipts";
export type ProjectMaintenance = { kind: "collect" };
export type ProjectMaintenanceResult = { status: "collected" };

let opening: Promise<IDBDatabase> | undefined;

function createInitialStores(db: IDBDatabase) {
  db.createObjectStore("projects", { keyPath: "id" });
  db.createObjectStore("agentReceipts", { keyPath: "id" }).createIndex("projectId", "receipt.projectId");
  for (const store of workflowStores) db.createObjectStore(store, { keyPath: "id" }).createIndex("projectId", "run.projectId");
  db.createObjectStore("workflowViews", { keyPath: "id" }).createIndex("projectId", "projectId");
  db.createObjectStore("projectBases", { keyPath: "baseId" });
  db.createObjectStore("projectEdits", { keyPath: "nodeId" }).createIndex("baseId", "baseId");
  db.createObjectStore("projectPayloads", { keyPath: "id" });
  db.createObjectStore("projectCommitReceipts", { keyPath: "id" });
  db.createObjectStore(creationStore, { keyPath: "opId" });
  const [heads, blobs, drafts] = skillStores;
  db.createObjectStore(heads, { keyPath: "skillId" }).createIndex("contentHash", "contentHash");
  db.createObjectStore(blobs, { keyPath: "contentHash" });
  db.createObjectStore(drafts, { keyPath: "projectId" })
    .createIndex("pinnedHashes", "pinnedHashes", { multiEntry: true });
}

function upgradeProjectStores(request: IDBOpenDBRequest, oldVersion: number) {
  if (oldVersion < 1) createInitialStores(request.result);
  if (oldVersion < 2) {
    createWorkflowIndexes(request.transaction!.objectStore("workflowRuns"));
  }
}

export function openProjectDatabase(): Promise<IDBDatabase> {
  if (opening) return opening;
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("archivox-2-projects", 2);
    let blocked = false;
    request.onupgradeneeded = ({ oldVersion }) => upgradeProjectStores(request, oldVersion);
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) {
        db.close();
        return;
      }
      const close = () => {
        db.close();
        if (opening === pending) opening = undefined;
      };
      db.onversionchange = close;
      db.onclose = close;
      resolve(db);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(new Error("请关闭其他工作台窗口后重试。"));
    };
  });
  opening = pending;
  void pending.catch(() => {
    if (opening === pending) opening = undefined;
  });
  return pending;
}

export type IdBWork = {
  transaction: IDBTransaction;
  after(requests: readonly (IDBRequest | undefined)[], callback: () => void): void;
};

/** Queue dependent requests from success handlers while the transaction is active. */
export async function projectIdbTransaction<T>(
  stores: string | string[], mode: IDBTransactionMode,
  start: (work: IdBWork, done: (result: T) => void) => void,
): Promise<T> {
  const db = await openProjectDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(stores, mode, mode === "readwrite" ? { durability: "strict" } : undefined);
    let completed: { value: T } | undefined;
    let failure: { error: unknown } | undefined;
    function run(callback: () => void) {
      try {
        callback();
      } catch (error) {
        failure = { error };
        try { transaction.abort(); } catch { reject(error); }
      }
    }
    transaction.onabort = () => reject(failure ? failure.error : transaction.error ?? new Error("工程库事务已中止。"));
    transaction.oncomplete = () => {
      if (completed) resolve(completed.value);
      else reject(new Error("工程库事务未生成结果。"));
    };
    const work: IdBWork = {
      transaction,
      after(optionalRequests, callback) {
        const requests = optionalRequests.filter(request => request !== undefined);
        let remaining = requests.length;
        if (remaining === 0) callback();
        else for (const request of requests) request.onsuccess = () => {
          if (--remaining === 0) run(callback);
        };
      },
    };
    run(() => start(work, value => { completed = { value }; }));
  });
}

export function storedProjectHead(value: unknown) {
  if (value === undefined) return;
  assertProjectHead(value);
  return value;
}

export function deleteProjectIdbRows(work: IdBWork, store: string, projectId: string, retained?: ReadonlySet<string>) {
  const table = work.transaction.objectStore(store);
  const request = table.index("projectId").openKeyCursor(projectId);
  work.after([request], function next() {
    const cursor = request.result;
    if (!cursor) return;
    if (!retained?.has(cursor.primaryKey as string)) table.delete(cursor.primaryKey);
    cursor.continue();
    work.after([request], next);
  });
}

export function collectUnreferencedSkillBlobsIdb(work: IdBWork, candidates: Iterable<string>) {
  const [heads, blobs, drafts] = skillStores.map(store => work.transaction.objectStore(store));
  const visible = heads.index("contentHash");
  const pinned = drafts.index("pinnedHashes");
  for (const hash of new Set(candidates)) {
    const head = visible.getKey(hash);
    const draft = pinned.getKey(hash);
    work.after([head, draft], () => {
      if (head.result === undefined && draft.result === undefined) blobs.delete(hash);
    });
  }
}

export function deleteProjectGuidanceIdb(work: IdBWork, projectId: string) {
  const drafts = work.transaction.objectStore(skillStores[2]);
  const saved: IDBRequest<{ pinnedHashes: string[] } | undefined> = drafts.get(projectId);
  work.after([saved], () => {
    if (!saved.result) return;
    drafts.delete(projectId);
    collectUnreferencedSkillBlobsIdb(work, saved.result.pinnedHashes);
  });
}

export function maintainProjectsIdb(request: ProjectMaintenance): Promise<ProjectMaintenanceResult> {
  if (request.kind !== "collect") throw new Error("Invalid project maintenance request.");
  return projectIdbTransaction(projectCollectionStores, "readwrite", (work, done) =>
    collectProjectGarbageIdb(work, () => done({ status: "collected" })));
}

function referencedPayload(row: ProjectPayload | undefined, id: string, kind: ProjectPayload["kind"]): ProjectPayload {
  if (!row || row.id !== id || row.kind !== kind) throw new Error(`工程附件记录损坏：${id}`);
  return row;
}

function readAttachments(work: IdBWork, head: ProjectHead, refs: readonly (keyof ProjectRefs)[], done: (payloads: ProjectPayload[]) => void) {
  const table = work.transaction.objectStore("projectPayloads");
  const reads: { id: string; kind: ProjectPayload["kind"]; request: IDBRequest<ProjectPayload | undefined> }[] = [];
  for (const ref of new Set(refs)) {
    if (!Object.prototype.hasOwnProperty.call(attachmentKinds, ref)) throw new Error("工程附件引用无效。");
    const id = head[ref];
    if (id == null) continue;
    reads.push({ id, kind: attachmentKinds[ref], request: table.get(id) });
  }
  work.after(reads.map(({ request }) => request), () => {
    const payloads = reads.map(({ id, kind, request }) => referencedPayload(request.result, id, kind));
    const assets = new Map<string, IDBRequest<ProjectPayload | undefined>>();
    for (const payload of payloads) if (payload.kind === "assets") {
      if (!Array.isArray(payload.value)) throw new Error(`工程素材清单损坏：${payload.id}`);
      for (const id of payload.value) if (!assets.has(id)) assets.set(id, table.get(id));
    }
    work.after([...assets.values()], () => {
      const ordered = new Map<string, ProjectPayload>();
      for (const payload of payloads) {
        ordered.set(payload.id, payload);
        if (payload.kind === "assets") for (const id of payload.value) {
          ordered.set(id, referencedPayload(assets.get(id)?.result, id, "asset"));
        }
      }
      done([...ordered.values()]);
    });
  });
}

export function readProjectHistoryIdb({ projectHistory, attachmentRefs = [] }: ProjectHistoryQuery): Promise<ProjectHistoryRead> {
  const stores = attachmentRefs.length ? [...historyStores, "projectPayloads"] : historyStores;
  return projectIdbTransaction(stores, "readonly", (work, done) => {
    const { transaction } = work;
    const project = transaction.objectStore("projects").get(projectHistory);
    work.after([project], () => {
      const head = storedProjectHead(project.result);
      if (!head) return done(null);
      const base: IDBRequest<ProjectBase | undefined> = transaction.objectStore("projectBases").get(head.baseId);
      const edits: IDBRequest<ProjectEdit[]> = transaction.objectStore("projectEdits").index("baseId").getAll(head.baseId);
      work.after([base, edits], () => {
        if (!base.result || base.result.baseId !== head.baseId) throw new Error(`工程基线记录损坏：${head.baseId}`);
        rememberCursorPath(head, projectPath(head, edits.result));
        const history = { head, base: base.result, edits: edits.result };
        if (attachmentRefs.length) readAttachments(work, head, attachmentRefs, payloads => done({ ...history, payloads }));
        else done(history);
      });
    });
  });
}

export function listProjectAssetsIdb<Asset>(
  projectId: string, projectAssets: (payloads: ProjectPayload[]) => Asset[],
): Promise<Asset[]> {
  return projectIdbTransaction(["projects", "projectPayloads"], "readonly", (work, done) => {
    const { transaction } = work;
    const project = transaction.objectStore("projects").get(projectId);
    work.after([project], () => {
      const head = storedProjectHead(project.result);
      if (!head) return done([]);
      readAttachments(work, head, ["assetsId"], payloads => done(projectAssets(payloads)));
    });
  });
}

export function readProjectCreationIdb(opId: string): Promise<ProjectCreationReceipt | undefined> {
  return projectIdbTransaction(creationStore, "readonly", (work, done) => {
    const receipt = work.transaction.objectStore(creationStore).get(opId);
    work.after([receipt], () => done(receipt.result));
  });
}

export async function commitProjectIdb(
  encoded: string, creation?: ProjectCreationKey, trace?: PersistenceTrace, lookup: PersistenceLookup = readPersistenceLookup,
): Promise<ProjectCommitResult> {
  const start = performance.now();
  let request;
  try {
    request = decodeProjectCommit(encoded);
  } catch (error) {
    return { status: "invalid", message: error instanceof Error ? error.message : String(error) };
  }
  if (creation && (request.mutation.kind !== "create" ||
      !isProjectCreationOpId(creation.opId) || !/^[a-f0-9]{64}$/.test(creation.requestDigest))) {
    return { status: "invalid", message: "Invalid project creation key." };
  }
  const planCommit = prepareCommitPlanner(request);
  const applySideRows = prepareSideRows(request.writes);
  trace?.("validate", request, start, encoded.length);
  const hashStart = performance.now();
  const { digest, bytes } = await hashProjectCommit(encoded);
  trace?.("hash", request, hashStart, encoded.length, bytes);
  const stores = new Set(commitStores);
  if (creation) stores.add(creationStore);
  for (const { store } of request.checks ?? []) stores.add(store);
  if (request.expectedWorkflow !== undefined) stores.add("workflowRuns");
  if (stores.has("workflowRuns")) stores.add("workflowViews");
  if (request.mutation.kind === "delete") {
    for (const store of [...projectOwnedStores, ...skillStores]) stores.add(store);
  }
  const mayReleasePayload = (request.mutation.kind === "update" || request.mutation.kind === "append") && request.mutation.refs;
  const navigate = await prepareCursorMove(request, (head, target) => lookup({ kind: "cursor", head, target }));
  const wait = performance.now();
  let txStart = wait;
  const result = await withIndexedRunGuard(legacy => projectIdbTransaction<ProjectCommitResult>([...stores], "readwrite", (work, done) => {
    const { transaction } = work;
    const projects = transaction.objectStore("projects");
    const receipts = transaction.objectStore("projectCommitReceipts");
    const project = projects.get(request.projectId);
    project.addEventListener("success", () => {
      txStart = performance.now();
      trace?.("txStart", request, wait);
    }, { once: true });
    const savedReceipt: IDBRequest<ProjectCommitReceipt | undefined> = receipts.get(projectReceiptId(request.projectId, request.opId));
    const active = commitRunGuard(transaction, request, legacy);
    const creationReceipts = creation ? transaction.objectStore(creationStore) : undefined;
    const savedCreation: IDBRequest<ProjectCreationReceipt | undefined> | undefined = creation &&
      creationReceipts?.get(creation.opId);
    work.after([project, savedReceipt, savedCreation, ...active.requests], () => {
      if (creation && savedCreation?.result) return done(replayProjectCreation(creation, savedCreation.result));
      const context = receiptContext(project.result, savedReceipt.result, active.value());
      const { current } = context;
      const early = projectCommitEarlyResult(request, digest, context);
      if (early) return done(early);

      const read = projectCommitReadSet(request, current);
      const bases = transaction.objectStore("projectBases");
      const edits = transaction.objectStore("projectEdits");
      const payloads = transaction.objectStore("projectPayloads");
      const points = (table: IDBObjectStore, keys: readonly string[]) => keys.map(id => ({ id, request: table.getKey(id) }));
      const projectKeys = points(projects, read.projectIds);
      const baseKeys = points(bases, read.baseIds);
      const nodeKeys = points(edits, read.nodeIds);
      const payloadRows = read.payloadIds.map(id => ({ id, request: payloads.get(id) as IDBRequest<ProjectPayload | undefined> }));
      const sideVersions = indexedSideVersions(transaction, read.checks);
      const previousRef = current?.referenceAssetsId;
      const oldReferences: IDBRequest<ProjectPayload | undefined> | undefined = previousRef &&
        request.mutation.kind === "update" && request.mutation.refs?.referenceAssetsId !== undefined
        ? payloads.get(previousRef) : undefined;
      const reads = [...projectKeys, ...baseKeys, ...nodeKeys, ...payloadRows].map(({ request }) => request);
      work.after([...reads, ...sideVersions.requests, oldReferences], () => {
        const existing = (keys: typeof projectKeys) => new Set(keys.filter(({ request }) => request.result !== undefined).map(({ id }) => id));
        const payloadKinds = new Map<string, ProjectPayload["kind"]>();
        for (const { id, request } of payloadRows) if (request.result) payloadKinds.set(id, request.result.kind);
        const plan = planCommit(digest, {
          ...context, projectIds: existing(projectKeys), baseIds: existing(baseKeys), nodeIds: existing(nodeKeys),
          payloadKinds, sideVersions: sideVersions.value(), navigate,
          previousReferences: oldReferences?.result?.kind === "referenceAssets" ? oldReferences.result.value : undefined,
        });
        if ("projects" in plan) {
          for (const row of plan.bases) bases.add(row);
          for (const row of plan.edits) edits.add(row);
          for (const row of plan.payloads) payloads.add(row);
          for (const { id, value } of plan.projects) {
            if (value === null) {
              projects.delete(id);
              for (const store of projectOwnedStores) deleteProjectIdbRows(work, store, id);
              deleteProjectGuidanceIdb(work, id);
            } else if (id !== request.projectId || current === null) projects.add(value);
            else projects.put(value);
          }
          applySideRows(work);
          receipts.add(plan.result.receipt);
          if (creation && creationReceipts) creationReceipts.add({ ...creation, receipt: plan.result.receipt });
          const next = plan.projects.find(({ id }) => id === request.projectId)?.value;
          if (next === null || mayReleasePayload && next && current &&
              attachmentFields.some(key => current[key] != null && next[key] !== current[key])) {
            collectProjectGarbageIdb(work, () => done(plan.result));
            return;
          }
        }
        done(plan.result);
      });
    });
  }), () => lookup({ kind: "run", id: request.projectId }));
  rememberCommittedAppend(request, result);
  trace?.("txComplete", request, txStart);
  return result;
}
