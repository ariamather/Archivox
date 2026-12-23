import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { DEFAULT_V6_FILE_LIMITS, MAX_V6_REFERENCE_DEPTH, type ByteSource } from "./v6Container.ts";
import {
  byteView, canonicalJsonBytes, checkedV6Length, checkRecordRawLength, compareBytes,
  hashToBytes, isDirectoryRecordType, MAX_V6_IO_BYTES, parseCanonicalJson, recordRef, sameRecordRef,
  type Hash, type RecordReader, type RecordRef,
} from "./v6Records.ts";

export const V6_SIDE_CHUNK_TYPE = 8;
export const V6_SIDE_REF_TABLE_TYPE = 9;
export const V6_SIDE_DATA_TYPE = 10;
export const V6_SIDE_CHUNK_BYTES = 64 * 1024;
export const MAX_V6_SIDE_JSON_BYTES = 32 * 1024 ** 2;
export const MAX_V6_SIDE_JSON_VALUES = 250_000;

/** Intern takes ownership of canonical raw bytes and returns their content address. */
export type InternSideRecord = (type: number, raw: Uint8Array) => RecordRef | Promise<RecordRef>;
export type InternSideRecordSync = (type: number, raw: Uint8Array) => RecordRef;
type RecordReaderSync = (ref: RecordRef) => Uint8Array;
type OrderedInput<T> = Iterable<T> | AsyncIterable<T>;
export type V6SideByteInput = ByteSource | OrderedInput<Uint8Array>;
interface ByteSourceSync {
  readonly length: bigint;
  read(offset: bigint, length: number): Uint8Array;
}
export type V6SideByteInputSync = ByteSourceSync | Iterable<Uint8Array>;
export interface V6SideOptions {
  readonly signal?: AbortSignal;
  /** Tighten the 4 GiB logical payload budget. Ref tables charge rows and target occurrences. */
  readonly maxExpandedBytes?: bigint;
}
export interface V6SideRefOptions extends V6SideOptions {
  /** Tighten the one-million occurrence limit, including repeated references. */
  readonly maxRefs?: number;
  readonly expectedType?: number;
}
export interface VerifiedV6SideBytes extends ByteSource {
  readonly sha256: Hash;
}
export interface VerifiedV6SideBytesSync extends ByteSourceSync {
  readonly sha256: Hash;
}

const encoder = new TextEncoder();
const byteTag = encoder.encode("VSSBIN01");
const jsonTag = encoder.encode("VSSJSN01");
const refTag = encoder.encode("VSSREF01");
const rowTag = encoder.encode("VSSROW01");
const hashBytes = 32;
const rootBytes = 48; // Tag, u64 logical length, SHA-256 of the ordered payload.
const rowBytes = 38; // u16 type, u32 raw length, hash32.
const refShardBytes = 1024 * rowBytes;

type SideLimits = Readonly<{ maxExpanded: bigint; signal?: AbortSignal }>;
type RefLimits = SideLimits & Readonly<{ maxRefs: number; expectedType?: number }>;
type ShardTable = Readonly<{ raw: Uint8Array; length: number; digest: Hash; count: number }>;
type PendingRecord = Readonly<{ ref: RecordRef; raw: Uint8Array }>;
// The codec requests a record and resumes validation with bytes from either reader.
type ReadOperation<T> = Generator<RecordRef, T, Uint8Array>;

function invalid(field: string): never {
  throw new TypeError(`Invalid v6 side ${field}`);
}

function sideLimits({ maxExpandedBytes = DEFAULT_V6_FILE_LIMITS.maxExpandedBytes, signal }: V6SideOptions): SideLimits {
  signal?.throwIfAborted();
  if (typeof maxExpandedBytes !== "bigint") invalid("expanded byte limit");
  checkedV6Length(maxExpandedBytes, DEFAULT_V6_FILE_LIMITS.maxExpandedBytes, "side expanded byte limit");
  return { maxExpanded: maxExpandedBytes, signal };
}

