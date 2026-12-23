import type { RegionFile } from "./sink.ts";

const sector = 4096;

export function sectorCount(bytes: number) {
  const count = Math.ceil((bytes + 5) / sector);
  if (count > 255) throw new Error("Anvil limit is 255 sectors, needed " + count);
  return count;
}

export class Region {
  readonly file: RegionFile;
  readonly #header = new Uint8Array(2 * sector);
  #next = 2;
  constructor(file: RegionFile) { this.file = file; }

  reserve() { return this.file.write(0, this.#header.slice()); }

  async append(slot: number, compressed: Uint8Array) {
    const count = sectorCount(compressed.length);
    const bytes = new Uint8Array(count * sector);
    new DataView(bytes.buffer).setUint32(0, compressed.length + 1);
    bytes[4] = 2;
    bytes.set(compressed, 5);
    await this.file.write(this.#next * sector, bytes);
    const table = new DataView(this.#header.buffer);
    table.setUint32(slot * 4, this.#next * 256 + count);
    // Keep generated regions reproducible. Wall time belongs to the receipt.
    table.setUint32(sector + slot * 4, 1);
    this.#next += count;
  }

  async finish() {
    try { await this.file.write(0, this.#header); }
    finally { await this.file.close(); }
  }
}
