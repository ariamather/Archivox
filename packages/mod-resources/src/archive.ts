import { Inflate } from "fflate";

type ArchiveEntry = {
  path: string;
  flags: number;
  method: number;
  checksum: number;
  packed: number;
  size: number;
  offset: number;
  disk: number;
};

export const maxArchiveBytes = 128 * 1024 * 1024;
const maxDirectoryEntries = 100_000;
// Small compressed chunks bound temporary output even when the ZIP lies about size.
const chunkBytes = 4096;
const pathDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  for (let bit = 0; bit < 8; bit++) byte = (byte >>> 1) ^ (byte & 1 ? 0xedb88320 : 0);
  return byte;
});

export function crc32(bytes: Uint8Array): number {
  let checksum = 0xffffffff;
  for (const byte of bytes) checksum = (checksum >>> 8) ^ crcTable[(checksum ^ byte) & 0xff];
  return (checksum ^ 0xffffffff) >>> 0;
}

/** Inflate only a raw DEFLATE payload and require its exact declared size. */
export function inflateExact(data: Uint8Array, size: number): Uint8Array<ArrayBuffer> | undefined {
  const output = new Uint8Array(size);
  let written = 0;
  const inflater = new Inflate(chunk => {
    if (written + chunk.length > size) throw new RangeError("DEFLATE output exceeds its declared size");
    output.set(chunk, written);
    written += chunk.length;
  });
  try {
    for (let offset = 0; offset < data.length; offset += chunkBytes) {
      const end = offset + chunkBytes;
      inflater.push(data.subarray(offset, end), end >= data.length);
    }
  } catch {
    return undefined;
  }
  if (written === size) return output;
}

function invalidZip(): never {
  throw new Error("无法读取此 JAR 的 ZIP 目录。");
}

export function openResourceArchive(bytes: Uint8Array) {
  if (bytes.byteLength > maxArchiveBytes) throw new Error("单个模组文件上限为 128 MiB。");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  const u64 = (offset: number) => Number(view.getBigUint64(offset, true));

  // Use the central directory so indexed entries with trailing data descriptors
  // can be read independently, including when another resource is corrupt.
  let end = bytes.length - 22;
  const minimum = Math.max(0, end - 0xffff);
  while (end >= minimum && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== bytes.length)) end--;
  if (end < minimum || u16(end + 4) || u16(end + 6) || u16(end + 8) !== u16(end + 10)) invalidZip();

  let count = u16(end + 10);
  let directorySize = u32(end + 12);
  let directory = u32(end + 16);
  const hasLargeDirectory = end >= 20 && u32(end - 20) === 0x07064b50;
  if (directorySize === 0xffffffff || directory === 0xffffffff || count === 0xffff && hasLargeDirectory) {
    if (end < 20 || u32(end - 20) !== 0x07064b50 || u32(end - 16) || u32(end - 4) !== 1) invalidZip();
    const largeEnd = u64(end - 12);
    if (largeEnd + 56 > end - 20 || u32(largeEnd) !== 0x06064b50 ||
        u32(largeEnd + 16) || u32(largeEnd + 20) || u64(largeEnd + 24) !== u64(largeEnd + 32)) invalidZip();
    count = u64(largeEnd + 32);
    directorySize = u64(largeEnd + 40);
    directory = u64(largeEnd + 48);
    end = largeEnd;
  }
  const directoryEnd = directory + directorySize;
  if (count > maxDirectoryEntries || directoryEnd > end || count * 46 > directorySize) invalidZip();

  function* entries(): Generator<ArchiveEntry> {
    let position = directory;
    for (let i = 0; i < count; i++) {
      if (position + 46 > directoryEnd || u32(position) !== 0x02014b50) invalidZip();
      const start = position;
      const length = u16(start + 28);
      const extraStart = start + 46 + length;
      const extraEnd = extraStart + u16(start + 30);
      position = extraEnd + u16(start + 32);
      if (position > directoryEnd) invalidZip();
      if (length > 4096) continue;
      const path = pathDecoder.decode(bytes.subarray(start + 46, extraStart));
      let packed = u32(start + 20);
      let size = u32(start + 24);
      let offset = u32(start + 42);
      let disk = u16(start + 34);
      if (size === 0xffffffff || packed === 0xffffffff || offset === 0xffffffff || disk === 0xffff) {
        for (let extra = extraStart; extra + 4 <= extraEnd;) {
          const code = u16(extra);
          const limit = extra + 4 + u16(extra + 2);
          if (limit > extraEnd) break;
          extra += 4;
          if (code === 1) {
            const readSize = () => {
              if (extra + 8 > limit) return Infinity;
              const value = u64(extra);
              extra += 8;
              return value;
            };
            if (size === 0xffffffff) size = readSize();
            if (packed === 0xffffffff) packed = readSize();
            if (offset === 0xffffffff) offset = readSize();
            if (disk === 0xffff && extra + 4 <= limit) disk = u32(extra);
            break;
          }
          extra = limit;
        }
      }
      yield {
        path, packed, size, offset, disk,
        flags: u16(start + 8),
        method: u16(start + 10),
        checksum: u32(start + 16),
      };
    }
  }

  function extract(entry: ArchiveEntry): Uint8Array | undefined {
    const { path, size, packed, offset, disk, method, flags, checksum } = entry;
    const allowedFlags = method === 8 ? 0x080e : 0x0808;
    if (disk || flags & ~allowedFlags || offset + 30 > directory || u32(offset) !== 0x04034b50 ||
        u16(offset + 8) !== method || u16(offset + 6) !== flags) return;
    const nameEnd = offset + 30 + u16(offset + 26);
    const start = nameEnd + u16(offset + 28);
    if (start + packed > directory || pathDecoder.decode(bytes.subarray(offset + 30, nameEnd)) !== path) return;
    const data = bytes.subarray(start, start + packed);

    if (method === 0) {
      if (packed === size && crc32(data) === checksum) return data.slice();
      return;
    }
    if (method !== 8 || !packed) return;
    const output = inflateExact(data, size);
    if (output && crc32(output) === checksum) return output;
  }

  return { entries, extract };
}
