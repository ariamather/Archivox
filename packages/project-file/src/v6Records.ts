import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { zlibSync } from "fflate";

export type Hash = string;
export type RecordRef = Readonly<{ type: number; hash: Hash; rawBytes: number }>;
export type RecordReader = (ref: RecordRef) => Promise<Uint8Array>;
export type RecordCodec = 0 | 1;
export type DataRecord = Readonly<{ type: number; raw: Uint8Array; codec?: RecordCodec }>;

export const V6_RECORD_HEADER_BYTES = 56;
export const MAX_V6_RECORD_BYTES = 4 * 1024 ** 2;
export const MAX_V6_SMALL_RECORD_BYTES = 1024 ** 2;
export const MAX_V6_FILE_BYTES = 2n * 1024n ** 3n;
export const MAX_V6_IO_BYTES = 64 * 1024;
export const V6_DIRECTORY_LEAF = 11;
export const V6_DIRECTORY_INNER = 12;
export const V6_SITE_TYPE_MIN = 64;
export const V6_SITE_TYPE_MAX = 127;

export type RecordHeader = Readonly<RecordRef & { codec: RecordCodec; storedBytes: number }>;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const recordDomain = encoder.encode("VSREC1");
const hashPattern = /^[0-9a-f]{64}$/u;

export function byteView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

export function hashToBytes(hash: Hash): Uint8Array {
  if (typeof hash !== "string" || !hashPattern.test(hash)) throw new TypeError("Invalid v6 hash");
  return hexToBytes(hash);
}

export function sha256Hex(bytes: Uint8Array): Hash {
  return bytesToHex(sha256(bytes));
}

/** Incremental SHA-256 for separate callbacks. Calling digestHex finalizes the instance. */
export function createV6Sha256(): { update(bytes: Uint8Array): void; digestHex(): Hash } {
  const digest = sha256.create();
  return {
    update(bytes) { digest.update(bytes); },
    digestHex() { return bytesToHex(digest.digest()); },
  };
}

export function hashOrderedChunks(chunks: Iterable<Uint8Array>): Hash {
  const digest = sha256.create();
  for (const chunk of chunks) digest.update(chunk);
  return bytesToHex(digest.digest());
}

export function isDirectoryRecordType(type: number): boolean {
  return type === V6_DIRECTORY_LEAF || type === V6_DIRECTORY_INNER;
}

export function isOptionalRecordType(type: number): boolean {
  return Number.isInteger(type) && type > V6_DIRECTORY_INNER && type <= 0xffff &&
    !(type >= V6_SITE_TYPE_MIN && type <= V6_SITE_TYPE_MAX);
}

function checkRecordType(type: number): void {
  if (!Number.isInteger(type) || type < 1 || type > 0xffff) throw new TypeError("Invalid v6 record type");
  if (type >= V6_SITE_TYPE_MIN && type <= V6_SITE_TYPE_MAX) throw new TypeError("Reserved site record type");
}

export function maxRecordRawBytes(type: number): number {
  checkRecordType(type);
  return type === 1 || type === 5 ? MAX_V6_SMALL_RECORD_BYTES : MAX_V6_RECORD_BYTES;
}

export function checkRecordRawLength(type: number, rawBytes: number): void {
  const max = maxRecordRawBytes(type);
  if (!Number.isSafeInteger(rawBytes) || rawBytes < 0 || rawBytes > max) {
    throw new RangeError("Invalid v6 raw record length");
  }
}

export function hashRecord(type: number, raw: Uint8Array): Hash {
  checkRecordRawLength(type, raw.byteLength);
  const domain = new Uint8Array(recordDomain.length + 2);
  domain.set(recordDomain);
  byteView(domain).setUint16(recordDomain.length, type, true);
  return bytesToHex(sha256.create().update(domain).update(raw).digest());
}

export function recordRef(type: number, raw: Uint8Array): RecordRef {
  return { type, hash: hashRecord(type, raw), rawBytes: raw.byteLength };
}

export function sameRecordRef(a: RecordRef, b: RecordRef): boolean {
  return a.type === b.type && a.hash === b.hash && a.rawBytes === b.rawBytes;
}

export function checkedV6Length(value: bigint, maximum: bigint, field: string): number {
  if (value < 0n || value > maximum || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`Invalid v6 ${field}`);
  }
  return Number(value);
}

