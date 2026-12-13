import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { Unzlib } from "fflate";

export const maxReferenceSourceBytes = 16 * 1024 * 1024;
export const maxReferenceBytes = 2 * 1024 * 1024;
export const maxReferenceNodeBytes = 8 * 1024 * 1024;
export const maxReferenceDimension = 1536;
const maxSourceDimension = 8192;
const maxSourcePixels = 24 * 1024 * 1024;

export type ProjectWorkflowMode = "free" | "strict_replication";
export type ReferenceFacing = "front" | "back" | "left" | "right";
export type ReferenceCrop = { x: number; y: number; width: number; height: number };
export type ReferenceImageMetadata = { sourceUrl?: string; facing: ReferenceFacing; crop?: ReferenceCrop };
export type ReferenceAssetMetadata = ReferenceImageMetadata & {
  nodeId: string;
  refId: string;
  mimeType: "image/png";
  width: number;
  height: number;
  byteLength: number;
  sha256: string;
};
/** Base64 contains the normalized offline copy. The hash addresses these exact bytes. */
export type ReferenceAsset = ReferenceAssetMetadata & { base64: string };

function invalid(field: string): never {
  throw new TypeError(`Invalid reference image ${field}.`);
}

const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];
const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  for (let bit = 0; bit < 8; bit++) index = (index >>> 1) ^ (index & 1 ? 0xedb8_8320 : 0);
  return index;
});

function ascii(bytes: Uint8Array, at: number, length: number) {
  return String.fromCharCode(...bytes.subarray(at, at + length));
}

function dimensions(width: number, height: number) {
  if (width < 1 || height < 1 || width > maxSourceDimension || height > maxSourceDimension ||
      width * height > maxSourcePixels) invalid("dimensions");
  return { width, height };
}

function join(chunks: Uint8Array[]) {
  const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

function readPng(bytes: Uint8Array, stored = false) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!pngSignature.every((byte, index) => bytes[index] === byte) ||
      bytes.length < 45 || view.getUint32(8) !== 13 || ascii(bytes, 12, 4) !== "IHDR") invalid("PNG header");
  const size = dimensions(view.getUint32(16), view.getUint32(20));
  const depth = bytes[24], color = bytes[25];
  const depths: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
  if (!depths[color]?.includes(depth) || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] > 1) invalid("PNG header");
  if (stored && (Math.max(size.width, size.height) > maxReferenceDimension || depth !== 8 ||
      (color !== 2 && color !== 6) || bytes[28] !== 0)) invalid("stored PNG encoding");
  const chunks = [bytes.subarray(0, 8)];
  const compressed: Uint8Array[] = [];
  let data = false, dataEnded = false, header = false, end = false;
  let chunkCount = 0;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    if (++chunkCount > 16_384) invalid("PNG chunk count");
    const length = view.getUint32(offset);
    const next = offset + 12 + length;
    const kind = ascii(bytes, offset + 4, 4);
    if (next > bytes.length || !/^[A-Za-z]{4}$/.test(kind)) invalid("PNG chunk");
    let crc = 0xffff_ffff;
    for (let at = offset + 4; at < next - 4; at++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[at]) & 255];
    if (((crc ^ 0xffff_ffff) >>> 0) !== view.getUint32(next - 4)) invalid("PNG checksum");
    if (kind === "IHDR") {
      if (header) invalid("PNG header");
      header = true;
    } else if (kind === "IDAT") {
      if (dataEnded) invalid("PNG data");
      data = true;
      if (stored) compressed.push(bytes.subarray(offset + 8, next - 4));
    } else if (data) dataEnded = true;
    if (kind === "IEND") {
      if (length !== 0 || next !== bytes.length || !data) invalid("PNG ending");
      end = true;
    }
    if (["acTL", "fcTL", "fdAT"].includes(kind)) invalid("animation");
    const essential = ["IHDR", "IDAT", "IEND"].includes(kind);
    if (!essential && (stored || kind[0] === kind[0].toUpperCase() && kind !== "PLTE")) invalid("PNG chunk");
    // Retain bounded color and transparency metadata, dropping ICC profiles,
    // comments and other ancillary content before the browser decoder runs.
    const safeLengths: Record<string, number> = { PLTE: 768, tRNS: 256, sRGB: 1, gAMA: 4, cHRM: 32 };
    if (essential || Object.hasOwn(safeLengths, kind) && length <= safeLengths[kind]) {
      chunks.push(bytes.subarray(offset, next));
    }
    offset = next;
  }
  if (!end) invalid("PNG ending");
  if (stored) validatePngPixels(compressed, size.width * (color === 6 ? 4 : 3) + 1, size.height);
  return { ...size, chunks };
}

