import { writeVerifyMarker } from "../verify-marker.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { authorizeWorkspace, button, expect, saved, withStudioBrowser } from "./browser-harness.mjs";

const guard = ({ projectId, revision, contextRevision }) => ({
  projectId, revision, contextRevision,
});

function png(result) {
  const images = result.content.filter(item => item.type === "image");
  assert.equal(images.length, 1);
  assert.equal(images[0].mimeType, "image/png");
  assert.equal(result.structuredContent.image, undefined);
  const bytes = Buffer.from(images[0].data, "base64");
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.ok(bytes.length > 1024);
  return bytes;
}

async function pixelMetrics(page, frames, roi, border = 0) {
  const bytes = frames.map(png);
  const width = bytes[0].readUInt32BE(16);
  const height = bytes[0].readUInt32BE(20);
  for (const frame of bytes) {
    assert.equal(frame.readUInt32BE(16), width);
    assert.equal(frame.readUInt32BE(20), height);
  }
  return page.evaluate(async ({ pngs, roi, border, width, height }) => {
    async function pixels(data) {
      const image = await createImageBitmap(new Blob([Uint8Array.fromBase64(data)], { type: "image/png" }));
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      image.close();
      return context.getImageData(0, 0, width, height).data;
    }
    const contains = (x, y, margin) => x >= roi.left - margin && x < roi.right + margin &&
      y >= roi.top - margin && y < roi.bottom + margin;
    const red = (data, i) => data[i] > Math.max(data[i + 1], data[i + 2]) + 25;
    const blue = (data, i) => data[i + 2] > Math.max(data[i], data[i + 1]) + 25;
    const [first, second] = await Promise.all(pngs.map(pixels));
    const metrics = { inside: 0, outside: 0, outsideArea: 0, firstRed: 0, secondRed: 0, secondBlue: 0 };
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const inside = contains(x, y, 0);
        const outside = !contains(x, y, border);
        if (inside && red(first, i)) metrics.firstRed++;
        if (inside && second && red(second, i)) metrics.secondRed++;
        if (inside && second && blue(second, i)) metrics.secondBlue++;
        if (outside) metrics.outsideArea++;
        if (!second || Math.max(Math.abs(first[i] - second[i]), Math.abs(first[i + 1] - second[i + 1]),
          Math.abs(first[i + 2] - second[i + 2])) <= 5) continue;
        if (inside) metrics.inside++;
        if (outside) metrics.outside++;
      }
    }
    return metrics;
  }, { pngs: bytes.map(frame => frame.toString("base64")), roi, border, width, height });
}

async function pixelDifferences(page, previous, next) {
  const { width, height } = previous.structuredContent;
  const roi = { left: width / 4, top: height / 4, right: width * 3 / 4, bottom: height * 3 / 4 };
  return (await pixelMetrics(page, [previous, next], roi)).inside;
}

async function submit(page, text) {
  const input = page.getByRole("textbox", { name: "给 Agent 的协作请求" });
  await input.fill(text);
  await button(page, "提交协作请求").click();
  await expect(input).toHaveValue("");
  await expect(page.getByRole("list", { name: "已提交的协作请求" }).getByText(text)).toBeVisible();
}

async function withHeldAnimation(page, run) {
  await page.evaluate(() => {
    window.restoreTestAnimation = window.requestAnimationFrame;
    window.requestAnimationFrame = () => 0;
  });
  try { return await run(); }
  finally { await page.evaluate(() => { window.requestAnimationFrame = window.restoreTestAnimation; }); }
}

const cutSize = { width: 640, height: 480 };
const cutCameras = { x: "right", y: "top", z: "front" };
const roomBounds = { from: { x: 2, y: 2, z: 2 }, to: { x: 13, y: 13, z: 13 } };
const screen = { from: { x: 9, y: 6, z: 6 }, to: { x: 9, y: 8, z: 8 } };
const axes = ["x", "y", "z"];
const voxel = (x, y, z, material) => ({ x, y, z, state: `minecraft:${material}` });

