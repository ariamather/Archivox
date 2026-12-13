import assert from "node:assert/strict";
import { extname } from "node:path";
import { createRequire, registerHooks } from "node:module";
import test from "node:test";
import ts from "typescript";
import {
  SceneHistory, SceneOverlay, ScenePageIndex, dirtyScenePagesForCell, normalizeFilterSpec,
} from "../../packages/core/src/index.ts";
import { encodeBlock } from "../../packages/core/src/sceneOverlay.ts";

globalThis.window ??= {};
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
const [
  { BuildRenderer },
  { BuildTextures },
  { GroundShadowCache },
  { isVoxelFaceVisible, resolveVoxelShape, resolveVoxelTemplateShape, VOXEL_DIRECTIONS },
  { createEditablePageScene, projectSceneProjection },
  { collectSceneTemplates, prepareQueryTemplates },
  { overlayPageScene },
  { editTemplateBlock, readTemplateAppearance },
  { readBlockPreview },
  { createStandardSectionVoxelResolver },
  { createSectionVoxelAdapter },
] = await Promise.all([
  import("../../apps/studio/src/buildRenderer.ts"),
  import("../../apps/studio/src/buildTextures.ts"),
  import("../../apps/studio/src/groundShadowCache.ts"),
  import("../../apps/studio/src/buildVoxelFaces.ts"),
  import("../../apps/studio/src/projectSceneProjection.ts"),
  import("../../apps/studio/src/templateAppearanceResolver.ts"),
  import("../../apps/studio/src/editor/viewportPageScene.ts"),
  import("../../packages/mod-resources/src/block-templates.ts"),
  import("../../packages/mod-resources/src/models.ts"),
  import("../../apps/studio/src/sectionCapMesh.ts"),
  import("../../apps/studio/src/sectionVoxelAdapter.ts"),
]);
hooks.deregister();

const revision = (projectId = "bugfix", blockRevision = 0) => ({
  projectId, confirmedGeneration: 1, confirmedRevision: 0, draftRevision: 0, blockRevision, cursor: 0,
});
const token = (handle, materialVersion = 0) => ({
  ...handle.token, filterKey: "", filterVersion: 0, clipKey: "", atlasVersion: 0, materialVersion, shadowVersion: 0,
});
const filterOf = (cut = null, display = {}) => normalizeFilterSpec({ cut, display: { showGrid: false, showGround: false, ...display } });
const block = (x, y, z, state = "minecraft:stone") => ({ x, y, z, state });
const cellPatch = cell => ({
  kind: "move",
  from: { cursor: 0, latestVersion: 1, revision: 0, blockRevision: 0 },
  to: { cursor: 1, latestVersion: 1, revision: 1, blockRevision: 1 },
  cells: [cell],
  parts: [],
});
const panel = (x, y = 2, z = 2) => block(x, y, z, "create:copycat_panel[facing=east]");
const change = (before, after) => ({
  position: before ?? after,
  before: before && encodeBlock(before),
  after: after && encodeBlock(after),
});
const paint = (block, material) => editTemplateBlock(block, { cells: { material: { material } } }, 3465);
const resolveWork = (work, signal) => work.ready ? work : work.resolve(signal);
const materialAt = (result, block) => result.snapshot.resolveTemplate(block)?.boxes[0]?.material;
const totals = ({ supported, count }) => [supported, count, supported - count];

function editableTemplates(initial, id = "template-tests") {
  const editable = createEditablePageScene({ forEachBlock: visit => initial.forEach(visit) }, revision(id));
  let step = 0;
  return {
    initial: editable.initial,
    apply(...cells) {
      const next = revision(id, ++step);
      const patch = cellPatch(cells[0]);
      return editable.apply(next, { ...patch, cells });
    },
  };
}

// Patch only the live query so ScenePages can still identify both real scenes.
function measureTemplateReads(scene) {
  const query = scene.query;
  let count = 0;
  scene.query = Object.create(query, {
    blockAt: { value: (...coordinates) => { count++; return query.blockAt(...coordinates); } },
  });
  return () => count;
}

function mockCanvas({ has2d = true } = {}) {
  const listeners = new Map();
  const context = {
    setTransform() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, fill() {},
    save() {}, restore() {}, stroke() {}, clip() {}, transform() {},
    drawImage() {}, clearRect() {},
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }),
    putImageData() {},
  };
  return {
    width: 320,
    height: 240,
    clientWidth: 320,
    clientHeight: 240,
    getContext: type => (type === "2d" && has2d ? context : null),
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    dispatch(type, event) { listeners.get(type)?.(event); },
  };
}

function setupSurface({ has2d = true } = {}) {
  const frames = new Map();
  let seq = 0;
  Object.assign(globalThis, {
    document: { createElement: () => mockCanvas({ has2d }) },
    requestAnimationFrame: cb => { frames.set(++seq, cb); return seq; },
    cancelAnimationFrame: id => frames.delete(id),
    createImageBitmap: () => Promise.resolve({ width: 16, height: 16, close() {} }),
  });
  const webgl = mockCanvas({ has2d });
  const fallback = mockCanvas({ has2d });
  const modes = [];
  const view = new BuildRenderer(webgl, fallback, mode => modes.push(mode), () => {}, { width: 320, height: 240 });
  const pump = (limit = 128) => {
    let steps = 0;
    while (frames.size && steps < limit) {
      const [id, cb] = frames.entries().next().value;
      frames.delete(id);
      cb();
      steps++;
    }
    return steps;
  };
  return { view, webgl, fallback, modes, frames, pump };
}

test("same-token revert during budgeted section cap recovers cleanly without stale handle or clip deadlock", () => {
  const { view, pump } = setupSurface();
  try {
    const baseRev = revision("cap-revert");
    const index = new ScenePageIndex({ forEachBlock: visit => { visit(block(1, 1, 1)); visit(block(1, 2, 1)); } }, baseRev);
    const cut = filterOf({ minX: 0, minY: 0, minZ: 0, maxX: 95, maxY: 1, maxZ: 95 });
    const size = { width: 96, height: 96, length: 96 };

    // Order A: submit reverted handle before advancing the old session.
    const h0 = index.handle();
    view.setSceneQuery(h0, token(h0), { filter: cut, size });
    assert.equal(view.scenePhase.capReady, false);
    assert.ok(view.scenePhase.capSession);

    const p = cellPatch({ position: { x: 5, y: 5, z: 5 }, before: undefined, after: block(5, 5, 5) });
    index.applyPatch(p, { ...baseRev, blockRevision: 1, draftRevision: 1 });
    index.revertPatches([p], baseRev);
    const h1 = index.handle();
    view.applyScenePatch(h1, { cells: [], dirtyPages: [], added: 0, removed: 0, changed: 0, blockCountDelta: 0 }, token(h1), { filter: cut, size });
    assert.doesNotThrow(() => pump(256));
    assert.equal(view.presentedToken?.ready.clip, true);
    assert.equal(view.scenePhase.cap.opaque.quadCount, 1);

    // Order B: advance once after underlying index mutation so old session cancels, then submit reverted handle.
    const cut2 = filterOf({ minX: 0, minY: 0, minZ: 0, maxX: 95, maxY: 1, maxZ: 94 });
    view.setFilterSpec(cut2, token(h1));
    assert.equal(view.scenePhase.capReady, false);
    index.applyPatch(p, { ...baseRev, blockRevision: 1, draftRevision: 1 });
    assert.doesNotThrow(() => view.renderNow());
    index.revertPatches([p], baseRev);
    const h2 = index.handle();
    view.applyScenePatch(h2, { cells: [], dirtyPages: [], added: 0, removed: 0, changed: 0, blockCountDelta: 0 }, token(h2), { filter: cut2, size });
    pump(256);
    assert.equal(view.presentedToken?.ready.clip, true);
    assert.equal(view.scenePhase.cap.opaque.quadCount, 1);
  } finally {
    view.dispose();
  }
});