function validatePngPixels(chunks: Uint8Array[], stride: number, height: number) {
  const compressed = join(chunks);
  if (compressed.length < 7 || (compressed[0] & 15) !== 8 || compressed[0] >>> 4 > 7 ||
      (compressed[0] * 256 + compressed[1]) % 31 !== 0 || compressed[1] & 32) invalid("PNG compression");
  let count = 0, a = 1, b = 0;
  const inflate = new Unzlib(output => {
    if (count + output.length > stride * height) invalid("PNG decode size");
    for (const byte of output) {
      if (count++ % stride === 0 && byte > 4) invalid("PNG row filter");
      a = (a + byte) % 65521;
      b = (b + a) % 65521;
    }
  });
  try {
    for (let start = 0; start < compressed.length; start += 4096) {
      const end = Math.min(start + 4096, compressed.length);
      inflate.push(compressed.subarray(start, end), end === compressed.length);
    }
  } catch {
    invalid("PNG pixel data");
  }
  const checksum = new DataView(compressed.buffer).getUint32(compressed.length - 4);
  if (count !== stride * height || checksum !== b * 65536 + a) invalid("PNG pixel data");
}

function readJpeg(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let size: ReturnType<typeof dimensions> | undefined;
  let scan = false;
  for (let offset = 2; offset < bytes.length;) {
    if (scan) offset = bytes.indexOf(255, offset);
    if (offset < 0 || bytes[offset++] !== 255) break;
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    if (scan && (marker === 0 || marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 && size && scan && offset === bytes.length) return size;
    if (offset + 2 > bytes.length || marker < 0xc0 || marker === 0xd8 || marker === 0xdc) break;
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > bytes.length) break;
    if (marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (size || ![0xc0, 0xc1, 0xc2].includes(marker) || length < 8 || bytes[offset + 2] !== 8) break;
      size = dimensions(view.getUint16(offset + 5), view.getUint16(offset + 3));
    }
    scan = marker === 0xda;
    offset += length;
  }
  return invalid("JPEG header or scan");
}

function readWebp(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u24 = (at: number) => bytes[at] + bytes[at + 1] * 256 + bytes[at + 2] * 65536;
  if (bytes.length < 20 || view.getUint32(4, true) !== bytes.length - 8) invalid("WebP header");
  let declared: ReturnType<typeof dimensions> | undefined;
  let size: typeof declared;
  for (let offset = 12; offset < bytes.length;) {
    if (offset + 8 > bytes.length) invalid("WebP chunk");
    const kind = ascii(bytes, offset, 4), length = view.getUint32(offset + 4, true), start = offset + 8;
    const next = start + length + (length % 2);
    if (next > bytes.length) invalid("WebP chunk");
    if (kind === "VP8X") {
      if (offset !== 12 || length !== 10 || bytes[start] & 2) invalid("WebP header or animation");
      declared = dimensions(1 + u24(start + 4), 1 + u24(start + 7));
    }
    if (kind === "ANIM" || kind === "ANMF") invalid("animation");
    if (kind === "VP8 " || kind === "VP8L") {
      if (size) invalid("WebP image");
      if (kind === "VP8 " && length >= 10 && !(bytes[start] & 1) &&
          bytes[start + 3] === 157 && bytes[start + 4] === 1 && bytes[start + 5] === 42) {
        size = dimensions(view.getUint16(start + 6, true) & 0x3fff, view.getUint16(start + 8, true) & 0x3fff);
      } else if (kind === "VP8L" && length >= 5 && bytes[start] === 47) {
        const flags = view.getUint32(start + 1, true);
        if (flags >>> 29) invalid("WebP lossless version");
        size = dimensions(1 + (flags & 0x3fff), 1 + ((flags >>> 14) & 0x3fff));
      } else invalid("WebP header");
    }
    offset = next;
  }
  if (!size || declared && (size.width !== declared.width || size.height !== declared.height)) return invalid("WebP dimensions");
  return size;
}

export function readReferenceRaster(bytes: Uint8Array) {
  if (bytes.length > maxReferenceSourceBytes) invalid("byte length");
  if (pngSignature.every((byte, index) => bytes[index] === byte)) {
    const { width, height, chunks } = readPng(bytes);
    return { mimeType: "image/png", width, height, bytes: join(chunks) };
  }
  if (bytes[0] === 255 && bytes[1] === 216) return { mimeType: "image/jpeg", ...readJpeg(bytes), bytes };
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
    return { mimeType: "image/webp", ...readWebp(bytes), bytes };
  }
  return invalid("type (expected PNG, JPEG or WebP)");
}

