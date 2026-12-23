import { Gzip } from "fflate";
import { MUtf8Decoder, MUtf8Encoder } from "mutf-8";
import { Float32, Int8, Int16, Int32, TAG, TAG_TYPE, write, type CompoundTag, type Tag } from "nbtify";
import { JAVA_NBT } from "./exchange-common.ts";

export const MiB = 1024 ** 2;
export const IO_CHUNK = 64 * 1024;

// Structurally compatible with the project container's seekable snapshot and transactional sink.
export interface Input {
  readonly length: bigint;
  read(offset: bigint, length: number): Promise<Uint8Array>;
}
export interface Output {
  write(data: Uint8Array): Promise<void>;
  finish(): Promise<void>;
  abort(): Promise<void>;
}
export type Emit = Output["write"];
export interface NbtLimits {
  compressed: number;
  expanded: number;
  nodes: number;
  resident: number;
}
export const defaultLimits: NbtLimits = { compressed: 32 * MiB, expanded: 32 * MiB, nodes: 250_000, resident: 128 * MiB };

export function limit(metric: string, actual: number, maximum: number, code = "FORMAT_LIMIT") {
  if (!Number.isSafeInteger(actual) || actual < 0 || actual > maximum) {
    throw Object.assign(new RangeError(`${metric} = ${actual}, limit ${maximum}`), { code, metric, actual, limit: maximum });
  }
}

export async function* inputChunks(input: Input, maxBytes: number, signal?: AbortSignal) {
  limit("inputBytes", Number(input.length), maxBytes);
  for (let offset = 0; offset < Number(input.length);) {
    signal?.throwIfAborted();
    const length = Math.min(IO_CHUNK, Number(input.length) - offset);
    const chunk = await input.read(BigInt(offset), length);
    if (chunk.byteLength !== length) throw new Error("Short blueprint read");
    signal?.throwIfAborted();
    yield chunk;
    offset += length;
  }
}

export async function* inflateChunks(input: Input, limits = defaultLimits, signal?: AbortSignal, gzipRequired = true) {
  const it = inputChunks(input, limits.compressed, signal);
  const first = await it.next();
  if (first.done) throw new Error("Empty blueprint");
  const gzip = first.value[0] === 31 && first.value[1] === 139;
  if (!gzip && gzipRequired) throw new Error("Expected gzip NBT");
  let pending: Uint8Array | undefined = first.value;
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      const chunk = pending ?? (await it.next()).value;
      if (!chunk) return controller.close();
      // Keep large snapshot reads, but bound queued expansion of a highly compressible air run.
      const n = gzip ? 1024 : IO_CHUNK;
      pending = chunk.length > n ? chunk.subarray(n) : undefined;
      controller.enqueue(new Uint8Array(chunk.subarray(0, n)));
    },
  });
  const reader = (gzip ? source.pipeThrough(new DecompressionStream("gzip")) : source).getReader();
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      total += value.length;
      limit("expandedBytes", total, limits.expanded);
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    await it.return(undefined);
  }
}

// mtime is fixed so the dry run measures exactly what will be published.
export async function gzipNbt(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, emit: Emit,
  limits = defaultLimits, signal?: AbortSignal): Promise<number> {
  const pending: Uint8Array[] = [];
  const gzip = new Gzip({ mtime: 0 }, chunk => pending.push(chunk));
  let expanded = 0, compressed = 0;
  async function push(data: Uint8Array, final = false) {
    signal?.throwIfAborted();
    expanded += data.length;
    limit("expandedBytes", expanded, limits.expanded);
    gzip.push(data, final);
    for (const chunk of pending) {
      compressed += chunk.length;
      limit("compressedBytes", compressed, limits.compressed);
      await emit(chunk);
    }
    pending.length = 0;
  }
  for await (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i += IO_CHUNK) await push(chunk.subarray(i, i + IO_CHUNK));
  }
  await push(new Uint8Array(), true);
  return expanded;
}

/** Encoded named fields, excluding the anonymous compound header and its END. */
export async function fields(tags: CompoundTag): Promise<Uint8Array> {
  return (await write(tags, { ...JAVA_NBT, rootName: "" })).subarray(3, -1);
}

export function header(type: TAG, name: string, length?: number, listType?: TAG): Uint8Array {
  const key = new MUtf8Encoder().encode(name);
  limit("nameBytes", key.length, 65535);
  const bytes = new Uint8Array(3 + key.length + (length === undefined ? 0 : 4) + (listType === undefined ? 0 : 1));
  bytes[0] = type;
  new DataView(bytes.buffer).setUint16(1, key.length);
  bytes.set(key, 3);
  if (listType !== undefined) bytes[3 + key.length] = listType;
  if (length !== undefined) {
    limit("length", length, 0x7fff_ffff);
    new DataView(bytes.buffer).setInt32(bytes.length - 4, length);
  }
  return bytes;
}

