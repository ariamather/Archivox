import assert from "node:assert/strict";
import test from "node:test";
import { sandbox, openPage } from "./workflow-service-harness.mjs";
import { viteFsUrl } from "../support/test-host.mjs";
import { plannedShellGraph, plannedWholeGraph, strictPhotoGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";

const fixture = viteFsUrl(new URL("./workflow-read-fixture.mjs", import.meta.url));

async function pending(t, jobs = [{ partId: "a", code: 'voxel.block(1,0,1,"stone")' }, { partId: "b", code: 'voxel.block(2,0,1,"bricks")' }]) {
  const { context } = await sandbox(t);
  await context.addInitScript(() => { globalThis.__VS_PERF__ = true; });
  const page = await openPage(context);
  const id = await page.evaluate(async ({ fixture, graph, jobs }) => {
    await seed({ width: 32, height: 8, length: 32 }, false, []);
    await create(graph, { humanApproval: true });
    await step("plan.plot");
    await approve("plan.plot");
    await step("build.whole", "configure", { maxRetries: 8 }, "user");
    window.jobs = jobs;
    await step("build.whole", "execute", { jobs });
    const candidate = (await persisted()).artifacts["build.whole"].candidate;
    await (await import(fixture)).installReader();
    window.counts = () => {
      const { counters } = window.__VS_PERF_DATA__.snapshot();
      return { ...reader.counters, overlays: counters.workflowCandidateOverlays ?? 0, materialized: counters.sceneBlocksMaterialized ?? 0 };
    };
    window.rejectCode = promise => promise.then(() => null, e => e.code ?? e.message);
    return candidate.candidateId;
  }, { fixture, graph: plannedWholeGraph(), jobs });
  return { page, context, id };
}

function delta(after, before) {
  return Object.fromEntries(Object.entries(after).map(([key, value]) => [key, value - before[key]]));
}

test("published workflow candidates reuse shared pages before and after inspection and reject both repair lifecycles", async t => {
  const { page, id } = await pending(t);
  const result = await page.evaluate(async id => {
    const start = counts();
    const cold = await reader.get({});
    const afterCold = counts();
    const coldAgain = await reader.get({ compact: true });
    const afterColdAgain = counts();
    const run = await reader.publish();
    const base = reader.binding;
    const before = counts();
    const report = await reader.inspect(id);
    const png = await reader.render(id);
    const full = await reader.get({ projectionNodeId: "build.whole" });
    const compact = await reader.get({ compact: true });
    const committed = await reader.inspect();
    const after = counts();
    await step("review.finish");
    const reviewed = await reader.publish();
    const still = await reader.inspect(id);
    const sameRoot = base.pageRoot === reader.binding.pageRoot;
    await step("review.finish", "rerun", { partIds: ["a"] });
    await reader.publish();
    const rejectedPartial = await rejectCode(reader.inspect(id));
    await step("build.whole", "execute", { jobs: [{ partId: "a", code: 'voxel.block(1,0,1,"glass")' }] });
    const replacement = (await reader.publish()).artifacts["build.whole"].candidate.candidateId;
    const replaced = await rejectCode(reader.inspect(id));
    const partial = await reader.inspect(replacement);
    const narrowed = { contextRevision: 1, writeRange: { min: { x: 20, y: 0, z: 20 }, max: { x: 31, y: 4, z: 31 } } };
    reader.scope(narrowed);
    const outside = await rejectCode(reader.inspect(replacement));
    reader.scope(scope);
    await step("build.whole", "rerun");
    await reader.publish();
    const rejectedFull = await rejectCode(reader.inspect(replacement));
    return { cold: cold.run.runVersion, coldAgain: coldAgain.run.runVersion, start, afterCold, afterColdAgain, before, after,
      reported: [report.runId, report.candidateId, report.revision, report.blockCount], rendered: [png.runId, png.candidateId, png.revision,
        png.image.data.slice(0, 8)], runId: run.runId, revision: base.head.generation, phase: run.currentInstance,
      versions: [run.runVersion, full.run.runVersion, compact.run.runVersion, reviewed.runVersion],
      still: still.candidateId, sameRoot, committed: committed.blockCount, rejectedPartial, replaced, replacement,
      materials: partial.materials.map(m => m.id), outside, rejectedFull };
  }, id);
  assert.equal(result.phase, "review.finish");
  assert.equal(result.cold, result.coldAgain);
  assert.equal(delta(result.afterCold, result.start).runs, 1);
  assert.equal(delta(result.afterColdAgain, result.afterCold).runs, 0);
  assert.deepEqual(delta(result.after, result.before), { runs: 0, histories: 0, keys: 4, arrays: 0, saves: 0, overlays: 1, materialized: 0 });
  assert.deepEqual(result.reported, [result.runId, id, result.revision, 2]);
  assert.deepEqual(result.rendered, [result.runId, id, result.revision, "iVBORw0K"]);
  assert.equal(result.committed, 0);
  assert.equal(result.versions[0], result.versions[1]);
  assert.equal(result.versions[0], result.versions[2]);
  assert.ok(result.versions[3] > result.versions[0]);
  assert.equal(result.sameRoot, true);
  assert.equal(result.still, id);
  assert.notEqual(result.replacement, id);
  assert.deepEqual(result.materials.sort(), ["minecraft:bricks", "minecraft:glass"]);
  for (const key of ["rejectedPartial", "replaced", "outside", "rejectedFull"]) assert.equal(result[key], "workflow_candidate_unavailable", key);
  t.diagnostic(JSON.stringify({ coldRunRows: 1, warm: delta(result.after, result.before) }));
});

test("delayed cross-window approval invalidates a candidate at image delivery and download claim", async t => {
  const { page, context, id } = await pending(t);
  const writer = await openPage(context);
  await writer.evaluate(async () => { await reload(); await step("review.finish"); });
  await page.evaluate(async id => {
    await reader.publish();
    reader.hold("decoration");
    reader.hold("save");
    window.readResult = rejectCode(reader.render(id));
    await Promise.race([reader.entered("decoration"), readResult.then(e => { throw Error(String(e)); })]);
    window.saveResult = rejectCode(reader.render(id, { download: true, opId: "stale-download" }));
    await Promise.race([reader.entered("save"), saveResult.then(e => { throw Error(String(e)); })]);
  }, id);
  await writer.evaluate(async () => { await approve("review.finish"); });
  const rejected = await page.evaluate(async id => {
    const published = reader.binding.workflow.candidateId;
    reader.release("save");
    reader.release("decoration");
    return { published, image: await readResult, download: await saveResult, stale: await rejectCode(reader.inspect(id)), saves: reader.counters.saves };
  }, id);
  assert.deepEqual(rejected, { published: id, image: "workflow_candidate_changed", download: "workflow_candidate_changed",
    stale: "workflow_candidate_unavailable", saves: 0 });
  await page.evaluate(async () => { await reload(); await reader.open(); await reader.publish(); });
  assert.equal(await page.evaluate(id => rejectCode(reader.inspect(id)), id), "workflow_candidate_unavailable");
});

test("workflow-only archive and resource replacement revoke an in-flight candidate", async t => {
  const { page, context, id } = await pending(t);
  const runId = await page.evaluate(async id => {
    const { runId } = await reader.publish();
    reader.hold("decoration");
    window.pendingRead = rejectCode(reader.inspect(id));
    await Promise.race([reader.entered("decoration"), pendingRead.then(e => { throw Error(String(e)); })]);
    reader.changeResources();
    reader.release("decoration");
    const result = await reader.dispatch("domain_call", { domain: "workflow", action: "get", args: { runId } },
      new AbortController().signal, check => { window.checkWorkflowDelivery = check; });
    if (result.run.runId !== runId) throw new Error("The pinned workflow ID changed.");
    return runId;
  }, id);
  assert.match(await page.evaluate(() => pendingRead), /方块资源/);
  const writer = await openPage(context);
  await writer.evaluate(async () => {
    await reload();
    const { archiveWorkflowRun } = await import("/src/workflowStorage.ts");
    await archiveWorkflowRun(read().projectId, (await persisted()).runVersion);
  });
  assert.equal(await page.evaluate(id => rejectCode(reader.inspect(id)), id), "workflow_candidate_unavailable");
  await page.evaluate(() => reader.publish());
  assert.equal(await page.evaluate(id => rejectCode(reader.inspect(id)), id), "workflow_candidate_unavailable");
  assert.equal(await page.evaluate(async () => (await reader.get({ compact: true })).run), null);
  const archived = await page.evaluate(async runId => {
    const error = await reader.get({ runId }).then(() => null, e => ({ code: e.code, message: e.message }));
    return { error, delivery: await rejectCode(checkWorkflowDelivery()) };
  }, runId);
  assert.equal(archived.error.code, "project_conflict");
  assert.match(archived.error.message, /Workflow or project changed/);
  assert.match(archived.delivery, /Workflow changed/);

  const nextId = await writer.evaluate(async () => {
    const graph = { instances: [{ id: "brief", typeId: "brief", config: {} }], edges: [] };
    return (await create(graph)).run.runId;
  });
  assert.notEqual(nextId, runId);
  const replacement = await page.evaluate(async ({ runId, nextId }) => {
    await reader.publish();
    const current = await reader.get({ runId: nextId });
    const error = await reader.get({ runId }).then(() => null, e => ({ code: e.code, message: e.message, current: e.current }));
    return { runId: current.run.runId, error };
  }, { runId, nextId });
  assert.equal(replacement.runId, nextId);
  assert.equal(replacement.error.code, "project_conflict");
  assert.match(replacement.error.message, /Workflow or project changed/);
  assert.ok(!JSON.stringify(replacement.error).includes(nextId));
});

test("an unchanged rebuild shares base pages, keeps its PNG binding and replays one download after approval", async t => {
  const { page } = await pending(t);
  const result = await page.evaluate(async () => {
    await step("review.finish");
    await approve("review.finish");
    await step("build.whole", "rerun");
    await step("build.whole", "execute", { jobs: jobs.map(j => ({ ...j, replacePart: true })) });
    await reader.open();
    const run = await reader.publish();
    const candidate = run.artifacts["build.whole"].candidate;
    const getImage = extra => reader.render(candidate.candidateId, extra);
    const report = await reader.inspect(candidate.candidateId);
    const image = await getImage();
    const base = await reader.render();
    const input = { download: true, opId: "same-image" };
    const beforeSave = counts();
    const saved = await getImage(input);
    const afterSave = counts();
    const sharesPages = reader.lastRenderShared;
    await step("review.finish");
    await approve("review.finish");
    await reader.open();
    await reader.publish();
    const before = counts();
    const replay = await getImage(input);
    const after = counts();
    return { changes: candidate.changes.length, id: candidate.candidateId, runId: run.runId, sharesPages,
      report: report.blockCount, samePixels: base.image.data === image.image.data && image.image.data === saved.image.data,
      saved: saved.downloaded, beforeSave, afterSave, before, after, replay: [replay.candidateId, replay.runId, replay.revision, replay.replayed, !!replay.image],
      revision: report.revision };
  });
  assert.equal(result.changes, 0);
  assert.ok(result.sharesPages > 0);
  assert.equal(result.report, 2);
  assert.ok(result.samePixels && result.saved);
  assert.deepEqual(result.replay, [result.id, result.runId, result.revision, true, false]);
  const fresh = delta(result.afterSave, result.beforeSave);
  assert.deepEqual({ histories: fresh.histories, arrays: fresh.arrays, materialized: fresh.materialized, runs: fresh.runs,
    overlays: fresh.overlays, saves: fresh.saves }, { histories: 0, arrays: 0, materialized: 0, runs: 0, overlays: 0, saves: 1 });
  assert.equal(result.after.histories, result.before.histories);
  t.diagnostic(JSON.stringify({ freshDownload: fresh, metadataReplay: delta(result.after, result.before) }));
  assert.equal(result.before.saves, 1);
  assert.equal(result.after.saves, 1);
  assert.equal(result.before.overlays, result.after.overlays);
});

test("published layout and reference pages match durable service projections without fetching the active run", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async ({ fixture, graph }) => {
    await seed();
    await plan({ humanApproval: true });
    const { installReader } = await import(fixture);
    await installReader();
    await reader.publish();
    const layout = { layout: { nodeId: "plan.shell", collection: "guides", offset: 0 } };
    const legacyLayout = await invoke("workflow.get", layout);
    const baseline = { ...reader.counters };
    const { guards: layoutGuards, ...publishedLayout } = await reader.get(layout);
    const layoutReads = reader.counters.runs - baseline.runs;
    const { archiveWorkflowRun } = await import("/src/workflowStorage.ts");
    await archiveWorkflowRun(read().projectId, (await persisted()).runVersion);
    await create(graph);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 32;
    const image = { base64: canvas.toDataURL("image/png").split(",")[1], facing: "front" };
    const { nodeId, action, ...guards } = await args("ref.photo");
    await invoke("workflow.attach_reference", { ...guards, image });
    const review = { review: { scopeId: "root" } };
    const legacyReview = await invoke("workflow.get", review);
    await reader.open();
    await reader.publish();
    const before = { ...reader.counters };
    const { guards: reviewGuards, ...publishedReview } = await reader.get(review);
    const projected = await reader.get({ projectionNodeId: "ref.photo" });
    const after = { ...reader.counters };
    return { legacyLayout, publishedLayout, legacyReview, publishedReview, projected: projected.run.runId, layoutReads, before, after };
  }, { fixture, graph: strictPhotoGraph() });
  assert.deepEqual(result.publishedLayout, result.legacyLayout);
  assert.deepEqual(result.publishedReview, result.legacyReview);
  assert.equal(result.layoutReads, 0);
  assert.equal(result.projected, result.legacyReview.runId);
  const reads = delta(result.after, result.before);
  assert.equal(reads.runs, 0);
  assert.equal(reads.arrays, 0);
  assert.equal(reads.keys, 4);
  t.diagnostic(JSON.stringify({ referenceReads: reads }));
});

