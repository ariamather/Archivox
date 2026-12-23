import { agentDatabase, agentInboxStore, agentRequestStore } from "./agentNotes.ts";
import type { BuildRequestSummary } from "./buildRequests.ts";

export const activeBuildRequestLimit = 16;

type InboxCardBase = { id: string; created: number };
export type InboxCard = InboxCardBase & (
  | { kind: "update"; text: string; next: string[] }
  | { kind: "publish"; name: string; reason?: string; revision: number }
);
export type InboxState = {
  projectId: string;
  version: number;
  live: boolean;
  finished: boolean;
  cards: InboxCard[];
  offeredRevision?: number;
};

export function emptyInbox(projectId: string, live = false): InboxState {
  return { projectId, version: 0, live, finished: false, cards: [] };
}

export function pendingBuildRequestIndex(tx: IDBTransaction, projectId: string) {
  return {
    index: tx.objectStore(agentRequestStore).index("project-pending"),
    range: IDBKeyRange.bound([projectId, 1, 0], [projectId, 1, Number.MAX_SAFE_INTEGER, "\uffff"]),
  };
}

type InboxWrite<T> = { tx: IDBTransaction; state: InboxState; finish: (result: T) => void; reject: (reason: string) => void;
  verifyCurrent: () => boolean };

export async function writeInbox<T>(projectId: string, stores: string[], write: (task: InboxWrite<T>) => void,
  verify?: () => void): Promise<T> {
  const db = await agentDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([...new Set([agentInboxStore, "deleted-projects", agentRequestStore, ...stores])], "readwrite", { durability: "strict" });
    let result: T;
    let failure: unknown;
    function abort(reason: unknown) { failure = reason; tx.abort(); }
    function verifyCurrent() {
      try { verify?.(); return true; }
      catch (error) { abort(error); return false; }
    }
    const fail = (message: string) => abort(new Error(message));
    const deleted = tx.objectStore("deleted-projects").getKey(projectId);
    deleted.onsuccess = () => {
      if (deleted.result !== undefined) return fail("协作所属工程已删除。");
      const read = tx.objectStore(agentInboxStore).get(projectId);
      read.onsuccess = () => {
        const apply = (state: InboxState) => write({ tx, state, finish: value => { result = value; }, reject: fail, verifyCurrent });
        if (read.result) { apply(read.result as InboxState); return; }
        const { index, range } = pendingBuildRequestIndex(tx, projectId);
        const count = index.count(range);
        count.onsuccess = () => apply(emptyInbox(projectId, count.result > 0));
      };
    };
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(failure ?? tx.error ?? new Error("无法保存协作状态。"));
  });
}

export function appendInboxCard(projectId: string, card: InboxCard, verify: () => void) {
  return writeInbox<boolean>(projectId, [], ({ tx, state, finish, verifyCurrent }) => {
    if (!verifyCurrent()) return;
    if (card.kind === "publish" && state.offeredRevision === card.revision) {
      finish(false);
      return;
    }
    const cards = [...state.cards, card].slice(-40);
    tx.objectStore(agentInboxStore).put({ ...state, cards, ...(card.kind === "publish" ? { offeredRevision: card.revision } : {}) });
    finish(true);
  }, verify);
}

export function acknowledgeInboxRequests(projectId: string, ids: readonly string[]) {
  if (!ids.length) return Promise.resolve();
  return writeInbox<void>(projectId, [agentRequestStore], ({ tx, finish }) => {
    const requests = tx.objectStore(agentRequestStore);
    const readAt = Date.now();
    for (const id of ids) {
      const read = requests.get(id);
      read.onsuccess = () => {
        const row = read.result as BuildRequestSummary | undefined;
        if (row?.projectId === projectId && row.pending === 1 && !row.readAt) requests.put({ ...row, readAt });
      };
    }
    finish();
  });
}

export function completeInboxRequests(projectId: string, ids: readonly string[], version: number, verify: () => void) {
  return writeInbox<BuildRequestSummary[]>(projectId, [agentRequestStore], ({ tx, state, finish, reject, verifyCurrent }) => {
    if (state.finished || state.version !== version) return reject("协作上下文已更改，请重新读取。");
    const requests = tx.objectStore(agentRequestStore);
    const rows: BuildRequestSummary[] = [];
    for (const id of ids) {
      const read = requests.get(id);
      read.onsuccess = () => {
        const row = read.result as BuildRequestSummary | undefined;
        if (row?.projectId !== projectId || row.pending !== 1) return reject("请求不存在或已结束，请重新读取协作上下文。");
        rows.push(row);
        if (rows.length !== ids.length) return;
        if (!verifyCurrent()) return;
        const now = Date.now();
        const completed = rows.map(row => ({ ...row, pending: 0 as const, readAt: row.readAt ?? now, completedAt: now }));
        for (const item of completed) requests.put(item);
        tx.objectStore(agentInboxStore).put({ ...state, live: true, version: state.version + 1 });
        finish(completed);
      };
    }
  }, verify);
}

export function finishInbox(projectId: string) {
  return writeInbox<{ inbox: InboxState; cancelled: BuildRequestSummary[] }>(projectId, [agentRequestStore], ({ tx, state, finish }) => {
    const { index, range } = pendingBuildRequestIndex(tx, projectId);
    const read = index.getAll(range);
    read.onsuccess = () => {
      const cancelledAt = Date.now();
      const cancelled: BuildRequestSummary[] = [];
      for (const request of read.result as BuildRequestSummary[]) {
        if (!request.readAt) {
          const row = { ...request, pending: 0 as const, cancelledAt };
          tx.objectStore(agentRequestStore).put(row);
          cancelled.push(row);
        }
      }
      const next = { ...state, live: false, finished: true, version: state.version + 1 };
      tx.objectStore(agentInboxStore).put(next);
      finish({ inbox: next, cancelled });
    };
  });
}
