import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestVite, viteFsUrl } from "../support/test-host.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
const studio = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
const packages = viteFsUrl(new URL("../../packages/", import.meta.url));

async function setup(page, url) {
  await page.goto(url);
  await page.evaluate(async packages => {
    const { createTemplateGraph } = await import(packages + "core/src/workflowTemplates.ts");
    const { SceneHistory, SceneOverlay } = await import(packages + "core/src/index.ts");
    const store = await import("/src/storage.ts");
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { newWorkflowRun, workflowCurrentInstance } = await import("/src/workflowRunState.ts");
    const { archiveWorkflowRun } = await import("/src/workflowStorage.ts");
    const { attachWorkflowReference, readWorkflowReferenceAssets, switchProjectWorkflowMode } = await import("/src/workflowReferenceStorage.ts");
    const { commitWorkflowRunCreation, commitWorkflowExecution, workflowApprovalSize, executionReceipt } =
      await import("/src/workflowExecutionStorage.ts");
    const { prepareProjectWrite, submitProjectWrite } = await import("/src/projectWriteSet.ts");
    const { projectCommitDigest, projectHeadToken } = await import("/src/projectPersistenceProtocol.ts");
    const { prepareAgentProgram } = await import("/src/agentPrograms.ts");
    const { commitEdit } = await import("/src/agentEditCandidates.ts");
    const { readStrictProgramPreview } = await import("/src/agentEditCandidates.ts");
    const { unpackProject, packStoredProjectForExport } = await import("/src/projectFiles.ts");
    const db = libraryStorage();
    const size = { width: 19, height: 12, length: 17 };
    const point = (x, y, z) => ({ x, y, z });
    const block = (x, y, z) => ({ ...point(x, y, z), state: "minecraft:stone" });
    const bounds = size => ({ min: point(0, 0, 0), max: point(size.width - 1, size.height - 1, size.length - 1) });
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    async function reject(f, pattern) {
      try { await f(); } catch (error) {
        check(pattern.test(error.message), "Unexpected error: " + error.message);
        return;
      }
      throw new Error("Expected operation to fail");
    }
    async function create(id) {
      await store.createProject({ id, title: id, size, expandable: true, updated: 1,
        snapshot: new SceneHistory().exportSnapshot() });
      return store.loadProjectScene(id);
    }
    async function start(scene, preset = "replication", previous) {
      const initial = newWorkflowRun(scene.head.id, `checkpoint:${scene.head.revision}:${scene.head.cursor}`,
        preset, (previous?.run.runVersion ?? 0) + 1,
        { graph: createTemplateGraph(preset === "replication" ? "photo_replica" : "whole_build") });
      const row = { ...initial, execution: { generation: scene.head.generation } };
      const started = await commitWorkflowRunCreation(scene.head, previous, row);
      check(started.result.status === "committed", "start commit failed");
      return started;
    }
    function guard(scene, active) {
      return { projectId: scene.head.id, expectedGeneration: scene.head.generation,
        expectedWorkflow: active ? { runId: active.run.runId, runVersion: active.run.runVersion } : null };
    }
    function photo(width = 48, height = 32, type = "image/png", noise = false) {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (noise) {
        const image = context.createImageData(width, height);
        let random = -6321935;
        for (let i = 0; i < image.data.length; i++) {
          random ^= random << 13;
          random ^= random >>> 17;
          random ^= random << 5;
          image.data[i] = random & 255;
        }
        context.putImageData(image, 0, 0);
      } else {
        context.fillStyle = "orange";
        context.fillRect(0, 0, width, height);
      }
      return { base64: canvas.toDataURL(type).split(",")[1], facing: "front", sourceUrl: "https://example.test/plate",
        crop: { x: 0.1, y: 0.2, width: 0.7, height: 0.6 } };
    }
    function contextFor(scene) {
      const { head, history } = scene;
      return { projectId: head.id, title: head.summary.title, revision: head.generation, contextRevision: 4,
        size: head.summary.size, expandable: head.summary.expandable, projectBounds: bounds(head.summary.size),
        writeRange: null, timeline: { position: history.version, latestPosition: history.latestVersion },
        blocks: history.blocks(), parts: history.parts(), projectScene: { head, history } };
    }
    Object.assign(window, { f: { SceneHistory, SceneOverlay, store, db, create, start, guard, check, reject, photo,
      attachWorkflowReference, readWorkflowReferenceAssets, switchProjectWorkflowMode, archiveWorkflowRun,
      commitWorkflowExecution, workflowApprovalSize, executionReceipt, projectCommitDigest, projectHeadToken,
      prepareProjectWrite, submitProjectWrite, packStoredProjectForExport, unpackProject,
      contextFor, workflowCurrentInstance, prepareAgentProgram, commitEdit, readStrictProgramPreview, block } });
  }, packages);
}