test("a queued render drops a superseded candidate and an encoded PNG cannot outlive its workflow version", async t => {
  const { page, context, id } = await pending(t);
  const writer = await openPage(context);
  await writer.evaluate(() => reload());
  await page.evaluate(async id => {
    await reader.publish();
    const { detachedCaptures } = await import("/src/agentCapture.ts");
    const gate = Promise.withResolvers(), queued = Promise.withResolvers();
    window.releaseQueue = gate.resolve;
    void detachedCaptures.run(undefined, () => gate.promise);
    const enqueue = detachedCaptures.run;
    detachedCaptures.run = function(...args) {
      this.run = enqueue;
      queued.resolve();
      return enqueue.apply(this, args);
    };
    window.result = rejectCode(reader.render(id));
    await Promise.race([queued.promise, result.then(e => { throw Error(String(e)); })]);
  }, id);
  // The inspection keeps the candidate ID but advances the workflow publication.
  await writer.evaluate(() => step("review.finish"));
  await page.evaluate(async () => { await reader.publish(); releaseQueue(); });
  assert.equal(await page.evaluate(() => result), "workflow_candidate_changed");
  await page.evaluate(async id => {
    const encode = HTMLCanvasElement.prototype.toBlob;
    const encoded = Promise.withResolvers();
    HTMLCanvasElement.prototype.toBlob = function(callback, type, ...rest) {
      if (type !== "image/png") return encode.call(this, callback, type, ...rest);
      HTMLCanvasElement.prototype.toBlob = encode;
      return encode.call(this, blob => { window.deliverEncoded = () => callback(blob); encoded.resolve(); }, type, ...rest);
    };
    window.result = rejectCode(reader.render(id));
    await Promise.race([encoded.promise, result.then(e => { throw Error(String(e)); })]);
  }, id);
  await writer.evaluate(() => step("build.whole", "rerun"));
  await page.evaluate(() => deliverEncoded());
  assert.equal(await page.evaluate(() => result), "workflow_candidate_changed");
});

