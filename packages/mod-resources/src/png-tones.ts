import { crc32, inflateExact } from "./archive.ts";
import { textureHeader } from "./png-header.ts";

type Png = { width: number; height: number; pixels: Uint8Array };
export type ToneSample = { red: number; green: number; blue: number; alpha: number };
type Bounds = readonly [number, number, number, number];

const colorChannels = new Map([[0, 1], [2, 3], [3, 1], [4, 2], [6, 4]]);
const packedDepths = new Map([[0, [1, 2, 4, 8, 16]], [3, [1, 2, 4, 8]]]);
const transparencyLengths = new Map([[0, 2], [2, 6]]);
const passes = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

function inflatePng(bytes: Uint8Array, size: number) {
  if (bytes.length <= 6 || (bytes[0] & 15) !== 8 || bytes[0] >>> 4 > 7 || (bytes[1] & 32) ||
      (bytes[0] * 256 + bytes[1]) % 31) return;
  const end = bytes.length - 4;
  const output = inflateExact(bytes.subarray(2, end), size);
  if (!output) return;
  let low = 1;
  let high = 0;
  for (const byte of output) {
    low = (low + byte) % 65_521;
    high = (high + low) % 65_521;
  }
  if (high * 65_536 + low === new DataView(bytes.buffer, bytes.byteOffset).getUint32(end)) return output;
}

function paeth(left: number, up: number, corner: number) {
  const a = Math.abs(up - corner);
  const b = Math.abs(left - corner);
  const c = Math.abs(left + up - corner * 2);
  return a <= b && a <= c ? left : b <= c ? up : corner;
}

function unfilter(row: Uint8Array, prior: Uint8Array, filter: number, stride: number) {
  if (!filter) return;
  for (let offset = 0; offset < row.length; offset++) {
    const above = prior[offset];
    const left = row[offset - stride] ?? 0;
    const corner = prior[offset - stride] ?? 0;
    row[offset] += filter === 1 ? left : filter === 2 ? above : filter === 3 ? (left + above) >>> 1 : paeth(left, above, corner);
  }
}

function sampleChannel(row: Uint8Array, sample: number, depth: number) {
  if (depth === 8) return row[sample];
  if (depth === 16) return row[sample * 2] * 256 + row[sample * 2 + 1];
  const bit = sample * depth;
  return (row[bit >>> 3] >>> (8 - (bit & 7) - depth)) & ((1 << depth) - 1);
}

