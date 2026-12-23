import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  V6_SITE_TYPE_MIN, V6_SITE_TYPE_MAX, byteView, checkedV6Length, checkRecordRawLength, compareBytes, decodeRecordChunks, decodeRecordHeader,
  encodeRecord, hashToBytes, isDirectoryRecordType, isOptionalRecordType, MAX_V6_FILE_BYTES, MAX_V6_IO_BYTES, recordRef,
  sameRecordRef, V6_DIRECTORY_INNER, V6_DIRECTORY_LEAF, V6_RECORD_HEADER_BYTES,
  type DataRecord, type Hash, type RecordHeader, type RecordReader, type RecordRef,
} from "./v6Records.ts";

export type { DataRecord, Hash, RecordReader, RecordRef } from "./v6Records.ts";

/** A stable seekable snapshot. Reads return exactly the requested bytes. */
export interface ByteSource {
  readonly length: bigint;
  read(offset: bigint, length: number): Promise<Uint8Array>;
}

/** Writes are ordered. Each write consumes its bytes before resolving. */
export interface ByteSink {
  /** Optional tap for staging verified project records in a shared content pool. */
  record?(ref: RecordRef, raw: Uint8Array): Promise<void>;
  write(data: Uint8Array): Promise<void>;
  finish(): Promise<void>;
  abort(): Promise<void>;
}

export interface FileLimits {
  readonly maxFileBytes: bigint;
  readonly maxExpandedBytes: bigint;
  readonly maxRecords: number;
  readonly maxDirectoryBytes: bigint;
}

export const DEFAULT_V6_FILE_LIMITS: FileLimits = Object.freeze({
  maxFileBytes: MAX_V6_FILE_BYTES,
  maxExpandedBytes: 4n * 1024n ** 3n,
  maxRecords: 1_000_000,
  maxDirectoryBytes: 128n * 1024n ** 2n,
});
export const WEB_V6_FILE_LIMITS: FileLimits = Object.freeze({
  ...DEFAULT_V6_FILE_LIMITS,
  maxFileBytes: 128n * 1024n ** 2n,
});

export const V6_PROJECT_MAGIC = "VOXPROJ6";
export const V6_PAGE_MAGIC = "VOXPAGE1";
export const V6_SITE_MAGIC = "VOXSITE1";
export const V6_PAGE_KEEP_OPTIONAL_FLAG = 0x1;
export const V6_HEADER_BYTES = 16;
export const V6_TRAILER_BYTES = 96;
export const V6_DIRECTORY_FANOUT = 1024;
export const MAX_V6_REFERENCE_DEPTH = 128;

const trailerMagic = "VOXEND01";
const encoder = new TextEncoder();
const leafRowBytes = 48;
const innerRowBytes = 80;
const hashBytes = 32;
const hashesPerBlock = 1024;

export type ContainerMagic = typeof V6_PROJECT_MAGIC | typeof V6_PAGE_MAGIC | typeof V6_SITE_MAGIC;
export type ContainerHeader = Readonly<{
  magic: ContainerMagic; version: number; requiredFlags: number; optionalFlags: number;
}>;
export type ContainerTrailer = Readonly<{
  rootOffset: number; rootSpan: number; rootHash: Hash; manifestHash: Hash; recordCount: number;
}>;
export type ContainerReceipt = Readonly<{ byteLength: bigint; sha256: Hash }>;

interface ContainerWriteOptions {
  readonly pageKeep?: boolean;
  readonly magic: ContainerMagic;
  readonly limits?: Partial<FileLimits>;
  readonly signal?: AbortSignal;
}

export interface WriteV6ContainerOptions extends ContainerWriteOptions {
  readonly manifestHash: Hash | (() => Hash);
  readonly records: Iterable<DataRecord> | AsyncIterable<DataRecord>;
}

export interface WriteV6ContainerSyncOptions extends WriteV6ContainerOptions {
  readonly records: Iterable<DataRecord>;
}

export type InternV6Record = (type: number, raw: Uint8Array) => Promise<RecordRef>;

export interface WriteV6RecordStreamOptions extends ContainerWriteOptions {
  /** Await each intern before submitting another record or returning the manifest hash. */
  readonly produce: (intern: InternV6Record) => Promise<Hash>;
}

export interface OpenV6ContainerOptions {
  readonly magic?: ContainerMagic;
  readonly limits?: Partial<FileLimits>;
  readonly signal?: AbortSignal;
  readonly verification?: "full" | "lazy";
}

export interface OpenV6Container extends ContainerHeader {
  readonly byteLength: bigint;
  readonly manifestHash: Hash;
  readonly recordCount: number;
  readonly verified: boolean;
  readonly readonlyReason: string | null;
  readonly readRecord: RecordReader;
  readRecordByHash(hash: Hash, signal?: AbortSignal): Promise<{ header: RecordHeader; raw: Uint8Array }>;
  verifyAll(signal?: AbortSignal): Promise<void>;
}

export interface OpenV6ContainerSyncOptions extends OpenV6ContainerOptions {
  readonly verification?: "full";
}

export interface OpenV6ContainerSync extends Omit<OpenV6Container, "verified" | "readRecord" | "readRecordByHash" | "verifyAll"> {
  readonly verified: true;
  readonly readRecord: (ref: RecordRef) => Uint8Array;
  readRecordByHash(hash: Hash, signal?: AbortSignal): { header: RecordHeader; raw: Uint8Array };
  verifyAll(signal?: AbortSignal): void;
}

function fileLimits(overrides?: Partial<FileLimits>, maximum = DEFAULT_V6_FILE_LIMITS): FileLimits {
  const limits = { ...maximum, ...overrides };
  const keys = ["maxFileBytes", "maxExpandedBytes", "maxDirectoryBytes"] as const;
  for (const key of keys) {
    const value = limits[key];
    if (typeof value !== "bigint" || value < 0n || value > maximum[key]) {
      throw new RangeError(`Invalid v6 file limit ${key}`);
    }
  }
  if (!Number.isSafeInteger(limits.maxRecords) || limits.maxRecords < 0 || limits.maxRecords > maximum.maxRecords) {
    throw new RangeError("Invalid v6 file record limit");
  }
  return limits;
}

