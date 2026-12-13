import { approveLayout, observeSceneReads, png, workflowActions } from "./workflow-cutaway-fixture.mjs";
import { writeVerifyMarker } from "../verify-marker.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { authoredShellGraph } from "../studio/workflow-semantic-fixtures.mjs";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { authorizeWorkspace, button, expect, openWorkflow, saved, withStudioBrowser } from "./browser-harness.mjs";

function mosaicFixture(title) {
  const width = 200;
  const length = 200;
  const palette = ["stone_bricks", "cobblestone", "bricks", "red_nether_bricks", "granite", "diorite", "andesite",
    "oak_planks", "spruce_planks", "dark_oak_planks", "acacia_planks", "cherry_planks", "crimson_planks", "warped_planks",
    "red_glazed_terracotta", "yellow_glazed_terracotta", "blue_glazed_terracotta", "orange_glazed_terracotta", "moss_block",
    "red_wool", "yellow_wool", "white_wool", "purple_wool", "cyan_wool", "grass_block", "sandstone", "red_sandstone",
    "polished_blackstone", "prismarine", "dark_prismarine", "oxidized_copper", "gold_block"];
  let seed = 0x73320ff3;
  const blocks = Array.from({ length: width * length }, (_, index) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return { x: index % width, y: (seed >>> 8) % 3, z: Math.floor(index / width),
      state: "minecraft:" + palette[(seed >>> 0) % palette.length] };
  });
  const snapshot = new SceneHistory(blocks).exportSnapshot();
  return Buffer.from(encodeProjectFile({ sourceProjectId: "textured-mosaic", sourceRevision: 1, title,
    size: { width, height: 3, length }, snapshot, assets: [] }));
}

async function exerciseSmallDelta(browser, base, layers) {
  const width = 100, length = 100;
  const size = { width, height: layers + 4, length };
  const count = width * length * layers;
  const title = `Slab ${count}`;
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await observeSceneReads(page);
    await page.goto(base);
    await saved(page);
    const blocks = Array.from({ length: count }, (_, i) => ({
      x: i % width, y: Math.floor(i / (width * length)), z: Math.floor(i / width) % length, state: "minecraft:stone",
    }));
    const bytes = encodeProjectFile({ sourceProjectId: "slab", sourceRevision: 0, title, size,
      snapshot: { formatVersion: 1, base: blocks, edits: [], cursor: 0, revision: 0 }, assets: [] });
    await page.locator('input[type="file"][accept*=".voxelproj"]').setInputFiles({
      name: "slab.voxelproj", mimeType: "application/octet-stream", buffer: Buffer.from(bytes),
    });
    await button(page, "作为独立副本打开").click();
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible({ timeout: 120_000 });
    await saved(page);
    const client = await authorizeWorkspace(page, base, title);
    const { step } = workflowActions(client);
    await openWorkflow(client, authoredShellGraph({ interior: false }), { humanApproval: true });
    const guide = { guideId: "cap", kind: "mass", name: "Cap",
      boxes: [{ min: { x: 0, y: 0, z: 0 }, max: { x: 18, y: layers + 2, z: 18 } }] };
    await step("plan.shell", "execute", { macro: { front: "+z", storeys: [], guides: [guide] } });
    await approveLayout(page, "plan.shell");
    const built = await step("build.shell", "execute", { jobs: [{ partId: "cap", guideId: "cap", code: `voxel.block(15,${layers},15,"red_concrete");` }] });
    const { candidateId } = built.artifacts["build.shell"].candidate;
    const { revision, blockCount } = await client.read("scene_state");
    assert.equal(blockCount, count);
    const counters = () => page.evaluate(() => sceneReadCounts());
    const cold = await counters();
    const firstEvent = await page.evaluate(() => __VS_PERF_DATA__.snapshot().events.length);
    const inspect = target => client.read("scene_inspect", target);
    const started = performance.now();
    assert.equal((await inspect({ candidateId })).blockCount, count + 1);
    const inspectMs = Math.round(performance.now() - started);
    const warm = await counters();
    assert.equal(warm.arrays, cold.arrays);
    assert.equal(warm.overlays, cold.overlays + 1);
    const focus = { from: { x: 12, y: layers - 2, z: 12 }, to: { x: 18, y: layers, z: 18 } };
    const pairMs = [];
    for (const [i, axis] of ["x", "y", "z", "x", "y", "z"].entries()) {
      const pairStart = performance.now();
      const view = { camera: i % 2 ? "top" : "isometric", width: 640, height: 360, focus,
        section: { axis, value: axis === "y" ? layers : 15 } };
      const render = target => client.call("scene_render", { source: "scene", view, ...target });
      const committed = await render({ revision });
      const candidate = await render({ candidateId });
      assert.equal(candidate.structuredContent.candidateId, candidateId);
      assert.notDeepEqual(png(committed), png(candidate));
      pairMs.push(Math.round(performance.now() - pairStart));
    }
    assert.equal((await inspect({ revision })).blockCount, count);
    const end = await counters();
    assert.deepEqual(end, warm);
    const geometry = await page.evaluate(first => {
      const events = __VS_PERF_DATA__.snapshot().events.slice(first);
      const capture = events.filter(e => e.renderTarget === "capture");
      const peak = field => capture.reduce((max, event) => Math.max(max, event[field] ?? 0), 0);
      return {
        viewportBuilds: events.filter(e => e.renderTarget === "viewport" && e.name === "geometryBuild").length,
        captureRenderers: new Set(capture.map(e => e.rendererId)).size,
        captureGeometryBuilds: capture.filter(e => e.name === "geometryBuild").length,
        peakCaptureCpuBufferBytes: peak("cpuGeometryBufferBytes"),
        peakCaptureGpuBufferBytes: peak("gpuGeometryBufferBytes"),
        jsHeapUsedBytes: performance.memory?.usedJSHeapSize,
      };
    }, firstEvent);
    assert.equal(geometry.viewportBuilds, 0);
    console.log(JSON.stringify({ baseBlocks: count, changed: 1, inspectMs, pairMs, ...geometry,
      wholeSceneArrays: end.arrays - cold.arrays, coldRunRows: warm.runRows - cold.runRows,
      warmRunRows: end.runRows - warm.runRows, candidateOverlays: end.overlays - cold.overlays }));
  } finally {
    await context.close();
  }
}