function refLimits(options: V6SideRefOptions): RefLimits {
  const limits = sideLimits(options);
  const { maxRefs = DEFAULT_V6_FILE_LIMITS.maxRecords, expectedType } = options;
  if (!Number.isSafeInteger(maxRefs) || maxRefs < 0 || maxRefs > DEFAULT_V6_FILE_LIMITS.maxRecords) invalid("reference limit");
  if (expectedType !== undefined) checkListTargetType(expectedType, 0);
  return { ...limits, maxRefs, expectedType };
}

function checkRef(ref: RecordRef, type: number): void {
  if (!ref || ref.type !== type || typeof ref.hash !== "string") invalid("record reference type or hash");
  hashToBytes(ref.hash);
  checkRecordRawLength(type, ref.rawBytes);
}

function checkListTargetType(type: number, rawBytes: number, expectedType?: number): void {
  if (expectedType !== undefined && type !== expectedType) invalid("reference type");
  // Tables cannot target other type 9 records. Other target payloads belong to their own codecs.
  if (type === V6_SIDE_REF_TABLE_TYPE || isDirectoryRecordType(type)) invalid("reference target type");
  checkRecordRawLength(type, rawBytes);
}

function interned(expected: RecordRef, result: RecordRef, signal?: AbortSignal): RecordRef {
  signal?.throwIfAborted();
  if (!result || !sameRecordRef(expected, result)) invalid("interned record identity");
  return expected;
}

async function put(intern: InternSideRecord, { ref, raw }: PendingRecord, signal?: AbortSignal): Promise<RecordRef> {
  signal?.throwIfAborted();
  return interned(ref, await intern(ref.type, raw), signal);
}

function putSync(intern: InternSideRecordSync, { ref, raw }: PendingRecord, signal?: AbortSignal): RecordRef {
  signal?.throwIfAborted();
  return interned(ref, intern(ref.type, raw), signal);
}

function* get(ref: RecordRef, signal?: AbortSignal): ReadOperation<Uint8Array> {
  signal?.throwIfAborted();
  const raw = yield ref;
  signal?.throwIfAborted();
  if (!(raw instanceof Uint8Array) || raw.length !== ref.rawBytes) invalid("record length");
  return raw;
}

async function runRead<T>(operation: ReadOperation<T>, read: RecordReader): Promise<T> {
  let step = operation.next();
  while (!step.done) step = operation.next(await read(step.value));
  return step.value;
}

function runReadSync<T>(operation: ReadOperation<T>, read: RecordReaderSync): T {
  let step = operation.next();
  while (!step.done) step = operation.next(read(step.value));
  return step.value;
}

function encodeTable(tag: Uint8Array, length: number, digest: Uint8Array, hashes: readonly Hash[]): Uint8Array {
  const raw = new Uint8Array(rootBytes + hashBytes * hashes.length);
  raw.set(tag);
  byteView(raw).setBigUint64(8, BigInt(length), true);
  raw.set(digest, 16);
  for (const [index, hash] of hashes.entries()) raw.set(hashToBytes(hash), rootBytes + index * hashBytes);
  return raw;
}

function* readTable(root: RecordRef, type: number, tag: Uint8Array, maxLength: bigint, shardBytes: number,
  signal?: AbortSignal): ReadOperation<ShardTable> {
  checkRef(root, type);
  if (root.rawBytes < rootBytes || root.rawBytes > rootBytes + Math.ceil(Number(maxLength) / shardBytes) * hashBytes) {
    invalid("table size");
  }
  const raw = yield* get(root, signal);
  if (compareBytes(raw.subarray(0, 8), tag) !== 0) invalid("table tag");
  const length = checkedV6Length(byteView(raw).getBigUint64(8, true), maxLength, "side payload length");
  const count = Math.ceil(length / shardBytes);
  if (raw.length !== rootBytes + count * hashBytes) invalid("shard count");
  return { raw: new Uint8Array(raw), length, digest: bytesToHex(raw.subarray(16, rootBytes)), count };
}

function shardRef(table: ShardTable, index: number, type: number, size: number, prefix = 0): RecordRef {
  const offset = rootBytes + index * hashBytes;
  const hash = bytesToHex(table.raw.subarray(offset, offset + hashBytes));
  return { type, hash, rawBytes: prefix + Math.min(size, table.length - index * size) };
}

