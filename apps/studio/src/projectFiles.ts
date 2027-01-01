import type { StoredSourceFormat } from "../../../packages/project-file/src/sourceFormat.ts";
import { blueprintFileLimit, blueprintImportFormats, type BlueprintExportFormat, type BlueprintImportFormat } from "../../../packages/schematic/src/exchange.ts";
import { ScenePageRoot, type SceneBlock } from "../../../packages/core/src/index.ts";
import type { FlatWorldSpec } from "../../../packages/world-save/src/index.ts";
import type { Loss, PlacementMode } from "../../../packages/schematic/src/preflight.ts";
import type { SchematicDocument } from "../../../packages/schematic/src/index";
import { MAX_PROJECT_FILE_BYTES } from "../../../packages/project-file/src/archive.ts";
import type { PortableProject } from "../../../packages/project-file/src/index.ts";
import type { FileTask, FileReply, FileRequest } from "./projectFileWorker";
import { MAX_SCHEMATIC_FILE_BYTES } from "../../../packages/schematic/src/index.ts";
import { getNativeBridge, toBase64 } from "./nativeBridge.ts";
import {
  openNativeBlueprintSource, openNativeProjectSink, openBlueprintSink, downloadBrowserBlob, PROJECT_STREAM_PART_BYTES, webProjectSource,
  type NativeBlueprintSource, type NativeProjectSource, type ProjectStreamSink,
} from "./projectStore/streams.ts";
import type { ByteSource } from "../../../packages/project-file/src/v6Container.ts";
import { checkProjectLiveScope, type ProjectLiveScope } from "./projectStore/scope.ts";
import { openDesktopWorldDirectory, worldDirectoryRequests } from "./worldDirectory.ts";
import { worldNameStem } from "./worldName.ts";


export type FileKind = BlueprintImportFormat | "voxelproj";
export type OutputKind = BlueprintExportFormat | "voxelproj" | "png" | "mp4" | "csv" | "zip";
export type StudioFile = { kind: FileKind; name: string; source: ByteSource };
export type SelectedProjectFile = Readonly<
  | { kind: "voxelproj"; name: string; source: ByteSource; file: File }
  | { kind: "voxelproj"; name: string; source: NativeProjectSource; file?: never }
>;

function fileKind(name: string): FileKind {
  if (/\.voxelproj$/i.test(name)) return "voxelproj";
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  const kind = blueprintImportFormats.find(format => format === extension);
  if (kind) return kind;
  throw new Error("请选择支持的建筑蓝图或工程包。");
}

function limitFor(kind: FileKind): number {
  return kind === "voxelproj" ? MAX_PROJECT_FILE_BYTES : blueprintFileLimit(kind);
}

export async function readBrowserFile(file: File): Promise<StudioFile> {
  const kind = fileKind(file.name);
  const limit = limitFor(kind);
  if (file.size > limit) throw new Error(`此类文件上限为 ${limit / 2 ** 20} MiB。`);
  return { name: file.name, kind, source: webProjectSource(file) };
}

/** Live project selection keeps the browser's immutable File and its seekable reader. */
export function selectBrowserProject(file: File): SelectedProjectFile | undefined {
  if (fileKind(file.name) !== "voxelproj") return undefined;
  return { kind: "voxelproj", name: file.name, source: webProjectSource(file), file };
}

export async function pickDesktopBlueprint(signal: AbortSignal): Promise<(StudioFile & { native: NativeBlueprintSource }) | null> {
  const native = await openNativeBlueprintSource(signal);
  return native && { kind: native.format, name: native.name, source: native, native };
}

export async function downloadSelectedProjectOriginal(selection: SelectedProjectFile, scope: ProjectLiveScope) {
  checkProjectLiveScope(scope);
  if (selection.file) {
    return downloadBrowserBlob(selection.name, selection.file, () => checkProjectLiveScope(scope));
  }
  const suggestedName = studioFileName("voxelproj", selection.name.slice(0, -".voxelproj".length) + "-原件");
  const sink = await openNativeProjectSink({ mode: "full", suggestedName, signal: scope.signal });
  if (!sink) return false;
  await writeSelectedProjectOriginal(selection.source, sink, scope);
  return true;
}

