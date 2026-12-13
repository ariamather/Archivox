import type { StoredSourceFormat } from "../../../packages/project-file/src/sourceFormat.ts";
import { blueprintImportFormats, type BlueprintExportFormat, type BlueprintImportFormat } from "../../../packages/schematic/src/exchange.ts";
import type { SceneBlock } from "../../../packages/core/src/index";
import type { SchematicDocument } from "../../../packages/schematic/src/index";
import { MAX_PROJECT_FILE_BYTES } from "../../../packages/project-file/src/archive.ts";
import type { PortableProject } from "../../../packages/project-file/src/index.ts";
import { ProjectHistoryBudgetError, type ProjectHistoryBudgetItem } from "../../../packages/project-file/src/historyExport.ts";
import type { FileTask, FileReply } from "./projectFileWorker";
import { MAX_SCHEMATIC_FILE_BYTES } from "../../../packages/schematic/src/index.ts";
import { fromBase64, getNativeBridge, toBase64 } from "./nativeBridge.ts";

export type { ProjectHistoryBudgetItem } from "../../../packages/project-file/src/historyExport.ts";

export type FileKind = BlueprintImportFormat | "voxelproj";
export type OutputKind = BlueprintExportFormat | "voxelproj" | "png" | "mp4" | "csv" | "zip";
export type StudioFile = { kind: FileKind; name: string; bytes: Uint8Array };

function fileKind(name: string): FileKind {
  if (/\.voxelproj$/i.test(name)) return "voxelproj";
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  const kind = blueprintImportFormats.find(format => format === extension);
  if (kind) return kind;
  throw new Error("请选择支持的建筑蓝图或工程包。");
}

function limitFor(kind: FileKind): number {
  return kind === "voxelproj" ? MAX_PROJECT_FILE_BYTES : MAX_SCHEMATIC_FILE_BYTES;
}

export async function readBrowserFile(file: File): Promise<StudioFile> {
  const kind = fileKind(file.name);
  const limit = limitFor(kind);
  if (file.size > limit) throw new Error(`此类文件上限为 ${limit / 2 ** 20} MiB。`);
  return { name: file.name, kind, bytes: new Uint8Array(await file.arrayBuffer()) };
}

export async function pickDesktopFile(): Promise<StudioFile | null> {
  const bridge = getNativeBridge();
  if (!bridge) throw new Error("桌面文件对话框不可用。");
  const result = await bridge.invoke<{ name: string; base64: string } | null>("voxel_open_file", { kind: "either" });
  if (!result) return null;
  const kind = fileKind(result.name);
  if (result.base64.length > Math.ceil(limitFor(kind) / 3) * 4) throw new Error("文件超过导入上限。");
  return { kind, name: result.name, bytes: fromBase64(result.base64) };
}

export function studioFileName(kind: OutputKind | StoredSourceFormat, title: string) {
  const base = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/, "") || "建筑";
  return `${base}.${kind}`;
}

export type FileSaveBoundary = { prepare: () => Promise<void>; begin: () => void };
const fileSaveBoundaries = new WeakMap<Uint8Array, FileSaveBoundary>();

/** Keep the operation guard attached through the existing project export-record writer. */
export async function withFileSaveBoundary(bytes: Uint8Array, boundary: FileSaveBoundary, save: () => Promise<boolean>) {
  fileSaveBoundaries.set(bytes, boundary);
  try { return await save(); }
  finally { fileSaveBoundaries.delete(bytes); }
}

function invokeFileSave<T>(bytes: Uint8Array, invoke: () => T): T | Promise<T> {
  const boundary = fileSaveBoundaries.get(bytes);
  if (!boundary) return invoke();
  return boundary.prepare().then(() => {
    boundary.begin();
    return invoke();
  });
}

export async function saveStudioFile(kind: OutputKind | StoredSourceFormat, title: string, bytes: Uint8Array): Promise<boolean> {
  const limit = kind === "mp4" || kind === "voxelproj" || kind === "zip" ? MAX_PROJECT_FILE_BYTES : MAX_SCHEMATIC_FILE_BYTES;
  if (bytes.byteLength > limit) throw new Error(`.${kind} 导出文件超过 ${limit / 2 ** 20} MiB。`);
  const name = studioFileName(kind, title);
  const bridge = getNativeBridge();
  if (bridge) {
    const payload = { kind, suggestedName: name, base64: toBase64(bytes) };
    return invokeFileSave(bytes, () => bridge.invoke<boolean>("voxel_save_file", payload));
  }
  return saveBrowserFile(name, bytes);
}

async function saveBrowserFile(name: string, bytes: Uint8Array) {
  const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes).buffer], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  try {
    return await invokeFileSave(bytes, () => {
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
      return true;
    });
  } catch (error) {
    link.remove();
    URL.revokeObjectURL(url);
    throw error;
  }
}

function startFileWorker() {
  return new Worker(new URL("./projectFileWorker.ts", import.meta.url), { type: "module" });
}