function* sourceRanges(length: bigint, { maxExpanded, signal }: SideLimits): Generator<[bigint, number]> {
  if (typeof length !== "bigint") invalid("source length");
  checkedV6Length(length, maxExpanded, "side source length");
  for (let offset = 0n; offset < length;) {
    signal?.throwIfAborted();
    const size = Math.min(MAX_V6_IO_BYTES, Number(length - offset));
    yield [offset, size];
    offset += BigInt(size);
  }
}

function sourceChunk(bytes: Uint8Array, size: number, signal?: AbortSignal): Uint8Array {
  signal?.throwIfAborted();
  if (!(bytes instanceof Uint8Array) || bytes.length !== size) invalid("source read length");
  return bytes;
}

async function* fromSource(source: ByteSource, limits: SideLimits): AsyncGenerator<Uint8Array> {
  for (const [offset, size] of sourceRanges(source.length, limits)) {
    yield sourceChunk(await source.read(offset, size), size, limits.signal);
  }
}

function* fromSourceSync(source: ByteSourceSync, limits: SideLimits): Generator<Uint8Array> {
  for (const [offset, size] of sourceRanges(source.length, limits)) {
    yield sourceChunk(source.read(offset, size), size, limits.signal);
  }
}

const byteLayout = {
  tableType: V6_SIDE_DATA_TYPE, shardType: V6_SIDE_CHUNK_TYPE, shardBytes: V6_SIDE_CHUNK_BYTES, prefix: new Uint8Array(),
};
const refLayout = {
  tableType: V6_SIDE_REF_TABLE_TYPE, shardType: V6_SIDE_REF_TABLE_TYPE, shardBytes: refShardBytes, prefix: rowTag,
};

function sideWriter<T>(tag: Uint8Array, layout: typeof byteLayout, encode: (item: T, length: number) => Uint8Array) {
  const { tableType, shardType, shardBytes, prefix } = layout;
  const digest = sha256.create();
  const hashes: Hash[] = [];
  let buffer = startShard();
  let used = prefix.length;
  let length = 0;

  function startShard(): Uint8Array {
    const raw = new Uint8Array(prefix.length + shardBytes);
    raw.set(prefix);
    return raw;
  }

  function shard(raw: Uint8Array): PendingRecord {
    const ref = recordRef(shardType, raw);
    digest.update(raw.subarray(prefix.length));
    hashes.push(ref.hash);
    return { ref, raw };
  }

  return {
    *append(item: T): Generator<PendingRecord> {
      const bytes = encode(item, length);
      length += bytes.length;
      for (let offset = 0; offset < bytes.length;) {
        const size = Math.min(bytes.length - offset, buffer.length - used);
        buffer.set(bytes.subarray(offset, offset + size), used);
        offset += size;
        used += size;
        if (used !== buffer.length) continue;
        yield shard(buffer);
        buffer = startShard();
        used = prefix.length;
      }
    },
    tail(): PendingRecord | undefined {
      if (used > prefix.length) return shard(buffer.slice(0, used));
    },
    root(): PendingRecord {
      const raw = encodeTable(tag, length, digest.digest(), hashes);
      return { ref: recordRef(tableType, raw), raw };
    },
  };
}

type SideWriter<T> = ReturnType<typeof sideWriter<T>>;

async function runWrite<T>(writer: SideWriter<T>, input: OrderedInput<T>, intern: InternSideRecord,
  signal?: AbortSignal): Promise<RecordRef> {
  for await (const item of input) {
    signal?.throwIfAborted();
    for (const record of writer.append(item)) await put(intern, record, signal);
  }
  signal?.throwIfAborted();
  const tail = writer.tail();
  if (tail) await put(intern, tail, signal);
  return put(intern, writer.root(), signal);
}

function runWriteSync<T>(writer: SideWriter<T>, input: Iterable<T>, intern: InternSideRecordSync,
  signal?: AbortSignal): RecordRef {
  for (const item of input) {
    signal?.throwIfAborted();
    for (const record of writer.append(item)) putSync(intern, record, signal);
  }
  signal?.throwIfAborted();
  const tail = writer.tail();
  if (tail) putSync(intern, tail, signal);
  return putSync(intern, writer.root(), signal);
}

