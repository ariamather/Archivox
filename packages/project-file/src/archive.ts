import { Inflate, zipSync, type Zippable } from "fflate";
import { measureEncodedArchive } from "./encodedSize.ts";

const mib = 1024 * 1024;

export const maxArchiveBytes = 128 * mib;
export const MAX_PROJECT_FILE_BYTES = maxArchiveBytes;
export const maxInflatedBytes = 160 * mib;
export const maxHistorySteps = 32_768;
export const maxHistoryBlockRows = 1_500_000;
export const maxParts = 65_536;
export const maxAssets = 4096;
export const maxContainers = 2 * maxHistoryBlockRows + maxHistorySteps + 5 * maxParts + maxAssets + 32;
export const maxJsonDepth = 12;
export const entryLimits = {
  "manifest.json": 16 * 1024,
  "history.json": 96 * mib,
  "assets.json": 64 * mib,
  "inspection.json": 4 * mib,
  "recipes.json": 48 * mib,
  "workflow.json": 32 * mib,
  "references.json": 64 * mib,
  "source.litematic": 32 * mib,
  "source.nbt": 32 * mib,
  "source.schematic": 32 * mib,
  "source.schem": 32 * mib,
} as const;
export const maxHistoryBytes = entryLimits["history.json"];

export type EntryName = keyof typeof entryLimits;
export type Entries = Map<EntryName, Uint8Array>;

export const maxArchiveEntries = 8;
export const zipEndBytes = 22;
export { archiveEntryBound } from "./encodedSize.ts";

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb8_8320 : 0);
  return value;
});

function crc32(bytes: Uint8Array): number {
  let value = 0xffff_ffff;
  for (const byte of bytes) value = (value >>> 8) ^ crcTable[(value ^ byte) & 0xff];
  return (value ^ 0xffff_ffff) >>> 0;
}

export class ProjectArchiveBudgetError extends RangeError {
  readonly metric: string;
  readonly value: number;
  readonly limit: number;

  constructor(message: string, metric: string, value: number, limit: number) {
    super(message);
    this.name = "ProjectArchiveBudgetError";
    this.metric = metric;
    this.value = value;
    this.limit = limit;
  }
}

export function checkEntrySize(name: EntryName, size: number) {
  const message = `工程包条目 ${name} 的大小超出限制。`;
  if (size === 0) throw new RangeError(message);
  if (size > entryLimits[name]) throw new ProjectArchiveBudgetError(message, name + " bytes", size, entryLimits[name]);
}

function checkTotalSize(total: number) {
  if (total > maxInflatedBytes) throw new ProjectArchiveBudgetError("工程包解压后最多为 160 MiB。", "inflated ZIP bytes", total, maxInflatedBytes);
}

function checkZipSize(size: number) {
  if (size > MAX_PROJECT_FILE_BYTES) throw new ProjectArchiveBudgetError("工程包文件最多为 128 MiB。", "compressed ZIP bytes", size, maxArchiveBytes);
}

export function writeArchive(entries: Entries): Uint8Array {
  let total = 0;
  const files: Zippable = {};
  for (const [name, bytes] of entries) {
    checkEntrySize(name, bytes.byteLength);
    total += bytes.byteLength;
    files[name] = [bytes, { level: name.startsWith("source.") ? 0 : 3 }];
  }
  checkTotalSize(total);
  const bytes = zipSync(files, { mtime: new Date(1980, 0, 1) });
  checkZipSize(bytes.byteLength);
  return bytes;
}

export function measureArchive(entries: Entries) {
  return measureEncodedArchive(entries, writeArchive(entries));
}

type ArchiveEntry = { name: EntryName; length: number; packed: Uint8Array; method: number; checksum: number };

function invalidZip(): never {
  throw new TypeError("工程包的 ZIP 目录或条目无效。");
}

