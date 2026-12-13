import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { builtinGuidanceSkills } from "../../packages/core/src/skills/builtins.ts";
import { startTestVite, viteFsUrl } from "../support/test-host.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
const studio = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
const creationFixture = viteFsUrl(new URL("./fixtures/project-creation.mjs", import.meta.url));

async function setupPage(context, url) {
  const page = await context.newPage();
  await page.goto(url);
  await page.evaluate(async () => {
    const { libraryStorage, encodeProjectSideWrite } = await import("/src/libraryStorage.ts");
    const protocol = await import("/src/projectPersistenceProtocol.ts");
    const { openProjectDatabase, projectIdbTransaction } = await import("/src/projectIdb.ts");
    const storage = libraryStorage();
    const size = { width: 9, height: 9, length: 9 };
    const block = (x = 0) => ({ x, y: 0, z: 0, state: "minecraft:stone" });
    const request = (projectId, opId, mutation, head, options) => ({
      formatVersion: 2, projectId, opId, expected: head ? protocol.projectHeadToken(head) : null, mutation, ...options,
    });
    const commit = (projectId, opId, mutation, head, options) =>
      storage.commitProject(protocol.encodeProjectCommit(request(projectId, opId, mutation, head, options)));
    const create = (id, { head: headPatch, edits = [], payloads } = {}) => {
      const base = { baseId: `${id}-base`, blocks: [], parts: [], workflow: { guides: [], ownership: [] } };
      const head = { formatVersion: 2, id, generation: 1, baseId: base.baseId, cursor: 0, revision: 0, blockRevision: 0,
        summary: { title: id, size, updated: 1 }, latestEditId: null, headEditId: null,
        sourceId: null, assetsId: null, programStateId: null, inspectionId: null, ...headPatch };
      return commit(id, "create", { kind: "create", head, base, edits }, null, { payloads });
    };
    const append = (head, nodeId) => ({ kind: "append", updated: 2, edit: {
      nodeId, parent: head.headEditId, baseId: head.baseId, position: head.cursor + 1, blocks: [block(head.cursor)], partChanges: [],
    } });
    const trackReads = () => {
      const calls = [];
      const restore = [];
      for (const [proto, methods] of [[IDBObjectStore.prototype, ["get", "getKey", "getAll"]], [IDBIndex.prototype, ["getAll"]]]) {
        for (const method of methods) {
          const original = proto[method];
          proto[method] = function (...args) {
            const table = this.objectStore ?? this;
            calls.push([table.name, method, args[0], table.transaction.durability]);
            return original.apply(this, args);
          };
          restore.push(() => { proto[method] = original; });
        }
      }
      return { calls, stop() { restore.forEach(undo => undo()); } };
    };
    window.fixture = { storage, libraryStorage, encodeProjectSideWrite, ...protocol, openProjectDatabase, projectIdbTransaction,
      size, block, request, commit, create, append, trackReads };
  });
  return page;
}