test("projectSceneProjection effectsSince coalesces 160k-cell patch + ACK without RangeError stack overflow", () => {
  const history = new SceneHistory();
  const confirmed = { id: "big-patch", generation: 1, revision: 0 };
  const p0 = projectSceneProjection(history, confirmed);
  const cells = [];
  for (let x = 0; x < 400; x++) {
    for (let z = 0; z < 400; z++) {
      cells.push({ position: { x, y: 0, z }, before: undefined, after: block(x, 0, z) });
    }
  }
  const bigTransition = {
    kind: "append",
    from: { cursor: 0, latestVersion: 0, revision: 0, blockRevision: 0 },
    to: { cursor: 1, latestVersion: 1, revision: 1, blockRevision: 1 },
    cells,
    parts: [],
  };
  const p1 = projectSceneProjection(history, confirmed, p0, bigTransition);
  const p2 = projectSceneProjection(history, { ...confirmed, revision: 1 }, p1);
  const merged = p2.effectsSince(p0);
  assert.ok(merged);
  assert.equal(merged.cells.length, 160_000);
  const position = cells[0].position;
  const p3 = projectSceneProjection(history, confirmed, p2, cellPatch({ position, before: cells[0].after, after: undefined }));
  const net = p3.effectsSince(p0);
  assert.equal(net.cells.length, 159_999);
  assert.equal(net.added, 159_999);
});

test("copycat_byte mixed solid + transparent octants keep inner solid faces and still cast ground shadows", async () => {
  const shapeFor = state => resolveVoxelShape(state);
  const base = shapeFor("copycats:copycat_byte");
  const owner = await editTemplateBlock(block(1, 1, 1, "copycats:copycat_byte[bottom_northwest=true]"), {
    cells: { bottom_northwest: { material: "minecraft:stone" }, bottom_northeast: { enabled: true, material: "minecraft:glass" } },
  });
  const template = await readTemplateAppearance(owner);
  assert.equal(template.boxes.length, 16);
  const resolved = resolveVoxelTemplateShape(base, template, shapeFor);
  assert.ok(resolved);
  assert.equal(resolved.transparent, true);
  assert.equal(resolved.opaqueOctants, 1);

  // Solid octant (+X face, index 0) facing adjacent glass octant must stay visible (no hole).
  const solidBox = resolved.boxes.find(box => box.material.id === "minecraft:stone" && box.max[0] === 0.5);
  const glassBox = resolved.boxes.find(box => box.material.id === "minecraft:glass" && box.min[0] === 0.5);
  assert.equal(VOXEL_DIRECTIONS[0].axis, 0);
  assert.equal(VOXEL_DIRECTIONS[0].sign, 1);
  assert.equal(isVoxelFaceVisible(resolved, solidBox, 0), true);
  // Glass octant (-X face, index 1) facing adjacent solid stone octant is occluded by solid stone.
  assert.equal(isVoxelFaceVisible(resolved, glassBox, 1), false);

  // Mixed solid+glass template should still cast ground shadow.
  const index = new ScenePageIndex({
    forEachBlock: visit => visit(owner),
  }, revision("copycat-shadow"));
  const h = index.handle();
  let drewRects = 0;
  const trackingCache = new GroundShadowCache(() => {
    const c = mockCanvas({ has2d: true });
    const ctx = c.getContext("2d");
    ctx.fillRect = () => { drewRects++; };
    return c;
  });
  trackingCache.update({
    handle: h,
    filter: filterOf(null, { showGround: true, showShadow: true }),
    filterKey: "",
    filterVersion: 1,
    clipKey: "",
    materialVersion: 1,
    size: { width: 4, height: 4, length: 4 },
    resolveTemplate: () => template,
    mayHaveTemplate: () => true,
  });
  assert.ok(drewRects > 0, "mixed solid+transparent template must still project shadow geometry");
});

test("GroundShadowCache degrades gracefully when Canvas 2D is unavailable and ignores grid/selection display toggles", () => {
  const index = new ScenePageIndex({ forEachBlock: visit => visit(block(1, 1, 1)) }, revision("shadow-fallback"));
  const h = index.handle();
  const no2dCache = new GroundShadowCache(() => mockCanvas({ has2d: false }));
  const frame = no2dCache.update({
    handle: h,
    filter: filterOf(null, { showGround: true, showShadow: true }),
    filterKey: "a",
    filterVersion: 1,
    clipKey: "",
    materialVersion: 1,
    size: { width: 4, height: 4, length: 4 },
  });
  assert.equal(no2dCache.isStable, true);
  assert.equal(frame.shadowVersion, 1);

  const { view } = setupSurface({ has2d: true });
  try {
    view.setSceneQuery(h, token(h), { filter: filterOf(null, { showGround: true, showShadow: true, showGrid: false }), size: { width: 4, height: 4, length: 4 } });
    view.renderNow();
    const before = view.getShadowCacheMetrics().shadowVersion;
    view.setGrid(true);
    view.renderNow();
    const after = view.getShadowCacheMetrics().shadowVersion;
    assert.equal(after, before, "toggling showGrid must reuse cached ground shadow");
    const display = { showGrid: true, showGround: true, showShadow: true, showSelection: false };
    view.setFilterSpec(normalizeFilterSpec({ display }), token(h));
    assert.equal(view.getShadowCacheMetrics().shadowVersion, before);
    view.setFilterSpec(normalizeFilterSpec({ display, selection: { kind: "blocks", positions: [] } }), token(h));
    assert.ok(view.getShadowCacheMetrics().shadowVersion > before);

  } finally {
    view.dispose();
  }
});

test("LogicalAtlas validates PNG magic header, respects maxSize before allocation, and resets cleanly across projects", async () => {
  let closed = 0;
  Object.assign(globalThis, {
    document: { createElement: () => mockCanvas({ has2d: true }) },
    createImageBitmap: () => Promise.resolve({ width: 16, height: 16, close() { closed++; } }),
  });
  const textures = new BuildTextures();
  try {
    // Corrupt 32-byte non-PNG bytes with huge uint32 at offset 16 must NOT upgrade sprite size from 16 to 32.
    const corrupt = new Uint8Array(32).fill(0x41);
    textures.resolveLogicalTile({ kind: "model", id: "test:corrupt", variant: "side", texture: corrupt, tint: 0xffffff });
    assert.equal(textures.atlasLayout.slotSize, 18);

    // Reset releases decoded images and starts a fresh ID space.
    await textures.logicalReady();
    assert.equal(closed, 0);
    textures.resetLogical();
    assert.equal(closed, 1);

    // Max size guard prevents exceeding GPU/Canvas limit and falls back to slot 0 (missing).
    textures.setMaxLogicalSize(32 * 18); // exact cap at 1024 tiles (32x32)
    let fallbackId = -1;
    for (let i = 0; i < 1030; i++) {
      const id = textures.resolveLogicalTile({ kind: "procedural", id: `test:b${i}`, variant: "side" });
      if (i >= 1024) fallbackId = id;
    }
    assert.equal(fallbackId, 0);
    assert.equal(textures.logicalOverflowed, true);
    assert.ok(textures.atlasLayout.textureWidth <= 32 * 18);
  } finally {
    textures.dispose();
  }
});

