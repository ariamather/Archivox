import type { OutputKind } from "./projectFiles";

const singleFileLimit = 16 * 1024 ** 2;
const retainedBytes = 64 * 1024 ** 2;
const retainedFiles = 128;
export const exportUpdates = "voxel-export-journal";

export type ExportRecord = {
  id: string;
  projectId: string;
  revision: number;
  name: string;
  created: number;
  scope?: string;
  warnings?: readonly string[];
  command?: string;
  file?: { kind: OutputKind; blob: Blob; created: number };
};
type ExportDetails = Omit<ExportRecord, "projectId" | "id" | "created" | "file">;

let database: Promise<IDBDatabase> | undefined;
function connect() {
  if (database) return database;
  database = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("archivox-2-exports", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      const store = db.createObjectStore("exports", { keyPath: "id" });
      store.createIndex("project", "projectId");
      db.createObjectStore("deleted-projects");
      store.createIndex("cached-file", "file.created");
    };
    request.onerror = () => { database = undefined; reject(request.error); };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); database = undefined; };
      resolve(db);
    };
  });
  return database;
}
export async function listExports(projectId: string): Promise<ExportRecord[]> {
  const db = await connect();
  return new Promise((resolve,reject) => {
    const request = db.transaction("exports").objectStore("exports").index("project").getAll(projectId);
    request.onsuccess = () => resolve((request.result as ExportRecord[]).sort(recentFirst));
    request.onerror = () => reject(request.error);
  });
}

function recentFirst(a: ExportRecord, b: ExportRecord) {
  return b.created - a.created || b.id.localeCompare(a.id);
}

function trimExportFiles(store: IDBObjectStore) {
  const request = store.index("cached-file").getAll();
  request.onsuccess = () => {
    let bytes = 0;
    let count = 0;
    for (const row of (request.result as ExportRecord[]).sort(recentFirst)) {
      if (!row.file) continue;
      if (count >= retainedFiles || bytes + row.file.blob.size > retainedBytes) {
        delete row.file;
        store.put(row);
      } else {
        bytes += row.file.blob.size;
        count++;
      }
    }
  };
}

async function writeExports(projectId: string, record?: ExportRecord) {
  const db = await connect();
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["exports", "deleted-projects"], "readwrite");
    const store = tx.objectStore("exports");
    const deleted = tx.objectStore("deleted-projects");
    const tombstone = deleted.getKey(projectId);
    if (!record) deleted.put(true, projectId);
    const current = store.index("project").getAll(projectId);
    current.onsuccess = () => {
      if (record && tombstone.result !== undefined) return;
      const existing = (current.result as ExportRecord[]).sort(recentFirst);
      for (const row of existing.slice(record ? 31 : 0)) store.delete(row.id);
      if (record) store.add(record);
      if (record?.file) trimExportFiles(store);
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("无法保存导出记录。"));
  });
}

export async function updateExports(projectId: string, details?: ExportDetails, artifact?: { kind: OutputKind; bytes: Uint8Array }) {
  const created = Date.now();
  const record = details && { ...details, projectId, id: crypto.randomUUID(), created };
  if (record && artifact && artifact.bytes.byteLength <= singleFileLimit) {
    const type = artifact.kind === "png" ? "image/png" : artifact.kind === "mp4" ? "video/mp4" : "application/octet-stream";
    try {
      const blob = new Blob([Uint8Array.from(artifact.bytes).buffer], { type });
      await writeExports(projectId, { ...record, file: { kind: artifact.kind, blob, created } });
    } catch {
      // The saved file is independent of the local cache and its quota.
      await writeExports(projectId, record);
    }
  } else await writeExports(projectId, record);
  if (typeof BroadcastChannel === "function") {
    const channel = new BroadcastChannel(exportUpdates);
    channel.postMessage({ projectId, deleted: !details });
    channel.close();
  }
}
