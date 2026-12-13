// Run with node --test tests/studio/workflow-storage.browser.cjs.
const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const { resolve } = require("node:path");
const { startTestVite, viteFsUrl } = require("../support/test-host.mjs");
const { openPage: openSemanticPage, sandbox } = require("./workflow-service-harness.mjs");
const coreUrl = viteFsUrl(resolve(__dirname, "../../packages/core/src/index.ts"));
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright");

let browser, server, url;
before(async () => {
  const base = process.env.STUDIO_URL;
  if (!base) server = await startTestVite({ root: resolve(__dirname, "../../apps/studio") });
  url = new URL("/__workflow-storage-test__.html", base ?? "http://127.0.0.1:" + server.httpServer.address().port).href;
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
});
after(async () => {
  try { await browser?.close(); }
  finally { await server?.close(); }
});

async function openPage(context) {
  const page = await context.newPage();
  await page.goto(url);
  await page.evaluate(async core => {
    const workflow = await import("/src/workflowStorage.ts");
    const storage = await import("/src/storage.ts");
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { SceneHistory, SceneOverlay } = await import(core);
    Object.assign(window, { workflow, storage, libraryStorage, SceneHistory, SceneOverlay });
  }, coreUrl);
  return page;
}

async function isolated(t) {
  const context = await browser.newContext();
  t.after(() => context.close());
  await context.route(url, route => route.fulfill({ contentType: "text/html", body: "<title>Workflow storage</title>" }));
  return context;
}

test("current project source, assets and receipts survive reload and workflow creation", async t => {
  const context = await isolated(t);
  const page = await openPage(context);
  const values = await page.evaluate(async () => {
    const id = "stored";
    const size = { width: 4, height: 5, length: 6 };
    await storage.createProject({ id, title: "Workshop", size, updated: 1, source: Uint8Array.of(17, 255),
      snapshot: new SceneHistory().exportSnapshot() });
    const asset = await storage.saveAsset({ projectId: id, expectedGeneration: 1, title: "part",
      size, blocks: [{ x: 0, y: 0, z: 0, state: "minecraft:stone" }] });
    const seedHead = await storage.readProjectHead(id);
    const { encodeProjectCommit, projectHeadToken } = await import("/src/projectPersistenceProtocol.ts");
    const receiptId = JSON.stringify([id, "window", "op"]);
    const committed = await libraryStorage().commitProject(encodeProjectCommit({
      formatVersion: 2, projectId: id, opId: "seed-receipt", expected: projectHeadToken(seedHead), mutation: { kind: "none" },
      checks: [{ store: "agentReceipts", id: receiptId, generation: null }],
      writes: [{ store: "agentReceipts", id: receiptId, value: { id: receiptId,
        request: { projectId: id, windowSessionId: "window", operationId: "op", generation: 2 },
        receipt: { projectId: id, windowSessionId: "window", operationId: "op", generationBefore: 2, generationAfter: 2, changed: 0 },
      } }],
    }));
    if (committed.status !== "committed") throw new Error(JSON.stringify(committed));
    const absent = await workflow.readWorkflowRun(id);
    const loaded = await storage.loadProject(id);
    const { executeWorkflowTool } = await import("/src/workflowService.ts");
    const projectScene = await storage.loadProjectScene(id);
    const read = () => ({ projectId: loaded.id, revision: loaded.generation, contextRevision: 0, projectScene,
      size, blocks: [], writeRange: null, projectBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 3, y: 4, z: 5 } },
      timeline: { position: projectScene.history.version } });
    const { run } = await executeWorkflowTool({ read, verify() {}, refresh() {} }, "workflow.create", {
      expectedProjectId: loaded.id, expectedRevision: loaded.generation, expectedContextRevision: 0,
      graph: { instances: [{ id: "plan.brief", typeId: "brief", config: {} }], edges: [] },
    }, "user");
    const { head } = await storage.saveProjectPatch({ head: projectScene.head, summary: { title: "updated" }, opId: "update" });
    return { id, absent, runVersion: run.runVersion, generation: head.generation, source: [...loaded.source],
      asset: (await storage.listAssets(id))[0].id === asset.asset.id,
      receipt: (await libraryStorage().get("agentReceipts", receiptId)).id };
  });
  assert.deepEqual(values, { id: "stored", absent: null, runVersion: 1, generation: 3, source: [17, 255], asset: true,
    receipt: '["stored","window","op"]' });
  const reopened = await openPage(context);
  assert.equal(await reopened.evaluate(id => storage.loadProject(id).then(row => row.title), values.id), "updated");
});

test("two IndexedDB connections commit only one scene and run CAS, preserving exact retry receipts", async t => {
  const { page, context } = await sandbox(t);
  const other = await openSemanticPage(context);
  await page.evaluate(() => seed());
  await other.evaluate(() => reload());
  const starts = await Promise.all([page, other].map(tab => tab.evaluate(() =>
    create(authoredShellGraph({ interior: false }), { humanApproval: true }))));
  assert.equal(starts[0].run.runId, starts[1].run.runId);
  await page.evaluate(() => step("plan.shell", "execute", { macro: starterMacro(read().size), delivery: { kind: "structure" } }));
  await other.evaluate(() => reload());
  const request = await page.evaluate(() => args("plan.shell", "approve"));
  const alternate = await other.evaluate(async () => {
    const macro = (await persisted()).artifacts["plan.shell"].macro;
    macro.guides[0].name = "Alternate proposal";
    return args("plan.shell", "approve", { macro });
  });
  const outcomes = await Promise.allSettled([page, other].map((tab, index) =>
    tab.evaluate(cmd => invoke("workflow.step", cmd, "user"), index ? alternate : request)));
  const winner = outcomes.findIndex(result => result.status === "fulfilled");
  assert.equal(outcomes.filter(row => row.status === "fulfilled").length, 1);
  const reply = outcomes[winner].value;
  const winningRequest = winner === 0 ? request : alternate;
  assert.equal(reply.run.runVersion, request.expectedRunVersion + 1);
  assert.equal(reply.run.currentInstance, "build.shell");
  const reopened = await openSemanticPage(context);
  await reopened.evaluate(() => reload());
  const state = await reopened.evaluate(async () => ({ run: await persisted(), guide: scene().guides[0], project: read() }));
  assert.equal(state.project.revision, request.expectedRevision + 1);
  assert.equal(state.project.timeline.position, 1);
  assert.equal(state.run.runVersion, reply.run.runVersion);
  assert.equal(state.guide.name, winner === 0 ? "主体" : "Alternate proposal");
  await reopened.evaluate(() => edit());
  assert.deepEqual(await reopened.evaluate(cmd => invoke("workflow.step", cmd, "user"), winningRequest), reply);
  await assert.rejects(reopened.evaluate(cmd => invoke("workflow.step", { ...cmd, input: { confirmExpansion: true } }, "user"),
    winningRequest), /different arguments/);
  assert.equal(await reopened.evaluate(() => read().revision), request.expectedRevision + 2);
});