test("one candidate cell on a large saved base shares every untouched page across inspect and render", async t => {
  const { context } = await sandbox(t);
  await context.addInitScript(() => { globalThis.__VS_PERF__ = true; });
  const page = await openPage(context);
  const graph = structuredClone(plannedShellGraph());
  const instances = graph.instances.slice(0, 3);
  instances[0].config.guides = "authored";
  const ids = new Set(instances.map(node => node.id));
  const result = await page.evaluate(async ({ fixture, graph }) => {
    const blocks = [];
    for (let x = 0; x < 96; x++) for (let z = 0; z < 96; z++) {
      for (let y = 0; y < 4; y++) blocks.push({ x, y: x === 1 && y === 3 && z === 1 ? 4 : y, z, state: "minecraft:stone" });
    }
    await seed({ width: 96, height: 8, length: 96 }, false, [], blocks);
    await create(graph, { humanApproval: true });
    const guide = { guideId: "cap", kind: "mass", name: "Cap",
      boxes: [{ min: { x: 0, y: 0, z: 0 }, max: { x: 3, y: 7, z: 3 } }] };
    await step("plan.shell", "execute", { macro: { front: "+z", storeys: [], guides: [guide] } });
    await approve("plan.shell");
    await step("build.shell", "execute", { jobs: [{ partId: "cap", guideId: "cap", code: 'voxel.block(1,3,1,"glass")' }] });
    await (await import(fixture)).installReader();
    const run = await reader.publish();
    const { candidateId, changes } = run.artifacts["build.shell"].candidate;
    const base = reader.binding.pageRoot;
    const counts = () => {
      const { counters } = window.__VS_PERF_DATA__.snapshot();
      return { ...reader.counters, overlays: counters.workflowCandidateOverlays ?? 0, materialized: counters.sceneBlocksMaterialized ?? 0 };
    };
    const committed = await reader.inspect();
    const before = counts();
    const inspect = await reader.inspect(candidateId);
    const image = await reader.render(candidateId);
    const after = counts();
    const { readProjectHead, saveProjectPatch } = await import("/src/storage.ts");
    const head = await readProjectHead(run.projectId);
    await saveProjectPatch({ head, summary: { title: "Renamed base" }, opId: crypto.randomUUID() });
    const beforeRefresh = counts();
    const refreshed = await reader.publish();
    const afterRefresh = counts();
    const stale = await reader.inspect(candidateId).then(() => null, error => error.code);
    return { before, after, beforeRefresh, afterRefresh, stale, sameRun: refreshed === run, changed: changes.length, pages: [...base.pageKeys()].length, shared: reader.lastRenderShared,
      baseCount: base.blockCount, inspected: inspect.blockCount, image: image.image.mimeType, binding: image.candidateId === candidateId,
      floating: [committed.floating_clusters, inspect.floating_clusters], sameRevision: committed.revision === inspect.revision };
  }, { fixture, graph: { instances, edges: graph.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to)) } });
  assert.equal(result.baseCount, 36_864);
  assert.equal(result.inspected, result.baseCount + 1);
  assert.equal(result.changed, 1);
  assert.deepEqual(result.floating.map(({ count, blocks }) => [count, blocks]), [[1, 1], [0, 0]]);
  assert.ok(result.sameRevision);
  assert.ok(result.pages > 20);
  assert.equal(result.shared, result.pages - 1);
  assert.equal(result.image, "image/png");
  assert.ok(result.binding);
  assert.equal(result.stale, "workflow_candidate_unavailable");
  assert.equal(result.sameRun, true);
  assert.deepEqual(delta(result.afterRefresh, result.beforeRefresh), { runs: 0, histories: 0, keys: 1, arrays: 0, saves: 0, overlays: 0, materialized: 0 });
  const hot = delta(result.after, result.before);
  assert.deepEqual(hot, { runs: 0, histories: 0, keys: 4, arrays: 0, saves: 0, overlays: 1, materialized: 0 });
  t.diagnostic(JSON.stringify({ baseBlocks: result.baseCount, pages: result.pages, shared: result.shared, hot }));
});

