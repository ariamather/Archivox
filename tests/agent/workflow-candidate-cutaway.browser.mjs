import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { writeVerifyMarker } from "../verify-marker.mjs";
import { authorizeWorkspace, button, expect, saved, withStudioBrowser } from "./browser-harness.mjs";
import { observeSceneReads, png, startPlot, workflowActions } from "./workflow-cutaway-fixture.mjs";

const point = (x, y, z) => ({ x, y, z });
const room = { from: point(2, 0, 2), to: point(8, 4, 8) };
const routes = [
  { name: "Across divider", from: point(3, 1, 3), to: point(3, 1, 7) },
  { name: "Inside entry", from: point(3, 1, 3), to: point(6, 1, 3) },
];
const jobs = [
  { partId: "room", code: [
    'voxel.box(2,0,2,8,0,8,"quartz_block"); voxel.box(2,4,2,8,4,8,"quartz_block");',
    'voxel.box(2,1,2,2,3,8,"stone"); voxel.box(8,1,2,8,3,8,"stone");',
    'voxel.box(3,1,2,7,3,2,"stone"); voxel.box(3,1,8,7,3,8,"stone");',
    'voxel.box(4,1,6,6,1,7,"red_concrete");',
  ].join("\n") },
  { partId: "divider", code: 'voxel.box(3,1,5,7,3,5,"bricks"); voxel.block(12,3,12,"stone");' },
];
const views = [
  { camera: "isometric", section: { axis: "y", value: 1 } },
  { camera: "top", section: { from: room.from, to: point(8, 1, 8) } },
  { pose: { position: point(5, 2.7, 3.5), target: point(5, 1.3, 7) } },
].map(view => ({ width: 640, height: 360, focus: room, ...view }));

const checked = { status: "checked", complete: true, count: 0, blocks: 0, examples: [], truncated: false };
const looseBlock = point(12, 3, 12);
const detached = { ...checked, count: 1, blocks: 1,
  examples: [{ blocks: 1, bounds: { min: looseBlock, max: looseBlock }, position: looseBlock }] };

async function redPixels(page, frame) {
  return page.evaluate(async data => {
    const image = await createImageBitmap(new Blob([Uint8Array.fromBase64(data)], { type: "image/png" }));
    const ctx = new OffscreenCanvas(image.width, image.height).getContext("2d");
    ctx.drawImage(image, 0, 0);
    image.close();
    const { data: rgba } = ctx.getImageData(80, 45, 480, 270);
    let red = 0;
    for (let i = 0; i < rgba.length; i += 4) if (rgba[i] > Math.max(rgba[i+1], rgba[i+2]) + 35) red++;
    return red;
  }, png(frame).toString("base64"));
}

// Hold the completion of the first durable stamp at the browser save boundary. The real
// transaction has already finished, so the second tab can write through normal MCP.
async function holdSaveClaim(page) {
  await page.evaluate(() => {
    const prototype = IDBTransaction.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "oncomplete");
    const release = Promise.withResolvers(), entered = Promise.withResolvers();
    window.claimEntered = entered.promise;
    window.releaseClaim = release.resolve;
    Object.defineProperty(prototype, "oncomplete", { ...descriptor, set(callback) {
      const stamp = this.mode === "readonly" && this.objectStoreNames.length === 2 &&
        this.objectStoreNames.contains("workflowRuns") && document.querySelector('a[download$=".png"]');
      if (!stamp) return descriptor.set.call(this, callback);
      Object.defineProperty(prototype, "oncomplete", descriptor);
      descriptor.set.call(this, async event => {
        entered.resolve();
        await release.promise;
        callback.call(this, event);
      });
    } });
  });
}

