import assert from "node:assert/strict";
import { plannedShellGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import { localWorkspace, button, expect, openWorkflow, saved, withStudioBrowser } from "../agent/browser-harness.mjs";

await withStudioBrowser(async (browser, base) => {
  const context = await browser.newContext({ viewport: { width: 1500, height: 920 } });
  const page = await context.newPage();
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await page.goto(base);
  await saved(page);
  await button(page, "新建建筑").click();
  await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill("Saved workflow views");
  await button(page, "创建工程").click();
  await saved(page);
  const client = await localWorkspace(page, base, "Saved workflow views");

  const board = page.getByRole("complementary", { name: "工作流画板" });
  const shellReview = "review.shell", interiorBuild = "build.interior", interiorReview = "review.interior";
  const stage = id => board.locator(`[data-workflow-node="${id}"]`);
  const status = (id, value) => expect(stage(id)).toHaveAttribute("data-workflow-status", value);
  const step = async (id, expected = "succeeded", action = "继续") => {
    await button(stage(id), action).click();
    await status(id, expected);
    await saved(page);
  };
  async function execute(nodeId, expected, input) {
    await saved(page);
    const { run } = await client.read("domain_call", { domain: "workflow", action: "get", args: {  } });
    const { projectId, revision, contextRevision } = await client.read("scene_context");
    const result = await client.read("domain_call", { domain: "workflow", action: "step", args: {
      guards: { projectId, revision, contextRevision }, nodeId, action: "execute", input, compact: false,
      opId: crypto.randomUUID(), runId: run.runId, expectedRunVersion: run.runVersion,
    } });
    assert.notEqual(result.run.nodes[nodeId].status, "failed", result.run.nodes[nodeId].error);
    await status(nodeId, expected);
  }
  async function getImage(id) {
    await button(stage(id), "查看图像").click();
    const image = stage(id).getByRole("img");
    await expect(image).toBeVisible();
    return image.evaluate(async element => {
      await element.decode();
      return { viewId: element.closest("[data-workflow-view]").dataset.workflowView,
        src: element.src, width: element.naturalWidth, height: element.naturalHeight };
    });
  }
  const readPngs = () => page.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open("archivox-2-projects");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const request = db.transaction("workflowViews").objectStore("workflowViews").getAll();
      request.onsuccess = () => {
        db.close();
        resolve(request.result.map(row => ({ viewId: JSON.parse(row.id)[3], png: row.image.data }))
          .sort((a, b) => a.viewId.localeCompare(b.viewId)));
      };
      request.onerror = () => { db.close(); reject(request.error); };
    };
  }));

  const launcher = button(page.getByRole("navigation", { name: "工作室导航" }), "工作流画板");
  await openWorkflow(client, plannedShellGraph(), { humanApproval: true });
  await launcher.click();
  await execute("plan.shell", "awaiting_review", {});
  await step("plan.shell", "succeeded", "确认地块规划");
  await execute("build.shell", "succeeded", { jobs: [{ partId: "shell", guideId: "plot",
    code: 'voxel.box(0,0,0,7,0,7,"minecraft:stone"); voxel.box(0,1,7,7,3,7,"minecraft:stone")' }] });
  assert.deepEqual(await readPngs(), []);
  await step(shellReview, "awaiting_review");
  const exteriorSelect = stage(shellReview).getByRole("combobox", { name: "候选视图" });
  const exteriorView = await exteriorSelect.inputValue();
  const historicalView = await exteriorSelect.locator("option").filter({ hasText: "立面 · Front elevation" }).getAttribute("value");
  const automaticThumbnail = stage(shellReview).locator("[data-view-thumbnail]").last();
  await automaticThumbnail.scrollIntoViewIfNeeded();
  const thumbnailViewId = await automaticThumbnail.getAttribute("data-view-thumbnail");
  assert.notEqual(thumbnailViewId, exteriorView);
  assert.notEqual(thumbnailViewId, historicalView);
  await expect.poll(async () => (await readPngs()).map(row => row.viewId)).toContain(thumbnailViewId);
  const exterior = await getImage(shellReview);
  await step(shellReview, "succeeded", "批准");
  await exteriorSelect.selectOption(historicalView);
  const approvedExterior = await getImage(shellReview);
  await exteriorSelect.selectOption(exteriorView);
  const { run: { shellLock } } = await client.read("domain_call", { domain: "workflow", action: "get", args: {  } });
  const entry = { x: 3, y: 1, z: 0 };
  await execute("plan.rooms", "awaiting_review", { interior: {
    baseMarker: shellLock.baseMarker, entry,
    guides: [{ guideId: "room", kind: "room", name: "Room",
      boxes: [{ min: { x: 0, y: 1, z: 0 }, max: { x: 7, y: 3, z: 7 } }] }],
    portals: [{ portalId: "door", from: "room", to: "outside", position: entry, facing: "-z" }],
    clearances: [], mechanicalAxes: [], permits: [],
  } });
  await step("plan.rooms");
  await execute(interiorBuild, "succeeded", { jobs: [{ partId: "bench", guideId: "room",
    code: 'voxel.block(2,1,2,"minecraft:oak_planks")' }] });
  await step(interiorReview, "awaiting_review");
  const interiorSelect = stage(interiorReview).getByRole("combobox", { name: "候选视图" });
  const interiorView = await interiorSelect.locator("option").filter({ hasText: "内景 ·" }).first().getAttribute("value");
  await interiorSelect.selectOption(interiorView);
  const interior = await getImage(interiorReview);
  await step(interiorReview, "succeeded", "批准");

  const requested = [exterior, approvedExterior, interior].map(image => {
    assert.equal(image.width, 768);
    assert.equal(image.height, 768);
    assert.match(image.src, /^data:image\/png;base64,iVBORw0KGgo/u);
    return { viewId: image.viewId, png: image.src.split(",")[1] };
  }).sort((a, b) => a.viewId.localeCompare(b.viewId));
  const thumbnailIds = id => stage(id).locator("[data-view-thumbnail]")
    .evaluateAll(tiles => tiles.map(tile => tile.dataset.viewThumbnail));
  const exteriorTiles = await thumbnailIds(shellReview);
  const interiorTiles = await thumbnailIds(interiorReview);
  async function assertCached(includes, allowedTiles) {
    const rows = await readPngs();
    const ids = includes.map(row => row.viewId);
    assert.deepEqual(rows.filter(row => ids.includes(row.viewId)), includes);
    assert.ok(rows.every(row => ids.includes(row.viewId) || allowedTiles.includes(row.viewId)));
  }
  await assertCached(requested, [...exteriorTiles, ...interiorTiles]);
  assert.deepEqual(await getImage(shellReview), exterior);

  await page.addInitScript(() => {
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    window.restoreRender = () => { HTMLCanvasElement.prototype.toBlob = toBlob; };
    HTMLCanvasElement.prototype.toBlob = () => { throw new Error("A saved workflow view must not render again"); };
  });
  await page.reload();
  await saved(page);
  await launcher.click();
  await expect(board).toContainText("工作流已完成");
  assert.deepEqual(await getImage(shellReview), exterior);
  await interiorSelect.selectOption(interiorView);
  assert.deepEqual(await getImage(interiorReview), interior);
  await assertCached(requested, [...exteriorTiles, ...interiorTiles]);

  // Clear a single cached view and request it again from the approved history position.
  await page.evaluate(viewId => new Promise((resolve, reject) => {
    const open = indexedDB.open("archivox-2-projects");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("workflowViews", "readwrite");
      const store = tx.objectStore("workflowViews");
      const request = store.getAllKeys();
      request.onsuccess = () => {
        for (const key of request.result) if (JSON.parse(key)[3] === viewId) store.delete(key);
      };
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }), historicalView);
  assert.ok(!(await readPngs()).some(image => image.viewId === historicalView));
  await page.evaluate(() => window.restoreRender());
  await exteriorSelect.selectOption(historicalView);
  assert.deepEqual(await getImage(shellReview), approvedExterior);
  await assertCached(requested, [...exteriorTiles, ...interiorTiles]);

  await button(stage(interiorBuild), "重跑").click();
  await status(interiorReview, "stale");
  await expect(button(stage(interiorReview), "查看图像")).toBeDisabled();
  await assertCached(requested.filter(image => image.viewId !== interior.viewId), exteriorTiles);
  await button(board, "归档当前运行").click();
  await button(board, "确认归档").click();
  await expect(button(board, "创建工作流")).toBeVisible();
  assert.deepEqual(await readPngs(), []);
  console.log("Saved views passed for on-demand and thumbnail caches, unchanged PNG bytes after reload, cache backfill, stale cleanup, and archive.");
  await context.close();
});