test("a candidate can remove owned support without changing the saved scene, its pages or its revision", async t => {
  const { page } = await pending(t, [
    { partId: "support", code: 'voxel.block(15,0,1,"stone")' },
    { partId: "beam", code: 'voxel.box(15,1,1,16,1,1,"stone")' },
  ]);
  const result = await page.evaluate(async () => {
    await step("review.finish");
    await approve("review.finish");
    await step("build.whole", "rerun");
    await step("build.whole", "execute", { jobs: jobs.map(job => ({ ...job,
      code: job.partId === "support" ? "void 0" : job.code, replacePart: true,
    })) });
    await reader.open();
    const run = await reader.publish();
    const { candidateId, changes } = run.artifacts["build.whole"].candidate;
    const root = reader.binding.pageRoot;
    const before = counts();
    const base = await reader.inspect();
    const overlay = await reader.inspect(candidateId);
    const after = counts();
    return { removed: changes.filter(change => change.state === "minecraft:air"), base, overlay,
      sameRoot: root === reader.binding.pageRoot, before, after };
  });
  assert.deepEqual(result.removed, [{ x: 15, y: 0, z: 1, state: "minecraft:air" }]);
  assert.equal(result.base.floating_clusters.count, 0);
  assert.deepEqual(result.overlay.floating_clusters, { status: "checked", complete: true, count: 1, blocks: 2, truncated: false,
    examples: [{ blocks: 2, bounds: { min: { x: 15, y: 1, z: 1 }, max: { x: 16, y: 1, z: 1 } }, position: { x: 15, y: 1, z: 1 } }] });
  assert.equal(result.base.revision, result.overlay.revision);
  assert.ok(result.sameRoot);
  const reads = delta(result.after, result.before);
  assert.deepEqual([reads.arrays, reads.materialized, reads.saves], [0, 0, 0]);
});

