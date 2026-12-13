import type { SceneHistorySnapshot } from "../../core/src/index.ts";
import type { Entries, EntryName } from "./archive.ts";

type Block = SceneHistorySnapshot["base"][number];
const encoder = new TextEncoder();

export function rowFields({ x, y, z, state }: Omit<Block, "entity">) {
  return JSON.stringify({ x, y, z, state });
}

// Row accounting excludes its enclosing array and the comma between adjacent rows.
type WireRow = Omit<Block, "entity"> & { readonly entity?: readonly number[] | Uint8Array };

export function normalizedRowBytes(row: WireRow): number {
  const { entity } = row;
  let bytes = encoder.encode(rowFields(row)).length;
  if (entity !== undefined) {
    bytes += ',"entity":[]'.length + Math.max(0, entity.length - 1);
    for (const byte of entity) bytes += 1 + Number(byte >= 10) + Number(byte >= 100);
  }
  return bytes;
}

/** Fixed local and central headers plus ASCII names. For changed JSON entries the
 * bound includes fflate 0.8's deflateSync output allocation. Source entries are stored.
 */
export function archiveEntryBound(name: EntryName, bytes: number, packedBytes?: number) {
  const upper = name.startsWith("source.") ? bytes : bytes + 5 * (1 + Math.ceil(bytes / 7000));
  return 30 + 46 + 2 * name.length + (packedBytes ?? upper);
}

export function measureEncodedArchive(entries: Entries, archive: Uint8Array) {
  const entryBytes: Partial<Record<EntryName, number>> = {};
  const packedBytes: Partial<Record<EntryName, number>> = {};
  // The writer uses fixed ASCII names and local headers without data descriptors or extras.
  const headers = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  let offset = 0;
  let inflatedBytes = 0;
  for (const [name, bytes] of entries) {
    const packed = headers.getUint32(offset + 18, true);
    packedBytes[name] = packed;
    offset += 30 + name.length + packed;
    entryBytes[name] = bytes.length;
    inflatedBytes += bytes.length;
  }
  return { entryBytes, packedBytes, inflatedBytes, archiveBytes: archive.length };
}
