import { MUtf8Decoder } from "mutf-8";
import { gzipSync } from "fflate";
import { TAG } from "nbtify";

const mib = 1024 * 1024;
export const MAX_SCHEMATIC_FILE_BYTES = 32 * mib;
const MAX_NBT_BYTES = 32 * mib;
const MAX_NBT_ENTRIES = 250_000;
const MAX_NBT_DEPTH = 128;
const gzipInputChunkSize = 8 * 1024;
const numericWidths = [0, 1, 2, 4, 8, 4, 8];

export function checkNbtByteLength(length: number): void {
  if (length > MAX_NBT_BYTES) throw new Error("Uncompressed schematic NBT exceeds the 32 MiB limit.");
}

export async function inflateSchematic(bytes: Uint8Array): Promise<Uint8Array> {
  let offset = 0;
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      const chunk = bytes.subarray(offset, offset + gzipInputChunkSize);
      controller.enqueue(new Uint8Array(chunk));
      offset += chunk.byteLength;
      if (offset >= bytes.length) controller.close();
    },
  });
  // Limit accumulated output while decompressing. The input chunk size also
  // bounds how much a single transform can emit before we check it again.
  const reader = source.pipeThrough(new DecompressionStream("gzip")).getReader();
  let outputLength = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      outputLength += value.byteLength;
      checkNbtByteLength(outputLength);
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }

  const output = new Uint8Array(outputLength);
  offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

/** Canonicalize generated Desktop genMC source bytes across JS runtimes. */
export async function canonicalDesktopSchematicGzip(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.byteLength > MAX_SCHEMATIC_FILE_BYTES) throw new Error("Generated schematic exceeds the 32 MiB file limit.");
  const raw = await inflateSchematic(bytes);
  const result = gzipSync(raw, { mtime: 0 });
  if (result.byteLength > MAX_SCHEMATIC_FILE_BYTES) throw new Error("Canonical schematic exceeds the 32 MiB file limit.");
  return result;
}

/** Checks bounds and rejects ambiguous names before the NBT library makes objects. */
export function checkJavaCompound(bytes: Uint8Array, maxEntries = MAX_NBT_ENTRIES): number {
  checkNbtByteLength(bytes.length);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new MUtf8Decoder("mutf-8", { fatal: true, ignoreBOM: true });
  let offset = 0;
  let entries = 0;
  if (view.getUint8(take(1)) !== TAG.COMPOUND) throw new Error("Expected an NBT root Compound.");
  readString();
  payload(TAG.COMPOUND, 0);
  if (offset !== bytes.length) throw new Error("Unexpected data after the NBT root Compound.");
  return entries;

  function take(length: number): number {
    const start = offset;
    offset += length;
    if (offset > bytes.length) throw new Error("Unexpected end of NBT data.");
    return start;
  }

  function readLength(): number {
    const length = view.getInt32(take(4));
    if (length < 0) throw new Error("NBT collection length cannot be negative.");
    return length;
  }

  function readString(): string {
    const length = view.getUint16(take(2));
    const start = take(length);
    const value = decoder.decode(bytes.subarray(start, offset));
    // The decoder used by nbtify strips a leading U+FEFF by default.
    if (value.startsWith("\uFEFF")) throw new Error("NBT strings starting with U+FEFF are unsupported.");
    return value;
  }

  function count(amount: number): void {
    entries += amount;
    if (entries > maxEntries) throw new Error(`Schematic NBT exceeds the ${maxEntries.toLocaleString("en-US")} entry limit.`);
  }

  function payload(type: number, depth: number): void {
    count(1);
    if (depth > MAX_NBT_DEPTH) throw new Error("Schematic NBT exceeds the nesting limit of 128 levels.");
    const width = numericWidths[type];
    if (width) {
      take(width);
      return;
    }
    switch (type) {
      case TAG.BYTE_ARRAY:
        take(readLength());
        return;
      case TAG.STRING:
        readString();
        return;
      case TAG.LIST: {
        const element = view.getUint8(take(1));
        const length = readLength();
        if (element > TAG.LONG_ARRAY || (element === TAG.END && length !== 0)) {
          throw new Error("Invalid NBT list element type.");
        }
        const entryWidth = numericWidths[element];
        if (entryWidth) {
          count(length);
          take(entryWidth * length);
        } else {
          for (let i = 0; i < length; i++) payload(element, depth + 1);
        }
        return;
      }
      case TAG.COMPOUND: {
        const names = new Set<string>();
        for (let child = view.getUint8(take(1)); child !== TAG.END; child = view.getUint8(take(1))) {
          const name = readString();
          // The ordinary object used for an nbtify Compound invokes the prototype setter here.
          if (name === "__proto__") throw new Error('NBT compound field "__proto__" is unsupported.');
          if (names.has(name)) throw new Error(`Duplicate NBT compound field ${JSON.stringify(name)}.`);
          names.add(name);
          payload(child, depth + 1);
        }
        return;
      }
      case TAG.INT_ARRAY:
      case TAG.LONG_ARRAY: {
        const length = readLength();
        count(length);
        take((type === TAG.INT_ARRAY ? 4 : 8) * length);
        return;
      }
      default:
        throw new Error(`Unsupported NBT tag type ${type}.`);
    }
  }
}