test("two exact retries from undone history retain the previous head once", async t => {
  const { page, context } = await sandbox(t);
  const other = await openSemanticPage(context);
  const request = await page.evaluate(async () => {
    const { loadProjectScene, saveProjectPatch } = await import("/src/storage.ts");
    await seed();
    await edit([{ x: 1, y: 1, z: 1, state: "minecraft:stone" }]);
    const scene = await loadProjectScene(read().projectId);
    const patch = new SceneOverlay(scene.history).stageMove(0);
    await saveProjectPatch({ head: scene.head, projectScene: scene, patch, moveTitle: scene.history.titleAtVersion(scene.head.summary.title, patch.to.cursor), opId: crypto.randomUUID() });
    await reload();
    await create(authoredShellGraph({ interior: false }));
    return args("plan.shell", "execute", { macro: starterMacro(read().size) });
  });
  await other.evaluate(() => reload());
  const outcomes = await Promise.all([page, other].map(tab =>
    tab.evaluate(cmd => invoke("workflow.step", cmd, "user"), request)));
  assert.deepEqual(outcomes[0], outcomes[1]);
  const projects = await page.evaluate(async () => {
    const { listProjects, loadProject } = await import("/src/storage.ts");
    return Promise.all((await listProjects()).map(async ({ id }) => {
      const saved = await loadProject(id);
      return { id, origin: saved.origin, generation: saved.generation, blocks: SceneHistory.fromSnapshot(saved.snapshot).blocks().length };
    }));
  });
  assert.equal(projects.length, 2);
  assert.deepEqual(projects.find(({ id }) => id === request.expectedProjectId),
    { id: request.expectedProjectId, origin: undefined, generation: request.expectedRevision + 1, blocks: 0 });
  assert.deepEqual(projects.find(({ id }) => id !== request.expectedProjectId).origin,
    { projectId: request.expectedProjectId, revision: request.expectedRevision });
  assert.equal(projects.find(({ id }) => id !== request.expectedProjectId).blocks, 1);
});

test("artifact generation guard, approved candidate application, and BP2 resume", async t => {
  const { page, context } = await sandbox(t);
  const saved = await page.evaluate(async () => {
    await seed();
    await plan({ humanApproval: true });
    await approve("plan.shell");
    await buildHouse("build.shell");
    await step("review.shell");
    const request = await args("review.shell", "approve");
    await edit();
    const obsolete = await invoke("workflow.step", request, "user").then(() => "", error => error.message);
    await step("build.shell", "rerun");
    await buildHouse("build.shell");
    await step("review.shell");
    const badGuard = await invoke("workflow.step", { ...await args("review.shell", "approve"), expectedRevision: request.expectedRevision }, "user")
      .then(() => "", error => error.message);
    const before = read();
    await approve("review.shell");
    await draftRooms();
    return { obsolete, badGuard, before, id: (await persisted()).runId, shell: scene().shellLock };
  });
  assert.match(saved.obsolete, /project changed/i);
  assert.match(saved.badGuard, /project changed/i);
  assert.equal(saved.before.blocks.length, 0);
  const resumed = await openSemanticPage(context);
  const current = await resumed.evaluate(async () => {
    await reload();
    const run = await persisted();
    return { run, project: read(), shell: scene().shellLock };
  });
  assert.equal(current.run.runId, saved.id);
  assert.equal(current.run.nodes["plan.rooms"].status, "awaiting_review");
  assert.equal(current.run.artifacts["plan.rooms"].interior.baseMarker, saved.shell.baseMarker);
  assert.deepEqual(current.shell, saved.shell);
  assert.ok(current.project.blocks.length > 0);
});

