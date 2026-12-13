import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";
import { ScenePageIndex, clipKey, normalizeFilterSpec } from "../../packages/core/src/index.ts";
import { readBlockPreview } from "../../packages/mod-resources/src/models.ts";

globalThis.__VS_PERF__ = true;
globalThis.window = {};
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(specifier.startsWith(".") && !extname(specifier) ? specifier + ".ts" : specifier, context);
  },
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!url.endsWith(".ts")) return result;
    const { outputText } = ts.transpileModule(Buffer.from(result.source).toString(), {
      fileName: url, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    });
    return { ...result, format: "module", source: outputText };
  },
});
const [{ BuildRenderer }, { BuildTextures }] = await Promise.all([
  import("../../apps/studio/src/buildRenderer.ts"),
  import("../../apps/studio/src/buildTextures.ts"),
]);
hooks.deregister();

const position = (x, y, z) => ({ x, y, z });
const clip = (minX, minY, minZ, maxX, maxY, maxZ) => ({ minX, minY, minZ, maxX, maxY, maxZ });
const block = (x, y, z, state = "minecraft:stone") => ({ x, y, z, state });
const revision = { projectId: "renderer", confirmedGeneration: 1, confirmedRevision: 0, draftRevision: 0, blockRevision: 0, cursor: 0 };
const token = handle => ({ ...handle.token, filterKey: "", filterVersion: 0, clipKey: "", atlasVersion: 0, materialVersion: 0, shadowVersion: 0 });
const source = blocks => ({ forEachBlock: visit => blocks.forEach(visit) });
const cellPatch = cell => ({ kind: "move",
  from: { cursor: 0, latestVersion: 1, revision: 0, blockRevision: 0 },
  to: { cursor: 1, latestVersion: 1, revision: 1, blockRevision: 1 }, cells: [cell], parts: [] });
const indexOf = blocks => new ScenePageIndex(source(blocks), revision);
const ray = (x, y, z, dx, dy, dz) => ({ origin: position(x, y, z), direction: position(dx, dy, dz) });
const settings = { showGrid: false, showGround: false };
const filter = cut => normalizeFilterSpec({ cut, display: settings });
const tile = (id, variant = "side") => ({ kind: "procedural", id, variant });
const png = size => {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 0);
  new DataView(bytes.buffer).setUint32(16, size);
  new DataView(bytes.buffer).setUint32(20, size);
  return bytes;
};
const modelTile = (texture, tint = 0xffffff) => ({ kind: "model", id: "test:model", variant: "side", texture, tint });
const perfData = () => window.__VS_PERF_DATA__.snapshot();
const counter = name => perfData().counters[name] ?? 0;

function mockCanvas() {
  const draws = [];
  const ink = [];
  const context = {
    setTransform() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, fill() {},
    save() {}, restore() {}, stroke() {}, clip() {}, transform() {},
    drawImage(...args) { draws.push(args); },
    clearRect() {},
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }),
    putImageData(...args) { ink.push(args); },
  };
  return { getContext: type => type === "2d" ? context : null, addEventListener() {}, removeEventListener() {}, draws, ink };
}

function surface() {
  const frames = new Map();
  const decodes = [];
  let sequence = 0;
  Object.assign(globalThis, {
    document: { createElement: mockCanvas },
    requestAnimationFrame: callback => { frames.set(++sequence, callback); return sequence; },
    cancelAnimationFrame: id => frames.delete(id),
    createImageBitmap: () => new Promise(resolve => decodes.push(resolve)),
  });
  const canvas = mockCanvas();
  const view = new BuildRenderer(mockCanvas(), canvas, mode => assert.equal(mode, "canvas"), () => {}, { width: 320, height: 240 });
  return { view, canvas, frames, decodes };
}

function assertLookup(textures, ids) {
  const layout = textures.atlasLayout;
  const lookup = textures.lookupTexture;
  assert.equal(lookup.image.width * lookup.image.height, layout.capacity);
  for (const id of ids) {
    const slot = layout.slots[id];
    assert.equal(slot.tileId, id);
    assert.equal(slot.u0, slot.x / layout.textureWidth);
    assert.equal(slot.u1, (slot.x + slot.width) / layout.textureWidth);
    assert.equal(slot.v0, 1 - slot.y / layout.textureHeight);
    assert.equal(slot.v1, 1 - (slot.y + slot.height) / layout.textureHeight);
    assert.deepEqual(lookup.image.data.slice(id * 4, id * 4 + 4), new Float32Array([slot.u0, slot.v0, slot.u1, slot.v1]));
  }
}