function runWorkerTask(worker: Worker, task: FileTask, transfer: Transferable[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  let abort: (()=>void) | undefined;
  return new Promise<Exclude<FileReply, { kind: "error" }>>((resolve, reject) => {
    abort = () => reject(new DOMException("文件处理已取消。", "AbortError"));
    signal?.addEventListener("abort", abort, {once:true});
    worker.onmessage = ({ data }: MessageEvent<FileReply>) => {
      if (data.kind === "error") reject(new Error(data.message));
      else resolve(data);
    };
    worker.onerror = (event) => reject(new Error(event.message || "工程包处理失败。"));
    worker.onmessageerror = () => reject(new Error("无法读取工程包处理结果。"));
    worker.postMessage(task, transfer);
  }).finally(() => {
    if (abort) signal?.removeEventListener("abort", abort);
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
  });
}

async function runFileTask(task: FileTask, transfer?: Transferable[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  const worker = startFileWorker();
  try {
    return await runWorkerTask(worker, task, transfer ?? [], signal);
  } finally {
    worker.terminate();
  }
}

function expectFileReply<K extends FileReply["kind"]>(reply: FileReply, kind: K, error: string) {
  if (reply.kind !== kind) throw new Error(error);
  return reply as Extract<FileReply, { kind: K }>;
}

export async function preflightProject(project: PortableProject, mode: "full" | "current") {
  if (typeof Worker === "undefined") {
    const { measureProjectedPortability } = await import("./project/capacity.ts");
    return measureProjectedPortability(project, mode);
  }
  const reply = await runFileTask({ kind: "preflight", project, mode });
  return expectFileReply(reply, "preflight", "Unexpected v5 preflight response.").verification;
}

export async function unpackProject(bytes: Uint8Array, signal?: AbortSignal) {
  const reply = await runFileTask({ kind: "decode", bytes }, bytes.buffer instanceof ArrayBuffer ? [bytes.buffer] : [], signal);
  const { project } = expectFileReply(reply, "decode", "工程包解码失败。");
  return project;
}

export async function writeWorld(title: string, blocks: readonly SceneBlock[], front: "+x" | "-x" | "+z" | "-z", signal: AbortSignal) {
  const directions = { "+z": "south", "-z": "north", "+x": "east", "-x": "west" } as const;
  const reply = await runFileTask({ kind: "encode-world", title, blocks, front: directions[front] }, [], signal);
  if (reply.kind !== "encode-world") throw new Error("世界存档编码失败。");
  return reply;
}

export async function packProject(project: PortableProject, signal?: AbortSignal) {
  return encodedProject(await runFileTask({ kind: "encode", project }, [], signal));
}

function encodedProject(reply: FileReply) {
  if (reply.kind === "history-export-issue") throw new ProjectHistoryBudgetError(reply.exceeded, reply.mode);
  return expectFileReply(reply, "encode", "工程包编码失败。").bytes;
}

export type ConfirmCurrentProjectExport = (exceeded: ProjectHistoryBudgetItem[], signal?: AbortSignal, historyError?: string) => Promise<boolean>;

async function confirmCurrentProjectExport(confirm: ConfirmCurrentProjectExport, exceeded: ProjectHistoryBudgetItem[], signal?: AbortSignal, historyError?: string) {
  if (!signal) return confirm(exceeded, undefined, historyError);
  signal.throwIfAborted();
  let abort: (() => void) | undefined;
  try {
    return await new Promise<boolean>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      confirm(exceeded, signal, historyError).then(resolve, reject);
    });
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

/** Returns bytes ready for publication, or null if the user declines to flatten. */
export async function packProjectForExport(project: PortableProject, confirm: ConfirmCurrentProjectExport, signal?: AbortSignal) {
  return exportBundle(project, confirm, signal, false);
}

async function exportBundle(project: PortableProject, confirm: ConfirmCurrentProjectExport, signal: AbortSignal | undefined, stored: boolean) {
  signal?.throwIfAborted();
  const worker = startFileWorker();
  try {
    let reply = await runWorkerTask(worker, { kind: "prepare-project-export", project, stored }, [], signal);
    if (reply.kind === "history-export-issue") {
      const accepted = await confirmCurrentProjectExport(confirm, reply.exceeded, signal, reply.historyError);
      if (!accepted) return null;
      reply = await runWorkerTask(worker, { kind: "encode-current-project" }, [], signal);
    }
    signal?.throwIfAborted();
    return encodedProject(reply);
  } finally {
    worker.terminate();
  }
}

/** Reads the confirmed generation and its portable attachments in the storage backend's bundle transaction. */
export async function packStoredProjectForExport(id: string, expectedGeneration: number, confirm: ConfirmCurrentProjectExport, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { loadProjectBundle } = await import("./storage.ts");
  signal?.throwIfAborted();
  return exportBundle(await loadProjectBundle(id, expectedGeneration), confirm, signal, true);
}

export async function readBlueprintFile(format: BlueprintImportFormat, bytes: Uint8Array, signal?: AbortSignal) {
  const reply = await runFileTask({ kind: "decode-blueprint", format, bytes }, [], signal);
  if (reply.kind !== "decode-blueprint") throw new Error("蓝图解码失败。");
  if (!reply.canonicalSource) throw new Error("蓝图缺少规范化的源文件。");
  return { document: reply.document, canonicalSource: reply.canonicalSource };
}

export async function readBlueprint(format: BlueprintImportFormat, bytes: Uint8Array, signal?: AbortSignal) {
  const reply = await runFileTask({ kind:"decode-blueprint", format, bytes, canonical:false }, [], signal);
  if (reply.kind !== "decode-blueprint") throw new Error("蓝图解码失败。");
  return reply.document;
}

export function documentMetadataOnly(document: SchematicDocument): SchematicDocument {
  return document.blocks.length ? { ...document, blocks: [] } : document;
}

export async function writeBlueprint(format: BlueprintExportFormat, document: SchematicDocument, blocks: readonly SceneBlock[],
  options: { title?: string; clearBeforePlace?: boolean; litematicaVersion?:number }, source?: { format: StoredSourceFormat; bytes: Uint8Array }, signal?: AbortSignal) {
  // The selected revision provides the blocks. The source bytes preserve typed NBT.
  const { blocks: _blocks, original: _original, ...portable } = document;
  const reply = await runFileTask({ kind: "encode-blueprint", format, document: portable, blocks, options, source }, [], signal);
  if (reply.kind !== "encode-blueprint") throw new Error("蓝图编码失败。");
  return reply;
}