test("overlapping refreshes publish the newest durable workflow version when their stamp reads cross", async t => {
  const { page, context, id } = await pending(t);
  await page.evaluate(() => reader.publish());
  const writer = await openPage(context);
  await writer.evaluate(async () => { await reload(); await step("review.finish"); });
  await page.evaluate(async () => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const storage = libraryStorage(), stamp = storage.readWorkflowReadStamp;
    const arrived = [Promise.withResolvers(), Promise.withResolvers()];
    const release = [Promise.withResolvers(), Promise.withResolvers()];
    let next = 0;
    storage.readWorkflowReadStamp = async (...args) => {
      const i = next++;
      arrived[i].resolve();
      if (i === 1) storage.readWorkflowReadStamp = stamp;
      await release[i].promise;
      return stamp(...args);
    };
    window.startRuns = reader.counters.runs;
    const first = reader.publish();
    await arrived[0].promise;
    window.second = reader.publish();
    await arrived[1].promise;
    release[0].resolve();
    window.firstVersion = (await first).runVersion;
    window.finishStamp = release[1].resolve;
  });
  const latest = await writer.evaluate(async () => { await step("build.whole", "rerun"); return (await persisted()).runVersion; });
  const result = await page.evaluate(async id => {
    finishStamp();
    const secondVersion = (await second).runVersion;
    const runReads = reader.counters.runs - startRuns;
    return { firstVersion, secondVersion, published: reader.binding.workflow.runVersion, runReads,
      oldCandidate: await rejectCode(reader.inspect(id)) };
  }, id);
  assert.deepEqual(result, { firstVersion: latest - 1, secondVersion: latest, published: latest, runReads: 2,
    oldCandidate: "workflow_candidate_unavailable" });
});