test("reference images and strict replication use shared IndexedDB transactions", { timeout: 240_000 }, async t => {
  const viteServer = await startTestVite({ root: studio, configFile: false, logLevel: "error",
    plugins: [{ name: "reference-test", configureServer({ middlewares }) {
      middlewares.use("/reference-test", (_req, res) => {
        res.setHeader("Content-Type", "text/html");
        res.end("<!doctype html><title>Reference storage</title>");
      });
    } }] });
  t.after(() => viteServer.close());
  const url = `http://127.0.0.1:${viteServer.httpServer.address().port}/reference-test`;
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" });
  t.after(() => browser.close());
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  const other = await context.newPage();
  await Promise.all([setup(page, url), setup(other, url)]);

  await t.test("offline archive, replay and a run changed while decoding", async () => {
    const result = await page.evaluate(async () => {
      const { create, start, store, db, guard, check, reject, photo, attachWorkflowReference: attach,
        readWorkflowReferenceAssets: read, archiveWorkflowRun, packStoredProjectForExport, unpackProject, projectCommitDigest } = f;
      const id = "portable";
      const original = await create(id);
      const saved = await store.saveAsset({ projectId: id, expectedGeneration: original.head.generation, title: "Masonry",
        size: original.head.summary.size, blocks: [{ x: 0, y: 0, z: 0, state: "minecraft:stone" }] });
      const started = await start(await store.loadProjectScene(id));
      check(started.generation === saved.generation + 1 && started.row.execution.generation === started.generation,
        "strict activation did not advance project and execution together");
      let scene = await store.loadProjectScene(id);
      let run = (await db.workflowProjectState(id)).run;
      const prior = guard(scene, run);
      const input = photo(2048, 1024, "image/jpeg");
      const first = await attach(prior, "reference", "attach-front", input);
      check(first.asset.width === 1536 && first.asset.height === 768 && first.asset.sha256.length === 64, "downsampled dimensions or hash");
      const replay = await attach(prior, "reference", "attach-front", input);
      check(replay.replayed && replay.asset.refId === first.asset.refId, "exact operation did not replay");
      await reject(() => attach(prior, "reference", "attach-front", { ...input, facing: "left" }), /already been used/);
      scene = await store.loadProjectScene(id);
      run = (await db.workflowProjectState(id)).run;
      check(run.execution.generation === scene.head.generation, "attachment invalidated a current execution binding");
      const active = guard(scene, run);
      const rear = await attach(active, "reference", "attach-back", { ...photo(32, 24, "image/webp"), facing: "back" });
      await reject(() => attach(prior, "reference", "attach-front", input), /changed/);
      scene = await store.loadProjectScene(id);
      run = (await db.workflowProjectState(id)).run;
      const latest = guard(scene, run);
      const assets = await read(latest);
      check(assets.length === 2 && assets[1].refId === rear.asset.refId && assets[0].sourceUrl === input.sourceUrl, "reference read mismatch");
      await reject(() => attach(latest, "reference", "fake", { ...input, base64: "PHN2Zy8+" }), /type/);
      const { add } = IDBObjectStore.prototype;
      let orphan;
      IDBObjectStore.prototype.add = function (row, ...args) {
        if (this.name === "projectPayloads" && row.kind === "referenceAssets") orphan = row.id;
        if (this.name === "projectCommitReceipts" && row.projectId === id) throw new Error("forced attachment receipt failure");
        return add.call(this, row, ...args);
      };
      try {
        await reject(() => attach(latest, "reference", "disk-failure", photo()), /forced attachment receipt failure/);
      } finally {
        IDBObjectStore.prototype.add = add;
      }
      check(orphan && !await db.projectPayload(orphan) && (await read(latest)).length === 2, "receipt abort leaked an attachment or run version");
      const bytes = await packStoredProjectForExport(id, latest.expectedGeneration, () => false);
      const bundle = await unpackProject(bytes);
      const restored = await store.createProjectBundle(bundle);
      const restoredAssets = await store.listAssets(restored.id);
      check(restoredAssets.length === 1 && restoredAssets[0].title === "Masonry", "import lost the building asset");
      const offline = await read({ projectId: restored.id, expectedGeneration: restored.generation, expectedWorkflow: null });
      const normalized = entries => entries.map(entry => Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b))));
      check(JSON.stringify(normalized(assets)) === JSON.stringify(normalized(offline)), "portable round-trip lost reference data");
      check(restored.workflowMode === "strict_replication", "import unlocked the project");

      await new Promise(resolve => {
        const original = HTMLCanvasElement.prototype.toBlob;
        HTMLCanvasElement.prototype.toBlob = function (...args) {
          HTMLCanvasElement.prototype.toBlob = original;
          archiveWorkflowRun(id, run.run.runVersion).then(() => original.apply(this, args));
        };
        resolve(reject(() => attach(latest, "reference", "late", photo()), /changed/));
      });
      check(await db.projectCommitReceipt(id, "workflow-reference:" + await projectCommitDigest("late")) === undefined, "stale attachment published a receipt");
      check((await read({ ...latest, expectedWorkflow: null })).length === 2, "stale attachment changed the offline manifest");
      await reject(() => attach(active, "reference", "attach-back", { ...photo(32, 24, "image/webp"), facing: "back" }), /changed/);
      return [assets.length, restored.workflowMode];
    });
    assert.deepEqual(result, [2, "strict_replication"]);
  });

  await t.test("a duplicate attachment replays when its bundle read crosses the winning commit", async () => {
    const args = await page.evaluate(async () => {
      const { create, start, store, db, guard, photo } = f;
      const id = "reference-redelivery";
      await start(await create(id), "standard");
      return [guard(await store.loadProjectScene(id), (await db.workflowProjectState(id)).run), "front", "same-delivery", photo()];
    });
    await page.evaluate(args => {
      const { db } = f;
      const read = db.projectHistory;
      db.projectHistory = async function(...params) {
        db.projectHistory = read;
        await new Promise(resolve => { window.resumeAttachment = resolve; });
        return read.apply(this, params);
      };
      window.delayedAttachment = f.attachWorkflowReference(...args);
    }, args);
    await page.waitForFunction(() => Boolean(window.resumeAttachment));
    const winner = await other.evaluate(args => f.attachWorkflowReference(...args), args);
    const replay = await page.evaluate(() => { window.resumeAttachment(); return window.delayedAttachment; });
    assert.deepEqual(replay, { ...winner, replayed: true });
  });

  await t.test("same-node quota and racing attachments are atomic", async () => {
    await page.evaluate(async () => {
      const { create, start, store, db, guard, check, photo, attachWorkflowReference: attach } = f;
      const id = "quota";
      await start(await create(id), "standard");
      const image = photo(750, 635, "image/png", true);
      const snapshot = async () => guard(await store.loadProjectScene(id), (await db.workflowProjectState(id)).run);
      for (let i = 0; i < 3; i++) {
        const result = await attach(await snapshot(), "reference", "fill-" + i, image);
        check(result.asset.byteLength > (8 * 1024 * 1024) / 5 && result.asset.byteLength <= 2 * 1024 * 1024, "bad quota fixture");
      }
      window.race = { guard: await snapshot(), image };
    });
    await other.evaluate(async race => { window.race = race; }, await page.evaluate(() => window.race));
    const attempt = (page, operationId) => page.evaluate(async operationId => {
      try { return await f.attachWorkflowReference(race.guard, "reference", operationId, race.image); }
      catch (error) { return error.message; }
    }, operationId);
    const results = await Promise.all([attempt(page, "concurrent-a"), attempt(other, "concurrent-b")]);
    assert.equal(results.filter(result => typeof result === "object").length, 1);
    assert.match(results.find(result => typeof result === "string"), /changed/);
    await page.evaluate(async () => {
      const { store, db, guard, check, reject, attachWorkflowReference: attach, readWorkflowReferenceAssets: read } = f;
      const next = guard(await store.loadProjectScene("quota"), (await db.workflowProjectState("quota")).run);
      await reject(() => attach(next, "reference", "over-quota", race.image), /node byte quota/);
      check((await read(next)).length === 4, "failed quota check mutated the project or the run");
    });
  });

  await t.test("archive-wide reference and ZIP budgets fence the write and permit a verified legacy flatten", async () => {
    const result = await page.evaluate(async () => {
      const { create, start, store, db, guard, check, photo, attachWorkflowReference: attach,
        projectCommitDigest, packStoredProjectForExport: pack, unpackProject } = f;
      const { projectIdbTransaction } = await import("/src/projectIdb.ts");
      const id = "archive-wide", mib = 1024 ** 2;
      const scene = await create(id);
      const state = "test:" + "s".repeat(2000);
      const block = x => ({ x, y: 0, z: 0, state });
      const assetBlocks = Array.from({ length: 6200 }, (_, x) => block(x));
      await store.saveAsset({ projectId: id, expectedGeneration: scene.head.generation, title: "Large portable asset",
        size: { width: assetBlocks.length, height: 1, length: 1 }, blocks: assetBlocks });
      await start(await store.loadProjectScene(id), "standard");
      const current = async () => {
        const { project: head, run } = await db.workflowProjectState(id);
        return guard({ head }, run);
      };
      const image = photo(750, 635, "image/png", true);
      await attach(await current(), "original", "first", image);
      const project = await store.loadProjectBundle(id);
      const head = await db.projectHead(id);
      const [original] = project.referenceAssets;
      const itemBytes = JSON.stringify(original).length;
      const refs = Array.from({ length: Math.floor((64 * mib - 1024) / itemBytes) }, (_, i) =>
        ({ ...original, nodeId: "view-" + i, refId: "offline-" + i }));
      const refsBytes = entries => entries.reduce((n, entry) => n + JSON.stringify(entry).length + 1, 1);
      const bytes = refsBytes(refs);
      check(bytes < 64 * mib && bytes + itemBytes > 64 * mib, "expected a portable reference manifest one image below the limit");

      // Install legacy rows directly. All decisions, receipts, consent and archive reads below use production entry points.
      async function seedManifest(references, edit) {
        const referenceAssetsId = crypto.randomUUID();
        const root = { ...head, referenceAssetsId };
        if (edit) Object.assign(root, { revision: 2, cursor: 0, blockRevision: 2, latestEditId: edit.nodeId,
          summary: { ...root.summary, size: { width: edit.blocks.length, height: 1, length: 1 } } });
        await projectIdbTransaction(["projects", "projectPayloads", "projectEdits"], "readwrite", (work, done) => {
          work.transaction.objectStore("projectPayloads").add({ id: referenceAssetsId, kind: "referenceAssets", value: references });
          if (edit) work.transaction.objectStore("projectEdits").put(edit);
          work.transaction.objectStore("projects").put(root);
          done();
        });
      }
      const unexpectedOffer = () => { throw Error("the original full archive must fit"); };
      async function denied(operation, decision, diagnostic) {
        const before = await current();
        const beforeHead = await db.projectHead(id);
        const saved = await attach(before, "new-node", operation, image).then(() => null, e => e);
        check(saved?.admission?.decision === decision && diagnostic.test(saved.message), "unexpected admission: " + saved?.message);
        check(JSON.stringify(await current()) === JSON.stringify(before), "a denied reference advanced the head or run");
        check((await db.projectHead(id)).referenceAssetsId === beforeHead.referenceAssetsId, "a denied reference replaced the manifest");
        check(!await db.projectCommitReceipt(id, "workflow-reference:" + await projectCommitDigest(operation)), "a denied reference wrote a receipt");
      }
      await seedManifest(refs);
      check((await pack(id, head.generation, unexpectedOffer)).byteLength > 0, "pre-attachment export");
      await denied("entry-budget", "block_unportable", /references\.json/);

      // The extra image still fits its own entry here. Its bytes alone push the full
      // archive past 160 MiB, while flattening omits the single large redo edit.
      const fewer = refs.slice(0, -1);
      const historyBytes = 160 * mib - refsBytes(fewer) - JSON.stringify(project.assets).length - Math.floor(itemBytes / 2);
      const count = Math.floor(historyBytes / (JSON.stringify(block(20000)).length + 1));
      const redo = { nodeId: "large-redo", parent: null, baseId: head.baseId, position: 1,
        blocks: Array.from({ length: count }, (_, x) => block(x)), partChanges: [] };
      check(historyBytes < 96 * mib && count < 65536, "the redo fits the v5 history entry and bounds");
      await seedManifest(fewer, redo);
      check((await pack(id, head.generation, unexpectedOffer)).byteLength > 0, "pre-attachment combined archive");
      await denied("combined-budget", "warn_current_only", /160 MiB/);

      await seedManifest(refs, redo);
      const offers = [];
      const decide = answer => async (limits, _signal, reason) => {
        offers.push(reason);
        check(!limits.length && reason.includes("160 MiB"), "expected a combined ZIP diagnostic");
        return answer;
      };
      check(await pack(id, head.generation, decide(false)) === null, "declined flatten published an archive");
      const flat = await unpackProject(await pack(id, head.generation, decide(true)));
      const retained = await db.projectHead(id);
      return [offers.length, flat.referenceAssets.length === refs.length, flat.assets[0].blocks.length,
        flat.snapshot.edits.length, retained.latestEditId, retained.generation === head.generation];
    });
    assert.deepEqual(result, [2, true, 6200, 0, "large-redo", true]);
  });

  await t.test("strict mode blocks bare history/scene writes across tabs and preserves preview and human unlock", async () => {
    await page.evaluate(async () => { await f.start(await f.create("writes")); });
    await other.evaluate(async () => {
      const { store, db, guard, SceneOverlay, block, reject, check, prepareAgentProgram, commitEdit, readStrictProgramPreview, contextFor,
        workflowApprovalSize, commitWorkflowExecution, executionReceipt, switchProjectWorkflowMode, workflowCurrentInstance,
        projectCommitDigest, projectHeadToken, prepareProjectWrite, submitProjectWrite, archiveWorkflowRun } = f;
      const id = "writes";
      let scene = await store.loadProjectScene(id);
      let active = (await db.workflowProjectState(id)).run;
      const patch = new SceneOverlay(scene.history).stageEdit({ blocks: [block(0, 0, 0)] });
      await reject(() => store.saveProjectPatch({ head: scene.head, patch, opId: "bare-agent", writeOrigin: "agent" }), /strict replication/);
      check(await db.projectCommitReceipt(id, "bare-agent") === undefined, "strict rejection wrote a receipt");
      const current = contextFor(scene);
      const host = { owner: "agent", windowId: "agent-window", projectId: current.projectId, verify: () => {}, read: () => ({ build: current }) };
      const guards = { projectId: id, revision: scene.head.generation, contextRevision: current.contextRevision };
      const preview = await prepareAgentProgram(host, { opId: "strict-reference-preview", guards, label: "Preview",
        code: "voxel.scope('plot', () => voxel.block(0,0,0,'minecraft:stone'))" });
      check(preview.previewOnly && !preview.applied && preview.changes.added === 1, "strict preview mutated the scene or lost the candidate diff");
      check(!await readStrictProgramPreview(current, { owner: host.owner, windowId: host.windowId, caller: "mcp" }, preview.previewId,
        { runId: active.run.runId, runVersion: active.run.runVersion, nodeId: "build.shell" }, { partId: "wall", guideId: "mass" }),
        "An unbound strict overlay was available for workflow consumption");
      await reject(() => commitEdit(host, { opId: "strict-reference-commit", previewId: preview.previewId }), /strict replication/);
      check((await store.loadProjectScene(id)).history.version === 0, "preview wrote history");

      const expanded = { width: 26, height: 12, length: 17 };
      const overlay = new SceneOverlay(scene.history);
      const guides = [{ guideId: "mass", kind: "mass", name: "Mass",
        boxes: [{ min: { x: 0, y: 0, z: 0 }, max: { x: 25, y: 2, z: 8 } }] }];
      const layout = overlay.stageEdit({ workflow: { guides, ownership: [], macro: { guides, storeys: [], front: "+z", eaveY: 2, bays: [] } },
      meta: { marker: "layout-approval", author: "user" } });
      await reject(() => Promise.resolve(workflowApprovalSize(scene.head, expanded, false)), /Confirm the required expansion/);
      const expansion = workflowApprovalSize(scene.head, expanded, true);
      const macro = layout.workflow.after.macro;
      const preceding = Object.fromEntries(["ref.photo", "plan.brief", "palette.roles"].map(id =>
        [id, { ...active.run.nodes[id], status: "succeeded" }]));
      const run = { ...active.run,
        nodes: { ...active.run.nodes, ...preceding, "plan.macro": { ...active.run.nodes["plan.macro"], status: "awaiting_review" } },
        artifacts: { "plan.macro": { nodeId: "plan.macro", macro, requiredBounds: expanded } } };
      const before = { ...active, run: { ...run, currentInstance: workflowCurrentInstance(run) } };
      const next = { ...before, run: { ...before.run, runVersion: active.run.runVersion + 1,
        nodes: { ...before.run.nodes, "plan.macro": { ...before.run.nodes["plan.macro"], status: "succeeded" } } },
        execution: { generation: scene.head.generation + 1 } };
      const receipt = executionReceipt(JSON.stringify([id, "layout"]), await projectCommitDigest("layout"), next.run);
      const workflowHost = { read: () => current, verify() {} };
      let change;
      await reject(() => commitWorkflowExecution(workflowHost, current, scene.head, active, next, receipt, layout, undefined, false,
        undefined, { size: expansion, confirmExpansion: true }), /Workflow expansion requires the approved exterior layout edit and its measured bounds\./);
      check(await commitWorkflowExecution(workflowHost, current, scene.head, before, next, receipt, layout, undefined, false,
        value => { change = value; }, { size: expansion, confirmExpansion: true }),
        "workflow approval failed");
      check(change.head.summary.size.width === expanded.width, "workflow commit did not publish resized head");
      scene = await store.loadProjectScene(id);
      check(scene.head.summary.size.width === 26 && scene.history.version === 1 && scene.history.workflowState().guides.length === 1,
        "history and size were not committed together");
      const forged = await submitProjectWrite(prepareProjectWrite({ projectId: id, opId: "forged", expected: projectHeadToken(scene.head),
        writeOrigin: "workflow", mutation: { kind: "move", cursor: 0, updated: 1, blocksChanged: false } }));
      check(forged.status === "invalid" && /strict replication/.test(forged.message), "unguarded workflow origin bypassed strict mode");
      const undo = new SceneOverlay(scene.history).stageMove(0);
      await reject(() => store.saveProjectPatch({ head: scene.head, patch: undo, moveTitle: id, opId: "agent-undo", writeOrigin: "agent" }), /strict replication/);
      await store.saveProjectPatch({ head: scene.head, patch: undo, moveTitle: id, opId: "human-undo" });
      scene = await store.loadProjectScene(id);
      active = (await db.workflowProjectState(id)).run;
      await archiveWorkflowRun(id, active.run.runVersion);
      const newPatch = new SceneOverlay(scene.history).stageEdit({ blocks: [block(1, 0, 0)] });
      await reject(() => store.saveProjectPatch({ head: scene.head, patch: newPatch, opId: "after-archive", writeOrigin: "agent" }), /strict replication/);
      const free = await switchProjectWorkflowMode(guard(scene), "free");
      const saved = await store.saveProjectPatch({ head: free, patch: newPatch, opId: "free-agent", writeOrigin: "agent" });
      check(saved.head.summary.workflowMode === "free", "human unlock did not permit the agent write");
    });
  });
});