test("project storage in Chrome IndexedDB", { timeout: 240_000 }, async t => {
  const server = await startTestVite({ root: studio, configFile: false, logLevel: "error",
    plugins: [{ name: "phase2-idb-fixture", configureServer({ middlewares }) {
      middlewares.use("/phase2-idb", (_request, response) => {
        response.setHeader("Content-Type", "text/html");
        response.end("<!doctype html><title>Phase 2 IndexedDB</title>");
      });
    } }] });
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.httpServer.address().port}/phase2-idb`;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  t.after(() => browser.close());
  t.diagnostic(`Chromium ${browser.version()}`);

  async function scenario(name, run) {
    await t.test(name, async () => {
      const context = await browser.newContext();
      try { await run(await setupPage(context, url), context); }
      finally { await context.close(); }
    });
  }

  await scenario("cold project schema leaves the development database untouched", async page => {
    const result = await page.evaluate(async () => {
      const { storage, create, openProjectDatabase } = fixture;
      const result = request => new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const old = indexedDB.open("voxel-studio", 8);
      const sentinels = { projects: { id: "modern", snapshot: "sentinel" }, sources: new Uint8Array([0, 255]),
        assets: [{ id: "owned" }], legacyAssets: [{ id: "unowned" }], projectMigrations: [{ id: "partial" }] };
      old.onupgradeneeded = () => {
        for (const [name, value] of Object.entries(sentinels)) old.result.createObjectStore(name).add(value, "sentinel");
      };
      (await result(old)).close();
      const calls = [];
      const open = IDBFactory.prototype.open, remove = IDBFactory.prototype.deleteDatabase;
      IDBFactory.prototype.open = function (name, ...args) {
        calls.push(["open", name]);
        return open.call(this, name, ...args);
      };
      IDBFactory.prototype.deleteDatabase = function (name) {
        calls.push(["delete", name]);
        return remove.call(this, name);
      };
      let schema, initial, created, collected;
      try {
        const db = await openProjectDatabase();
        const indexes = Object.fromEntries([...db.objectStoreNames].map(name =>
          [name, [...db.transaction(name).objectStore(name).indexNames]]));
        schema = { name: db.name, version: db.version, indexes };
        initial = await storage.listProjects();
        created = await create("modern");
        collected = await storage.maintainProjects({ kind: "collect" });
      } finally {
        IDBFactory.prototype.open = open;
        IDBFactory.prototype.deleteDatabase = remove;
      }
      const reopened = await result(indexedDB.open("voxel-studio"));
      const transaction = reopened.transaction(Object.keys(sentinels));
      const saved = await Promise.all(Object.keys(sentinels).map(async name =>
        [name, await result(transaction.objectStore(name).get("sentinel"))]));
      return { calls, schema, initial, created, collected, sentinels, saved: Object.fromEntries(saved),
        oldVersion: reopened.version, oldStores: [...reopened.objectStoreNames] };
    });
    assert.deepEqual(result.calls, [["open", "archivox-2-projects"]]);
    assert.deepEqual(result.schema, { name: "archivox-2-projects", version: 2, indexes: {
      projects: [], agentReceipts: ["projectId"], workflowRuns: ["byProjectVersion", "byReplayGuard", "projectId"], workflowArchives: ["projectId"],
      workflowReceipts: ["projectId"], workflowViews: ["projectId"], projectBases: [], projectEdits: ["baseId"],
      projectPayloads: [], projectCommitReceipts: [], projectCreationReceipts: [], skillHeads: ["contentHash"],
      skillBlobs: [], guidanceDrafts: ["pinnedHashes"],
    } });
    assert.deepEqual(result.initial, []);
    assert.equal(result.created.status, "committed");
    assert.equal(result.collected.status, "collected");
    assert.deepEqual(result.saved, result.sentinels);
    assert.equal(result.oldVersion, 8);
    assert.deepEqual(result.oldStores, Object.keys(result.sentinels).sort());
  });

  await scenario("current schema reopens an immutable head and its original commit receipt", async (page, context) => {
    const created = await page.evaluate(() => fixture.create("reopen"));
    const reader = await setupPage(context, url);
    const result = await reader.evaluate(async () => ({
      version: (await fixture.openProjectDatabase()).version,
      head: await fixture.storage.projectHead("reopen"),
      receipt: await fixture.storage.projectCommitReceipt("reopen", "create"),
      replay: await fixture.create("reopen"),
    }));
    assert.equal(result.version, 2);
    assert.equal(result.head.id, "reopen");
    assert.deepEqual(result.receipt, created.receipt);
    assert.deepEqual(result.replay, { status: "replayed", receipt: created.receipt });
  });

  await scenario("Creation and commit receipts survive guidance writes and project deletion", async page => {
    const result = await page.evaluate(async () => {
      const { storage, create, openProjectDatabase, size } = fixture;
      const { createAgentProject, readAgentProjectCreation, removeProject } = await import("/src/storage.ts");
      const { readGuidanceState, saveNodeGuidance, saveLibrarySkill, deleteLibrarySkill } = await import("/src/skills/storage.ts");
      const old = await create("old-receipt");
      const key = { opId: "saved-creation", requestDigest: "a".repeat(64) };
      const id = await createAgentProject("Saved project", size, () => {}, key);
      const receipt = await storage.projectCreationReceipt(key.opId);
      const db = await openProjectDatabase();
      const replayOld = await create("old-receipt");
      const { skillId, contentHash, name } = await saveLibrarySkill({
        name: "Stairs", description: "", content: "Leave space for a landing.",
      }, "user");
      await saveNodeGuidance(id, "north-stair", { additionalInstructions: "", skills: [{ skillId, contentHash, name }] }, 0, "user");
      await deleteLibrarySkill(skillId, "user");
      await removeProject(id, 1);
      const replayedId = await createAgentProject("Saved project", size, () => {}, key);
      return { version: db.version, old, replayOld, id, replayedId, receipt, after: await storage.projectCreationReceipt(key.opId),
        lookup: await readAgentProjectCreation(key), exists: Boolean(await storage.projectHead(id)), guidance: await readGuidanceState(id) };
    });
    assert.equal(result.version, 2);
    assert.deepEqual(result.replayOld, { status: "replayed", receipt: result.old.receipt });
    assert.deepEqual(result.after, result.receipt);
    assert.equal(result.replayedId, result.id);
    assert.equal(result.lookup, result.id);
    assert.equal(result.exists, false);
    const library = (await builtinGuidanceSkills()).map(({ defaultNodeTypes, ...skill }) => skill);
    const blobs = Object.fromEntries(library.map(skill => [skill.contentHash, skill]));
    assert.deepEqual(result.guidance, { guidanceRevision: 0, nodes: {}, blobs, library });
  });

  await scenario("creation replay separates durable writes from window activation", async page => {
    const result = await page.evaluate(async fixturePath => {
      const { exerciseProjectCreation } = await import(fixturePath);
      return exerciseProjectCreation({
        agentProjects: await import("/src/agentProjects.ts"),
        storage: await import("/src/storage.ts"),
        library: await import("/src/libraryStorage.ts"),
      });
    }, creationFixture);
    assert.equal(new Set(Object.values(result)).size, 3);
    await page.reload();
    const reopened = await page.evaluate(async () => {
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const storage = libraryStorage();
      const deleted = (await storage.projectCreationReceipt("retry-create")).receipt.projectId;
      const concurrent = (await storage.projectCreationReceipt("same-key")).receipt.projectId;
      return { deleted, concurrent, revived: Boolean(await storage.projectHead(deleted)) };
    });
    assert.deepEqual(reopened, { deleted: result.deleted, concurrent: result.concurrent, revived: false });
  });

  await scenario("point and append read sets are bounded, and immutable add failures roll back the transaction", async page => {
    const result = await page.evaluate(async () => {
      const { storage, create, append, request, encodeProjectCommit, trackReads } = fixture;
      await create("room", { head: { sourceId: "source" }, payloads: [{ id: "source", kind: "source", value: "AAAA".repeat(16_384) }] });
      const tracker = trackReads();
      const head = await storage.projectHead("room");
      const point = tracker.calls.splice(0);
      const encoded = encodeProjectCommit(request(head.id, "one", append(head, "node"), head));
      const events = [];
      const transaction = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = transaction.apply(this, args);
        tx.addEventListener("complete", () => events.push("complete"));
        return tx;
      };
      let first;
      try {
        first = await storage.commitProject(encoded);
        events.push("acknowledged");
      } finally {
        IDBDatabase.prototype.transaction = transaction;
      }
      const appendReads = tracker.calls.splice(0);
      const replay = await storage.commitProject(encoded);
      const reused = await storage.commitProject(` ${encoded}`);
      const conflict = await storage.commitProject(encodeProjectCommit(request(head.id, "stale", append(head, "unused"), head)));
      const earlyReads = tracker.calls.splice(0);
      tracker.stop();

      const latest = await storage.projectHead("room");
      const original = IDBObjectStore.prototype.add;
      async function failAtReceipt(opId, synchronous) {
        const failed = encodeProjectCommit(request(latest.id, opId, append(latest, `${opId}-node`), latest));
        IDBObjectStore.prototype.add = function (value, ...args) {
          if (this.name === "projectCommitReceipts") {
            if (synchronous) throw new DOMException("Injected receipt failure", "DataCloneError");
            original.call(this, value, ...args);
          }
          return original.call(this, value, ...args);
        };
        try { return (await storage.commitProject(failed)).status; }
        catch (error) { return error.name; }
        finally { IDBObjectStore.prototype.add = original; }
      }
      const failures = [await failAtReceipt("sync", true), await failAtReceipt("async", false)];
      const history = await storage.projectHistory({ projectHistory: "room" });
      return { point, appendReads, earlyReads, events, first, replay, reused, conflict, failures, head: history.head,
        edits: history.edits.map(({ nodeId }) => nodeId), receipts: await Promise.all(["sync", "async"].map(op => storage.projectCommitReceipt("room", op))) };
    });
    assert.deepEqual(result.point.map(row => row.slice(0, 3)), [["projects", "get", "room"]]);
    assert.deepEqual(result.appendReads, [["projects", "get", "room", "strict"],
      ["projectCommitReceipts", "get", '["room","one"]', "strict"], ["projectEdits", "getKey", "node", "strict"]]);
    assert.deepEqual(result.earlyReads.map(([store]) => store), Array.from({ length: 3 }, () => ["projects", "projectCommitReceipts"]).flat());
    assert.deepEqual(result.events, ["complete", "acknowledged"]);
    assert.equal(result.first.status, "committed");
    assert.deepEqual(result.replay, { status: "replayed", receipt: result.first.receipt });
    assert.equal(result.reused.status, "opIdReused");
    assert.deepEqual(result.conflict, { status: "conflict", current: result.first.receipt.after });
    assert.deepEqual(result.failures, ["DataCloneError", "ConstraintError"]);
    assert.equal(result.head.generation, 2);
    assert.deepEqual(result.edits, ["node"]);
    assert.deepEqual(result.receipts, [undefined, undefined]);
  });

  await scenario("two windows race one generation and a lost acknowledgement replays after deletion", async (page, context) => {
    const second = await setupPage(context, url);
    const head = await page.evaluate(async () => {
      await fixture.create("race");
      return fixture.storage.projectHead("race");
    });
    const race = (window, id) => window.evaluate(async ({ head, id }) => {
      const { storage, request, append, encodeProjectCommit } = fixture;
      const encoded = encodeProjectCommit(request(head.id, id, append(head, id), head, { result: { completed: id } }));
      return { encoded, result: await storage.commitProject(encoded) };
    }, { head, id });
    const answers = await Promise.all([race(page, "first"), race(second, "second")]);
    const winner = answers.find(({ result }) => result.status === "committed");
    const loser = answers.find(({ result }) => result.status === "conflict");
    assert(winner && loser);
    assert.deepEqual(loser.result.current, winner.result.receipt.after);
    const retry = await second.evaluate(async ({ encoded, winnerId }) => {
      const { storage, commit } = fixture;
      const latest = await storage.projectHead("race");
      const deleted = await commit("race", "delete", { kind: "delete" }, latest);
      return { deleted, absent: await storage.projectHead("race"), receipt: await storage.projectCommitReceipt("race", winnerId),
        retry: await storage.commitProject(encoded), different: await storage.commitProject(` ${encoded}`) };
    }, { encoded: winner.encoded, winnerId: winner.result.receipt.opId });
    assert.equal(retry.deleted.status, "committed");
    assert.equal(retry.absent, undefined);
    assert.deepEqual(retry.receipt, winner.result.receipt);
    assert.deepEqual(retry.retry, { status: "replayed", receipt: winner.result.receipt });
    assert.equal(retry.different.status, "opIdReused");

    const replacement = await page.evaluate(async ({ original, encoded }) => {
      const { createProject } = await import("/src/storage.ts");
      const { storage, size, commit, append, projectHeadToken, projectSnapshot } = fixture;
      const snapshot = projectSnapshot({
        head: original, base: { baseId: original.baseId, blocks: [], parts: [], workflow: { guides: [], ownership: [] } }, edits: [],
      });
      await createProject({ id: original.id, title: "Replacement", size, updated: 1, snapshot });
      const head = await storage.projectHead(original.id);
      const stale = await commit(original.id, "stale", append(original, "stale-node"), original);
      return { token: projectHeadToken(head), stale, replay: await storage.commitProject(encoded),
        saved: (await storage.projectHistory({ projectHistory: original.id })).edits };
    }, { original: head, encoded: winner.encoded });
    assert.equal(replacement.token.generation, head.generation);
    assert.notEqual(replacement.token.baseId, head.baseId);
    assert.deepEqual(replacement.stale, { status: "conflict", current: replacement.token });
    assert.deepEqual(replacement.replay, retry.retry);
    assert.deepEqual(replacement.saved, []);
  });

  await scenario("owner-scoped attachments are selected on demand and stay reachable through copies", async page => {
    const result = await page.evaluate(async () => {
      const { storage, create, commit, block, size, trackReads, projectIdbTransaction } = fixture;
      const asset = (id) => ({ id: `physical-${id}`, kind: "asset", value: { id, title: id, updated: 1, versions: [{
        version: 1, size, blocks: [{ ...block(), entity: [1, 255] }], created: 1,
      }] } });
      const payloads = [{ id: "source", kind: "source", value: "AA==" }, { id: "assets", kind: "assets", value: ["physical-z", "physical-a"] }, asset("z"), asset("a"),
        { id: "recipes", kind: "programState", value: [] }];
      const created = await create("parent", { head: { sourceId: "source", assetsId: "assets", programStateId: "recipes" }, payloads });
      const copied = await commit("parent", "copy", { kind: "copy", id: "child", updated: 2 }, await storage.projectHead("parent"));
      const deleted = await commit("parent", "delete", { kind: "delete" }, await storage.projectHead("parent"));
      const tracker = trackReads();
      const plain = await storage.projectHistory({ projectHistory: "child" });
      const plainReads = tracker.calls.splice(0);
      const selected = await storage.projectHistory({ projectHistory: "child", attachmentRefs: ["assetsId", "sourceId", "assetsId"] });
      const selectedReads = tracker.calls.splice(0);
      const assets = await storage.listAssets("child");
      const assetReads = tracker.calls.splice(0);
      tracker.stop();
      const unreachable = await commit("child", "unreferenced", { kind: "none" }, plain.head, { payloads: [asset("unreachable")] });
      await projectIdbTransaction("projectPayloads", "readwrite", ({ transaction }, done) => {
        transaction.objectStore("projectPayloads").delete("physical-z");
        done();
      });
      let corruption;
      try { await storage.projectHistory({ projectHistory: "child", attachmentRefs: ["assetsId"] }); }
      catch (error) { corruption = error.message; }
      return { statuses: [created.status, copied.status, deleted.status], plain, plainReads, selectedReads, assetReads,
        selected: selected.payloads.map(({ id }) => id), assets, unreachable, corruption };
    });
    assert.deepEqual(result.statuses, ["committed", "committed", "committed"]);
    assert.equal(result.plain.head.baseId, "parent-base");
    assert.equal(result.plain.payloads, undefined);
    assert.deepEqual(result.plainReads.map(([name]) => name), ["projects", "projectBases", "projectEdits"]);
    assert.deepEqual(result.selected, ["assets", "physical-z", "physical-a", "source"]);
    assert(!result.selectedReads.some(([,, key]) => key === "recipes"));
    assert.deepEqual(result.assets.map(({ id, projectId }) => [id, projectId]), [["z", "child"], ["a", "child"]]);
    assert.deepEqual(result.assets[0].versions[0].blocks[0].entity, new Uint8Array([1, 255]));
    assert.deepEqual(result.assetReads.map(([name]) => name), ["projects", "projectPayloads", "projectPayloads", "projectPayloads"]);
    assert.equal(result.unreachable.status, "invalid");
    assert.match(result.corruption, /physical-z/);
  });

  await scenario("domain writes retain active views and roll back together with edits and receipts", async page => {
    const result = await page.evaluate(async () => {
      const { storage, create, commit, append, block, encodeProjectSideWrite, projectIdbTransaction } = fixture;
      const projectId = "workflow", runId = "run", candidateId = "candidate";
      const id = JSON.stringify([projectId, runId, candidateId, "ready"]);
      const stale = JSON.stringify([projectId, runId, candidateId, "stale"]);
      const other = JSON.stringify(["other", runId, candidateId, "stale"]);
      const receiptId = JSON.stringify([projectId, "operation"]);
      await create(projectId);
      const originalHead = await storage.projectHead(projectId);
      const row = { id: projectId, run: { projectId, runId, runVersion: 1,
        schemaVersion: 2, graph: { instances: [{ id: "build.shell" }, { id: "review.shell" }], edges: [] },
        nodes: { "build.shell": { status: "succeeded" }, "review.shell": { status: "awaiting_review" } }, artifacts: {
          "build.shell": { candidate: { candidateId, baseGeneration: originalHead.generation, changes: [{ ...block(), entity: new Uint8Array([0, 255]) }] } },
          "review.shell": { report: { candidateId, views: [{ viewId: "ready" }] } },
        },
      } };
      await projectIdbTransaction("workflowViews", "readwrite", ({ transaction }, done) => {
        for (const key of [id, stale, other]) transaction.objectStore("workflowViews").add({ id: key, projectId: JSON.parse(key)[0] });
        done();
      });
      const checks = [{ store: "workflowRuns", id: projectId, runVersion: null }, { store: "workflowReceipts", id: receiptId, generation: null }];
      const writes = [encodeProjectSideWrite({ store: "workflowRuns", id: projectId, value: row }),
        encodeProjectSideWrite({ store: "workflowReceipts", id: receiptId, value: { ...row, id: receiptId, digest: "a".repeat(64) } })];
      const originalAdd = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (value, ...args) {
        if (this.name === "projectCommitReceipts") throw new Error("injected domain rollback");
        return originalAdd.call(this, value, ...args);
      };
      let failure;
      try { await commit(projectId, "approve", append(originalHead, "approved"), originalHead, { checks, writes }); }
      catch (error) { failure = error.message; }
      finally { IDBObjectStore.prototype.add = originalAdd; }
      const rollback = await storage.workflowProjectState(projectId, receiptId, stale);
      const success = await commit(projectId, "approve", append(originalHead, "approved"), originalHead, { checks, writes });
      const next = await storage.workflowProjectState(projectId, receiptId, id);
      const conflict = await commit(projectId, "stale-run", { kind: "none" }, next.project, { checks, writes });
      const cleaned = await storage.get("workflowViews", stale);
      const deleted = await commit(projectId, "delete", { kind: "delete" }, next.project);
      const final = await storage.workflowProjectState(projectId, receiptId, id);
      return { failure, rollback, success, next, conflict, cleaned, deleted, final,
        other: await storage.get("workflowViews", other), receipt: await storage.projectCommitReceipt(projectId, "approve") };
    });
    assert.equal(result.failure, "injected domain rollback");
    assert.equal(result.rollback.project.generation, 1);
    assert.equal(result.rollback.run, undefined);
    assert.equal(result.rollback.receipt, undefined);
    assert.ok(result.rollback.view);
    assert.equal(result.success.status, "committed");
    assert.equal(result.next.project.generation, 2);
    assert.ok(result.next.view);
    assert.deepEqual(result.next.run.run.artifacts["build.shell"].candidate.changes[0].entity, new Uint8Array([0, 255]));
    assert.equal(result.next.receipt.run.runVersion, 1);
    assert.deepEqual(result.conflict, { status: "conflict", current: result.success.receipt.after });
    assert.equal(result.cleaned, undefined);
    assert.equal(result.deleted.status, "committed");
    assert.deepEqual(result.final, { project: undefined, run: undefined, receipt: undefined, view: undefined, projectReceipt: undefined });
    assert.ok(result.other);
    assert.deepEqual(result.receipt, result.success.receipt);
  });

  await t.test("collection preserves shared redo and fork histories in either deletion order", async t => {
    for (const first of ["copy", "main", "branch"]) {
      const context = await browser.newContext();
      t.after(() => context.close());
      const [page, other] = await Promise.all([setupPage(context, url), setupPage(context, url)]);
      await page.evaluate(async first => {
        const { storage, create, commit, append, block, size } = fixture;
        const base = {
          referenceAssetsId: "references", sourceId: "source", assetsId: "manifest",
          programStateId: "program", inspectionId: "inspection",
        };
        const payloads = [
          { id: "references", kind: "referenceAssets", value: [] },
          { id: "source", kind: "source", value: "AP8=" },
          { id: "manifest", kind: "assets", value: ["asset"] },
          { id: "program", kind: "programState", value: [] },
          { id: "inspection", kind: "inspection", value: { waypoints: [], supplies: {}, blocksPerMinute: 20 } },
          { id: "asset", kind: "asset", value: { id: "tower", title: "Tower", updated: 1, versions: [{
            version: 1, size, created: 1, blocks: [{ ...block(), entity: [10, 0, 155, 255] }],
          }] } },
        ];
        const check = result => { if (result.status !== "committed") throw Error(JSON.stringify(result)); };
        check(await create("main", { head: base, payloads }));
        const write = async (op, mutation) => {
          const head = await storage.projectHead("main");
          check(await commit(head.id, op, mutation(head), head));
        };
        await write("stone", head => append(head, "stone"));
        await write("rename", head => ({ ...append(head, "rename"), edit: {
          ...append(head, "rename").edit, blocks: [], meta: { title: { before: "main", after: "Renamed" } },
        } }));
        await write("undo", () => ({ kind: "move", cursor: 1, blocksChanged: false, updated: 3 }));
        if (first === "copy") {
          await write("copy", () => ({ kind: "copy", id: "copy", updated: 4 }));
        } else {
          await write("fork", head => ({ ...append(head, "new-edit"), branchId: "branch" }));
        }
      }, first);
      const target = first === "copy" ? "main" : first;
      const survivor = first === "main" ? "branch" : first === "copy" ? "copy" : "main";
      const removedHead = await page.evaluate(id => fixture.storage.projectHead(id), target);
      const [removed, collected] = await Promise.all([
        page.evaluate(head => fixture.commit(head.id, "delete", { kind: "delete" }, head), removedHead),
        other.evaluate(() => fixture.storage.maintainProjects({ kind: "collect" })),
      ]);
      assert.equal(removed.status, "committed");
      assert.equal(collected.status, "collected");
      const result = await other.evaluate(async ({ id, removedHead }) => {
        const { storage, commit, projectSnapshot, openProjectDatabase } = fixture;
        const refs = ["sourceId", "assetsId", "programStateId", "inspectionId", "referenceAssetsId"];
        const load = () => storage.projectHistory({ projectHistory: id, attachmentRefs: refs });
        const counts = async () => {
          const stores = ["projectBases", "projectEdits", "projectPayloads", "projectCommitReceipts"];
          const transaction = (await openProjectDatabase()).transaction(stores);
          return Promise.all(stores.map(store => new Promise((resolve, reject) => {
            const request = transaction.objectStore(store).count();
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          })));
        };
        const graph = await load();
        const before = await counts();
        const assets = await storage.listAssets(id);
        const move = async (op, cursor) => {
          const head = await storage.projectHead(id);
          const moved = await commit(id, op, { kind: "move", cursor, updated: 5, blocksChanged: id === "main" }, head);
          const after = await load();
          return [moved.status, after.head.summary.title, projectSnapshot(after).cursor];
        };
        if (graph.head.cursor === 2) await move("undo-first", 1);
        const moves = [await move("redo", 2), await move("undo-again", 1)];
        const stale = await commit(removedHead.id, "stale", { kind: "delete" }, removedHead);
        const deleted = await commit(id, "delete-final", { kind: "delete" }, (await load()).head);
        const receipt = await storage.projectCommitReceipt(id, "delete-final");
        return { before, after: await counts(), moves, stale, deleted, receipt, assets,
          payloads: graph.payloads.map(row => row.id), edits: projectSnapshot(graph).edits.length };
      }, { id: survivor, removedHead });
      assert.deepEqual(result.before.slice(0, 3), [1, first === "copy" ? 2 : 3, 6]);
      assert.deepEqual(result.after.slice(0, 3), [0, 0, 0]);
      assert(result.after[3] > result.before[3]);
      const redoTitle = survivor === "main" ? "main" : "Renamed";
      assert.deepEqual(result.moves, [["committed", redoTitle, 2], ["committed", "main", 1]]);
      assert.deepEqual(result.stale, { status: "conflict", current: null });
      assert.equal(result.deleted.status, "committed");
      assert.deepEqual(result.receipt, result.deleted.receipt);
      assert.deepEqual(result.payloads, ["source", "manifest", "asset", "program", "inspection", "references"]);
      assert.equal(result.edits, 2);
      assert.equal(result.assets[0].projectId, survivor);
      assert.deepEqual(result.assets[0].versions[0].blocks[0].entity, new Uint8Array([10, 0, 155, 255]));
    }
  });

  await scenario("a corrupt live manifest aborts deletion and its operation receipt", async page => {
    await page.evaluate(async () => {
      const { storage, create, commit, projectIdbTransaction } = fixture;
      const manifest = { id: "manifest", kind: "assets", value: [] };
      const payloads = [manifest, { id: "source", kind: "source", value: "AP8=" }];
      const seed = await create("original", { head: { assetsId: manifest.id, sourceId: "source" }, payloads });
      if (seed.status !== "committed") throw Error(JSON.stringify(seed));
      const before = await storage.projectHead("original");
      const copied = await commit(before.id, "copy", { kind: "copy", id: "copy", updated: 2 }, before);
      if (copied.status !== "committed") throw Error(JSON.stringify(copied));
      const writeManifest = value => projectIdbTransaction("projectPayloads", "readwrite", ({ transaction }, done) => {
        transaction.objectStore("projectPayloads").put({ ...manifest, value });
        done();
      });
      const remove = () => commit(before.id, "delete", { kind: "delete" }, before);
      await writeManifest([42]);
      let failure;
      try { await remove(); } catch (error) { failure = error.message; }
      if (!failure?.includes("工程素材清单")) throw Error("Expected collection to reject the corrupt manifest");
      if ((await storage.projectHead(before.id))?.generation !== before.generation) throw Error("Head deletion was not atomic");
      if (await storage.projectCommitReceipt(before.id, "delete")) throw Error("Failed deletion wrote a receipt");
      if ((await storage.projectPayload("source"))?.value !== "AP8=") throw Error("Shared source was lost");
      await writeManifest([]);
      const retried = await remove();
      if (retried.status !== "committed") throw Error(JSON.stringify(retried));
      if ((await storage.projectHead("copy"))?.baseId !== before.baseId) throw Error("Copy lost its base");
    });
  });

  await scenario("5,000 persisted edits reopen via one indexed batch", async (page, context) => {
    const created = await page.evaluate(async () => {
      const { create, block } = fixture;
      const count = 5_000;
      const edits = Array.from({ length: count }, (_, i) => ({ nodeId: `edit-${i}`, parent: i === 0 ? null : `edit-${i - 1}`,
        baseId: "large-base", position: i + 1, blocks: [block(i)], partChanges: [] }));
      return create("large", { edits, head: { cursor: count, revision: count, blockRevision: count,
        headEditId: edits.at(-1).nodeId, latestEditId: edits.at(-1).nodeId } });
    });
    assert.equal(created.status, "committed");
    await page.close();
    const reopened = await setupPage(context, url);
    const result = await reopened.evaluate(async () => {
      const { storage, trackReads, projectPath, replayProjectHistory } = fixture;
      const tracker = trackReads();
      const start = performance.now();
      const rows = await storage.projectHistory({ projectHistory: "large" });
      const readMs = performance.now() - start;
      tracker.stop();
      const path = projectPath(rows.head, rows.edits);
      const history = replayProjectHistory(rows);
      return { readMs, calls: tracker.calls, edits: rows.edits.length, end: path.at(-1).nodeId, blocks: history.blocks().length };
    });
    assert.deepEqual(result.calls.map(row => row.slice(0, 3)), [["projects", "get", "large"], ["projectBases", "get", "large-base"],
      ["projectEdits", "getAll", "large-base"]]);
    assert.deepEqual([result.edits, result.end, result.blocks], [5_000, "edit-4999", 5_000]);
    const movements = await reopened.evaluate(async () => {
      const { commit, storage, trackReads } = fixture;
      const before = await storage.projectHead("large");
      const tracker = trackReads(), post = Worker.prototype.postMessage;
      const workerReads = [];
      Worker.prototype.postMessage = function(message, ...args) {
        if (message.task) workerReads.push(message.task.kind);
        return post.call(this, message, ...args);
      };
      try {
        const move = (head, op, cursor, blocksChanged = true) => commit("large", op, { kind: "move", cursor, blocksChanged, updated: 2 }, head);
        const undo = await move(before, "previous", 4999);
        const after = await storage.projectHead("large");
        const invalid = await move(after, "wrong-effects", 5000, false);
        const redo = await move(after, "next", 5000);
        const replay = await move(after, "next", 5000);
        return { statuses: [undo, invalid, redo, replay].map(r => r.status), node: redo.receipt.after.headEditId,
          generation: redo.receipt.after.generation, workerReads, calls: tracker.calls.filter(([table]) => table === "projectEdits") };
      } finally { tracker.stop(); Worker.prototype.postMessage = post; }
    });
    assert.deepEqual(movements, { statuses: ["committed", "invalid", "committed", "replayed"], node: "edit-4999", generation: 3, workerReads: [], calls: [] });
    const cold = await setupPage(context, url);
    await cold.evaluate(async () => {
      const { commit, storage } = fixture;
      const before = await storage.projectHead("large");
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function(message, ...args) {
        if (message.task?.query?.kind !== "cursor") return post.call(this, message, ...args);
        Worker.prototype.postMessage = post;
        window.resumeCursor = () => post.call(this, message, ...args);
      };
      window.preparingCursor = commit("large", "cold-undo", { kind: "move", cursor: 4999, blocksChanged: true, updated: 3 }, before);
    });
    await cold.waitForFunction(() => Boolean(window.resumeCursor));
    const winner = await reopened.evaluate(async () => fixture.commit("large", "winner",
      { kind: "update", updated: 4, summary: { title: "Winner" } }, await fixture.storage.projectHead("large")));
    assert.equal(winner.status, "committed");
    const late = await cold.evaluate(async () => {
      window.resumeCursor();
      const result = await window.preparingCursor;
      const head = await fixture.storage.projectHead("large");
      return [result.status, head.cursor, head.generation, head.summary.title, await fixture.storage.projectCommitReceipt("large", "cold-undo")];
    });
    assert.deepEqual(late, ["conflict", 5000, 4, "Winner", undefined]);
    t.diagnostic(`5,000-node reopen read ${result.readMs.toFixed(1)} ms`);
  });

  await scenario("NativeBridge uses the existing command names and current argument forms", async page => {
    const result = await page.evaluate(async () => {
      const { create, storage, libraryStorage } = fixture;
      await create("native");
      const head = await storage.projectHead("native");
      const receipt = await storage.projectCommitReceipt("native", "create");
      const calls = [];
      window.__TAURI__ = { core: { async invoke(command, args) {
        calls.push([command, args]);
        if (command === "library_get") {
          if (args.keys) return [args.keys[0].store === "projects" ? head : receipt];
          return null;
        }
        if (command === "library_list") return [];
        return args.projectCommit === undefined ? { status: "collected" } : { status: "replayed", receipt };
      } } };
      const native = libraryStorage();
      const point = await native.projectHead("native");
      await native.projectHistory({ projectHistory: "native" });
      await native.projectHistory({ projectHistory: "native", attachmentRefs: ["assetsId"] });
      const replay = await native.commitProject("  { exact: 'text' }\n");
      const lookup = await native.projectCommitReceipt("native", "create");
      await native.listAssets("native");
      const key = { opId: "new", requestDigest: "a".repeat(64) };
      await native.commitProject("creation wire", key);
      await native.projectCreationReceipt(key.opId);
      const maintenance = await native.maintainProjects({ kind: "collect" });
      return { calls, point, head, replay, lookup, maintenance, key };
    });
    assert.deepEqual(result.point, result.head);
    assert.deepEqual(result.replay, { status: "replayed", receipt: result.lookup });
    assert.deepEqual(result.maintenance, { status: "collected" });
    assert.deepEqual(result.calls, [
      ["library_get", { keys: [{ store: "projects", id: "native" }] }],
      ["library_get", { projectHistory: "native" }],
      ["library_get", { projectHistory: "native", attachmentRefs: ["assetsId"] }],
      ["library_commit", { projectCommit: "  { exact: 'text' }\n" }],
      ["library_get", { keys: [{ store: "projectCommitReceipts", id: '["native","create"]' }] }],
      ["library_list", { store: "assets", projectId: "native" }],
      ["library_commit", { projectCommit: "creation wire", projectCreation: result.key }],
      ["library_get", { creationOpId: "new" }],
      ["library_commit", { projectMaintenance: '{"kind":"collect"}' }],
    ]);
  });
});
