import type { StoredWorkflowRun } from "./workflowRunState.ts";

export const versionIndex = "byProjectVersion";
export const guardIndex = "byReplayGuard";

export function versionCursor(table: IDBObjectStore, id: string) {
  return table.index(versionIndex).openKeyCursor(IDBKeyRange.bound([id, -Infinity], [id, Infinity]));
}

export function createWorkflowIndexes(runs: IDBObjectStore) {
  runs.createIndex(versionIndex, ["id", "run.runVersion"]);
  runs.createIndex(guardIndex, ["id", "run.runVersion", "run.runId", "archiveKey"]);
}

export function indexWorkflowRow(store: string, value: unknown) {
  if (store !== "workflowRuns") return value;
  const row = value as StoredWorkflowRun;
  return { ...row, archiveKey: Number(row.archived === true) };
}

export const workflowStores = ["workflowRuns", "workflowReceipts", "workflowArchives"] as const;
export const skillStores = ["skillHeads", "skillBlobs", "guidanceDrafts"] as const;
export const PROJECT_DATABASE_NAME = "archivox-2-projects";

const creationStore = "projectCreationReceipts";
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

export function upgradeProjectStores(request: IDBOpenDBRequest, oldVersion: number) {
  if (oldVersion < 1) createInitialStores(request.result);
  if (oldVersion < 2) {
    createWorkflowIndexes(request.transaction!.objectStore("workflowRuns"));
  }
}

export function openStudioDatabase(name: string, version: number, upgrade: typeof upgradeProjectStores): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, version);
    let blocked = false;
    request.onupgradeneeded = ({ oldVersion }) => upgrade(request, oldVersion);
    request.onblocked = () => {
      blocked = true;
      reject(new Error("Project database upgrade blocked by another connection."));
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      if (blocked) db.close();
      else resolve(db);
    };
  });
}

export function openProjectDatabase(): Promise<IDBDatabase> {
  if (opening) return opening;
  const forget = () => { if (opening === pending) opening = undefined; };
  const pending = openStudioDatabase(PROJECT_DATABASE_NAME, 2, upgradeProjectStores).then(db => {
    db.addEventListener("versionchange", forget, { once: true });
    db.addEventListener("close", forget, { once: true });
    return db;
  });
  opening = pending;
  void pending.catch(forget);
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
  return projectDatabaseTransaction(await openProjectDatabase(), stores, mode, start);
}

export function projectDatabaseTransaction<T>(
  db: IDBDatabase, stores: string | string[], mode: IDBTransactionMode,
  start: (work: IdBWork, done: (result: T) => void) => void,
): Promise<T> {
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
