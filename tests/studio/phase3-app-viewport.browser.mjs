import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { editTemplateBlock } from "../../packages/mod-resources/src/block-templates.ts";
import { projectRowsFromSnapshot } from "../../apps/studio/src/projectPersistenceProtocol.ts";
import { authorizeWorkspace, button, expect, saved, withStudioBrowser } from "../agent/browser-harness.mjs";

const id = "phase3-paged-app";
const title = "增量视口工程";
const plot = { width: 64, height: 20, length: 64 };
const target = { x: 23, y: 15, z: 24 };
const template = await editTemplateBlock({ x: 63, y: 2, z: 63, state: "create:copycat_panel[facing=south]" },
  { cells: { material: { material: "minecraft:red_wool" } } });
// The template replaces a stone cell on the front edge, within the later cut.
const blocks = Array.from({ length: 64 * 16 * 64 }, (_, index) => ({
  x: index % 64, y: index >> 12, z: index >> 6 & 63, state: "minecraft:stone",
}));
blocks[template.x + template.z * 64 + template.y * 4096] = template;

function fixture(id, title, size, blocks) {
  return projectRowsFromSnapshot(new SceneHistory(blocks).exportSnapshot(),
    { id, baseId: id + "-base", generation: 1, summary: { title, size, updated: 1 } }, position => id + "-" + position);
}

async function seed(page, base) {
  await page.goto(base);
  await saved(page);
  const fixtureUrl = base + "/phase3-app-viewport-fixture";
  await page.route(fixtureUrl, route => route.fulfill({ contentType: "text/html", body: "<title>Phase 3 fixture</title>" }));
  await page.goto(fixtureUrl);
  await page.evaluate(async ({ rows, id }) => {
    const request = indexedDB.open("archivox-2-projects");
    const db = await new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const tx = db.transaction(["projects", "projectBases"], "readwrite");
      const finished = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
      for (const { head, base } of rows) {
        tx.objectStore("projects").add(head);
        tx.objectStore("projectBases").add(base);
      }
      await finished;
      localStorage.setItem("voxel:last-project", id);
    } finally { db.close(); }
  }, { id, rows: [fixture(id, title, plot, blocks), fixture("phase3-second", "另一张图", { width: 4, height: 4, length: 4 },
    [{ x: 0, y: 0, z: 0, state: "minecraft:gold_block" }])] });
  await page.goto(base + "/?perf=1");
}

const telemetry = page => page.evaluate(() => window.__VS_PERF_DATA__.snapshot());
const ready = (page, projectId, confirmedGeneration) => page.waitForFunction(({ projectId, confirmedGeneration }) =>
  window.__VS_PERF_DATA__?.snapshot().events.some(event => event.name === "scenePresented" && event.projectId === projectId &&
    event.renderTarget === "viewport" && event.confirmedGeneration === confirmedGeneration &&
    event.geometryReady && event.clipReady && event.materialReady && event.shadowReady),
{ projectId, confirmedGeneration }, { timeout: 15_000 });

async function inspect(page, position, state) {
  const form = page.locator(".coordinate-form");
  if (!await form.isVisible()) await page.getByText("按坐标查看", { exact: true }).click();
  for (const [axis, value] of Object.entries(position)) await form.locator(`[name=${axis}]`).fill(String(value));
  await button(form, "查看").click();
  await expect(page.locator(".block-detail > code")).toHaveText(state);
}

function png(bytes) {
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.ok(bytes.readUInt32BE(16) >= 300 && bytes.readUInt32BE(20) >= 250);
  return bytes;
}