export type NbtPath = readonly (string | number)[];
export type NbtEvent =
  | { kind: "array"; path: NbtPath; type: TAG; length: number; offset: number; data: Uint8Array }
  | { kind: "item"; path: NbtPath; index: number; length: number; value: Tag }
  | { kind: "root"; value: CompoundTag; nodes: number };
export interface NbtSelection {
  /** Selected arrays are raw big-endian segments, length in elements, offset in bytes. */
  arrays?(path: NbtPath, type: TAG): boolean;
  /** Selected list items are yielded independently. Selected fields remain empty in root metadata. */
  lists?(path: NbtPath, element: TAG): boolean;
  gzipRequired?: boolean;
}

const decoder = new MUtf8Decoder("mutf-8", { fatal: true, ignoreBOM: true });

/** Consume to the root event to verify the complete stream, including gzip trailer and trailing bytes. */
export async function* readNbtStream(input: Input, limits = defaultLimits, select: NbtSelection = {},
  signal?: AbortSignal): AsyncGenerator<NbtEvent> {
  const chunks = inflateChunks(input, limits, signal, select.gzipRequired);
  let buffer: Uint8Array = new Uint8Array(), cursor = 0, nodes = 0, retained = 0;
  function reserve(amount: number) {
    retained += amount;
    limit("metadataBytes", retained, limits.resident, "WORKING_SET");
  }
  // Parse synchronously inside each segment. A numeric yield requests a field spanning segments.
  type Parse<T> = Generator<NbtEvent | number, T, Uint8Array | undefined>;
  function* take(n: number): Parse<Uint8Array> {
    if (cursor + n <= buffer.length) {
      cursor += n;
      return buffer.subarray(cursor - n, cursor);
    }
    return (yield n)!;
  }
  async function span(n: number) {
    const bytes = new Uint8Array(n);
    for (let i = 0; i < n;) {
      if (cursor === buffer.length) {
        const next = await chunks.next();
        if (next.done) throw new Error("Truncated NBT");
        buffer = next.value;
        cursor = 0;
      }
      const count = Math.min(n - i, buffer.length - cursor);
      bytes.set(buffer.subarray(cursor, cursor + count), i);
      cursor += count;
      i += count;
    }
    return bytes;
  }
  function* view(n: number): Parse<DataView> {
    const bytes = yield* take(n);
    return new DataView(bytes.buffer, bytes.byteOffset, n);
  }
  function* string(): Parse<string> {
    const n = (yield* view(2)).getUint16(0);
    reserve(n * 2);
    const text = decoder.decode(yield* take(n));
    if (text.startsWith("\uFEFF")) throw new Error("Unsupported NBT BOM");
    return text;
  }
  function* length(): Parse<number> {
    const n = (yield* view(4)).getInt32(0);
    limit("length", n, limits.expanded);
    return n;
  }
  function* payload(type: TAG, path: NbtPath): Parse<Tag> {
    limit("depth", path.length, 128);
    limit("nodes", ++nodes, limits.nodes);
    reserve(80);
    switch (type) {
      case TAG.BYTE: return new Int8((yield* view(1)).getInt8(0));
      case TAG.SHORT: return new Int16((yield* view(2)).getInt16(0));
      case TAG.INT: return new Int32((yield* view(4)).getInt32(0));
      case TAG.LONG: return (yield* view(8)).getBigInt64(0);
      case TAG.FLOAT: return new Float32((yield* view(4)).getFloat32(0));
      case TAG.DOUBLE: return (yield* view(8)).getFloat64(0);
      case TAG.STRING: return yield* string();
      case TAG.COMPOUND: {
        const tag: CompoundTag = {};
        for (let child; (child = (yield* take(1))[0]) !== TAG.END;) {
          const name = yield* string();
          if (name === "__proto__" || Object.hasOwn(tag, name)) throw new Error("Invalid or duplicate NBT field " + name);
          tag[name] = yield* payload(child, [...path, name]);
        }
        return tag;
      }
      case TAG.LIST: {
        const element = (yield* take(1))[0], n = yield* length();
        if (element > TAG.LONG_ARRAY || (!element && n)) throw new Error("Invalid NBT list");
        limit("nodes", nodes + n, limits.nodes);
        const list = Object.assign([] as Tag[], { [TAG_TYPE]: element });
        const stream = select.lists?.(path, element);
        for (let i = 0; i < n; i++) {
          const start = retained;
          const value = yield* payload(element, [...path, i]);
          if (stream) {
            yield { kind: "item", path, index: i, length: n, value };
            retained = start;
          } else list.push(value);
        }
        return list;
      }
      case TAG.BYTE_ARRAY:
      case TAG.INT_ARRAY:
      case TAG.LONG_ARRAY: {
        const n = yield* length(), width = type === TAG.BYTE_ARRAY ? 1 : type === TAG.INT_ARRAY ? 4 : 8;
        const bytes = n * width;
        limit("arrayBytes", bytes, limits.expanded);
        if (select.arrays?.(path, type)) {
          for (let offset = 0; offset < bytes || offset === 0; offset += IO_CHUNK) {
            yield { kind: "array", path, type, length: n, offset, data: yield* take(Math.min(bytes - offset, IO_CHUNK)) };
          }
          return width === 1 ? new Int8Array() : width === 4 ? new Int32Array() : new BigInt64Array();
        }
        if (width > 1) limit("nodes", nodes += n, limits.nodes);
        reserve(bytes);
        const array = width === 1 ? new Int8Array(n) : width === 4 ? new Int32Array(n) : new BigInt64Array(n);
        for (let i = 0; i < n;) {
          const count = Math.min(n - i, IO_CHUNK / width);
          const raw = yield* view(count * width);
          if (array instanceof Int8Array) array.set(new Int8Array(raw.buffer, raw.byteOffset, count), i);
          else if (array instanceof Int32Array) for (let j = 0; j < count; j++) array[i+j] = raw.getInt32(j*4);
          else for (let j = 0; j < count; j++) array[i+j] = raw.getBigInt64(j*8);
          i += count;
        }
        return array;
      }
      default: throw new Error("Invalid NBT tag");
    }
  }
  function* parse(): Parse<CompoundTag> {
    if ((yield* take(1))[0] !== TAG.COMPOUND) throw new Error("Expected NBT compound");
    yield* string();
    return (yield* payload(TAG.COMPOUND, [])) as CompoundTag;
  }
  try {
    const parser = parse();
    let step = parser.next();
    while (!step.done) {
      if (typeof step.value === "number") step = parser.next(await span(step.value));
      else {
        yield step.value;
        signal?.throwIfAborted();
        step = parser.next();
      }
    }
    const value = step.value;
    if (cursor !== buffer.length || !(await chunks.next()).done) throw new Error("Trailing NBT data");
    yield { kind: "root", value, nodes };
  } finally {
    await chunks.return(undefined);
  }
}