function roomFixture(color, rotated) {
  const shell = [];
  for (let x = 2; x <= 13; x++) {
    for (let y = 2; y <= 13; y++) {
      for (let z = 2; z <= 13; z++) {
        const boundary = [x, y, z].some(coordinate => coordinate === 2 || coordinate === 13);
        const entrance = z === 2 && x >= 3 && x <= 4 && y >= 3 && y <= 5;
        if (boundary && !entrance) shell.push(voxel(x, y, z, "stone"));
      }
    }
  }
  // The stepped marker has a 3×3 silhouette from +X and +Y. A small screen
  // in front of it is retained by the preview test's one-cell-deeper cut.
  const marker = [];
  for (let step = 0; step < 3; step++) {
    for (let offset = 0; offset < 3; offset++) {
      marker.push(voxel(6 + step, 6 + step, 6 + offset, `${color}_concrete`));
      shell.push(voxel(screen.from.x, screen.from.y + step, screen.from.z + offset, "stone"));
      shell.push(voxel(4 + step, 3 + step, 10 + offset, "stone"));
    }
  }
  const rotate = ({ x, y, z, state }) => ({ x: 15 - z, y, z: x, state });
  const blocks = [...shell, ...marker];
  return {
    marker: rotated ? marker.map(rotate) : marker,
    blocks: [...(rotated ? blocks.map(rotate) : blocks), voxel(88, 37, 89, "stone")],
  };
}

function cellCorners({ x, y, z }, size = 1) {
  return [x, x + size].flatMap(a => [y, y + size].flatMap(b => [z, z + size].map(c => [a, b, c])));
}

const xyz = point => axes.map(axis => point[axis]);
const subtract = (a, b) => a.map((value, axis) => value - b[axis]);
const dot = (a, b) => a.reduce((sum, value, axis) => sum + value * b[axis], 0);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = values => values.map(value => value / Math.hypot(...values));

function projectedBounds(result, corners) {
  const { cameraPose, width, height } = result.structuredContent;
  const eye = xyz(cameraPose.eye), target = xyz(cameraPose.target);
  const normal = unit(subtract(eye, target));
  const vertical = Math.abs(normal[1]) > 0.99999 ? [0, 0, -Math.sign(normal[1])] : [0, 1, 0];
  const right = unit(cross(vertical, normal)), up = cross(normal, right);
  const pixels = corners.map(corner => {
    const depth = dot(subtract(eye, corner), normal);
    assert.ok(depth > 0, "Fixture is in front of the camera");
    const scale = cameraPose.projection === "orthographic" ? cameraPose.scale : depth * Math.tan(cameraPose.fov * Math.PI / 360);
    const separation = subtract(corner, target);
    return [width / 2 + dot(separation, right) * height / (2 * scale), height / 2 - dot(separation, up) * height / (2 * scale)];
  });
  const xs = pixels.map(([x]) => x), ys = pixels.map(([, y]) => y);
  return { left: Math.floor(Math.min(...xs)), right: Math.ceil(Math.max(...xs)),
    top: Math.floor(Math.min(...ys)), bottom: Math.ceil(Math.max(...ys)) };
}

const rectangleArea = roi => (roi.right - roi.left) * (roi.bottom - roi.top);

function assertRoomFramed(result) {
  const { width, height } = result.structuredContent;
  // Each cut retains the full room along both screen axes.
  const roi = projectedBounds(result, cellCorners(roomBounds.from, 12));
  assert.ok(Math.abs(roi.left + roi.right - width) <= 1 && Math.abs(roi.top + roi.bottom - height) <= 1, JSON.stringify(roi));
  assert.ok(Math.max((roi.right - roi.left) / width, (roi.bottom - roi.top) / height) >= 0.85, JSON.stringify(roi));
  assert.ok(Math.min(roi.left, roi.top, width - roi.right, height - roi.bottom) >= 15, JSON.stringify(roi));
  return roi;
}

async function importScene(context, base, title, blocks, size) {
  const page = await context.newPage();
  await page.goto(base);
  await saved(page);
  const snapshot = new SceneHistory(blocks).exportSnapshot();
  const buffer = Buffer.from(encodeProjectFile({ sourceProjectId: title, sourceRevision: 1, title, size, snapshot, assets: [] }));
  await page.locator('input[type="file"][accept*=".voxelproj"]').setInputFiles({ name: "scene.voxelproj", mimeType: "application/octet-stream", buffer });
  await button(page, "作为独立副本打开").click();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await saved(page);
  const { call, read } = await authorizeWorkspace(page, base, title);
  const state = await read("scene_state");
  assert.equal(state.blockCount, blocks.length);
  const render = (view, extensions = {}) => call("scene_render", { source: "scene", revision: state.revision, view: { ...cutSize, ...view }, ...extensions });
  return { page, call, read, render, state };
}

