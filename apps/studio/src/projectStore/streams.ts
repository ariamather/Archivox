import { DEFAULT_V6_FILE_LIMITS } from "../../../../packages/project-file/src/v6Container.ts";
import { openProject, type OpenedV6Project } from "../../../../packages/project-file/src/v6Project.ts";
import { DesktopAgentFileExpired, desktopRecords } from "./desktopAdapter.ts";
import {
  WEB_V6_FILE_LIMITS, type ByteSink, type ByteSource, type ContainerReceipt,
} from "../../../../packages/project-file/src/v6Container.ts";
import { createV6Sha256, MAX_V6_FILE_BYTES } from "../../../../packages/project-file/src/v6Records.ts";
import { fromBase64, getNativeBridge, toBase64 } from "../nativeBridge.ts";
import type { Expected } from "./records.ts";
import type { AgentFileSave, FileSaveBoundary } from "../projectFiles.ts";
import { checkProjectLiveScope } from "./scope.ts";
import { blueprintFileLimit, blueprintImportFormats, type BlueprintImportFormat } from "../../../../packages/schematic/src/exchange.ts";

export const PROJECT_STREAM_PART_BYTES = 512 * 1024;
const ipcBytes = 1024 ** 2;
const utf8 = new TextEncoder();
const projectExtension = ".voxelproj";

export type ProjectSaveOptions = Readonly<{
  mode: "full" | "current"; suggestedName: string; signal?: AbortSignal;
  boundary?: FileSaveBoundary & { agent: AgentFileSave };
}>;

export interface ProjectStreamSink extends ByteSink {
  readonly name: string; readonly mode: ProjectSaveOptions["mode"]; readonly maxBytes: bigint;
  readonly delivery: "native" | "picker" | "download"; readonly receipt: ContainerReceipt | undefined;
}

interface NativeSelectedSource extends ByteSource { readonly name: string; close(): Promise<void>; }

export interface NativeProjectSource extends NativeSelectedSource {
  /** Bind this dialog-selected source to one native import operation. Keep it open through publication. */
  captureImport(request: NativeProjectImportRequest, prepared?: OpenedV6Project): Promise<null>;
}

export interface NativeBlueprintSource extends NativeSelectedSource {
  readonly format: BlueprintImportFormat;
}

export type NativeProjectImportRequest = Readonly<{ projectId: string; opId: string; updated: number }> & (
  | Readonly<{ expected: null; target: Readonly<{ kind: "create" }> }>
  | Readonly<{ expected: Expected; target: Readonly<{ kind: "replace"; branchId: string }> }>
);

type NativeBridge = NonNullable<ReturnType<typeof getNativeBridge>>;
type StreamRequest =
  | { op: "open" | "openBlueprint" }
  | { op: "save"; mode: ProjectSaveOptions["mode"] | "blueprint" | "site"; suggestedName: string; agentEvent?: string }
  | { op: "read"; handle: string; offset: number; length: number }
  | { op: "append"; handle: string; seq: number; offset: number; base64: string }
  | { op: "finish"; handle: string; seq: number; length: number; sha256: string }
  | { op: "abort" | "close"; handle: string };

function byteCount(value: unknown, limit: bigint, label: string): bigint {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || BigInt(value) > limit) {
    throw new RangeError(`Invalid project stream ${label}`);
  }
  return BigInt(value);
}

function checkRange(total: bigint, offset: bigint, length: number): void {
  if (typeof offset !== "bigint" || offset < 0n || offset > total) throw new RangeError("Invalid project stream offset");
  byteCount(length, total - offset, "read length");
}

function leafName(name: unknown): string {
  if (typeof name !== "string" || !name.trim() || name === "." || name === ".." || /[/\\:\u0000-\u001f\u007f]/u.test(name)) {
    throw new TypeError("Expected a project file name");
  }
  return name;
}

function captureSave({ mode, suggestedName, signal }: ProjectSaveOptions): ProjectSaveOptions {
  signal?.throwIfAborted();
  if (mode !== "full" && mode !== "current") throw new TypeError("Invalid project export mode");
  if (!leafName(suggestedName).toLowerCase().endsWith(projectExtension)) throw new TypeError("Expected a .voxelproj name");
  return { mode, suggestedName, signal };
}

