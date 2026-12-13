export type MarkedBlock = { x: number; y: number; z: number; state: string };
export type AgentNote = {
  id: string;
  projectId: string;
  created: number;
  text: string;
  block?: MarkedBlock;
  photo?: File;
};
export const agentNoteUpdates = "voxel-agent-notes";
export const agentRequestUpdates = "voxel-agent-build-requests";
export const agentRequestStore = "build-requests";
export const agentRequestScopeStore = "build-request-scopes";
export const agentRequestMediaStore = "build-request-media";
export const agentInboxStore = "build-inboxes";

let connection: Promise<IDBDatabase> | undefined;

export function agentDatabase() {
  connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("archivox-2-agent", 1);
    let blocked = false;
    open.onupgradeneeded = () => {
      const db = open.result;
      db.createObjectStore("notes", { keyPath: "id" }).createIndex("project", "projectId");
      db.createObjectStore("deleted-projects");
      const requests = db.createObjectStore(agentRequestStore, { keyPath: "id" });
      requests.createIndex("project-created", ["projectId", "created", "id"]);
      requests.createIndex("project-pending", ["projectId", "pending", "created", "id"]);
      db.createObjectStore(agentRequestScopeStore, { keyPath: "id" });
      db.createObjectStore(agentRequestMediaStore, { keyPath: "id" });
      db.createObjectStore(agentInboxStore, { keyPath: "projectId" });
    };
    open.onsuccess = () => {
      const db = open.result;
      if (blocked) {
        db.close();
        return;
      }
      db.onversionchange = () => { db.close(); connection = undefined; };
      db.onclose = () => { connection = undefined; };
      resolve(db);
    };
    open.onblocked = () => { blocked = true; reject(new Error("请关闭其他工作台窗口后重试。")); };
    open.onerror = () => reject(open.error);
  }).catch((error) => { connection = undefined; throw error; });
  return connection;
}

export async function readAgentNotes(projectId: string): Promise<AgentNote[]> {
  const db = await agentDatabase();
  return new Promise((resolve, reject) => {
    const read = db.transaction("notes").objectStore("notes").index("project").getAll(projectId);
    read.onsuccess = () => resolve((read.result as AgentNote[]).sort((a, b) => a.created - b.created || a.id.localeCompare(b.id)));
    read.onerror = () => reject(read.error);
  });
}

export async function addAgentNote(note: AgentNote) {
  const db = await agentDatabase();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(["notes", "deleted-projects"], "readwrite");
    const deleted = transaction.objectStore("deleted-projects").getKey(note.projectId);
    deleted.onsuccess = () => {
      if (deleted.result !== undefined) {
        reject(new Error("任务所属工程已删除。"));
        transaction.abort();
      } else transaction.objectStore("notes").add(note);
    };
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("任务保存失败"));
  });
}

export async function removeAgentNotes(projectId: string) {
  const db = await agentDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["notes", "deleted-projects", agentRequestStore, agentRequestScopeStore, agentRequestMediaStore, agentInboxStore], "readwrite");
    tx.objectStore("deleted-projects").put(true, projectId);
    const notes = tx.objectStore("notes");
    const keys = notes.index("project").openKeyCursor(IDBKeyRange.only(projectId));
    keys.onsuccess = () => {
      const cursor = keys.result;
      if (cursor) { notes.delete(cursor.primaryKey); cursor.continue(); }
    };
    const requests = tx.objectStore(agentRequestStore);
    const scopes = tx.objectStore(agentRequestScopeStore);
    const media = tx.objectStore(agentRequestMediaStore);
    tx.objectStore(agentInboxStore).delete(projectId);
    const requestKeys = requests.index("project-created").openKeyCursor(agentRequestProjectRange(projectId));
    requestKeys.onsuccess = () => {
      const cursor = requestKeys.result;
      if (!cursor) return;
      requests.delete(cursor.primaryKey);
      scopes.delete(cursor.primaryKey);
      media.delete(cursor.primaryKey);
      cursor.continue();
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("清理工程任务失败"));
  });
  try { sessionStorage.removeItem("voxel:agent-draft:" + projectId); } catch { /* Saved notes have already been removed. */ }
  announceAgentUpdate(agentNoteUpdates, projectId);
  announceAgentUpdate(agentRequestUpdates, projectId);
}

export function agentRequestProjectRange(projectId: string, before?: { created: number; id: string }) {
  const end = before ? [projectId, before.created, before.id] : [projectId, Number.MAX_SAFE_INTEGER, "\uffff"];
  return IDBKeyRange.bound([projectId, 0], end, false, before !== undefined);
}

export function announceAgentUpdate(name: string, projectId: string) {
  if (typeof BroadcastChannel !== "function") return;
  try {
    const channel = new BroadcastChannel(name);
    try { channel.postMessage(projectId); } finally { channel.close(); }
  } catch { /* The committed data remains available on reload. */ }
}