test("templateDirtyPages incrementally rebuilds only affected pages without cold-reloading the entire scene", () => {
  const { view } = setupSurface();
  try {
    const index = new ScenePageIndex({
      forEachBlock: visit => {
        visit(block(1, 1, 1, "minecraft:stone"));
        visit(block(33, 1, 1, "copycats:copycat_byte"));
      },
    }, revision("template-inc"));
    const h = index.handle();
    const resolveTemplate = () => undefined;
    const mayHaveTemplate = state => state.startsWith("copycats:");
    view.setSceneQuery(h, token(h), { filter: filterOf(null), resolveTemplate, mayHaveTemplate, templatesReady: false });
    const update = view.applyScenePatch(
      h,
      { cells: [], dirtyPages: [], added: 0, removed: 0, changed: 0, blockCountDelta: 0 },
      token(h),
      {
        filter: filterOf(null),
        resolveTemplate,
        mayHaveTemplate,
        templatesReady: true,
        templateDirtyPages: dirtyScenePagesForCell(33, 1, 1),
      },
    );
    assert.deepEqual(update.rebuiltPages, ["2,0,0"]);
  } finally {
    view.dispose();
  }
});

test("ready template collection reads only the edited cell in both 1,024-template layouts", async t => {
  for (const dense of [true, false]) {
    const cells = Array.from({ length: 1024 }, (_, i) => dense
      ? panel(16 * Math.floor(i / 256) + i % 16, 2, Math.floor(i / 16) % 16)
      : panel(i * 16 + 2));
    const ordinary = block(-19, 2, 2);
    const editor = editableTemplates([...cells, ordinary]);
    const firstReads = measureTemplateReads(editor.initial);
    const base = await resolveWork(collectSceneTemplates(editor.initial));
    assert.deepEqual(totals(base), [1024, 1024, 0]);
    assert.equal(firstReads(), 1024);
    assert.equal(editor.initial.templateCells.size, dense ? 4 : 1024);

    const gold = await paint(cells[2], "minecraft:gold_block");
    const glass = await paint(gold, "minecraft:glass");
    let ready = base;
    const reads = [];
    for (const [before, after] of [[cells[2], gold], [gold, glass]]) {
      const scene = editor.apply(change(before, after));
      assert.equal(scene.templateCells, editor.initial.templateCells);
      const read = measureTemplateReads(scene);
      ready = await resolveWork(collectSceneTemplates(scene, undefined, ready));
      reads.push(read());
      assert.equal(ready.ready, true);
      assert.ok(read() <= 1);
      const full = await prepareQueryTemplates(scene);
      assert.equal(full.templateCount, 1024);
      assert.deepEqual(ready.snapshot.resolveTemplate(after), full.resolveTemplate(after));
      assert.equal(materialAt(ready, after), after === gold ? "minecraft:gold_block" : "minecraft:glass");
    }
    assert.equal(materialAt(ready, glass), "minecraft:glass");
    assert.equal(materialAt(base, cells[2]), "create:copycat_base");
    assert.equal(materialAt(base, gold), undefined);
    for (const old of [cells[256], cells[512], cells[768]]) {
      assert.equal(materialAt(base, old), "create:copycat_base");
      assert.equal(ready.snapshot.resolveTemplate(old), base.snapshot.resolveTemplate(old));
    }
    const changed = editor.apply(change(ordinary, { ...ordinary, state: "minecraft:dirt" }));
    const ordinaryReads = measureTemplateReads(changed);
    ready = collectSceneTemplates(changed, undefined, ready);
    const ack = editor.apply();
    const ackReads = measureTemplateReads(ack);
    const acknowledged = collectSceneTemplates(ack, undefined, ready);
    assert.equal(ready.ready, true);
    assert.equal(acknowledged.ready, true);
    assert.equal(acknowledged.snapshot, ready.snapshot);
    assert.deepEqual(totals(acknowledged), [1024, 1024, 0]);
    assert.equal(acknowledged.scene, ack);
    assert.equal(ordinaryReads(), 0);
    assert.equal(ackReads(), 0);
    t.diagnostic(`${editor.initial.templateCells.size} pages: cold ${firstReads()}, edits ${reads.join("/")}, ordinary ${ordinaryReads()}, ACK ${ackReads()}`);
  }
});

test("pickPresentedScene culls back faces, honors near clip distance, and picks negative-coordinate blocks", () => {
  const index = new ScenePageIndex({
    forEachBlock: visit => {
      visit(block(2, 2, 2, "minecraft:redstone_wire[power=15]"));
      visit(block(-3, -1, -2, "minecraft:stone"));
    },
  }, revision("pick-edge"));
  const h = index.handle();
  const f = filterOf(null);
  const { view } = setupSurface();
  try {
    const bounds = { minX: -5, minY: -5, minZ: -5, maxX: 5, maxY: 5, maxZ: 5 };
    view.setSceneQuery(h, token(h), { filter: f, size: { width: 6, height: 6, length: 6 }, sceneBounds: bounds });
    view.renderNow();

    // 1. Shooting upward from below redstone_wire (only has +Y top face) must NOT hit its invisible back face.
    const backHit = view.pickPresentedRay({ origin: { x: 2.5, y: 0.5, z: 2.5 }, direction: { x: 0, y: 1, z: 0 } });
    assert.equal(backHit, null);

    // 2. Shooting downward onto redstone_wire hits its +Y front face.
    const frontHit = view.pickPresentedRay({ origin: { x: 2.5, y: 4.5, z: 2.5 }, direction: { x: 0, y: -1, z: 0 } });
    assert.ok(frontHit);
    assert.equal(frontHit.x, 2);
    assert.equal(frontHit.y, 2);
    assert.equal(frontHit.z, 2);

    // 3. Negative-coordinate stone at (-3,-1,-2) is pickable when sceneBounds covers it.
    const negHit = view.pickPresentedRay({ origin: { x: -2.5, y: 2.5, z: -1.5 }, direction: { x: 0, y: -1, z: 0 } });
    assert.ok(negHit);
    assert.equal(negHit.x, -3);
    assert.equal(negHit.y, -1);
    assert.equal(negHit.z, -2);

    // 4. Setting near past the block hides it from picking (matches camera.near clip).
    const nearClipped = view.pickPresentedRay({ origin: { x: -2.5, y: 2.5, z: -1.5 }, direction: { x: 0, y: -1, z: 0 } }, 5);
    assert.equal(nearClipped, null);
    assert.equal(view.pickPresentedRay({ origin: { x: -2.5, y: 2.5, z: -1.5 }, direction: { x: 0, y: -1, z: 0 } }, 0, 2), null);
    view.setGround(true);
    view.renderNow();
    assert.equal(view.pickPresentedRay({ origin: { x: -1.5, y: 2.5, z: -1.5 }, direction: { x: 0, y: -1, z: 0 } }), null);
  } finally {
    view.dispose();
  }
});

test("onContextLoss rejects pending awaitReady waiters when no fallback backend is available", async () => {
  const { view, webgl } = setupSurface({ has2d: false });
  try {
    view.mode = "webgl";
    const waiting = view.awaitReady();
    assert.equal(view.readyWaiters.size, 1);
    webgl.dispatch("webglcontextlost", { preventDefault() {} });
    await assert.rejects(waiting, /unavailable/i);
    assert.equal(view.readyWaiters.size, 0);
    await assert.rejects(view.awaitReady(), /unavailable/i);
  } finally {
    view.dispose();
  }
});

