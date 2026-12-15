import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { writeVerifyMarker } from "../verify-marker.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mock } from "node:test";
import { authorizeWorkspace, button, expect, saved, withStudioBrowser } from "./browser-harness.mjs";

function image(result) {
  const png = result.content.find(item => item.type === "image");
  assert.equal(png?.mimeType, "image/png");
  const bytes = Buffer.from(png.data, "base64");
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(bytes.readUInt32BE(16), result.structuredContent.width);
  assert.equal(bytes.readUInt32BE(20), result.structuredContent.height);
  return bytes;
}

async function serveNativeStorage(page, base) {
  const { outputFiles: [nativeStorage] } = await build({ stdin: {
    resolveDir: fileURLToPath(new URL("../../", import.meta.url)),
    contents: 'export { libraryStorage } from "./apps/studio/src/libraryStorage.ts";',
  }, bundle: true, write: false, format: "esm", platform: "browser" });
  await page.route(base + "/test-native-storage.mjs", route => route.fulfill({ contentType: "text/javascript", body: nativeStorage.text }));
  await page.evaluate(async () => {
    const { libraryStorage } = await import("/test-native-storage.mjs");
    const storage = libraryStorage();
    window.__TAURI__ = { core: { invoke: async (name, args) => {
      if (name === "library_get") {
        if (args.creationOpId) return storage.projectCreationReceipt(args.creationOpId);
        if (args.projectHistory) return storage.projectHistory(args);
        return Promise.all(args.keys.map(({ store, id }) => storage.get(store, id)));
      }
      if (name === "library_list") return args.store === "assets" ? storage.listAssets(args.projectId) : storage.listProjects();
      if (name === "library_commit") return storage.commitProject(args.projectCommit, args.projectCreation);
      if (name === "voxel_save_file") return window.testSave(args);
      throw new Error("Unexpected native call " + name);
    } } };
  });
}