test("project archive suspends changes, archived workflow replacement fences old versions, and deletion cascades", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const store = await import("/src/storage.ts");
    const { workflowDigest } = await import("/src/workflowRunState.ts");
    const { archiveWorkflowRun, readArchivedWorkflowRun, readWorkflowRun } = await import("/src/workflowStorage.ts");
    await seed();
    const { run: old } = await create(authoredShellGraph({ roles: true }));
    const request = await args("plan.brief", "execute", { useExample: true });
    const started = await invoke("workflow.step", request);
    let revision = await store.setProjectArchived(old.projectId, read().revision, true);
    await reload();
    const blocked = await step("palette.roles", "execute", { useExample: true }).then(() => "", error => error.message);
    const archivedProjectStamp = await libraryStorage().readWorkflowReadStamp(old.projectId);
    const duringArchive = await invoke("workflow.step", request);
    await store.setProjectArchived(old.projectId, revision, false);
    await reload();
    const archived = await archiveWorkflowRun(old.projectId, started.run.runVersion);
    const closed = await persisted();
    const closedStamp = await libraryStorage().readWorkflowReadStamp(old.projectId);
    const { projectHeadToken, encodeProjectCommit } = await import("/src/projectPersistenceProtocol.ts");
    const { encodeProjectSideWrite } = await import("/src/libraryStorage.ts");
    const id = old.projectId;
    const reset = await libraryStorage().commitProject(encodeProjectCommit({ formatVersion: 2, projectId: id, opId: "reset-version",
      expected: projectHeadToken(closedStamp.head), mutation: { kind: "none" },
      checks: [{ store: "workflowRuns", id, runVersion: closedStamp.runVersion }],
      writes: [encodeProjectSideWrite({ store: "workflowRuns", id,
        value: { id, run: { ...archived, runId: "replacement", runVersion: 1 } } })],
    }));
    const { run: fresh } = await create(authoredShellGraph({ interior: false }));
    const freshStamp = await libraryStorage().readWorkflowReadStamp(old.projectId);
    const copy = await readArchivedWorkflowRun(old.projectId, old.runId);
    const oldReceipt = await invoke("workflow.step", request);
    const { commitWorkflowRunCreation, workflowMarker } = await import("/src/workflowExecutionStorage.ts");
    const { newWorkflowRun } = await import("/src/workflowRunState.ts");
    const otherId = "other";
    await store.createProject({ id: otherId, title: "Other", size: read().size, updated: 1,
      snapshot: new SceneHistory().exportSnapshot() });
    const other = await store.loadProjectScene(otherId);
    await commitWorkflowRunCreation(other.head, undefined,
      newWorkflowRun(otherId, workflowMarker(other.history), "standard", 1, { graph: createTemplateGraph("whole_build") }));
    await store.removeProject(old.projectId, read().revision);
    const receiptId = JSON.stringify([old.projectId, "workflow-final:" + await workflowDigest(request.opId)]);
    return { blocked, archivedProjectStamp, duringArchive, started, closed, archived, copy, fresh, closedStamp, freshStamp, reset, oldReceipt,
      removedRun: await readWorkflowRun(old.projectId), removedArchive: await readArchivedWorkflowRun(old.projectId, old.runId),
      removedReceipt: await libraryStorage().get("workflowReceipts", receiptId), otherRun: (await readWorkflowRun(otherId)).projectId };
  });
  assert.equal(result.archivedProjectStamp, undefined);
  assert.match(result.blocked, /archived/);
  assert.deepEqual(result.duringArchive, result.started);
  assert.deepEqual(result.oldReceipt, result.started);
  assert.equal(result.closed, null);
  assert.deepEqual(result.reset, { status: "invalid", message: "Invalid project persistence workflow run version" });
  assert.equal(result.closedStamp.runVersion, result.archived.runVersion);
  assert.equal(result.freshStamp.runVersion, result.fresh.runVersion);
  assert.deepEqual(result.copy, result.archived);
  assert.notEqual(result.fresh.runId, result.archived.runId);
  assert.equal(result.fresh.runVersion, result.archived.runVersion + 1);
  assert.equal(result.removedRun, null);
  assert.equal(result.removedArchive, null);
  assert.equal(result.removedReceipt, undefined);
  assert.equal(result.otherRun, "other");
});

test("the native bridge round-trips typed candidate entities in active runs and receipts", async t => {
  const context = await isolated(t);
  const page = await openPage(context);
  const result = await page.evaluate(async () => {
    const records = new Map();
    window.__TAURI__ = { core: { invoke: async (operation, args) => {
      const key = ({ store, id }) => store + "/" + id;
      if (operation === "library_commit") {
        for (const write of JSON.parse(args.projectCommit).writes) records.set(key(write), write.value);
        return { status: "committed" };
      }
      if (operation === "library_get") return args.keys.map(entry => records.get(key(entry)) ?? null);
      throw new Error(operation);
    } } };
    const storage = libraryStorage();
    const id = "native";
    const run = { runId: "run", projectId: id, runVersion: 2, schemaVersion: 2,
      graph: { instances: [{ id: "build.shell" }], edges: [] }, nodes: { "build.shell": { status: "succeeded" } }, artifacts: {
      "build.shell": { nodeId: "build.shell", candidate: { candidateId: "draft", baseGeneration: 1, changes: [
        { x: 1, y: 2, z: 3, state: "minecraft:chest", entity: Uint8Array.of(2, 1, 255) },
        { x: 2, y: 2, z: 3, state: "minecraft:stone" },
      ] } },
    } };
    const receiptId = JSON.stringify([id, "operation"]);
    const { encodeProjectSideWrite } = await import("/src/libraryStorage.ts");
    const { encodeProjectCommit } = await import("/src/projectPersistenceProtocol.ts");
    const writes = [
      { store: "workflowRuns", id, value: { id, run, initialBaseMarker: "base" } },
      { store: "workflowReceipts", id: receiptId, value: { id: receiptId, run, digest: "a".repeat(64) } },
    ].map(encodeProjectSideWrite);
    await storage.commitProject(encodeProjectCommit({ formatVersion: 2, projectId: id, opId: "commit",
      expected: { generation: 1, baseId: "base", headEditId: null, revision: 0 },
      mutation: { kind: "none" }, writes,
      checks: [{ store: "workflowRuns", id, runVersion: 1 }, { store: "workflowReceipts", id: receiptId, generation: null }],
    }));
    const wire = records.get("workflowRuns/native").run.artifacts["build.shell"].candidate.changes;
    const active = await storage.workflowProjectState(id, receiptId);
    const saved = await storage.get("workflowReceipts", receiptId);
    const candidate = active.run.run.artifacts["build.shell"].candidate.changes;
    const receiptEntity = saved.run.artifacts["build.shell"].candidate.changes[0].entity;
    return { wire: wire[0].entity, typed: candidate[0].entity instanceof Uint8Array,
      bytes: [...candidate[0].entity], noEntity: !("entity" in candidate[1]),
      receipt: [...receiptEntity], typedReceipt: receiptEntity instanceof Uint8Array,
      atomicRead: [...active.receipt.run.artifacts["build.shell"].candidate.changes[0].entity] };
  });
  assert.deepEqual(result, { wire: [2, 1, 255], typed: true, bytes: [2, 1, 255], noEntity: true,
    receipt: [2, 1, 255], typedReceipt: true, atomicRead: [2, 1, 255] });
});

