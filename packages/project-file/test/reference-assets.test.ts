import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { strToU8, unzipSync, zipSync } from "fflate";
import { SceneHistory } from "../../core/src/index.ts";
import { decodeProjectFile, encodeProjectFile, type PortableProject, type ReferenceAsset } from "../src/index.ts";
import { maxReferenceNodeBytes, readReferenceAssets, readReferenceRaster } from "../src/referenceAssets.ts";

function pngChunk(type: string, data: Buffer) {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4, 4, "ascii");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function png(width: number, height: number, rows = Buffer.alloc((width * 3 + 1) * height), level = 6) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(rows, { level })), pngChunk("IEND", Buffer.alloc(0))]);
}

function asset(bytes: Buffer, width = 3, height = 2): ReferenceAsset {
  return { nodeId: "reference", refId: "front-1", facing: "front", mimeType: "image/png", width, height,
    byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), base64: bytes.toString("base64"),
    sourceUrl: "https://example.test/front.jpg", crop: { x: 0.125, y: 0, width: 0.875, height: 1 } };
}

test("portable full and flattened exports retain PNG bytes, provenance, IDs and strict mode", () => {
  const photo = asset(png(3, 2));
  const snapshot = new SceneHistory().exportSnapshot();
  const fixture: PortableProject = {
    sourceProjectId: "source", sourceRevision: 7, title: "Photo plate", size: { width: 8, height: 8, length: 8 },
    snapshot, workflowMode: "strict_replication", referenceAssets: [photo], assets: [],
  };
  for (const mode of ["full", "current"] as const) {
    const bytes = encodeProjectFile(fixture, mode);
    const restored = decodeProjectFile(bytes);
    assert.equal(restored.workflowMode, fixture.workflowMode);
    assert.deepEqual(restored.referenceAssets, [photo]);
    const entries = unzipSync(bytes);
    entries["references.json"] = strToU8(JSON.stringify([{ ...photo, sha256: "0".repeat(64) }]));
    assert.throws(() => decodeProjectFile(zipSync(entries)), /SHA-256/);
    entries["references.json"] = strToU8(JSON.stringify([{ ...photo, base64: "A===" }]));
    assert.throws(() => decodeProjectFile(zipSync(entries)), /base64/);
  }
  const free = decodeProjectFile(encodeProjectFile({ ...fixture, workflowMode: "free", referenceAssets: undefined }));
  assert.equal(free.workflowMode, "free");
  assert.equal(free.referenceAssets, undefined);
  const referencesOnly = { ...fixture, workflowMode: undefined };
  const { workflowMode, ...expected } = referencesOnly;
  assert.deepEqual(decodeProjectFile(encodeProjectFile(referencesOnly)), expected);
});

test("stored images require valid PNG pixels, dimensions, metadata and individually bounded bytes", () => {
  const good = asset(png(3, 2));
  assert.throws(() => readReferenceAssets([{ ...good, width: 2 }]), /dimensions/);
  assert.throws(() => readReferenceAssets([{ ...good, sourceUrl: "https://user@host/photo" }]), /source URL/);
  assert.throws(() => readReferenceAssets([{ ...good, crop: { x: 1, y: 0, width: 0.1, height: 1 } }]), /crop/);
  assert.throws(() => readReferenceAssets([good, good]), /entry/);
  assert.throws(() => readReferenceAssets([asset(png(3, 2, Buffer.alloc(40)))]), /pixel data/);
  assert.throws(() => readReferenceAssets([asset(png(3, 2, Buffer.from([5, ...Buffer.alloc(19)])))]), /pixel data/);
  assert.throws(() => readReferenceRaster(png(8192, 8192, Buffer.alloc(10))), /dimensions/);
  assert.throws(() => readReferenceRaster(Buffer.from("<svg/>")), /type/);
  const damaged = png(3, 2);
  damaged[damaged.length - 1] ^= 1;
  assert.throws(() => readReferenceAssets([asset(damaged)]), /PNG checksum/);
});

test("reference quotas count normalized bytes per node", () => {
  const large = asset(png(800, 790, undefined, 0), 800, 790);
  const copies = Array.from({ length: 5 }, (_, index) => ({ ...large, refId: `plate-${index}` }));
  assert.ok(large.byteLength * 4 <= maxReferenceNodeBytes);
  assert.ok(large.byteLength * 5 > maxReferenceNodeBytes);
  assert.equal(readReferenceAssets(copies.slice(0, 4)).length, 4);
  assert.throws(() => readReferenceAssets(copies), /node byte quota/);
  assert.equal(readReferenceAssets([...copies.slice(0, 4), { ...copies[4], nodeId: "other" }]).length, 5);
});
