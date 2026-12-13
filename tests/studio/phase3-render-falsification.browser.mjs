import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const studioRequire = createRequire(new URL("../../apps/studio/package.json", import.meta.url));
const { build } = createRequire(studioRequire.resolve("vite/package.json"))("esbuild");
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");

function browserSuite() {
  const size = { width: 40, height: 40, length: 40 };
  const display = { showGround: false, showGrid: false, showShadow: false };
  const revision = { projectId: "falsification", confirmedGeneration: 1, confirmedRevision: 0, draftRevision: 0, blockRevision: 0, cursor: 0 };
  const n = 256;
  const xyz = (x, y, z) => ({ x, y, z });
  const block = (x, y, z, state = "minecraft:stone") => ({ ...xyz(x, y, z), state });
  const box = (minX, minY, minZ, maxX, maxY, maxZ) => ({ minX, minY, minZ, maxX, maxY, maxZ });
  const inside = (b, c) => !c || ["X", "Y", "Z"].every(axis => c["min" + axis] <= b[axis.toLowerCase()] && b[axis.toLowerCase()] <= c["max" + axis]);
  const pose = (eye, target, scale) => ({ eye: xyz(...eye), target: xyz(...target), scale, projection: "orthographic", fov: 36 });
  const top = (x, z, scale = 1) => pose([x, 55, z], [x, 0, z], scale);
  const side = (x, y, sign = 1) => pose([x, y, sign > 0 ? 55 : -15], [x, y, 2], 1);
  const eq = (actual, expected, label) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(label + ": " + JSON.stringify({ actual, expected }));
  };
  const check = (condition, label) => { if (!condition) throw new Error(label); };
  const token = index => ({ ...index.handle().token, filterKey: "", filterVersion: 0, clipKey: "", atlasVersion: 0, materialVersion: 0, shadowVersion: 0 });
  const latestEvents = () => window.__VS_PERF_DATA__.snapshot().events;
  const key = b => b && [b.x, b.y, b.z];
  const hit = b => b && { position: key(b), face: b.face, adjacent: key(b.adjacent) };
  const pixel = (image, x = n / 2, y = n / 2) => Array.from(image.slice((y * n + x) * 4, (y * n + x) * 4 + 4));
  const png = async (pixels, color) => {
    const canvas = new OffscreenCanvas(pixels, pixels);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, pixels, pixels);
    return new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer());
  };
  const modelState = "test:overhang";

  async function model() {
    const elements = [{ from: [0, 0, 0], to: [24, 16, 16], shade: false, faces: {
      up: { texture: "#side" }, north: { texture: "#side" }, south: { texture: "#side" },
      east: { texture: "#side" }, west: { texture: "#side" }, down: { texture: "#side" },
    } }];
    return new Map([[modelState, readBlockPreview({ variants: { "": { model: "test:block/shape" } } }, {
      "assets/test/models/block/shape.json": new TextEncoder().encode(JSON.stringify({ elements, textures: { side: "test:block/side" } })),
      "assets/test/textures/block/side.png": await png(16, "#e23366"),
    }, new Map())]]);
  }

  function renderer(mode, mounted = false) {
    const gpu = document.createElement("canvas");
    // Deny WebGL for this surface only so BuildRenderer selects its own 2D fallback.
    if (mode === "canvas") gpu.getContext = () => null;
    const fallback = document.createElement("canvas");
    if (mounted) {
      gpu.style.width = gpu.style.height = n + "px";
      document.body.append(gpu, fallback);
    }
    const view = new BuildRenderer(gpu, fallback, () => {}, () => {}, mounted ? undefined : { width: n, height: n });
    eq(view.mode, mode, "selected backend");
    return view;
  }

  async function capture(view) {
    const presented = await view.awaitReady(undefined, AbortSignal.timeout(10000));
    check(Object.values(presented.ready).every(Boolean), "incomplete frame");
    return { presented, image: await pngPixels(await view.snapshot()) };
  }

  async function pngPixels(blob) {
    eq(blob.type, "image/png", "snapshot format");
    const bitmap = await createImageBitmap(blob);
    eq([bitmap.width, bitmap.height], [n, n], "PNG dimensions");
    const ctx = new OffscreenCanvas(n, n).getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    return ctx.getImageData(0, 0, n, n).data;
  }

  function comparePixels(actual, expected, tolerance, budget, label) {
    let outside = 0;
    let max = 0;
    for (let at = 0; at < actual.length; at += 4) {
      let distance = 0;
      for (let channel = 0; channel < 4; channel++) distance = Math.max(distance, Math.abs(actual[at + channel] - expected[at + channel]));
      if (distance > tolerance) outside++;
      max = Math.max(max, distance);
    }
    check(outside <= budget, label + ": " + outside + " pixels differ by >" + tolerance + " (max " + max + ")");
    return { outside, max };
  }

  function load(view, blocks, bounds = null, previews) {
    const index = new ScenePageIndex({ forEachBlock: visit => blocks.forEach(visit) }, revision);
    view.setSceneQuery(index.handle(), token(index), { filter: normalizeFilterSpec({ cut: bounds, display }), size, previews });
    return index;
  }

  const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
  const captureSignal = () => AbortSignal.timeout(5000);
  const capturePng = view => view.captureReadback((canvas, token) => {
    check(Object.values(token.ready).every(Boolean), "readback received an incomplete frame");
    return encodeCanvasPng(canvas);
  }, captureSignal());

  function withDetachedCapture(mode, run) {
    const getContext = HTMLCanvasElement.prototype.getContext;
    if (mode === "canvas") {
      HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        return type === "webgl2" ? null : getContext.call(this, type, ...args);
      };
    }
    try { return withCaptureRenderer({ width: n, height: n }, captureSignal(), run); }
    finally { HTMLCanvasElement.prototype.getContext = getContext; }
  }

  async function rejects(pending, message) {
    try { await pending; }
    catch (error) {
      check(message.test(error.message), "unexpected rejection: " + error.message);
      return;
    }
    throw new Error("expected rejection: " + message);
  }

  async function withHeldFrames(run) {
    const request = window.requestAnimationFrame;
    const cancel = window.cancelAnimationFrame;
    const held = new Map();
    let next = 0;
    window.requestAnimationFrame = callback => {
      held.set(++next, callback);
      return next;
    };
    window.cancelAnimationFrame = id => { held.delete(id); };
    try { return await run(held); }
    finally {
      window.requestAnimationFrame = request;
      window.cancelAnimationFrame = cancel;
    }
  }

  function measureCapture(view) {
    const backend = view.gpu ?? view.canvasRenderer;
    const method = view.gpu ? "render" : "draw";
    const draw = backend[method].bind(backend);
    const advance = view.advanceCapture.bind(view);
    const counts = { draws: 0, tasks: 0 };
    backend[method] = (...args) => { counts.draws++; return draw(...args); };
    view.advanceCapture = () => { counts.tasks++; advance(); };
    return counts;
  }

  function measureCap(view, observe = () => {}) {
    const session = view.scenePhase.capSession;
    check(session, "large cut must start a cap session");
    const step = session.step.bind(session);
    const steps = [];
    session.step = budget => {
      const result = step(budget);
      steps.push(result);
      observe(result);
      return result;
    };
    return steps;
  }

  const largeSize = { width: 128, height: 32, length: 128 };
  const largeFilter = normalizeFilterSpec({ maxLayer: 15, display });
  const largeCamera = top(64.5, 64.5);
  const largeSource = state => ({ forEachBlock: visit => visit(block(64, 15, 64, state)) });
  function installLarge(view, index = new ScenePageIndex(largeSource("minecraft:stone"), revision)) {
    view.setCaptureScene(index.handle(), largeFilter, { size: largeSize });
    view.showPose(largeCamera);
    return index;
  }

  const captureCases = {
    async starvation(mode) {
      return withHeldFrames(async held => {
        const captureDirty = async view => {
          eq(view.mode, mode, "selected capture backend");
          load(view, [block(2, 2, 2, "minecraft:gold_block")]);
          view.showPose(top(2.5, 2.5));
          view.setSelected(xyz(2, 2, 2));
          check(view.sceneNeedsDraw && held.has(view.frame), "dirty scene must have a held display callback");
          const counts = measureCapture(view);
          const image = await pngPixels(await capturePng(view));
          check(pixel(image)[0] > pixel(image)[2] + 50, "capture must contain the gold block");
          eq(counts, { draws: 1, tasks: 1 }, "task-driven capture work");
          return { image, counts: { ...counts } };
        };
        const detached = await withDetachedCapture(mode, captureDirty);
        eq(held.size, 0, "detached capture releases its pending display frame");
        const view = renderer(mode, true);
        try {
          const mounted = await captureDirty(view);
          comparePixels(mounted.image, detached.image, 0, 0, "mounted and detached captures");
          const frame = held.get(view.frame);
          check(frame, "mounted display callback remains scheduled");
          held.delete(view.frame);
          frame(performance.now());
          const displayed = await pngPixels(await encodeCanvasPng(mode === "webgl" ? view.webglCanvas : view.fallbackCanvas));
          check(displayed.some((value, i) => value !== mounted.image[i]), "mounted display draws selection omitted from capture");
          return { detached: detached.counts, mounted: mounted.counts };
        } finally { view.dispose(); }
      });
    },
    async texture(mode) {
      const previews = await model();
      return withHeldFrames(async () => {
        const view = renderer(mode);
        const decode = window.createImageBitmap;
        const gate = Promise.withResolvers();
        window.createImageBitmap = (...args) => gate.promise.then(() => decode(...args));
        try {
          load(view, [block(1, 1, 1, modelState)], null, previews);
          view.showPose(top(2.25, 1.5, 0.5));
          check([...view.textures.pendingLogicalTileIds].some(id => view.sceneTiles.has(id)), "a used tile must be pending");
          const counts = measureCapture(view);
          const cancel = new AbortController();
          const first = capturePng(view);
          const second = capturePng(view);
          const aborted = rejects(view.captureReadback(encodeCanvasPng, cancel.signal), /cancel one reader/);
          await tick(50);
          const pending = { ...counts };
          eq(pending, { draws: 0, tasks: 1 }, "pending texture goes idle");
          eq(view.captureQueue.task, undefined, "no outstanding capture timer");
          cancel.abort(new Error("cancel one reader"));
          await aborted;
          gate.resolve();
          const images = await Promise.all([first, second].map(async capture => pngPixels(await capture)));
          const exact = comparePixels(images[0], images[1], 0, 0, "coalesced readbacks");
          eq(pixel(images[0]), [226, 51, 102, 255], "decoded texture pixel");
          eq(counts, { draws: 1, tasks: 2 }, "resource completion wakes one shared draw");
          return { pending, completed: counts, exact };
        } finally {
          window.createImageBitmap = decode;
          gate.resolve();
          view.dispose();
        }
      });
    },
    async cap(mode) {
      const foreground = renderer(mode, true);
      let reference;
      let foregroundCounts;
      try {
        installLarge(foreground);
        const steps = measureCap(foreground);
        const counts = measureCapture(foreground);
        reference = (await capture(foreground)).image;
        foregroundCounts = { steps: steps.length, draws: counts.draws };
      } finally { foreground.dispose(); }

      // Allow real animation frames throughout the detached capture.
      const view = renderer(mode);
      try {
        installLarge(view);
        let yielded = false;
        const steps = measureCap(view, () => {
          if (steps.length === 1) setTimeout(() => { yielded = true; }, 0);
          else check(yielded, "capture must yield between cap steps");
        });
        const counts = measureCapture(view);
        const image = await pngPixels(await capturePng(view));
        const cells = steps.reduce((sum, step) => sum + step.processedCells, 0);
        const maxCells = Math.max(...steps.map(step => step.processedCells));
        eq(cells, 128 * 128, "exactly one cap plane scanned");
        check(maxCells <= 256 && steps.length >= 64 && steps.at(-1).done, "bounded cap steps");
        eq(counts, { draws: 1, tasks: steps.length }, "detached capture draws only the deliverable frame");
        const exact = comparePixels(image, reference, 0, 0, "detached and foreground pixels");
        return { steps: steps.length, maxCells, cells, ...counts, foreground: foregroundCounts, exact };
      } finally { view.dispose(); }
    },
    async readiness(mode) {
      return withHeldFrames(async () => {
        const view = renderer(mode, true);
        try {
          let publishShadow;
          view.setShadowController({ update: request => { publishShadow = request.publish; } });
          const index = new ScenePageIndex(largeSource("minecraft:stone"), revision);
          const filter = normalizeFilterSpec({ display: { showGrid: false } });
          const setReadiness = (templatesReady, materialReady) =>
            view.setCaptureScene(index.handle(), filter, { size: largeSize, templatesReady, materialReady });
          setReadiness(false, false);
          view.showPose(largeCamera);
          const counts = measureCapture(view);
          const pending = view.captureReadback((canvas, token) => ({ png: encodeCanvasPng(canvas), token }), captureSignal());
          await tick();
          eq(counts, { draws: 0, tasks: 1 }, "capture waits for templates");
          setReadiness(true, false);
          await tick();
          eq(counts, { draws: 0, tasks: 2 }, "capture waits for material");
          setReadiness(true, true);
          await tick();
          eq(counts, { draws: 0, tasks: 3 }, "capture waits for shadow");
          check(publishShadow({ version: 3, ready: true }), "current shadow publication accepted");
          const { png, token } = await pending;
          await pngPixels(await png);
          eq(token.ready, { geometry: true, clip: true, material: true, shadow: true }, "only a fully ready frame reaches readback");
          eq(token.shadowVersion, 3, "latest shadow captured");
          eq(counts, { draws: 1, tasks: 4 }, "one draw after all resources settle");
          return counts;
        } finally { view.dispose(); }
      });
    },
    async mixedWaiters(mode) {
      const results = [];
      for (const ordinaryFirst of [true, false]) {
        const view = renderer(mode);
        try {
          const index = new ScenePageIndex(largeSource("minecraft:gold_block"), revision);
          const filter = normalizeFilterSpec({ display });
          const setMaterialReady = materialReady => view.setCaptureScene(index.handle(), filter, { size: largeSize, materialReady });
          setMaterialReady(false);
          view.showPose(largeCamera);
          const counts = measureCapture(view);
          const waitForGeometry = () => view.awaitReady({ geometry: true }, captureSignal());
          const first = ordinaryFirst ? waitForGeometry() : capturePng(view);
          const second = ordinaryFirst ? capturePng(view) : waitForGeometry();
          const [geometry, capture] = ordinaryFirst ? [first, second] : [second, first];
          const partial = await Promise.race([geometry, capture.then(() => { throw new Error("capture resolved before material release"); })]);
          eq(partial.ready, { geometry: true, clip: true, material: false, shadow: true }, "partial display before material release");
          check(view.captureQueue.waiting, "capture stays queued for material");
          const partialDraws = counts.draws;
          eq(partialDraws, 1, "ordinary waiter draws the partial frame");
          setMaterialReady(true);
          const image = await pngPixels(await capture);
          check(pixel(image)[0] > pixel(image)[2] + 50, "full capture after material release contains the gold block");
          eq(counts.draws, 2, "ordinary display and final capture each draw once");
          results.push({ ordinaryFirst, partialDraws, totalDraws: counts.draws });
        } finally { view.dispose(); }
      }
      return results;
    },
    async stale(mode) {
      return withHeldFrames(async () => {
        const results = [];
        for (const mounted of [false, true]) {
          const view = renderer(mode, mounted);
          try {
            const index = installLarge(view);
            const firstStep = Promise.withResolvers();
            const steps = measureCap(view, step => {
              check(!step.done, "first cap step must be incomplete");
              index.rebuild(largeSource("minecraft:gold_block"), { ...revision, blockRevision: 1 });
              firstStep.resolve();
            });
            const counts = measureCapture(view);
            const ordinary = mounted ? null : view.awaitReady(undefined, captureSignal()).then(token => ({ token }), error => ({ error }));
            const pending = capturePng(view);
            const stale = mounted ? null : rejects(pending, /Stale scene query handle or page/);
            await Promise.race([firstStep.promise, pending]);
            await tick();
            if (stale) await stale;
            const cancelled = { ...counts };
            eq([steps.length, cancelled.draws, view.scenePhase.capSession], [1, 0, undefined], "stale cap stops before drawing");
            eq(view.captureQueue.waiting, mounted, "only mounted readers wait for a replacement");
            eq(view.captureQueue.task, undefined, "stale cap leaves no capture task");
            if (ordinary) eq(view.readyWaiters.size, 1, "stale capture leaves the ordinary waiter pending");
            installLarge(view, index);
            const image = await pngPixels(await (mounted ? pending : capturePng(view)));
            eq(view.presentedToken.blockRevision, 1, "replacement scene revision presented");
            check(pixel(image)[0] > pixel(image)[2] + 50, "replacement pixels contain the gold block");
            if (ordinary) {
              const { token, error } = await ordinary;
              if (error) throw error;
              eq(token.blockRevision, 1, "ordinary waiter survives a concurrent stale capture");
              eq(view.frame, 0, "final capture satisfies the ordinary waiter and cancels its redundant display callback");
            }
            results.push({ mounted, cancelled, recovered: { ...counts } });
          } finally { view.dispose(); }
        }
        return results;
      });
    },
    async ordinaryStale(mode) {
      const view = renderer(mode);
      try {
        const index = installLarge(view);
        const steps = measureCap(view);
        const counts = measureCapture(view);
        const ordinary = view.awaitReady(undefined, captureSignal()).then(token => ({ token }), error => ({ error }));
        view.renderNow();
        eq([steps.length, steps[0].done, view.presentedToken.ready.clip], [1, false, false], "first ordinary draw has an incomplete cap");
        index.rebuild(largeSource("minecraft:gold_block"), { ...revision, blockRevision: 1 });
        view.renderNow();
        eq([steps.length, view.scenePhase.capSession], [1, undefined], "ordinary draw cancels stale cap before stepping");
        eq(view.readyWaiters.size, 1, "stale borrow leaves ordinary readiness pending");
        const drawsBeforeReplacement = counts.draws;
        installLarge(view, index);
        const { token, error } = await ordinary;
        if (error) throw error;
        eq(token.blockRevision, 1, "original ordinary waiter settles on the replacement revision");
        check(Object.values(token.ready).every(Boolean), "replacement frame is fully ready");
        eq(counts.tasks, 0, "ordinary readiness runs without explicit capture tasks");
        return { drawsBeforeReplacement, captureTasks: counts.tasks, replacementRevision: token.blockRevision };
      } finally { view.dispose(); }
    },
    async cancellation(mode) {
      return withHeldFrames(async held => {
        for (const cause of ["abort", "dispose", "failure"]) {
          const view = renderer(mode);
          const stop = new AbortController();
          try {
            const counts = measureCapture(view);
            if (cause === "failure") {
              load(view, [block(2, 2, 2)]);
              view.drawFrame = () => { throw new Error("raster failed"); };
            } else {
              installLarge(view);
              measureCap(view, () => {
                if (cause === "abort") stop.abort(new Error("cancel large capture"));
                else view.dispose();
              });
            }
            const expected = { abort: /cancel large capture/, dispose: /renderer is disposed/, failure: /raster failed/ };
            const signal = AbortSignal.any([stop.signal, captureSignal()]);
            await rejects(view.captureReadback(() => { throw new Error("readback must never run"); }, signal), expected[cause]);
            await tick();
            eq(counts, { draws: 0, tasks: 1 }, cause + " stops capture work");
            eq([view.captureQueue.waiting, view.captureQueue.task, held.size], [false, undefined, 0], cause + " clears capture scheduling");
          } finally { view.dispose(); }
        }
      });
    },
  };

  function edit(view, index, position, before, after, expected) {
    const current = index.handle().token;
    const from = { cursor: current.cursor, latestVersion: 2, revision: current.draftRevision, blockRevision: current.blockRevision };
    const to = { cursor: from.cursor + 1, latestVersion: 2, revision: from.revision + 1, blockRevision: from.blockRevision + 1 };
    const beforeEvents = latestEvents().length;
    const { effects } = index.applyPatch({ kind: "move", from, to, cells: [{ position, before, after }], parts: [] },
      { ...current, cursor: to.cursor, draftRevision: to.revision, blockRevision: to.blockRevision });
    view.applyScenePatch(index.handle(), effects, token(index));
    const pages = latestEvents().slice(beforeEvents).filter(e => e.name === "chunkMeshBuild").map(e => e.chunkKey).sort();
    eq(pages, expected, "rebuilt pages");
    return pages;
  }

  function appendFaces(target, array, owners, bounds) {
    for (let at = 0; at < array.length; at += 12) {
      if (owners && !inside(xyz(owners[at], owners[at + 1], owners[at + 2]), bounds)) continue;
      // Keep winding and face multiplicity, independent of mesh/page iteration order.
      target.push(Array.from(array.subarray(at, at + 12)).map(v => Math.round(v * 1e5) / 1e5).join(","));
    }
  }

  function topology(view, oracle, bounds) {
    const actual = [];
    const expected = [];
    const phase = view.scenePhase;
    const meshes = [...phase.pages.values()].map(page => page.result);
    if (phase.cap) meshes.push(phase.cap);
    for (const mesh of meshes) for (const bucket of [mesh.opaque, mesh.transparent]) appendFaces(actual, bucket.positions, bucket.ownerCoords, bounds);
    for (const mesh of oracle.meshes) appendFaces(expected, mesh.getAttribute("position").array);
    actual.sort();
    expected.sort();
    eq(actual.length, expected.length, "visible quad count");
    const mismatch = actual.findIndex((face, index) => face !== expected[index]);
    check(mismatch < 0, "face multiset differs at " + mismatch + ": " + actual[mismatch] + " vs " + expected[mismatch]);
    return actual.length;
  }

  const frozenImage = encoded => pngPixels(new Blob([Uint8Array.from(atob(encoded), char => char.charCodeAt(0))], { type: "image/png" }));

  function sceneOracle(view, frames) {
    let geometry;
    return {
      async frame(blocks, bounds, previews) {
        check(frames.length > 0, "missing frozen reference PNG");
        geometry?.dispose();
        geometry = new BuildGeometryOracle(size, blocks.filter(block => inside(block, bounds)), { previews });
        return frozenImage(frames.shift());
      },
      get meshes() { return geometry.meshes; },
      pick(x, y) {
        const ray = view.screenRay(x, y, n, n, view.camera);
        return geometry.pick(ray, 0);
      },
      dispose() { geometry?.dispose(); },
    };
  }

  async function compare(view, oracle, blocks, camera, bounds, previews) {
    view.showPose(camera);
    const { image } = await capture(view);
    const reference = await oracle.frame(blocks, bounds, previews);
    const faces = topology(view, oracle, bounds);
    // Canvas can composite shared antialiased polygon borders in a different order.
    const raster = view.mode === "canvas"
      ? comparePixels(image, reference, 3, 256, "Canvas edge compositing")
      : comparePixels(image, reference, 3, 0, "paged and reference PNGs");
    check(raster.max <= 20, "Canvas edge delta exceeds 20 levels");
    return { faces, ...raster };
  }

  const cases = {
    async interior(view, oracle) {
      const blocks = [block(4, 4, 4), block(5, 4, 4), block(18, 4, 4)];
      const index = load(view, blocks);
      const camera = top(4.75, 4.5, 1.75);
      const before = await compare(view, oracle, blocks, camera);
      const replacement = block(4, 4, 4, "minecraft:gold_block");
      const rebuilt = edit(view, index, replacement, { state: blocks[0].state }, { state: replacement.state }, ["0,0,0"]);
      return { rebuilt, before, after: await compare(view, oracle, [replacement, ...blocks.slice(1)], camera) };
    },
    async corner(view, oracle) {
      const center = block(15, 15, 15);
      const neighbors = [block(16, 15, 15), block(15, 16, 15), block(15, 15, 16), block(14, 14, 14)];
      const blocks = [center, ...neighbors];
      const index = load(view, blocks);
      const iso = pose([20, 23, 21], [15.75, 15.75, 15.75], 2.5);
      const before = await compare(view, oracle, blocks, iso);
      const pages = ["0,0,0", "0,0,1", "0,1,0", "1,0,0"];
      const replacement = block(15, 15, 15, "minecraft:gold_block");
      const editedPages = edit(view, index, center, { state: center.state }, { state: replacement.state }, pages);
      const edited = await compare(view, oracle, [replacement, ...neighbors], iso);
      const removedPages = edit(view, index, center, { state: replacement.state }, undefined, pages);
      const after = await compare(view, oracle, neighbors, iso);
      for (const [axis, neighbor] of neighbors.slice(0, 3).entries()) {
        const target = key(neighbor).map(v => v + 0.5);
        const eye = [...target];
        eye[axis] -= 0.9;
        const camera = pose(eye, target, 0.6);
        await compare(view, oracle, neighbors, camera);
        eq(hit(view.pick(n / 2, n / 2)), hit(oracle.pick(n / 2, n / 2)), "newly exposed neighbor " + axis);
        eq(key(view.pick(n / 2, n / 2)), key(neighbor), "exposed neighbor owner");
        eq(view.pick(n / 2, n / 2)?.face, { axis, sign: -1, plane: 0 }, "exposed neighbor face");
      }
      return { editedPages, removedPages, before, edited, after };
    },
    async checkerboard(view, oracle) {
      const blocks = [];
      for (let y = 12; y < 20; y++) for (let z = 0; z < 24; z++) for (let x = 0; x < 24; x++) {
        if ((x + y + z) % 2 === 0) blocks.push(block(x, y, z));
      }
      const index = load(view, blocks);
      const camera = top(12, 12, 13);
      const whole = await compare(view, oracle, blocks, camera);
      eq(whole.faces, blocks.length * 6, "full exposed faces");
      const bounds = box(3, 13, 5, 20, 17, 18);
      view.setClipBounds(bounds, token(index));
      const cut = await compare(view, oracle, blocks, camera, bounds);
      eq(cut.faces, blocks.filter(b => inside(b, bounds)).length * 6, "clipped exposed faces");
      return { whole, cut };
    },
    async "shell-room"(view, oracle) {
      const blocks = [];
      for (let y = 5; y <= 14; y++) for (let z = 8; z <= 21; z++) for (let x = 8; x <= 21; x++) {
        if (y <= 6 || y >= 13 || x <= 9 || x >= 20 || z <= 9 || z >= 20) blocks.push(block(x, y, z, "minecraft:stone_bricks"));
      }
      const index = load(view, blocks);
      const bounds = box(9, 5, 8, 21, 13, 21);
      const camera = top(15.5, 15.5, 8);
      const whole = await compare(view, oracle, blocks, camera);
      view.setClipBounds(bounds, token(index));
      const cut = await compare(view, oracle, blocks, camera, bounds);
      const caps = view.scenePhase.cap.opaque.indices.length / 6;
      // Roof is 13 × 14 and the cut face of the west wall is 14 × 9.
      eq(caps, 308, "roof and west wall cap faces");
      eq(key(view.pick(n / 2, n / 2)), [15, 13, 15], "roof cap owner");
      eq(hit(view.pick(n / 2, n / 2)), hit(oracle.pick(n / 2, n / 2)), "roof cap face");
      const west = await compare(view, oracle, blocks, pose([0, 10.5, 15.5], [15, 10.5, 15.5], 8), bounds);
      eq(key(view.pick(n / 2, n / 2)), [9, 10, 15], "west cap owner");
      eq(hit(view.pick(n / 2, n / 2)), hit(oracle.pick(n / 2, n / 2)), "west cap face");
      return { whole, cut, west, caps };
    },
    async owner(view, oracle) {
      const blocks = [block(1, 1, 1, modelState)];
      const previews = await model();
      const index = load(view, blocks, null, previews);
      const camera = top(2.25, 1.5, 0.5);
      const baseline = await compare(view, oracle, blocks, camera, null, previews);
      const keep = box(1, 1, 1, 1, 1, 1);
      view.setClipBounds(keep, token(index));
      const retained = await compare(view, oracle, blocks, camera, keep, previews);
      const picked = view.pick(n / 2, n / 2);
      eq(key(picked), [1, 1, 1], "protruding owner");
      eq(hit(picked), hit(oracle.pick(n / 2, n / 2)), "protruding face");
      const exclude = box(2, 1, 1, 2, 1, 1);
      view.setClipBounds(exclude, token(index));
      const excluded = await compare(view, oracle, blocks, camera, exclude, previews);
      eq(view.pick(n / 2, n / 2), null, "excluded protrusion");
      return { baseline, retained, excluded, picked: hit(picked) };
    },
    async transparency(view) {
      const captureBlocks = async (blocks, sign) => {
        load(view, blocks);
        view.showPose(side(2.5, 2.5, sign));
        return (await capture(view)).image;
      };
      const opaque = block(2, 2, 2, "minecraft:gold_block");
      const bare = await captureBlocks([opaque], 1);
      const compareCenter = (actual, expected, label) => {
        for (let y = 80; y < 176; y++) for (let x = 80; x < 176; x++) {
          eq(pixel(actual, x, y), pixel(expected, x, y), label + " at " + x + "," + y);
        }
      };
      const results = [];
      for (const state of ["minecraft:red_stained_glass", "minecraft:water", "minecraft:oak_leaves"]) {
        const behind = await captureBlocks([opaque, block(2, 2, 1, state)], 1);
        compareCenter(behind, bare, state + " behind opaque");
        const frontBlock = block(2, 2, 3, state);
        const front = await captureBlocks([frontBlock, opaque], 1);
        const single = await captureBlocks([frontBlock], 1);
        const bg = await captureBlocks([], 1);
        let changed = 0;
        let holes = 0;
        for (let y = 80; y < 176; y++) for (let x = 80; x < 176; x++) {
          const rendered = pixel(front, x, y);
          const opaquePixel = pixel(bare, x, y);
          const frontPixel = pixel(single, x, y);
          const bgPixel = pixel(bg, x, y);
          const same = (a, b) => a.every((v, i) => v === b[i]);
          if (!same(rendered, opaquePixel)) changed++;
          if (same(frontPixel, bgPixel)) {
            eq(rendered, opaquePixel, state + " transparent texel");
            holes++;
          }
          if (state.includes("glass")) {
            // Central stained-glass texels use alpha 102, with a few glint texels at 235.
            const expected = [102, 235].map(a => frontPixel.map((v, i) => v + (opaquePixel[i] - bgPixel[i]) * (1 - a / 255)));
            check(expected.some(rgba => rgba.every((v, i) => Math.abs(v - rendered[i]) <= 3)), "stained-glass blend at " + x + "," + y);
          } else if (!same(frontPixel, bgPixel)) {
            eq(rendered, frontPixel, state + " fully opaque texel");
          }
        }
        check(changed > 0, state + " in front must alter pixels");
        if (state.includes("leaves")) check(holes > 0, "leaf cutouts reveal backing block");
        results.push({ state, changed, holes });
      }
      // View from negative Z so the glass is in front of water in the same 16³ page.
      // The separated layers have independent faces and an opaque backing block.
      const backing = block(2, 2, 7, "minecraft:gold_block");
      const water = block(2, 2, 5, "minecraft:water");
      const glass = block(2, 2, 3, "minecraft:red_stained_glass");
      const stack = await captureBlocks([glass, water, backing], -1);
      const rear = await captureBlocks([water, backing], -1);
      const single = await captureBlocks([glass], -1);
      const bg = await captureBlocks([], -1);
      let wrong = 0;
      for (let y = 80; y < 176; y++) for (let x = 80; x < 176; x++) {
        const rendered = pixel(stack, x, y);
        const glassPixel = pixel(single, x, y);
        const rearPixel = pixel(rear, x, y);
        const bgPixel = pixel(bg, x, y);
        const expected = [102, 235].map(a => glassPixel.map((v, i) => v + (rearPixel[i] - bgPixel[i]) * (1 - a / 255)));
        if (!expected.some(rgba => rgba.every((v, i) => Math.abs(v - rendered[i]) <= 3))) wrong++;
      }
      check(wrong === 0, "glass over water over opaque: wrong depth blend in " + wrong + "/9216 central pixels, " +
        JSON.stringify({ center: pixel(stack), withoutGlass: pixel(rear) }));
      return { layers: results, stackedWrong: wrong };
    },
    async atlas(view) {
      for (let i = 0; i < 32; i++) view.textures.resolveLogicalTile({ kind: "procedural", id: "test:prefill_" + i, variant: "side" });
      const index = load(view, [block(2, 1, 2, "minecraft:gold_block"), block(3, 1, 2, "minecraft:oak_planks")]);
      // Align source texels to the raster: each standard texel spans exactly four screen pixels.
      view.showPose(top(3, 2.5, 2));
      const baseline = await capture(view);
      const before = latestEvents().length;
      const initial = view.textures.atlasLayout;
      const page = view.scenePhase.pages.get("0,0,0");
      const ids = [...new Set(page.result.opaque.tileIds)];
      for (let i = 0; i < initial.capacity; i++) view.textures.resolveLogicalTile({ kind: "procedural", id: "test:tile_" + i, variant: "side" });
      view.renderNow();
      const expanded = await capture(view);
      const columns = view.textures.atlasLayout.textureWidth / initial.slotSize;
      eq(columns, initial.textureWidth / initial.slotSize * 2, "doubled atlas columns");
      check(ids.some(id => initial.slots[id].y !== view.textures.atlasLayout.slots[id].y), "a visible tile moved to a different row");
      comparePixels(expanded.image, baseline.image, 0, 0, "relocated tiles");
      const tile = view.textures.resolveLogicalTile({ kind: "model", id: "test:hd", variant: "side", tint: 0xffffff,
        texture: await png(32, "#a324df") });
      await view.texturesReady();
      view.renderNow();
      const hd = await capture(view);
      const layout = view.textures.atlasLayout;
      eq(layout.slotSize, 34, "HD slot including padding");
      check(hd.presented.atlasVersion > expanded.presented.atlasVersion && expanded.presented.atlasVersion > baseline.presented.atlasVersion,
        "each atlas update was presented");
      const { x, y, width } = layout.slots[tile];
      eq(width, 32, "HD tile width");
      eq(Array.from(view.textures.atlasCanvas.getContext("2d").getImageData(x + 16, y + 16, 1, 1).data), [163, 36, 223, 255], "decoded HD texel");
      comparePixels(hd.image, baseline.image, 0, 0, "HD resize retains visible tiles");
      const events = latestEvents().slice(before);
      const builds = events.filter(e => e.name === "chunkMeshBuild").length;
      const uploads = events.filter(e => e.name === "chunkMeshUpload").length;
      eq([builds, uploads], [0, 0], "base meshes during atlas relocation");
      return { columns, slotSize: layout.slotSize, builds, uploads, revision: index.handle().token.blockRevision };
    },
    async "rapid-clip"(view, oracle) {
      const previews = await model();
      const blocks = [block(1, 1, 1, modelState), block(3, 1, 1, "minecraft:gold_block"),
        block(3, 2, 1, "minecraft:stone_bricks")];
      const camera = top(2.75, 1.5, 2);
      const a = box(1, 1, 1, 3, 1, 1);
      const b = box(3, 1, 1, 3, 2, 1);
      const index = load(view, blocks, a, previews);
      view.showPose(camera);
      const points = [[96, 128], [176, 128], [32, 128]];
      const picks = () => points.map(([x, y]) => hit(view.pick(x, y)));
      const reference = async bounds => {
        const image = await oracle.frame(blocks, bounds, previews);
        return { image, picks: points.map(([x, y]) => {
          const picked = oracle.pick(x, y);
          return picked?.face ? hit(picked) : null;
        }) };
      };
      const first = await capture(view);
      const expectedA = await reference(a);
      const picksA = picks();
      eq(picksA, expectedA.picks, "A picks and cap face");
      eq(picksA[0]?.position, [1, 1, 1], "A overhang");
      eq(picksA[1]?.position, [3, 1, 1], "A cap");
      view.setClipBounds(b, token(index));
      eq(picks(), picksA, "pick before B draw still uses A");
      const middle = await capture(view);
      const expectedB = await reference(b);
      const picksB = picks();
      eq(picksB, expectedB.picks, "B picks");
      eq(picksB[0], null, "B removes overhang");
      eq(picksB[1]?.position, [3, 2, 1], "B roof");
      comparePixels(first.image, expectedA.image, 3, 0, "A pixels against reference");
      comparePixels(middle.image, expectedB.image, 3, 0, "B pixels against reference");
      for (const [x, y] of points) {
        eq(pixel(first.image, x, y), pixel(expectedA.image, x, y), "A pixel at pick");
        eq(pixel(middle.image, x, y), pixel(expectedB.image, x, y), "B pixel at pick");
        check(pixel(first.image, x, y).some((channel, at) => channel !== pixel(middle.image, x, y)[at]), "pick changed without a pixel change");
      }
      view.setClipBounds(a, token(index));
      view.setClipBounds(b, token(index));
      const pending = view.awaitReady(undefined, AbortSignal.timeout(10000));
      view.setClipBounds(a, token(index));
      const ready = await pending;
      const last = await capture(view);
      eq([ready.clipKey, last.presented.clipKey], [first.presented.clipKey, first.presented.clipKey], "settled final A token");
      eq(picks(), picksA, "final A picks");
      return { exact: comparePixels(last.image, first.image, 0, 0, "final A equals initial A"), picksA, picksB };
    },
  };
  window.runFalsification = async (name, mode, frames) => {
    const view = renderer(mode);
    const oracle = sceneOracle(view, frames);
    try {
      const result = await cases[name](view, oracle);
      eq(frames.length, 0, "all frozen references compared");
      return result;
    } finally {
      view.dispose();
      oracle.dispose();
    }
  };

  window.runTaskCapture = (name, mode) => captureCases[name](mode);

  window.runFinalReadbackLoss = () => withHeldFrames(async () => {
    const view = renderer("webgl");
    try {
      load(view, [block(2, 2, 2, "minecraft:gold_block")]);
      view.showPose(top(2.5, 2.5));
      const context = view.webglCanvas.getContext("webgl2");
      const loss = context.getExtension("WEBGL_lose_context");
      check(loss, "missing native context-loss extension");
      const lost = new Promise(resolve => view.webglCanvas.addEventListener("webglcontextlost", resolve, { once: true }));
      const readFrame = view.readFrame.bind(view);
      view.readFrame = (canvas, ...args) => {
        eq(canvas === view.webglCanvas, true, "final WebGL frame was drawn");
        view.readFrame = readFrame;
        loss.loseContext();
        check(context.isContextLost(), "loss must be visible synchronously at readback");
        return readFrame(canvas, ...args);
      };
      await rejects(view.captureReadback(() => { throw new Error("lost frame reached encoder"); }, captureSignal()), /no readable capture frame/);
      eq(view.renderNow(false), null, "overlay-free render cannot return a lost drawing buffer");
      await rejects(view.snapshot(), /当前视图无法生成快照/);
      await lost;
      eq(view.mode, "canvas", "earlier context loss leaves Canvas available for capture");
      const image = await pngPixels(await capturePng(view));
      check(pixel(image)[0] > pixel(image)[2] + 50, "fallback capture must contain the gold block");
    } finally { view.dispose(); }
  });

  window.runContextLoss = async ([, retained, excluded]) => {
    const view = renderer("webgl");
    try {
      const previews = await model();
      const index = load(view, [block(1, 1, 1, modelState)], box(1, 1, 1, 1, 1, 1), previews);
      view.showPose(top(2.25, 1.5, 0.5));
      const initial = await capture(view);
      const context = view.webglCanvas.getContext("webgl2");
      const loss = context.getExtension("WEBGL_lose_context");
      check(loss, "missing native context-loss extension");
      const contextEvent = event => new Promise((resolve, reject) => {
        const signal = AbortSignal.timeout(10000);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        view.webglCanvas.addEventListener(event, resolve, { once: true, signal });
      });
      const lost = contextEvent("webglcontextlost");
      loss.loseContext();
      await lost;
      eq(view.mode, "canvas", "Canvas after native WebGL context loss");
      const fallback = await capture(view);
      eq(fallback.presented.clipKey, initial.presented.clipKey, "retained clip across context loss");
      comparePixels(fallback.image, await frozenImage(retained), 3, 0, "fallback retained-owner PNG");
      eq(key(view.pick(n / 2, n / 2)), [1, 1, 1], "fallback protruding owner");
      view.setClipBounds(box(2, 1, 1, 2, 1, 1), token(index));
      const clipped = await capture(view);
      comparePixels(clipped.image, await frozenImage(excluded), 3, 0, "fallback excluded-owner PNG");
      eq(view.pick(n / 2, n / 2), null, "fallback clipped pick");

      const restored = contextEvent("webglcontextrestored");
      loss.restoreContext();
      await restored;
      eq(view.mode, "webgl", "WebGL after native context restoration");
      eq((await capture(view)).presented.clipKey, clipped.presented.clipKey, "restored latest clip");
      view.setClipBounds(box(1, 1, 1, 1, 1, 1), token(index));
      comparePixels((await capture(view)).image, initial.image, 0, 0, "restored WebGL retained-owner PNG");
    } finally { view.dispose(); }
  };
}