function bodyWriter(tag: Uint8Array, maxExpanded: bigint): SideWriter<Uint8Array> {
  return sideWriter(tag, byteLayout, (bytes, length) => {
    if (!(bytes instanceof Uint8Array)) invalid("input chunk");
    checkedV6Length(BigInt(length) + BigInt(bytes.length), maxExpanded, "side payload length");
    return bytes;
  });
}

/** Fixed boundaries make content addresses independent of how the input was split. */
export async function writeV6SideBytes(input: V6SideByteInput, intern: InternSideRecord,
  options: V6SideOptions = {}): Promise<RecordRef> {
  const limits = sideLimits(options);
  const chunks = "read" in input ? fromSource(input, limits) : input;
  return runWrite(bodyWriter(byteTag, limits.maxExpanded), chunks, intern, limits.signal);
}

export function writeV6SideBytesSync(input: V6SideByteInputSync, intern: InternSideRecordSync,
  options: V6SideOptions = {}): RecordRef {
  const limits = sideLimits(options);
  const chunks = "read" in input ? fromSourceSync(input, limits) : input;
  return runWriteSync(bodyWriter(byteTag, limits.maxExpanded), chunks, intern, limits.signal);
}

function checkDigest(table: ShardTable, digest: Uint8Array): void {
  if (bytesToHex(digest) !== table.digest) invalid("ordered payload digest");
}

function* verifyBody(table: ShardTable, signal?: AbortSignal, output?: Uint8Array): ReadOperation<void> {
  const digest = sha256.create();
  for (let index = 0; index < table.count; index++) {
    const raw = yield* get(shardRef(table, index, V6_SIDE_CHUNK_TYPE, V6_SIDE_CHUNK_BYTES), signal);
    digest.update(raw);
    output?.set(raw, index * V6_SIDE_CHUNK_BYTES);
  }
  checkDigest(table, digest.digest());
}

function* openBytes(root: RecordRef, { maxExpanded, signal }: SideLimits): ReadOperation<ShardTable> {
  const table = yield* readTable(root, V6_SIDE_DATA_TYPE, byteTag, maxExpanded, V6_SIDE_CHUNK_BYTES, signal);
  yield* verifyBody(table, signal);
  signal?.throwIfAborted();
  return table;
}

function* readRange(table: ShardTable, offset: bigint, length: number, signal?: AbortSignal): ReadOperation<Uint8Array> {
  signal?.throwIfAborted();
  if (typeof offset !== "bigint" || offset < 0n || !Number.isSafeInteger(length) || length < 0 ||
      offset + BigInt(length) > BigInt(table.length)) throw new RangeError("Invalid v6 side read range");
  const output = new Uint8Array(length);
  let position = Number(offset);
  for (let written = 0; written < length;) {
    const index = Math.floor(position / V6_SIDE_CHUNK_BYTES);
    const raw = yield* get(shardRef(table, index, V6_SIDE_CHUNK_TYPE, V6_SIDE_CHUNK_BYTES), signal);
    const start = position % V6_SIDE_CHUNK_BYTES;
    const size = Math.min(raw.length - start, length - written);
    output.set(raw.subarray(start, start + size), written);
    position += size;
    written += size;
  }
  return output;
}

/** Verify the complete ordered payload before exposing a seekable view over its stable record snapshot. */
export async function openV6SideBytes(root: RecordRef, read: RecordReader,
  options: V6SideOptions = {}): Promise<VerifiedV6SideBytes> {
  const limits = sideLimits(options);
  const table = await runRead(openBytes(root, limits), read);
  limits.signal?.throwIfAborted();
  return {
    length: BigInt(table.length),
    sha256: table.digest,
    read: (offset, length) => runRead(readRange(table, offset, length, limits.signal), read),
  };
}

