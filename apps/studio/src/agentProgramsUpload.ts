import { integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import type { SceneBlock } from "../../../packages/core/src/index.ts";
import { normalizeBuildBlockState } from "../../../packages/agent-tools/src/build-operations.ts";
import { editError } from "../../../packages/agent-tools/src/edit-transaction.ts";
import { AIR } from "../../../packages/schematic/src/exchange-common.ts";
import { referenceSha256 } from "../../../packages/project-file/src/referenceAssets.ts";
import { buildPositionKey } from "@voxel/workflow-kernel/buildInspection";
import { fromBase64 } from "./nativeBridge.ts";
import { assertProgramWrite, includeProgramExtent, programBlockMap, programLimits, programSceneState, recordProgramRegion, stageProgramCell,
  splitProgramPath, type ProgramDelta, type ProgramRegion, type ProgramScope } from "@voxel/workflow-kernel/agentProgramsModel";

export const uploadLimits = { uploads: 4, chunks: 64, chunkCharacters: 600_000, expiresMs: 30 * 60 * 1000 };
const maxRuns = 10_000_000;
const decodeText = new TextDecoder("utf-8", { fatal: true });
const idPattern = /^[A-Za-z0-9_-]{4,64}$/;

interface Upload {
  at: number;
  fingerprints: (string | undefined)[];
  chunks?: (string | undefined)[];
}

export function readUploadId(value: unknown) {
  if (typeof value !== "string" || !idPattern.test(value)) throw new TypeError("Invalid uploadId.");
  return value;
}

export class ProgramUploads {
  private readonly uploads = new Map<string, Upload>();
  private readonly now: () => number;

  constructor(now = Date.now) { this.now = now; }

  private key(owner: string, projectId: string, uploadId: string) {
    const cutoff = this.now() - uploadLimits.expiresMs;
    for (const [key, value] of this.uploads) if (value.at < cutoff) this.uploads.delete(key);
    return JSON.stringify([owner, projectId, uploadId]);
  }

  put(owner: string, projectId: string, { uploadId: rawId, index, total, data }: Record<string, unknown>) {
    const uploadId = readUploadId(rawId);
    if (!integerInRange(total, 1, uploadLimits.chunks) ||
        !integerInRange(index, 0, total - 1)) {
      throw new RangeError("Provide an index below total and a total between 1 and 64.");
    }
    if (typeof data !== "string" || !data.length || data.length > uploadLimits.chunkCharacters) {
      throw new RangeError(`A chunk must have 1–${uploadLimits.chunkCharacters} characters.`);
    }
    const key = this.key(owner, projectId, uploadId);
    let upload = this.uploads.get(key);
    const digest = referenceSha256(new TextEncoder().encode(data));
    if (!upload) {
      if (this.uploads.size >= 128) throw new Error("Too many uploads in this session. Wait for old upload IDs to expire.");
      upload = { at: this.now(), fingerprints: new Array<string | undefined>(total).fill(undefined) };
      this.uploads.set(key, upload);
    }
    const previous = upload.fingerprints[index];
    if (upload.fingerprints.length !== total || previous !== undefined && previous !== digest) {
      throw editError("op_id_conflict", "This upload chunk already has different content or a different total.");
    }
    if (!upload.chunks) {
      if (Array.from(this.uploads.values()).filter(entry => !!entry.chunks).length >= uploadLimits.uploads) {
        throw new Error("Four uploads are already open.");
      }
      upload.chunks = new Array<string | undefined>(total).fill(undefined);
    }
    upload.at = this.now();
    upload.fingerprints[index] = digest;
    upload.chunks[index] = data;
    const missing = upload.chunks.flatMap((chunk, i) => chunk === undefined ? [i] : []);
    return { uploadId, total, received: total - missing.length, missing,
      next: missing.length ? "Send the missing chunks." : "Complete. Preview import with this uploadId." };
  }

  complete(owner: string, projectId: string, uploadId: string) {
    const key = this.key(owner, projectId, uploadId);
    const upload = this.uploads.get(key);
    const chunks = upload?.chunks;
    if (!chunks) throw new Error("Unknown, consumed or expired uploadId. Send the chunks first.");
    const missing = chunks.findIndex(chunk => chunk === undefined);
    if (missing >= 0) throw new Error(`Chunk ${missing} of ${chunks.length} is missing.`);
    return {
      data: chunks.join(""), digest: upload.fingerprints.join(":"),
      release: () => { if (upload.chunks === chunks) upload.chunks = undefined; },
    };
  }
}

async function unpack(data: string): Promise<Uint8Array<ArrayBuffer>> {
  const trimmed = data.trim();
  if (trimmed.startsWith("{")) {
    const plain = new TextEncoder().encode(trimmed);
    if (plain.byteLength > programLimits.maxUploadBytes) throw new RangeError("Upload exceeds the local decoding limit.");
    return plain;
  }
  const base64 = trimmed.replace(/\s/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 === 1) throw new TypeError("Upload data must be base64 or GMV1 JSON.");
  const bytes = fromBase64(base64) as Uint8Array<ArrayBuffer>;
  if (bytes[0] !== 31 || bytes[1] !== 139) return bytes;

  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > programLimits.maxUploadBytes) {
        await reader.cancel();
        throw new RangeError("GMV1 gzip upload exceeds the local decompression limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

interface GMV1 { palette: unknown[]; parts: unknown[]; runs: Uint16Array }

function binaryUpload(bytes: Uint8Array): GMV1 {
  const reader = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 4;
  function requireBytes(length: number) {
    if (offset + length > bytes.length) throw new RangeError("GMV1 upload ends before its declared data.");
  }
  function u16() {
    requireBytes(2);
    const value = reader.getUint16(offset, true);
    offset += 2;
    return value;
  }
  function table(max: number) {
    const count = u16();
    if (count > max) throw new RangeError("GMV1 table exceeds the local limit.");
    return Array.from({ length: count }, () => {
      const length = u16();
      requireBytes(length);
      const value = decodeText.decode(bytes.subarray(offset, offset + length));
      offset += length;
      return value;
    });
  }
  const palette = table(65_535);
  const parts = table(programLimits.maxParts);
  requireBytes(4);
  const length = reader.getUint32(offset, true);
  offset += 4;
  if (length > maxRuns || offset + length * 12 !== bytes.length) throw new RangeError("Invalid GMV1 run count or trailing data.");
  return { palette, parts, runs: Uint16Array.from({ length: length * 6 }, u16) };
}

function jsonUpload(bytes: Uint8Array): GMV1 {
  const parsed: unknown = JSON.parse(decodeText.decode(bytes));
  if (!parsed || typeof parsed !== "object" || !("format" in parsed) || parsed.format !== "gmv1") {
    throw new TypeError("GMV1 JSON must have format 'gmv1'.");
  }
  const { palette, parts, runs } = parsed as Record<string, unknown>;
  if (!Array.isArray(palette) || palette.length > 65_535 || !Array.isArray(parts) || parts.length > programLimits.maxParts ||
      !Array.isArray(runs) || runs.length > maxRuns) {
    throw new RangeError("GMV1 JSON requires bounded palette, parts and runs arrays.");
  }
  const values = new Uint16Array(runs.length * 6);
  for (let index = 0; index < runs.length; index++) {
    const row: unknown = runs[index];
    if (!Array.isArray(row) || row.length !== 6 || row.some(value => !integerInRange(value, 0, 65535))) {
      throw new TypeError(`Invalid GMV1 run ${index}.`);
    }
    values.set(row, index * 6);
  }
  return { palette, parts, runs: values };
}

export async function decodeProgramUpload(data: string, scope: ProgramScope, mode: "merge" | "replace"): Promise<ProgramDelta> {
  const bytes = await unpack(data);
  const binary = bytes[0] === 71 && bytes[1] === 77 && bytes[2] === 86 && bytes[3] === 49;
  const decoded = binary ? binaryUpload(bytes) : jsonUpload(bytes);
  if (!decoded.parts.length || !decoded.palette.length) throw new Error("GMV1 needs a palette and one or more named parts.");
  const palette = decoded.palette.map(state => normalizeBuildBlockState(state, scope.blockCatalog));
  if (palette.includes(AIR)) throw new Error("Leave air out of the GMV1 palette. Replace mode removes everything not listed.");
  const parts = decoded.parts.map(splitProgramPath);
  const seen = new Map<string, SceneBlock & { part: string[] }>();
  const extent = { x: 0, y: 0, z: 0 };
  let visits = 0;
  const { runs } = decoded;
  for (let offset = 0; offset < runs.length; offset += 6) {
    const x = runs[offset], y = runs[offset + 1], z = runs[offset + 2];
    const length = runs[offset + 3], material = runs[offset + 4], part = parts[runs[offset + 5]];
    if (!length || !palette[material] || !part) throw new RangeError(`Invalid GMV1 length or table index at run ${offset / 6}.`);
    visits += length;
    if (visits > programLimits.maxUploadVisits) throw new RangeError("GMV1 upload visits too many cells.");
    for (let dx = 0; dx < length; dx++) {
      const position = { x: x + dx, y, z };
      assertProgramWrite(scope, position);
      includeProgramExtent(extent, position);
      seen.set(buildPositionKey(position), { ...position, state: palette[material], part });
      if (seen.size > programLimits.maxUploadCells) throw new RangeError("GMV1 upload exceeds the local cell limit.");
    }
  }

  const base = programBlockMap(scope.blocks);
  const compare = programSceneState(scope.blockCatalog);
  const changes = new Map<string, SceneBlock>();
  const regions = new Map<string, ProgramRegion>();
  for (const [key, { part, state, ...position }] of seen) {
    recordProgramRegion(regions, part, position);
    stageProgramCell(base, changes, key, position, state, compare);
  }
  let removed = 0;
  if (mode === "replace") for (const [key, { x, y, z }] of base) {
    if (seen.has(key)) continue;
    const position = { x, y, z };
    assertProgramWrite(scope, position);
    stageProgramCell(base, changes, key, position, AIR, compare);
    removed++;
  }
  return { changes: [...changes.values()], parts: [...regions.values()], writes: seen.size + removed, cells: seen.size,
    ...(seen.size && { extent }), ...(mode === "replace" && { cleared: true }) };
}