function checkCodec(codec: number, rawBytes: number, storedBytes: number): asserts codec is RecordCodec {
  if (codec !== 0 && codec !== 1) throw new TypeError("Unsupported v6 record codec");
  if (!Number.isSafeInteger(storedBytes) || storedBytes < 0 || storedBytes > Number(MAX_V6_FILE_BYTES) ||
      (codec === 0 && storedBytes !== rawBytes) || (codec === 1 && storedBytes < 8)) {
    throw new RangeError("Invalid v6 stored record length");
  }
}

export function encodeRecordHeader(header: RecordHeader): Uint8Array {
  const { type, codec, rawBytes, storedBytes, hash } = header;
  checkRecordRawLength(type, rawBytes);
  checkCodec(codec, rawBytes, storedBytes);
  const bytes = new Uint8Array(V6_RECORD_HEADER_BYTES);
  const view = byteView(bytes);
  view.setUint16(0, type, true);
  view.setUint8(2, codec);
  view.setBigUint64(8, BigInt(rawBytes), true);
  view.setBigUint64(16, BigInt(storedBytes), true);
  bytes.set(hashToBytes(hash), 24);
  return bytes;
}

export function decodeRecordHeader(bytes: Uint8Array): RecordHeader {
  if (bytes.length !== V6_RECORD_HEADER_BYTES) throw new TypeError("Invalid v6 record header size");
  const view = byteView(bytes);
  const type = view.getUint16(0, true);
  if (view.getUint8(3) || view.getUint32(4, true)) throw new TypeError("Unsupported v6 record flags or reserved fields");
  const codec = view.getUint8(2);
  const rawBytes = checkedV6Length(view.getBigUint64(8, true), BigInt(maxRecordRawBytes(type)), "raw record length");
  const storedBytes = checkedV6Length(view.getBigUint64(16, true), MAX_V6_FILE_BYTES, "stored record length");
  checkCodec(codec, rawBytes, storedBytes);
  return { type, codec, rawBytes, storedBytes, hash: bytesToHex(bytes.subarray(24)) };
}

export function encodeRecord({ type, raw, codec }: DataRecord): {
  ref: RecordRef; header: Uint8Array; stored: Uint8Array;
} {
  if (!(raw instanceof Uint8Array)) throw new TypeError("Expected raw v6 record bytes");
  const ref = recordRef(type, raw);
  if (codec !== undefined && codec !== 0 && codec !== 1) throw new TypeError("Unsupported v6 record codec");
  const compressed = codec === 0 || (codec === undefined && raw.length < 64) ? undefined : zlibSync(raw);
  if (compressed && (codec === 1 || compressed.length < raw.length)) {
    return { ref, header: encodeRecordHeader({ ...ref, codec: 1, storedBytes: compressed.length }), stored: compressed };
  }
  return { ref, header: encodeRecordHeader({ ...ref, codec: 0, storedBytes: raw.length }), stored: raw };
}

type ChunkDecoder = Generator<number, Uint8Array, Uint8Array>;

/** Supply exactly the requested consecutive stored bytes until the verified raw record is returned. */
export function* decodeRecordChunks(header: RecordHeader): ChunkDecoder {
  checkRecordRawLength(header.type, header.rawBytes);
  checkCodec(header.codec, header.rawBytes, header.storedBytes);
  const raw = header.codec === 0 ? yield* readRawChunks(header.rawBytes) : yield* inflateZlib(header);
  if (hashRecord(header.type, raw) !== header.hash) throw new TypeError("Invalid v6 record SHA-256");
  return raw;
}

export function decodeRecord(header: RecordHeader, stored: Uint8Array): Uint8Array {
  if (stored.length !== header.storedBytes) throw new TypeError("Invalid v6 stored payload size");
  const chunks = decodeRecordChunks(header);
  let result = chunks.next();
  let offset = 0;
  while (!result.done) {
    const end = offset + result.value;
    result = chunks.next(stored.subarray(offset, end));
    offset = end;
  }
  return result.value;
}

function* readRawChunks(length: number): ChunkDecoder {
  const raw = new Uint8Array(length);
  for (let offset = 0; offset < length; offset += MAX_V6_IO_BYTES) {
    const size = Math.min(length - offset, MAX_V6_IO_BYTES);
    const chunk = yield size;
    if (chunk.length !== size) throw new TypeError("Truncated v6 record");
    raw.set(chunk, offset);
  }
  return raw;
}

function invalidDeflate(): never {
  throw new TypeError("Invalid v6 zlib DEFLATE stream");
}

