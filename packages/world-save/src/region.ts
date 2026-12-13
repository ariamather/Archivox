const SECTOR = 4096;

export interface ChunkRecord { cx: number; cz: number; compressed: Uint8Array }

export function regionBytes(records: readonly ChunkRecord[], timestamp: number) {
  const header = new Uint8Array(2 * SECTOR);
  const table = new DataView(header.buffer);
  let nextSector = 2;
  const offsets: number[] = [];
  for (const { cx, cz, compressed } of records) {
    const rx = Math.floor(cx / 32), rz = Math.floor(cz / 32);
    const slot = (cx - rx * 32) + (cz - rz * 32) * 32;
    const sectors = Math.ceil((5 + compressed.length) / SECTOR);
    if (sectors > 255) throw new Error(`Chunk (${cx}, ${cz}) needs ${sectors} sectors; Anvil limit is 255`);
    table.setUint32(slot * 4, nextSector * 256 + sectors);
    table.setUint32(SECTOR + slot * 4, timestamp);
    offsets.push(nextSector * SECTOR);
    nextSector += sectors;
  }
  const region = new Uint8Array(nextSector * SECTOR);
  const view = new DataView(region.buffer);
  region.set(header);
  records.forEach(({ compressed }, i) => {
    const start = offsets[i];
    view.setUint32(start, compressed.length + 1);
    region[start + 4] = 2;
    region.set(compressed, start + 5);
  });
  return region;
}