test("v1 upgrade preserves rows and stamps use one readonly transaction and a key-only version cursor", async t => {
  const context = await isolated(t);
  const page = await context.newPage();
  await page.goto(url);
  const values = await page.evaluate(async () => {
    const head = { formatVersion: 2, id: "v1", generation: 1, baseId: "base", cursor: 0, revision: 0, blockRevision: 0,
      summary: { title: "Existing", size: { width: 1, height: 1, length: 1 }, updated: 1 }, latestEditId: null,
      headEditId: null, sourceId: null, assetsId: null, inspectionId: null, programStateId: null };
    const opening = indexedDB.open("archivox-2-projects", 1);
    opening.onupgradeneeded = () => {
      const db = opening.result;
      const projects = db.createObjectStore("projects", { keyPath: "id" });
      projects.add(head);
      projects.add({ ...head, id: "no-run" });
      const runs = db.createObjectStore("workflowRuns", { keyPath: "id" });
      runs.createIndex("projectId", "run.projectId");
      runs.add({ id: "v1", run: { projectId: "v1", runVersion: 31, artifact: "x".repeat(1024 * 1024) } });
      db.createObjectStore("projectCommitReceipts", { keyPath: "id" }).add({ id: "sentinel" });
    };
    await new Promise((resolve, reject) => {
      opening.onsuccess = () => { opening.result.close(); resolve(); };
      opening.onerror = () => reject(opening.error);
    });
    const { readWorkflowReadStamp, libraryStorage } = await import("/src/libraryStorage.ts");
    const sentinel = await libraryStorage().get("projectCommitReceipts", "sentinel");
    const calls = [];
    const tx = IDBDatabase.prototype.transaction, keys = IDBIndex.prototype.openKeyCursor, get = IDBObjectStore.prototype.get;
    IDBDatabase.prototype.transaction = function(stores, mode, ...args) {
      calls.push([stores, mode]);
      return tx.call(this, stores, mode, ...args);
    };
    IDBIndex.prototype.openKeyCursor = function(range, ...args) {
      calls.push([this.name, range.lower[0], range.lower[1] === -Infinity, range.upper[1] === Infinity]);
      return keys.call(this, range, ...args);
    };
    IDBObjectStore.prototype.get = function(...args) {
      if (this.name === "workflowRuns") throw Error("Stamp fetched the workflow payload");
      return get.apply(this, args);
    };
    try {
      return { head, sentinel, stamp: await readWorkflowReadStamp("v1"), empty: await readWorkflowReadStamp("no-run"),
        absent: await readWorkflowReadStamp("absent"), calls };
    } finally {
      IDBDatabase.prototype.transaction = tx;
      IDBIndex.prototype.openKeyCursor = keys;
      IDBObjectStore.prototype.get = get;
    }
  });
  assert.deepEqual(values.stamp, { head: values.head, runVersion: 31 });
  assert.deepEqual(values.empty, { head: { ...values.head, id: "no-run" } });
  assert.equal(values.absent, undefined);
  assert.deepEqual(values.sentinel, { id: "sentinel" });
  assert.deepEqual(values.calls, ["v1", "no-run", "absent"].flatMap(id =>
    [[["projects", "workflowRuns"], "readonly"], ["byProjectVersion", id, true, true]]));
});

test("large exact-byte commits trace worker preparation, validation, hash, transaction and receipt", async t => {
  const context = await isolated(t);
  await context.addInitScript(() => { globalThis.__VS_PERF__ = true; });
  const page = await openPage(context);
  const result = await page.evaluate(async () => {
    const { head, history } = await (async () => {
      await storage.createProject({ id: "large", title: "Trace", size: { width: 128, height: 1, length: 32 },
        updated: 0, snapshot: new SceneHistory().exportSnapshot() });
      return storage.loadProjectScene("large");
    })();
    const blocks = Array.from({ length: 3000 }, (_, i) => ({ x: i % 128, y: 0, z: Math.floor(i / 128), state: "minecraft:stone" }));
    const patch = new SceneOverlay(history).stageEdit({ blocks });
    const saved = await storage.saveProjectPatch({ head, projectScene: { head, history }, opId: "trace", patch });
    return { generation: saved.head.generation, events: window.__VS_PERF_DATA__.snapshot().events.filter(e => e.opId === "trace") };
  });
  assert.equal(result.generation, 2);
  assert.deepEqual(result.events.map(event => event.name), ["clone", "encode", "prepareReturn", "prepare", "commitClone", "validate", "hash", "txStart", "txComplete", "receipt"]
    .map(phase => "persistence." + phase));
  assert.ok(result.events.every(event => event.duration >= 0 && event.projectId === "large"));
  assert.ok(result.events.find(e => e.name === "persistence.hash").bytes > 65536);
  assert.ok(!JSON.stringify(result.events).includes("minecraft:stone"));
});

test("boundary preflight runs in a file worker before a rejected manual draft can enter the queue", async t => {
  const page = await openPage(await isolated(t));
  const result = await page.evaluate(async () => {
    const { ProjectEditQueue } = await import("/src/projectEditQueue.ts");
    const { PortabilityAdmissionError } = await import("/src/projectPersistenceAdmission.ts");
    const id = "boundary";
    await storage.createProject({ id, title: id, size: { width: 8, height: 8, length: 8 }, updated: 1,
      snapshot: new SceneHistory().exportSnapshot() });
    const { head, history } = await storage.loadProjectScene(id);
    const queue = new ProjectEditQueue(head, history, { current: () => true, changed() {}, sending() {}, confirmed() {} });
    const work = [];
    const original = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(task, ...args) {
      if (task.kind === "preflight") work.push([task.mode, task.project.snapshot.edits.length]);
      return original.call(this, task, ...args);
    };
    const append = draft => draft.stageEdit({ blocks: [{ x: 9, y: 0, z: 0, state: "minecraft:stone" }] });
    try {
      try { await queue.stage(append, id); } catch (blocked) {
        if (!(blocked instanceof PortabilityAdmissionError)) throw blocked;
        return { decision: blocked.admission.decision, work, pending: queue.pending, drafts: queue.overlay.pendingCount,
          generation: (await storage.readProjectHead(id)).generation };
      }
      throw Error("unportable draft was accepted");
    } finally { Worker.prototype.postMessage = original; }
  });
  assert.deepEqual(result, { decision: "block_unportable", work: [["full", 1], ["current", 1]], pending: 0, drafts: 0, generation: 1 });
});