/** Copy the caller's selected source into a save stream. The caller owns the source lease. */
export async function writeSelectedProjectOriginal(source: ByteSource, sink: ProjectStreamSink, scope: ProjectLiveScope) {
  try {
    for (let offset = 0n; offset < source.length;) {
      checkProjectLiveScope(scope);
      const length = Math.min(PROJECT_STREAM_PART_BYTES, Number(source.length - offset));
      const part = await source.read(offset, length);
      if (part.byteLength !== length) throw new Error("工程包原件读取不完整。");
      await sink.write(part);
      offset += BigInt(length);
    }
    checkProjectLiveScope(scope);
    await sink.finish();
  } catch (error) {
    await sink.abort();
    throw error;
  }
}

export function studioFileName(kind: OutputKind | StoredSourceFormat, title: string) {
  const base = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/, "") || "建筑";
  return `${base}.${kind}`;
}

export type AgentFileSave = Readonly<{
  event: import("./projectStore/desktopAdapter.ts").DesktopAgentEvent;
  scope: ProjectLiveScope;
}>;
export type FileSaveBoundary = { prepare: () => Promise<void>; begin: () => void; agent?: AgentFileSave };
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
    const agent = fileSaveBoundaries.get(bytes)?.agent;
    if (agent) {
      const { saveDesktopAgentFile } = await import("./projectStore/desktopAdapter.ts");
      return invokeFileSave(bytes, () => saveDesktopAgentFile(agent.event, kind, name, bytes, agent.scope));
    }
    const payload = { kind, suggestedName: name, base64: toBase64(bytes) };
    return invokeFileSave(bytes, () => bridge.invoke<boolean>("voxel_save_file", payload));
  }
  return saveBrowserFile(name, bytes);
}

async function saveBrowserFile(name: string, bytes: Uint8Array) {
  const blob = new Blob([Uint8Array.from(bytes).buffer], { type: "application/octet-stream" });
  return invokeFileSave(bytes, () => downloadBrowserBlob(name, blob));
}

function startFileWorker() {
  return new Worker(new URL("./projectFileWorker.ts", import.meta.url), { type: "module" });
}

const fileAbortError = () => new DOMException("文件处理已取消。", "AbortError");

function runWorkerTask(worker: Worker, task: FileTask, transfer: Transferable[], signal?: AbortSignal,
  port?: MessagePort, respond?: (request: FileRequest) => unknown) {
  let abort: (() => void) | undefined;
  return new Promise<Exclude<FileReply, { kind: "error" }>>((resolve, reject) => {
    let active = true;
    const fail = (reason: unknown) => {
      if (!active) return;
      active = false;
      reject(reason);
    };
    abort = () => fail(fileAbortError());
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    worker.onmessage = ({ data }: MessageEvent<FileReply>) => {
      if (!active) return;
      if (data.kind === "error") {
        const code = data.failure?.code;
        const prefix = code && !data.message.includes(code) ? code + " · " : "";
        fail(Object.assign(new Error(prefix + data.message), data.failure));
      } else {
        active = false;
        resolve(data);
      }
    };
    worker.onerror = event => fail(new Error(event.message || "工程包处理失败。"));
    worker.onmessageerror = () => fail(new Error("无法读取工程包处理结果。"));
    if (port && respond) {
      port.onmessageerror = () => fail(new Error("无法读取文件操作请求。"));
      port.onmessage = async ({ data }: MessageEvent<FileRequest>) => {
        if (!active) return;
        let reply;
        try {
          reply = { value: await respond(data) };
        } catch (error) {
          reply = { error: error instanceof Error ? error.message : String(error), code: (error as { code?: string } | null)?.code };
        }
        if (!active) return;
        try { port.postMessage(reply); }
        catch (error) { fail(error); }
      };
    }
    try { worker.postMessage(task, transfer); }
    catch (error) { fail(error); }
  }).finally(() => {
    if (abort) signal?.removeEventListener("abort", abort);
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    if (port) port.onmessage = port.onmessageerror = null;
  });
}

async function runFileTask(task: FileTask, transfer?: Transferable[], signal?: AbortSignal,
  respond?: (request: FileRequest) => unknown) {
  if (signal?.aborted) throw fileAbortError();
  const worker = startFileWorker();
  let channel: MessageChannel | undefined;
  try {
    if (respond) {
      channel = new MessageChannel();
      const { port1, port2 } = channel;
      return await runWorkerTask(worker, { ...task, port: port2 }, [port2], signal, port1, respond);
    }
    return await runWorkerTask(worker, task, transfer ?? [], signal);
  } finally {
    channel?.port1.close();
    channel?.port2.close();
    worker.terminate();
  }
}

