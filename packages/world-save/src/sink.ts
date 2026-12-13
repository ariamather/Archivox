import { Zip, ZipDeflate } from "fflate";

/** A single export calls file sequentially, then close, or abort on failure. */
export interface WorldSink {
  file(path: string, bytes: Uint8Array): void | Promise<void>;
  close(): void | Promise<void>;
  abort?(): void | Promise<void>;
}

export function checkPath(path: string) {
  for (const name of path.split("/")) {
    if (!name || /[<>:"\\|?*\x00-\x1f]/u.test(name) || /[ .]$/.test(name) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) {
      throw new Error(`Invalid world file path: ${path}`);
    }
  }
}

/** Streams a single-root archive to a synchronous or backpressured byte consumer. */
export function createZipSink(folder: string, onBytes: (chunk: Uint8Array, final: boolean) => void | Promise<void>): WorldSink {
  if (folder.includes("/")) throw new Error("World ZIP requires one root folder");
  checkPath(folder);
  const pending: { bytes: Uint8Array; final: boolean }[] = [];
  const paths = new Set<string>();
  let size = 0;
  const zip = new Zip((error, bytes, final) => {
    if (error) throw error;
    size += bytes.length;
    if (size >= 0xffffffff) throw new Error("World archive exceeds the ZIP32 size limit");
    pending.push({ bytes, final });
  });
  async function flush() {
    for (const { bytes, final } of pending) await onBytes(bytes, final);
    pending.length = 0;
  }
  return {
    async file(path, bytes) {
      checkPath(path);
      if (paths.has(path)) throw new Error(`Duplicate world ZIP entry: ${path}`);
      if (paths.size + 1 >= 0xffff || bytes.length >= 0xffffffff) throw new Error("World archive exceeds ZIP32 limits");
      paths.add(path);
      const entry = new ZipDeflate(`${folder}/${path}`, { level: 1 });
      zip.add(entry);
      const step = 64 * 1024;
      for (let start = 0; start < bytes.length || start === 0; start += step) {
        entry.push(bytes.subarray(start, start + step), start + step >= bytes.length);
        await flush();
      }
    },
    async close() { zip.end(); await flush(); },
    abort() { zip.terminate(); pending.length = 0; },
  };
}