/** Remove encoder metadata and retain the bounded PNG bitstream as the offline copy. */
export function normalizedReferencePng(bytes: Uint8Array): Uint8Array {
  const { chunks } = readPng(bytes);
  return join(chunks.filter((chunk, index) => index === 0 || ["IHDR", "IDAT", "IEND"].includes(ascii(chunk, 4, 4))));
}

export function referenceSha256(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

export function decodeReferenceBase64(value: unknown, limit = maxReferenceBytes): Uint8Array {
  if (typeof value !== "string" || !value.length || value.length > Math.ceil(limit / 3) * 4 ||
      value.length % 4 || /[^A-Za-z0-9+/=]/.test(value)) invalid("base64");
  const padding = value.endsWith("==") ? 2 : Number(value.endsWith("="));
  if (value.indexOf("=") !== (padding ? value.length - padding : -1) || value.length / 4 * 3 - padding > limit ||
      padding && (base64Alphabet.indexOf(value[value.length - padding - 1]) & (padding === 2 ? 15 : 3))) invalid("base64");
  const native = Uint8Array as typeof Uint8Array & { fromBase64?(data: string): Uint8Array };
  if (native.fromBase64) return native.fromBase64(value);
  return Uint8Array.from(atob(value), char => char.charCodeAt(0));
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(label);
  return value as Record<string, unknown>;
}

export function readReferenceMetadata({ sourceUrl, facing, crop }: Record<string, unknown>): ReferenceImageMetadata {
  if (facing !== "front" && facing !== "back" && facing !== "left" && facing !== "right") invalid("facing");
  let bounds: ReferenceCrop | undefined;
  if (crop !== undefined) {
    const row = object(crop, "crop");
    const keys = ["x", "y", "width", "height"] as const;
    if (Object.keys(row).length !== keys.length || !keys.every(key => typeof row[key] === "number" &&
        Number.isFinite(row[key]) && row[key] >= 0 && row[key] <= 1)) invalid("crop");
    const { x, y, width, height } = row as ReferenceCrop;
    if (!width || !height || x + width > 1 || y + height > 1) invalid("crop");
    bounds = { x, y, width, height };
  }
  if (sourceUrl !== undefined) {
    if (typeof sourceUrl !== "string" || sourceUrl.length > 2048 || /[\s\\\u0000-\u001f\u007f]/u.test(sourceUrl) ||
        !/^https?:\/\/[^/@?#]+(?:[/?#]|$)/iu.test(sourceUrl)) invalid("source URL");
    let url: URL;
    try { url = new URL(sourceUrl); } catch { invalid("source URL"); }
    if (!url.hostname || url.username || url.password) invalid("source URL");
  }
  return { facing, ...(sourceUrl !== undefined && { sourceUrl }), ...(bounds && { crop: bounds }) };
}

export function isReferenceIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u.test(value);
}

export function isProjectWorkflowMode(value: unknown): value is ProjectWorkflowMode {
  return value === "free" || value === "strict_replication";
}

export function referenceAssetMetadata({ base64: _base64, ...metadata }: ReferenceAsset): ReferenceAssetMetadata {
  return metadata;
}

export function readReferenceAssets(value: unknown): ReferenceAsset[] {
  if (!Array.isArray(value)) invalid("manifest");
  const seen = new Set<string>();
  const nodeSizes = new Map<string, number>();
  return value.map(entry => {
    const row = object(entry, "entry");
    const { nodeId, refId, sha256, mimeType, width, height, byteLength, base64 } = row;
    if (!isReferenceIdentifier(nodeId) || !isReferenceIdentifier(refId) || seen.has(refId) ||
        mimeType !== "image/png" || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(sha256) ||
        Object.keys(row).some(key => !["nodeId", "refId", "sha256", "mimeType", "width", "height", "byteLength",
          "base64", "sourceUrl", "facing", "crop"].includes(key))) invalid("entry");
    const metadata = readReferenceMetadata(row);
    const bytes = decodeReferenceBase64(base64);
    const nodeSize = (nodeSizes.get(nodeId) ?? 0) + bytes.length;
    if (nodeSize > maxReferenceNodeBytes) invalid("node byte quota (8 MiB)");
    if (bytes.length !== byteLength || referenceSha256(bytes) !== sha256) invalid("byte length or SHA-256");
    const image = readPng(bytes, true);
    if (width !== image.width || height !== image.height) invalid("stored dimensions");
    seen.add(refId);
    nodeSizes.set(nodeId, nodeSize);
    return { nodeId, refId, sha256, mimeType, width, height, byteLength, base64: base64 as string, ...metadata };
  });
}