test("skipped template snapshots report net pages, including deletion and a negative face boundary", async () => {
  const edge = panel(-16), interior = panel(35), stay = panel(99);
  const editor = editableTemplates([edge, interior, stay]);
  const a = await resolveWork(collectSceneTemplates(editor.initial, 3465));
  const gold = await paint(edge, "minecraft:gold_block");
  const goldScene = editor.apply(change(edge, gold));
  const b = await resolveWork(collectSceneTemplates(goldScene, 3465, a));
  const glass = await paint(gold, "minecraft:glass");
  const c = await resolveWork(collectSceneTemplates(editor.apply(change(gold, glass), change(interior)), 3465, b));
  assert.deepEqual(c.snapshot.dirtyPagesSince(a.snapshot).sort(), ["-1,0,0", "-2,0,0", "2,0,0"]);
  assert.deepEqual(b.snapshot.dirtyPagesSince(a.snapshot), dirtyScenePagesForCell(-16, 2, 2));
  assert.equal(materialAt(c, glass), "minecraft:glass");
  assert.equal(materialAt(b, glass), undefined);
  assert.equal(materialAt(c, gold), undefined);
  assert.equal(materialAt(a, edge), "create:copycat_base");
  assert.equal(materialAt(a, interior), "create:copycat_base");
  assert.equal(materialAt(c, interior), undefined);
  assert.equal(c.snapshot.resolveTemplate(stay), a.snapshot.resolveTemplate(stay));

  const restored = await resolveWork(collectSceneTemplates(editor.apply(change(glass, edge), change(undefined, interior)), 3465, c));
  assert.deepEqual(restored.snapshot.dirtyPagesSince(a.snapshot), []);
  const aliasedMaterial = await editTemplateBlock(edge, { cells: { material: { itemId: "minecraft:stick" } } });
  const pending = collectSceneTemplates(editor.apply(change(edge, aliasedMaterial)), 3465, restored);
  assert.equal(pending.ready, false);
  assert.equal(pending.snapshot.resolveTemplate, restored.snapshot.resolveTemplate);
  assert.equal(materialAt(pending, edge), "create:copycat_base");
  assert.equal(materialAt(pending, aliasedMaterial), undefined);
  assert.deepEqual(pending.snapshot.dirtyPagesSince(restored.snapshot), []);
  const same = await resolveWork(pending);
  assert.notEqual(same.snapshot.resolveTemplate, pending.snapshot.resolveTemplate);
  assert.equal(materialAt(same, edge), undefined);
  assert.equal(materialAt(same, aliasedMaterial), materialAt(a, edge));
  assert.deepEqual(same.snapshot.dirtyPagesSince(restored.snapshot), []);
  assert.deepEqual(same.snapshot.dirtyPagesSince(pending.snapshot), dirtyScenePagesForCell(-16, 2, 2));
  const unedited = editor.apply(change(aliasedMaterial, edge));
  const reads = measureTemplateReads(unedited);
  const netEmpty = collectSceneTemplates(unedited, 3465, restored);
  assert.equal(netEmpty.ready, true);
  assert.equal(netEmpty.snapshot, restored.snapshot);
  assert.equal(netEmpty.scene, unedited);
  assert.equal(reads(), 0);
});

test("template deltas track membership, failures, empty leaves and data versions", async () => {
  const ordinary = block(-35, 2, 2), survivor = panel(20);
  const added = panel(-35), bad = { ...added, entity: Uint8Array.of(3, 7, 4) };
  const good = await paint(added, "minecraft:glass");
  const editor = editableTemplates([ordinary, survivor]);
  let ready = await resolveWork(collectSceneTemplates(editor.initial, 3465));
  const leaf = editor.initial.templateCells.get("1,0,0");
  for (const [before, after, expected] of [
    [ordinary, bad, [2, 1, 1]], [bad, good, [2, 2, 0]], [good, bad, [2, 1, 1]],
    [bad, undefined, [1, 1, 0]], [undefined, good, [2, 2, 0]], [good, ordinary, [1, 1, 0]],
  ]) {
    const scene = editor.apply(change(before, after));
    const old = ready;
    ready = await resolveWork(collectSceneTemplates(scene, 3465, ready));
    assert.deepEqual(totals(ready), expected);
    assert.equal(scene.templateCells.has("-3,0,0"), expected[0] === 2);
    assert.equal(scene.templateCells.get("1,0,0"), leaf);
    if (after === good) assert.equal(materialAt(ready, good), "minecraft:glass");
    if (after === bad) assert.equal(materialAt(ready, bad), undefined);
    if (before === bad && !after) assert.deepEqual(ready.snapshot.dirtyPagesSince(old.snapshot), []);
  }
  const current = ready.scene;
  const unsupported = await resolveWork(collectSceneTemplates(current, 3464, ready));
  assert.deepEqual(totals(unsupported), [0, 0, 0]);
  assert.equal(materialAt(unsupported, survivor), undefined);
  const explicitlySupported = await resolveWork(collectSceneTemplates(current, 3465, unsupported));
  const defaultVersion = await resolveWork(collectSceneTemplates(current, undefined, explicitlySupported));
  assert.deepEqual(totals(explicitlySupported), [1, 1, 0]);
  assert.deepEqual(totals(defaultVersion), [1, 1, 0]);
  assert.equal(materialAt(defaultVersion, survivor), "create:copycat_base");
});

test("template previews retain final cover membership and follow visible undo and redo states", async () => {
  const original = panel(2);
  const gold = await paint(original, "minecraft:gold_block"), glass = await paint(original, "minecraft:glass");
  const air = { ...original, state: "minecraft:air" };
  const empty = editableTemplates([]).initial;
  const coveredEmpty = overlayPageScene(empty, [original, gold]);
  const preview = await resolveWork(collectSceneTemplates(coveredEmpty));
  assert.equal(coveredEmpty.templateCells.get("0,0,0").size, 1);
  assert.equal(materialAt(preview, gold), "minecraft:gold_block");
  const repainted = overlayPageScene(empty, [glass], coveredEmpty);
  assert.equal(repainted.templateCells, coveredEmpty.templateCells);
  const repaint = await resolveWork(collectSceneTemplates(repainted, undefined, preview));
  assert.equal(materialAt(repaint, glass), "minecraft:glass");
  const erased = await resolveWork(collectSceneTemplates(overlayPageScene(empty, [glass, air], coveredEmpty), undefined, preview));
  assert.equal(erased.scene.templateCells, empty.templateCells);
  assert.deepEqual(totals(erased), [0, 0, 0]);

  const history = new SceneOverlay(new SceneHistory([original]));
  const confirmed = { id: "template-history", generation: 1, revision: 0 };
  let source = projectSceneProjection(history, confirmed);
  let view = overlayPageScene(source, [gold]);
  const first = await resolveWork(collectSceneTemplates(view));
  assert.equal(view.templateCells, source.templateCells);
  assert.equal(materialAt(first, gold), "minecraft:gold_block");
  const advance = transition => { source = projectSceneProjection(history, confirmed, source, transition); };
  advance(history.stageEdit({ blocks: [glass] }));
  view = overlayPageScene(source, [gold], view);
  const stillCovered = collectSceneTemplates(view, undefined, first);
  assert.equal(stillCovered.ready, true);
  assert.equal(stillCovered.snapshot, first.snapshot);
  assert.equal(view.templateCells, source.templateCells);
  view = overlayPageScene(source, [], view);
  const revealed = await resolveWork(collectSceneTemplates(view, undefined, stillCovered));
  assert.equal(materialAt(revealed, glass), "minecraft:glass");
  assert.equal(view.templateCells, source.templateCells);
  view = overlayPageScene(source, [air], view);
  const hidden = await resolveWork(collectSceneTemplates(view, undefined, revealed));
  assert.equal(view.templateCells.size, 0);
  assert.deepEqual(totals(hidden), [0, 0, 0]);
  view = overlayPageScene(source, [], view);
  let ready = await resolveWork(collectSceneTemplates(view, undefined, hidden));
  assert.equal(materialAt(ready, glass), "minecraft:glass");
  for (const [version, value, material] of [[0, original, "create:copycat_base"], [1, glass, "minecraft:glass"]]) {
    advance(history.stageMove(version));
    view = overlayPageScene(source, [], view);
    ready = await resolveWork(collectSceneTemplates(view, undefined, ready));
    assert.equal(materialAt(ready, value), material);
    assert.equal(view.templateCells, source.templateCells);
    assert.deepEqual(totals(ready), [1, 1, 0]);
  }
});