// RFC 1950/1951. Keep input in bounded pieces, and let the final block identify
// the checksum position. The declared raw length bounds every write to output.
class DeflateInput {
  private data: Uint8Array = new Uint8Array();
  private bit = 0;
  private remaining: number;

  constructor(storedBytes: number) { this.remaining = storedBytes; }

  get available(): number { return this.data.length * 8 - this.bit; }
  get atLastChunk(): boolean { return this.remaining === 0; }

  *require(bits: number): Generator<number, void, Uint8Array> {
    while (this.available < bits && this.remaining > 0) {
      const size = Math.min(this.remaining, MAX_V6_IO_BYTES);
      const unread = new Uint8Array(this.data.subarray(this.bit >>> 3));
      const chunk = yield size;
      if (chunk.length !== size) invalidDeflate();
      this.data = chunk;
      if (unread.length > 0) {
        this.data = new Uint8Array(unread.length + chunk.length);
        this.data.set(unread);
        this.data.set(chunk, unread.length);
      }
      this.bit &= 7;
      this.remaining -= size;
    }
  }

  peek(bits: number): number {
    if (bits > this.available) invalidDeflate();
    const byte = this.bit >>> 3;
    const word = this.data[byte] | (this.data[byte + 1] << 8) | (this.data[byte + 2] << 16);
    return (word >>> (this.bit & 7)) & ((1 << bits) - 1);
  }

  skip(bits: number): void { this.bit += bits; }

  read(bits: number): number {
    const value = this.peek(bits);
    this.skip(bits);
    return value;
  }

  align(): void { this.bit = (this.bit + 7) & ~7; }

  takeBytes(length: number): Uint8Array {
    if (length * 8 > this.available) invalidDeflate();
    const offset = this.bit >>> 3;
    this.skip(length * 8);
    return this.data.subarray(offset, offset + length);
  }
}

class Huffman {
  private readonly fast: Uint16Array;
  private readonly counts = new Uint16Array(16);
  private readonly firstCodes = new Uint16Array(16);
  private readonly firstSymbols = new Uint16Array(16);
  private readonly symbols: Uint16Array;
  private readonly width: number;

  constructor(lengths: Uint8Array, kind: "lengths" | "literals" | "distances") {
    let width = 0;
    for (const length of lengths) {
      if (length === 0) continue;
      this.counts[length]++;
      width = Math.max(width, length);
    }
    this.width = width;
    let code = 0;
    let total = 0;
    for (let length = 1; length <= width; length++) {
      code = (code + this.counts[length - 1]) * 2;
      this.firstCodes[length] = code;
      this.firstSymbols[length] = total;
      total += this.counts[length];
      if (code + this.counts[length] > (1 << length)) invalidDeflate();
    }
    const complete = width > 0 && code + this.counts[width] === (1 << width);
    const missing = width === 0 && kind === "distances";
    const single = width === 1 && kind !== "lengths";
    if (!complete && !missing && !single) invalidDeflate();

    this.symbols = new Uint16Array(total);
    const fastWidth = Math.min(width, 9);
    this.fast = new Uint16Array(1 << fastWidth);
    const next = this.firstSymbols.slice();
    for (let symbol = 0; symbol < lengths.length; symbol++) {
      const length = lengths[symbol];
      if (length === 0) continue;
      const index = next[length]++;
      this.symbols[index] = symbol;
      if (length > fastWidth) continue;
      const prefix = reverseBits(this.firstCodes[length] + index - this.firstSymbols[length], length);
      for (let slot = prefix; slot < this.fast.length; slot += 1 << length) {
        this.fast[slot] = (symbol << 4) | length;
      }
    }
  }

  read(input: DeflateInput): number {
    const fastWidth = Math.min(this.width, 9);
    if (input.available >= fastWidth) {
      const decoded = this.fast[input.peek(fastWidth)];
      if (decoded !== 0) {
        input.skip(decoded & 15);
        return decoded >>> 4;
      }
    }
    let code = 0;
    for (let length = 1; length <= this.width; length++) {
      code = (code << 1) | input.read(1);
      const index = code - this.firstCodes[length];
      if (index >= 0 && index < this.counts[length]) return this.symbols[this.firstSymbols[length] + index];
    }
    return invalidDeflate();
  }
}

function reverseBits(value: number, length: number): number {
  let result = 0;
  for (let bit = 0; bit < length; bit++) result = (result << 1) | ((value >>> bit) & 1);
  return result;
}