async function measuredContext(browser, useCanvas) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // Give both isolated rooms identical materials for their pixel differential.
  await context.route("https://piston-data.mojang.com/**", route => process.env.VANILLA_JAR
    ? route.fulfill({ path: process.env.VANILLA_JAR, contentType: "application/java-archive" }) : route.abort());
  await context.addInitScript(forceCanvas => {
    const contextTypes = new WeakMap();
    const getContext = HTMLCanvasElement.prototype.getContext;
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    window.sceneTest = { renders: [], projectWrites: 0 };
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      if (forceCanvas && (type === "webgl2" || type === "webgl")) return null;
      const context = getContext.call(this, type, ...args);
      if (context) contextTypes.set(this, type);
      return context;
    };
    HTMLCanvasElement.prototype.toBlob = function (callback, type, ...args) {
      if (type === "image/png") window.sceneTest.renders.push(contextTypes.get(this));
      return toBlob.call(this, callback, type, ...args);
    };
    for (const method of ["add", "put", "delete"]) {
      const operation = IDBObjectStore.prototype[method];
      IDBObjectStore.prototype[method] = function (...args) {
        if (this.name === "projects") window.sceneTest.projectWrites++;
        return operation.apply(this, args);
      };
    }
  }, useCanvas);
  return context;
}

async function compareRoomPair(pair, view, marker, backend) {
  const [first, second] = await Promise.all(pair.map(scene => scene.render(view)));
  assert.notEqual(pair[0].state.projectId, pair[1].state.projectId);
  for (const [index, frame] of [first, second].entries()) {
    const { projectId, revision } = pair[index].state;
    assert.equal(frame.structuredContent.projectId, projectId);
    assert.equal(frame.structuredContent.revision, revision);
    assert.equal(await pair[index].page.evaluate(() => window.sceneTest.renders.at(-1)), backend);
  }
  assert.equal(first.structuredContent.baseMaterials, second.structuredContent.baseMaterials, "Room pair must use identical materials");
  assert.deepEqual(first.structuredContent.cameraPose, second.structuredContent.cameraPose);
  const repeat = await pair[0].render(view);
  assert.deepEqual(first.structuredContent.cameraPose, repeat.structuredContent.cameraPose);
  const roi = projectedBounds(first, marker.flatMap(block => cellCorners(block)));
  const stats = await pixelMetrics(pair[0].page, [first, second], roi, 2);
  const noise = await pixelMetrics(pair[0].page, [first, repeat], roi, 2);
  assert.ok(noise.inside <= 16 && noise.outside <= 16, `Identical-input capture drift ${JSON.stringify(noise)}`);
  return { first, roi, stats, noise };
}

function assertMarkerHidden({ stats, noise }, label) {
  assert.ok(stats.inside <= noise.inside + 16 && stats.outside <= noise.outside + 16, `${label} ${JSON.stringify(stats)}`);
  assert.ok(stats.firstRed <= 16 && stats.secondBlue <= 16, `${label} ${JSON.stringify(stats)}`);
}