test("cold and hot decode capture all borrowed inputs before yielding or aborting", async () => {
  const cells = Array.from({ length: 257 }, (_, x) => panel(x));
  const gold = await paint(cells[0], "minecraft:gold_block");
  const editor = editableTemplates(cells);
  const coldReads = measureTemplateReads(editor.initial);
  const cold = collectSceneTemplates(editor.initial, 3465);
  const aborted = new AbortController();
  const interrupted = cold.resolve(aborted.signal);
  assert.equal(coldReads(), cells.length);
  const hotScene = editor.apply(change(cells[0], gold));
  assert.throws(() => editor.initial.query.token, /Stale scene query/);
  aborted.abort();
  await assert.rejects(interrupted, { name: "AbortError" });
  assert.equal(materialAt(cold, cells[0]), undefined);
  const base = await cold.resolve();
  assert.equal(coldReads(), cells.length);
  assert.deepEqual(totals(base), [257, 257, 0]);

  const hotReads = measureTemplateReads(hotScene);
  const hot = collectSceneTemplates(hotScene, 3465, base);
  const resolving = hot.resolve();
  assert.equal(hotReads(), 1);
  const stone = block(-5, 2, 2);
  const next = editor.apply(change(undefined, stone));
  assert.throws(() => hotScene.query.token, /Stale scene query/);
  const result = await resolving;
  assert.equal(materialAt(result, gold), "minecraft:gold_block");
  assert.equal(materialAt(base, cells[0]), "create:copycat_base");
  const clear = editor.apply(...cells.map(cell => change(cell === cells[0] ? gold : cell)));
  const baseAgainstClear = collectSceneTemplates(clear, 3465, result);
  assert.deepEqual(totals(baseAgainstClear), [0, 0, 0]);
  const restore = editor.apply(...cells.map(cell => change(undefined, cell)));
  assert.ok(restore.effectsSince(next));
  const hotBatch = collectSceneTemplates(restore, 3465, baseAgainstClear);
  const stop = new AbortController();
  const batch = hotBatch.resolve(stop.signal);
  editor.apply(change(stone));
  setTimeout(() => stop.abort(), 0);
  await assert.rejects(batch, { name: "AbortError" });
  assert.equal(materialAt(hotBatch, cells[0]), undefined);
  assert.deepEqual(totals(await hotBatch.resolve()), [257, 257, 0]);
});

test("65 skipped publications force a cold read of the current template scene", async t => {
  const cells = Array.from({ length: 4 }, (_, x) => panel(x * 16 + 2));
  const editor = editableTemplates(cells);
  const base = await resolveWork(collectSceneTemplates(editor.initial, 3465));
  const gold = await paint(cells[0], "minecraft:gold_block");
  let current = editor.apply(change(cells[0], gold));
  for (let i = 1; i < 65; i++) current = editor.apply();
  assert.equal(current.effectsSince(base.scene), undefined);
  const reads = measureTemplateReads(current);
  const recovered = await resolveWork(collectSceneTemplates(current, 3465, base));
  assert.equal(reads(), 4);
  assert.deepEqual(totals(recovered), [4, 4, 0]);
  const full = await prepareQueryTemplates(current, 3465);
  for (const cell of [gold, ...cells.slice(1)]) {
    assert.deepEqual(recovered.snapshot.resolveTemplate(cell), full.resolveTemplate(cell));
  }
  assert.equal(materialAt(recovered, gold), "minecraft:gold_block");
  t.diagnostic("65 skipped publications: 4 cold blockAt calls restored 4 templates");
});

test("material-only patch replaces the cap and preserves the drawn frame and unaffected page", () => {
  const { view } = setupSurface();
  const owner = block(1, 1, 1, "copycats:copycat_byte");
  const stone = block(1, 2, 1);
  const h = new ScenePageIndex({ forEachBlock: visit => [owner, stone, block(33, 2, 1)].forEach(visit) }, revision()).handle();
  const piece = (minX, maxX, material) => ({ boxes: [{ min: [minX, 0.5, 0], max: [maxX, 1, 0.5], material }] });
  const filter = filterOf({ minX: 0, minY: 0, minZ: 0, maxX: 47, maxY: 1, maxZ: 15 });
  const options = { mayHaveTemplate: state => state === owner.state, filter, templatesReady: true };
  const ray = { origin: { x: 1.25, y: 5, z: 1.25 }, direction: { x: 0, y: -1, z: 0 } };
  try {
    view.setSceneQuery(h, token(h), { ...options, resolveTemplate: () => piece(0, 0.5, "minecraft:stone") });
    view.renderNow();
    const untouched = view.scenePhase.pages.get("2,0,0");
    assert.equal(view.scenePhase.cap.opaque.quadCount, 1);
    assert.equal(view.pickPresentedRay(ray)?.y, 1);
    const patch = view.applyScenePatch(h, { cells: [], dirtyPages: [] }, token(h), {
      ...options, resolveTemplate: () => piece(0.5, 1, "minecraft:glass"), templateDirtyPages: ["0,0,0"],
    });
    assert.equal(view.scenePhase.pages.get("2,0,0"), untouched);
    assert.deepEqual(patch.visitedPages, ["0,0,0"]);
    assert.equal(view.scenePhase.cap.opaque.quadCount, 0);
    assert.equal(view.scenePhase.cap.transparent.quadCount, 1);
    assert.equal(view.pickPresentedRay(ray)?.y, 1);
    view.renderNow();
    assert.equal(view.pickPresentedRay(ray), null);
    assert.deepEqual(view.setFilterSpec(filter, token(h)).visitedPages, []);

    const masked = normalizeFilterSpec({ selection: { kind: "blocks", positions: [owner] }, display: { showGround: false } });
    view.applyScenePatch(h, { cells: [], dirtyPages: [] }, token(h), {
      ...options, filter: masked, resolveTemplate: () => piece(0, 0.5, "minecraft:stone"), templateDirtyPages: ["0,0,0"],
    });
    const page = view.scenePhase.pages.get("0,0,0").result;
    assert.equal(page.transparent.quadCount, 0);
    assert.equal(page.opaque.quadCount, 6);
  } finally { view.dispose(); }
});