test("logical IDs survive column expansion and HD relocation while existing base buffers stay installed", async () => {
  const { view, decodes } = surface();
  const handle = indexOf([block(1, 1, 1)]).handle();
  try {
    view.setSceneQuery(handle, token(handle), { filter: filter(null) });
    view.renderNow();
    const textures = view.textures;
    const originalPage = view.scenePhase.pages.get("0,0,0");
    const buildCount = counter("chunkMeshBuild");
    const uploadCount = counter("gpuGeometryUploadedBytes");
    assert.equal(textures.resolveLogicalTile(tile("voxelstudio:missing", "top")), 0);
    assert.equal(textures.atlasLayout.slots[0].key, "voxelstudio:missing");

    const specs = Array.from({ length: 35 }, (_, n) => tile("test:" + n));
    const ids = specs.map(spec => textures.resolveLogicalTile(spec));
    const low = png(16);
    const resolved = textures.resolveLogicalTile(modelTile(low));
    const deferred = textures.resolveLogicalTile(modelTile(low, 0x45a012));
    assert.notEqual(resolved, deferred);
    assert.equal(textures.resolveLogicalTile(modelTile(low, 0xff45a012)), deferred);
    assert.equal(textures.resolveLogicalTile({ ...modelTile(low), id: "test:another", variant: "whatever" }), resolved);
    assert.equal(decodes.length, 2);
    const initial = textures.atlasLayout;
    const bitmap = { width: 16, height: 16, close() {} };
    decodes[0](bitmap);
    await new Promise(resolve => setImmediate(resolve));
    assertLookup(textures, [0, ...ids, resolved, deferred]);
    assert.equal(initial.capacity, 1024);
    assert.equal(initial.slots[resolved].y, 19);

    while (specs.length < 1025) {
      const spec = tile("test:bulk_" + specs.length);
      specs.push(spec);
      ids.push(textures.resolveLogicalTile(spec));
    }
    const expanded = textures.atlasLayout;
    assert.equal(expanded.capacity, initial.capacity * 4);
    assert.equal(expanded.slotSize, 18);
    assert.equal(expanded.slots[resolved].y, 1);
    assert.ok(expanded.atlasVersion > initial.atlasVersion);
    assertLookup(textures, [0, ...ids, resolved, deferred]);

    const high = png(32);
    const highId = textures.resolveLogicalTile(modelTile(high));
    const hd = textures.atlasLayout;
    assert.equal(hd.capacity, expanded.capacity);
    assert.equal(hd.slotSize, 34);
    assert.ok(hd.atlasVersion > expanded.atlasVersion);
    assert.deepEqual(specs.map(spec => textures.resolveLogicalTile(spec)), ids);
    assert.equal(textures.resolveLogicalTile(modelTile(low)), resolved);
    assert.equal(textures.resolveLogicalTile(modelTile(low, 0x45a012)), deferred);
    assert.equal(textures.resolveLogicalTile(modelTile(high)), highId);
    assertLookup(textures, [0, ...ids, resolved, deferred, highId]);

    const atlas = textures.atlasCanvas;
    const drawsAt = (image, slot) => atlas.draws.filter(draw => draw[0] === image && draw[5] === slot.x && draw[6] === slot.y);
    assert.ok(drawsAt(bitmap, expanded.slots[resolved]).some(draw => draw[7] === 16));
    assert.ok(drawsAt(bitmap, hd.slots[resolved]).some(draw => draw[7] === 32));
    const late = { width: 16, height: 16, close() {} };
    const hi = { width: 32, height: 32, close() {} };
    decodes[1](late);
    decodes[2](hi);
    await textures.logicalReady();
    assert.deepEqual(drawsAt(late, hd.slots[deferred]).map(draw => draw.slice(7)), [[32, 32]]);
    assert.deepEqual(drawsAt(hi, hd.slots[highId]).map(draw => draw.slice(7)), [[32, 32]]);
    assert.equal(atlas.ink.at(-1)[1], hd.slots[deferred].x - 1);
    assert.equal(atlas.ink.at(-1)[0].data[0], 0x45);

    view.renderNow();
    assert.equal(view.presentedToken.atlasVersion, hd.atlasVersion);
    assert.strictEqual(view.scenePhase.pages.get("0,0,0"), originalPage);
    assert.equal(counter("chunkMeshBuild"), buildCount);
    assert.equal(counter("gpuGeometryUploadedBytes"), uploadCount);
  } finally { view.dispose(); }
});