async function assertInteriorCut(pair, axis, marker, backend) {
  const camera = cutCameras[axis];
  const exterior = await compareRoomPair(pair, { camera, focus: roomBounds }, marker, backend);
  assertMarkerHidden(exterior, `${axis} exterior`);
  const section = { axis, value: Math.max(...marker.map(block => block[axis])) };
  const cut = await compareRoomPair(pair, { section }, marker, backend);
  const { cameraPose, camera: actualCamera, section: actualSection, view } = cut.first.structuredContent;
  assert.equal(actualCamera, camera);
  assert.equal(cameraPose.projection, "orthographic");
  assert.deepEqual(actualSection, section);
  assert.deepEqual(view.section, section);
  assert.deepEqual(unit(subtract(xyz(cameraPose.eye), xyz(cameraPose.target))), axes.map(candidate => Number(candidate === axis)));
  const frame = assertRoomFramed(cut.first);
  const { stats, roi } = cut;
  const minimum = Math.max(100, rectangleArea(roi) * 0.8);
  for (const count of [stats.inside, stats.firstRed, stats.secondBlue]) {
    assert.ok(count >= minimum, `${axis} interior ${JSON.stringify({ roi, stats, minimum })}`);
  }
  assert.ok(stats.outside < stats.outsideArea * 0.01, `${axis} outside marker ${JSON.stringify(stats)}`);
  const negative = await compareRoomPair(pair, { section: { axis, value: Math.min(...marker.map(block => block[axis])) - 1 } }, marker, backend);
  assertMarkerHidden(negative, `${axis} cut below marker`);
  const delta = ({ inside, outside }) => [inside, outside];
  console.log(`${backend} ${axis.toUpperCase()} cut ${JSON.stringify({ frame, roi, exterior: delta(exterior.stats),
    cut: delta(stats), below: delta(negative.stats), repeat: [exterior, cut, negative].map(sample => delta(sample.noise)),
    red: stats.firstRed, blue: stats.secondBlue, outsideArea: stats.outsideArea })}`);
}

async function assertInteriorPreview({ page, state, read, render }, marker) {
  const writes = await page.evaluate(() => window.sceneTest.projectWrites);
  const view = { section: { axis: "x", value: screen.from.x } };
  const before = await render(view);
  const roi = projectedBounds(before, marker.flatMap(block => cellCorners(block)));
  const preview = await read("domain_call", { domain: "construction", action: "preview_operations", args: {
    opId: crypto.randomUUID(), guards: guard(state), label: "Open interior screen",
    operations: [{ type: "fill", ...screen, block: "air" }],
  } });
  assert.equal(preview.diff.erased, 9);
  const draft = await render(view, { previewId: preview.previewId });
  const savedAgain = await render(view);
  assert.equal(draft.structuredContent.previewId, preview.previewId);
  assert.equal(draft.structuredContent.revision, state.revision);
  assert.equal(savedAgain.structuredContent.previewId, null);
  assert.deepEqual(draft.structuredContent.cameraPose, before.structuredContent.cameraPose);
  assert.deepEqual(png(savedAgain), png(before));
  const stats = await pixelMetrics(page, [before, draft], roi, 2);
  assert.ok(stats.firstRed <= 16 && stats.secondRed >= rectangleArea(roi) * 0.8, JSON.stringify(stats));
  assert.ok(stats.outside < stats.outsideArea * 0.01, JSON.stringify(stats));
  assert.equal((await read("scene_state")).blockCount, state.blockCount);
  assert.equal(await page.evaluate(() => window.sceneTest.projectWrites), writes);
  const committed = await read("edit_commit", { opId: crypto.randomUUID(), previewId: preview.previewId });
  assert.equal(committed.receipt.after, state.revision + 1);
  const after = await render(view, { revision: committed.receipt.after });
  assert.deepEqual(after.structuredContent.cameraPose, draft.structuredContent.cameraPose);
  assert.deepEqual(png(after), png(draft));
  assert.ok(await page.evaluate(() => window.sceneTest.projectWrites) > writes, "The write counter sees the actual commit");
  console.log(`Interior preview exposed ${stats.secondRed} red pixels (${stats.firstRed} saved), ${stats.outside} changes outside the marker, and matched the committed PNG.`);
}

async function assertReadOnlyCuts({ call, page, read, state }, run) {
  let downloads = 0;
  page.on("download", () => downloads++);
  const writes = await page.evaluate(() => window.sceneTest.projectWrites);
  const live = () => call("scene_render", { source: "viewport", revision: state.revision });
  const before = await live();
  await run();
  const invalid = await call("scene_render", { source: "scene", revision: state.revision, download: true,
    opId: crypto.randomUUID(), view: { section: { axis: "x", value: state.size.x } } }, true);
  assert.match(JSON.stringify(invalid.structuredContent.error), new RegExp(`view\\.section\\.value.*axis x.*0–${state.size.x - 1}`));
  const after = await live();
  assert.deepEqual(after.structuredContent.cameraPose, before.structuredContent.cameraPose);
  assert.deepEqual(png(after), png(before));
  assert.deepEqual(guard(await read("scene_state")), guard(state));
  assert.equal(downloads, 0);
  assert.equal(await page.evaluate(() => window.sceneTest.projectWrites), writes);
}

