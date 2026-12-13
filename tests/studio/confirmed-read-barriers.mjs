import assert from "node:assert/strict";
import { plannedWholeGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";

export const saveBoundaries = ["before transaction", "inside transaction", "after receipt before publication"];

async function connect(page) {
  await page.evaluate(async () => {
    const probe = window.sessionProbe;
    const { relayDispatch } = await import("/src/agent/router/dispatch.ts");
    const session = probe.app.live().session;
    const controller = new AbortController();
    const relay = { id: "barrier-reader", binding: { session, projectId: "session-fixture" }, controller };
    const host = { mounted: () => true, providerOwner: "board", providerSignal: () => undefined,
      readRelay: () => relay, readLatest: () => probe.app.workspace };
    const send = relayDispatch(host, {}, relay.id);
    probe.send = (name, args = {}) => send(name, args, controller.signal);
    probe.counts = { transactions: 0, runPayloads: 0, arrays: 0 };
    const tx = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function(stores, mode, ...options) {
      if (probe.countReads && mode !== "readwrite") probe.counts.transactions++;
      return tx.call(this, stores, mode, ...options);
    };
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function(...args) {
      if (probe.countReads && this.name === "workflowRuns") probe.counts.runPayloads++;
      return get.apply(this, args);
    };
  });
}

export async function exerciseSaveBoundary(page, boundary, selectOrigin, core) {
  await selectOrigin(page);
  await connect(page);
  await page.waitForFunction(() => sessionProbe.app.contextReady && sessionProbe.app.workflowReady);
  const baseline = await page.evaluate(async () => {
    const { send } = sessionProbe;
    const state = await send("scene_state");
    const capabilities = await send("domain_call", { domain: "program", action: "capabilities", args: {} });
    const viewport = await send("scene_render", { source: "viewport", revision: state.revision });
    return { revision: state.revision, pixels: viewport.image.data, pose: viewport.cameraPose, capacity: capabilities.capacityStatus };
  });

  await page.evaluate(async ({ boundary, core }) => {
    const probe = sessionProbe, app = probe.app;
    const { saveProjectPatch } = await import("/src/storage.ts");
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { SceneOverlay } = await import(core);
    const projectScene = app.readBuild().projectScene;
    const { head, history } = projectScene;
    const patch = new SceneOverlay(history).stageEdit({ blocks: [
      { x: 0, y: 0, z: 0, state: "minecraft:gold_block" }, { x: 1, y: 0, z: 0, state: "minecraft:glass" }],
      meta: { title: { before: head.summary.title, after: "Published winner" } } });
    const operation = app.beginOperation("正在保存工程", { saving: true });
    const storage = libraryStorage(), commit = storage.commitProject;
    const entered = Promise.withResolvers(), gate = Promise.withResolvers();
    probe.events = [];
    const release = () => { probe.events.push("release"); gate.resolve(); };
    probe.release = release;
    if (boundary === "after receipt before publication") probe.holdPublication(head.generation + 1);
    storage.commitProject = async (...args) => {
      storage.commitProject = commit;
      if (boundary === "before transaction") {
        probe.events.push("before");
        entered.resolve();
        await gate.promise;
      }
      const add = IDBObjectStore.prototype.add;
      if (boundary === "inside transaction") IDBObjectStore.prototype.add = function(...args) {
        const request = add.apply(this, args);
        if (this.name === "projectCommitReceipts") {
          IDBObjectStore.prototype.add = add;
          let hold = true;
          gate.promise.then(() => { hold = false; });
          const keepAlive = () => { if (hold) this.getKey("keep-transaction-open").onsuccess = keepAlive; };
          keepAlive();
          probe.events.push("inside");
          entered.resolve();
        }
        return request;
      };
      const result = await commit(...args);
      probe.events.push("receipt");
      return result;
    };
    probe.writer = (async () => {
      try {
        await saveProjectPatch({ head, patch, projectScene, summary: { title: "Published winner" }, opId: crypto.randomUUID(), verifyCurrent: operation.verify });
        await operation.refresh();
        probe.events.push("published");
      } finally { operation.release(); }
    })();
    if (boundary !== "after receipt before publication") await Promise.race([entered.promise, probe.writer]);
  }, { boundary, core });
  if (boundary === "after receipt before publication") await page.waitForFunction(() => sessionProbe.publicationHeld);
  const read = await page.evaluate(async revision => {
    const probe = sessionProbe, { send } = probe;
    const point = { x: 0, y: 0, z: 0 };
    const materialized = () => window.__VS_PERF_DATA__?.snapshot().counters.sceneBlocksMaterialized ?? 0;
    const before = materialized();
    probe.countReads = true;
    try {
      const state = await send("scene_state");
      const points = await send("scene_read_blocks", { positions: [point] });
      const box = await send("scene_read_blocks", { revision, box: { from: point, to: point } });
      const report = await send("scene_inspect");
      const explicitReport = await send("scene_inspect", { revision });
      const render = input => send("scene_render", input);
      const viewport = await render({ source: "viewport", revision });
      const direction = await render({ source: "direction", direction: "top" });
      const custom = await render({ source: "scene", revision, view: { width: 640, height: 360 } });
      const workflow = args => send("domain_call", { domain: "workflow", action: "get", args });
      const full = await workflow({});
      const compact = await workflow({ compact: true });
      const assessment = await workflow({ assessment: { entry: [0, 1, 0], targets: [{ id: "origin", name: "Next", feet: [1, 1, 0] }] } });
      const denied = async (name, args) => { try { await send(name, args); } catch (error) { return error.message; } };
      const write = await denied("scene_render", { source: "viewport", revision, download: true, opId: "blocked" });
      const rename = await denied("domain_call", { domain: "project", action: "rename", args: { name: "Blocked writer",
        opId: "blocked-rename", guards: { projectId: state.projectId, revision, contextRevision: state.contextRevision } } });
      const capabilities = await denied("domain_call", { domain: "program", action: "capabilities", args: {} });
      const other = await denied("scene_selection", {});
      probe.counts.arrays = materialized() - before;
      return { state, points, box, report, explicitReport, viewport: { revision: viewport.revision, pixels: viewport.image.data, pose: viewport.cameraPose },
        renders: [direction.image.mimeType, custom.image.mimeType], full, compact, assessment, write, rename, capabilities, other,
        events: [...probe.events], counts: probe.counts };
    } finally { probe.countReads = false; }
  }, baseline.revision);
  assert.deepEqual(read.events, [{ "before transaction": "before", "inside transaction": "inside",
    "after receipt before publication": "receipt" }[boundary]]);
  assert.equal(read.state.saveState, "saving");
  assert.equal(read.state.projectTitle, "会话工程");
  assert.equal(read.state.blockCount, 1);
  assert.equal(read.state.capacity.construction.projected, 1);
  assert.equal(read.points.blocks[0].state, "minecraft:stone");
  assert.deepEqual(read.box.blocks, [[0, 0, 0, "stone"]]);
  assert.equal(read.report.blockCount, 1);
  assert.deepEqual(read.report, read.explicitReport);
  assert.deepEqual(read.state.capacity, baseline.capacity);
  assert.deepEqual(read.report.capacity, baseline.capacity);
  assert.deepEqual({ ...read.viewport, capacity: read.state.capacity }, baseline);
  assert.deepEqual(read.renders, ["image/jpeg", "image/png"]);
  assert.equal(read.assessment.status, "ready");
  for (const result of [read.state, read.report, read.full, read.compact, read.assessment]) assert.equal(result.revision, baseline.revision);
  for (const error of [read.write, read.rename, read.capabilities, read.other]) assert.match(error, /正在保存/);
  assert.deepEqual(read.counts, { transactions: 0, runPayloads: 0, arrays: 0 });
  await page.evaluate(async () => {
    sessionProbe.release();
    sessionProbe.releasePublication?.();
    await sessionProbe.writer;
  });
  const updated = await page.evaluate(async () => {
    const { send } = sessionProbe;
    const state = await send("scene_state");
    const box = await send("scene_read_blocks", { revision: state.revision, box: { from: { x: 0, y: 0, z: 0 }, to: { x: 1, y: 0, z: 0 } } });
    const viewport = await send("scene_render", { source: "viewport", revision: state.revision });
    const report = await send("scene_inspect");
    return { ...state, blocks: box.blocks, pixels: viewport.image.data, report };
  });
  assert.deepEqual(updated.blocks, [[0, 0, 0, "gold_block"], [1, 0, 0, "glass"]]);
  assert.equal(updated.blockCount, 2);
  assert.notEqual(updated.pixels, baseline.pixels);
  assert.equal(updated.projectTitle, "Published winner");
  assert.equal(updated.revision, baseline.revision + 1);
  assert.equal(updated.report.revision, updated.revision);
  assert.equal(updated.report.blockCount, 2);
}

export async function rejectDirtyReads(page) {
  await connect(page);
  await page.evaluate(async () => {
    await sessionProbe.holdCommit();
    sessionProbe.app.stageCell();
  });
  await page.waitForFunction(() => sessionProbe.durable);
  const results = await page.evaluate(async () => {
    const { send } = sessionProbe;
    const point = { x: 0, y: 0, z: 0 };
    const requests = [["scene_state", {}], ["scene_read_blocks", { positions: [point] }],
      ["scene_inspect", { revision: 1 }], ["scene_inspect", {}],
      ["scene_render", { source: "viewport", revision: 1 }], ["domain_call", { domain: "workflow", action: "get", args: {} }]];
    return Promise.all(requests.map(async ([name, args]) => { try { await send(name, args); } catch (error) { return error.message; } }));
  });
  results.forEach(message => assert.match(message, /正在保存/));
  await page.evaluate(() => sessionProbe.releaseCommit());
}

export async function workflowRefresh(page) {
  await connect(page);
  await page.waitForFunction(() => sessionProbe.app.contextReady && sessionProbe.app.workflowReady);
  await page.evaluate(() => {
    const probe = sessionProbe;
    probe.pin = () => probe.app.tools.acquireConfirmedRead(probe.app.live().session).snapshot;
    probe.original = probe.pin();
    probe.countReads = true;
  });
  const other = await page.context().newPage();
  await other.goto(new URL("/session-seed", page.url()).href);
  const created = await other.evaluate(async () => {
    const { executeWorkflowTool } = await import("/src/workflowService.ts");
    const { loadProjectScene } = await import("/src/storage.ts");
    const projectScene = await loadProjectScene("session-fixture");
    const { head, history } = projectScene;
    const build = { projectId: head.id, revision: head.generation, contextRevision: 0, projectScene,
      timeline: { position: history.version }, size: head.summary.size, writeRange: null };
    const host = { read: () => build, verify() {}, async refresh() {} };
    const result = await executeWorkflowTool(host, "workflow.create", { expectedProjectId: head.id, expectedRevision: head.generation,
      expectedContextRevision: 0, graph: { instances: [{ id: "brief", typeId: "brief", config: {} }], edges: [] } }, "user");
    return result.run.runId;
  });
  await page.waitForFunction(id => sessionProbe.pin().workflow?.runId === id, created);
  const observed = await page.evaluate(async runId => {
    const probe = sessionProbe;
    const cold = probe.counts.runPayloads;
    const projectId = probe.original.projectId;
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const storage = libraryStorage(), stamp = storage.readWorkflowReadStamp;
    const checked = Promise.withResolvers();
    storage.readWorkflowReadStamp = async (...args) => {
      const result = await stamp(...args);
      storage.readWorkflowReadStamp = stamp;
      checked.resolve();
      return result;
    };
    window.dispatchEvent(new CustomEvent("voxel-workflow-update", { detail: { projectId } }));
    await checked.promise;
    const full = await probe.send("domain_call", { domain: "workflow", action: "get", args: { runId } });
    const compact = await probe.send("domain_call", { domain: "workflow", action: "get", args: { compact: true } });
    const current = probe.pin();
    probe.countReads = false;
    return { cold, warm: probe.counts.runPayloads - cold, samePages: probe.original.pageRoot === current.pageRoot,
      revision: probe.original.head.generation, reads: [full.revision, compact.revision],
      runs: [full.run.runId, compact.run.runId] };
  }, created);
  assert.deepEqual(observed, { cold: 1, warm: 0, samePages: true, revision: observed.revision,
    reads: [observed.revision, observed.revision], runs: [created, created] });
}

export async function remoteDownloadClaim(page, source, core, afterSample = false) {
  await connect(page);
  await page.waitForFunction(() => sessionProbe.app.contextReady && sessionProbe.app.workflowReady);
  const other = await page.context().newPage();
  await other.goto(new URL("/session-seed", page.url()).href);
  await page.evaluate(async ({ source, afterSample }) => {
    const probe = sessionProbe;
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const storage = libraryStorage(), readHead = storage.projectHead;
    const sampled = Promise.withResolvers(), resume = Promise.withResolvers();
    const state = await probe.send("scene_state");
    probe.clicks = 0;
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function() { if (this.download) probe.clicks++; return click.call(this); };
    storage.projectHead = async id => {
      storage.projectHead = readHead;
      const captured = afterSample ? await readHead(id) : undefined;
      sampled.resolve();
      await resume.promise;
      return afterSample ? captured : readHead(id);
    };
    probe.resume = resume.resolve;
    probe.result = probe.send("scene_render", { source, revision: state.revision, download: true, opId: "captured-head" })
      .then(() => "saved", error => error.message);
    await Promise.race([sampled.promise, probe.result.then(message => { throw Error(message); })]);
  }, { source, afterSample });
  await other.evaluate(async core => {
    const { loadProjectScene, saveProjectPatch } = await import("/src/storage.ts");
    const { SceneOverlay } = await import(core);
    const projectScene = await loadProjectScene("session-fixture");
    const { head, history } = projectScene;
    const patch = new SceneOverlay(history).stageEdit({ blocks: [{ x: 0, y: 0, z: 0, state: "minecraft:gold_block" }] });
    await saveProjectPatch({ head, patch, projectScene, opId: crypto.randomUUID() });
  }, core);
  const result = await page.evaluate(async () => {
    const probe = sessionProbe;
    probe.resume();
    const message = await probe.result;
    const receipt = await probe.send("edit_receipt", { opId: "captured-head" });
    return { message, clicks: probe.clicks, receipt, published: probe.app.readBuild().revision };
  });
  assert.match(result.message, /另一个窗口已更新/);
  assert.equal(result.clicks, 0);
  assert.equal(result.receipt.status, "unknown");
  assert.equal(result.receipt.scope, undefined, "no durable intent against the winning head");
  assert.equal(result.published, 1);
}

export async function remoteWorkflowApproval(page) {
  await connect(page);
  const writer = await page.context().newPage();
  await writer.addInitScript(() => { window.sessionProbe = { onRender() {} }; });
  await writer.goto(page.url());
  await writer.waitForFunction(() => sessionProbe.app?.contextReady && sessionProbe.app.workflowReady);
  const pending = await writer.evaluate(async graph => {
    const tool = (name, args) => sessionProbe.app.workspace.runWorkflowTool(name, args, "user");
    const guards = () => {
      const { projectId, revision, contextRevision } = sessionProbe.app.readBuild();
      return { expectedProjectId: projectId, expectedRevision: revision, expectedContextRevision: contextRevision };
    };
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    async function stored() {
      const { project, run } = await libraryStorage().workflowProjectState("session-fixture");
      return { revision: project.generation, runId: run.run.runId, version: run.run.runVersion };
    }
    async function step(nodeId, action, input) {
      const { runId, version } = await stored();
      return tool("workflow.step", { ...guards(), runId, expectedRunVersion: version,
        opId: crypto.randomUUID(), nodeId, action, ...(input && { input }) });
    }
    await tool("workflow.create", { ...guards(), graph, humanApproval: true });
    await step("plan.plot", "execute");
    await step("plan.plot", "approve");
    await step("build.whole", "execute", { jobs: [{ partId: "base", code: 'voxel.block(1,0,1,"stone")' }] });
    await step("review.finish", "execute");
    window.approvePending = async () => { await step("review.finish", "approve"); return stored(); };
    return stored();
  }, plannedWholeGraph());
  await page.waitForFunction(version => {
    const { app } = sessionProbe;
    return app.tools.acquireConfirmedRead(app.live().session).snapshot.workflow?.runVersion === version;
  }, pending.version);
  await page.evaluate(revision => {
    const probe = sessionProbe;
    const refreshed = Promise.withResolvers(), resume = Promise.withResolvers();
    probe.refreshed = refreshed.promise;
    probe.resume = resume.resolve;
    probe.afterRefresh = () => {
      if (probe.app.readBuild().revision > revision) {
        refreshed.resolve();
        return resume.promise;
      }
    };
  }, pending.revision);
  const approved = await writer.evaluate(() => approvePending());
  const observed = await page.evaluate(async () => {
    const probe = sessionProbe;
    await probe.refreshed;
    try {
      const board = probe.app.boardRead;
      const tool = await probe.send("domain_call", { domain: "workflow", action: "get", args: { compact: true } });
      return { boardRevision: board.project.generation, boardVersion: board.row.run.runVersion, tool };
    } finally { probe.resume(); }
  });
  assert.ok(approved.revision > pending.revision);
  assert.ok(approved.version > pending.version);
  assert.equal(observed.boardRevision, pending.revision);
  assert.ok(observed.boardVersion < approved.version);
  assert.notEqual(observed.tool.status, "stale");
  assert.deepEqual([observed.tool.revision, observed.tool.run.runVersion, observed.tool.run.runId],
    [approved.revision, approved.version, approved.runId]);
}