await withStudioBrowser(async (browser, base) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await observeSceneReads(page);
  await page.goto(base);
  await saved(page);
  const title = "Candidate cutaway";
  await button(page, "新建建筑").click();
  await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill(title);
  await button(page, "创建工程").click();
  await saved(page);
  const { client, step, get } = await startPlot(page, base, title);
  const built = await step("build.whole", "execute", { jobs });
  const id = built.artifacts["build.whole"].candidate.candidateId;
  assert.equal(built.artifacts["review.finish"]?.report, undefined);
  const { revision, projectId } = await client.read("scene_state");
  const getRun = (runId, expectedError = false) => client.read("domain_call",
    { domain: "workflow", action: "get", args: { runId } }, expectedError);
  assert.deepEqual(await getRun(built.runId), await get());
  const mismatch = await getRun("different-run", true);
  assert.equal(mismatch.error.code, "project_conflict");
  assert.equal(mismatch.run, undefined);
  assert.ok(!JSON.stringify(mismatch).includes(built.runId));
  const render = (target, view, extra = {}) => client.call("scene_render", { source: "scene", ...target, view, ...extra });
  const inspect = target => client.read("scene_inspect", { ...target, routes });
  async function unchanged() {
    const { blockCount, history, revision, view } = await client.read("scene_state");
    const viewport = await client.read("scene_render", { source: "viewport", revision });
    return { blockCount, history, revision, view, camera: viewport.cameraPose, version: (await get()).run.runVersion };
  }
  async function cutaway(candidateId, reachable, clusters) {
    const before = await unchanged();
    const beforeReads = await page.evaluate(() => sceneReadCounts());
    const report = await inspect({ candidateId });
    assert.deepEqual([report.candidateId, report.projectId, report.runId, report.revision], [candidateId, projectId, built.runId, revision]);
    assert.deepEqual(report.routes.map(r => r.reachable), [reachable, true]);
    assert.deepEqual(report.floating_clusters, clusters);
    assert.ok(report.blockCount > before.blockCount);
    const committed = await inspect({ revision });
    const current = await client.read("scene_inspect");
    assert.deepEqual(current, await client.read("scene_inspect", { revision }));
    assert.equal(current.blockCount, before.blockCount);
    assert.equal(current.candidateId, undefined);
    assert.deepEqual(committed.routes.map(r => r.reachable), [false, false]);
    assert.deepEqual(committed.floating_clusters, checked);
    const frames = [];
    const warm = await page.evaluate(() => sceneReadCounts());
    assert.equal(warm.arrays, beforeReads.arrays);
    for (const view of views) {
      const previous = await render({ revision }, view);
      const frame = await render({ candidateId }, view);
      const binding = frame.structuredContent;
      assert.deepEqual([binding.candidateId, binding.runId, binding.projectId, binding.revision, binding.previewId],
        [candidateId, built.runId, projectId, revision, null]);
      assert.notDeepEqual(png(previous), png(frame));
      if (view.section) assert.ok(await redPixels(page, frame) > await redPixels(page, previous) + 50);
      frames.push(png(frame));
    }
    assert.deepEqual(await page.evaluate(() => sceneReadCounts()), warm);
    assert.deepEqual(await unchanged(), before);
    return { report, frames };
  }

  const preReport = await cutaway(id, false, detached);
  for (const [name, args] of [["scene_inspect", {}], ["scene_render", { source: "scene" }]]) {
    const result = await client.read(name, { ...args, revision, previewId: id }, true);
    assert.equal(result.error.code, "preview_expired");
  }
  const writer = await context.newPage();
  await writer.goto(base);
  await saved(writer);
  const other = await authorizeWorkspace(writer, base, title);
  const actions = workflowActions(other);
  assert.deepEqual(await other.read("scene_inspect", { candidateId: id, routes }), preReport.report);
  // Keep notifications back until the stale reader has tried to deliver or save.
  await writer.evaluate(() => {
    const post = BroadcastChannel.prototype.postMessage, queued = [];
    BroadcastChannel.prototype.postMessage = function (value) { queued.push(() => post.call(this, value)); };
    window.publishChanges = () => queued.splice(0).forEach(send => send());
  });
  const posted = Promise.withResolvers(), drop = Promise.withResolvers();
  await page.route("**/studio/result", async route => {
    if (route.request().postDataJSON().result?.candidateId === id) {
      posted.resolve();
      await drop.promise;
      await route.abort("failed");
    } else await route.continue();
  }, { times: 1 });
  const reading = client.call("scene_render", { source: "scene", candidateId: id, view: views[0] }, true);
  await Promise.race([posted.promise, reading.then(() => { throw Error("Candidate image escaped the delivery barrier"); })]);
  const reviewed = await actions.step("review.finish", "execute");
  drop.resolve();
  const stale = await reading;
  assert.equal(stale.structuredContent.error.code, "workflow_candidate_changed");
  assert.ok(stale.content.every(item => item.type === "text"));
  async function pollRunVersion() {
    const result = await client.rpc("tools/call", { name: "domain_call", arguments: { domain: "workflow", action: "get", args: {} } });
    if (result.isError) {
      assert.equal(result.structuredContent?.error?.message, "Workflow changed. Read the current workflow.");
      return null;
    }
    return result.structuredContent.run.runVersion;
  }
  await writer.evaluate(() => publishChanges());
  await expect.poll(pollRunVersion).toBe(reviewed.runVersion);
  assert.equal(reviewed.nodes["review.finish"].status, "awaiting_review");
  const pending = await cutaway(id, false, detached);
  assert.deepEqual(pending, preReport);

  let downloads = 0;
  page.on("download", () => downloads++);
  const download = { download: true, opId: "keep-room-cut" };
  const [file, initial] = await Promise.all([page.waitForEvent("download"), render({ candidateId: id }, views[0], download)]);
  assert.deepEqual(await readFile(await file.path()), png(initial));
  assert.deepEqual(png(initial), pending.frames[0]);
  assert.equal(initial.structuredContent.receipt.status, "committed");
  await holdSaveClaim(page);
  const saving = client.call("scene_render", { source: "scene", candidateId: id, view: views[1], download: true, opId: "racing-save" }, true);
  await Promise.race([page.evaluate(() => claimEntered), saving.then(() => { throw Error("Download escaped claim barrier"); })]);
  const rerun = await actions.step("review.finish", "rerun", { partIds: ["divider"] });
  await page.evaluate(() => releaseClaim());
  assert.equal((await saving).structuredContent.error.code, "workflow_candidate_changed");
  assert.equal(downloads, 1);
  await writer.evaluate(() => publishChanges());
  await expect.poll(pollRunVersion).toBe(rerun.runVersion);
  async function unavailable(candidateId) {
    for (const [name, args] of [["scene_inspect", { candidateId }], ["scene_render", { source: "scene", candidateId }]]) {
      const { error } = await client.read(name, args, true);
      assert.equal(error.code, "workflow_candidate_unavailable");
    }
  }
  await unavailable(id);
  const fixed = await step("build.whole", "execute", { jobs: [{ partId: "divider",
    code: 'voxel.box(4,1,5,7,3,5,"bricks"); voxel.box(12,0,12,12,3,12,"stone");' }] });
  const next = fixed.artifacts["build.whole"].candidate.candidateId;
  assert.notEqual(next, id);
  await unavailable(id);
  const replacement = await cutaway(next, true, checked);
  const finalReview = await step("review.finish", "execute");
  const { views: savedViews } = finalReview.artifacts["review.finish"].report;
  const evidence = { domain: "workflow", action: "view", args: { runId: built.runId, candidateId: next, viewId: savedViews[0].viewId } };
  const savedView = await client.call("domain_call", evidence);
  assert.equal(savedView.structuredContent.candidateId, next);
  await step("review.finish", "approve", { candidateId: next, verdict: "pass" });
  const approved = await client.read("scene_state");
  assert.equal(approved.revision, revision + 1);
  const report = await inspect({ revision: approved.revision });
  assert.deepEqual(await client.read("scene_inspect"), await client.read("scene_inspect", { revision: approved.revision }));
  const staleRevision = await client.read("scene_inspect", { revision }, true);
  assert.match(staleRevision.error.message, /工程修订已改变/);
  for (const key of ["blockCount", "bounds", "materials", "routes", "parts", "floating_clusters"]) assert.deepEqual(report[key], replacement.report[key]);
  for (const [i, view] of views.entries()) assert.deepEqual(png(await render({ revision: approved.revision }, view)), replacement.frames[i]);
  await unavailable(next);
  const retained = await client.call("domain_call", evidence);
  assert.equal(retained.structuredContent.viewId, savedViews[0].viewId);
  assert.deepEqual(png(retained), png(savedView));
  const replay = await render({ candidateId: id }, views[0], download);
  assert.deepEqual([replay.structuredContent.replayed, replay.structuredContent.candidateId, replay.structuredContent.runId,
    replay.structuredContent.revision, replay.content.map(i => i.type)], [true, id, built.runId, revision, ["text"]]);
  assert.equal(downloads, 1);
  console.log("Paired candidate cutaways, route repair, stale delivery and save claim, and single bound download passed.");
}, { hostedOAuth: true });
await writeVerifyMarker(import.meta.url);