/** Inspect an authenticated reader's byte table and first shard without reading the rest of the body. */
export async function inspectV6SideBytesHeader(root: RecordRef, read: RecordReader, prefixBytes: number,
  options: V6SideOptions = {}) {
  if (!Number.isSafeInteger(prefixBytes) || prefixBytes < 0 || prefixBytes > V6_SIDE_CHUNK_BYTES) invalid("prefix length");
  const { maxExpanded, signal } = sideLimits(options);
  const table = await runRead(readTable(root, V6_SIDE_DATA_TYPE, byteTag, maxExpanded, V6_SIDE_CHUNK_BYTES, signal), read);
  const prefix = await runRead(readRange(table, 0n, Math.min(table.length, prefixBytes), signal), read);
  return { length: table.length, sha256: table.digest, prefix };
}

/** The reader must resolve content addresses from a stable, verified record snapshot. */
export function openV6SideBytesSync(root: RecordRef, read: RecordReaderSync,
  options: V6SideOptions = {}): VerifiedV6SideBytesSync {
  const limits = sideLimits(options);
  const table = runReadSync(openBytes(root, limits), read);
  return {
    length: BigInt(table.length),
    sha256: table.digest,
    read: (offset, length) => runReadSync(readRange(table, offset, length, limits.signal), read),
  };
}

function jsonLimit({ maxExpanded }: SideLimits): bigint {
  const cap = BigInt(MAX_V6_SIDE_JSON_BYTES);
  return maxExpanded < cap ? maxExpanded : cap;
}

function quotedBytes(value: string): number {
  let bytes = 2; // Quotes are included.
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32) {
      bytes += code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
    } else if (code === 34 || code === 92) {
      bytes += 2;
    } else if (code <= 0x7f) {
      bytes++;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const low = value.charCodeAt(++i);
      if (!(low >= 0xdc00 && low <= 0xdfff)) invalid("JSON Unicode");
      bytes += 4;
    } else {
      if (code >= 0xdc00 && code <= 0xdfff) invalid("JSON Unicode");
      bytes += 3;
    }
  }
  return bytes;
}

function jsonWriteLimit(field: string, metric: string, limit: number, actual: number,
  extra?: { atLeast: true } | { visited: number }): never {
  throw Object.assign(new TypeError(`Invalid v6 side ${field}`), { sideLimit: { metric, limit, actual, ...extra } });
}

function checkJsonValue(value: unknown, maxBytes: number, signal?: AbortSignal): void {
  const active = new Set<object>();
  let remaining = maxBytes;
  let values = 0;
  function charge(bytes: number): void {
    remaining -= bytes;
    if (remaining < 0) jsonWriteLimit("JSON byte budget", "jsonBytes", maxBytes, maxBytes - remaining);
  }
  function chargeString(item: string): void {
    if (item.length + 2 > remaining) {
      jsonWriteLimit("JSON byte budget", "jsonBytes", maxBytes, maxBytes - remaining + item.length + 2, { atLeast: true });
    }
    charge(quotedBytes(item));
  }
  function visit(item: unknown, depth: number): void {
    signal?.throwIfAborted();
    if (++values > MAX_V6_SIDE_JSON_VALUES) jsonWriteLimit("JSON value count", "jsonValues", MAX_V6_SIDE_JSON_VALUES, values);
    if (typeof item === "string") {
      chargeString(item);
      return;
    }
    if (item === null || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item))) {
      charge(String(item).length);
      return;
    }
    if (typeof item !== "object" || item === null) invalid("JSON value");
    if (depth >= MAX_V6_REFERENCE_DEPTH) jsonWriteLimit("JSON depth", "jsonContainers", MAX_V6_REFERENCE_DEPTH, depth + 1);
    if (active.has(item)) invalid("JSON cycle");
    active.add(item);
    charge(2);
    if (Array.isArray(item)) {
      charge(Math.max(0, item.length - 1));
      const available = MAX_V6_SIDE_JSON_VALUES - values;
      if (item.length > available) jsonWriteLimit("JSON value count", "arrayLength", available, item.length, { visited: values });
      for (let i = 0; i < item.length; i++) visit(ownJsonValue(item, i), depth + 1);
    } else {
      let separator = 1; // The first key uses only a colon.
      for (const key in item) {
        if (!Object.hasOwn(item, key)) continue;
        charge(separator);
        separator = 2;
        chargeString(key);
        visit(ownJsonValue(item, key), depth + 1);
      }
    }
    active.delete(item);
  }
  visit(value, 0);
}