async function simulateMetadataWinner(page) {
  return page.evaluate(async id => {
    const open = indexedDB.open("archivox-2-projects");
    const db = await new Promise((resolve, reject) => {
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      const tx = db.transaction("projects", "readwrite");
      const finished = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
      const request = tx.objectStore("projects").get(id);
      request.onsuccess = () => {
        const row = request.result;
        tx.objectStore("projects").put({ ...row, generation: row.generation + 1 });
      };
      await finished;
    } finally { db.close(); }
  }, id);
}

await withStudioBrowser(async (browser, base) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 920 }, acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await seed(page, base);
  await saved(page);
  await ready(page, id, 1);
  await expect(page.locator(".build-viewport")).toHaveAttribute("data-renderer", "webgl");
  await inspect(page, target, "minecraft:stone");
  const baseline = await telemetry(page);
  assert.equal(baseline.counters.redstoneTrial ?? 0, 0);
  assert.equal(baseline.counters.materialCounts ?? 0, 0);
  const place = button(page.locator(".block-actions"), "放置");
  await place.click();
  await expect(page.locator(".block-detail > code")).toHaveText("minecraft:stone_bricks");
  await saved(page);
  await ready(page, id, 2);

  const hot = (await telemetry(page)).events.slice(baseline.events.length);
  const input = hot.find(event => event.name === "input" && event.action === "place");
  assert.ok(input);
  const eventFor = name => hot.find(event => event.name === name && event.editId === input.editId &&
    event.projectId === id && event.revision === 1 && event.generation === 2);
  const feedback = eventFor("feedback");
  const frame = eventFor("geometryFrame");
  const persisted = eventFor("persisted");
  assert.ok(feedback && frame && persisted && input.at <= feedback.at && feedback.at <= frame.drawnAt);
  assert.equal(frame.templateCount, 1);
  assert.equal(frame.templatesReady, true);
  assert.ok(frame.drawnAt - input.at < 500, "hot edit geometry should draw within 500 ms");
  assert.ok(persisted.at - input.at < 500, "hot edit should persist within 500 ms");
  const rebuilt = hot.filter(event => event.name === "chunkMeshBuild");
  assert.ok(rebuilt.length >= 1 && rebuilt.length <= 4, JSON.stringify(rebuilt));
  assert.equal(new Set(rebuilt.map(event => event.chunkKey)).size, rebuilt.length);
  assert.equal((await telemetry(page)).counters.sceneBlocksMaterialized ?? 0, 0);

  await button(page, "撤销").click();
  await saved(page);
  await ready(page, id, 3);
  await expect(page.locator(".block-detail > code")).toHaveText("minecraft:stone");
  await button(page, "重做").click();
  await saved(page);
  await ready(page, id, 4);
  await expect(page.locator(".block-detail > code")).toHaveText("minecraft:stone_bricks");

  const mcp = await authorizeWorkspace(page, base, title);
  await button(page, "相机与导览").click();
  const capture = async () => {
    const download = page.waitForEvent("download");
    await button(page, "PNG 快照").click();
    return png(await readFile(await (await download).path()));
  };
  const complete = await capture();
  await button(page, "切片").click();
  const slider = page.getByRole("slider", { name: "Y 轴剖切上限" });
  const edge = await slider.boundingBox();
  assert.ok(edge);
  const beforeDrag = await telemetry(page);
  await page.mouse.move(edge.x + edge.width - 8, edge.y + edge.height / 2);
  await page.mouse.down();
  for (const fraction of [0.92, 0.78, 0.64, 0.5, 0.36]) {
    await page.mouse.move(edge.x + edge.width * fraction, edge.y + edge.height / 2, { steps: 2 });
  }
  const during = await telemetry(page);
  assert.notEqual(await slider.inputValue(), "19");
  assert.equal(during.counters.chunkMeshBuild, beforeDrag.counters.chunkMeshBuild);
  assert.equal(during.counters.shadowCpuMs, beforeDrag.counters.shadowCpuMs);
  assert.equal(during.events.slice(beforeDrag.events.length).filter(event => event.name === "chunkMeshUpload").length, 0);
  assert.ok(during.events.slice(beforeDrag.events.length).some(event => event.name === "scenePresented" && !event.shadowReady));
  let completed = false;
  const captureWhileDragging = mcp.call("scene_render", { revision: 4, source: "viewport" }).then(result => {
    completed = true;
    return { result };
  }, error => {
    completed = true;
    return { error };
  });
  await page.evaluate(async () => {
    for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
  });
  assert.equal(completed, false, "capture must wait while the drag defers the shadow");
  await page.mouse.up();
  const cut = await capture();
  assert.notDeepEqual(cut, complete);
  const afterDrag = (await telemetry(page)).events.slice(beforeDrag.events.length);
  assert.equal(afterDrag.filter(event => event.name === "shadowCpu" && event.renderTarget === "viewport").length, 1);
  assert.equal(afterDrag.filter(event => event.name === "chunkMeshBuild" || event.name === "chunkMeshUpload").length, 0);
  const final = afterDrag.findLast(event => event.name === "scenePresented" && event.renderTarget === "viewport");
  assert.ok(final.geometryReady && final.clipReady && final.materialReady && final.shadowReady);
  const { result: rendered, error } = await captureWhileDragging;
  if (error) throw error;
  assert.equal(rendered.structuredContent.maxLayer, Number(await slider.inputValue()));
  const image = rendered.content.find(item => item.type === "image");
  assert.deepEqual(png(Buffer.from(image.data, "base64")), cut);
  const redPixels = await page.evaluate(async data => {
    const image = await createImageBitmap(await (await fetch("data:image/png;base64," + data)).blob());
    const canvas = new OffscreenCanvas(image.width, image.height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0);
    image.close();
    const { data: pixels } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let red = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] > pixels[i + 1] * 1.65 && pixels[i] > pixels[i + 2] * 1.5) red++;
    }
    return red;
  }, image.data);
  assert.ok(redPixels > 0, "the ready PNG includes red wool from the template entity");
  await button(page, "切片").click();

  await button(page, "分层视图").click();
  await inspect(page, target, "minecraft:stone_bricks");
  const plan = page.locator(".plan-canvas");
  const editedPlan = await plan.evaluate(canvas => canvas.toDataURL());
  await button(page, "撤销").click();
  await saved(page);
  await expect(page.locator(".block-detail > code")).toHaveText("minecraft:stone");
  assert.notEqual(await plan.evaluate(canvas => canvas.toDataURL()), editedPlan);
  await button(page, "重做").click();
  await saved(page);
  await expect(page.locator(".block-detail > code")).toHaveText("minecraft:stone_bricks");
  assert.equal(await plan.evaluate(canvas => canvas.toDataURL()), editedPlan);
  await button(page, "三维视图").click();
  await ready(page, id, 6);

  await simulateMetadataWinner(page);
  await button(page.locator(".block-actions"), "擦除").click();
  await expect(button(page, "丢弃未保存改动")).toBeVisible();
  await expect(page.locator(".block-detail > code")).toHaveText("minecraft:air");
  const beforeDiscard = await telemetry(page);
  await button(page, "丢弃未保存改动").click();
  await saved(page);
  await ready(page, id, 7);
  const discard = (await telemetry(page)).events.slice(beforeDiscard.events.length);
  const reversed = discard.filter(event => event.name === "chunkMeshBuild");
  assert.ok(reversed.length >= 1 && reversed.length <= 4, JSON.stringify(reversed));
  await button(page, "分层视图").click();
  await inspect(page, target, "minecraft:stone_bricks");

  await button(page, "工程库").click();
  await button(page, "另一张图").click();
  await saved(page);
  await ready(page, "phase3-second", 1);
  await button(page, "分层视图").click();
  await inspect(page, { x: 0, y: 0, z: 0 }, "minecraft:gold_block");
  assert.deepEqual(errors, []);
  assert.equal((await telemetry(page)).counters.sceneBlocksMaterialized ?? 0, 0);
  console.log(JSON.stringify({ chrome: browser.version(), blocks: blocks.length, rebuiltPages: rebuilt.map(event => event.chunkKey),
    inputToFeedbackMs: feedback.at - input.at, inputToGeometryMs: frame.drawnAt - input.at, inputToPersistedMs: persisted.at - input.at,
    dragBaseBuilds: 0, dragBaseUploads: 0, dragShadowBuilds: 0, releasedShadowBuilds: 1, final, pngBytes: cut.length,
    templates: frame.templateCount, redPixels, reversedPages: reversed.map(event => event.chunkKey) }));
  await context.close();
});