async function withRoomPair(browser, base, backend, rotated, run) {
  const contexts = await Promise.all([0, 1].map(() => measuredContext(browser, backend === "2d")));
  try {
    const red = roomFixture("red", rotated), blue = roomFixture("blue", rotated);
    const size = { width: 96, height: 48, length: 96 };
    const pair = await Promise.all([red, blue].map(({ blocks }, index) => importScene(contexts[index], base, `Cutaway room ${index}`, blocks, size)));
    await run(pair, red.marker);
  } finally {
    await Promise.all(contexts.map(context => context.close()));
  }
}

async function assertDistinctProjection(browser, base) {
  const context = await measuredContext(browser, false);
  try {
    const near = { x: 17, y: 15, z: 23 }, far = { x: 8, y: 6, z: 2 };
    const blocks = [];
    for (const origin of [near, far]) {
      for (let index = 0; index < 27; index++) {
        blocks.push(voxel(origin.x + index % 3, origin.y + Math.floor(index / 3) % 3, origin.z + Math.floor(index / 9), "red_concrete"));
      }
    }
    const { page, render } = await importScene(context, base, "Projection markers", blocks, { width: 32, height: 24, length: 32 });
    const isometric = await render({ camera: "isometric" });
    const perspective = await render({ camera: "perspective" });
    const isoPose = isometric.structuredContent.cameraPose, perspectivePose = perspective.structuredContent.cameraPose;
    assert.equal(isometric.structuredContent.camera, "isometric");
    assert.equal(isoPose.projection, "orthographic");
    assert.equal(perspectivePose.projection, "perspective");
    const direction = pose => unit(subtract(xyz(pose.eye), xyz(pose.target)));
    assert.ok(direction(isoPose).every(component => Math.abs(component - 1 / Math.sqrt(3)) < 1e-8));
    assert.ok(direction(perspectivePose).every((component, axis) => Math.abs(component - unit([1.2, 0.9, 1.5])[axis]) < 1e-8));
    const areas = await Promise.all([isometric, perspective].map(async frame => {
      const [nearRoi, farRoi] = [near, far].map(point => projectedBounds(frame, cellCorners(point, 3)));
      assert.ok(nearRoi.right <= farRoi.left || farRoi.right <= nearRoi.left, JSON.stringify({ nearRoi, farRoi }));
      const counts = await Promise.all([nearRoi, farRoi].map(async roi => (await pixelMetrics(page, [frame], roi)).firstRed));
      assert.ok(counts.every(count => count >= 100), JSON.stringify(counts));
      return counts;
    }));
    const [[nearIso, farIso], [nearPerspective, farPerspective]] = areas;
    assert.ok(Math.abs(nearIso / farIso - 1) < 0.05, JSON.stringify(areas));
    assert.ok(nearPerspective / farPerspective > 1.5, JSON.stringify(areas));
    console.log(`Projection marker pixels (near/far) isometric ${nearIso}/${farIso}, perspective ${nearPerspective}/${farPerspective}.`);
  } finally {
    await context.close();
  }
}

async function timePopulatedCut(browser, base) {
  const context = await measuredContext(browser, false);
  try {
    const width = 200, length = 200, height = 3;
    const materials = ["granite", "cobblestone", "spruce_planks", "prismarine", "cyan_wool", "red_glazed_terracotta"];
    const blocks = Array.from({ length: width * length }, (_, index) => {
      const hash = Math.imul(index + 1, 0x9e3779b9) >>> 0;
      return voxel(index % width, (hash >>> 15) % height, Math.floor(index / width), materials[hash % materials.length]);
    });
    const { page, render } = await importScene(context, base, "Populated cut benchmark", blocks, { width, height, length });
    const start = performance.now();
    const result = await render({ width: 2400, height: 2400, section: { axis: "y", value: 1 } });
    const elapsed = performance.now() - start;
    const retained = blocks.filter(({ y }) => y <= 1).length;
    assert.equal(result.structuredContent.cameraPose.projection, "orthographic");
    assert.equal(await page.evaluate(() => window.sceneTest.renders.at(-1)), "webgl2");
    const image = png(result);
    assert.equal(image.readUInt32BE(16), 2400);
    assert.equal(image.readUInt32BE(20), 2400);
    console.log(`Chrome MCP 2400×2400 Y cut retained ${retained}/${blocks.length} blocks in ${elapsed.toFixed(1)} ms (${image.length} PNG bytes).`);
  } finally {
    await context.close();
  }
}