test("disposed atlas lineage discards late bitmap writes", async () => {
  const { view, decodes } = surface();
  const textures = new BuildTextures(() => assert.fail("disposed atlas published a decode"));
  try {
    textures.resolveLogicalTile(modelTile(png(16)));
    const canvas = textures.atlasCanvas;
    textures.dispose();
    let closed = false;
    decodes[0]({ width: 16, height: 16, close() { closed = true; } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, true);
    assert.equal(canvas.draws.length, 0);
  } finally { view.dispose(); }
});

test("Canvas draws shared quads far to near, uses V-down slot crops and draws an owner cap", () => {
  const { view, canvas } = surface();
  const glass = "minecraft:glass";
  const handle = indexOf([block(1, 1, 1), block(1, 3, 1, glass), block(3, 1, 1), block(3, 2, 1)]).handle();
  const bounds = clip(0, 0, 0, 4, 1, 4);
  try {
    view.setSceneQuery(handle, token(handle), { size: { width: 5, height: 5, length: 5 }, filter: filter(null) });
    view.showPose({ eye: position(2.5, 12, 1.5), target: position(2.5, 0, 1.5), projection: "orthographic", fov: 36, scale: 2.8 });
    const top = state => view.textures.atlasLayout.slots[view.textures.resolveLogicalTile(tile(state, "top"))];
    const crop = slot => [slot.x - 1, slot.y - 1, slot.width + 2, slot.height + 2];
    const stoneCrop = crop(top("minecraft:stone"));
    const glassCrop = crop(top(glass));
    view.renderNow();
    assert.deepEqual(canvas.draws.map(draw => draw.slice(1, 5)), [
      stoneCrop, stoneCrop, stoneCrop, stoneCrop, glassCrop, glassCrop,
    ]);
    assert.ok(canvas.draws.every(draw => draw[0] === view.textures.atlasCanvas));

    const before = counter("chunkMeshBuild");
    const page = view.scenePhase.pages.get("0,0,0");
    canvas.draws.length = 0;
    view.setClipBounds(bounds, token(handle));
    assert.equal(view.scenePhase.cap.opaque.quadCount, 1);
    assert.strictEqual(view.scenePhase.pages.get("0,0,0"), page);
    view.renderNow();
    assert.deepEqual(canvas.draws.map(draw => draw.slice(1, 5)), [stoneCrop, stoneCrop, stoneCrop, stoneCrop]);
    assert.equal(view.presentedToken.clipKey, clipKey(bounds));
    assert.equal(counter("chunkMeshBuild"), before);
    const capHit = view.pickPresentedRay(ray(3.5, 9, 1.5, 0, -1, 0));
    assert.equal(capHit.y, 1);
    assert.deepEqual(view.surface(capHit), [block(3, 1, 1)]);
    assert.deepEqual(view.sphere(position(1, 3, 1), 0), []);
    assert.equal(view.collides(position(1.2, 1.2, 1.2), position(1.8, 1.8, 1.8)), true);
    assert.equal(view.collides(position(1.2, 3.2, 1.2), position(1.8, 3.8, 1.8)), false);
  } finally { view.dispose(); }
});

function preview(elements) {
  const texture = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkGYAAAAASUVORK5CYII="), c => c.charCodeAt(0));
  return readBlockPreview({ variants: { "": { model: "test:block/shape" } } }, {
    "assets/test/models/block/shape.json": new TextEncoder().encode(JSON.stringify({ elements, textures: { side: "test:block/side" } })),
    "assets/test/textures/block/side.png": texture,
  }, new Map());
}

test("production adapter shares real faces, owner-local UVs and logical tiles across caps and presented picking", async () => {
  const { view, decodes } = surface();
  const overhang = preview([{ from: [0, 2, 0], to: [24, 14, 16], shade: false, faces: {
    west: { texture: "#side", cullface: "west" }, east: { texture: "#side" },
    up: { texture: "#side" }, north: { texture: "#side", cullface: "west", uv: [2, 4, 14, 12] },
  } }]);
  const states = ["minecraft:stone", "minecraft:glass", "minecraft:stone_slab[type=bottom]",
    "minecraft:stone_stairs[facing=east,half=bottom,shape=straight]", "test:template"];
  const handle = indexOf([
    ...states.flatMap((state, z) => [{ ...block(1, 1, z, state), ...(z === 4 ? { entity: Uint8Array.of(10, 0, 0, 0) } : {}) },
      block(2, 1, z, z === 1 ? "minecraft:glass" : undefined)]),
    block(1, 1, 6, "test:overhang"), block(0, 1, 6), block(1, 1, 5), block(2, 1, 7, "test:overhang"),
  ]).handle();
  const keep = clip(1, 1, 0, 1, 1, 7);
  const waitController = new AbortController();
  try {
    view.setSceneQuery(handle, token(handle), {
      filter: filter(keep), size: { width: 8, height: 8, length: 8 }, previews: new Map([["test:overhang", overhang]]),
      mayHaveTemplate: state => state === "test:template",
      resolveTemplate: owner => {
        assert.deepEqual(Array.from(owner.entity), [10, 0, 0, 0]);
        return { boxes: [{ min: [0, 0.125, 0.25], max: [1, 0.625, 0.75], material: "minecraft:oak_log[axis=x]",
          uvOffset: [0, 0.25, 0], key: "log", faceMask: 1 }] };
      },
    });
    view.renderNow();
    assert.equal(view.presentedToken.ready.material, false);
    const cap = view.scenePhase.cap;
    const quads = bucket => Array.from({ length: bucket.indices.length / 6 }, (_, i) => ({
      owner: Array.from(bucket.ownerCoords.slice(i * 12, i * 12 + 3)),
      xyz: Array.from(bucket.positions.slice(i * 12, i * 12 + 12)),
      uv: Array.from(bucket.uvs.slice(i * 8, i * 8 + 8)),
      tile: bucket.tileIds[i * 4],
    }));
    const faces = quads(cap.opaque);
    const at = z => faces.filter(face => face.owner[2] === z);
    assert.equal(at(0).length, 1);
    assert(quads(cap.transparent).some(face => face.owner[2] === 1 && face.owner[0] === 1));
    assert.equal(at(2).length, 1);
    assert.equal(Math.max(...at(2)[0].xyz.filter((_, i) => i % 3 === 1)), 1.5);
    assert.equal(at(3).length, 4);
    assert.deepEqual(at(4)[0].uv, [0.25, 0.625, 0.25, 0.125, 0.75, 0.125, 0.75, 0.625]);
    assert.equal(at(4)[0].tile, view.textures.resolveLogicalTile(tile("minecraft:oak_log", "end")));
    assert.equal(cap.bounds.max.x, 2.5);
    assert.ok([...view.scenePhase.pages.values()].some(({ result }) => quads(result.opaque).some(face => face.tile === at(6)[0].tile)));
    assert.equal(view.pickPresentedRay(ray(7, 1.5, 0.5, -1, 0, 0)).face.axis, 0);
    assert.equal(view.pickPresentedRay(ray(7, 1.5, 1.5, -1, 0, 0)).x, 1);
    assert.equal(view.pickPresentedRay(ray(1.25, 4, 2.25, 0, -1, 0)).face.plane, 0.5);
    assert.equal(view.pickPresentedRay(ray(1.75, 4, 3.25, 0, -1, 0)).face.plane, 1);
    assert.equal(view.pickPresentedRay(ray(7, 1.5, 4.5, -1, 0, 0)).face.plane, 1);
    const beyond = ray(2.25, 6, 6.5, 0, -1, 0);
    assert.equal(view.pickPresentedRay(beyond).x, 1);

    const afterDecode = view.awaitReady({ material: true }, waitController.signal);
    assert.ok(decodes.length > 0);
    decodes.forEach(resolve => resolve({ width: 1, height: 1, close() {} }));
    await view.texturesReady();
    assert.equal(view.presentedToken.ready.material, false);
    view.renderNow();
    assert.equal((await afterDecode).ready.material, true);

    view.setClipBounds(clip(2, 1, 0, 2, 1, 7), token(handle));
    assert.equal(view.pickPresentedRay(beyond).x, 1);
    view.renderNow();
    assert.equal(view.pickPresentedRay(beyond), null);
    view.setClipBounds(keep, token(handle));
    view.renderNow();
    assert.equal(view.pickPresentedRay(beyond).x, 1);
  } finally {
    waitController.abort();
    view.dispose();
  }
});

test("deleting the only voxel in a page preserves the previous draw's query until the next draw", () => {
  const { view } = surface();
  const index = indexOf([block(2, 0, 2), block(17, 0, 2)]);
  const handle = index.handle();
  try {
    view.setSceneQuery(handle, token(handle), { filter: filter(null), size: { width: 32, height: 2, length: 4 } });
    view.renderNow();
    const look = ray(17.5, 5, 2.5, 0, -1, 0);
    assert.equal(view.pickPresentedRay(look).x, 17);
    const next = { ...revision, blockRevision: 1, draftRevision: 1 };
    const { effects } = index.applyPatch(cellPatch({ position: position(17, 0, 2), before: { state: "minecraft:stone" } }), next);
    assert.throws(() => handle.token, /Stale scene query/);
    assert.equal(view.pickPresentedRay(look).x, 17);
    const update = view.applyScenePatch(index.handle(), effects, token(index.handle()));
    assert.deepEqual(update.removedPages, ["1,0,0"]);
    assert.equal(view.pickPresentedRay(look).x, 17);
    view.renderNow();
    assert.equal(view.presentedToken.blockRevision, 1);
    assert.equal(view.pickPresentedRay(look), null);
  } finally { view.dispose(); }
});

test("awaitReady publishes budgeted caps after drawing and cancels superseded sections", async () => {
  const { view, frames } = surface();
  const handle = indexOf([block(2, 2, 2), block(2, 3, 2), block(10, 10, 10)]).handle();
  const area = clip(0, 0, 0, 63, 2, 63);
  const target = clip(0, 0, 0, 63, 3, 63);
  const small = clip(2, 2, 2, 2, 2, 2);
  const stop = new AbortController();
  const requests = [];
  try {
    view.setShadowController({ update(request) { requests.push(request); } });
    view.setSceneQuery(handle, token(handle), { filter: normalizeFilterSpec({ cut: area }),
      size: { width: 64, height: 16, length: 64 }, templatesReady: false });
    view.renderNow();
    assert.deepEqual(view.presentedToken.ready, { geometry: false, clip: false, material: false, shadow: false });
    view.applyScenePatch(handle, { cells: [], dirtyPages: [] }, token(handle), { templatesReady: true });
    const first = view.scenePhase.capSession;
    assert.ok(first);
    view.renderNow();
    assert.equal(view.presentedToken.ready.geometry, true);
    assert.equal(view.presentedToken.ready.clip, false);
    assert.equal(view.pickPresentedRay(ray(2.5, 9, 2.5, 0, -1, 0)), null);
    const aborted = view.awaitReady(undefined, stop.signal);
    stop.abort();
    await assert.rejects(aborted, { name: "AbortError" });

    const previousShadow = requests.at(-1);
    view.setClipBounds(target, token(handle));
    assert.equal(first.cancelled, true);
    assert.equal(first.result, null);
    assert.equal(previousShadow.publish({ version: 4, ready: true }), false);
    const second = view.scenePhase.capSession;
    assert.ok(second);
    let settled = false;
    const ready = view.awaitReady().then(value => { settled = true; return value; });
    assert.equal(requests.at(-1).publish({ version: 5, ready: true }), true);
    view.renderNow();
    await Promise.resolve();
    assert.equal(settled, false);
    assert.equal(view.presentedToken.ready.clip, false);
    assert.equal(view.presentedToken.ready.shadow, true);
    assert.ok(frames.size > 0, "continued work schedules another frame");
    let draws = 1;
    while (!view.presentedToken.ready.clip && draws < 150) {
      view.renderNow();
      draws++;
    }
    assert.ok(draws > 10, `section took only ${draws} frames`);
    assert.equal((await ready).clipKey, clipKey(target));
    assert.equal(view.presentedToken.shadowVersion, 5);
    const outdatedResult = second.result;

    view.setClipBounds(area, token(handle));
    const obsolete = view.scenePhase.capSession;
    view.renderNow();
    const cancelled = counter("sectionCapCancel");
    view.setClipBounds(small, token(handle));
    assert.equal(obsolete.cancelled, true);
    assert.equal(counter("sectionCapCancel"), cancelled + 1);
    assert.equal(view.presentedToken.clipKey, clipKey(area));
    view.renderNow();
    assert.equal(view.presentedToken.clipKey, clipKey(small));
    assert.equal(view.presentedToken.ready.clip, true);
    const currentCap = view.scenePhase.cap;
    view.installSectionCap(view.scenePhase, outdatedResult);
    assert.strictEqual(view.scenePhase.cap, currentCap);
    assert.equal(view.pickPresentedRay(ray(2.5, 9, 2.5, 0, -1, 0)).y, 2);
  } finally { view.dispose(); }
});

test("default shadow defers clips and edits, reuses camera draws, and settles both readiness waits after drawing", async () => {
  const { view, canvas } = surface();
  const index = indexOf([block(1, 1, 1), block(3, 2, 3), block(6, 4, 6)]);
  let handle = index.handle();
  const shown = normalizeFilterSpec({ display: { showGrid: false } });
  const size = { width: 8, height: 8, length: 8 };
  try {
    view.setSceneQuery(handle, token(handle), { size, filter: shown });
    view.showPose({ eye: position(4, 20, 4), target: position(4, 0, 4), projection: "orthographic", scale: 8 });
    view.renderNow();
    const initial = await view.awaitReady();
    const texture = view.shadowTexture;
    const image = texture.image;
    const textureVersion = texture.version;
    const metrics = view.getShadowCacheMetrics();
    assert.equal(metrics.misses, 1);
    assert.ok(metrics.lastRecalcMs > 0);
    assert.ok(canvas.draws.some(([source]) => source === image));

    for (let i = 0; i < 50; i++) {
      view.showPose({ eye: position(9 + i / 10, 10, 11), target: position(4, 1, 4), projection: "perspective", scale: 4 });
      view.orbit(i, 1);
      view.pan(1, i);
      view.zoom(1.02);
      view.renderNow();
    }
    assert.deepEqual(view.getShadowCacheMetrics(), metrics);
    assert.equal(texture.version, textureVersion);
    assert.strictEqual(texture.image, image);

    view.setClipDragging(true);
    const patch = cellPatch({ position: position(1, 1, 1), before: { state: "minecraft:stone" }, after: { state: "minecraft:glass" } });
    const { effects } = index.applyPatch(patch, { ...revision, blockRevision: 1, draftRevision: 1, cursor: 1 });
    handle = index.handle();
    view.applyScenePatch(handle, effects, token(handle));
    for (let i = 0; i < 20; i++) {
      view.setClipBounds(clip(0, 0, 0, i % 6 + 1, 7, 7), token(handle));
      view.renderNow();
      assert.equal(view.presentedToken.ready.shadow, false);
      assert.equal(view.presentedToken.shadowVersion, initial.shadowVersion);
    }
    assert.equal(view.getShadowCacheMetrics().misses, 1);
    assert.equal(view.getShadowCacheMetrics().deferredDuringDrag, 21);
    assert.equal(texture.version, textureVersion);
    let settled = 0;
    const pending = [view.awaitReady({ shadow: true }), view.awaitReady()].map(wait => wait.then(frame => {
      settled++;
      return frame;
    }));
    await Promise.resolve();
    assert.equal(settled, 0);
    const before = perfData().events.filter(event => event.name === "shadowCpu").length;
    view.setClipDragging(false);
    view.setClipDragging(false);
    assert.equal(view.getShadowCacheMetrics().misses, 2);
    assert.equal(texture.version, textureVersion + 1);
    assert.equal(view.presentedToken.ready.shadow, false);
    await Promise.resolve();
    assert.equal(settled, 0);
    view.renderNow();
    for (const frame of await Promise.all(pending)) {
      assert.equal(frame.shadowVersion, initial.shadowVersion + 1);
      assert.equal(frame.blockRevision, 1);
      assert.equal(frame.ready.shadow, true);
    }
    const events = perfData().events.filter(event => event.name === "shadowCpu").slice(before);
    assert.equal(events.length, 1);
    assert.equal(events[0].durationMs, view.getShadowCacheMetrics().lastRecalcMs);
    assert.equal(events[0].shadowVersion, initial.shadowVersion + 1);

    view.setFilterSpec(normalizeFilterSpec({ display: { showShadow: false } }), token(handle));
    view.renderNow();
    assert.equal(view.ground.visible, true);
    assert.equal(view.shadow.visible, false);
    assert.equal((await view.awaitReady({ shadow: true })).ready.shadow, true);
    view.setFilterSpec(normalizeFilterSpec({ display: { showGround: false } }), token(handle));
    view.renderNow();
    assert.equal(view.ground.visible, false);
    assert.equal(view.shadow.visible, false);
    assert.equal((await view.awaitReady()).ready.shadow, true);
    view.setFilterSpec(shown, token(handle));
    view.renderNow();
    assert.equal(view.shadow.visible, true);
    assert.strictEqual(texture.image, image);
  } finally { view.dispose(); }
});

const chrome = process.env.CHROME_PATH ?? [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
].find(existsSync);

function webglCase() {
  const assert = (value, message) => { if (!value) throw new Error(message); };
  const canvas = () => document.createElement("canvas");
  const drawCanvas = canvas();
  const view = new BuildRenderer(drawCanvas, canvas(), mode => assert(mode === "webgl", mode), () => {}, { width: 128, height: 128 });
  const errors = [];
  view.gpu.debug.onShaderError = (gl, program, vertex, fragment) => {
    errors.push([gl.getProgramInfoLog(program), gl.getShaderInfoLog(vertex), gl.getShaderInfoLog(fragment)]);
  };
  const events = name => window.__VS_PERF_DATA__.snapshot().events.filter(event => event.name === name);
  const read = () => {
    const gl = view.gpu.getContext();
    const pixel = new Uint8Array(4);
    gl.readPixels(64, 64, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    assert(gl.getError() === gl.NO_ERROR, "WebGL produced an error");
    assert(!errors.length, JSON.stringify(errors));
    return [...pixel].join();
  };
  const display = { showGrid: false, showGround: false };
  const filter = normalizeFilterSpec({ display });
  try {
    const counts = [];
    for (let expected = 1; expected <= 4; expected++) {
      const edits = [block(15, 15, 15), block(16, 15, 15), block(15, 16, 15), block(15, 15, 16)];
      const index = new ScenePageIndex(source([...edits.slice(0, expected), block(35, 1, 1)]), revision);
      const handle = index.handle();
      view.setSceneQuery(handle, token(handle), { filter, size: { width: 48, height: 32, length: 32 } });
      view.renderNow();
      assert(view.presentedToken.ready.geometry, "cold upload did not settle");
      const beforeBuild = events("chunkMeshBuild").length;
      const beforeUpload = events("chunkMeshUpload").length;
      const previousPage = view.scenePhase.pages.get("0,0,0");
      let disposed = false;
      previousPage.meshes[0].mesh.geometry.addEventListener("dispose", () => { disposed = true; });
      const update = index.applyPatch(cellPatch({ position: position(15, 15, 15),
        before: { state: "minecraft:stone" }, after: { state: "minecraft:glass" } }), { ...revision, blockRevision: 1 });
      view.applyScenePatch(index.handle(), update.effects, token(index.handle()));
      assert(disposed, "old page buffers were not disposed");
      assert(events("chunkMeshUpload").length === beforeUpload, "uploaded outside of render");
      view.renderNow();
      read();
      assert(view.presentedToken.ready.geometry, "dirty uploads did not settle");
      assert(events("chunkMeshBuild").length - beforeBuild === expected, "unexpected dirty page build count");
      const uploaded = events("chunkMeshUpload").slice(beforeUpload);
      assert(new Set(uploaded.map(event => event.chunkKey)).size === expected, "unexpected dirty page upload count");
      assert(uploaded.every(event => event.gpuGeometryUploadedBytes > 0), "missing onUpload byte accounting");
      for (const key of new Set(uploaded.map(event => event.chunkKey))) {
        assert(uploaded.filter(event => event.chunkKey === key).reduce((sum, event) => sum + event.gpuGeometryUploadedBytes, 0)
          === view.scenePhase.pages.get(key).result.byteLength, "onUpload bytes differ from the chunk payload");
      }
      counts.push(expected);
      const clipBeforeBuild = events("chunkMeshBuild").length;
      const clipBeforeUpload = events("chunkMeshUpload").length;
      view.setClipBounds(clip(0, 0, 0, 15, 15, 15), token(index.handle()));
      view.renderNow();
      view.orbit(30, 10);
      view.renderNow();
      assert(events("chunkMeshBuild").length === clipBeforeBuild, "clip/orbit rebuilt base buffers");
      assert(events("chunkMeshUpload").length === clipBeforeUpload, "clip/orbit uploaded base buffers");
    }

    const index = new ScenePageIndex(source([block(1, 1, 1), block(1, 0, 1)]), revision);
    const handle = index.handle();
    view.setSceneQuery(handle, token(handle), { filter, size: { width: 8, height: 8, length: 8 } });
    view.showPose({ eye: position(1.5, 6, 1.5), target: position(1.5, 0, 1.5), projection: "orthographic", scale: 1, fov: 36 });
    view.renderNow();
    const colored = read();
    const previousBuild = events("chunkMeshBuild").length;
    const previousUpload = events("chunkMeshUpload").length;
    const atlasVersion = view.presentedToken.atlasVersion;
    for (let i = 0; i < 1040; i++) view.textures.resolveLogicalTile(tile("test:gpu_" + i));
    view.renderNow();
    assert(view.presentedToken.atlasVersion > atlasVersion, "atlas token did not advance");
    assert(read() === colored, "atlas relocation changed visible pixels");
    view.textures.resolveLogicalTile(modelTile(png(32)));
    view.renderNow();
    assert(view.textures.atlasLayout.slotSize === 34 && read() === colored, "HD atlas relocation changed visible pixels");
    view.setClipBounds(clip(1, 0, 1, 1, 0, 1), token(handle));
    view.renderNow();
    assert(read() === colored && events("sectionCapUpload").length > 0, "retained owner cap did not cover the cut");
    view.setClipBounds(clip(2, 2, 2, 1, 1, 1), token(handle));
    view.renderNow();
    assert(read() !== colored, "integer owner clipping failed to remove both blocks");
    assert(events("chunkMeshBuild").length === previousBuild, "atlas relocation or clip rebuilt base buffers");
    assert(events("chunkMeshUpload").length === previousUpload, "atlas relocation or clip uploaded base buffers");
    const modelState = "test:overhang";
    const overhang = preview([{ from: [0, 0, 0], to: [24, 16, 16], shade: false, faces: { up: { texture: "#side" } } }]);
    const owner = new ScenePageIndex(source([block(1, 1, 1, modelState)]), revision).handle();
    view.setSceneQuery(owner, token(owner), { filter, size: { width: 8, height: 8, length: 8 }, previews: new Map([[modelState, overhang]]) });
    view.showPose({ eye: position(2.25, 6, 1.5), target: position(2.25, 0, 1.5), projection: "orthographic", scale: 1, fov: 36 });
    view.renderNow();
    const overhangPixel = read();
    view.setClipBounds(clip(1, 1, 1, 1, 1, 1), token(owner));
    view.renderNow();
    assert(read() === overhangPixel, "the shader cut the overhanging face inside its owner");
    view.setClipBounds(clip(2, 1, 1, 2, 1, 1), token(owner));
    view.renderNow();
    assert(read() !== overhangPixel, "the shader kept the overhang after removing its owner");
    view.setSceneQuery(handle, token(handle), { filter: normalizeFilterSpec({ display: { showGrid: false } }), size: { width: 8, height: 8, length: 8 } });
    view.renderNow();
    read();
    const shadow = view.shadowTexture;
    const textureVersion = shadow.version;
    const shadowVersion = view.presentedToken.shadowVersion;
    const image = shadow.image;
    assert(view.presentedToken.ready.shadow && view.shadow.visible, "WebGL default shadow did not present");
    assert(image.getContext("2d").getImageData(0, 0, image.width, image.height).data.some(value => value > 0), "WebGL source texture is blank");
    view.setClipDragging(true);
    view.setClipBounds(clip(0, 0, 0, 7, 0, 7), token(handle));
    view.renderNow();
    assert(!view.presentedToken.ready.shadow && shadow.version === textureVersion, "WebGL drag uploaded a shadow");
    view.setClipDragging(false);
    view.renderNow();
    read();
    assert(view.presentedToken.ready.shadow && view.presentedToken.shadowVersion === shadowVersion + 1 &&
      shadow.version === textureVersion + 1 && shadow.image === image, "WebGL pointerup did not upload final shadow");
    return { dirtyPages: counts, atlasVersion: view.presentedToken.atlasVersion, errors };
  } finally { view.dispose(); }
}

test("Chromium compiles the WebGL2 shaders and uploads only dirty pages", {
  skip: !chrome && "Set CHROME_PATH to exercise WebGL2 shader compilation and actual GPU uploads",
}, async t => {
  const studio = new URL("../../apps/studio/package.json", import.meta.url);
  const require = createRequire(studio);
  const { build } = createRequire(require.resolve("vite/package.json"))("esbuild");
  const contents = `
    import { BuildRenderer } from "./apps/studio/src/buildRenderer.ts";
    import { ScenePageIndex, normalizeFilterSpec } from "./packages/core/src/index.ts";
    import { readBlockPreview } from "./packages/mod-resources/src/models.ts";
    ${[position, clip, block, token, source, tile, cellPatch, preview, modelTile, png].map(fn => "const " + fn.name + "=" + fn).join(";\n")};
    const revision = ${JSON.stringify(revision)};
    const output = document.querySelector("pre");
    try { output.textContent = JSON.stringify((${webglCase})()); }
    catch (error) { output.textContent = JSON.stringify({ error: error.stack }); }
  `;
  const bundle = await build({ stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), contents },
    define: { "globalThis.__VS_PERF__": "true" }, bundle: true, write: false, platform: "browser" });
  const scratch = await mkdtemp(join(tmpdir(), "voxel-phase3-renderer-"));
  try {
    const page = join(scratch, "index.html");
    await writeFile(join(scratch, "renderer.js"), bundle.outputFiles[0].text);
    await writeFile(page, '<!doctype html><meta charset="utf-8"><pre></pre><script src="renderer.js"></script>');
    const { stdout } = await promisify(execFile)(chrome, [
      "--headless", "--disable-background-networking", "--no-first-run", "--no-sandbox",
      "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
      `--user-data-dir=${join(scratch, "chrome")}`, "--dump-dom", pathToFileURL(page).href,
    ], { timeout: 60_000 });
    const raw = stdout.match(/<pre>(.+)<\/pre>/s)?.[1];
    assert.ok(raw, stdout);
    const result = JSON.parse(raw.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
    assert.equal(result.error, undefined, result.error);
    assert.deepEqual(result.dirtyPages, [1, 2, 3, 4]);
    assert.deepEqual(result.errors, []);
    t.diagnostic("WebGL shader compilation and readPixels passed, with 1–4 dirty page uploads and one shadow upload at pointerup");
  } finally { await rm(scratch, { recursive: true, force: true }); }
});