/** A browser File snapshot can be read without loading the complete file. */
export function webProjectSource(file: File, signal?: AbortSignal): ByteSource {
  const length = byteCount(file.size, MAX_V6_FILE_BYTES, "file length (2 GiB limit)");
  const windowBytes = 64 * 1024;
  const windows = new Map<number, Promise<Uint8Array>>();
  async function readFileSlice(start: number, size: number) {
    const part = new Uint8Array(await file.slice(start, start + size).arrayBuffer());
    if (part.length !== size) throw new Error("Project file changed or was truncated during read");
    return part;
  }
  function readWindow(start: number) {
    const hit = windows.get(start);
    if (hit) windows.delete(start);
    else if (windows.size === 16) windows.delete(windows.keys().next().value!);
    const window = hit ?? readFileSlice(start, Math.min(windowBytes, Number(length) - start));
    windows.set(start, window);
    if (!hit) void window.catch(() => { if (windows.get(start) === window) windows.delete(start); });
    return window;
  }
  return Object.freeze({
    length,
    async read(offset: bigint, size: number) {
      signal?.throwIfAborted();
      checkRange(length, offset, size);
      const start = Number(offset);
      const windowStart = Math.floor(start / windowBytes) * windowBytes;
      const within = start - windowStart;
      // V6 record and directory reads cluster in small regions. Keep large and cross-window reads exact.
      const part = length > BigInt(windowBytes) && size > 0 && within + size <= windowBytes && size < windowBytes
        ? (await readWindow(windowStart)).slice(within, within + size)
        : await readFileSlice(start, size);
      signal?.throwIfAborted();
      return part;
    },
  });
}

type ProjectOutput = {
  append(part: Uint8Array<ArrayBuffer>, offset: bigint, checkActive: () => void): void | Promise<void>;
  finish(receipt: ContainerReceipt): void | Promise<void>;
  abort(): void | Promise<void>;
};

function orderedSink(name: string, mode: ProjectSaveOptions["mode"], maxBytes: bigint, delivery: ProjectStreamSink["delivery"],
  output: ProjectOutput, signal?: AbortSignal): ProjectStreamSink {
  let offset = 0n;
  let receipt: ContainerReceipt | undefined;
  let pending: Promise<void> | undefined;
  let cleanup: Promise<void> | undefined;
  const digest = createV6Sha256();

  function cancel() { void abort().catch(() => {}); }
  function abort(): Promise<void> {
    signal?.removeEventListener("abort", cancel);
    cleanup ??= (async () => {
      await pending?.catch(() => {});
      if (!receipt) await output.abort();
    })();
    return cleanup;
  }
  function checkActive() {
    signal?.throwIfAborted();
    if (cleanup || receipt) throw new Error("Project stream is closed");
  }
  async function run(operation: () => Promise<void>) {
    checkActive();
    if (pending) throw new Error("A project stream write is already in progress");
    pending = Promise.resolve().then(operation);
    try {
      await pending;
    } catch (error) {
      await abort().catch(() => {});
      throw error;
    } finally {
      pending = undefined;
    }
  }

  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  return Object.freeze({
    name, mode, maxBytes, delivery,
    get receipt() { return receipt; },
    write(bytes: Uint8Array) {
      return run(async () => {
        checkActive();
        if (!(bytes instanceof Uint8Array)) throw new TypeError("Expected project stream bytes");
        if (offset + BigInt(bytes.length) > maxBytes) {
          throw new RangeError(`Project export exceeds the ${maxBytes / 1024n ** 2n} MiB ${delivery} limit`);
        }
        for (let start = 0; start < bytes.length; start += PROJECT_STREAM_PART_BYTES) {
          checkActive();
          const part = Uint8Array.from(bytes.subarray(start, start + PROJECT_STREAM_PART_BYTES));
          await output.append(part, offset, checkActive);
          digest.update(part);
          offset += BigInt(part.length);
        }
        checkActive();
      });
    },
    finish() {
      return run(async () => {
        checkActive();
        const expected = Object.freeze({ byteLength: offset, sha256: digest.digestHex() });
        await output.finish(expected);
        receipt = expected;
        signal?.removeEventListener("abort", cancel);
      });
    },
    abort,
  });
}

function invoke(bridge: NativeBridge, request: StreamRequest): Promise<unknown> {
  const envelope = request.op === "append" ? { ...request, base64: "" } : request;
  const base64Length = request.op === "append" ? request.base64.length : 0;
  if (utf8.encode(JSON.stringify({ request: envelope })).length + base64Length >= ipcBytes) {
    throw new RangeError("Project stream request must be smaller than 1 MiB");
  }
  return bridge.invoke("voxel_project_stream", { request });
}