await withStudioBrowser(async (browser, base) => {
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await page.goto(base);
  await saved(page);
  const title = await page.locator("h1").first().textContent();
  const { read, call } = await authorizeWorkspace(page, base, title);
  const state = await read("scene_state");
  const capture = (revision = state.revision, download = false) => call("scene_render", { revision: revision, source: "viewport", ...(download && { download, opId: crypto.randomUUID() }) });
  const initial = await capture();
  assert.equal(initial.structuredContent.view.panel, "3d");

  const surface = page.getByRole("region", { name: "三维建筑画布" });
  const rect = await surface.boundingBox();
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await page.mouse.down();
  await page.mouse.move(rect.x + rect.width / 2 + 96, rect.y + rect.height / 2 - 26, { steps: 8 });
  await page.mouse.up();
  const rotated = await capture();
  assert.notDeepEqual(rotated.structuredContent.cameraPose, initial.structuredContent.cameraPose);
  assert.notDeepEqual(image(rotated), image(initial));

  await button(page, "切片").click();
  const top = page.getByRole("slider", { name: "Y 轴剖切上限" });
  await top.focus();
  await top.press("Home");
  const originalAnimation = await page.evaluateHandle(() => window.requestAnimationFrame);
  await page.evaluate(() => { window.requestAnimationFrame = () => 0; });
  await top.press("ArrowRight");
  const clipped = await capture();
  await page.evaluate(original => { window.requestAnimationFrame = original; }, originalAnimation);
  assert.equal(clipped.structuredContent.maxLayer, 1);
  assert.equal(clipped.structuredContent.section.to.y, 1);
  assert.deepEqual(clipped.structuredContent.cameraPose, rotated.structuredContent.cameraPose);
  assert.notDeepEqual(image(clipped), image(rotated));

  await button(page, "分层视图").click();
  await page.getByRole("spinbutton", { name: "建筑层坐标" }).fill("1");
  const plan = page.getByLabel(/^Y=1 方块平面/);
  await expect(plan).toBeVisible();
  await page.evaluate(() => { window.requestAnimationFrame = () => 0; });
  const fromPlan = await capture();
  await page.evaluate(original => { window.requestAnimationFrame = original; }, originalAnimation);
  await originalAnimation.dispose();
  const { cameraPose, pose, section, maxLayer, view } = fromPlan.structuredContent;
  assert.equal(view.panel, "plan");
  assert.equal(view.currentView, true);
  assert.equal(maxLayer, 1);
  assert.equal(section.from.y, 1);
  assert.equal(section.to.y, 1);
  assert.deepEqual(cameraPose, rotated.structuredContent.cameraPose);
  assert.deepEqual(pose, { position: cameraPose.eye, target: cameraPose.target });
  assert.notDeepEqual(image(fromPlan), image(clipped));

  await button(page, "放置").click();
  const cell = { x: 4, y: 1, z: 6 };
  const planRect = await plan.boundingBox();
  const tile = Math.min(38, (planRect.width - 56) / state.size.x, (planRect.height - 56) / state.size.z);
  await page.mouse.click(planRect.x + (planRect.width - state.size.x * tile) / 2 + (cell.x + 0.5) * tile,
    planRect.y + (planRect.height - state.size.z * tile) / 2 + (cell.z + 0.5) * tile);
  await saved(page);
  const edited = await read("scene_state");
  assert.ok(edited.revision > state.revision);
  assert.equal(edited.blockCount, state.blockCount + 1);
  const region = await read("scene_read_blocks", { revision: edited.revision, box: { from: cell, to: cell } });
  assert.equal(region.blocks[0][3], "stone_bricks");
  const latest = await capture(edited.revision);
  assert.notDeepEqual(image(latest), image(fromPlan));
  assert.deepEqual(latest.structuredContent.cameraPose, cameraPose);
  assert.equal(latest.structuredContent.revision, edited.revision);
  await call("scene_render", { revision: state.revision, source: "viewport" }, true);

  await serveNativeStorage(page, base);
  await page.evaluate(async () => {
    window.testSave = args => {
      window.cancelledExport = args;
      return false;
    };
  });
  const cancelled = await capture(edited.revision, true);
  assert.equal(cancelled.structuredContent.downloaded, false);
  assert.equal(cancelled.structuredContent.filename, title + ".png");
  const cancelledExport = await page.evaluate(() => {
    delete window.__TAURI__;
    return window.cancelledExport;
  });
  assert.equal(cancelledExport.kind, "png");
  assert.equal(cancelledExport.suggestedName, title + ".png");
  assert.deepEqual(image(cancelled), Buffer.from(cancelledExport.base64, "base64"));
  assert.deepEqual(image(cancelled), image(latest));

  const [file, downloaded] = await Promise.all([page.waitForEvent("download"), capture(edited.revision, true)]);
  assert.equal(downloaded.structuredContent.downloaded, true);
  assert.equal(downloaded.structuredContent.filename, file.suggestedFilename());
  assert.equal(file.suggestedFilename(), title + ".png");
  assert.deepEqual(await readFile(await file.path()), image(downloaded));
  assert.deepEqual(image(downloaded), image(latest));
  await expect(button(page, "分层视图")).toHaveAttribute("aria-pressed", "true");
  await expect(surface).toHaveCount(0);
  await button(page, "三维视图").click();
  const restored = await capture(edited.revision);
  assert.deepEqual(restored.structuredContent.cameraPose, cameraPose);
  assert.equal(restored.structuredContent.section.from.y, 0);
  assert.equal(restored.structuredContent.section.to.y, 1);
  await read("domain_call", { domain: "construction", action: "set_view", args: { opId: crypto.randomUUID(), guards: { projectId: edited.projectId, revision: edited.revision, contextRevision: edited.contextRevision }, fov: 63 } });
  const zoomed = await capture(edited.revision);
  assert.equal(zoomed.structuredContent.fov, 63);
  assert.deepEqual(zoomed.structuredContent.cameraPose.eye, cameraPose.eye);
  assert.notDeepEqual(image(zoomed), image(restored));

  const fallback = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await fallback.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      return type === "webgl2" || type === "webgl" ? null : getContext.call(this, type, ...args);
    };
  });
  const firstPlan = await fallback.newPage();
  let releaseViewport;
  const allowViewport = new Promise(resolve => { releaseViewport = resolve; });
  await firstPlan.route("**/assets/BuildViewport-*.js", async route => {
    await allowViewport;
    await route.continue();
  });
  await firstPlan.goto(base, { waitUntil: "domcontentloaded" });
  await saved(firstPlan);
  await button(firstPlan, "分层视图").click();
  await firstPlan.getByRole("spinbutton", { name: "建筑层坐标" }).fill("0");
  releaseViewport();
  const firstApi = await authorizeWorkspace(firstPlan, base, title);
  const firstState = await firstApi.read("scene_state");
  await firstPlan.evaluate(() => { window.requestAnimationFrame = () => 0; });
  const first = await firstApi.call("scene_render", { revision: firstState.revision, source: "viewport" });
  assert.equal(first.structuredContent.camera, "perspective");
  assert.equal(first.structuredContent.maxLayer, 0);
  assert.equal(first.structuredContent.view.panel, "plan");
  assert.ok(image(first).length > 1024);
  await expect(firstPlan.getByRole("region", { name: "三维建筑画布" })).toHaveCount(0);
  console.log("Chrome MCP current viewport export passed: dirty 3D and detached Canvas plan during held animation, saved plan edit, save cancellation and byte identity, restored and initialized camera.");
}, { hostedOAuth: true });