function versionOf(magic: string): number {
  if (magic === V6_PROJECT_MAGIC) return 6;
  if (magic === V6_PAGE_MAGIC) return 1;
  if (magic === V6_SITE_MAGIC) return 1;
  throw new TypeError("Unsupported v6 container magic");
}

function asciiMagic(bytes: Uint8Array): string {
  return String.fromCharCode(...bytes.subarray(0, 8));
}

export function encodeV6Header(magic: ContainerMagic, pageKeep = false): Uint8Array {
  const version = versionOf(magic);
  const bytes = new Uint8Array(V6_HEADER_BYTES);
  bytes.set(encoder.encode(magic));
  if (pageKeep) {
    if (magic !== V6_PAGE_MAGIC) throw new TypeError("keep requires VOXPAGE1");
    byteView(bytes).setUint32(12, V6_PAGE_KEEP_OPTIONAL_FLAG, true);
  }
  byteView(bytes).setUint16(8, version, true);
  return bytes;
}

export function decodeV6Header(bytes: Uint8Array): ContainerHeader {
  if (bytes.length !== V6_HEADER_BYTES) throw new TypeError("Invalid v6 container header size");
  const magic = asciiMagic(bytes);
  const expectedVersion = versionOf(magic);
  const view = byteView(bytes);
  const version = view.getUint16(8, true);
  const requiredFlags = view.getUint16(10, true);
  const optionalFlags = view.getUint32(12, true);
  if (version !== expectedVersion) throw new TypeError("Unsupported v6 container version");
  if (requiredFlags !== 0) throw new TypeError("Unsupported v6 required feature flags");
  return { magic: magic as ContainerMagic, version, requiredFlags, optionalFlags };
}

export function encodeV6Trailer(trailer: ContainerTrailer): Uint8Array {
  const { rootOffset, rootSpan, rootHash, manifestHash, recordCount } = trailer;
  for (const value of [rootOffset, rootSpan, recordCount]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("Invalid v6 trailer integer");
  }
  const bytes = new Uint8Array(V6_TRAILER_BYTES);
  bytes.set(encoder.encode(trailerMagic));
  const view = byteView(bytes);
  view.setBigUint64(8, BigInt(rootOffset), true);
  view.setBigUint64(16, BigInt(rootSpan), true);
  bytes.set(hashToBytes(rootHash), 24);
  bytes.set(hashToBytes(manifestHash), 56);
  view.setBigUint64(88, BigInt(recordCount), true);
  decodeV6Trailer(bytes);
  return bytes;
}

export function decodeV6Trailer(bytes: Uint8Array): ContainerTrailer {
  if (bytes.length !== V6_TRAILER_BYTES || asciiMagic(bytes) !== trailerMagic) throw new TypeError("Invalid v6 trailer");
  const view = byteView(bytes);
  const rootOffset = checkedV6Length(view.getBigUint64(8, true), MAX_V6_FILE_BYTES, "root offset");
  const rootSpan = checkedV6Length(view.getBigUint64(16, true), MAX_V6_FILE_BYTES, "root span");
  if (rootOffset < V6_HEADER_BYTES || rootSpan < V6_RECORD_HEADER_BYTES) throw new RangeError("Invalid v6 root region");
  const rootHash = bytesToHex(bytes.subarray(24, 56));
  const manifestHash = bytesToHex(bytes.subarray(56, 88));
  const recordCount = checkedV6Length(view.getBigUint64(88, true), BigInt(DEFAULT_V6_FILE_LIMITS.maxRecords), "record count");
  if (recordCount === 0) throw new RangeError("Missing v6 data records");
  return { rootOffset, rootSpan, rootHash, manifestHash, recordCount };
}

type Span = { offset: number; span: number };
type NodePointer = Span & { firstKey: Uint8Array; hash: Hash };

function checkRegion(offset: bigint, span: bigint, upper: bigint): void {
  if (offset < BigInt(V6_HEADER_BYTES) || span < BigInt(V6_RECORD_HEADER_BYTES) || offset + span > upper) {
    throw new RangeError("Invalid v6 record region");
  }
}

/** Tracks unique verified hashes without retaining one JS object or string per record. */
export class SeenRecords {
  readonly #blocks: Uint8Array[] = [];
  #slots = new Uint32Array(16);
  #count = 0;

  get count(): number { return this.#count; }

  #key(index: number): Uint8Array {
    const at = (index % hashesPerBlock) * hashBytes;
    return this.#blocks[Math.floor(index / hashesPerBlock)].subarray(at, at + hashBytes);
  }