type BlockCodes = Readonly<{ literals: Huffman; distances: Huffman }>;
const fixedCodes: BlockCodes = {
  literals: new Huffman(Uint8Array.from({ length: 288 }, (_, i) => i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8), "literals"),
  distances: new Huffman(new Uint8Array(32).fill(5), "distances"),
};
const lengthOrder = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const lengthBases = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

function readDynamicCodes(input: DeflateInput): BlockCodes {
  const literalCount = input.read(5) + 257;
  const distanceCount = input.read(5) + 1;
  const lengthCount = input.read(4) + 4;
  if (literalCount > 286) invalidDeflate();
  const alphabet = new Uint8Array(19);
  for (let i = 0; i < lengthCount; i++) alphabet[lengthOrder[i]] = input.read(3);
  const codes = new Huffman(alphabet, "lengths");
  const lengths = new Uint8Array(literalCount + distanceCount);
  let index = 0;
  while (index < lengths.length) {
    const code = codes.read(input);
    if (code < 16) {
      lengths[index++] = code;
      continue;
    }
    if (code === 16 && index === 0) invalidDeflate();
    const count = code === 16 ? 3 + input.read(2) : code === 17 ? 3 + input.read(3) : 11 + input.read(7);
    if (index + count > lengths.length) invalidDeflate();
    if (code === 16) lengths.fill(lengths[index - 1], index, index + count);
    index += count;
  }
  if (lengths[256] === 0) invalidDeflate();
  return {
    literals: new Huffman(lengths.subarray(0, literalCount), "literals"),
    distances: new Huffman(lengths.subarray(literalCount), "distances"),
  };
}

function copyMatch(input: DeflateInput, distances: Huffman, output: Uint8Array, offset: number, code: number, window: number): number {
  const index = code - 257;
  if (index >= lengthBases.length) invalidDeflate();
  const length = lengthBases[index] + input.read(index < 8 || index === 28 ? 0 : (index >>> 2) - 1);
  const symbol = distances.read(input);
  if (symbol > 29) invalidDeflate();
  const extra = symbol < 4 ? 0 : (symbol >>> 1) - 1;
  const distance = symbol < 4 ? symbol + 1 : ((2 + (symbol & 1)) << extra) + 1 + input.read(extra);
  const end = offset + length;
  if (distance > Math.min(window, offset) || end > output.length) invalidDeflate();
  for (; offset < end; offset++) output[offset] = output[offset - distance];
  return offset;
}

function* readCompressedBlock(input: DeflateInput, codes: BlockCodes, output: Uint8Array, offset: number, window: number):
  Generator<number, number, Uint8Array> {
  for (;;) {
    // A length code, distance code and their extra bits need at most 48 bits.
    if (input.available < 48 && !input.atLastChunk) yield* input.require(48);
    const code = codes.literals.read(input);
    if (code === 256) return offset;
    if (code > 256) {
      offset = copyMatch(input, codes.distances, output, offset, code, window);
      continue;
    }
    if (offset === output.length) invalidDeflate();
    output[offset++] = code;
  }
}

function* inflateZlib(header: RecordHeader): ChunkDecoder {
  const input = new DeflateInput(header.storedBytes);
  yield* input.require(16);
  const cmf = input.read(8);
  const flags = input.read(8);
  if ((cmf & 15) !== 8 || cmf >>> 4 > 7 || ((cmf << 8) | flags) % 31 !== 0 || (flags & 32) !== 0) invalidDeflate();
  const window = 1 << ((cmf >>> 4) + 8);
  const output = new Uint8Array(header.rawBytes);
  let offset = 0;
  let last: number;
  do {
    yield* input.require(3);
    last = input.read(1);
    const type = input.read(2);
    if (type === 3) invalidDeflate();
    if (type === 0) {
      input.align();
      yield* input.require(32);
      const length = input.read(16);
      if ((length ^ 0xffff) !== input.read(16) || offset + length > output.length) invalidDeflate();
      yield* input.require(length * 8);
      output.set(input.takeBytes(length), offset);
      offset += length;
    } else {
      // The dynamic header has 14 count bits, at most 19 three-bit entries,
      // and at most 318 code lengths (each consuming at most 14 bits).
      if (type === 2) yield* input.require(14 + 19 * 3 + 318 * 14);
      const codes = type === 1 ? fixedCodes : readDynamicCodes(input);
      offset = yield* readCompressedBlock(input, codes, output, offset, window);
    }
  } while (!last);
  input.align();
  yield* input.require(32);
  if (!input.atLastChunk || input.available !== 32 || offset !== output.length) invalidDeflate();
  if (byteView(input.takeBytes(4)).getUint32(0) !== adler32(output)) throw new TypeError("Invalid v6 zlib checksum");
  return output;
}