const bundle = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL("../../", import.meta.url)),
    contents: [
      'import { BuildRenderer, encodeCanvasPng, withCaptureRenderer } from "./apps/studio/src/buildRenderer.ts";',
      'import { BuildGeometryOracle } from "./tests/support/build-geometry-oracle.ts";',
      'import { ScenePageIndex, normalizeFilterSpec } from "./packages/core/src/index.ts";',
      'import { readBlockPreview } from "./packages/mod-resources/src/models.ts";',
      "(" + browserSuite + ")();",
    ].join("\n"),
  },
  define: { "globalThis.__VS_PERF__": "true" },
  bundle: true, write: false, platform: "browser",
});
// These PNGs came from the whole-scene renderer at e824875, captured on Chrome
// 158.0.8127.107 with SwiftShader using the same case inputs, cameras and sizes.
const references = JSON.parse(gunzipSync(readFileSync(new URL("./fixtures/phase3-render-reference.json.gz", import.meta.url))));
const chrome = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test("Phase 3 renderer falsification in headless Chrome", async t => {
  const browser = await chromium.launch({ executablePath: chrome, args: [
    "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
  ] });
  try {
    t.diagnostic("Chrome " + browser.version());
    const withPage = async run => {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
      try {
        await page.addScriptTag({ content: bundle.outputFiles[0].text });
        const result = await run(page);
        assert.deepEqual(errors, []);
        return result;
      } finally { await page.close(); }
    };
    for (const name of ["interior", "corner", "checkerboard", "shell-room", "owner", "transparency", "atlas", "rapid-clip"]) {
      await t.test(name, async testCase => {
        for (const mode of ["webgl", "canvas"]) {
          await testCase.test(mode, async backend => {
            const frames = references[name]?.[mode] ?? [];
            const result = await withPage(page => page.evaluate(({ name, mode, frames }) => window.runFalsification(name, mode, frames), { name, mode, frames }));
            backend.diagnostic(JSON.stringify(result));
          });
        }
      });
    }
    await t.test("native WebGL context loss renders and picks on Canvas, then restores WebGL", () =>
      withPage(page => page.evaluate(frames => window.runContextLoss(frames), references.owner.canvas)));
    for (const name of ["starvation", "texture", "cap", "readiness", "mixedWaiters", "stale", "ordinaryStale", "cancellation"]) {
      await t.test("task capture " + name, async testCase => {
        for (const mode of ["webgl", "canvas"]) {
          await testCase.test(mode, async backend => {
            const result = await withPage(page => page.evaluate(({ name, mode }) => window.runTaskCapture(name, mode), { name, mode }));
            if (result) backend.diagnostic(JSON.stringify(result));
          });
        }
      });
    }
    await t.test("native WebGL context loss immediately before final readback", () =>
      withPage(page => page.evaluate(() => window.runFinalReadbackLoss())));
  } finally { await browser.close(); }
});
