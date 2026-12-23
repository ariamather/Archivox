import type { FileReceipt } from "../../../packages/project-file/src/v6Project.ts";
import { MAX_V6_FILE_BYTES } from "../../../packages/project-file/src/v6Records.ts";
import type { OutputKind } from "./projectFiles";

const singleFileLimit = 16 * 1024 ** 2;
const retainedBytes = 64 * 1024 ** 2;
const retainedFiles = 128;
const projectEntries = 32;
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
  byteLength?: number;
  sha256?: string;
  reference?: Readonly<{ kind: "reselect" }>;
  file?: { kind: OutputKind; blob: Blob; created: number };
};
type ExportDetails = Pick<ExportRecord, "revision" | "name" | "scope" | "warnings" | "command">;
type StreamExportReceipt = Pick<FileReceipt, "byteLength" | "sha256" | "sourceRevision">;
type ExportArtifact = { kind: OutputKind; bytes: Uint8Array } | { receipt: StreamExportReceipt; cache?: { kind: OutputKind; blob: Blob } };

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
  return new Promise((resolve, reject) => {
    const index = db.transaction("exports").objectStore("exports").index("project");
    const request = readRecentProjectExports(index, projectId, projectEntries, resolve);
    request.onerror = () => reject(request.error);
  });
}

function recentFirst(a: ExportRecord, b: ExportRecord) {
  return b.created - a.created || b.id.localeCompare(a.id);
}

function readRecentProjectExports(index: IDBIndex, projectId: string, limit: number, done: (rows: ExportRecord[]) => void,
  discard?: (id: string) => void) {
  const rows: ExportRecord[] = [];
  const request = index.openCursor(projectId);
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) { done(rows); return; }
    rows.push(cursor.value as ExportRecord);
    rows.sort(recentFirst);
    if (rows.length > limit) {
      const removed = rows.pop()!;
      discard?.(removed.id);
    }
    cursor.continue();
  };
  return request;
}

function trimExportFiles(store: IDBObjectStore) {
  const request = store.index("cached-file").openCursor(null, "prev");
  let bytes = 0;
  let count = 0;
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) return;
    const row = cursor.value as ExportRecord;
    if (row.file) {
      if (count >= retainedFiles || bytes + row.file.blob.size > retainedBytes) {
        delete row.file;
        cursor.update(row);
      } else {
        bytes += row.file.blob.size;
        count++;
      }
    }
    cursor.continue();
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
    const index = store.index("project");
    const limit = record ? projectEntries - 1 : 0;
    readRecentProjectExports(index, projectId, limit, () => {
      if (record && tombstone.result !== undefined) return;
      if (record) store.add(record);
      if (record?.file) trimExportFiles(store);
    }, id => { if (!record || tombstone.result === undefined) store.delete(id); });
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("无法保存导出记录。"));
  });
}

function streamMetadata(receipt: StreamExportReceipt, revision: number): Pick<ExportRecord, "byteLength" | "sha256" | "reference"> {
  const { byteLength, sha256, sourceRevision } = receipt;
  if (typeof byteLength !== "bigint" || byteLength < 0n || byteLength > MAX_V6_FILE_BYTES ||
      typeof sha256 !== "string" || sha256.length !== 64 || !/^[0-9a-f]{64}$/u.test(sha256) ||
      !Number.isSafeInteger(revision) || revision < 0 || sourceRevision !== revision) {
    throw new TypeError("Invalid streamed export receipt");
  }
  return { byteLength: Number(byteLength), sha256, reference: { kind: "reselect" } };
}

export async function updateExports(projectId: string, details?: ExportDetails, artifact?: ExportArtifact) {
  const created = Date.now();
  const record = details && {
    name: details.name, revision: details.revision, scope: details.scope, warnings: details.warnings, command: details.command,
    projectId, id: crypto.randomUUID(), created,
  };
  if (record && artifact && "receipt" in artifact) {
    const entry = { ...record, ...streamMetadata(artifact.receipt, record.revision) };
    if (artifact.cache && artifact.cache.blob.size === entry.byteLength && artifact.cache.blob.size <= singleFileLimit) {
      try { await writeExports(projectId, { ...entry, file: { ...artifact.cache, created } }); }
      catch { await writeExports(projectId, entry); }
    } else await writeExports(projectId, entry);
  } else if (record && artifact && "bytes" in artifact && artifact.bytes.byteLength <= singleFileLimit) {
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