function expectFileReply<K extends FileReply["kind"]>(reply: FileReply, kind: K, error: string) {
  if (reply.kind !== kind) throw new Error(error);
  return reply as Extract<FileReply, { kind: K }>;
}

export async function unpackProject(bytes: Uint8Array, signal?: AbortSignal) {
  const reply = await runFileTask({ kind: "decode", bytes }, bytes.buffer instanceof ArrayBuffer ? [bytes.buffer] : [], signal);
  const { project } = expectFileReply(reply, "decode", "工程包解码失败。");
  return project;
}

const worldFront = { "+z": "south", "-z": "north", "+x": "east", "-x": "west" } as const;

export async function writeWorld(title: string, input: ScenePageRoot, front: keyof typeof worldFront,
  signal: AbortSignal, preset: FlatWorldSpec["preset"] = "auto") {
  const stem = worldNameStem(title);
  const reply = await runFileTask({ kind: "encode-world", title, preset, front: worldFront[front], token: input.token,
    delivery: { kind: "zip", stem } }, [], signal, readWorldPages(input));
  return { ...expectFileReply(reply, "encode-world", "世界存档编码失败。"), name: `${stem}.zip` };
}

export async function downloadWorldZip({ name, bytes }: Awaited<ReturnType<typeof writeWorld>>, boundary: FileSaveBoundary) {
  await boundary.prepare();
  downloadBrowserBlob(name, new Blob([bytes], { type: "application/zip" }), () => boundary.begin());
}

function readWorldPages(root: ScenePageRoot) {
  const keys = root.pageKeys()[Symbol.iterator]();
  return () => {
    const next = keys.next();
    return next.done ? undefined : root.page(next.value)!.exportSnapshot();
  };
}

export async function streamWorldDirectory(title: string, root: ScenePageRoot, front: keyof typeof worldFront,
  signal: AbortSignal, boundary: FileSaveBoundary, preset: FlatWorldSpec["preset"] = "auto") {
  const out = await openDesktopWorldDirectory(worldNameStem(title), signal);
  if (!out) return null;
  const page = readWorldPages(root), write = worldDirectoryRequests(out);
  try {
    const reply = await runFileTask({ kind: "encode-world", title, preset, token: root.token, front: worldFront[front],
      delivery: { kind: "directory" } }, [], signal, request => {
        if (request.op === "world-page") return page();
        if (request.op === "world-file" || request.op === "world-region" ||
            request.op === "world-part" || request.op === "world-region-close") return write(request);
        throw new Error("未知的世界导出请求。");
      });
    const { index } = expectFileReply(reply, "world-streamed", "世界存档编码失败。");
    await boundary.prepare();
    boundary.begin();
    await out.close();
    return { name: out.name, index };
  } catch (error) {
    const { abortWorld } = await import("../../../packages/world-save/src/siteWorld.ts");
    return abortWorld(out, error);
  }
}

export async function packProject(project: PortableProject, signal?: AbortSignal) {
  const reply = await runFileTask({ kind: "encode", project }, [], signal);
  return expectFileReply(reply, "encode", "工程包编码失败。").bytes;
}

export async function readBlueprintFile(format: BlueprintImportFormat, bytes: Uint8Array, signal?: AbortSignal, desktopGenMc?: true) {
  const reply = await runFileTask({ kind: "decode-blueprint", format, bytes, ...(desktopGenMc && { desktopGenMc }) }, [], signal);
  if (reply.kind !== "decode-blueprint") throw new Error("蓝图解码失败。");
  if (!reply.canonicalSource) throw new Error("蓝图缺少规范化的源文件。");
  return { document: reply.document, canonicalSource: reply.canonicalSource };
}

function readOriginal(bytes: Uint8Array | ByteSource, request: FileRequest) {
  if (request.op !== "read") throw new Error("未知的蓝图读取请求。");
  if (!(bytes instanceof Uint8Array)) return bytes.read(request.offset, request.length);
  const start = Number(request.offset);
  return bytes.slice(start, start + request.length);
}