test("removing the last owned cells renders an empty candidate and preserves the occupied base", async t => {
  const { page } = await pending(t);
  const result = await page.evaluate(async () => {
    await reader.publish();
    const original = await reader.render();
    await step("review.finish");
    await approve("review.finish");
    await step("build.whole", "rerun");
    await step("build.whole", "execute", { jobs: jobs.map(({ partId }) => ({ partId, replacePart: true, code: "void 0" })) });
    await reader.open();
    const run = await reader.publish();
    const { changes, candidateId } = run.artifacts["build.whole"].candidate;
    const base = await reader.inspect();
    const report = await reader.inspect(candidateId);
    const image = await reader.render(candidateId);
    return { changes: changes.map(change => change.state), occupied: base.blockCount, empty: report.blockCount, bounds: report.bounds,
      materialTypes: report.materialTypes, originalPixels: image.image.data === original.image.data, id: image.candidateId === candidateId };
  });
  assert.deepEqual(result, { changes: ["minecraft:air", "minecraft:air"], occupied: 2, empty: 0, bounds: null,
    materialTypes: 0, originalPixels: true, id: true });
});

test("workflow.get pairs a refreshed scene only with the run observed at that head", async t => {
  const { page, context } = await pending(t);
  const writer = await openPage(context);
  await writer.evaluate(async () => { await reload(); await step("review.finish"); });
  const pendingVersion = await page.evaluate(async () => (await reader.publish()).runVersion);
  const approved = await writer.evaluate(async () => { await approve("review.finish"); return readRun(); });
  const observed = await page.evaluate(async runId => {
    await reload();
    // React can present the refreshed project with the board's last completed read.
    await reader.open(true);
    const mixed = reader.binding.runRead !== undefined;
    const full = await reader.get({ runId });
    await reader.publish();
    return { mixed, revision: full.revision, version: full.run.runVersion, status: full.status };
  }, approved.run.runId);
  assert.ok(approved.run.runVersion > pendingVersion);
  assert.deepEqual(observed, { mixed: false, version: approved.run.runVersion, revision: approved.revision, status: approved.status });

  await page.evaluate(async () => {
    reader.hold("decoration");
    window.pendingInspect = rejectCode(reader.send("scene_inspect", {}));
    await Promise.race([reader.entered("decoration"), pendingInspect.then(e => { throw Error(String(e)); })]);
  });
  const stale = await writer.evaluate(async () => { await edit(); return readRun(); });
  const { sceneOnly, delivery, inspected } = await page.evaluate(async runId => {
    await reload();
    await reader.open(true);
    await reader.publish();
    reader.release("decoration");
    return { sceneOnly: await reader.get({ runId }), delivery: await pendingInspect, inspected: await reader.send("scene_inspect", {}) };
  }, approved.run.runId);
  assert.match(delivery, /选区或工程已更改/);
  assert.equal(inspected.revision, stale.revision);
  assert.equal(stale.status, "stale");
  assert.equal(sceneOnly.status, stale.status);
  assert.equal(sceneOnly.run.runVersion, approved.run.runVersion);
  assert.equal(sceneOnly.revision, stale.revision);
});