// Incremental form of core/workflowEvidenceId's FIPS 180-4 digest. Only one partial block is retained.
const rounds = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
const rotate = (word: number, bits: number) => word >>> bits | word << (32 - bits);

export function outputDigest() {
  const tail = new Uint8Array(64);
  let length = 0;
  const state = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const words = new Uint32Array(64);
  function compress(data: DataView, offset: number) {
    for (let i = 0; i < 16; i++) words[i] = data.getUint32(offset + 4 * i);
    for (let i = 16; i < 64; i++) {
      const x = words[i - 15], y = words[i - 2];
      words[i] = words[i - 16] + (rotate(x, 7) ^ rotate(x, 18) ^ x >>> 3)
        + words[i - 7] + (rotate(y, 17) ^ rotate(y, 19) ^ y >>> 10);
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i++) {
      const t1 = h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + ((e & f) ^ (~e & g)) + rounds[i] + words[i];
      const t2 = (rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    [a, b, c, d, e, f, g, h].forEach((word, i) => { state[i] += word; });
  }
  function update(bytes: Uint8Array) {
    let offset = 0;
    const used = length % 64;
    length += bytes.length;
    if (used) {
      offset = Math.min(bytes.length, 64 - used);
      tail.set(bytes.subarray(0, offset), used);
      if (used + offset < 64) return;
      compress(new DataView(tail.buffer), 0);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (; offset + 64 <= bytes.length; offset += 64) compress(view, offset);
    tail.set(bytes.subarray(offset));
  }
  function finish() {
    const padding = new Uint8Array(64 - (length + 8) % 64 + 8);
    padding[0] = 0x80;
    new DataView(padding.buffer).setBigUint64(padding.length - 8, BigInt(length) * 8n);
    update(padding);
    return Array.from(state, word => word.toString(16).padStart(8, "0")).join("");
  }
  return { update, finish };
}
