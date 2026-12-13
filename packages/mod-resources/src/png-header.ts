import { integerInRange } from "../../core/src/workflowNumbers.ts";

const maxPngBytes = 512 * 1024;
const maxPixels = 262_144;

/** The preview and pixel sampler use the same bounded PNG header. */
export function textureHeader(bytes: Uint8Array) {
  if (!integerInRange(bytes.byteLength, 33, maxPngBytes)) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a || view.getUint32(12) !== 0x49484452) return;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (!integerInRange(width, 1, 256) || !integerInRange(height, 1, 4096) || width * height > maxPixels) return;
  return { width, height, view };
}
