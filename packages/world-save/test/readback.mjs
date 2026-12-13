import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";

// Independent big-endian Java NBT decoder for these ASCII fixtures. Keep field and list types for assertions.
export const types = Symbol("NBT types");
export function decodeNbt(input) {
  const b = Buffer.from(input);
  let p = 0;
  const byte = () => b.readUInt8(p++);
  const int = () => { const n = b.readInt32BE(p); p += 4; return n; };
  function string() {
    const len = b.readUInt16BE(p);
    p += 2;
    const s = b.toString("utf8", p, p + len);
    p += len;
    return s;
  }
  function value(type) {
    switch (type) {
      case 1: return b.readInt8(p++);
      case 2: { const n = b.readInt16BE(p); p += 2; return n; }
      case 3: return int();
      case 4: { const n = b.readBigInt64BE(p); p += 8; return n; }
      case 5: { const n = b.readFloatBE(p); p += 4; return n; }
      case 6: { const n = b.readDoubleBE(p); p += 8; return n; }
      case 7: { const n = int(); const bytes = b.subarray(p, p + n); p += n; return bytes; }
      case 8: return string();
      case 9: {
        const child = byte();
        const list = Array.from({ length: int() }, () => value(child));
        Object.defineProperty(list, types, { value: child });
        return list;
      }
      case 10: {
        const compound = {}, fields = {};
        Object.defineProperty(compound, types, { value: fields });
        let t;
        while ((t = byte()) !== 0) {
          const key = string();
          fields[key] = t;
          compound[key] = value(t);
        }
        return compound;
      }
      case 11: return Array.from({ length: int() }, int);
      case 12: return Array.from({ length: int() }, () => value(4));
      default: assert.fail("Unexpected NBT type " + type);
    }
  }
  assert.equal(byte(), 10);
  assert.equal(string(), "");
  const root = value(10);
  assert.equal(p, b.length);
  return root;
}

export function readRegions(files) {
  const chunks = new Map();
  for (const [path, bytes] of files) {
    if (!path.endsWith(".mca")) continue;
    const [, rx, rz] = /^region\/r\.(-?\d+)\.(-?\d+)\.mca$/.exec(path);
    const b = Buffer.from(bytes);
    assert.equal(b.length % 4096, 0);
    const occupied = new Set([0, 1]);
    for (let slot = 0; slot < 1024; slot++) {
      const sector = b.readUIntBE(slot * 4, 3);
      const count = b.readUInt8(slot * 4 + 3);
      const timestamp = b.readUInt32BE(4096 + slot * 4);
      if (!sector) {
        assert.equal(count, 0);
        assert.equal(timestamp, 0);
        continue;
      }
      assert.ok(timestamp > 0);
      const start = sector * 4096;
      const length = b.readUInt32BE(start);
      assert.equal(count, Math.ceil((length + 4) / 4096));
      for (let s = sector; s < sector + count; s++) {
        assert.ok(s < b.length / 4096 && !occupied.has(s), "overlapping or out-of-file sector");
        occupied.add(s);
      }
      assert.equal(b[start + 4], 2);
      const { buffer, engine } = inflateSync(b.subarray(start + 5, start + 4 + length), { info: true });
      assert.equal(engine.bytesWritten, length - 1);
      assert.ok(b.subarray(start + 4 + length, start + count * 4096).every(byte => !byte));
      const chunk = decodeNbt(buffer);
      const cx = Number(rx) * 32 + slot % 32, cz = Number(rz) * 32 + Math.floor(slot / 32);
      assert.equal(chunk.xPos, cx);
      assert.equal(chunk.zPos, cz);
      chunks.set(cx + "," + cz, chunk);
    }
    assert.equal(occupied.size * 4096, b.length);
  }
  return chunks;
}

export function blockAt(chunk, x, y, z) {
  const section = chunk.sections.find(s => s.Y === Math.floor(y / 16));
  const { data, palette } = section.block_states;
  if (palette.length === 1) return palette[0];
  const cell = (x & 15) + 16 * (z & 15) + 256 * (y & 15);
  const bits = Math.max(4, Math.ceil(Math.log2(palette.length)));
  const perWord = Math.floor(64 / bits);
  const index = Number((data[Math.floor(cell / perWord)] >> BigInt(bits * (cell % perWord))) & ((1n << BigInt(bits)) - 1n));
  assert.ok(index < palette.length);
  return palette[index];
}