test("an absent run from a prior head cannot hide a new workflow", async t => {
  const { page, context } = await sandbox(t);
  const absent = await page.evaluate(async fixture => {
    await seed(undefined, false, []);
    await (await import(fixture)).installReader();
    await reader.publish();
    const failure = promise => promise.then(() => null, e => ({ name: e.name, message: e.message }));
    const invalid = [{ runId: "" }, { runId: 1 }, { runId: "x".repeat(257) },
      { runId: "missing", compact: true }, { id: "missing" }];
    return { run: (await reader.get({})).run, wrong: await failure(reader.get({ runId: "missing" })),
      localWrong: await failure(invoke("workflow.get", { runId: "missing" })),
      invalid: await Promise.all(invalid.map(args => failure(reader.get(args)))),
      localInvalid: await Promise.all(invalid.map(args => failure(invoke("workflow.get", args)))) };
  }, fixture);
  assert.equal(absent.run, null);
  for (const error of [absent.wrong, absent.localWrong]) assert.match(error.message, /Workflow or project changed/);
  for (const error of absent.invalid) assert.match(error.message, /\$\.args/);
  for (const error of absent.localInvalid.slice(0, 3)) assert.match(error.message, /runId/);
  assert.match(absent.localInvalid[3].message, /Choose one workflow page/);
  assert.match(absent.localInvalid[4].message, /Unexpected workflow field/);
  const other = await openPage(context);
  const created = await other.evaluate(async graph => {
    await reload();
    await edit();
    await create(graph);
    return readRun();
  }, plannedWholeGraph());
  const result = await page.evaluate(async runId => {
    await reload();
    await reader.open(true);
    const asserted = await reader.get({ runId });
    return { asserted, compact: await reader.get({ compact: true }) };
  }, created.run.runId);
  for (const snapshot of [result.asserted, result.compact]) {
    assert.equal(snapshot.revision, created.revision);
    assert.equal(snapshot.run.runId, created.run.runId);
  }
});

async function retryResult(page, name, args, invalidate) {
  const first = Promise.withResolvers(), retry = Promise.withResolvers(), drop = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const id = "retry-in-flight";
  let polls = 0, posts = 0;
  await page.route("**/studio/*", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/studio/connect") return route.fulfill({ status: 201, json: { mode: "oauth", expiresAt: Date.now() + 180000, code: "ABCDE-12345" } });
    if (path === "/studio/poll") {
      if (polls++) await finish.promise;
      return route.fulfill({ json: { status: "connected", expiresAt: Date.now() + 180000,
        call: { id, name, args }, startBy: Date.now() + 35_000, finishBy: Date.now() + 120000 }, headers: { "X-Voxel-Lease-Until": String(Date.now() + 120000) } });
    }
    if (path === "/studio/result") {
      const { result } = route.request().postDataJSON();
      if (!posts++) {
        first.resolve(result);
        await drop.promise;
        return route.abort("failed");
      }
      retry.resolve(result);
    }
    return route.fulfill({ status: 204 });
  });
  await page.evaluate(async () => {
    const { connectAgentRelay } = await import("/src/agentRelay.ts");
    const readBinding = () => ({ projectId: read().projectId, projectTitle: "Workshop" });
    window.dispatches = 0;
    window.closeReaderRelay = connectAgentRelay({ endpoint: { base: location.origin, surface: "web", expectedMode: "oauth" },
      expectedMode: "oauth", sessionId: "workflow-reader", ...readBinding(), readBinding,
      signal: new AbortController().signal, onStatus() {}, dispatch: (name, args, signal, retain) => {
        dispatches++;
        return reader.dispatch(name, args, signal, retain);
      } });
  });
  try {
    const initial = await first.promise;
    await invalidate(initial);
    drop.resolve();
    return await retry.promise;
  } finally {
    drop.resolve();
    await page.evaluate(() => closeReaderRelay());
    finish.resolve();
  }
}