export function decodeTexture(bytes: Uint8Array, reserve: (pixels: number) => boolean): Png | undefined {
  if (bytes.length < 45) return;
  const header = textureHeader(bytes);
  if (!header) return;
  const { width, height, view } = header;
  const u32 = (offset: number) => view.getUint32(offset);
  if (u32(8) !== 13 || crc32(bytes.subarray(12, 29)) !== u32(29)) return;
  const [depth, color, compression, filter, interlace] = bytes.subarray(24, 29);
  const channels = colorChannels.get(color);
  const legalDepths = packedDepths.get(color) ?? [8, 16];
  if (!channels || !legalDepths.includes(depth) || compression || filter || interlace > 1) return;

  let palette: Uint8Array | undefined;
  let transparency: Uint8Array | undefined;
  const compressed = new Uint8Array(bytes.length);
  let compressedSize = 0;
  let ended = false;
  let afterData = false;
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const length = u32(offset);
    const end = offset + 8 + length;
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== u32(end)) return;
    const kind = u32(offset + 4);
    const data = bytes.subarray(offset + 8, end);
    if (kind !== 0x49444154 && compressedSize) afterData = true;
    switch (kind) {
      case 0x504c5445: // PLTE
        if (palette || afterData || transparency || !length || length % 3 || length > 768 || color === 0 || color === 4) return;
        palette = data;
        break;
      case 0x74524e53: // tRNS
        if (transparency || afterData || (color === 3 ? !palette || length > palette.length / 3 : length !== transparencyLengths.get(color))) return;
        transparency = data;
        break;
      case 0x49444154: // IDAT
        if (afterData) return;
        compressed.set(data, compressedSize);
        compressedSize += length;
        break;
      case 0x49454e44: // IEND
        if (length || end + 4 !== bytes.length) return;
        ended = true;
        break;
      default:
        if (!(bytes[offset + 4] & 32)) return; // Unknown critical chunk.
    }
    offset = end + 4;
  }
  if (!ended || !compressedSize || color === 3 && (!palette || palette.length / 3 > 1 << depth) || !reserve(width * height)) return;

  const bits = depth * channels;
  const stride = Math.ceil(bits / 8);
  const rows = (interlace ? passes : [[0, 0, 1, 1]]).map(([x, y, dx, dy]) => {
    const columns = Math.max(0, Math.ceil((width - x) / dx));
    const count = Math.max(0, Math.ceil((height - y) / dy));
    return { x, y, dx, dy, columns, count, length: Math.ceil(columns * bits / 8) };
  }).filter(({ columns, count }) => columns && count);
  const raw = inflatePng(compressed.subarray(0, compressedSize), rows.reduce((sum, row) => sum + row.count * (row.length + 1), 0));
  if (!raw) return;

  // Minecraft block models use the first frame of an animated vertical strip.
  const sampleHeight = Math.min(width, height);
  const pixels = new Uint8Array(width * sampleHeight * 4);
  const transparent = transparency && new DataView(transparency.buffer, transparency.byteOffset, transparency.byteLength);
  const maxChannel = (1 << depth) - 1;
  const byte = (value: number) => Math.round(value * 255 / maxChannel);
  let offset = 0;
  for (const { x, y, dx, dy, columns, count, length } of rows) {
    let prior = new Uint8Array(length);
    for (let i = 0; i < count; i++) {
      const filter = raw[offset++];
      if (filter > 4) return;
      const row = raw.subarray(offset, offset + length);
      offset += length;
      const line = y + i * dy;
      if (line >= sampleHeight) continue;
      unfilter(row, prior, filter, stride);
      prior = row;
      for (let j = 0; j < columns; j++) {
        const destination = (line * width + x + j * dx) * 4;
        const sample = j * channels;
        const first = sampleChannel(row, sample, depth);
        let alpha = 255;
        if (color === 3) {
          if (first * 3 + 2 >= palette!.length) return;
          pixels.set(palette!.subarray(first * 3, first * 3 + 3), destination);
          alpha = transparency?.[first] ?? 255;
        } else if (color === 0 || color === 4) {
          pixels.fill(byte(first), destination, destination + 3);
          if (color === 4) alpha = byte(sampleChannel(row, sample + 1, depth));
          else if (transparent?.getUint16(0) === first) alpha = 0;
        } else {
          const green = sampleChannel(row, sample + 1, depth);
          const blue = sampleChannel(row, sample + 2, depth);
          pixels[destination] = byte(first);
          pixels[destination + 1] = byte(green);
          pixels[destination + 2] = byte(blue);
          if (color === 6) alpha = byte(sampleChannel(row, sample + 3, depth));
          else if (transparent?.getUint16(0) === first && transparent.getUint16(2) === green && transparent.getUint16(4) === blue) alpha = 0;
        }
        pixels[destination + 3] = alpha;
      }
    }
  }
  return { width, height: sampleHeight, pixels };
}

export function textureSampler() {
  const textures = new WeakMap<Uint8Array, { png: Png; samples: Map<string, ToneSample> } | undefined>();
  let pixelBudget = 8 * 1024 * 1024;
  let sampleBudget = 16 * 1024 * 1024;
  const reserve = (pixels: number) => {
    if (pixels > pixelBudget) return false;
    pixelBudget -= pixels;
    return true;
  };

  return (bytes: Uint8Array, [uMin, vMin, uMax, vMax]: Bounds): ToneSample | undefined => {
    if (!textures.has(bytes)) {
      const png = decodeTexture(bytes, reserve);
      textures.set(bytes, png && { png, samples: new Map() });
    }
    const texture = textures.get(bytes);
    if (!texture) return;
    const { png: { width, height, pixels }, samples } = texture;
    const x0 = Math.max(0, Math.floor(uMin * width)), y0 = Math.max(0, Math.floor(vMin * height));
    const x1 = Math.min(width, Math.ceil(uMax * width)), y1 = Math.min(height, Math.ceil(vMax * height));
    if (x0 >= x1 || y0 >= y1) return;
    const key = `${x0},${y0},${x1},${y1}`;
    const known = samples.get(key);
    if (known) return known;
    const count = (x1 - x0) * (y1 - y0);
    if (count > sampleBudget) return;
    sampleBudget -= count;
    const result = { red: 0, green: 0, blue: 0, alpha: 0 };
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const index = (y * width + x) * 4;
      const alpha = pixels[index + 3];
      result.red += pixels[index] * alpha;
      result.green += pixels[index + 1] * alpha;
      result.blue += pixels[index + 2] * alpha;
      result.alpha += alpha;
    }
    for (const channel of ["red", "green", "blue", "alpha"] as const) result[channel] /= count * 255;
    if (samples.size < 64) samples.set(key, result);
    return result;
  };
}