function ownJsonValue(value: object, key: string | number): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !("value" in descriptor)) invalid("JSON property");
  return descriptor.value;
}

// Count structure before JSON.parse allocates objects. Canonical validation checks the full grammar.
function checkJsonStructure(raw: Uint8Array, signal?: AbortSignal): void {
  const stack: number[] = [];
  let values = 1;
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    if (i % MAX_V6_IO_BYTES === 0) signal?.throwIfAborted();
    const code = raw[i];
    if (code === 34) {
      quoted = !quoted;
    } else if (quoted) {
      if (code === 92) i++;
    } else if (code === 91 || code === 123) {
      stack.push(code);
      if (stack.length > MAX_V6_REFERENCE_DEPTH) invalid("JSON depth");
      if (code === 91 && raw[i + 1] !== 93) values++;
    } else if (code === 93 || code === 125) {
      stack.pop();
    } else if (code === 58 || (code === 44 && stack.at(-1) === 91)) {
      values++;
    }
    if (values > MAX_V6_SIDE_JSON_VALUES) invalid("JSON value count");
  }
}

/** Write bounded canonical JSON metadata. The JSON value has no implicit record links. */
export async function writeV6SideJson(value: unknown, intern: InternSideRecord,
  options: V6SideOptions = {}): Promise<RecordRef> {
  const limits = sideLimits(options);
  const cap = jsonLimit(limits);
  return runWrite(bodyWriter(jsonTag, cap), [encodeJson(value, cap, limits.signal)], intern, limits.signal);
}

export function writeV6SideJsonSync(value: unknown, intern: InternSideRecordSync,
  options: V6SideOptions = {}): RecordRef {
  const limits = sideLimits(options);
  const cap = jsonLimit(limits);
  return runWriteSync(bodyWriter(jsonTag, cap), [encodeJson(value, cap, limits.signal)], intern, limits.signal);
}

function encodeJson(value: unknown, cap: bigint, signal?: AbortSignal): Uint8Array {
  checkJsonValue(value, Number(cap), signal);
  return canonicalJsonBytes(value);
}

function* readJson(root: RecordRef, limits: SideLimits): ReadOperation<unknown> {
  const { signal } = limits;
  const table = yield* readTable(root, V6_SIDE_DATA_TYPE, jsonTag, jsonLimit(limits), V6_SIDE_CHUNK_BYTES, signal);
  const bytes = new Uint8Array(table.length);
  yield* verifyBody(table, signal, bytes);
  signal?.throwIfAborted();
  checkJsonStructure(bytes, signal);
  return parseCanonicalJson(bytes);
}

export async function readV6SideJson(root: RecordRef, read: RecordReader,
  options: V6SideOptions = {}): Promise<unknown> {
  return runRead(readJson(root, sideLimits(options)), read);
}

export function readV6SideJsonSync(root: RecordRef, read: RecordReaderSync,
  options: V6SideOptions = {}): unknown {
  return runReadSync(readJson(root, sideLimits(options)), read);
}

function writeRow(raw: Uint8Array, offset: number, ref: RecordRef): void {
  const view = byteView(raw);
  view.setUint16(offset, ref.type, true);
  view.setUint32(offset + 2, ref.rawBytes, true);
  raw.set(hashToBytes(ref.hash), offset + 6);
}

function readRow(raw: Uint8Array, offset: number): RecordRef {
  const view = byteView(raw);
  return {
    type: view.getUint16(offset, true),
    rawBytes: view.getUint32(offset + 2, true),
    hash: bytesToHex(raw.subarray(offset + 6, offset + rowBytes)),
  };
}

