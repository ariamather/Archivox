import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { startTestVite, viteFsUrl } from "../support/test-host.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
const studio = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
const core = viteFsUrl(new URL("../../packages/core/src/index.ts", import.meta.url));

async function setup(page, url) {
  await page.goto(url);
  await page.evaluate(async core => {
    const { SceneHistory, SceneOverlay } = await import(core);
    const storage = await import("/src/storage.ts");
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const workflows = await import("/src/workflowStorage.ts");
    const programs = await import("/src/agentProgramsStorage.ts");
    const execution = await import("/src/workflowService.ts");
    const db = libraryStorage();
    const size = { width: 32, height: 32, length: 32 };
    const point = (x = 0, y = 0, z = 0) => ({ x, y, z });
    const block = (x, state = "minecraft:stone", entity) => ({ ...point(x), state, ...(entity && { entity }) });
    const range = { min: point(), max: point(31, 31, 31) };
    const check = (condition, message) => { if (!condition) throw new Error(message); };
    const reject = async (operation, pattern) => {
      try { await operation; } catch (error) {
        if (pattern && !pattern.test(error.message)) throw error;
        return error;
      }
      throw new Error("Expected the operation to fail");
    };
    const create = async (id, blocks = [], additions = {}) => {
      check((await storage.createProject({
        id, size, title: id, updated: 1, snapshot: new SceneHistory(blocks).exportSnapshot(), ...additions,
      })).generation === 1, "new project generation");
      return storage.loadProjectScene(id);
    };
    const context = (scene, extras = {}) => ({
      projectId: scene.head.id, title: scene.head.summary.title, revision: scene.head.generation,
      generation: scene.head.generation, size: scene.head.summary.size, contextRevision: 7, reference: null,
      projectBounds: range, writeRange: range, selection: range, selectionRevision: 7, windowSessionId: "agent",
      timeline: { position: scene.history.version, latestPosition: scene.history.latestVersion }, blocks: [],
      scene: scene.history, projectScene: scene, ...extras,
    });
    const track = () => {
      const calls = [], encoded = [], restore = [];
      for (const [prototype, names] of [[IDBObjectStore.prototype, ["get", "getKey", "getAll", "openCursor", "add", "put"]],
        [IDBIndex.prototype, ["getAll", "openCursor"]]]) for (const name of names) {
        const original = prototype[name];
        prototype[name] = function (...args) {
          const table = this.objectStore ?? this;
          calls.push([table.name, name, table.transaction.durability]);
          return original.apply(this, args);
        };
        restore.push(() => { prototype[name] = original; });
      }
      const encode = TextEncoder.prototype.encode;
      TextEncoder.prototype.encode = function (input) {
        const bytes = encode.call(this, input);
        if (typeof input === "string" && input.startsWith('{"formatVersion":2,"projectId":')) {
          encoded.push({ bytes: bytes.length, request: JSON.parse(input) });
        }
        return bytes;
      };
      restore.push(() => { TextEncoder.prototype.encode = encode; });
      return { calls, encoded, stop() { restore.forEach(undo => undo()); } };
    };
    const noBase = (probe, label) => check(probe.calls.every(([store, method]) =>
      store !== "projectBases" && !(store === "projectEdits" && method === "getAll") &&
      !(store === "projects" && method === "openCursor")), label + " reread the base, history, or whole library");
    const intercept = (callback, beforeGet) => {
      window.__TAURI__ = { core: { async invoke(command, args) {
        if (command === "library_commit" && typeof args.projectCommit === "string") {
          return callback(args.projectCommit, () => db.commitProject(args.projectCommit));
        }
        if (command === "library_get" && args.keys) {
          if (args.keys.some(key => key.store === "workflowRunGuard")) {
            const [id, opId] = JSON.parse(args.keys.at(-1).id);
            const state = await db.guardedReceipt(id, opId);
            return [state.current, state.activeWorkflow, state.receipt];
          }
          return Promise.all(args.keys.map(async ({ store, id }) => {
            if (beforeGet?.(store, id)) return null;
            return (store === "projects" ? await db.projectHead(id) : await db.get(store, id)) ?? null;
          }));
        }
        if (command === "library_get" && args.workflowReadStamp) return (await db.readWorkflowReadStamp(args.workflowReadStamp)) ?? null;
        if (command === "library_get" && args.projectHistory) return db.projectHistory(args);
        if (command === "library_get" && args.creationOpId) return (await db.projectCreationReceipt(args.creationOpId)) ?? null;
        throw new Error("Unexpected fixture bridge call: " + command);
      } } };
      return () => { delete window.__TAURI__; };
    };
    Object.assign(window, { f: { SceneHistory, SceneOverlay, storage, workflows, programs, execution, db,
      size, point, block, range, check, reject, create, context, track, noBase, intercept } });
  }, core);
}

