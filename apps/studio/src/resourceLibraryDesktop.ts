import { fromBase64, getNativeBridge, toBase64, type NativeBridge } from "./nativeBridge.ts";

export type DesktopResource = { key: string; name: string; length: number };

const partBytes = 48 * 1024;

export function desktopResourceOperations(bridge: NativeBridge) {
  const invoke = bridge.invoke;
  const check = (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (getNativeBridge() !== bridge || bridge.invoke !== invoke) throw new Error("桌面材质库会话已变更。");
  };
  const call = async <T>(resources: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
    check(signal);
    const result = await invoke.call(bridge, "library_records", { request: { version: 3, op: "desktopResources", resources } });
    check(signal);
    return result as T;
  };
  const list = (action: "list" | "pick" | "startup") => call<DesktopResource[]>({ action });
  return {
    list,
    remove: (key: string) => call<DesktopResource[]>({ action: "remove", key }),
    async files(sources: readonly DesktopResource[], signal?: AbortSignal) {
      const files: File[] = [];
      for (const { key, name, length } of sources) {
        if (!Number.isSafeInteger(length) || length < 1 || length > 128 * 1024 * 1024) throw new Error("无效的本机材质文件大小。");
        const data = new Uint8Array(length);
        for (let offset = 0; offset < length; offset += partBytes) {
          const bytes = fromBase64(await call<string>({ action: "read", key, offset }, signal));
          if (bytes.byteLength !== Math.min(partBytes, length - offset)) throw new Error("本机材质文件已变更。");
          data.set(bytes, offset);
        }
        files.push(new File([data], name));
      }
      return files;
    },
    async installOfficial(blob: Blob, signal: AbortSignal) {
      const transferId = crypto.randomUUID();
      try {
        await call({ action: "beginOfficial", transferId }, signal);
        for (let offset = 0; offset < blob.size; offset += partBytes) {
          const data = toBase64(new Uint8Array(await blob.slice(offset, offset + partBytes).arrayBuffer()));
          await call({ action: "officialPart", transferId, offset, data }, signal);
        }
        return await call<DesktopResource[]>({ action: "finishOfficial", transferId }, signal);
      } catch (error) {
        await call({ action: "cancelOfficial", transferId }).catch(() => {});
        throw error;
      }
    },
  };
}