await withStudioBrowser(async (browser, base) => {
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  await page.goto(base);
  await saved(page);
  const title = await page.locator("h1").first().textContent();
  const { call, read } = await authorizeWorkspace(page, base, title);
  await submit(page, "Inspect the walking route and photograph the cabin.");
  const state = await read("scene_state");
  const liveCamera = await call("scene_render", { revision: state.revision, source: "viewport" });
  const direction = await withHeldAnimation(page, () => call("scene_render", { source: "direction", direction: "isometric" }));
  const jpeg = direction.content.find(item => item.type === "image");
  assert.equal(jpeg.mimeType, "image/jpeg");
  assert.equal(Buffer.from(jpeg.data, "base64").subarray(0, 3).toString("hex"), "ffd8ff");
  assert.ok(Buffer.from(jpeg.data, "base64").length <= 72 * 1024);
  const directionFrame = await page.evaluate(async data => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.fromBase64(data)], { type: "image/jpeg" }));
    const frame = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = frame.getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    const colors = new Set(new Uint32Array(ctx.getImageData(0, 0, bitmap.width, bitmap.height).data.buffer));
    return { width: bitmap.width, height: bitmap.height, colors: colors.size };
  }, jpeg.data);
  assert.ok(directionFrame.colors > 100);
  assert.equal(direction.structuredContent.width, directionFrame.width);
  assert.equal(direction.structuredContent.height, directionFrame.height);
  assert.equal(direction.structuredContent.generation, state.revision);
  const render = (view, extensions = {}) => call("scene_render", { revision: state.revision, source: "scene", view: { width: 640, height: 480, ...view }, ...extensions });
  const pose = { position: { x: 25, y: 12, z: 25 }, target: { x: 9.5, y: 3.5, z: 8.5 } };
  const studio = await render({ pose, fov: 36, lighting: "studio" });
  const studioMeta = studio.structuredContent;
  assert.deepEqual(studioMeta.pose, pose);
  assert.deepEqual(studioMeta.cameraPose.eye, pose.position);
  assert.equal(studioMeta.cameraPose.fov, 36);
  assert.equal(studioMeta.previewId, null);
  const wider = await render({ pose, fov: 62, lighting: "studio" });
  const hazy = await render({ pose, fov: 36, lighting: "studio", haze: 1 });
  const sunset = await render({ pose, fov: 36, lighting: "sunset" });
  const night = await render({ pose, fov: 36, lighting: "night" });
  for (const variant of [wider, hazy, sunset, night]) {
    const { cameraPose, lighting, fov, haze } = variant.structuredContent;
    assert.deepEqual(cameraPose.eye, pose.position);
    assert.deepEqual(cameraPose.target, pose.target);
    assert.ok(await pixelDifferences(page, studio, variant) > 500, JSON.stringify({ lighting, fov, haze }));
  }

  const defaultView = await call("scene_render", { revision: state.revision, source: "scene" });
  assert.equal(defaultView.structuredContent.camera, "perspective");
  assert.equal(defaultView.structuredContent.maxLayer, state.size.y - 1);
  assert.equal(png(defaultView).readUInt32BE(16), 1600);
  assert.equal(png(defaultView).readUInt32BE(20), 1200);
  const box = { from: { x: 4, y: 0, z: 3 }, to: { x: 12, y: 7, z: 10 } };
  const top = await render({ camera: "top", maxLayer: 3, focus: box, section: box });
  assert.deepEqual(top.structuredContent.cameraPose.target, { x: 8.5, y: 4, z: 7 });
  assert.deepEqual(top.structuredContent.section, box);
  assert.deepEqual(top.structuredContent.focus, box);
  assert.equal(top.structuredContent.maxLayer, 3);
  assert.ok(top.structuredContent.cameraPose.eye.y > top.structuredContent.cameraPose.target.y);
  const cut = await render({ pose, section: box });
  const layerOnly = await render({ pose, maxLayer: 3 });
  assert.ok(await pixelDifferences(page, studio, cut) > 500);
  assert.ok(await pixelDifferences(page, studio, layerOnly) > 500);

  const fileEvent = page.waitForEvent("download");
  const downloaded = await render({ pose, fov: 36, lighting: "studio" }, { download: true, opId: "save-scene-png" });
  const file = await fileEvent;
  assert.equal(file.suggestedFilename(), `${title}.png`);
  assert.equal(downloaded.structuredContent.filename, file.suggestedFilename());
  assert.equal(downloaded.structuredContent.downloaded, true);
  const fileBytes = await readFile(await file.path());
  assert.deepEqual(fileBytes, png(downloaded));
  assert.deepEqual(fileBytes, png(studio));
  assert.equal(downloaded.structuredContent.receipt.status, "committed");
  const replay = await render({ pose, fov: 36, lighting: "studio" }, { download: true, opId: "save-scene-png" });
  assert.equal(replay.structuredContent.replayed, true);
  assert.deepEqual(replay.structuredContent.receipt, { ...downloaded.structuredContent.receipt, replayed: true });
  assert.equal(replay.content.length, 1);
  const conflict = await call("scene_render", {
    source: "scene", revision: state.revision, download: true, opId: "save-scene-png", view: { lighting: "night" },
  }, true);
  assert.equal(conflict.structuredContent.error.code, "op_id_conflict");
  const liveAfter = await call("scene_render", { revision: state.revision, source: "viewport" });
  assert.deepEqual(liveAfter.structuredContent.cameraPose, liveCamera.structuredContent.cameraPose);
  assert.deepEqual(png(liveAfter), png(liveCamera));

  let unexpectedDownloads = 0;
  page.on("download", () => unexpectedDownloads++);
  const badInput = await call("scene_render", { revision: state.revision, source: "scene", opId: crypto.randomUUID(), download: true, view: { pose: { position: pose.position, target: pose.position } } }, true);
  assert.match(JSON.stringify(badInput), /0\.1/);
  const unknown = await call("scene_render", { revision: state.revision, source: "scene", opId: crypto.randomUUID(), previewId: "unknown-preview", download: true }, true);
  assert.match(JSON.stringify(unknown), /unknown preview/i);

  const walkwayBounds = { from: { x: 0, y: 0, z: 0 }, to: { x: 4, y: 1, z: 0 } };
  const walkwayView = { camera: "top", focus: walkwayBounds, section: walkwayBounds };
  const beforeWalkway = await render(walkwayView);
  const code = "voxel.box(0,0,0,4,0,0,'minecraft:quartz_block');";
  const preview = await read("domain_call", { domain: "program", action: "preview", args: { opId: crypto.randomUUID(), guards: guard(state), code, label: "Five-block floor" } });
  assert.equal(preview.applied, false);
  assert.equal(preview.revision, state.revision);
  assert.equal((await read("scene_state")).blockCount, state.blockCount);
  assert.equal(preview.contextRevision, state.contextRevision);
  const routes = [{ name: "Walkway", from: { x: 0, y: 1, z: 0 }, to: { x: 4, y: 1, z: 0 } }];
  const beforeCommit = await read("scene_inspect", { revision: preview.revision, previewId: preview.previewId, routes });
  assert.equal(beforeCommit.previewId, preview.previewId);
  assert.equal(beforeCommit.blockCount, state.blockCount + 5);
  assert.equal(beforeCommit.budget.maxBlocks, 10_000_000);
  assert.deepEqual(beforeCommit.capacity, preview.capacity);
  assert.deepEqual(beforeCommit.routes, [{ name: "Walkway", reachable: true, steps: 4, visited: 5 }]);
  const region = preview.parts.find(part => part.name === "build");
  assert.ok(region);
  assert.deepEqual(beforeCommit.parts.find(part => part.name === "build"), region);
  const renderedPreview = await withHeldAnimation(page, () => call("scene_render", {
    source: "scene", revision: preview.revision, view: walkwayView, previewId: preview.previewId,
  }));
  assert.equal(renderedPreview.structuredContent.previewId, preview.previewId);
  assert.equal(renderedPreview.structuredContent.revision, state.revision);
  assert.equal(png(renderedPreview).readUInt32BE(16), 1600);
  assert.equal(png(renderedPreview).readUInt32BE(20), 1200);
  const smallPreview = await render(walkwayView, { revision: preview.revision, previewId: preview.previewId });
  assert.ok(await pixelDifferences(page, beforeWalkway, smallPreview) > 0);
  const committed = await read("edit_commit", { opId: crypto.randomUUID(), previewId: preview.previewId });
  assert.equal(committed.revision, preview.revision + 1);
  assert.equal(committed.applied, true);
  const renderedApplied = await render(walkwayView, { revision: committed.revision });
  assert.deepEqual(png(smallPreview), png(renderedApplied));
  await call("edit_discard", { opId: crypto.randomUUID(), previewId: preview.previewId }, true);
  const savedBuild = await read("scene_state");
  await read("domain_call", { domain: "history", action: "checkout", args: { opId: crypto.randomUUID(), guards: guard(savedBuild), position: committed.history.cursor - 1 } });
  assert.equal((await read("scene_state")).blockCount, state.blockCount);
  const stale = await call("scene_render", { revision: preview.revision, source: "scene", opId: crypto.randomUUID(), previewId: preview.previewId, download: true }, true);
  assert.equal(stale.structuredContent.error.code, "stale_guards");

  const following = await read("scene_state");
  const second = await read("domain_call", { domain: "program", action: "preview", args: { opId: crypto.randomUUID(), guards: guard(following), code, label: "Preview expires on user input" } });
  await submit(page, "The walkway reference changed.");
  const changedContext = await read("scene_state");
  assert.equal(changedContext.revision, second.revision);
  assert.notEqual(changedContext.contextRevision, second.contextRevision);
  const expired = await call("scene_render", { revision: second.revision, source: "scene", opId: crypto.randomUUID(), previewId: second.previewId, download: true }, true);
  assert.match(JSON.stringify(expired), /preview_expired|stale_guards/);
  const expiredReport = await call("scene_inspect", { revision: second.revision, previewId: second.previewId }, true);
  assert.match(JSON.stringify(expiredReport), /preview_expired|stale_guards/);
  assert.equal(unexpectedDownloads, 0);
  console.log("Chrome MCP scene rendering and inspection passed: pixel effects, exact PNG download, preserved live camera, unknown or expired preview rejection, route and part report, commit and discard.");

  const canvasContext = await browser.newContext();
  await canvasContext.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      return type === "webgl2" ? null : getContext.call(this, type, ...args);
    };
  });
  const canvasPage = await canvasContext.newPage();
  await canvasPage.goto(base);
  await saved(canvasPage);
  const fallback = await authorizeWorkspace(canvasPage, base, title);
  const canvasState = await fallback.read("scene_state");
  const canvasRender = haze => fallback.call("scene_render", { revision: canvasState.revision, source: "scene", view: { pose, haze, width: 640, height: 480 } });
  const clear = await canvasRender(0);
  const fog = await canvasRender(1);
  assert.deepEqual(clear.structuredContent.cameraPose, fog.structuredContent.cameraPose);
  assert.ok(await pixelDifferences(canvasPage, clear, fog) > 500);
  await canvasContext.close();
  console.log("Chrome MCP Canvas fallback passed: haze changes pixels at the same pose with WebGL disabled.");
  await page.context().close();

  for (const backend of ["webgl2", "2d"]) {
    await withRoomPair(browser, base, backend, false, async (pair, marker) => {
      await assertReadOnlyCuts(pair[0], async () => {
        await assertInteriorCut(pair, "x", marker, backend);
        await assertInteriorCut(pair, "y", marker, backend);
      });
      await assertInteriorPreview(pair[0], marker);
    });
    await withRoomPair(browser, base, backend, true, (pair, marker) => assertInteriorCut(pair, "z", marker, backend));
  }
  await assertDistinctProjection(browser, base);
  await timePopulatedCut(browser, base);
}, { hostedOAuth: true });

await writeVerifyMarker(import.meta.url);