test("both cap resolvers use the touching slot material across block boundaries", () => {
  const owner = block(0, 0, 0, "copycats:copycat_byte");
  const glass = "minecraft:glass", stone = "minecraft:stone";
  const mixed = { octants: 3, boxes: [
    { min: [0, 0, 0], max: [0.5, 0.5, 0.5], material: stone },
    { min: [0.5, 0, 0], max: [1, 0.5, 0.5], material: glass },
  ] };
  for (const resolver of [createStandardSectionVoxelResolver({ templateFor: b => b === owner ? mixed : undefined }),
    createSectionVoxelAdapter({ resolveTemplate: b => b === owner ? mixed : undefined, resolveTileId: () => 0 })]) {
    const shape = resolver.resolve(owner);
    const voxel = { block: owner, shape };
    const neighbor = state => resolver.resolve(block(1, 0, 0, state));
    assert.equal(resolver.isFaceVisible(voxel, 1, 0, () => neighbor(glass)), false);
    assert.equal(resolver.isFaceVisible(voxel, 1, 0, () => neighbor("minecraft:red_stained_glass")), true);
    assert.equal(resolver.isFaceVisible(voxel, 0, 0, () => undefined), true);
    assert.equal(resolver.isFaceVisible(voxel, 1, 1, () => undefined), false);
    for (const [i, transparent] of [false, true].entries()) {
      const face = resolver.faceGeometry(voxel, i, 2);
      assert.equal(resolver.faceMaterial(voxel, i, 2, face).transparent, transparent);
    }
    const stairs = neighbor("minecraft:oak_stairs[facing=east]");
    assert.equal(resolver.isFaceVisible({ block: owner, shape: stairs }, 1, 0, () => shape), false);
  }
});

test("transparent mesh order follows camera depth even when radial distances are reversed", () => {
  const { view } = setupSurface();
  try {
    for (const camera of [view.perspective, view.orthographic]) {
      view.camera = camera;
      camera.position.set(0, 0, 0);
      camera.lookAt(0, 0, -1);
      camera.getWorldDirection(view.transparentView);
      const item = (id, x, z) => {
        const object = view.ground.clone();
        object.position.set(x, 0, z);
        object.updateMatrixWorld();
        return { id, groupOrder: 0, renderOrder: 0, object };
      };
      const near = item(1, 5, -10), far = item(2, 0, -11);
      assert.deepEqual([near, far].sort(view.sortTransparentMeshes), [far, near]);
      far.renderOrder = 10;
      assert.deepEqual([far, near].sort(view.sortTransparentMeshes), [near, far]);
    }
  } finally { view.dispose(); }
});

test("screen picks use camera clip planes at off-axis pixels in both projections", () => {
  const { view } = setupSurface();
  try {
    const h = new ScenePageIndex({ forEachBlock() {} }, revision()).handle();
    view.setSceneQuery(h, token(h), { filter: filterOf() });
    view.renderNow();
    view.pickPresentedRay = (ray, near, far) => ({ ray, near, far });
    for (const camera of [view.perspective, view.orthographic]) {
      camera.near = 1;
      camera.far = 10;
      camera.position.set(0, 0, 0);
      camera.lookAt(0, 0, -1);
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld();
      view.sceneFrame.camera = camera;
      const { ray, near, far } = view.pick(8, 12);
      assert.ok(Math.abs(ray.origin.z + ray.direction.z * near + 1) < 1e-8);
      assert.ok(Math.abs(ray.origin.z + ray.direction.z * far + 10) < 1e-8);
    }
  } finally { view.dispose(); }
});

test("logical atlas preflights HD sprites and isolates outstanding decodes after reset", async () => {
  const textures = new BuildTextures();
  const tasks = [];
  const closed = [];
  globalThis.createImageBitmap = () => new Promise(resolve => tasks.push(resolve));
  const header = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 32, 0, 0, 0, 32]);
  const spec = bytes => ({ kind: "model", id: "test:hd", variant: "side", texture: bytes, tint: 0xffffff });
  try {
    textures.setMaxLogicalSize(36);
    textures.resolveLogicalTile(spec(header));
    const old = textures.logicalReady();
    assert.equal(textures.atlasLayout.slotSize, 18);
    assert.equal(textures.atlasLayout.textureWidth, 36);
    textures.resetLogical();
    textures.setMaxLogicalSize(2048);
    const malformed = header.slice();
    malformed[11] = 0;
    textures.resolveLogicalTile(spec(malformed));
    assert.equal(textures.atlasLayout.slotSize, 18);
    const badWidth = header.slice();
    badWidth[16] = 128;
    textures.resolveLogicalTile(spec(badWidth));
    assert.equal(textures.atlasLayout.slotSize, 18);
    textures.resolveLogicalTile(spec(header));
    assert.equal(textures.atlasLayout.slotSize, 34);
    tasks[0]({ width: 32, height: 32, close: () => closed.push(0) });
    await old;
    assert.deepEqual(closed, [0]);
    assert.deepEqual([...textures.pendingLogicalTileIds], [1, 2, 3]);
    tasks.slice(1).forEach((finish, i) => finish({ width: 32, height: 32, close: () => closed.push(i + 1) }));
    await textures.logicalReady();
  } finally { textures.dispose(); }
  assert.deepEqual(closed, [0, 1, 2, 3]);
});

test("DPR-only resize invalidates the presented frame and scales the fallback backing store", () => {
  const { view, fallback } = setupSurface();
  try {
    const h = new ScenePageIndex({ forEachBlock: visit => visit(block(0, 0, 0)) }, revision()).handle();
    view.setSceneQuery(h, token(h), { filter: filterOf() });
    view.renderNow();
    const zoom = view.distance / view.fitDistance;
    view.resizeTo(320, 240, 2);
    assert.equal(fallback.width, 640);
    assert.equal(fallback.height, 480);
    assert.equal(view.presentedToken, undefined);
    assert.equal(view.distance / view.fitDistance, zoom);
    view.renderNow();
    assert.ok(view.presentedToken.ready.geometry);
  } finally { view.dispose(); }
});

test("powered redstone on a template uses the slot state for its model tint", () => {
  const owner = block(1, 1, 1, "copycats:copycat_byte");
  const template = { boxes: [{ min: [0, 0, 0], max: [0.5, 0.5, 0.5], material: "minecraft:redstone_wire[power=15]" }] };
  const faces = Object.fromEntries(["east", "west", "up", "down", "south", "north"].map(name =>
    [name, { texture: "#t", tintindex: 0, cullface: name }]));
  const model = readBlockPreview({ variants: { "": { model: "test:block/wire" } } }, {
    "assets/test/models/block/wire.json": new TextEncoder().encode(JSON.stringify({
      textures: { t: "test:block/wire" }, elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces }],
    })),
    "assets/test/textures/block/wire.png": Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/w8AAwMCAO+a4ioAAAAASUVORK5CYII=", "base64"),
  }, new Map());
  const previews = new Map([["minecraft:redstone_wire", model]]);
  let tint;
  const resolveTileId = spec => { tint = spec.tint; return 0; };
  for (const resolver of [createStandardSectionVoxelResolver({ previews, templateFor: () => template, resolveTileId }),
    createSectionVoxelAdapter({ previews, resolveTemplate: () => template, resolveTileId })]) {
    const voxel = { block: owner, shape: resolver.resolve(owner) };
    const face = resolver.faceGeometry(voxel, 0, 2);
    resolver.faceMaterial(voxel, 0, 2, face);
    assert.equal(tint, 0xff3300);
  }
});