test("production v2 project writes in real IndexedDB", { timeout: 240_000 }, async t => {
  const server = await startTestVite({ root: studio, configFile: false, logLevel: "error",
    plugins: [{ name: "phase2-writes-fixture", configureServer({ middlewares }) {
      middlewares.use("/phase2-writes", (_request, response) => {
        response.setHeader("Content-Type", "text/html");
        response.end("<!doctype html><title>Phase 2 Project Writes</title>");
      });
    } }] });
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.httpServer.address().port}/phase2-writes`;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  t.after(() => browser.close());
  t.diagnostic(`Chromium ${browser.version()}`);

  async function scenario(name, run) {
    await t.test(name, async t => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await setup(page, url);
        await run(page, t);
      } finally {
        await context.close();
      }
    });
  }

  await scenario("Durable redo and block revision, immutable copy, export and draft", async page => {
    const result = await page.evaluate(async () => {
      const { SceneOverlay, storage, db, point, block, size, check, reject, create, track, noBase, intercept } = f;
      const raw = await create("raw-source", [], { source: Uint8Array.of(17, 255, 0) });
      const sourceProbe = track();
      const reference = await storage.loadProjectSource("raw-source");
      sourceProbe.stop();
      noBase(sourceProbe, "saved source");
      check(reference.source instanceof Uint8Array && reference.source.join(",") === "17,255,0", "source bytes unchanged");
      const rawOverlay = new SceneOverlay(raw.history);
      rawOverlay.stageEdit({ blocks: [block(4)] });
      let copiedAfterRemoval = false;
      const restoreBridge = intercept(async (_encoded, commit) => {
        if (!copiedAfterRemoval) {
          const { generation, baseId, headEditId, revision } = raw.head;
          const deleted = await db.commitProject(JSON.stringify({
            formatVersion: 2, projectId: raw.head.id, opId: "remove-while-saving-draft",
            expected: { generation, baseId, headEditId, revision }, mutation: { kind: "delete" },
          }));
          check(deleted.status === "committed", "source deletion during draft prepare");
          await db.maintainProjects({ kind: "collect" });
          copiedAfterRemoval = true;
        }
        return commit();
      });
      const savedDraft = await storage.copyProject({ ...raw.record, snapshot: rawOverlay.exportSnapshot(),
        blockRevision: rawOverlay.blockRevision }, { draft: true });
      restoreBridge();
      check(copiedAfterRemoval && (await storage.loadProjectSource(savedDraft.id)).source.join(",") === "17,255,0",
        "draft publishes its own locally retained source after concurrent removal");
      const initial = await create("main", [block(0, "minecraft:chest", Uint8Array.of(1, 255))]);
      const target = await create("asset-target");
      const added = await storage.saveAsset({ projectId: "main", expectedGeneration: 1, title: "Lamp", size,
        blocks: [block(1, "minecraft:chest", Uint8Array.of(4, 255))] });
      const updated = await storage.saveAsset({ projectId: "main", expectedGeneration: added.generation, assetId: added.asset.id,
        expectedVersion: 1, title: "Lamp", size, blocks: [block(1, "minecraft:oak_planks")] });
      await reject(storage.copyAssetVersion({ sourceProjectId: "main", sourceAssetId: added.asset.id, version: 1,
        targetProjectId: target.head.id, expectedGeneration: 0 }), /另一个窗口/);
      const assetCopy = await storage.copyAssetVersion({ sourceProjectId: "main", sourceAssetId: added.asset.id, version: 1,
        targetProjectId: target.head.id, expectedGeneration: target.head.generation });
      check(assetCopy.asset.versions[0].blocks[0].entity[1] === 255, "selected asset version and entity");
      check(assetCopy.asset.versions[0].source.projectId === "main" && assetCopy.asset.versions[0].source.version === 1, "asset source");
      let head = await storage.readProjectHead("main");
      check(head.generation === updated.generation, "asset generation");
      const overlay = new SceneOverlay(initial.history);
      const append = overlay.stageEdit({ blocks: [block(2)] });
      head = (await storage.saveProjectPatch({ head, patch: append, opId: "scene-edit" })).head;
      overlay.confirm(append);
      const title = overlay.stageRetitle("main", "Renamed");
      head = (await storage.saveProjectPatch({ head, patch: title, opId: "title-edit" })).head;
      overlay.confirm(title);
      const undo = overlay.stageMove(1);
      head = (await storage.saveProjectPatch({ head, patch: undo, moveTitle: "main", opId: "undo-title" })).head;
      overlay.confirm(undo);
      check(head.blockRevision === 1 && head.revision === 3, "pure title edits preserve block revision");
      const copyProbe = track();
      const copy = await storage.copyConfirmedProject(head);
      copyProbe.stop();
      noBase(copyProbe, "confirmed copy");
      check(copy.baseId === head.baseId && copy.assetsId === head.assetsId && copy.latestEditId === head.latestEditId, "shared refs and redo");
      const pending = overlay.stageEdit({ blocks: [block(3)] });
      const draft = await storage.copyProject({ ...initial.record, generation: head.generation,
        snapshot: overlay.exportSnapshot(), blockRevision: overlay.blockRevision }, { draft: true });
      check(overlay.nextPending === pending && initial.history.blockAt(point(3)) === undefined, "draft independent of confirmed history");
      overlay.discard();
      check(overlay.pendingCount === 0, "draft discard");
      const archivedGeneration = await storage.setProjectArchived("main", head.generation, true);
      const archive = await storage.readProjectHead("main");
      await reject(storage.saveProjectPatch({ head: archive, opId: "archived-write", summary: { title: "Denied" } }), /请恢复/);
      await storage.removeProject("main", archivedGeneration);
      const bundle = await storage.loadProjectBundle(copy.id);
      const reopened = await storage.loadProjectScene(copy.id);
      const reopenedDraft = await storage.loadProjectScene(draft.id);
      const imported = await storage.createProjectBundle(bundle);
      return { copyHead: await storage.readProjectHead(copy.id), reopened: reopened.history.head,
        draft: reopenedDraft.history.blockAt(point(3)), assets: bundle.assets.map(({ version }) => version),
        importV2: (await storage.readProjectHead(imported.id)).formatVersion,
        history: bundle.snapshot.entryMeta, list: (await storage.listProjects()).map(row => row.id) };
    });
    assert.equal(result.copyHead.summary.title, "main · 副本");
    assert.deepEqual(result.reopened, { cursor: 1, latestVersion: 2, revision: 3, blockRevision: 1 });
    assert.equal(result.draft.state, "minecraft:stone");
    assert.deepEqual(result.assets, [1, 2]);
    assert.equal(result.importV2, 2);
    assert.equal(result.history.at(-1).meta.title.after, "Renamed");
    assert.equal(result.list.includes("main"), false);
  });

  await scenario("safe metadata rebase, winner token, and original-byte replay after a lost response", async page => {
    const result = await page.evaluate(async () => {
      const { SceneOverlay, storage, create, block, check, reject, intercept, track, noBase } = f;
      const scene = await create("guarded");
      const overlay = new SceneOverlay(scene.history);
      const patch = overlay.stageEdit({ blocks: [block(1)] });
      const inspection = { waypoints: [], supplies: {}, blocksPerMinute: 50 };
      const probe = track();
      const updated = await storage.saveProjectPatch({ head: scene.head, opId: "inspection", inspection });
      let verifies = 0;
      const save = await storage.saveProjectPatch({ head: scene.head, opId: "rebase", patch, verifyCurrent: () => { verifies++; } });
      check(save.head.inspectionId === updated.head.inspectionId && verifies === 2, "scope checked during safe metadata rebase");
      overlay.confirm(patch);
      const stale = await reject(storage.saveProjectPatch({ head: scene.head, opId: "stale", patch, verifyCurrent() {} }));
      check(stale.current.headEditId === save.head.headEditId && stale.current.revision === save.head.revision, "database winner token");
      const next = overlay.stageEdit({ blocks: [block(2)] });
      const write = storage.prepareProjectSave({ head: save.head, opId: "lost-response", patch: next });
      const sent = [];
      let hideReceipt = true;
      const stop = intercept(async (encoded, commit) => {
        sent.push(encoded);
        const outcome = await commit();
        if (sent.length === 1) throw new Error("response lost after commit");
        return outcome;
      }, store => store === "projectCommitReceipts" && hideReceipt && !(hideReceipt = false));
      const replayed = await storage.commitPreparedProjectSave(write);
      stop();
      overlay.confirm(next);
      probe.stop();
      noBase(probe, "ordinary save");
      check(sent.length === 2 && sent.every(encoded => encoded === write.encoded), "exact original-byte resend");
      check(replayed.replayed && (await storage.recoverProjectWrite(write)).after.generation === 4, "durable receipt found");
      return { verifies, generation: replayed.head.generation, revision: replayed.head.revision, reads: probe.calls.length };
    });
    assert.equal(result.generation, 4);
    assert.equal(result.revision, 2);
    assert.equal(result.verifies, 2);
  });

  await scenario("explicit patch saves keep the original base and preserve an undone branch", async page => {
    await page.evaluate(async () => {
      const { SceneOverlay, storage, create, block, check, track } = f;
      let scene = await create("patch-history", [block(0)]);
      const baseId = scene.head.baseId;
      const save = async (opId, patch) => {
        const probe = track();
        try {
          const written = await storage.saveProjectPatch({ head: scene.head, projectScene: scene, patch,
            moveTitle: patch?.kind === "move" ? scene.history.titleAtVersion(scene.head.summary.title, patch.to.cursor) : undefined, opId });
          scene = await storage.loadProjectScene(scene.head.id);
          check(written.head.generation === scene.head.generation && scene.head.baseId === baseId, "same immutable base");
          return probe.encoded[0].request.mutation;
        } finally {
          probe.stop();
        }
      };
      const unchanged = await save("noop", undefined);
      check(unchanged.kind === "update" && scene.head.generation === 1, "empty update keeps the generation");
      const first = await save("first", new SceneOverlay(scene.history).stageEdit({ blocks: [block(1)] }));
      check(first.kind === "append" && scene.history.version === 1, "append is sparse");
      await save("second", new SceneOverlay(scene.history).stageEdit({ blocks: [block(2)] }));
      const moved = await save("undo", new SceneOverlay(scene.history).stageMove(1));
      check(moved.kind === "move" && scene.history.canRedo, "undo exposes the redo tail");
      const fork = await save("fork", new SceneOverlay(scene.history).stageEdit({ blocks: [block(3)] }));
      const archived = await storage.loadProjectScene(fork.branchId);
      check(archived.head.baseId === baseId && archived.history.blockAt({ x: 2, y: 0, z: 0 }).state === "minecraft:stone",
        "branch retained the prior redo");
      check(scene.history.blockAt({ x: 3, y: 0, z: 0 }).state === "minecraft:stone", "new history retained the new edit");
    });
  });

  await scenario("shared wire replay and late cold replacement failure use real IndexedDB transactions", async page => {
    const wire = await readFile(new URL("phase2-replace-vector.json", import.meta.url), "utf8");
    const result = await page.evaluate(async wire => {
      const { SceneHistory, storage, db, create, block, check, reject, track } = f;
      const fixture = JSON.parse(wire);
      const { mutation } = fixture;
      const before = { ...mutation.head, generation: 1, baseId: "base", latestEditId: null, revision: 0, blockRevision: 0,
        summary: { ...mutation.head.summary, title: "Workshop", updated: 1 }, sourceId: "previous-source" };
      const created = await db.commitProject(JSON.stringify({ formatVersion: 2, projectId: "project", opId: "create",
        expected: null, mutation: { kind: "create", head: before, base: { ...mutation.base, baseId: "base", blocks: [] }, edits: [] },
        payloads: [{ id: "previous-source", kind: "source", value: "AA==" }] }));
      check(created.status === "committed", "vector seed created");
      const durable = await db.commitProject(wire);
      const replay = await db.commitProject(wire);
      check(replay.status === "replayed" && JSON.stringify(durable.receipt) === JSON.stringify(replay.receipt), "raw encoding replayed");
      const vectorBranch = await db.projectHead("old-history");
      check(vectorBranch.sourceId === "previous-source" && vectorBranch.summary.title === "Workshop · 历史分支", "vector old branch");

      const failed = await create("failed-replace", [block(0)]);
      const { prepareProjectWrite, submitProjectWrite } = await import("/src/projectWriteSet.ts");
      const { projectHeadToken, projectRowsFromSnapshot } = await import("/src/projectPersistenceProtocol.ts");
      const { openProjectDatabase } = await import("/src/projectIdb.ts");
      const record = failed.record;
      const rows = projectRowsFromSnapshot(new SceneHistory([block(0, "minecraft:dirt")]).exportSnapshot(), {
        id: record.id, generation: 2, summary: failed.head.summary, baseId: crypto.randomUUID(),
      }, () => crypto.randomUUID());
      const probe = track();
      const { add } = IDBObjectStore.prototype;
      IDBObjectStore.prototype.add = function (row, ...args) {
        if (this.name === "projectCommitReceipts" && row.projectId === record.id) {
          throw new DOMException("forced replacement receipt failure", "QuotaExceededError");
        }
        return add.call(this, row, ...args);
      };
      try {
        await reject(submitProjectWrite(prepareProjectWrite({
          projectId: record.id, expected: projectHeadToken(failed.head), opId: "failed-replace",
          mutation: { kind: "replace", ...rows, branchId: crypto.randomUUID() },
        })),
          /forced replacement receipt failure/);
      } finally {
        IDBObjectStore.prototype.add = add;
        probe.stop();
      }
      const writes = probe.encoded.map(({ request }) => request);
      check(writes.length === 2 && writes.every(request => request.opId === writes[0].opId), "abort retry retained request");
      const { branchId, base } = writes[0].mutation;
      check((await storage.readProjectHead(record.id)).baseId === failed.head.baseId, "original head unchanged");
      const dbHandle = await openProjectDatabase();
      const baseExists = await new Promise((resolve, reject) => {
        const request = dbHandle.transaction("projectBases").objectStore("projectBases").get(base.baseId);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      check(!await db.projectHead(branchId) && !baseExists &&
        !await db.projectCommitReceipt(record.id, writes[0].opId), "no partial branch, base, or receipt");
      return durable.receipt;
    }, wire);
    assert.deepEqual(result, {
      id: '["project","replace"]', projectId: "project", opId: "replace",
      requestDigest: "a86e26ba610d2a68b9009b58fbb366edecee9dda265a8950bc54c7d9fc159fe7",
      before: { generation: 1, baseId: "base", headEditId: null, revision: 0 },
      after: { generation: 2, baseId: "replacement-base", headEditId: null, revision: 2 },
      createdProjectId: "old-history",
    });
  });

  await scenario("Agent edit and program receipt branches use cached confirmed history and verify scope", async page => {
    const result = await page.evaluate(async () => {
      const { storage, programs, db, create, context, block, point, check, reject, track, noBase, intercept } = f;
      const scene = await create("agents");
      scene.history.exportSnapshot = () => { throw new Error("unexpected snapshot export"); };
      const probe = track();
      const editContext = context(scene);
      const request = { projectId: scene.head.id, windowSessionId: "agent", generation: 1, selectionRevision: 7,
        operationId: "local-edit", edits: [{ position: point(1), state: "minecraft:stone" }] };
      await reject(storage.commitAgentBuild({ ...editContext, writeMask: new Set() }, request));
      const sent = [];
      const stop = intercept(async (encoded, commit) => {
        sent.push(JSON.parse(encoded));
        const result = await commit();
        if (sent.length === 1) throw new Error("response lost after agent commit");
        return result;
      });
      const edit = await storage.commitAgentBuild(editContext, request);
      stop();
      check(edit.replayed && edit.receipt.changed === 1 && edit.receipt.generationAfter === 2, "recovered agent result");
      check((await storage.getAgentReceipt("agents", "agent", request.operationId)).changed === 1, "agent domain receipt");
      check((await db.projectCommitReceipt("agents", sent[0].opId)).after.generation === 2, "agent protocol receipt");
      check(storage.confirmProjectPatch(scene, edit.change), "agent confirms from returned patch");
      scene.head = edit.change.head;
      const noop = await storage.commitAgentBuild(context(scene), { ...request, operationId: "noop", generation: 2 });
      check(noop.receipt.changed === 0 && noop.receipt.generationAfter === 2, "no-op agent receipt");
      const staleContext = { ...context(scene), projectScene: { ...scene, head: { ...scene.head, baseId: "wrong" } } };
      const stale = await reject(storage.commitAgentBuild(staleContext, { ...request, generation: 2, operationId: "stale" }));
      check(stale.current.baseId === scene.head.baseId, "agent cached base token fence");
      const { prepareProgramEdit, commitEdit, discardEdit, inspectEditCandidate } = await import("/src/agentEditCandidates.ts");
      const { readEditReceipt } = await import("/src/agentOperations.ts");
      const host = { projectId: "agents", owner: "builder", windowId: "first", verify: () => {},
        read: () => ({ build: context(scene) }) };
      const guards = { projectId: "agents", revision: 2, contextRevision: 7 };
      const prepare = opId => prepareProgramEdit(host, { opId, guards, kind: "program", args: { code: "recipe" } }, async () => ({
        label: "Place two", code: "recipe", seed: 1, delta: { changes: [block(2)], parts: [], writes: 1 },
      }));
      let preparedWrite;
      const stopProgram = intercept(async (encoded, commit) => {
        const { projectId, opId, expectedWorkflow } = JSON.parse(encoded);
        check(expectedWorkflow === null, "the standalone write guards against a new workflow");
        preparedWrite = { projectId, opId, encoded, guarded: true };
        await commit();
        throw new Error("response lost after program commit");
      });
      let workerProgram = false;
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function(message, ...rest) {
        const task = message.task;
        if (task?.kind === "prepare" && task.request.payloads?.some(payload => payload.kind === "programState")) {
          check(task.rows?.some(row => row.store === "agentReceipts") && !task.request.writes,
            "program and agent receipt are encoded from domain data in the worker");
          workerProgram = true;
        }
        return post.call(this, message, ...rest);
      };
      const draft1 = await prepare("discard-me");
      check((await inspectEditCandidate(host, draft1.previewId)).overlay.blockCount === 2, "preview reads its overlay");
      await discardEdit(host, { opId: "discard", previewId: draft1.previewId });
      check((await db.projectHead("agents")).generation === 2 && scene.history.version === 1 && !scene.history.canRedo,
        "discard makes no history or redo entry");
      const draft = await prepare("prepare");
      check(draft.previewOnly && !draft.applied && draft.history.cursor === 1, "prepare makes no persistent edit");
      await reject(inspectEditCandidate({ ...host, owner: "other" }, draft.previewId), /Unknown previewId/);
      await reject(inspectEditCandidate({ ...host, windowId: "other" }, draft.previewId), /Unknown previewId/);
      let change;
      const target = { opId: "program-commit", previewId: draft.previewId };
      const result = await commitEdit(host, target, async write => {
        const committed = await write(() => {});
        change = committed.change;
        return committed;
      });
      check(result.program.blockCount === 2 && result.program.applied && storage.confirmProjectPatch(scene, change), "program confirms only from receipt");
      scene.head = change.head;
      check((await programs.readAgentRecipe(context(scene))).recipe.code === "recipe", "point-loaded program recipe");
      const replay = await commitEdit({ ...host, windowId: "reconnect" }, target);
      check(replay.receipt.replayed && replay.receipt.after === 3, "same qualified owner replays before guards");
      check((await readEditReceipt(host, { opId: target.opId })).status === "committed", "authorized receipt lookup");
      check((await readEditReceipt({ ...host, owner: "other" }, { opId: target.opId })).status === "unknown", "other owners cannot read receipt");
      await reject(commitEdit(host, { ...target, previewId: draft1.previewId }), /different request/);
      Worker.prototype.postMessage = post;
      check(workerProgram, "worker encoded the program write");
      stopProgram();
      const recovered = await storage.recoverProjectWrite(preparedWrite);
      check(recovered?.after.generation === 3, "lost program responses recover the original durable receipt");
      await f.execution.executeWorkflowTool({ read: () => context(scene), verify() {}, async refresh() {} }, "workflow.create", {
        expectedProjectId: "agents", expectedRevision: 3, expectedContextRevision: 7, humanApproval: true,
        graph: { instances: [{ id: "plan", typeId: "layout", config: { scope: "exterior", guides: "authored", gate: "human" } }], edges: [] },
      }, "user");
      check((await db.projectHead("agents")).generation === 3 && !await storage.recoverProjectWrite(preparedWrite),
        "a workflow-only change invalidates recovery even with the original project head and receipt");
      const programWrites = probe.encoded.filter(({ request }) => request.writes?.some(write => write.value.operation?.receipt.action === "edit_commit"));
      probe.stop();
      noBase(probe, "agent or program");
      const kinds = [...new Map(programWrites.map(({ request }) => [request.opId, request.mutation.kind])).values()];
      return { kinds,
        generation: scene.head.generation, version: scene.history.version, blockCount: scene.history.blockCount,
        noopChecked: !!await storage.getAgentReceipt("agents", "agent", "noop") };
    });
    assert.deepEqual(result, { kinds: ["append"], generation: 3, version: 2, blockCount: 2, noopChecked: true });
  });

  await scenario("Agent opIds serialize across windows and recover keyed creation after deletion", async page => {
    const other = await page.context().newPage();
    await setup(other, url);
    await page.evaluate(async () => f.create("shared-agent"));
    for (const [index, tab] of [page, other].entries()) {
      await tab.evaluate(async index => {
        const { storage, context, point } = f;
        const { prepareEdit, commitEdit } = await import("/src/agentEditCandidates.ts");
        const { readEditReceipt, runSessionAgentAction } = await import("/src/agentOperations.ts");
        const { runKeyedProjectTool } = await import("/src/agentProjectOperations.ts");
        const scene = await storage.loadProjectScene("shared-agent");
        const current = () => context(scene);
        const scope = { projectId: scene.head.id, owner: "shared-owner",
          windowId: String(index), verify: () => {}, read: () => ({ build: current(), selection: current() }) };
        const guards = { projectId: scope.projectId, revision: 1, contextRevision: 7, selectionRevision: 7 };
        const draft = await prepareEdit(scope, { opId: "prepare-" + index, guards,
          edit: { kind: "cells", edits: [{ position: point(index), state: "minecraft:glass" }] } });
        const target = { opId: "contended", previewId: draft.previewId };
        const result = promise => promise.then(value => ({ value }), error => ({ code: error.code }));
        const create = { opId: "new-project", name: "Created once", guards: { ...guards, revision: 2 } };
        const host = { current: () => context(agent.scene), activeProject: () => agent.scene,
          activate: () => { throw new Error("Simulated activation failure"); } };
        window.agent = { scene, scope, target, commit: input => result(commitEdit(scope, input ?? target)), result,
          create: () => result(runKeyedProjectTool("project.create", create, host, scope)),
          conflict: () => result(runKeyedProjectTool("project.create", { ...create, name: "Different" }, host, scope)),
          receipt: (opId, authorization) => readEditReceipt({ ...scope, ...authorization }, { opId }),
          external: effect => result(runSessionAgentAction(scope, { opId: "outside", action: "scene_render", args: { download: true } },
            "external", effect)),
        };
      }, index);
    }
    const [first, second] = await Promise.all([page.evaluate(() => agent.commit()), other.evaluate(() => agent.commit())]);
    assert.deepEqual([first.code, second.code].filter(Boolean), ["op_id_conflict"]);
    const winner = first.value ?? second.value;
    const replay = await other.evaluate(input => agent.commit(input), { opId: "contended", previewId: winner.receipt.resultRef });
    assert.equal(replay.value.receipt.replayed, true);
    for (const scope of [{ owner: "other" }, { projectId: "unrelated" }]) {
      assert.equal(await page.evaluate(scope => agent.receipt("contended", scope).then(result => result.status), scope), "unknown");
    }
    for (const tab of [page, other]) await tab.evaluate(async () => { agent.scene = await f.storage.loadProjectScene("shared-agent"); });
    const [a, b] = await Promise.all([page.evaluate(() => agent.create()), other.evaluate(() => agent.create())]);
    assert.equal(a.value.targetId, b.value.targetId);
    assert.equal(await other.evaluate(id => agent.receipt("new-project", { projectId: id }).then(result => result.resultRef),
      a.value.targetId), a.value.targetId);
    assert.equal((await other.evaluate(() => agent.conflict())).code, "op_id_conflict");
    const after = await page.evaluate(async id => {
      const { storage } = f;
      await storage.removeProject(id, 1);
      const replay = await agent.create();
      const receipt = await agent.receipt("new-project");
      const scene = await storage.loadProjectScene("shared-agent");
      return { replay: replay.value, receipt, cursor: scene.history.version, blocks: scene.history.blockCount };
    }, a.value.targetId);
    assert.equal(after.replay.status, "deleted");
    assert.equal(after.receipt.resultRef, a.value.targetId);
    assert.deepEqual([after.cursor, after.blocks], [1, 1]);
    await page.evaluate(() => agent.external(() => { throw new Error("Connection lost after download"); }));
    const uncertain = await other.evaluate(async () => {
      let invoked = false;
      const result = await agent.external(() => { invoked = true; return true; });
      return { invoked, result, receipt: await agent.receipt("outside") };
    });
    assert.equal(uncertain.invoked, false);
    assert.equal(uncertain.result.code, "result_unknown");
    assert.equal(uncertain.receipt.status, "unknown");
  });

  await scenario("GMV1 merge and replace share guarded previews and cold single-step history", async page => {
    await page.evaluate(async projectFile => {
      const { create, storage, context, block, db, check, reject, SceneOverlay } = f;
      const { prepareAgentImport, putProgramChunk } = await import("/src/agentPrograms.ts");
      const { commitEdit, discardEdit, inspectEditCandidate } = await import("/src/agentEditCandidates.ts");
      const { readAgentRecipe } = await import("/src/agentProgramsStorage.ts");
      const id = "gmv1";
      let scene = await create(id, [block(0, "minecraft:glass")], { expandable: true, size: { width: 2, height: 2, length: 2 } });
      const build = () => context(scene, { expandable: true, writeRange: null, blocks: scene.history.blocks(), parts: scene.history.parts() });
      const host = { projectId: id, owner: "upload-owner", windowId: "importer", verify: () => {}, read: () => ({ build: build() }) };
      const stamp = () => ({ projectId: id, revision: scene.head.generation, contextRevision: 7 });
      const upload = (mode, state, x) => {
        const data = JSON.stringify({ format: "gmv1", palette: [state], parts: [mode], runs: [[x,0,0,1,0,0]] });
        return { opId: mode + "-chunk", uploadId: mode, index: 0, total: 1, data };
      };
      async function prepare(id, state, x) {
        const chunk = upload(id, state, x);
        await putProgramChunk(host, chunk);
        const args = { opId: id + "-preview", guards: stamp(), uploadId: id, mode: id === "replace" ? "replace" : "merge", label: id };
        const preview = await prepareAgentImport(host, args);
        await reject(putProgramChunk(host, { ...chunk, opId: id + "-wrong", data: chunk.data + " " }), /different content/);
        check((await prepareAgentImport(host, args)).previewId === preview.previewId, "repeat preview binds the original upload");
        check((await db.projectHead(host.projectId)).generation === scene.head.generation, "GMV1 preview wrote no history");
        return preview;
      }
      const merge = await prepare("merge", "stone", 3);
      check((await inspectEditCandidate(host, merge.previewId)).overlay.blockCount === 2, "merge preview includes the saved and staged cells");
      await commitEdit(host, { opId: "commit-merge", previewId: merge.previewId });
      scene = await storage.loadProjectScene(id);
      check(scene.head.summary.size.width === 4 && scene.history.version === 1 && scene.history.blockCount === 2, "cold merge size and geometry");
      const replace = await prepare("replace", "gold_block", 5);
      check((await inspectEditCandidate(host, replace.previewId)).overlay.blockCount === 1, "replace preview omits the two removed cells");
      await commitEdit(host, { opId: "commit-replace", previewId: replace.previewId });
      scene = await storage.loadProjectScene(id);
      check(scene.head.summary.size.width === 6 && scene.history.version === 2 && scene.history.blockCount === 1, "cold replace size and geometry");
      check(scene.history.parts().map(part => part.name).join() === "replace", "replace removed the merged components");
      check((await readAgentRecipe(build())).recipe.parts.map(part => part.name).join() === "replace", "replace recipe survived cold open");
      async function move(position) {
        const { head, history } = scene;
        const patch = new SceneOverlay(history).stageMove(position);
        await storage.saveProjectPatch({ head, projectScene: scene, patch, opId: "move-" + position, moveTitle: head.summary.title });
        scene = await storage.loadProjectScene(id);
      }
      await move(1);
      check(scene.history.canRedo && scene.history.blockCount === 2 && scene.history.parts()[0].name === "merge" &&
        (await readAgentRecipe(build())).recipe.parts[0].name === "merge", "one undo restores merge and recipe");
      await move(2);
      check(!scene.history.canRedo && scene.history.blocks()[0].state === "minecraft:gold_block", "one redo restores replace");
      const { encodeProjectFile, decodeProjectFile } = await import(projectFile);
      const bundle = decodeProjectFile(encodeProjectFile(await storage.loadProjectBundle(id)));
      check(bundle.size.width === 6 && bundle.recipes.length === 2, "cold export retains expanded dimensions and both recipe checkpoints");
      const discard = await prepare("discard", "gold_block", 1);
      await discardEdit(host, { opId: "discard-import", previewId: discard.previewId });
      check((await db.projectHead(id)).generation === scene.head.generation && !scene.history.canRedo, "discard preserves current head and redo");
    }, viteFsUrl(new URL("../../packages/project-file/src/index.ts", import.meta.url)));
  });

  await scenario("Corrupt workflow view references roll back the IndexedDB transaction", async page => {
    const fixture = JSON.parse(await readFile(new URL("./fixtures/workflow-view-keys.json", import.meta.url)));
    await page.evaluate(async vector => {
      const { db, check, create, reject } = f;
      const { workflowViewKey } = await import("/src/workflowSavedViews.ts");
      const { projectHeadToken, projectReceiptId } = await import("/src/projectPersistenceProtocol.ts");
      const { prepareProjectWrite } = await import("/src/projectWriteSet.ts");
      const image = { mimeType: "image/png", data: "iVBORw0KGgo=" };

      const id = "saved-views";
      await create(id);

      const commit = async (row, runVersion, opId, changeProject = false) => {
        const head = await db.projectHead(id);
        const write = { store: "workflowRuns", id, value: row };
        const cas = { store: "workflowRuns", id, runVersion };
        const mutation = changeProject ? { kind: "update", updated: head.summary.updated + 1, summary: { title: "Rejected" } } : { kind: "none" };
        const request = prepareProjectWrite({ projectId: id, opId, expected: projectHeadToken(head), mutation, checks: [cas], writes: [write] });
        return (await db.commitProject(request.encoded)).status === "committed";
      };

      const active = structuredClone(vector);
      active.id = active.run.projectId = id;
      active.run.runVersion = 2;
      for (const artifact of Object.values(active.run.artifacts)) {
        if (artifact.candidate) artifact.candidate.changes = [];
      }
      const minimal = runVersion => ({ id, run: { projectId: id, runId: active.run.runId, runVersion } });
      await reject(commit(minimal(1), null, "missing-schema"), /view references/i);
      const blank = { id, run: { ...minimal(1).run, schemaVersion: 2, graph: { instances: [], edges: [] }, nodes: {}, artifacts: {} } };
      check(await commit(blank, null, "blank"), `seeds an explicit run without views`);
      check(await commit(active, 1, "active"), `seeds a recognized run`);
      const before = await db.projectHead(id);
      const savedRun = JSON.stringify(await db.get("workflowRuns", id));
      const key = workflowViewKey(id, active.run.runId, "roof", "above");
      check(await db.saveWorkflowView({ id: key, projectId: id, image, generation: before.generation, runVersion: 2 }),
        "saves the pending PNG");

      const malformed = structuredClone(active), dangling = structuredClone(active), unknown = structuredClone(active);
      malformed.run.artifacts = [];
      dangling.run.artifacts["review.roof"].report.candidateId = "missing";
      unknown.run.schemaVersion = 99;
      for (const [label, row] of [["minimal", minimal(3)], ["malformed", malformed], ["dangling", dangling], ["unknown", unknown]]) {
        row.run.runVersion = 3;
        const opId = `reject-${label}`;
        await reject(commit(row, 2, opId, true), /view references/i);
        check(JSON.stringify(await db.projectHead(id)) === JSON.stringify(before), `${label} restores the project`);
        check(JSON.stringify(await db.get("workflowRuns", id)) === savedRun, `${label} restores the active run`);
        check((await db.get("workflowViews", key))?.image.data === image.data, `${label} retains the PNG`);
        check(!await db.get("projectCommitReceipts", projectReceiptId(id, opId)), `${label} leaves no receipt`);
      }

      const archived = { ...active, archived: true, run: { ...active.run, runVersion: 3 } };
      check(await commit(archived, 2, "archive"), `archives a recognized run`);
      check(!await db.get("workflowViews", key), `collects the PNG once archived`);
    }, fixture.vectors[0].row);
  });

  await scenario("Workflow execution preserves atomic domain receipts and applies sparse rollback", async page => {
    const result = await page.evaluate(async () => {
      const { storage, workflows, execution, db, create, context, check, reject, track, noBase } = f;
      const scene = await create("workflow-exec");
      const warm = track();
      scene.history.exportSnapshot = () => { throw new Error("unexpected workflow snapshot export"); };
      let refreshes = 0;
      let scope = 7;
      const host = {
        read: () => context(scene, { contextRevision: scope }),
        verify(bound) { check(bound.contextRevision === scope, "workflow binding"); },
        async refresh(projectId, change) {
          check(projectId === scene.head.id && !!change && storage.confirmProjectPatch(scene, change), "workflow refresh applied confirmed patch");
          scene.head = change.head;
          refreshes++;
        },
        async render() { throw new Error("Rendering is outside this workflow case"); },
      };
      const call = (tool, args, caller = "user") => execution.executeWorkflowTool(host, tool, args, caller);
      const guards = () => ({ expectedProjectId: scene.head.id, expectedRevision: scene.head.generation, expectedContextRevision: scope });
      let state = await call("workflow.create", { ...guards(), humanApproval: true, graph: {
        instances: [{ id: "plan.proof", typeId: "layout", config: { scope: "exterior", guides: "authored", gate: "human" } }],
        edges: [],
      } });
      const request = (nodeId, action = "execute") => ({
        ...guards(), runId: state.run.runId, expectedRunVersion: state.run.runVersion, opId: crypto.randomUUID(), nodeId, action,
      });
      const macroRequest = { ...request("plan.proof"), input: { macro: {
        front: "+z", storeys: [], guides: [{ guideId: "main", name: "Main", kind: "mass",
          boxes: [{ min: { x: 0, y: 0, z: 0 }, max: { x: 3, y: 3, z: 3 } }] }],
      } } };
      const initialVersion = state.run.runVersion;
      const id = scene.head.id;
      const add = IDBObjectStore.prototype.add;
      const aborted = [];
      IDBObjectStore.prototype.add = function (row, ...args) {
        if (this.name === "projectCommitReceipts" && row.opId.startsWith("workflow-execution:")) {
          aborted.push(row);
          this.transaction.abort();
          return;
        }
        return add.call(this, row, ...args);
      };
      try {
        const unresolved = await reject(call("workflow.step", macroRequest), /尚未确认/);
        check(aborted.length === 2 && aborted[0].requestDigest === aborted[1].requestDigest &&
          unresolved.write.encoded.length > 0, "original-byte abort replay");
      } finally {
        IDBObjectStore.prototype.add = add;
      }
      const { workflowDigest } = await import("/src/workflowRunState.ts");
      const finalId = JSON.stringify([id, "workflow-final:" + await workflowDigest(macroRequest.opId)]);
      const startId = JSON.stringify([id, "workflow-start:" + await workflowDigest(macroRequest.opId)]);
      check((await workflows.readWorkflowRun(id)).runVersion === initialVersion &&
        !await db.get("workflowReceipts", finalId) && !await db.get("workflowReceipts", startId) &&
        !await db.projectCommitReceipt(id, aborted[0].opId), "aborted transaction left no side effects");

      const staleScope = { ...macroRequest, expectedContextRevision: scope - 1 };
      await reject(call("workflow.step", staleScope), /Workflow or project changed/);
      await reject(call("workflow.step", { ...macroRequest, expectedRunVersion: initialVersion + 1 }), /Workflow or project changed/);
      state = await call("workflow.step", macroRequest);
      check(state.run.nodes["plan.proof"].status === "awaiting_review" && scene.history.workflowState().guides.length > 0, "workflow staged and durably published guides");
      check((await call("workflow.step", macroRequest)).run.runVersion === state.run.runVersion, "execution returns durable exact result");
      check((await db.get("workflowReceipts", finalId)).run.runVersion === state.run.runVersion, "saved command receipt");
      const stale = await reject(call("workflow.step", { ...macroRequest, ...guards(), opId: crypto.randomUUID() }), /Workflow or project changed/);
      check(stale.current.generation === scene.head.generation && stale.current.revision === scene.head.revision, "workflow command returns the winning scene token");
      const rolledBack = await call("workflow.step", request("plan.proof", "rollback"));
      warm.stop();
      noBase(warm, "workflow service");
      const finalReceipt = warm.encoded.filter(({ request }) => request.opId.startsWith("workflow-execution:") &&
        request.mutation.kind === "append");
      return { finalKinds: finalReceipt.map(({ request }) => [request.mutation.kind, request.writes.map(({ store }) => store)]),
        refreshes, guides: scene.history.workflowState().guides.length, blockRevision: scene.head.blockRevision,
        status: rolledBack.run.nodes["plan.proof"].status, generation: scene.head.generation };
    });
    assert.deepEqual(result, { finalKinds: [["append", ["workflowRuns", "workflowReceipts"]], ["append", ["workflowRuns", "workflowReceipts"]]],
      refreshes: 2, guides: 0, blockRevision: 0, status: "ready", generation: 3 });
  });

  await scenario("64,000 and 589,824 block projects use equal single-cell save payloads", async (page, t) => {
    const measurements = await page.evaluate(async () => {
      const { SceneOverlay, storage, track, noBase, context, block, point, check } = f;
      const results = [];
      for (const [count, id] of [[64_000, "size-small"], [589_824, "size-large"]]) {
        const base = Array.from({ length: count }, (_, index) => ({
          x: index % 96, y: Math.floor(index / (96 * 96)), z: Math.floor(index / 96) % 96,
          state: "minecraft:stone",
        }));
        await storage.createProject({ id, title: id, size: { width: 96, height: 64, length: 96 },
          updated: 1, snapshot: { formatVersion: 1, cursor: 0, revision: 0, base, edits: [] } });
        const scene = await storage.loadProjectScene(id);
        check(scene.history.blockCount === count, "large base persisted");
        scene.history.exportSnapshot = () => { throw new Error("unexpected full snapshot export"); };
        const overlay = new SceneOverlay(scene.history);
        const probe = track();
        const patch = overlay.stageEdit({ blocks: [block(0, "minecraft:oak_planks")] });
        const saved = await storage.saveProjectPatch({ head: scene.head, patch, opId: "payload-sample" });
        overlay.confirm(patch);
        scene.head = saved.head;
        const edited = await storage.commitAgentBuild(context(scene), {
          projectId: id, windowSessionId: "agent", generation: 2, selectionRevision: 7,
          operationId: "agent-sample", edits: [{ position: point(1), state: "minecraft:oak_planks" }],
        });
        probe.stop();
        noBase(probe, "large regular saves");
        check(edited.receipt.changed === 1, "agent single-cell saved");
        results.push({ count, bytes: probe.encoded.map(({ bytes }) => bytes), calls: probe.calls,
          deltas: probe.encoded.map(({ request }) => request.mutation.edit.blocks.length) });
      }
      return results;
    });
    assert.deepEqual(measurements[0].bytes, measurements[1].bytes);
    assert.deepEqual(measurements.map(({ deltas }) => deltas), [[1, 1], [1, 1]]);
    for (const sample of measurements) {
      assert.equal(sample.bytes.length, 2);
      assert.equal(sample.calls.filter(([store, method, durability]) =>
        store === "projectCommitReceipts" && method === "add" && durability === "strict").length, 2);
    }
    t.diagnostic(JSON.stringify(measurements));
  });
});