function fields(value: unknown, ...keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new TypeError("Invalid project stream response fields");
  }
  return value as Record<string, unknown>;
}

function handleFrom(value: unknown): string | undefined {
  if (value && typeof value === "object" && Object.hasOwn(value, "handle")) {
    const { handle } = value as { handle: unknown };
    if (typeof handle === "string" && handle.length > 0) return handle;
  }
}

async function release(bridge: NativeBridge, handle: string, op: "abort" | "close") {
  if (await invoke(bridge, { op, handle }) !== null) throw new TypeError("Invalid project stream release response");
}

async function chooseNative<T>(bridge: NativeBridge,
  request: Extract<StreamRequest, { op: "open" | "openBlueprint" | "save" }>, signal: AbortSignal | undefined,
  create: (value: unknown, handle: string) => T): Promise<T | null> {
  signal?.throwIfAborted();
  const value = await invoke(bridge, request);
  const handle = handleFrom(value);
  try {
    signal?.throwIfAborted();
    if (value === null) return null;
    if (!handle) throw new TypeError("Missing project stream handle");
    return create(value, handle);
  } catch (error) {
    if (handle) await release(bridge, handle, request.op === "save" ? "abort" : "close").catch(() => {});
    throw error;
  }
}

function getBridge(): NativeBridge {
  const bridge = typeof window === "undefined" ? undefined : getNativeBridge();
  if (!bridge) throw new Error("The native project stream is unavailable");
  return bridge;
}

function decodePart(base64: unknown, length: number): Uint8Array {
  if (typeof base64 !== "string" || base64.length !== Math.ceil(length / 3) * 4) {
    throw new TypeError("Invalid project stream base64 length");
  }
  const bytes = fromBase64(base64);
  if (bytes.length !== length || toBase64(bytes) !== base64) throw new TypeError("Invalid canonical project stream base64");
  return bytes;
}

function nativeSource(bridge: NativeBridge, handle: string, name: string, length: bigint, signal?: AbortSignal) {
  let pending: Promise<unknown> | undefined;
  let closed: Promise<void> | undefined;
  function cancel() { void close().catch(() => {}); }
  function close() {
    signal?.removeEventListener("abort", cancel);
    closed ??= (async () => {
      if (pending) await pending.catch(() => {});
      await release(bridge, handle, "close");
    })();
    return closed;
  }
  function checkOpen() {
    signal?.throwIfAborted();
    if (closed) throw new Error("Project stream is closed");
  }
  async function readParts(offset: bigint, length: number) {
    const bytes = new Uint8Array(length);
    for (let start = 0; start < length; start += PROJECT_STREAM_PART_BYTES) {
      checkOpen();
      const size = Math.min(PROJECT_STREAM_PART_BYTES, length - start);
      const result = fields(await invoke(bridge, { op: "read", handle, offset: Number(offset + BigInt(start)), length: size }), "base64");
      checkOpen();
      bytes.set(decodePart(result.base64, size), start);
    }
    return bytes;
  }
  async function run<T>(operation: () => Promise<T>, closeOnFailure = true): Promise<T> {
    checkOpen();
    if (pending) throw new Error("A project stream read is already in progress");
    const work = Promise.resolve().then(() => {
      checkOpen();
      return operation();
    });
    pending = work;
    try { return await work; }
    catch (error) {
      if (closeOnFailure) await close().catch(() => {});
      throw error;
    } finally { pending = undefined; }
  }
  signal?.addEventListener("abort", cancel, { once: true });
  return {
    name, length, close,
    async read(offset: bigint, size: number) {
      checkOpen();
      checkRange(length, offset, size);
      return run(() => readParts(offset, size));
    },
    run, checkOpen,
  };
}

export function openNativeProjectSource(signal?: AbortSignal, bridge = getBridge()): Promise<NativeProjectSource | null> {
  return chooseNative(bridge, { op: "open" }, signal, (value, handle) => {
    const { name, length } = fields(value, "handle", "name", "length");
    const { run, checkOpen, ...source } = nativeSource(bridge, handle, leafName(name), byteCount(length, MAX_V6_FILE_BYTES, "file length (2 GiB limit)"), signal);
    return Object.freeze({ ...source,
      async captureImport(request: NativeProjectImportRequest, prepared?: OpenedV6Project) {
        const input = structuredClone(request);
        const opened = prepared ?? await openProject(source, DEFAULT_V6_FILE_LIMITS, signal);
        try {
          if (opened.readonlyReason !== null) throw new Error(opened.readonlyReason);
        } finally {
          if (!prepared && opened.version === 6) await opened.release();
        }
        return run(async () => {
          const reply = await desktopRecords(bridge, { op: "captureImport", ...input, handle });
          checkOpen();
          if (reply !== null) throw new Error("Invalid project import acknowledgement");
          return null;
        }, false);
      },
    });
  });
}