function installCaptureProbe(now) {
  const probe = window.captureProbe = {
    now, encoded: [], saves: [], allocated: 0, converted: 0, active: 0, peak: 0,
  };
  const timeout = window.setTimeout.bind(window);
  const clear = window.clearTimeout.bind(window);
  const deadlines = new Map();
  Date.now = () => probe.now;
  window.setTimeout = (fn, ms, ...args) => {
    const id = timeout(fn, ms, ...args);
    if (ms >= 25_000 && ms <= 120_000) deadlines.set(id, { at: probe.now + ms, fn });
    return id;
  };
  window.clearTimeout = id => { deadlines.delete(id); clear(id); };
  probe.advance = now => {
    probe.now = now;
    for (const [id, { at, fn }] of deadlines) {
      if (now < at) continue;
      window.clearTimeout(id);
      fn();
    }
  };

  const getContext = HTMLCanvasElement.prototype.getContext;
  const seen = new WeakSet();
  HTMLCanvasElement.prototype.getContext = function (type, ...args) {
    const context = getContext.call(this, type, ...args);
    if (type !== "webgl2" || !context || this.isConnected || seen.has(context)) return context;
    const extension = context.getExtension("WEBGL_lose_context");
    if (!extension) throw new Error("Missing context-loss instrumentation");
    seen.add(context);
    probe.peak = Math.max(probe.peak, ++probe.active);
    const lose = extension.loseContext.bind(extension);
    extension.loseContext = () => { probe.active--; lose(); };
    return context;
  };

  const encode = HTMLCanvasElement.prototype.toBlob;
  const draw = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (source, ...args) {
    if (source === probe.firstJpeg && this.canvas.width === 320 && this.canvas.height === 240) probe.resampled = true;
    return draw.call(this, source, ...args);
  };
  HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
    if (type !== "image/png" && type !== "image/jpeg") return encode.call(this, callback, type, quality);
    const { width, height } = this;
    probe.encoded.push({ type, width, height });
    const next = probe.encoder;
    probe.encoder = undefined;
    if (type === "image/jpeg" && width === 640) probe.firstJpeg = this;
    return encode.call(this, blob => {
      if (next === "hold") {
        probe.heldCanvas = this;
        probe.releaseEncoder = () => { probe.releaseEncoder = undefined; callback(blob); };
      } else if (next === "fail") callback(null);
      else if (typeof next === "number") {
        const payload = new Blob([blob, new Uint8Array(next - blob.size)], { type });
        payload.arrayBuffer = () => { probe.allocated++; return Blob.prototype.arrayBuffer.call(payload); };
        callback(payload);
      } else callback(blob);
    }, type, quality);
  };
  const toBase64 = Uint8Array.prototype.toBase64;
  Uint8Array.prototype.toBase64 = function (...args) {
    if (this.byteLength >= 24 * 1024 * 1024) probe.converted++;
    return toBase64.apply(this, args);
  };
  window.testSave = ({ suggestedName }) => {
    probe.saves.push({ suggestedName, active: probe.active });
    if (!probe.holdSave) return true;
    return new Promise(resolve => { probe.releaseSave = resolve; });
  };
}

function observedRenderDelivery(page, base, matches) {
  return page.waitForResponse(async response => {
    if (response.url() !== base + "/studio/poll" || response.status() !== 200) return false;
    const { call } = await response.json();
    return call?.name === "scene_render" && matches(call.args);
  }).then(response => response.json());
}

function observedRender(page, base, matches) {
  return observedRenderDelivery(page, base, matches).then(({ call }) => call.id);
}

function probeReady(page, key) {
  return expect.poll(() => page.evaluate(key => typeof window.captureProbe[key], key)).toBe("function");
}

function confirmedHeartbeat(page, base) {
  const until = Date.now() + 35_000;
  return page.waitForResponse(response => response.url() === base + "/studio/poll" && response.status() === 200 &&
    Number(response.headers()["x-voxel-lease-until"]) >= until);
}