await withStudioBrowser(async (browser, base) => {
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const title = "高细节方块马赛克";
  await page.goto(base);
  await saved(page);
  await page.locator('input[type="file"][accept*=".voxelproj"]').setInputFiles({
    name: "mosaic.voxelproj", mimeType: "application/octet-stream", buffer: mosaicFixture(title),
  });
  await button(page, "作为独立副本打开").click();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await saved(page);
  const { call, read } = await authorizeWorkspace(page, base, title);
  const state = await read("scene_state");
  assert.equal(state.blockCount, 40_000);
  const [artifact, result] = await Promise.all([
    page.waitForEvent("download"),
    call("scene_render", { revision: state.revision, source: "scene", opId: crypto.randomUUID(), download: true, view: {
      width: 2400, height: 2400, fov: 36,
      pose: { position: { x: 129, y: 235, z: 175 }, target: { x: 100, y: 1, z: 100 } },
    } }),
  ]);
  assert.equal(artifact.suggestedFilename(), title + ".png");
  const downloaded = await readFile(await artifact.path());
  const image = result.content.find(entry => entry.type === "image");
  assert.equal(image?.mimeType, "image/png");
  assert.equal(result.structuredContent.downloaded, true);
  assert.equal(result.structuredContent.width, 2400);
  assert.equal(result.structuredContent.height, 2400);
  assert.deepEqual(Buffer.from(image.data, "base64"), downloaded);
  assert.equal(downloaded.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(downloaded.readUInt32BE(16), 2400);
  assert.equal(downloaded.readUInt32BE(20), 2400);
  assert.ok(downloaded.length > 2 * 1024 * 1024, `PNG was only ${downloaded.length} bytes`);
  assert.ok(downloaded.length <= 24 * 1024 * 1024);
  console.log(`Chrome MCP rendered and downloaded a byte-identical 2400×2400 PNG (${downloaded.length} bytes).`);
  await page.context().close();
  for (const layers of [41, 101]) await exerciseSmallDelta(browser, base, layers);
});

await writeVerifyMarker(import.meta.url);