export function openNativeBlueprintSource(signal?: AbortSignal, bridge = getBridge()): Promise<NativeBlueprintSource | null> {
  return chooseNative(bridge, { op: "openBlueprint" }, signal, (value, handle) => {
    const { name, length, format } = fields(value, "handle", "name", "length", "format");
    const allowed = blueprintImportFormats.find(candidate => candidate === format);
    const leaf = leafName(name);
    if (!allowed || !leaf.toLowerCase().endsWith(`.${allowed}`)) throw new Error("Invalid native blueprint format");
    const { name: fileName, length: byteLength, read, close } =
      nativeSource(bridge, handle, leaf, byteCount(length, BigInt(blueprintFileLimit(allowed)), "blueprint length"), signal);
    return Object.freeze({ name: fileName, length: byteLength, read, close, format: allowed });
  });
}

function nativeOutput(bridge: NativeBridge, handle: string): ProjectOutput {
  let seq = 0;
  return {
    async append(part, offset, checkActive) {
      const request = { op: "append", handle, seq, offset: Number(offset), base64: toBase64(part) } as const;
      // A rejected IPC call may have reached disk. Only the identical last append can be replayed.
      const response = await invoke(bridge, request).catch(() => {
        checkActive();
        return invoke(bridge, request);
      });
      if (fields(response, "offset").offset !== Number(offset + BigInt(part.length))) {
        throw new Error("Project stream append acknowledgement does not match the requested bytes");
      }
      seq++;
    },
    async finish(expected) {
      const length = Number(expected.byteLength);
      const response = fields(await invoke(bridge, { op: "finish", handle, seq, length, sha256: expected.sha256 }), "length", "sha256");
      if (response.length !== length || response.sha256 !== expected.sha256) {
        throw new Error("Project stream finish receipt does not match the written bytes");
      }
    },
    abort: () => release(bridge, handle, "abort"),
  };
}

export function openSiteSink(suggestedName: string, signal: AbortSignal) {
  const bridge = getNativeBridge();
  if (!bridge) return orderedSink(suggestedName, "full", WEB_V6_FILE_LIMITS.maxFileBytes, "download",
    downloadOutput(suggestedName, downloadBrowserBlob), signal);
  return chooseNative(bridge, { op: "save", mode: "site", suggestedName }, signal, (value, handle) => {
    const { name } = fields(value, "handle", "name");
    return orderedSink(leafName(name), "full", MAX_V6_FILE_BYTES, "native", nativeOutput(bridge, handle), signal);
  });
}

export function openNativeProjectSink(options: ProjectSaveOptions, bridge = getBridge()): Promise<ProjectStreamSink | null> {
  const { mode, suggestedName, signal } = captureSave(options);
  const { boundary } = options;
  const agent = boundary?.agent;
  const stop = agent ? AbortSignal.any([agent.scope.signal, ...(signal ? [signal] : [])]) : signal;
  const open = () => chooseNative(bridge, { op: "save", mode, suggestedName, ...(agent && { agentEvent: agent.event.id }) },
    stop, (value, handle) => {
      if (agent) checkProjectLiveScope(agent.scope);
      const { name } = fields(value, "handle", "name");
      return orderedSink(leafName(name), mode, MAX_V6_FILE_BYTES, "native", nativeOutput(bridge, handle), stop);
    });
  if (!boundary || !agent) return open();
  checkProjectLiveScope(agent.scope);
  return boundary.prepare().then(() => {
    if (Date.now() >= agent.event.expiresAt) throw new DesktopAgentFileExpired("The native Agent event has expired.");
    stop?.throwIfAborted();
    checkProjectLiveScope(agent.scope);
    boundary.begin();
    return open();
  });
}

type ProjectSavePicker = (options: { suggestedName: string; types: { description: string; accept: Record<string, string[]>; }[] }) => Promise<FileSystemFileHandle>;
type ProjectDownload = (name: string, blob: Blob) => void | boolean | Promise<void>;

export function downloadBrowserBlob(name: string, blob: Blob, verify?: () => void) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  try {
    verify?.();
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    return true;
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  } finally {
    link.remove();
  }
}