  #slot(key: Uint8Array): number {
    const mask = this.#slots.length - 1;
    let slot = byteView(key).getUint32(0, true) & mask;
    while (this.#slots[slot] && compareBytes(this.#key(this.#slots[slot] - 1), key) !== 0) {
      slot = (slot + 1) & mask;
    }
    return slot;
  }

  add(hash: Hash): boolean {
    const key = hashToBytes(hash);
    let slot = this.#slot(key);
    if (this.#slots[slot]) return false;
    if (this.#count * 4 >= this.#slots.length * 3) {
      this.#slots = new Uint32Array(this.#slots.length * 2);
      for (let index = 0; index < this.#count; index++) this.#slots[this.#slot(this.#key(index))] = index + 1;
      slot = this.#slot(key);
    }
    if (this.#count % hashesPerBlock === 0) this.#blocks.push(new Uint8Array(hashesPerBlock * hashBytes));
    this.#key(this.#count).set(key);
    this.#slots[slot] = ++this.#count;
    return true;
  }
}

/** Data rows retain 32 digest bytes and two 32-bit positions each. */
class DataIndex {
  private rows: Uint8Array;
  private view: DataView;
  private readonly maxRecords: number;
  count = 0;

  constructor(maxRecords: number, capacity: number) {
    this.maxRecords = maxRecords;
    this.rows = new Uint8Array(capacity * 40);
    this.view = byteView(this.rows);
  }

  append(key: Uint8Array, offset: number, span: number): void {
    if (this.count === this.maxRecords) throw new RangeError("V6 data record count exceeds limit");
    if (this.count * 40 === this.rows.length) {
      const capacity = Math.min(this.maxRecords, Math.max(16, this.count * 2));
      const rows = new Uint8Array(capacity * 40);
      rows.set(this.rows);
      this.rows = rows;
      this.view = byteView(rows);
    }
    const at = this.count++ * 40;
    this.rows.set(key, at);
    this.view.setUint32(at + 32, offset, true);
    this.view.setUint32(at + 36, span, true);
  }

  key(index: number): Uint8Array { return this.rows.subarray(index * 40, index * 40 + hashBytes); }
  offset(index: number): number { return this.view.getUint32(index * 40 + 32, true); }
  span(index: number): number { return this.view.getUint32(index * 40 + 36, true); }

  private compareRows(a: number, b: number): number {
    const startA = a * 40;
    const startB = b * 40;
    for (let i = 0; i < hashBytes; i += 4) {
      const order = this.view.getUint32(startA + i) - this.view.getUint32(startB + i);
      if (order !== 0) return order;
    }
    return 0;
  }

  byHashOrder(): Uint32Array {
    const order = Uint32Array.from({ length: this.count }, (_, i) => i).sort((a, b) => this.compareRows(a, b));
    for (let i = 1; i < order.length; i++) {
      if (this.compareRows(order[i - 1], order[i]) === 0) throw new TypeError("Duplicate v6 data record hash");
    }
    return order;
  }

  byOffsetOrder(): Uint32Array {
    return Uint32Array.from({ length: this.count }, (_, i) => i).sort((a, b) => this.offset(a) - this.offset(b));
  }

  find(key: Uint8Array, order?: Uint32Array): number {
    let low = 0;
    let high = this.count;
    while (low < high) {
      const mid = low + ((high - low) >>> 1);
      if (compareBytes(this.key(order ? order[mid] : mid), key) < 0) low = mid + 1;
      else high = mid;
    }
    if (low === this.count) return -1;
    const row = order ? order[low] : low;
    return compareBytes(this.key(row), key) === 0 ? row : -1;
  }

  requireManifest(hash: Hash, order?: Uint32Array): void {
    if (this.find(hashToBytes(hash), order) < 0) throw new TypeError("Missing v6 manifest record");
  }
}

class DirectorySpans {
  private readonly limit: bigint;
  private spans = new Uint32Array(32);
  private count = 0;
  private storedBytes = 0n;
  rawBytes = 0n;

  constructor(limit: bigint) { this.limit = limit; }

  add({ offset, span }: Span): void {
    this.storedBytes += BigInt(span);
    this.checkLimit(this.storedBytes);
    if (this.count * 2 === this.spans.length) {
      const next = new Uint32Array(this.spans.length * 2);
      next.set(this.spans);
      this.spans = next;
    }
    const at = this.count++ * 2;
    this.spans[at] = offset;
    this.spans[at + 1] = span;
  }

  addRaw(size: number): void {
    this.rawBytes += BigInt(size);
    this.checkLimit(this.rawBytes);
  }

  private checkLimit(value: bigint): void {
    if (value > this.limit) throw new RangeError("V6 directory exceeds byte limit");
  }

  checkLayout(start: number, end: number): void {
    const order = Uint32Array.from({ length: this.count }, (_, i) => i * 2)
      .sort((a, b) => this.spans[a] - this.spans[b]);
    let offset = start;
    for (const at of order) {
      if (this.spans[at] !== offset) throw new TypeError("V6 directory has an overlapping region or gap");
      offset += this.spans[at + 1];
    }
    if (offset !== end) throw new TypeError("V6 directory has an overlapping region or gap");
  }
}

class ContainerOutput {
  private readonly digest = sha256.create();
  private readonly buffer = new Uint8Array(MAX_V6_IO_BYTES);
  private readonly sink: ByteSink;
  private readonly limit: bigint;
  private readonly signal?: AbortSignal;
  private length = 0n;
  private buffered = 0;

  constructor(sink: ByteSink, limit: bigint, signal?: AbortSignal) {
    this.sink = sink;
    this.limit = limit;
    this.signal = signal;
  }

  get offset(): number { return Number(this.length); }

  async write(bytes: Uint8Array): Promise<void> {
    const end = checkedOutputEnd(this.length, bytes.length, this.limit);
    let start = 0;
    while (start < bytes.length) {
      this.signal?.throwIfAborted();
      const size = Math.min(bytes.length - start, this.buffer.length - this.buffered);
      this.buffer.set(bytes.subarray(start, start + size), this.buffered);
      this.buffered += size;
      start += size;
      if (this.buffered === this.buffer.length) await this.flush();
    }
    this.signal?.throwIfAborted();
    this.length = end;
  }

  async finish(): Promise<ContainerReceipt> {
    this.signal?.throwIfAborted();
    if (this.buffered > 0) await this.flush();
    await this.sink.finish();
    return { byteLength: this.length, sha256: bytesToHex(this.digest.digest()) };
  }

  private async flush(): Promise<void> {
    const bytes = this.buffer.slice(0, this.buffered);
    this.digest.update(bytes);
    await this.sink.write(bytes);
    this.signal?.throwIfAborted();
    this.buffered = 0;
  }
}

function checkedOutputEnd(offset: bigint, size: number, limit: bigint): bigint {
  const end = offset + BigInt(size);
  if (end > limit) outputBudgetExceeded("V6 file exceeds byte limit");
  return end;
}

function outputBudgetExceeded(message: string): never {
  throw Object.assign(new RangeError(message), { code: "history_budget_exceeded" });
}

/** Keep a bounded number of blocks even for files containing many small records. */
class ContainerBuffer {
  private readonly blocks: Uint8Array[] = [];
  private readonly limit: bigint;
  private length = 0;

  constructor(limit: bigint) { this.limit = limit; }

  get offset(): number { return this.length; }

  write(bytes: Uint8Array): void {
    const end = Number(checkedOutputEnd(BigInt(this.length), bytes.length, this.limit));
    let start = 0;
    while (this.length < end) {
      const at = this.length % MAX_V6_IO_BYTES;
      if (at === 0) {
        const capacity = Math.min(MAX_V6_IO_BYTES, Number(this.limit) - this.length);
        this.blocks.push(new Uint8Array(capacity));
      }
      const block = this.blocks[this.blocks.length - 1];
      const size = Math.min(end - this.length, block.length - at);
      block.set(bytes.subarray(start, start + size), at);
      start += size;
      this.length += size;
    }
  }

  finish(): Uint8Array {
    const bytes = new Uint8Array(this.length);
    let offset = 0;
    for (const block of this.blocks) {
      const size = Math.min(block.length, bytes.length - offset);
      bytes.set(block.subarray(0, size), offset);
      offset += size;
    }
    return bytes;
  }
}

/** Directory nodes are emitted after data, children before parents. */
class DirectoryWriter {
  private readonly start: number;
  private readonly maxBytes: bigint;
  private readonly maxExpandedBytes: bigint;
  private offset: number;
  private expanded = 0n;

  constructor(start: number, maxBytes: bigint, maxExpandedBytes: bigint) {
    this.start = this.offset = start;
    this.maxBytes = maxBytes;
    this.maxExpandedBytes = maxExpandedBytes;
  }

  private *emitNode(type: number, raw: Uint8Array): Generator<Uint8Array, NodePointer> {
    this.expanded += BigInt(raw.length);
    if (this.expanded > this.maxExpandedBytes) outputBudgetExceeded("V6 expanded file exceeds byte limit");
    const { ref, header, stored } = encodeRecord({ type, raw, codec: 0 });
    const offset = this.offset;
    const span = header.length + stored.length;
    if (BigInt(offset - this.start + span) > this.maxBytes) outputBudgetExceeded("V6 directory exceeds byte limit");
    yield header;
    yield stored;
    this.offset += span;
    return { offset, span, firstKey: raw.slice(4, 36), hash: ref.hash };
  }

  *write(data: DataIndex, order: Uint32Array): Generator<Uint8Array, NodePointer> {
    let level: NodePointer[] = [];
    for (let start = 0; start < order.length; start += V6_DIRECTORY_FANOUT) {
      const size = Math.min(order.length - start, V6_DIRECTORY_FANOUT);
      const raw = encodeV6DirectoryNode(V6_DIRECTORY_LEAF, size, i => {
        const row = order[start + i];
        return { key: data.key(row), offset: BigInt(data.offset(row)), span: BigInt(data.span(row)) };
      });
      level.push(yield* this.emitNode(V6_DIRECTORY_LEAF, raw));
    }
    while (level.length > 1) {
      const next: NodePointer[] = [];
      for (let start = 0; start < level.length; start += V6_DIRECTORY_FANOUT) {
        const size = Math.min(level.length - start, V6_DIRECTORY_FANOUT);
        const raw = encodeV6DirectoryNode(V6_DIRECTORY_INNER, size, i => {
          const child = level[start + i];
          return {
            key: child.firstKey, childHash: hashToBytes(child.hash), offset: BigInt(child.offset), span: BigInt(child.span),
          };
        });
        next.push(yield* this.emitNode(V6_DIRECTORY_INNER, raw));
      }
      level = next;
    }
    return level[0];
  }
}

// Only site containers opt into this family. Site metadata uses codec 0 and
// the same VSREC1 + little-endian type domain as ordinary project records.
function siteType(type: number) {
  return Number.isInteger(type) && type >= V6_SITE_TYPE_MIN && type <= V6_SITE_TYPE_MAX;
}

function siteRef(type: number, raw: Uint8Array): RecordRef {
  const domain = encoder.encode("VSREC1\0\0");
  byteView(domain).setUint16(6, type, true);
  return { type, rawBytes: raw.length, hash: bytesToHex(sha256.create().update(domain).update(raw).digest()) };
}

function encodeSiteRecord(type: number, stored: Uint8Array) {
  const ref = siteRef(type, stored);
  const header = new Uint8Array(V6_RECORD_HEADER_BYTES);
  const view = byteView(header);
  view.setUint16(0, type, true);
  view.setBigUint64(8, BigInt(stored.length), true);
  view.setBigUint64(16, BigInt(stored.length), true);
  header.set(hashToBytes(ref.hash), 24);
  return { ref, header, stored };
}

class ContainerWriter {
  private readonly site: boolean;
  private readonly data: DataIndex;
  private readonly limits: FileLimits;
  private expanded = 0n;

  constructor(limits: FileLimits, magic: ContainerMagic) {
    this.site = magic === V6_SITE_MAGIC;
    this.limits = limits;
    this.data = new DataIndex(limits.maxRecords, 0);
  }

  prepareRecord(record: DataRecord, offset: number, seen?: SeenRecords): { ref: RecordRef; chunks: Uint8Array[] } {
    const { type, raw } = record;
    if (isDirectoryRecordType(type)) throw new TypeError("Directory record in v6 data region");
    if (!(raw instanceof Uint8Array)) throw new TypeError("Expected raw v6 record bytes");
    const site = this.site && siteType(type);
    checkRecordRawLength(site ? 2 : type, raw.byteLength);
    if (site && record.codec) throw new TypeError("Unsupported site metadata compression");
    let captured: Uint8Array | undefined;
    if (seen) {
      captured = new Uint8Array(raw);
      const ref = site ? siteRef(type, captured) : recordRef(type, captured);
      if (!seen.add(ref.hash)) return { ref, chunks: [] };
    }
    if (this.data.count >= this.limits.maxRecords) outputBudgetExceeded("V6 data record count exceeds limit");
    this.expanded += BigInt(raw.byteLength);
    if (this.expanded > this.limits.maxExpandedBytes) outputBudgetExceeded("V6 expanded file exceeds byte limit");
    const bytes = captured ?? new Uint8Array(raw);
    const { ref, header, stored } = site ? encodeSiteRecord(type, bytes) : encodeRecord({ type, raw: bytes, codec: record.codec });
    this.data.append(hashToBytes(ref.hash), offset, header.length + stored.length);
    return { ref, chunks: [header, stored] };
  }

  *finish(offset: number, manifestHash: Hash): Generator<Uint8Array, void> {
    const order = this.data.byHashOrder();
    this.data.requireManifest(manifestHash, order);
    const directory = new DirectoryWriter(offset, this.limits.maxDirectoryBytes, this.limits.maxExpandedBytes - this.expanded);
    const root = yield* directory.write(this.data, order);
    yield encodeV6Trailer({
      rootOffset: root.offset, rootSpan: root.span, rootHash: root.hash, manifestHash, recordCount: this.data.count,
    });
  }
}

function resolveManifestHash(options: WriteV6ContainerOptions): Hash {
  return typeof options.manifestHash === "function" ? options.manifestHash() : options.manifestHash;
}

export async function writeV6Container(options: WriteV6ContainerOptions, sink: ByteSink): Promise<ContainerReceipt> {
  const { records } = options;
  return writeContainer(options, sink, async write => {
    for await (const record of records) await write(record);
    return resolveManifestHash(options);
  });
}

/** Write a canonical v6 container within the non-streaming Web file limits. */
export function writeV6ContainerSync(options: WriteV6ContainerSyncOptions): Uint8Array {
  const { magic, signal } = options;
  signal?.throwIfAborted();
  const limits = fileLimits(options.limits, WEB_V6_FILE_LIMITS);
  const out = new ContainerBuffer(limits.maxFileBytes);
  const writer = new ContainerWriter(limits, magic);
  out.write(encodeV6Header(magic, options.pageKeep));
  for (const record of options.records) {
    signal?.throwIfAborted();
    const { chunks } = writer.prepareRecord(record, out.offset);
    for (const chunk of chunks) out.write(chunk);
  }
  signal?.throwIfAborted();
  const manifestHash = resolveManifestHash(options);
  signal?.throwIfAborted();
  for (const chunk of writer.finish(out.offset, manifestHash)) out.write(chunk);
  return out.finish();
}

/** Emit unique records in first-occurrence order as a producer discovers them. */
export async function writeV6RecordStream(options: WriteV6RecordStreamOptions, sink: ByteSink): Promise<ContainerReceipt> {
  return writeContainer(options, sink, async write => {
    options.signal?.throwIfAborted();
    const manifestHash = await runRecordProducer(options.produce, write);
    options.signal?.throwIfAborted();
    return manifestHash;
  });
}

type WriteDataRecord = (record: DataRecord, seen?: SeenRecords) => Promise<RecordRef>;
type PendingSubmission = { result?: Promise<RecordRef> };

async function runRecordProducer(produce: WriteV6RecordStreamOptions["produce"], write: WriteDataRecord): Promise<Hash> {
  let active: { write: WriteDataRecord; seen: SeenRecords } | undefined = { write, seen: new SeenRecords() };
  let pending: PendingSubmission | undefined;
  let failure: { error: unknown } | undefined;

  function remember(error: unknown): unknown {
    failure ??= { error };
    return failure.error;
  }

  // Observe rejected submissions even if the producer discards their promises.
  function observed(result: Promise<RecordRef>): Promise<RecordRef> {
    void result.catch(() => {});
    return result;
  }

  function intern(type: number, raw: Uint8Array): Promise<RecordRef> {
    if (!active) return observed(Promise.reject(new TypeError("V6 record producer is closed")));
    if (failure) return observed(Promise.reject(failure.error));
    if (pending) return observed(Promise.reject(remember(new TypeError("V6 record producer must await each intern"))));

    // Mark the slot before entering the writer, which can synchronously call the sink.
    const call: PendingSubmission = {};
    pending = call;
    call.result = active.write({ type, raw }, active.seen)
      .catch(error => { throw remember(error); })
      .finally(() => { pending = undefined; });
    return observed(call.result);
  }

  try {
    const manifestHash = await produce(intern);
    if (pending) throw new TypeError("V6 record producer must await each intern");
    if (failure) throw failure.error;
    return manifestHash;
  } catch (error) {
    throw remember(error);
  } finally {
    active = undefined;
    // A producer can return or throw while a sink write is pending. Let that write settle before abort.
    await pending?.result?.catch(() => {});
  }
}

async function writeContainer(options: ContainerWriteOptions, sink: ByteSink,
  produce: (write: WriteDataRecord) => Promise<Hash>): Promise<ContainerReceipt> {
  const { magic, signal } = options;
  try {
    signal?.throwIfAborted();
    const limits = fileLimits(options.limits);
    const out = new ContainerOutput(sink, limits.maxFileBytes, signal);
    const writer = new ContainerWriter(limits, magic);
    await out.write(encodeV6Header(magic, options.pageKeep));
    const manifestHash = await produce(async (record, seen) => {
      signal?.throwIfAborted();
      const { ref, chunks } = writer.prepareRecord(record, out.offset, seen);
      if (chunks.length && sink.record) await sink.record(ref, new Uint8Array(record.raw));
      for (const chunk of chunks) await out.write(chunk);
      return ref;
    });
    for (const chunk of writer.finish(out.offset, manifestHash)) await out.write(chunk);
    return await out.finish();
  } catch (error) {
    try {
      await sink.abort();
    } catch (abortError) {
      throw new AggregateError([error, abortError], "V6 write failed and the sink could not abort");
    }
    throw error;
  }
}

// Both input transports supply exact regions to the same wire-format parser.
type ContainerRead<T> = Generator<[offset: bigint, length: number], T, Uint8Array>;

function checkedReadEnd(offset: bigint, size: number, length: bigint): bigint {
  const end = offset + BigInt(size);
  if (offset < 0n || size > MAX_V6_IO_BYTES || end > length) throw new RangeError("Invalid v6 source read region");
  return end;
}

function* readRecordHeader({ offset, span }: Span, site = false): ContainerRead<RecordHeader> {
  const bytes = yield [BigInt(offset), V6_RECORD_HEADER_BYTES];
  const type = byteView(bytes).getUint16(0, true);
  if (site && siteType(type)) {
    const view = byteView(bytes);
    const rawBytes = span - V6_RECORD_HEADER_BYTES;
    checkRecordRawLength(2, rawBytes);
    if (bytes.subarray(2, 8).some(Boolean) || view.getBigUint64(8, true) !== BigInt(rawBytes) ||
        view.getBigUint64(16, true) !== BigInt(rawBytes)) throw new TypeError("Invalid site record header");
    return { type, codec: 0, rawBytes, storedBytes: rawBytes, hash: bytesToHex(bytes.subarray(24)) };
  }
  const header = decodeRecordHeader(bytes);
  if (header.storedBytes !== span - V6_RECORD_HEADER_BYTES) throw new TypeError("V6 record span disagrees with its header");
  return header;
}

function* readRecordPayload({ offset }: Span, header: RecordHeader): ContainerRead<Uint8Array> {
  if (siteType(header.type)) {
    const raw = new Uint8Array(header.rawBytes);
    for (let at = 0; at < raw.length; at += MAX_V6_IO_BYTES) {
      raw.set(yield [BigInt(offset + V6_RECORD_HEADER_BYTES + at), Math.min(MAX_V6_IO_BYTES, raw.length - at)], at);
    }
    if (siteRef(header.type, raw).hash !== header.hash) throw new TypeError("Invalid site record SHA-256");
    return raw;
  }
  const decoder = decodeRecordChunks(header);
  let next = decoder.next();
  let position = BigInt(offset) + BigInt(V6_RECORD_HEADER_BYTES);
  while (!next.done) {
    const size = next.value;
    next = decoder.next(yield [position, size]);
    position += BigInt(size);
  }
  return next.value;
}

class ContainerInput {
  readonly length: bigint;
  private readonly source: ByteSource;
  private readonly signal?: AbortSignal;
  private readonly readAheadEnd?: bigint;
  private buffer: Uint8Array = new Uint8Array();
  private bufferStart = 0n;

  constructor(source: ByteSource, length: bigint, signal?: AbortSignal, readAheadEnd?: bigint) {
    this.source = source;
    this.length = length;
    this.signal = signal;
    this.readAheadEnd = readAheadEnd;
  }

  sequential(end: number): ContainerInput {
    return new ContainerInput(this.source, this.length, this.signal, BigInt(end));
  }

  private checkpoint(signal?: AbortSignal): void {
    this.signal?.throwIfAborted();
    signal?.throwIfAborted();
  }

  async run<T>(parser: ContainerRead<T>, signal?: AbortSignal): Promise<T> {
    this.checkpoint(signal);
    let next = parser.next();
    while (!next.done) {
      const [offset, length] = next.value;
      next = parser.next(await this.read(offset, length, signal));
    }
    this.checkpoint(signal);
    return next.value;
  }

  private async read(offset: bigint, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    this.checkpoint(signal);
    const end = checkedReadEnd(offset, length, this.length);
    if (this.readAheadEnd !== undefined && end <= this.readAheadEnd) {
      if (offset < this.bufferStart || end > this.bufferStart + BigInt(this.buffer.length)) {
        const size = Math.min(MAX_V6_IO_BYTES, Number(this.readAheadEnd - offset));
        this.buffer = new Uint8Array(await this.readSource(offset, size, signal));
        this.bufferStart = offset;
      }
      const at = Number(offset - this.bufferStart);
      return this.buffer.subarray(at, at + length);
    }
    return this.readSource(offset, length, signal);
  }

  private async readSource(offset: bigint, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    const bytes = await this.source.read(offset, length);
    this.checkpoint(signal);
    if (!(bytes instanceof Uint8Array) || bytes.length !== length) throw new TypeError("Truncated v6 source read");
    return bytes;
  }
}

export type DirectoryRow = Readonly<{ key: Uint8Array; childHash?: Uint8Array; offset: bigint; span: bigint }>;

function directoryRowBytes(type: number): number {
  if (type === V6_DIRECTORY_LEAF) return leafRowBytes;
  if (type === V6_DIRECTORY_INNER) return innerRowBytes;
  throw new TypeError("Invalid v6 directory node type");
}

function checkDirectoryCount(count: number): void {
  if (!Number.isInteger(count) || count <= 0 || count > V6_DIRECTORY_FANOUT) {
    throw new TypeError("Invalid v6 directory node item count");
  }
}

function checkKeyOrder(previous: Uint8Array, key: Uint8Array): void {
  if (compareBytes(previous, key) >= 0) throw new TypeError("V6 directory keys are unsorted or duplicated");
}

export function encodeV6DirectoryNode(type: number, count: number, rowAt: (index: number) => DirectoryRow): Uint8Array {
  const rowBytes = directoryRowBytes(type);
  checkDirectoryCount(count);
  const raw = new Uint8Array(4 + count * rowBytes);
  const view = byteView(raw);
  view.setUint32(0, count, true);
  for (let i = 0; i < count; i++) {
    const at = 4 + i * rowBytes;
    const row = rowAt(i);
    if (row.key.length !== hashBytes ||
        (type === V6_DIRECTORY_INNER ? row.childHash?.length !== hashBytes : row.childHash !== undefined)) {
      throw new TypeError("Invalid v6 directory key or child hash");
    }
    if (i > 0) checkKeyOrder(raw.subarray(at - rowBytes, at - rowBytes + hashBytes), row.key);
    checkRegion(row.offset, row.span, MAX_V6_FILE_BYTES);
    raw.set(row.key, at);
    if (row.childHash) raw.set(row.childHash, at + hashBytes);
    view.setBigUint64(at + rowBytes - 16, row.offset, true);
    view.setBigUint64(at + rowBytes - 8, row.span, true);
  }
  return raw;
}

export function decodeV6DirectoryNode(type: number, raw: Uint8Array): {
  count: number; firstKey: Uint8Array; rows(): IterableIterator<DirectoryRow>;
} {
  const rowBytes = directoryRowBytes(type);
  if (raw.length < 4) throw new TypeError("Invalid v6 directory node size");
  const view = byteView(raw);
  const count = view.getUint32(0, true);
  checkDirectoryCount(count);
  if (raw.length !== 4 + count * rowBytes) throw new TypeError("Invalid v6 directory node size");
  for (let at = 4 + rowBytes; at < raw.length; at += rowBytes) {
    checkKeyOrder(raw.subarray(at - rowBytes, at - rowBytes + hashBytes), raw.subarray(at, at + hashBytes));
  }
  return {
    count,
    firstKey: raw.subarray(4, 4 + hashBytes),
    *rows() {
      for (let at = 4; at < raw.length; at += rowBytes) {
        yield {
          key: raw.subarray(at, at + hashBytes),
          childHash: type === V6_DIRECTORY_INNER ? raw.subarray(at + hashBytes, at + 2 * hashBytes) : undefined,
          offset: view.getBigUint64(at + rowBytes - 16, true),
          span: view.getBigUint64(at + rowBytes - 8, true),
        };
      }
    },
  };
}

class DirectoryReader {
  private readonly trailerAt: bigint;
  private readonly directory: DirectorySpans;
  private readonly data: DataIndex;
  private readonly maxExpandedBytes: bigint;

  constructor(trailerAt: bigint, count: number, limits: FileLimits) {
    this.trailerAt = trailerAt;
    this.directory = new DirectorySpans(limits.maxDirectoryBytes);
    this.data = new DataIndex(count, count);
    this.maxExpandedBytes = limits.maxExpandedBytes;
  }

  *open(trailer: ContainerTrailer): ContainerRead<{ index: DataIndex; physicalOrder: Uint32Array; directoryRawBytes: bigint; dataEnd: number }> {
    const { rootOffset, rootSpan, rootHash, manifestHash, recordCount } = trailer;
    yield* this.visit({ offset: rootOffset, span: rootSpan }, rootHash, 1);
    if (this.data.count !== recordCount) throw new TypeError("V6 directory record count disagrees with trailer");
    this.data.requireManifest(manifestHash);
    const physicalOrder = this.data.byOffsetOrder();
    let offset = V6_HEADER_BYTES;
    for (const index of physicalOrder) {
      if (this.data.offset(index) !== offset) throw new TypeError("V6 data records have an overlapping region or gap");
      offset += this.data.span(index);
    }
    this.directory.checkLayout(offset, Number(this.trailerAt));
    return { index: this.data, physicalOrder, directoryRawBytes: this.directory.rawBytes, dataEnd: offset };
  }

  private *visit(pointer: Span, hash: Hash, depth: number, expectedKey?: Uint8Array): ContainerRead<void> {
    if (depth > MAX_V6_REFERENCE_DEPTH) throw new RangeError("V6 directory exceeds depth limit");
    checkRegion(BigInt(pointer.offset), BigInt(pointer.span), this.trailerAt);
    this.directory.add(pointer);
    const header = yield* readRecordHeader(pointer);
    const rowSize = header.type === V6_DIRECTORY_INNER ? innerRowBytes : leafRowBytes;
    if (!isDirectoryRecordType(header.type) || header.hash !== hash || header.rawBytes > 4 + V6_DIRECTORY_FANOUT * rowSize) {
      throw new TypeError("Invalid v6 directory record identity or size");
    }
    this.directory.addRaw(header.rawBytes);
    if (this.directory.rawBytes > this.maxExpandedBytes) throw new RangeError("V6 expanded file exceeds byte limit");
    const raw = yield* readRecordPayload(pointer, header);
    const node = decodeV6DirectoryNode(header.type, raw);
    if (expectedKey && compareBytes(node.firstKey, expectedKey) !== 0) {
      throw new TypeError("V6 directory child first key disagrees with parent");
    }
    for (const { key, childHash, offset, span } of node.rows()) {
      checkRegion(offset, span, this.trailerAt);
      if (childHash) {
        yield* this.visit({ offset: Number(offset), span: Number(span) }, bytesToHex(childHash), depth + 1, key);
      } else {
        if (this.data.count > 0 && compareBytes(this.data.key(this.data.count - 1), key) >= 0) {
          throw new TypeError("V6 leaf keys are unsorted or duplicated across the directory");
        }
        this.data.append(key, Number(offset), Number(span));
      }
    }
  }
}

class ContainerRecords {
  private readonly index: DataIndex;
  private readonly physicalOrder: Uint32Array;
  private readonly directoryRawBytes: bigint;
  private readonly maxExpandedBytes: bigint;
  private opaqueReason: string | null;
  private fullyVerified = false;
  private readonly site: boolean;

  constructor(index: DataIndex, physicalOrder: Uint32Array, directoryRawBytes: bigint, maxExpandedBytes: bigint, { magic, optionalFlags }: ContainerHeader) {
    this.site = magic === V6_SITE_MAGIC;
    this.index = index;
    this.physicalOrder = physicalOrder;
    this.directoryRawBytes = directoryRawBytes;
    this.maxExpandedBytes = maxExpandedBytes;
    this.opaqueReason = optionalFlags === 0 ? null : "Unsupported v6 optional feature flags";
  }

  get verified(): boolean { return this.fullyVerified; }
  get readonlyReason(): string | null {
    return this.opaqueReason ?? (this.verified ? null : "V6 record verification is pending");
  }

  private entry(row: number): Span {
    return { offset: this.index.offset(row), span: this.index.span(row) };
  }

  private *headerAt(row: number, region: Span): ContainerRead<RecordHeader> {
    const record = yield* readRecordHeader(region, this.site);
    if (record.hash !== bytesToHex(this.index.key(row)) || isDirectoryRecordType(record.type)) {
      throw new TypeError("V6 data record disagrees with directory identity");
    }
    if (BigInt(record.rawBytes) + this.directoryRawBytes > this.maxExpandedBytes) {
      throw new RangeError("V6 expanded file exceeds byte limit");
    }
    if (isOptionalRecordType(record.type)) this.opaqueReason ??= "Unsupported v6 optional record type";
    return record;
  }

  private find(hash: Hash): number {
    const row = this.index.find(hashToBytes(hash));
    if (row < 0) throw new TypeError("V6 record hash not found in directory");
    return row;
  }

  *readRecord(ref: RecordRef): ContainerRead<Uint8Array> {
    const row = this.find(ref.hash);
    const region = this.entry(row);
    const record = yield* this.headerAt(row, region);
    if (!sameRecordRef(record, ref)) throw new TypeError("V6 record reference disagrees with record header");
    return yield* readRecordPayload(region, record);
  }

  *readRecordByHash(hash: Hash): ContainerRead<{ header: RecordHeader; raw: Uint8Array }> {
    const row = this.find(hash);
    const region = this.entry(row);
    const header = yield* this.headerAt(row, region);
    return { header, raw: yield* readRecordPayload(region, header) };
  }

  *verifyAll(): ContainerRead<void> {
    if (this.verified) return;
    let expanded = this.directoryRawBytes;
    for (const row of this.physicalOrder) {
      const region = this.entry(row);
      const record = yield* this.headerAt(row, region);
      expanded += BigInt(record.rawBytes);
      if (expanded > this.maxExpandedBytes) throw new RangeError("V6 expanded file exceeds byte limit");
      yield* readRecordPayload(region, record);
    }
    this.fullyVerified = true;
  }
}

function checkFileLength(length: bigint, limits: FileLimits): void {
  if (typeof length !== "bigint" || length < BigInt(V6_HEADER_BYTES + V6_TRAILER_BYTES) || length > limits.maxFileBytes) {
    throw new RangeError("Invalid v6 file length");
  }
}

type ContainerInfo = Pick<OpenV6Container, keyof ContainerHeader | "byteLength" | "manifestHash" | "recordCount">;

function* readContainer(length: bigint, limits: FileLimits, magic?: ContainerMagic): ContainerRead<{
  info: ContainerInfo; records: ContainerRecords; dataEnd: number;
}> {
  const header = decodeV6Header(yield [0n, V6_HEADER_BYTES]);
  if (header.magic === V6_SITE_MAGIC && magic !== V6_SITE_MAGIC) throw new TypeError("VOXSITE1 is reserved for site readers");
  if (magic !== undefined && header.magic !== magic) throw new TypeError("Unexpected v6 container magic");
  const trailerAt = length - BigInt(V6_TRAILER_BYTES);
  const trailer = decodeV6Trailer(yield [trailerAt, V6_TRAILER_BYTES]);
  if (trailer.recordCount > limits.maxRecords ||
      BigInt(trailer.recordCount) * BigInt(V6_RECORD_HEADER_BYTES) > trailerAt - BigInt(V6_HEADER_BYTES)) {
    throw new RangeError("Invalid v6 file record count");
  }
  const directory = new DirectoryReader(trailerAt, trailer.recordCount, limits);
  const { index, physicalOrder, directoryRawBytes, dataEnd } = yield* directory.open(trailer);
  return {
    info: { ...header, byteLength: length, manifestHash: trailer.manifestHash, recordCount: trailer.recordCount },
    records: new ContainerRecords(index, physicalOrder, directoryRawBytes, limits.maxExpandedBytes, header),
    dataEnd,
  };
}

export async function openV6Container(source: ByteSource, options: OpenV6ContainerOptions = {}): Promise<OpenV6Container> {
  const limits = fileLimits(options.limits);
  const length = source.length;
  checkFileLength(length, limits);
  const input = new ContainerInput(source, length, options.signal);
  const { info, records, dataEnd } = await input.run(readContainer(length, limits, options.magic));
  const result: OpenV6Container = {
    ...info,
    get verified() { return records.verified; },
    get readonlyReason() { return records.readonlyReason; },
    readRecord: ref => input.run(records.readRecord(ref)),
    readRecordByHash: (hash, signal) => input.run(records.readRecordByHash(hash), signal),
    verifyAll: signal => input.sequential(dataEnd).run(records.verifyAll(), signal),
  };
  if (options.verification !== "lazy") await result.verifyAll();
  return result;
}

/** Open an owned byte snapshot and verify every record before returning. */
export function openV6ContainerSync(bytes: Uint8Array, options: OpenV6ContainerSyncOptions = {}): OpenV6ContainerSync {
  const { signal } = options;
  signal?.throwIfAborted();
  const limits = fileLimits(options.limits, WEB_V6_FILE_LIMITS);
  if (!(bytes instanceof Uint8Array)) throw new TypeError("Expected v6 container bytes");
  const length = BigInt(bytes.byteLength);
  checkFileLength(length, limits);
  const snapshot = new Uint8Array(bytes);

  function read<T>(parser: ContainerRead<T>, readSignal?: AbortSignal): T {
    signal?.throwIfAborted();
    readSignal?.throwIfAborted();
    let next = parser.next();
    while (!next.done) {
      const [offset, size] = next.value;
      const end = checkedReadEnd(offset, size, length);
      next = parser.next(snapshot.subarray(Number(offset), Number(end)));
    }
    return next.value;
  }

  const { info, records } = read(readContainer(length, limits, options.magic));
  read(records.verifyAll());
  return {
    ...info,
    verified: true,
    readonlyReason: records.readonlyReason,
    readRecord: ref => read(records.readRecord(ref)),
    readRecordByHash: (hash, readSignal) => read(records.readRecordByHash(hash), readSignal),
    verifyAll: readSignal => read(records.verifyAll(), readSignal),
  };
}
