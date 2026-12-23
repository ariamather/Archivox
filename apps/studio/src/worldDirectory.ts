import type { WorldSink } from "../../../packages/world-save/src/sink.ts";
import { getNativeBridge, toBase64 } from "./nativeBridge.ts";
import type { WorldFileRequest } from "./projectFileWorker.ts";

export const worldHandoff = "新档用于试玩。入住后请保留设计和快照，后续改建交由 v3.0 受管施工。";
const partBytes = 1024 * 1024;

export function worldExportMessage(error: unknown) {
  const failure = error as { format?: string; stage?: string; code?: string } | null | undefined;
  if (failure?.format === "flat-world" && failure.stage === "write" &&
      (failure.code === "OUTPUT_BYTES" || failure.code === "WORKING_SET")) {
    return "世界存档超过 Web ZIP 容量上限。请缩小工程或使用桌面版导出新目录。";
  }
  return error instanceof Error ? error.message : String(error);
}

/** The native picker grants access to the new directory for this export only. */
export async function openDesktopWorldDirectory(name: string, signal: AbortSignal) {
  const bridge = getNativeBridge();
  if (!bridge) throw new Error("请在桌面版导出新世界。");
  signal.throwIfAborted();
  const invoke = <T>(request: Record<string, unknown>) => bridge.invoke<T>("voxel_world_directory", { request });
  const opened = await invoke<{ handle: number; name: string } | null>({ op: "select", name });
  if (!opened) return null;
  const { handle } = opened;
  const abort = () => invoke<void>({ op: "abort", handle });
  if (signal.aborted) {
    await abort();
    signal.throwIfAborted();
  }
  function send(op: string, args: Record<string, unknown> = {}) {
    signal.throwIfAborted();
    return invoke<void>({ ...args, op, handle });
  }
  async function write(offset: number, bytes: Uint8Array) {
    for (let i = 0; i < bytes.length; i += partBytes) {
      await send("write", { offset: offset + i, base64: toBase64(bytes.subarray(i, i + partBytes)) });
    }
  }
  return {
    name: opened.name,
    async file(path, bytes) {
      await send("open-file", { path });
      await write(0, bytes);
      await send("close-file");
    },
    async openRegion(path) {
      await send("open-file", { path });
      return { write, async close() {
        if (!signal.aborted) await send("close-file");
      } };
    },
    close: () => send("publish"),
    abort,
  } satisfies WorldSink & { name: string };
}

export function worldDirectoryRequests(out: NonNullable<Awaited<ReturnType<typeof openDesktopWorldDirectory>>>) {
  let region: Awaited<ReturnType<typeof out.openRegion>>;
  return async (request: WorldFileRequest) => {
    switch (request.op) {
      case "world-file": return out.file(request.path, request.bytes);
      case "world-region": region = await out.openRegion(request.path); return;
      case "world-part": return region.write(request.offset, request.bytes);
      case "world-region-close": return region.close();
    }
  };
}