function adler32(bytes: Uint8Array): number {
  let low = 1;
  let high = 0;
  for (let start = 0; start < bytes.length; start += 4096) {
    const end = Math.min(bytes.length, start + 4096);
    for (let i = start; i < end; i++) {
      low += bytes[i];
      high += low;
    }
    low %= 65521;
    high %= 65521;
  }
  return (high << 16 | low) >>> 0;
}

function jsonString(value: string): string {
  // A Unicode-mode regexp matches unpaired surrogate code units only.
  if (/[\uD800-\uDFFF]/u.test(value)) throw new TypeError("Invalid Unicode in v6 JSON");
  return JSON.stringify(value);
}

// Default resource guard for open objects and arrays within one JSON record. A root
// container is level 1. Record-reference traversal has its own depth limit.
const MAX_V6_JSON_DEPTH = 128;

function checkJsonContainerDepth(depth: number): void {
  if (depth > MAX_V6_JSON_DEPTH) throw new TypeError(`v6 JSON nesting exceeds ${MAX_V6_JSON_DEPTH} levels`);
}

function checkJsonTextDepth(text: string): void {
  const closingDelimiters: string[] = [];
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (char === "\\") i++; // An escaped code unit cannot end a string.
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "[" || char === "{") {
      checkJsonContainerDepth(closingDelimiters.length + 1);
      closingDelimiters.push(char === "[" ? "]" : "}");
    } else if ((char === "]" || char === "}") && closingDelimiters.pop() !== char) {
      throw new SyntaxError("Mismatched v6 JSON delimiter");
    }
  }
}

type JsonFrame = { value: object; items: Iterator<readonly [string | undefined, unknown]>; end: string; first: boolean };

function* arrayItems(value: unknown[]): Iterable<readonly [undefined, unknown]> {
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) throw new TypeError("Sparse arrays are invalid in v6 JSON");
    yield [undefined, value[i]];
  }
}

function* objectItems(value: Record<string, unknown>): Iterable<readonly [string, unknown]> {
  const keys = Object.keys(value).map(key => ({ key, bytes: encoder.encode(key) }));
  keys.sort((a, b) => compareBytes(a.bytes, b.bytes));
  for (const { key } of keys) yield [key, value[key]];
}

function canonicalJson(value: unknown): string {
  const frames: JsonFrame[] = [];
  const active = new Set<object>();
  let text = "";
  const append = (item: unknown) => {
    if (item === null || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item))) {
      text += JSON.stringify(item);
    } else if (typeof item === "string") {
      text += jsonString(item);
    } else if (typeof item === "object" && item !== null) {
      if (active.has(item)) throw new TypeError("Cyclic v6 JSON");
      checkJsonContainerDepth(frames.length + 1);
      const array = Array.isArray(item);
      const prototype = Object.getPrototypeOf(item);
      if (!array && prototype !== Object.prototype && prototype !== null) throw new TypeError("Expected a plain v6 JSON object");
      const items = array ? arrayItems(item) : objectItems(item as Record<string, unknown>);
      frames.push({ value: item, items: items[Symbol.iterator](), end: array ? "]" : "}", first: true });
      active.add(item);
      text += array ? "[" : "{";
    } else {
      throw new TypeError("Invalid v6 JSON value");
    }
  };
  append(value);
  while (frames.length) {
    const frame = frames[frames.length - 1];
    const item = frame.items.next();
    if (item.done) {
      active.delete(frame.value);
      frames.pop();
      text += frame.end;
      continue;
    }
    if (!frame.first) text += ",";
    frame.first = false;
    const [key, child] = item.value;
    if (key !== undefined) text += jsonString(key) + ":";
    append(child);
  }
  return text;
}

export function canonicalJsonBytes(value: unknown): Uint8Array {
  return encoder.encode(canonicalJson(value));
}

export function parseCanonicalJson(bytes: Uint8Array): unknown {
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch (error) {
    throw new TypeError("Invalid UTF-8 in v6 JSON", { cause: error });
  }
  checkJsonTextDepth(text);
  // The native parser validates the remaining JSON syntax.
  const value: unknown = JSON.parse(text);
  if (canonicalJson(value) !== text) throw new TypeError("Noncanonical v6 JSON");
  return value;
}
