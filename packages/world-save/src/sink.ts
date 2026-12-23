import { Zip, ZipPassThrough, type ZipInputFile } from "fflate";

/** A single export calls file sequentially, then close, or abort on failure. */
export interface RegionFile {
  write(offset: number, bytes: Uint8Array): Promise<void>;
  close(): Promise<void>;
}
export interface WorldSink {
  openRegion?(path: string): Promise<RegionFile>;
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
      const entry = new ZipPassThrough(`${folder}/${path}`);
      // Zip keeps each member until close. Discard member buffers after this file.
      const member: ZipInputFile = { filename: entry.filename, compression: entry.compression,
        crc: 0, size: 0, ondata() {} };
      zip.add(member);
      entry.ondata = (error, chunk, final) => {
        member.size = entry.size;
        member.crc = entry.crc;
        member.ondata!(error, chunk, final);
      };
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

const maxMemoryZipBytes = 128 * 1024 ** 2;
const maxMemoryZipPeakBytes = 2 * maxMemoryZipBytes;

/** Buffers a small archive and reserves room for both its parts and the final contiguous result. */
export function createMemoryZipSink(folder: string, {
  maxOutputBytes = maxMemoryZipBytes, maxResidentBytes = maxMemoryZipPeakBytes,
} = {}): WorldSink & { takeBytes(): Uint8Array<ArrayBuffer> } {
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0 || maxOutputBytes > maxMemoryZipBytes ||
      !Number.isSafeInteger(maxResidentBytes) || maxResidentBytes < 0 || maxResidentBytes > maxMemoryZipPeakBytes) {
    throw new RangeError("Invalid in-memory world ZIP budget");
  }
  const parts: Uint8Array[] = [];
  let size = 0, retained = 0;
  let archive: Uint8Array<ArrayBuffer> | undefined;
  const zip = createZipSink(folder, chunk => {
    const outputBytes = size + chunk.byteLength;
    const retainedBytes = retained + chunk.buffer.byteLength;
    const peakBytes = retainedBytes + outputBytes;
    if (outputBytes > maxOutputBytes) throw zipLimit("outputBytes", outputBytes, maxOutputBytes, "OUTPUT_BYTES");
    if (peakBytes > maxResidentBytes) throw zipLimit("peakBytes", peakBytes, maxResidentBytes, "WORKING_SET");
    size = outputBytes;
    retained = retainedBytes;
    parts.push(chunk);
  });
  return {
    file: zip.file,
    async close() {
      await zip.close();
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.byteLength;
      }
      parts.length = 0;
      archive = bytes;
    },
    async abort() {
      parts.length = 0;
      archive = undefined;
      await zip.abort?.();
    },
    takeBytes() {
      if (!archive) throw new Error("No completed world ZIP to read");
      const bytes = archive;
      archive = undefined;
      return bytes;
    },
  };
}

function zipLimit(metric: string, actual: number, limit: number, code: string) {
  return Object.assign(new RangeError(`World ZIP ${metric} ${actual} exceeds ${limit}`), {
    code, stage: "write", format: "flat-world", metric, actual, limit,
    suggestion: "Export a smaller world or stream the ZIP to a file.",
  });
}