test("successful detached verification admits only its matching edit and base", async t => {
  const page = await openPage(await isolated(t));
  const result = await page.evaluate(async () => {
    const { ProjectEditQueue } = await import("/src/projectEditQueue.ts");
    const id = "verified", history = new SceneHistory();
    await storage.createProject({ id, title: id, size: { width: 8, height: 8, length: 8 }, updated: 1,
      source: Uint8Array.of(1, 2), snapshot: history.exportSnapshot() });
    const head = await storage.readProjectHead(id);
    const queue = new ProjectEditQueue(head, history, { current: () => true, changed() {}, sending() {}, confirmed() {} });
    const append = draft => draft.stageEdit({ blocks: [{ x: 0, y: 0, z: 0, state: "minecraft:stone" }] });
    const submitted = queue.stage(append, id);
    if (queue.state.unconfirmed !== 1) throw Error("detached verification reported saved");
    const before = [queue.pending, queue.overlay.blockCount];
    const second = queue.stage(draft => draft.stageEdit({ blocks: [{ x: 1, y: 0, z: 0, state: "minecraft:glass" }] }), id);
    const rename = title => queue.stage((draft, before) => draft.stageRetitle(before, title, { time: Date.now() }), title);
    const firstRename = rename("Renamed");
    const rejected = rename("invalid\ud800").then(() => false, () => true);
    const restore = rename(id);
    if (queue.state.unconfirmed !== 5 || queue.state.pending !== 0) throw Error("input count mixed with accepted steps");
    const [firstPatch, secondPatch, renamed, invalid, restored] = await Promise.all([submitted, second, firstRename, rejected, restore]);
    if (firstPatch.to.cursor !== 1 || secondPatch.to.cursor !== 2 || !invalid || queue.pending !== 4) throw Error("admission lost input order");
    if (queue.state.unconfirmed !== queue.pending) throw Error("denied input still counts as unconfirmed");
    if (renamed.edit.meta.title.before !== id || restored.edit.meta.title.before !== "Renamed") throw Error("stale rename context");
    await queue.drain();
    return { before, generation: queue.head.generation, title: queue.head.summary.title, count: history.blockCount, pending: queue.pending };
  });
  assert.deepEqual(result, { before: [0, 0], generation: 5, title: "verified", count: 2, pending: 0 });
});

test("uncached saves replay exact bytes and recheck portability on a metadata rebase", async t => {
  const page = await openPage(await isolated(t));
  const result = await page.evaluate(async () => {
    const id = "cold-save", size = { width: 4, height: 4, length: 4 };
    const history = new SceneHistory();
    await storage.createProject({ id, title: id, size, updated: 1, snapshot: history.exportSnapshot() });
    const head = await storage.readProjectHead(id);
    const write = await storage.prepareProjectSave({ head, opId: "cold-first", summary: { title: "First" } });
    const saved = await storage.commitPreparedProjectSave(write);
    const replay = await storage.commitPreparedProjectSave(write);

    const previous = await storage.readProjectHead(id);
    const inspection = { blocksPerMinute: 10, waypoints: [], supplies: {} };
    const edit = new SceneOverlay(history).stageRetitle("First", "Rebased");
    await storage.saveProjectPatch({ head: previous, opId: "change-inspection", inspection });
    const rebased = await storage.saveProjectPatch({ head: previous, opId: "cold-rebase", patch: edit, verifyCurrent() {} });
    const durable = await storage.loadProject(id);
    return { same: JSON.stringify(saved.receipt) === JSON.stringify(replay.receipt), replayed: replay.replayed,
      before: rebased.receipt.before.generation, generation: durable.generation, title: durable.title, inspection: durable.inspection };
  });
  assert.deepEqual(result, { same: true, replayed: true, before: 3, generation: 4, title: "Rebased",
    inspection: { blocksPerMinute: 10, waypoints: [], supplies: {} } });
});

test("ordinary saved-recipe edits use the open measurements through successive receipts", async t => {
  const page = await openPage(await isolated(t));
  const result = await page.evaluate(async () => {
    const { ProjectEditQueue } = await import("/src/projectEditQueue.ts");
    const id = "saved-recipe", size = { width: 4, height: 1, length: 1 };
    const seed = new SceneHistory(), marker = "program-" + "b".repeat(64);
    seed.apply([{ x: 0, y: 0, z: 0, state: "minecraft:stone" }], [], { marker });
    await storage.createProject({ id, title: id, size, updated: 1, snapshot: seed.exportSnapshot(),
      programState: [{ marker, recipe: { code: "return 1", seed: 1, parts: [] } }] });
    const { head, history } = await storage.loadProjectScene(id);
    const queue = new ProjectEditQueue(head, history, { current: () => true, changed() {}, sending() {}, confirmed() {} });
    const fail = () => { throw Error("ordinary edit exported a snapshot or read a saved attachment"); };
    history.exportSnapshot = fail;
    const snapshot = SceneOverlay.prototype.exportSnapshot, db = libraryStorage(), payload = db.projectPayload;
    SceneOverlay.prototype.exportSnapshot = db.projectPayload = fail;
    try {
      for (const x of [1, 2]) {
        const staged = queue.stage(draft => draft.stageEdit({ blocks: [{ x, y: 0, z: 0, state: "minecraft:stone" }] }), id);
        if (staged instanceof Promise) throw Error("ordinary edit requested detached verification");
        await queue.drain();
        if (queue.state.problem) throw Error(queue.state.problem);
      }
    } finally {
      SceneOverlay.prototype.exportSnapshot = snapshot;
      db.projectPayload = payload;
    }
    return [queue.head.generation, history.blockCount, (await storage.loadProjectBundle(id)).recipes.length];
  });
  assert.deepEqual(result, [3, 3, 1]);
});

test("create owns its input and a decoded archive is verified with its rewritten asset provenance", async t => {
  const page = await openPage(await isolated(t));
  const values = await page.evaluate(async () => {
    const { packProject, unpackProject } = await import("/src/projectFiles.ts");
    const size = { width: 2, height: 1, length: 1 }, snapshot = new SceneHistory().exportSnapshot();
    const state = "test:" + "x".repeat(2048);
    const raw = storage.createProject({ id: "owned", title: "Owned", size, snapshot, updated: 1 });
    snapshot.base.push({ x: 0, y: 0, z: 0, state });
    await raw;
    const source = { sourceProjectId: "imported", sourceRevision: 1, title: "Imported", size,
      snapshot: new SceneHistory().exportSnapshot(), assets: [{ id: "piece", title: "Piece", width: 1, length: 1,
        blocks: [{ x: 0, y: 0, z: 0, state: "minecraft:glass" }] }] };
    const decoded = await unpackProject(await packProject(source));
    let preflight;
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(task, ...args) {
      if (task.kind === "preflight") preflight = structuredClone(task.project);
      return post.call(this, task, ...args);
    };
    let imported;
    try {
      const importing = storage.createProjectBundle(decoded);
      decoded.assets[0].blocks[0].state = state;
      imported = await importing;
    } finally { Worker.prototype.postMessage = post; }
    const actual = await storage.loadProjectBundle(imported.id);
    return { count: (await storage.loadProject("owned")).snapshot.base.length, verified: preflight?.assets[0],
      actual: actual.assets[0], verifiedId: preflight?.sourceProjectId, id: imported.id };
  });
  assert.equal(values.count, 0);
  assert.equal(values.verifiedId, values.id);
  assert.deepEqual(values.verified, values.actual);
  assert.equal(values.actual.sourceId, "piece");
  assert.equal(values.actual.blocks[0].state, "minecraft:glass");
});