test("StrictMode and an interrupted project switch preserve the last drawn template lookup", {
  skip: !process.env.STUDIO_URL && "Set STUDIO_URL to run the hook in Chromium",
}, async () => {
  const require = createRequire(import.meta.url);
  const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  try {
    const page = await browser.newPage();
    await page.route(process.env.STUDIO_URL + "/template-probe", route => route.fulfill({
      contentType: "text/html", body: "<div id='root'></div>",
    }));
    await page.goto(process.env.STUDIO_URL + "/template-probe");
    const gold = await paint(panel(2), "minecraft:gold_block");
    const result = await page.evaluate(async goldBytes => {
      const [{ default: React }, { default: ReactDOM }, { default: { flushSync } }, { useTemplateAppearances }, { arrayPageScene, createEditablePageScene }] = await Promise.all([
        import("/@id/react"), import("/@id/react-dom/client"), import("/@id/react-dom"),
        import("/src/templateAppearances.ts"), import("/src/projectSceneProjection.ts"),
      ]);
      const token = projectId => ({ projectId, confirmedGeneration: 1, confirmedRevision: 0, draftRevision: 0, blockRevision: 0, cursor: 0 });
      const panel = { x: 2, y: 2, z: 2, state: "create:copycat_panel[facing=east]" };
      const ordinary = { x: -1, y: 2, z: 2, state: "minecraft:stone" };
      const editor = createEditablePageScene({ forEachBlock: visit => [panel, ordinary].forEach(visit) }, token("a"));
      const a = editor.initial;
      let step = 0;
      const apply = cells => {
        const head = { cursor: step, latestVersion: step, revision: step, blockRevision: step };
        const next = { cursor: ++step, latestVersion: step, revision: step, blockRevision: step };
        return editor.apply({ ...token("a"), draftRevision: step, blockRevision: step, cursor: step },
          { kind: "move", from: head, to: next, cells, parts: [] });
      };
      const measure = scene => {
        const query = scene.query;
        let count = 0;
        scene.query = Object.create(query, { blockAt: { value: (...args) => { count++; return query.blockAt(...args); } } });
        return () => count;
      };
      const initialReads = measure(a);
      const expanding = arrayPageScene(Array.from({ length: 257 }, (_, x) => ({ ...panel, x })), token("a"));
      const b = arrayPageScene([{ ...panel, state: "create:copycat_step[facing=north,half=top]" }], token("b"));
      const never = new Promise(() => {});
      let committed, mounts = 0, interrupted = false;
      const commits = [];
      function Probe({ scene, suspend }) {
        const state = useTemplateAppearances(scene, 3465);
        React.useEffect(() => { mounts++; }, []);
        React.useLayoutEffect(() => { committed = { scene, ...state }; commits.push(committed); });
        if (suspend) { interrupted = true; throw never; }
        return null;
      }
      const root = ReactDOM.createRoot(document.querySelector("#root"));
      const show = (scene, suspend = false) => flushSync(() => root.render(React.createElement(React.StrictMode, null,
        React.createElement(React.Suspense, null, React.createElement(Probe, { scene, suspend })))));
      const ready = async scene => {
        const deadline = performance.now() + 5000;
        while (committed?.scene !== scene || !committed.templatesReady) {
          if (performance.now() > deadline) throw Error("Template decode did not settle");
          await new Promise(resolve => setTimeout(resolve, 0));
        }
      };
      try {
        show(a);
        await ready(a);
        const initialMounts = mounts;
        const drawn = committed.resolveTemplate;
        show(b, true);
        show(a);
        const resumed = committed.resolveTemplate === drawn && committed.templatesReady;
        const gold = { ...panel, entity: new Uint8Array(goldBytes) };
        const hot = apply([{ position: panel, before: panel, after: { ...panel, entity: goldBytes } }]);
        const hotReads = measure(hot);
        show(hot);
        await ready(hot);
        const hotSnapshot = committed.snapshot;
        const goldMaterial = committed.resolveTemplate(gold)?.boxes[0].material;
        const changedOrdinary = apply([{ position: ordinary, before: ordinary, after: { ...ordinary, state: "minecraft:dirt" } }]);
        const ordinaryReads = measure(changedOrdinary);
        show(changedOrdinary);
        const ack = apply([]);
        const ackReads = measure(ack);
        show(ack);
        const normalEdits = commits.filter(commit => commit.scene === changedOrdinary || commit.scene === ack);
        const stable = normalEdits.length === 2 && normalEdits.every(commit =>
          commit.templatesReady && commit.templateCount === 1 && commit.templateFailedCount === 0 && commit.snapshot === hotSnapshot);
        show(expanding);
        show(b);
        await ready(b);
        await new Promise(resolve => setTimeout(resolve, 50));
        return { initialMounts, interrupted, resumed, stable, goldMaterial, reads: [initialReads(), hotReads(), ordinaryReads(), ackReads()],
          lateStayedOnB: committed.scene === b && !commits.some(commit => commit.scene === expanding && commit.templatesReady),
          retainedPieces: drawn(panel)?.boxes.length,
          newPieces: committed.resolveTemplate(b.query.blockAt(2, 2, 2))?.boxes.length, count: committed.templateCount };
      } finally { root.unmount(); }
    }, Array.from(gold.entity));
    assert.deepEqual(result, { initialMounts: 2, interrupted: true, resumed: true, stable: true, goldMaterial: "minecraft:gold_block",
      reads: [1, 1, 0, 0], lateStayedOnB: true, retainedPieces: 2, newPieces: 4, count: 1 });
  } finally { await browser.close(); }
});

test("cold and hot template renders capture their borrow before child layout effects can expire it", {
  skip: !process.env.STUDIO_URL && "Set STUDIO_URL to run the hook in Chromium",
}, async () => {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH ?? "playwright");
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  try {
    const page = await browser.newPage();
    await page.route(process.env.STUDIO_URL + "/template-borrow", route => route.fulfill({
      contentType: "text/html", body: "<div id='root'></div>",
    }));
    await page.goto(process.env.STUDIO_URL + "/template-borrow");
    const gold = await paint(panel(2), "minecraft:gold_block");
    const result = await page.evaluate(async goldBytes => {
      const [{ default: React }, { default: ReactDOM }, { default: { flushSync } }, { useTemplateAppearances },
        { createEditablePageScene }] = await Promise.all([
        import("/@id/react"), import("/@id/react-dom/client"), import("/@id/react-dom"),
        import("/src/templateAppearances.ts"), import("/src/projectSceneProjection.ts"),
      ]);
      const token = { projectId: "borrow", confirmedGeneration: 1, confirmedRevision: 0, draftRevision: 0, blockRevision: 0, cursor: 0 };
      const panel = { x: 2, y: 2, z: 2, state: "create:copycat_panel[facing=east]" };
      const stone = { x: 5, y: 5, z: 5, state: "minecraft:stone" };
      const dirt = { ...stone, state: "minecraft:dirt" };
      const grass = { ...stone, state: "minecraft:grass_block" };
      const editor = createEditablePageScene({ forEachBlock: visit => [panel, stone].forEach(visit) }, token);
      let step = 0;
      const head = n => ({ cursor: n, latestVersion: n, revision: n, blockRevision: n });
      const apply = (before, after) => {
        const from = head(step), to = head(++step);
        return editor.apply({ ...token, ...to, draftRevision: step }, {
          kind: "move", from, to, cells: [{ position: before, before, after }], parts: [],
        });
      };
      let submitted;
      const stages = [];
      function Advance({ invalidate }) {
        React.useLayoutEffect(invalidate, [invalidate]);
        return null;
      }
      function Probe({ scene, invalidate }) {
        const state = useTemplateAppearances(scene, 3465);
        React.useLayoutEffect(() => { submitted = { scene, ...state }; });
        return React.createElement(Advance, { invalidate });
      }
      const root = ReactDOM.createRoot(document.querySelector("#root"));
      async function show(scene, before, after) {
        const query = scene.query;
        let reads = 0, advanced = false;
        scene.query = Object.create(query, { blockAt: { value: (...args) => { reads++; return query.blockAt(...args); } } });
        const invalidate = () => {
          if (advanced) return;
          advanced = true;
          apply(before, after);
          let stale = false;
          try { void query.token; } catch (error) { stale = /Stale scene query/.test(error.message); }
          stages.push({ reads, stale });
        };
        flushSync(() => root.render(React.createElement(React.StrictMode, null, React.createElement(Probe, { scene, invalidate }))));
        const beforeDecode = submitted;
        const deadline = performance.now() + 3000;
        while (submitted.scene !== scene || !submitted.templatesReady) {
          if (performance.now() > deadline) throw Error("Template decode did not settle after the borrow expired");
          await new Promise(resolve => setTimeout(resolve, 0));
        }
        return { beforeDecode, afterDecode: submitted, reads };
      }
      try {
        const cold = await show(editor.initial, stone, dirt);
        const gold = { ...panel, entity: goldBytes };
        const hot = await show(apply(panel, gold), dirt, grass);
        return {
          stages,
          reads: [cold.reads, hot.reads],
          counts: [cold.afterDecode.templateCount, hot.afterDecode.templateCount],
          material: hot.afterDecode.resolveTemplate({ ...gold, entity: Uint8Array.from(goldBytes) })?.boxes[0].material,
          stableLookup: hot.beforeDecode.resolveTemplate === cold.afterDecode.resolveTemplate && !hot.beforeDecode.templatesReady,
        };
      } finally { root.unmount(); }
    }, Array.from(gold.entity));
    assert.deepEqual(result, { stages: [{ reads: 1, stale: true }, { reads: 1, stale: true }],
      reads: [1, 1], counts: [1, 1], material: "minecraft:gold_block", stableLookup: true });
  } finally { await browser.close(); }
});

