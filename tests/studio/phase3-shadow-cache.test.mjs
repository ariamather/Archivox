import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { GroundShadowCache } from "../../apps/studio/src/groundShadowCache.ts";
import { normalizeFilterSpec } from "../../packages/core/src/renderProtocol.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const chrome = process.env.CHROME_PATH ?? [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
].find(existsSync);

test("a disabled shadow is stable and exports transparent pixels without opening a canvas", () => {
  const cache = new GroundShadowCache(() => assert.fail("canvas allocated"));
  const request = {
    handle: { token: { projectId: "empty", blockRevision: 0 } },
    filter: normalizeFilterSpec({ display: { showGround: false } }),
    filterKey: "disabled", filterVersion: 0, clipKey: "", materialVersion: 0,
    size: { width: 2, height: 1, length: 3 },
  };
  assert.equal(cache.drawToCanvas({}), false);
  const frame = cache.update(request);
  assert.equal(frame.pixels.length, 24 * 36 * 4);
  assert.ok(frame.pixels.every(value => value === 0));
  assert.ok(cache.isStable);
  assert.strictEqual(cache.update(request), frame);
});

// The original makeGroundShadow, parameterized only to return its canvas pixels.
function legacyShadow(canvas, geometry) {
  const { width, length } = geometry.size;
  const scale = Math.min(12, 512 / Math.max(width, length));
  canvas.width = Math.max(1, Math.ceil(width * scale));
  canvas.height = Math.max(1, Math.ceil(length * scale));
  const ctx = canvas.getContext("2d");
  if (geometry.visible.size) {
    const mask = document.createElement("canvas");
    mask.width = canvas.width;
    mask.height = canvas.height;
    const ink = mask.getContext("2d");
    const xScale = canvas.width / width;
    const zScale = canvas.height / length;
    ink.fillStyle = "#263139";
    for (const { block, shape } of geometry.visible.values()) {
      const { x, y, z } = block;
      if (shape.transparent) continue;
      ink.fillRect((x + 0.27 * y) * xScale, (z + 0.17 * y) * zScale, xScale + 0.15, zScale + 0.15);
    }
    ctx.globalAlpha = 0.21;
    ctx.filter = `blur(${Math.max(0.65, scale * 0.7)}px)`;
    ctx.drawImage(mask, 0, 0);
    ink.clearRect(0, 0, mask.width, mask.height);
    for (const { block, shape } of geometry.visible.values()) {
      if (block.y > 1 || shape.transparent) continue;
      ink.fillRect(block.x * xScale, block.z * zScale, xScale + 0.15, zScale + 0.15);
    }
    ctx.globalAlpha = 0.17;
    ctx.filter = `blur(${Math.max(0.5, scale * 0.22)}px)`;
    ctx.drawImage(mask, 0, 0);
  }
  return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
}