test("asset admission rejects invalid states and oversized assets.json before changing the manifest", async t => {
  const page = await openPage(await isolated(t));
  const result = await page.evaluate(async () => {
    const size = { width: 1, height: 1, length: 1 }, id = "asset-admission";
    await storage.createProject({ size, id, title: id, updated: 1, snapshot: new SceneHistory().exportSnapshot() });
    const reasons = [];
    for (const content of [{ state: "test:" + "a".repeat(2048) }, { state: "minecraft:chest", entity: new Uint8Array(32 * 1024 * 1024) }]) {
      try {
        await storage.saveAsset({ projectId: id, expectedGeneration: 1, title: "Part", size, blocks: [{ x: 0, y: 0, z: 0, ...content }] });
      } catch (error) { reasons.push([error.admission?.decision, error.message]); }
    }
    const head = await storage.readProjectHead(id);
    return { reasons, generation: head.generation, assetsId: head.assetsId };
  });
  assert.deepEqual(result.reasons.map(([decision]) => decision), ["block_unportable", "block_unportable"]);
  assert.match(result.reasons[1][1], /assets\.json/);
  assert.equal(result.generation, 1);
  assert.equal(result.assetsId, null);
});

test("active mode and archive send shared domain run rows to the persistence worker", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const { commitActiveWorkflowMode } = await import("/src/workflowReplicationServiceStorage.ts");
    const { archiveWorkflowRun } = await import("/src/workflowStorage.ts");
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    await seed();
    const { run } = await create(authoredShellGraph({ interior: false }));
    const { project, run: previous } = await libraryStorage().workflowProjectState(run.projectId);
    const next = { ...previous, run: { ...run, runVersion: run.runVersion + 1 } };
    const receipt = { id: JSON.stringify([run.projectId, "mode"]), digest: "a".repeat(64), run: next.run, result: { mode: "free" } };
    const post = Worker.prototype.postMessage, tasks = [];
    Worker.prototype.postMessage = function(message, ...args) {
      if (message.task?.kind === "prepare") {
        const { rows, request } = message.task;
        tasks.push({ stores: rows.map(row => row.store), shared: rows[0].value.run === rows[1].value.run, encodedRows: !!request.writes });
      }
      return post.call(this, message, ...args);
    };
    try {
      await commitActiveWorkflowMode(project, previous, next, "free", receipt, () => {});
      await archiveWorkflowRun(run.projectId, next.run.runVersion);
    } finally { Worker.prototype.postMessage = post; }
    return tasks;
  });
  assert.deepEqual(result, [
    { stores: ["workflowRuns", "workflowReceipts"], shared: true, encodedRows: false },
    { stores: ["workflowRuns", "workflowArchives"], shared: true, encodedRows: false },
  ]);
});

test("metadata admission uses the resulting manifest and a returned scene head reloads its matching history", async t => {
  const page = await openPage(await isolated(t));
  const result = await page.evaluate(async () => {
    const id = "manifest", size = { width: 3, height: 1, length: 1 };
    await storage.createProject({ id, title: id, size, updated: 0, snapshot: new SceneHistory().exportSnapshot() });
    const scene = await storage.loadProjectScene(id);
    const summary = { sourceFormat: "schem", workflowMode: "strict_replication" };
    const projected = [];
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function(task, ...args) {
      if (task.kind === "preflight") projected.push([task.project.sourceFormat, task.project.workflowMode, task.mode]);
      return post.call(this, task, ...args);
    };
    let blocked;
    try { await storage.saveProjectPatch({ head: scene.head, projectScene: scene, summary, opId: "missing-source" }); }
    catch (error) { blocked = error.admission?.decision; }
    finally { Worker.prototype.postMessage = post; }
    const untouched = await storage.readProjectHead(id);
    const patch = new SceneOverlay(scene.history).stageEdit({ blocks: [{ x: 1, y: 0, z: 0, state: "minecraft:stone" }] });
    const saved = await storage.saveProjectPatch({ head: scene.head, patch, opId: "append" });
    const next = await storage.saveProjectPatch({ head: saved.head, summary: { title: "Next" }, opId: "rename" });
    return { projected, blocked, original: untouched.generation, after: next.head.generation, title: next.head.summary.title };
  });
  assert.deepEqual(result, { projected: [["schem", "strict_replication", "full"], ["schem", "strict_replication", "current"]],
    blocked: "block_unportable", original: 1, after: 3, title: "Next" });
});

test("a metadata rebase retains the captured inspection while preserving the winner's new asset", async t => {
  const page = await openPage(await isolated(t));
  const result = await page.evaluate(async () => {
    const id = "captured", size = { width: 2, height: 1, length: 1 };
    await storage.createProject({ id, title: id, size, updated: 0, snapshot: new SceneHistory().exportSnapshot() });
    const scene = await storage.loadProjectScene(id);
    const inspection = { blocksPerMinute: 30, waypoints: [], supplies: {} };
    const db = libraryStorage(), commit = db.commitProject, requests = [];
    db.commitProject = async function(encoded, ...rest) {
      const request = JSON.parse(encoded);
      if (request.opId === "capture") {
        requests.push([request.expected.generation, request.payloads[0].value.blocksPerMinute]);
        if (requests.length === 1) {
          await storage.saveAsset({ projectId: id, expectedGeneration: 1, title: "Winner", size,
            blocks: [{ x: 0, y: 0, z: 0, state: "minecraft:stone" }] });
          inspection.blocksPerMinute = 999;
        }
      }
      return commit.call(this, encoded, ...rest);
    };
    try { await storage.saveProjectPatch({ head: scene.head, projectScene: scene, inspection, opId: "capture", verifyCurrent() {} }); }
    finally { db.commitProject = commit; }
    const bundle = await storage.loadProjectBundle(id);
    return [requests, bundle.inspection.blocksPerMinute, bundle.assets[0].title];
  });
  assert.deepEqual(result, [[[1, 30], [2, 30]], 30, "Winner"]);
});