async function exerciseRenderLifetime(page, base, api, revision) {
  const { call, read } = api;
  const start = promise => {
    // Keep the primary assertion visible if fixture teardown closes another pending request.
    void promise.catch(() => {});
    return promise;
  };
  const submit = (source, params = {}, isError = false) => start(call("scene_render", { source, revision, ...params }, isError));
  const scene = (params = {}, isError = false) => submit("scene", { view: { width: 640, height: 480 }, ...params }, isError);
  const nextEncoder = value => page.evaluate(value => { window.captureProbe.encoder = value; }, value);
  const releaseEncoder = () => page.evaluate(() => window.captureProbe.releaseEncoder());
  const releaseSave = () => page.evaluate(() => {
    window.captureProbe.holdSave = false;
    window.captureProbe.releaseSave(true);
    window.captureProbe.releaseSave = undefined;
  });
  const advance = async ms => {
    mock.timers.tick(ms);
    await page.evaluate(now => window.captureProbe.advance(Math.max(now, Date.now())), Date.now());
    const renewed = confirmedHeartbeat(page, base);
    // A held poll can acknowledge a heartbeat received before the fixture advanced.
    await Promise.all([renewed, read("scene_state"), read("scene_state")]);
  };
  const advanceCaptureDeadline = async () => {
    for (let step = 0; step < 4; step++) await advance(30_000);
  };
  const posts = new Set();
  page.on("request", request => {
    if (request.url() === base + "/studio/result") posts.add(request.headers()["x-voxel-call"]);
  });

  await nextEncoder("hold");
  const order = [];
  const first = start(scene().then(value => { order.push("first"); return value; }));
  await probeReady(page, "releaseEncoder");
  const queuedDirection = observedRender(page, base, args => args.source === "direction");
  const second = start(call("scene_render", { source: "direction", direction: "isometric" }, true));
  const secondId = await queuedDirection;
  const queuedViewport = observedRender(page, base, args => args.source === "viewport");
  const third = start(submit("viewport").then(value => { order.push("third"); return value; }));
  await queuedViewport;
  await advance(25_000);
  assert.equal((await second).structuredContent.error.code, "studio_timeout");
  assert.equal(posts.has(secondId), false);
  assert.deepEqual(order, []);
  assert.deepEqual(await page.evaluate(() => window.captureProbe.encoded.map(entry => entry.type)), ["image/png"]);
  await releaseEncoder();
  image(await first);
  image(await third);
  assert.deepEqual(order, ["first", "third"]);
  assert.deepEqual(await page.evaluate(() => [window.captureProbe.active, window.captureProbe.peak]), [0, 1]);

  const download = opId => ({ download: true, opId });
  await nextEncoder("hold");
  const expiringId = observedRender(page, base, args => args.opId === "before-save");
  const expiring = scene(download("before-save"), true);
  await probeReady(page, "releaseEncoder");
  await advanceCaptureDeadline();
  assert.equal((await expiring).structuredContent.error.code, "result_unknown");
  assert.equal(posts.has(await expiringId), false);
  assert.deepEqual(await page.evaluate(() => [window.captureProbe.heldCanvas.width, window.captureProbe.saves.length]), [0, 0]);
  image(await submit("viewport"));
  await releaseEncoder();
  assert.equal(posts.has(await expiringId), false);

  await page.evaluate(() => { window.captureProbe.holdSave = true; });
  const savingId = observedRender(page, base, args => args.opId === "after-save");
  const saving = scene(download("after-save"), true);
  await probeReady(page, "releaseSave");
  await nextEncoder("hold");
  const waitingId = observedRender(page, base, args => args.opId === "serialized-too-late");
  const waitingToSave = submit("viewport", download("serialized-too-late"), true);
  await waitingId;
  await probeReady(page, "releaseEncoder");
  await releaseEncoder();
  image(await submit("viewport"));
  assert.equal((await read("edit_receipt", { opId: "serialized-too-late" })).scope, undefined);
  assert.deepEqual(await page.evaluate(() => window.captureProbe.saves.map(save => save.active)), [0]);
  await advanceCaptureDeadline();
  assert.equal((await saving).structuredContent.error.code, "result_unknown");
  assert.equal((await waitingToSave).structuredContent.error.code, "result_unknown");
  assert.equal(posts.has(await waitingId), false);
  assert.equal(posts.has(await savingId), false);
  await releaseSave();
  const replay = await scene(download("after-save"));
  assert.equal(replay.structuredContent.downloaded, true);
  assert.equal(replay.structuredContent.replayed, true);
  assert.equal(replay.structuredContent.receipt.status, "committed");
  assert.equal(replay.structuredContent.receipt.replayed, true);
  assert.equal(replay.content.length, 1);
  assert.equal(await page.evaluate(() => window.captureProbe.saves.length), 1);
  assert.equal(posts.has(await savingId), false);
  assert.equal((await read("edit_receipt", { opId: "serialized-too-late" })).action, undefined);
  const retried = await submit("viewport", download("serialized-too-late"));
  image(retried);
  assert.equal(retried.structuredContent.receipt.status, "committed");
  assert.equal(retried.structuredContent.receipt.replayed, false);
  assert.equal(await page.evaluate(() => window.captureProbe.saves.length), 2);

  const pngLimit = 24 * 1024 * 1024;
  for (const source of ["scene", "viewport"]) {
    const key = download("size-" + source);
    await nextEncoder(pngLimit + 1);
    const oversized = await submit(source, key, true);
    assert.equal(oversized.structuredContent.error.code, "studio_tool_failed");
    assert.match(oversized.structuredContent.error.message, /24 MiB/);
    const receipt = await read("edit_receipt", { opId: key.opId });
    assert.equal(receipt.action, undefined);
    await nextEncoder(pngLimit);
    const accepted = await submit(source, key);
    assert.equal(image(accepted).length, pngLimit);
    assert.equal(accepted.structuredContent.receipt.status, "committed");
  }
  const beforeRecovery = await page.evaluate(() => {
    const { allocated, converted, saves } = window.captureProbe;
    return { allocated, converted, saves: saves.length };
  });
  assert.deepEqual(beforeRecovery, { allocated: 2, converted: 4, saves: 4 });
  await nextEncoder("fail");
  assert.match((await scene({}, true)).structuredContent.error.message, /PNG/);
  image(await scene());
  assert.equal(await page.evaluate(() => window.captureProbe.saves.length), 4);

  await nextEncoder(72 * 1024 + 1);
  const direction = await call("scene_render", { source: "direction", direction: "isometric" });
  assert.equal(direction.structuredContent.width, 320);
  assert.equal(direction.structuredContent.height, 240);
  assert.deepEqual(await page.evaluate(() => window.captureProbe.encoded.slice(-2)), [
    { type: "image/jpeg", width: 640, height: 480 }, { type: "image/jpeg", width: 320, height: 240 },
  ]);
  assert.equal(await page.evaluate(() => window.captureProbe.resampled), true);

  await nextEncoder("hold");
  const lapsedId = observedRender(page, base, args => args.opId === "lapsed-pairing");
  const lapsed = scene(download("lapsed-pairing"), true);
  await probeReady(page, "releaseEncoder");
  const stopPolling = route => route.abort();
  await page.route("**/studio/poll", stopPolling);
  mock.timers.tick(36_000);
  await page.evaluate(now => window.captureProbe.advance(now), Date.now());
  const offline = await api.rpc("tools/call", { name: "scene_state", arguments: {} });
  assert.equal(offline.structuredContent.error.code, "studio_unavailable");
  assert.equal((await lapsed).structuredContent.error.code, "result_unknown");
  assert.deepEqual(await page.evaluate(() => [window.captureProbe.heldCanvas.width, window.captureProbe.saves.length]), [0, 4]);
  await releaseEncoder();
  assert.equal(posts.has(await lapsedId), false);
  const resumed = confirmedHeartbeat(page, base);
  await page.unroute("**/studio/poll", stopPolling);
  await resumed;
  image(await scene());
  assert.equal(posts.has(await lapsedId), false);

  await delayedRenewal(page, base, read, scene, nextEncoder, releaseEncoder, posts);

  await nextEncoder("hold");
  const onTime = scene();
  await probeReady(page, "releaseEncoder");
  for (const step of [30_000, 30_000, 30_000, 29_999]) await advance(step);
  await releaseEncoder();
  image(await onTime);

  await nextEncoder("hold");
  const bridgeId = observedRender(page, base, args => args.opId === "expiry-during-native-conversion");
  const bridge = scene(download("expiry-during-native-conversion"), true);
  await probeReady(page, "releaseEncoder");
  for (const step of [30_000, 30_000, 30_000, 29_999]) await advance(step);
  await page.evaluate(() => {
    const encode = Uint8Array.prototype.toBase64;
    Uint8Array.prototype.toBase64 = function (...args) {
      Uint8Array.prototype.toBase64 = encode;
      window.captureProbe.now += 2;
      window.captureProbe.crossedDuringConversion = true;
      return encode.apply(this, args);
    };
  });
  await releaseEncoder();
  await expect.poll(() => page.evaluate(() => window.captureProbe.crossedDuringConversion)).toBe(true);
  await advance(1);
  assert.equal((await bridge).structuredContent.error.code, "result_unknown");
  assert.equal(posts.has(await bridgeId), false);
  assert.equal(await page.evaluate(() => window.captureProbe.saves.length), 4);
  image(await scene(download("expiry-during-native-conversion")));
  assert.equal(await page.evaluate(() => window.captureProbe.saves.length), 5);

  await nextEncoder("hold");
  const disconnecting = scene(download("closing-pairing"), true);
  await probeReady(page, "releaseEncoder");
  await button(page, "断开连接").click();
  assert.equal((await disconnecting).structuredContent.error.code, "result_unknown");
  await saved(page);
  assert.deepEqual(await page.evaluate(() => [window.captureProbe.heldCanvas.width, window.captureProbe.saves.length]), [0, 5]);
  await releaseEncoder();
}