export async function readBlueprint(format: BlueprintImportFormat, input: Uint8Array | ByteSource, signal?: AbortSignal) {
  const reply = await runFileTask({ kind: "decode-blueprint", format, length: BigInt(input.length),
    canonical: false, metadataOnly: true }, [], signal, request => readOriginal(input, request));
  if (reply.kind !== "decode-blueprint") throw new Error("蓝图解码失败。");
  return reply.document;
}

export function documentMetadataOnly(document: SchematicDocument): SchematicDocument {
  return document.blocks.length ? { ...document, blocks: [] } : document;
}

export async function writeBlueprint(format: BlueprintExportFormat, document: SchematicDocument, blocks: readonly SceneBlock[],
  options: { title?: string; box?: PlacementMode["box"]; clearBeforePlace?: boolean; litematicaVersion?: number }, source?: { format: StoredSourceFormat; bytes: Uint8Array }, signal?: AbortSignal) {
  // The selected revision provides the blocks. The source bytes preserve typed NBT.
  const { blocks: _blocks, original: _original, ...portable } = document;
  const reply = await runFileTask({ kind: "encode-blueprint", format, document: portable, blocks, options, source }, [], signal);
  if (reply.kind !== "encode-blueprint") throw new Error("蓝图编码失败。");
  return reply;
}

export async function previewBlueprintFile(format: BlueprintImportFormat, source: ByteSource, signal: AbortSignal, desktopGenMc?: true, target: "project" | "site" = "project") {
  let root = ScenePageRoot.fromPages([], { projectId: "import", cursor: 0, blockRevision: 0, confirmedRevision: 0,
    confirmedGeneration: 0, draftRevision: 0 });
  let entities = 0;
  const reply = await runFileTask({ kind: "decode-blueprint", format, length: source.length,
    canonical: format === "json", desktopGenMc, target }, [], signal, request => {
    if (request.op === "read") return source.read(request.offset, request.length);
    if (request.op !== "decoded") throw new Error("未知的蓝图读取请求。");
    root = root.withChanges(request.blocks, root.token, signal);
    for (const block of request.blocks) if (block.entity) entities++;
  });
  if (reply.kind !== "decode-blueprint") throw new Error("蓝图解码失败。");
  return { document: reply.document, source: reply.canonicalSource ?? source, root, entities };
}

function readPages(root: ScenePageRoot) {
  let blocks: Iterator<SceneBlock>;
  return (request: FileRequest) => {
    if (request.op !== "page") throw new Error("未知的场景读取请求。");
    if (!request.sequence) blocks = root.blockValues();
    const page: SceneBlock[] = [];
    while (page.length < 4096) {
      const next = blocks.next();
      if (next.done) break;
      page.push(next.value);
    }
    return page;
  };
}

export async function streamBlueprint(format: BlueprintExportFormat, document: SchematicDocument, root: ScenePageRoot,
  options: { title: string; box?: PlacementMode["box"]; clearBeforePlace: boolean; confirm?: (losses: readonly Loss[]) => boolean | Promise<boolean>;
    source?: { format: StoredSourceFormat; bytes: Uint8Array }; signal: AbortSignal; boundary: FileSaveBoundary }) {
  const { blocks, original, ...portable } = document;
  const { title, box, clearBeforePlace, signal, source, boundary } = options;
  const read = readPages(root);
  const revision = root.token.confirmedGeneration;
  let sink: ProjectStreamSink | null | undefined;
  let blob: Blob | undefined;
  try {
    const result = await runFileTask({ kind: "encode-blueprint", document: portable, format, revision,
      source: source && { format: source.format, length: BigInt(source.bytes.length) },
      fingerprint: root.token.projectId + "@" + revision, options: { title, box, clearBeforePlace, confirm: !!options.confirm } }, [], signal, async request => {
      if (request.op === "read" && source) return readOriginal(source.bytes, request);
      if (request.op === "confirm") return (await options.confirm?.(request.losses)) === true;
      if (request.op !== "write") return read(request);
      sink ??= await openBlueprintSink(studioFileName(format, title), signal, boundary, (name, file) => {
        downloadBrowserBlob(name, file);
        blob = file;
      });
      if (!sink) throw Object.assign(new Error("已取消导出。"), { code: "CANCELLED" });
      return sink.write(request.bytes);
    });
    if (result.kind !== "streamed" || !sink) throw new Error("蓝图编码失败。");
    await boundary.prepare();
    boundary.begin();
    await sink.finish();
    return { ...result.receipt, path: sink.name, blob };
  } finally { await sink?.abort(); }
}