test("a recovered legacy generation offers the verified current archive only after consent", async t => {
  const page = await openPage(await isolated(t));
  const result = await page.evaluate(async () => {
    const { packStoredProjectForExport, unpackProject } = await import("/src/projectFiles.ts");
    const { projectRowsFromSnapshot, encodeProjectCommit } = await import("/src/projectPersistenceProtocol.ts");
    const id = "legacy-recovery", point = { x: 0, y: 0, z: 0 }, size = { width: 1, height: 1, length: 1 };
    const legacy = new SceneHistory([{ ...point, state: "test:" + "x".repeat(2048) }]);
    const rows = projectRowsFromSnapshot(legacy.exportSnapshot(), { id, baseId: "old", generation: 1, summary: { title: id, updated: 0, size } }, String);
    const seed = await libraryStorage().commitProject(encodeProjectCommit({ formatVersion: 2, projectId: id, opId: "seed", expected: null,
      mutation: { kind: "create", ...rows } }));
    if (seed.status !== "committed") throw Error(JSON.stringify(seed));
    let offers = 0;
    const decline = async () => { offers++; return false; };
    const invalid = await packStoredProjectForExport(id, 1, decline).then(() => false, () => true);
    const scene = await storage.loadProjectScene(id);
    const patch = new SceneOverlay(scene.history).stageEdit({ blocks: [{ ...point, state: "minecraft:air" }] });
    await storage.saveProjectPatch({ head: scene.head, projectScene: scene, opId: "recover", patch });
    const declined = await packStoredProjectForExport(id, 2, decline);
    const current = await unpackProject(await packStoredProjectForExport(id, 2, async (_limits, _signal, reason) => {
      if (!reason) throw Error("missing history validation reason");
      offers++;
      return true;
    }));
    return { offers, invalid, declined, current: current.snapshot, retained: (await storage.loadProjectBundle(id)).snapshot.edits.length };
  });
  assert.deepEqual(result, { offers: 2, invalid: true, declined: null, current: { formatVersion: 1, cursor: 0, revision: 0, edits: [], base: [] }, retained: 1 });
});

test("opened row accounting and a successful file preflight are reused on the first durable edit", async t => {
  const page = await openPage(await isolated(t));
  const result = await page.evaluate(async () => {
    const { ProjectEditQueue } = await import("/src/projectEditQueue.ts");
    const id = "measured", size = { width: 256, height: 1, length: 32 };
    const blocks = Array.from({ length: 8192 }, (_, i) => ({ x: i % 256, y: 0, z: i >> 8, state: "minecraft:stone" }));
    await storage.createProject({ id, title: id, size, updated: 0, snapshot: new SceneHistory(blocks).exportSnapshot() });
    await storage.saveAsset({ projectId: id, expectedGeneration: 1, title: "Stone", size, blocks: [blocks[0]] });
    const scene = await storage.loadProjectScene(id), events = { current: () => true, changed() {}, confirmed() {}, sending() {} };
    const queue = new ProjectEditQueue(scene.head, scene.history, events);
    const stringify = JSON.stringify, post = Worker.prototype.postMessage;
    let measuredRows = 0, verified = 0;
    JSON.stringify = function(value, ...args) {
      if (value?.state && typeof value.x === "number") measuredRows++;
      return stringify.call(this, value, ...args);
    };
    Worker.prototype.postMessage = function(task, ...args) {
      if (task.kind === "preflight") verified++;
      return post.call(this, task, ...args);
    };
    try {
      await queue.stage(draft => draft.stageEdit({ blocks: [{ ...blocks[0], state: "minecraft:glass" }] }), id);
      await queue.drain();
      return [queue.head.generation, verified, measuredRows];
    } finally { JSON.stringify = stringify; Worker.prototype.postMessage = post; }
  });
  assert.equal(result[0], 3);
  assert.equal(result[1], 1);
  assert.ok(result[2] < 10, String(result));
});

test("guarded recovery uses the actual successor slot and reads its IDB index without loading run contents", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { prepareProjectWriteAsync, recoverProjectWrite, submitProjectWrite } = await import("/src/projectWriteSet.ts");
    const { readGuardedReceiptIdb } = await import("/src/projectIdb.ts");
    const { projectHeadToken } = await import("/src/projectPersistenceProtocol.ts");
    await seed();
    const { run } = await create(authoredShellGraph({ interior: false }));
    const id = run.projectId, opId = "guarded-transition", db = libraryStorage();
    const { project, run: previous } = await db.workflowProjectState(id);
    const next = { ...previous, archived: true, run: { ...run, runVersion: run.runVersion + 1 } };
    const write = await prepareProjectWriteAsync({ projectId: id, expected: projectHeadToken(project), opId,
      expectedWorkflow: { runId: run.runId, runVersion: run.runVersion }, mutation: { kind: "none" },
      checks: [{ store: "workflowRuns", id, runVersion: run.runVersion }],
    }, [{ store: "workflowRuns", id, value: next }]);
    if ((await submitProjectWrite(write)).status !== "committed") throw Error("guarded transition failed");
    const get = IDBObjectStore.prototype.get, parse = JSON.parse;
    let state, ack;
    try {
      IDBObjectStore.prototype.get = function(...args) {
        if (this.name === "workflowRuns") throw Error("read the entire workflow run during guarded recovery");
        return get.apply(this, args);
      };
      JSON.parse = function(value, ...args) {
        if (value === write.encoded) throw Error("decoded the verified write on the sender");
        return parse.call(this, value, ...args);
      };
      state = await readGuardedReceiptIdb(id, opId);
      ack = await recoverProjectWrite(write);
    } finally { IDBObjectStore.prototype.get = get; JSON.parse = parse; }
    const transported = { projectId: id, opId, encoded: write.encoded };
    const restored = await recoverProjectWrite(transported);
    const { saveProjectPatch } = await import("/src/storage.ts");
    await saveProjectPatch({ head: project, opId: "advance-head", summary: { title: "Newer" } });
    const stale = await recoverProjectWrite(transported);
    const durable = await db.commitProject(write.encoded);
    return [state.activeWorkflow, ack?.opId, next.run.runId, next.run.runVersion, restored?.opId, stale, durable.status];
  });
  assert.deepEqual(result.slice(0, 2), [{ runId: result[2], runVersion: result[3], archived: true }, "guarded-transition"]);
  assert.deepEqual(result.slice(4), ["guarded-transition", undefined, "conflict"]);
});