function inflateEntry({ name, length, packed }: ArchiveEntry): Uint8Array {
  const output = new Uint8Array(length);
  let written = 0;
  const inflate = new Inflate((chunk) => {
    if (written + chunk.byteLength > length) throw new RangeError(`工程包条目 ${name} 超出声明的大小。`);
    output.set(chunk, written);
    written += chunk.byteLength;
  });

  // 4 KiB of compressed input keeps temporary output bounded even if the ZIP
  // lies about the size. Abort as soon as it produces more than declared.
  const chunkSize = 4 * 1024;
  for (let start = 0; start < packed.byteLength; start += chunkSize) {
    const end = Math.min(start + chunkSize, packed.byteLength);
    inflate.push(packed.subarray(start, end), end === packed.byteLength);
  }
  if (written !== length) invalidZip();
  return output;
}

export function readArchive(bytes: Uint8Array): Map<EntryName, () => Uint8Array> {
  if (!(bytes instanceof Uint8Array)) throw new TypeError("工程包必须以 Uint8Array 字节提供。");
  checkZipSize(bytes.byteLength);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  const ascii = (offset: number, length: number) => String.fromCharCode(...bytes.subarray(offset, offset + length));

  // Project archives use a single-disk ZIP with fixed names and no extras,
  // comments, encryption, descriptors, or ZIP64 records.
  const end = bytes.byteLength - zipEndBytes;
  if (end < 0 || u32(end) !== 0x0605_4b50 || u32(end + 4) !== 0 || u16(end + 20) !== 0) invalidZip();
  const count = u16(end + 10);
  const directory = u32(end + 16);
  if (count < 3 || count > maxArchiveEntries || u16(end + 8) !== count || directory + u32(end + 12) !== end) invalidZip();

  const entries = new Map<EntryName, () => Uint8Array>();
  const ranges: { start: number; end: number }[] = [];
  let offset = directory;
  let total = 0;

  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || u32(offset) !== 0x0201_4b50) invalidZip();
    const flags = u16(offset + 8);
    const method = u16(offset + 10);
    const checksum = u32(offset + 16);
    const packedLength = u32(offset + 20);
    const length = u32(offset + 24);
    const nameLength = u16(offset + 28);
    const start = u32(offset + 42);
    const allowedFlags = method === 8 ? 0x0806 : 0x0800;
    if ((flags & ~allowedFlags) !== 0 || (method !== 0 && method !== 8) || packedLength === 0 ||
      nameLength < 1 || nameLength > 16 || offset + 46 + nameLength > end ||
      u32(offset + 30) !== 0 || u16(offset + 34) !== 0) invalidZip();
    const name = ascii(offset + 46, nameLength) as EntryName;
    if (!Object.hasOwn(entryLimits, name) || entries.has(name)) {
      throw new TypeError("工程包含未允许或重复的 ZIP 条目名称。");
    }
    checkEntrySize(name, length);
    total += length;
    checkTotalSize(total);

    const dataOffset = start + 30 + nameLength;
    const dataEnd = dataOffset + packedLength;
    if (dataEnd > directory || u32(start) !== 0x0403_4b50 || u16(start + 6) !== flags ||
      u16(start + 8) !== method || u32(start + 14) !== checksum || u32(start + 18) !== packedLength ||
      u32(start + 22) !== length || u16(start + 26) !== nameLength || u16(start + 28) !== 0 ||
      ascii(start + 30, nameLength) !== name || (method === 0 && packedLength !== length)) invalidZip();

    const entry = { name, length, packed: bytes.subarray(dataOffset, dataEnd), method, checksum };
    entries.set(name, () => {
      const unpacked = entry.method === 0 ? new Uint8Array(entry.packed) : inflateEntry(entry);
      if (crc32(unpacked) !== entry.checksum) throw new TypeError(`工程包条目 ${entry.name} 的 CRC 校验失败。`);
      return unpacked;
    });
    ranges.push({ start, end: dataEnd });
    offset += 46 + nameLength;
  }

  // Every byte before the directory must belong to one listed local entry.
  let position = 0;
  for (const range of ranges.sort((first, second) => first.start - second.start)) {
    if (range.start !== position) invalidZip();
    position = range.end;
  }
  if (offset !== end || position !== directory || !entries.has("manifest.json") ||
    !entries.has("history.json") || !entries.has("assets.json")) invalidZip();
  return entries;
}