function downloadOutput(name: string, download: ProjectDownload): ProjectOutput {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  return {
    append(bytes, offset) {
      let consumed = 0;
      while (consumed < bytes.length) {
        const at = Number(offset) + consumed;
        const start = at % PROJECT_STREAM_PART_BYTES;
        if (start === 0) parts.push(new Uint8Array(PROJECT_STREAM_PART_BYTES));
        const size = Math.min(bytes.length - consumed, PROJECT_STREAM_PART_BYTES - start);
        parts[parts.length - 1].set(bytes.subarray(consumed, consumed + size), start);
        consumed += size;
      }
    },
    async finish({ byteLength }) {
      const tail = Number(byteLength % BigInt(PROJECT_STREAM_PART_BYTES));
      if (tail > 0) parts[parts.length - 1] = parts[parts.length - 1].subarray(0, tail);
      await download(name, new Blob(parts, { type: "application/octet-stream" }));
      parts.length = 0;
    },
    abort() { parts.length = 0; },
  };
}

/**
 * Call after explicit current selection. The writer must confirm omissions before finishing.
 * The browser receives a Blob with a fresh suggested name and owns the actual download destination.
 */
export function openWebCurrentProjectSink(options: ProjectSaveOptions & { readonly mode: "current" },
  download: ProjectDownload = downloadBrowserBlob): ProjectStreamSink {
  const { mode, suggestedName, signal } = captureSave(options);
  if (mode !== "current") throw new TypeError("Expected current-only project export mode");
  // Keep the generated suffix within a typical filename component even for long project titles.
  const stem = suggestedName.slice(0, -projectExtension.length).slice(0, 48).replace(/[\uD800-\uDBFF]$/u, "");
  const name = `${stem || "project"}-current-${crypto.randomUUID()}${projectExtension}`;
  return orderedSink(name, mode, WEB_V6_FILE_LIMITS.maxFileBytes, "download", downloadOutput(name, download), signal);
}

/** A browser download receipt describes the handed-off Blob, since the browser owns disk publication. */
export async function openWebProjectSink(options: ProjectSaveOptions, {
  pick = (globalThis as typeof globalThis & { showSaveFilePicker?: ProjectSavePicker }).showSaveFilePicker?.bind(globalThis),
  download = downloadBrowserBlob,
}: { pick?: ProjectSavePicker | null; download?: ProjectDownload } = {}): Promise<ProjectStreamSink | null> {
  const { mode, suggestedName, signal } = captureSave(options);
  // The Web save picker gives the same writable handle for existing and newly created files.
  if (mode === "current") throw new Error("Current-only export requires a destination that guarantees a new file");
  if (!pick) {
    return orderedSink(suggestedName, mode, WEB_V6_FILE_LIMITS.maxFileBytes, "download", downloadOutput(suggestedName, download), signal);
  }
  let file: FileSystemFileHandle;
  try {
    file = await pick({ suggestedName, types: [{ description: "Voxel Studio project", accept: { "application/octet-stream": [".voxelproj"] } }] });
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof DOMException && error.name === "AbortError") return null;
    throw error;
  }
  signal?.throwIfAborted();
  const name = leafName(file.name);
  const stream = await file.createWritable({ keepExistingData: false });
  if (signal?.aborted) {
    await stream.abort().catch(() => {});
    signal.throwIfAborted();
  }
  return orderedSink(name, mode, MAX_V6_FILE_BYTES, "picker", {
    append: part => stream.write(part), finish: () => stream.close(), abort: () => stream.abort(),
  }, signal);
}

/** Blueprint publication shares the checked, ordered project stream, with format-specific limits. */
export async function openBlueprintSink(name: string, signal: AbortSignal, boundary?: FileSaveBoundary,
  download: ProjectDownload = downloadBrowserBlob) {
  const format = leafName(name).split(".").at(-1)!;
  const maxBytes = BigInt(blueprintFileLimit(format));
  await boundary?.prepare();
  signal.throwIfAborted();
  boundary?.begin();
  const bridge = typeof window !== "undefined" && getNativeBridge();
  if (!bridge) return orderedSink(name, "full", maxBytes, "download", downloadOutput(name, download), signal);
  const agentEvent = boundary?.agent?.event.id;
  return chooseNative(bridge, { op: "save", mode: "blueprint", suggestedName: name, agentEvent }, signal, (value, handle) => {
    const { name } = fields(value, "handle", "name");
    return orderedSink(leafName(name), "full", maxBytes, "native", nativeOutput(bridge, handle), signal);
  });
}