test("a small ordinary guarded commit validates a large active run from index keys", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { encodeProjectCommit, projectHeadToken } = await import("/src/projectPersistenceProtocol.ts");
    const { projectIdbTransaction } = await import("/src/projectIdb.ts");
    await seed();
    const { run } = await create(authoredShellGraph({ interior: false }));
    const id = run.projectId, db = libraryStorage();
    await projectIdbTransaction("workflowRuns", "readwrite", (work, done) => {
      const store = work.transaction.objectStore("workflowRuns");
      const row = store.get(id);
      work.after([row], () => { store.put({ ...row.result, fixturePadding: "x".repeat(4 * 1024 * 1024) }); done(); });
    });
    const expected = projectHeadToken(await db.projectHead(id));
    const write = (opId, runVersion) => encodeProjectCommit({ formatVersion: 2, projectId: id, opId, expected,
      expectedWorkflow: { runId: run.runId, runVersion }, mutation: { kind: "update", updated: 2, summary: { title: "Guarded" } } });
    const commit = write("guarded", run.runVersion);
    const get = IDBObjectStore.prototype.get, cursor = IDBIndex.prototype.openKeyCursor;
    const keys = [];
    IDBObjectStore.prototype.get = function(...args) {
      if (this.name === "workflowRuns") throw Error("ordinary guarded commit read the run payload");
      return get.apply(this, args);
    };
    IDBIndex.prototype.openKeyCursor = function(...args) {
      if (this.objectStore.name === "workflowRuns") keys.push([this.name, this.objectStore.transaction.mode]);
      return cursor.apply(this, args);
    };
    try {
      const stale = await db.commitProject(write("stale-run", run.runVersion + 1));
      const first = await db.commitProject(commit), replay = await db.commitProject(commit);
      return [stale.status, first.status, replay.status, first.receipt.id === replay.receipt.id,
        keys.filter(([index, mode]) => index === "byReplayGuard" && mode === "readwrite").length];
    } finally { IDBObjectStore.prototype.get = get; IDBIndex.prototype.openKeyCursor = cursor; }
  });
  assert.deepEqual(result, ["conflict", "committed", "replayed", true, 3]);
});

test("an unindexed legacy guard loads in the worker and is rechecked before a small write", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { encodeProjectCommit, projectHeadToken } = await import("/src/projectPersistenceProtocol.ts");
    const { projectIdbTransaction } = await import("/src/projectIdb.ts");
    await seed();
    const { run } = await create(authoredShellGraph({ interior: false }));
    const db = libraryStorage(), id = run.projectId;
    await projectIdbTransaction("workflowRuns", "readwrite", (work, done) => {
      const store = work.transaction.objectStore("workflowRuns");
      const row = store.get(id);
      work.after([row], () => { const { archiveKey, ...legacy } = row.result; store.put(legacy); done(); });
    });
    const encoded = encodeProjectCommit({ formatVersion: 2, projectId: id, opId: "legacy-guard", expected: projectHeadToken(await db.projectHead(id)),
      expectedWorkflow: { runId: run.runId, runVersion: run.runVersion }, mutation: { kind: "update", updated: 3, summary: { title: "Later" } } });
    const post = Worker.prototype.postMessage, get = IDBObjectStore.prototype.get;
    const tasks = [];
    Worker.prototype.postMessage = function(message, ...args) {
      if (message.task?.query?.kind === "run") tasks.push(message.task.query.id);
      return post.call(this, message, ...args);
    };
    IDBObjectStore.prototype.get = function(...args) {
      if (this.name === "workflowRuns") throw Error("legacy guard loaded on sender");
      return get.apply(this, args);
    };
    try { return [(await db.commitProject(encoded)).status, tasks.length, tasks[0] === id]; }
    finally { Worker.prototype.postMessage = post; IDBObjectStore.prototype.get = get; }
  });
  assert.deepEqual(result, ["committed", 1, true]);
});

test("IDB compares run contents and converts candidate entities before opening its write transaction", async t => {
  const page = await openPage(await isolated(t));
  const fixture = require("./fixtures/workflow-view-keys.json").vectors[0].row;
  const result = await page.evaluate(async active => {
    const { projectHeadToken, encodeProjectCommit } = await import("/src/projectPersistenceProtocol.ts");
    const id = active.id, opId = "domain-rows", receiptId = JSON.stringify([id, opId]);
    await storage.createProject({ id, title: id, size: { width: 1, height: 1, length: 1 }, updated: 0,
      snapshot: new SceneHistory().exportSnapshot() });
    for (const artifact of Object.values(active.run.artifacts)) if (artifact.candidate) {
      artifact.candidate.changes = [{ x: 0, y: 0, z: 0, state: "minecraft:chest", entity: [17, 203] }];
    }
    active.run.comparisonProbe = { check: true };
    const encoded = encodeProjectCommit({ formatVersion: 2, projectId: id, opId, expected: projectHeadToken(await storage.readProjectHead(id)),
      mutation: { kind: "none" }, checks: [{ store: "workflowRuns", id, runVersion: null }, { store: "workflowReceipts", id: receiptId, generation: null }],
      writes: [{ store: "workflowRuns", id, value: active },
        { store: "workflowReceipts", id: receiptId, value: { id: receiptId, digest: "a".repeat(64), run: active.run } }] });
    const tx = IDBDatabase.prototype.transaction, keys = Object.keys, from = Uint8Array.from;
    let opened = false, comparisons = 0, converted = 0;
    IDBDatabase.prototype.transaction = function(stores, mode, ...rest) {
      if (mode === "readwrite") opened = true;
      return tx.call(this, stores, mode, ...rest);
    };
    Object.keys = function(value) {
      if (value?.comparisonProbe) {
        if (opened) throw Error("compared run contents during write transaction");
        comparisons++;
      }
      return keys(value);
    };
    Uint8Array.from = function(value, ...rest) {
      if (value?.[0] === 17 && value[1] === 203) {
        if (opened) throw Error("constructed candidate entities during write transaction");
        converted++;
      }
      return from.call(this, value, ...rest);
    };
    try { return [(await libraryStorage().commitProject(encoded)).status, comparisons, converted]; }
    finally { IDBDatabase.prototype.transaction = tx; Object.keys = keys; Uint8Array.from = from; }
  }, fixture);
  assert.equal(result[0], "committed");
  assert.ok(result[1] > 0 && result[2] > 0, String(result));
});