function browserCases() {
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const equalPixels = (actual, expected) => {
    assert(actual.length === expected.length, "pixel buffer sizes differ");
    const mismatch = actual.findIndex((value, i) => value !== expected[i]);
    assert(mismatch === -1, `pixel channel ${mismatch}: ${actual[mismatch]} vs ${expected[mismatch]}`);
  };
  const comparePixels = (actual, expected) => {
    assert(actual.length === expected.length, "pixel buffer sizes differ");
    let rawMax = 0, rawTotal = 0, visibleMax = 0, visibleTotal = 0;
    const ground = [221, 224, 227];
    for (let i = 0; i < actual.length; i += 4) {
      const a = actual[i + 3], b = expected[i + 3];
      for (let c = 0; c < 4; c++) {
        const raw = Math.abs(actual[i + c] - expected[i + c]);
        const visible = c === 3 ? raw : Math.abs(
          Math.round((actual[i + c] * a + ground[c] * (255 - a)) / 255) -
          Math.round((expected[i + c] * b + ground[c] * (255 - b)) / 255));
        rawMax = Math.max(rawMax, raw);
        rawTotal += raw;
        visibleMax = Math.max(visibleMax, visible);
        visibleTotal += visible;
      }
    }
    const difference = { rawMax, rawMean: rawTotal / actual.length, visibleMax, visibleMean: visibleTotal / actual.length };
    // Software Skia blur/AA on Linux can differ by 1 LSB on dense 589k-block span merges.
    assert(difference.visibleMax <= 3 && difference.visibleMean <= 0.4, JSON.stringify(difference));
    return difference;
  };
  const token = (blockRevision = 0, metadata = {}) => ({
    projectId: "shadow", confirmedGeneration: 1, confirmedRevision: 0, draftRevision: 0, blockRevision, cursor: 0, ...metadata,
  });
  const block = (x, y, z, state = "stone") => ({ x, y, z, state: state.includes(":") ? state : "minecraft:" + state });
  const source = blocks => ({ forEachBlock: visit => blocks.forEach(visit) });
  const defaultSize = { width: 65, height: 34, length: 49 };
  const request = (index, input, overrides) => {
    const filter = normalizeFilterSpec(input);
    return { handle: index.handle(), size: defaultSize, filter, filterKey: filterKey(filter),
      filterVersion: filterVersion(filter), clipKey: clipKey(filter.clipBounds), materialVersion: 0, ...overrides };
  };
  const canvas = () => document.createElement("canvas");
  const result = {};
  const run = (name, body) => {
    try { result[name] = { diagnostic: body() }; }
    catch (error) { result[name] = { error: error.stack }; }
  };

  run("legacy pixels, page fast paths and canvas upload", () => {
    const json = value => new TextEncoder().encode(JSON.stringify(value));
    const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/w8AAwMCAO+a4ioAAAAASUVORK5CYII="), c => c.charCodeAt(0));
    const entries = {
      "assets/demo/textures/block/test.png": png,
      "assets/demo/models/block/overhang.json": json({
        elements: [{
          from: [-4, 2, 3], to: [26, 13, 10], rotation: { axis: "y", angle: 22.5, origin: [8, 8, 8] },
          faces: { up: { texture: "demo:block/test" }, east: { texture: "demo:block/test" } },
        }],
      }),
    };
    const preview = readBlockPreview({ variants: { "": { model: "demo:block/overhang" } } }, entries, new Map());
    const previews = new Map([["demo:overhang", preview]]);
    assert(resolveVoxelShape("demo:overhang", previews).extendsCell, "authored model must overhang");
    const blocks = [
      block(14, 16, 15), block(15, 15, 15), block(15, 16, 15, "demo:overhang"),
      block(16, 17, 16, "oak_stairs[facing=east,half=bottom,shape=inner_left]"),
      block(17, 1, 16, "stone_slab[type=top]"), block(17, 5, 16),
      block(18, 5, 16, "glass"), block(18, 4, 17, "oak_leaves"), block(17, 6, 18, "water"),
      block(20, 1, 19, "air"), block(-1, 1, 16), block(65, 1, 16), block(0, 34, 0),
      ...[0, 1, 2, 3].map((n) => ({ ...block(25 + n, 1, 17, n === 3 ? "demo:glass_template" : "demo:template"), entity: Uint8Array.of(n) })),
      ...Array.from({ length: 16 ** 3 }, (_, n) => {
        const x = n % 16, y = n >> 8, z = (n >> 4) % 16;
        return block(32 + x, y, z, n % 2 ? "stone" : "dirt");
      }),
      ...Array.from({ length: 16 ** 3 }, (_, n) => block(n % 16, n >> 8, 32 + ((n >> 4) % 16), "glass")),
    ];
    const resolveTemplate = owner => ({ boxes: owner.entity[0] === 2 ? [] : [{
      key: "piece", min: [0, 0, 0], max: [0.5, 0.5, 0.5], material: owner.entity[0] === 1 ? "minecraft:glass" : "minecraft:stone",
    }] });
    const mayHaveTemplate = state => state === "demo:template" || state === "demo:glass_template";
    const templates = new Map(blocks.filter(b => b.entity).map(b => [b, resolveTemplate(b)]));
    const index = new ScenePageIndex(source(blocks), token());
    const cut = { minX: 15, minY: 1, minZ: 14, maxX: 40, maxY: 16, maxZ: 28 };
    const hidden = { minX: 17, minY: 0, minZ: 16, maxX: 17, maxY: 10, maxZ: 16 };
    const volume = b => ({ min: { x: b.minX, y: b.minY, z: b.minZ }, max: { x: b.maxX, y: b.maxY, z: b.maxZ } });
    const differences = [];
    for (const [input, oldFilter] of [
      [undefined, undefined],
      [{ cut, hiddenParts: [hidden] }, { cut: volume(cut), hiddenParts: [volume(hidden)] }],
      [{ cut: { ...cut, maxX: 14 } }, { cut: volume({ ...cut, maxX: 14 }) }],
      [{ selection: { kind: "blocks", positions: [blocks[2], blocks[5]] } },
        { visiblePart: p => [blocks[2], blocks[5]].some(b => b.x === p.x && b.y === p.y && b.z === p.z) }],
    ]) {
      const sorted = [...blocks].sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z);
      const geometry = new BuildGeometryOracle(defaultSize, sorted, { previews, filter: oldFilter, templates });
      const expected = legacyShadow(canvas(), geometry);
      const cache = new GroundShadowCache();
      const frame = cache.update(request(index, input, { previews, mayHaveTemplate, resolveTemplate }));
      differences.push(comparePixels(frame.pixels, expected));
      const drawn = canvas();
      assert(cache.drawToCanvas(drawn), "canvas upload failed");
      equalPixels(drawn.getContext("2d").getImageData(0, 0, drawn.width, drawn.height).data, frame.pixels);
      geometry.dispose();
    }
    return JSON.stringify(differences);
  });

  run("50 camera changes reuse the same frame", () => {
    const index = new ScenePageIndex(source([block(1, 3, 1)]), token());
    const cache = new GroundShadowCache();
    const input = request(index);
    const initial = cache.update(input);
    cache.resetMetrics();
    for (let i = 0; i < 50; i++) {
      const frame = cache.update({ ...input, camera: { yaw: i, pitch: i * 2, target: [i, 2, 3], zoom: i + 1 } });
      assert(frame === initial && frame.pixels === initial.pixels, "camera changed the cache entry");
    }
    const { hits, misses, hitRate, totalRecalcMs } = cache.metrics;
    assert(hits === 50 && misses === 0 && hitRate === 1 && totalRecalcMs === 0, JSON.stringify(cache.metrics));
  });

  run("20 clips coalesce at pointerup, and drag reversal reuses the original entry", () => {
    const index = new ScenePageIndex(source(Array.from({ length: 24 }, (_, n) => block(n, n, n))), token());
    const cache = new GroundShadowCache();
    const original = request(index);
    const first = cache.update(original);
    cache.resetMetrics();
    cache.beginClipDrag();
    let final;
    for (let n = 0; n < 20; n++) {
      final = request(index, { cut: { minX: 0, minY: 0, minZ: 0, maxX: n, maxY: n, maxZ: n } });
      assert(cache.update(final) === first, "drag replaced the current buffer");
      assert(!cache.isStable && cache.pendingClipUpdate, "deferred drag marked stable");
    }
    assert(cache.metrics.misses === 0 && cache.metrics.deferredDuringDrag === 20, "unexpected drag metrics");
    const settled = cache.endClipDrag();
    assert(cache.metrics.misses === 1 && settled.shadowVersion === first.shadowVersion + 1, "pointerup did not rebuild exactly once");
    assert(cache.isStable && !cache.pendingClipUpdate, "final frame unstable");
    equalPixels(settled.pixels, new GroundShadowCache().update(final).pixels);
    assert(cache.setClipDragging(false) === settled && cache.metrics.misses === 1, "repeat pointerup rebuilt");
    cache.setClipDragging(true);
    cache.update(original);
    assert(cache.update(final) === settled, "reversed drag missed the previous frame");
    assert(cache.endClipDrag() === settled && cache.isStable && cache.metrics.misses === 1, "reversed drag rebuilt");

    cache.beginClipDrag();
    cache.update(original);
    index.rebuild(source([block(0, 1, 1)]), token(1));
    const fresh = request(index);
    const edited = cache.endClipDrag(fresh);
    equalPixels(edited.pixels, new GroundShadowCache().update(fresh).pixels);
    assert(cache.isStable && cache.metrics.misses === 2, "fresh handle failed to settle");
  });

  run("exact invalidation for revision, project, filters, material, dimensions, ground and display", () => {
    const blocks = [block(1, 0, 1)];
    const index = new ScenePageIndex(source(blocks), token());
    const cache = new GroundShadowCache();
    let frame = cache.update(request(index));
    index.updateToken(token(0, { confirmedRevision: 3, confirmedGeneration: 2, draftRevision: 4, cursor: 2 }));
    assert(cache.update(request(index)) === frame, "metadata revision missed");
    const miss = (next) => {
      const replaced = cache.update(next);
      assert(replaced !== frame && replaced.shadowVersion === frame.shadowVersion + 1, "expected one invalidation");
      assert(cache.update(next) === replaced, "stable request missed");
      frame = replaced;
    };
    index.rebuild(source([block(2, 1, 1)]), token(1));
    miss(request(index));
    const other = new ScenePageIndex(source(blocks), token(1, { projectId: "other" }));
    const input = request(other);
    miss(input);
    miss({ ...input, filterKey: "other-key" });
    miss({ ...input, filterKey: "other-key", filterVersion: input.filterVersion + 1 });
    miss({ ...input, materialVersion: 1 });
    miss({ ...input, canvasWidth: 27, canvasHeight: 13 });
    assert(frame.pixels.length === 27 * 13 * 4, "custom dimensions ignored");
    miss({ ...input, groundY: 1 });
    miss(request(other, { display: { showShadow: false } }));
    assert(frame.pixels.every(value => value === 0), "shadow toggle retained ink");
    miss(request(other, { display: { showGround: false } }));
    miss(input);
    assert(frame.pixels.some(value => value !== 0), "shadow toggle did not restore ink");
    assert(cache.metrics.totalRecalcMs >= cache.metrics.maxRecalcMs &&
      cache.metrics.maxRecalcMs >= cache.metrics.lastRecalcMs, "inconsistent timings");
  });

  run("589,824-block benchmark", () => {
    const side = 192;
    const size = { width: side, height: 16, length: side };
    const large = {
      forEachBlock(visit) {
        const states = ["stone", "granite", "dirt", "bricks", "cobblestone", "andesite", "deepslate"];
        for (let y = 0; y < 16; y++) for (let x = 0; x < side; x++) {
          for (let z = 0; z < side; z++) visit(block(x, y, z, states[(x + y + z) % states.length]));
        }
      },
    };
    const index = new ScenePageIndex(large, token());
    assert(index.handle().blockCount === 589_824, "fixture block count");
    let readbacks = 0, fills = 0;
    const cache = new GroundShadowCache(() => {
      const surface = canvas();
      const context = surface.getContext("2d");
      const getImageData = context.getImageData.bind(context);
      const fillRect = context.fillRect.bind(context);
      context.getImageData = (...args) => { readbacks++; return getImageData(...args); };
      context.fillRect = (...args) => { fills++; return fillRect(...args); };
      return surface;
    });
    const reference = (edited) => legacyShadow(canvas(), {
      size, visible: { size: 589_824, *values() {
        const shape = { transparent: false };
        for (let x = 0; x < side; x++) for (let y = 0; y < 16; y++) {
          for (let z = 0; z < side; z++) {
            if (!edited || x !== 1 || y !== 2 || z !== 3) yield { block: { x, y, z }, shape };
          }
        }
      } },
    });
    const oldStart = performance.now();
    const expectedCold = reference(false);
    const oldCold = performance.now() - oldStart;
    let frame = cache.update(request(index, undefined, { size }));
    const cold = cache.metrics.lastRecalcMs;
    const target = canvas();
    const coldUploadStart = performance.now();
    cache.drawToCanvas(target);
    const coldUpload = performance.now() - coldUploadStart;
    assert(readbacks === 0, "projection/upload triggered a readback");
    const coldFills = fills;
    const coldDiff = comparePixels(frame.pixels, expectedCold);
    assert(frame.pixels === frame.pixels && readbacks === 1, "pixels must lazily read back once");
    const position = { x: 1, y: 2, z: 3 };
    const before = index.handle().blockAt(position.x, position.y, position.z);
    const head = n => ({ cursor: n, latestVersion: n, revision: n, blockRevision: n });
    index.applyPatch({
      kind: "move", from: head(0), to: head(1), parts: [],
      cells: [{ position, before: { state: before.state }, after: { state: "minecraft:glass" } }],
    }, token(1));
    frame = cache.update(request(index, undefined, { size }));
    const recalc = cache.metrics.lastRecalcMs;
    const editFills = fills - coldFills;
    const editUploadStart = performance.now();
    cache.drawToCanvas(target);
    const editUpload = performance.now() - editUploadStart;
    assert(readbacks === 1, "edit projection/upload triggered a readback");
    const oldEditStart = performance.now();
    const expectedEdited = reference(true);
    const oldEdit = performance.now() - oldEditStart;
    const editDiff = comparePixels(frame.pixels, expectedEdited);
    assert(cache.metrics.misses === 2 && cold > 0 && recalc > 0, "invalid timing sample");
    assert(coldFills === 144 * 18 && editFills < 3_000, `fillRect counts ${coldFills}/${editFills}`);
    return `${index.handle().blockCount} blocks, 512×512 Canvas 2D on ${navigator.userAgent}; ` +
      `legacy cold/edit ${oldCold.toFixed(3)}/${oldEdit.toFixed(3)} ms; optimized cold/edit ${cold.toFixed(3)}/${recalc.toFixed(3)} ms; ` +
      `Canvas copies ${coldUpload.toFixed(3)}/${editUpload.toFixed(3)} ms; fillRect ${coldFills}/${editFills}; ` +
      `cold ${JSON.stringify(coldDiff)}; edit ${JSON.stringify(editDiff)}`;
  });
  return result;
}