test("switching to an empty project releases the old template snapshot without extra ordinary or ACK commits", {
  skip: !process.env.STUDIO_URL && "Set STUDIO_URL to run the hook in Chromium",
}, async () => {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH ?? "playwright");
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--js-flags=--expose-gc"] });
  try {
    const page = await browser.newPage();
    await page.route(process.env.STUDIO_URL + "/template-release", route => route.fulfill({
      contentType: "text/html", body: "<div id='root'></div>",
    }));
    await page.goto(process.env.STUDIO_URL + "/template-release");
    const result = await page.evaluate(async () => {
      const [{ default: React }, { default: ReactDOM }, { default: { flushSync } }, { useTemplateAppearances },
        { arrayPageScene, createEditablePageScene }] = await Promise.all([
        import("/@id/react"), import("/@id/react-dom/client"), import("/@id/react-dom"),
        import("/src/templateAppearances.ts"), import("/src/projectSceneProjection.ts"),
      ]);
      const token = projectId => ({ projectId, confirmedGeneration: 1, confirmedRevision: 0, draftRevision: 0, blockRevision: 0, cursor: 0 });
      const panel = { x: 2, y: 2, z: 2, state: "create:copycat_panel[facing=east]" };
      const a = arrayPageScene([panel], token("a"));
      const b = createEditablePageScene({ forEachBlock() {} }, token("b"));
      let current, commits = 0;
      function Probe({ scene }) {
        const result = useTemplateAppearances(scene, 3465);
        React.useLayoutEffect(() => { current = result; commits++; });
        return null;
      }
      const root = ReactDOM.createRoot(document.querySelector("#root"));
      const show = scene => flushSync(() => root.render(React.createElement(React.StrictMode, null, React.createElement(Probe, { scene }))));
      const tick = () => new Promise(resolve => setTimeout(resolve, 0));
      const deltas = [];
      try {
        show(a);
        const deadline = performance.now() + 3000;
        while (!current?.templatesReady) {
          if (performance.now() > deadline) throw Error("Project A did not settle");
          await tick();
        }
        const countA = current.templateCount;
        const old = new WeakRef(current.snapshot);
        show(b.initial);
        const countB = current.templateCount;
        const snapshotB = current.snapshot;
        let ordinary;
        let stable = current.templatesReady;
        for (let step = 1; step <= 5; step++) {
          const from = { cursor: step - 1, latestVersion: step - 1, revision: step - 1, blockRevision: step - 1 };
          const to = { cursor: step, latestVersion: step, revision: step, blockRevision: step };
          const next = { ...panel, state: step === 1 ? "minecraft:stone" : "minecraft:dirt" };
          const cells = step % 2 ? [{ position: next, before: ordinary, after: next }] : [];
          if (cells.length) ordinary = next;
          const previousCommits = commits;
          show(b.apply({ ...token("b"), ...to, draftRevision: step }, { kind: "move", from, to, cells, parts: [] }));
          await tick();
          deltas.push(commits - previousCommits);
          stable &&= current.templatesReady && current.snapshot === snapshotB && current.templateCount === 0 && current.templateFailedCount === 0;
        }
        // Let the task that created the weak reference finish before collecting.
        await tick();
        for (let i = 0; i < 5; i++) {
          globalThis.gc();
          await tick();
        }
        return { countA, countB, stable, deltas, released: old.deref() === undefined };
      } finally { root.unmount(); }
    });
    assert.deepEqual(result, { countA: 1, countB: 0, stable: true, deltas: [1, 1, 1, 1, 1], released: true });
  } finally { await browser.close(); }
});

test("transparent sorting resumes after a page re-enters the frustum or owner clip", () => {
  const { view } = setupSurface();
  const h = new ScenePageIndex({ forEachBlock() {} }, revision()).handle();
  const clip = { minX: 0, minY: 0, minZ: 0, maxX: 15, maxY: 15, maxZ: 15 };
  const mesh = view.ground.clone();
  mesh.geometry = mesh.geometry.clone();
  mesh.geometry.computeBoundingBox();
  const bounds = mesh.geometry.boundingBox;
  const views = [];
  try {
    view.setSceneQuery(h, token(h), { filter: filterOf(clip) });
    view.gpu = { capabilities: { maxTextureSize: 4096 }, render() {}, getContext: () => ({ isContextLost: () => false }), dispose() {}, forceContextLoss() {} };
    view.mode = "webgl";
    view.transparentQuadSorts.set(mesh, { ownerPage: { px: 0, py: 0, pz: 0 }, sort: direction => views.push(direction.clone()) });
    const camera = view.camera;
    camera.position.set(0, 0, 0);
    camera.lookAt(0, 0, -1);
    // The geometry overhangs its retained owner page.
    bounds.min.set(0, 0, -3);
    bounds.max.set(1, 1, -2);
    view.renderNow();
    assert.equal(views.length, 1);
    camera.lookAt(0, 0, 1);
    view.renderNow();
    assert.equal(views.length, 1);
    view.setClipBounds({ ...clip, minX: 16, maxX: 31 }, token(h));
    bounds.min.set(0, 0, 2);
    bounds.max.set(1, 1, 3);
    view.renderNow();
    assert.equal(views.length, 1);
    view.setClipBounds(clip, token(h));
    view.renderNow();
    assert.equal(views.length, 2);
    assert.ok(views[0].dot(views[1]) < -0.99);
  } finally { mesh.geometry.dispose(); view.dispose(); }
});