async function delayedRenewal(page, base, read, scene, nextEncoder, releaseEncoder, posts) {
  const started = Date.now();
  await nextEncoder("hold");
  const firstDelivery = observedRenderDelivery(page, base, args => args.source === "scene");
  const original = scene();
  await probeReady(page, "releaseEncoder");
  const { call, startBy, finishBy } = await firstDelivery;
  const redelivery = observedRenderDelivery(page, base, args => args.source === "scene");
  await page.evaluate(previousLease => {
    const fetch = window.fetch;
    window.fetch = async (...args) => {
      const response = await fetch.apply(window, args);
      const renewedUntil = Number(response.headers.get("X-Voxel-Lease-Until"));
      if (renewedUntil <= previousLease) return response;
      window.fetch = fetch;
      const probe = window.captureProbe;
      probe.heldRenewal = renewedUntil;
      await new Promise(resolve => { probe.releasePoll = resolve; });
      return response;
    };
  }, started + 35_000);

  mock.timers.tick(30_000);
  await page.evaluate(now => { window.captureProbe.now = now; }, Date.now());
  const wakePolls = Promise.all([read("scene_state"), read("scene_state"), read("scene_state")]);
  void wakePolls.catch(() => {});
  await probeReady(page, "releasePoll");
  assert.equal(await page.evaluate(() => window.captureProbe.heldRenewal), started + 65_000);
  const repeated = await redelivery;
  assert.equal(repeated.call.id, call.id);
  assert.deepEqual([repeated.startBy, repeated.finishBy], [startBy, finishBy]);
  // Deliver the renewal before the old lease expires and keep encoding past the original start deadline.
  mock.timers.tick(4_000);
  await page.evaluate(now => {
    window.captureProbe.now = now;
    window.captureProbe.releasePoll();
  }, Date.now());
  await wakePolls;
  mock.timers.tick(2_000);
  assert.ok(Date.now() > startBy);
  await page.evaluate(now => window.captureProbe.advance(now), Date.now());
  assert.equal(await page.evaluate(() => window.captureProbe.heldCanvas.width), 640);
  await releaseEncoder();
  await expect.poll(() => posts.has(call.id)).toBe(true);
  const result = await original;
  assert.equal(result.structuredContent.width, 640);
  assert.equal(result.structuredContent.height, 480);
  image(result);
  assert.ok(Date.now() < started + 120_000);
}

await withStudioBrowser(async (browser, base) => {
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await page.goto(base);
  await saved(page);
  await button(page, "分层视图").click();
  const title = await page.locator("h1").first().textContent();
  const api = await authorizeWorkspace(page, base, title);
  const { revision } = await api.read("scene_state");
  await serveNativeStorage(page, base);
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    await page.evaluate(installCaptureProbe, Date.now());
    await exerciseRenderLifetime(page, base, api, revision);
  } finally {
    mock.timers.reset();
  }
  console.log("Chrome MCP capture lifetime passed: FIFO cancellation, delayed heartbeat redelivery, released context before save, immutable deadlines, exactly-once replay, PNG preflight for both sources, JPEG fallback and encoder recovery.");
}, { hostedOAuth: true });

await writeVerifyMarker(import.meta.url);