test("ground shadow behaves like the original Chromium Canvas projection", {
  skip: !chrome && "Set CHROME_PATH to run real Canvas 2D parity and benchmarks",
}, async t => {
  const studioRequire = createRequire(new URL("../../apps/studio/package.json", import.meta.url));
  const { build } = createRequire(studioRequire.resolve("vite/package.json"))("esbuild");
  const bundle = await build({
    stdin: {
      resolveDir: repo, loader: "js",
      contents: `
        import { BuildGeometryOracle } from "./tests/support/build-geometry-oracle.ts";
        import { resolveVoxelShape } from "./apps/studio/src/buildVoxelFaces.ts";
        import { GroundShadowCache } from "./apps/studio/src/groundShadowCache.ts";
        import { ScenePageIndex } from "./packages/core/src/scenePageIndex.ts";
        import { clipKey, filterKey, filterVersion, normalizeFilterSpec } from "./packages/core/src/renderProtocol.ts";
        import { readBlockPreview } from "./packages/mod-resources/src/models.ts";
        ${legacyShadow}
        document.querySelector("pre").textContent = JSON.stringify((${browserCases})());
      `,
    },
    bundle: true, write: false, platform: "browser",
  });
  const scratch = await mkdtemp(join(tmpdir(), "voxel-ground-shadow-"));
  try {
    const page = join(scratch, "index.html");
    await writeFile(join(scratch, "shadow.js"), bundle.outputFiles[0].text);
    await writeFile(page, '<!doctype html><meta charset="utf-8"><pre></pre><script src="shadow.js"></script>');
    const { stdout } = await promisify(execFile)(chrome, [
      "--headless", "--disable-background-networking", "--no-first-run", "--no-sandbox",
      `--user-data-dir=${join(scratch, "chrome")}`, "--dump-dom", pathToFileURL(page).href,
    ], { timeout: 60_000 });
    const raw = stdout.match(/<pre>(.+)<\/pre>/s)?.[1];
    assert.ok(raw, `Chromium did not return test results: ${stdout}`);
    const results = JSON.parse(raw.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
    assert.equal(Object.keys(results).length, 5);
    for (const [name, value] of Object.entries(results)) {
      await t.test(name, child => {
        assert.equal(value.error, undefined, value.error);
        if (value.diagnostic) child.diagnostic(value.diagnostic);
      });
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