function refWriter({ maxExpanded, maxRefs, expectedType }: RefLimits): SideWriter<RecordRef> {
  const row = new Uint8Array(rowBytes);
  let expanded = 0n;
  return sideWriter(refTag, refLayout, (ref, length) => {
    if (!ref || typeof ref.hash !== "string") invalid("reference target");
    checkListTargetType(ref.type, ref.rawBytes, expectedType);
    expanded += BigInt(ref.rawBytes + rowBytes);
    if (length + rowBytes > maxRefs * rowBytes || expanded > maxExpanded) invalid("reference expansion");
    writeRow(row, 0, ref);
    return row;
  });
}

/** The iterable order and repeated entries are preserved. Targets must already be interned. */
export async function writeV6SideRefs(input: OrderedInput<RecordRef>, intern: InternSideRecord,
  options: V6SideRefOptions = {}): Promise<RecordRef> {
  const limits = refLimits(options);
  return runWrite(refWriter(limits), input, intern, limits.signal);
}

export function writeV6SideRefsSync(input: Iterable<RecordRef>, intern: InternSideRecordSync,
  options: V6SideRefOptions = {}): RecordRef {
  const limits = refLimits(options);
  return runWriteSync(refWriter(limits), input, intern, limits.signal);
}

function* readRows(table: ShardTable, index: number, signal?: AbortSignal): ReadOperation<Uint8Array> {
  const raw = yield* get(shardRef(table, index, V6_SIDE_REF_TABLE_TYPE, refShardBytes, rowTag.length), signal);
  if (compareBytes(raw.subarray(0, rowTag.length), rowTag) !== 0) invalid("reference shard tag");
  return raw;
}

function* readRefs(root: RecordRef, options: V6SideRefOptions): Generator<RecordRef | { entry: RecordRef }, void, Uint8Array> {
  const { maxExpanded, maxRefs, expectedType, signal } = refLimits(options);
  const rowCap = BigInt(maxRefs * rowBytes);
  const table = yield* readTable(root, V6_SIDE_REF_TABLE_TYPE, refTag, maxExpanded < rowCap ? maxExpanded : rowCap,
    refShardBytes, signal);
  if (table.length % rowBytes !== 0) invalid("reference row length");
  const digest = sha256.create();
  let expanded = BigInt(table.length);
  // Preflight the table before resolving targets. The second pass retains only one shard at a time.
  for (let index = 0; index < table.count; index++) {
    const raw = yield* readRows(table, index, signal);
    const view = byteView(raw);
    digest.update(raw.subarray(rowTag.length));
    for (let offset = rowTag.length; offset < raw.length; offset += rowBytes) {
      const rawBytes = view.getUint32(offset + 2, true);
      checkListTargetType(view.getUint16(offset, true), rawBytes, expectedType);
      expanded += BigInt(rawBytes);
      if (expanded > maxExpanded) invalid("reference expansion");
    }
  }
  checkDigest(table, digest.digest());
  for (let index = 0; index < table.count; index++) {
    const raw = new Uint8Array(yield* readRows(table, index, signal));
    for (let offset = rowTag.length; offset < raw.length; offset += rowBytes) {
      const ref = readRow(raw, offset);
      yield* get(ref, signal);
      yield { entry: ref };
    }
  }
  signal?.throwIfAborted();
}

/** Resolve all targets via the verified reader. Accept the list only on successful exhaustion. */
export async function* readV6SideRefs(root: RecordRef, read: RecordReader,
  options: V6SideRefOptions = {}): AsyncGenerator<RecordRef> {
  const operation = readRefs(root, options);
  let step = operation.next();
  while (!step.done) {
    if ("entry" in step.value) {
      yield step.value.entry;
      step = operation.next();
    } else {
      step = operation.next(await read(step.value));
    }
  }
}

/** Resolve all targets via the verified reader. Accept the list only on successful exhaustion. */
export function* readV6SideRefsSync(root: RecordRef, read: RecordReaderSync,
  options: V6SideRefOptions = {}): Generator<RecordRef> {
  const operation = readRefs(root, options);
  let step = operation.next();
  while (!step.done) {
    if ("entry" in step.value) {
      yield step.value.entry;
      step = operation.next();
    } else {
      step = operation.next(read(step.value));
    }
  }
}