for (const name of ["scene_inspect", "scene_render"]) {
  test("relay retries revalidate a superseded candidate for " + name, { timeout: 90_000 }, async t => {
    const { page, context, id } = await pending(t);
    const writer = await openPage(context);
    await writer.evaluate(async () => { await reload(); await step("review.finish"); });
    await page.evaluate(async () => { await reader.publish(); });
    const download = name === "scene_render";
    const args = download ? { source: "scene", candidateId: id, download: true, opId: "one-retry-save" } : { candidateId: id };
    const result = await retryResult(page, name, args, async initial => {
      assert.equal(initial.candidateId, id);
      if (download) assert.ok(initial.downloaded && initial.image.data);
      await writer.evaluate(() => approve("review.finish"));
    });
    assert.equal(result.error.code, "workflow_candidate_changed");
    assert.equal(result.image, undefined);
    assert.deepEqual(await page.evaluate(() => [dispatches, reader.counters.saves]), [1, Number(download)]);
  });
}

test("standalone preview support changes stay in the overlay and discard revokes a cached PNG", { timeout: 90_000 }, async t => {
  const { page } = await sandbox(t);
  const { revision, previewId, report, base, before, after, sameRoot } = await page.evaluate(async fixture => {
    await seed(undefined, false, [], [[2, 0], [2, 1], [15, 1], [16, 1]].map(([x, y]) => ({ x, y, z: 1, state: "minecraft:stone" })));
    await (await import(fixture)).installReader();
    const { projectId, revision, contextRevision } = read();
    const { previewId } = await reader.send("edit_preview", { opId: "retry-preview", guards: { projectId, revision,
      contextRevision, selectionRevision: 1 }, edit: { kind: "cells",
      edits: [{ position: { x: 15, y: 0, z: 1 }, state: "minecraft:stone" }, { position: { x: 2, y: 0, z: 1 }, state: "minecraft:air" }] } });
    const root = reader.binding.pageRoot;
    const before = { ...reader.counters };
    const base = await reader.inspect();
    const report = await reader.send("scene_inspect", { revision, previewId });
    return { previewId, revision, base, report, before, after: { ...reader.counters }, sameRoot: root === reader.binding.pageRoot };
  }, fixture);
  assert.deepEqual([base.revision, report.revision, report.previewId], [revision, revision, previewId]);
  assert.deepEqual([base.floating_clusters.blocks, base.floating_clusters.examples[0].position], [2, { x: 15, y: 1, z: 1 }]);
  assert.deepEqual([report.floating_clusters.blocks, report.floating_clusters.examples[0].position], [1, { x: 2, y: 1, z: 1 }]);
  assert.ok(sameRoot);
  const reads = delta(after, before);
  assert.deepEqual([reads.arrays, reads.saves], [0, 0]);
  const retried = await retryResult(page, "scene_render", { source: "scene", revision, previewId }, async result => {
    assert.equal(result.previewId, previewId);
    assert.ok(result.image.data);
    await page.evaluate(previewId => reader.send("edit_discard", { opId: "discard-retry", previewId }), previewId);
  });
  assert.equal(retried.error.code, "preview_expired");
  assert.equal(retried.image, undefined);
  assert.equal(await page.evaluate(() => dispatches), 1);
});

test("inspect and render reject a candidate belonging to another project", async t => {
  const { page, id } = await pending(t);
  const result = await page.evaluate(async ({ foreignId, graph }) => {
    const { createProject } = await import("/src/storage.ts");
    const local = await createProject({ id: "foreign-target", title: "Other project", updated: 1, size: read().size,
      snapshot: new SceneHistory([]).exportSnapshot() });
    await reload(local.id);
    await create(graph, { humanApproval: true });
    await step("plan.plot");
    await approve("plan.plot");
    await step("build.whole", "execute", { jobs });
    await reader.open();
    const run = await reader.publish();
    const own = run.artifacts["build.whole"].candidate.candidateId;
    return { local: (await reader.inspect(own)).candidateId, foreignId, own,
      rejected: [await rejectCode(reader.inspect(foreignId)), await rejectCode(reader.render(foreignId))] };
  }, { foreignId: id, graph: plannedWholeGraph() });
  assert.equal(result.local, result.own);
  assert.notEqual(result.own, result.foreignId);
  assert.deepEqual(result.rejected, Array(2).fill("workflow_candidate_unavailable"));
});
