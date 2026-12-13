import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { button, expect, saved } from "../agent/browser-harness.mjs";
import { startTestVite, viteFsUrl } from "../support/test-host.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
const studio = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
const modules = Object.fromEntries(Object.entries({
  core: "../../packages/core/src/index.ts",
  geometry: "../../packages/core/src/workflowGeometry.ts",
  projectFile: "../../packages/project-file/src/index.ts",
  schematic: "../../packages/schematic/src/index.ts",
  buildEdit: "../../packages/agent-tools/src/build-edit.ts",
  buildOperations: "../../packages/agent-tools/src/build-operations.ts",
  editTransaction: "../../packages/agent-tools/src/edit-transaction.ts",
}).map(([name, file]) => [name, viteFsUrl(new URL(file, import.meta.url))]));

function resizeAppProbe() {
  return {
    name: "project-resize-app-probe",
    enforce: "pre",
    transform(code, id) {
      if (id.endsWith("/src/project/useProjectSession.ts")) {
        const binding = "      id,\n      signal,";
        assert.equal(code.split(binding).length, 2);
        return code.replace(binding, binding + "\n      observeResize: () => ({ writer: current()?.writer, readable }),");
      }
      if (id.endsWith("/src/BuildViewport.tsx")) {
        const submission = "    reset.current = resetKey;";
        assert.equal(code.split(submission).length, 2);
        return code.replace(submission, submission + `
          if (window.resizeApp) {
            if (fresh) window.resizeApp.latestFit = resetKey;
            window.resizeApp.viewport = { renderer: view, resetKey, size, remembered: remembered?.key === resetKey };
          }`);
      }
      if (!id.endsWith("/src/App.tsx")) return;
      const component = "export function App() {";
      const render = "return <WorkbenchFrame header={header}";
      assert.equal(code.split(component).length, 2);
      assert.equal(code.split(render).length, 2);
      return 'import { Suspense as ResizeSuspense } from "react";\n' + code
        .replace(component, "function ResizeApp() {")
        .replace(render, `
          useLayoutEffect(() => {
            if (!sessionHandle || !window.resizeApp) return;
            const readBuild = (allowBusy = false) => agent.readBuild(sessionHandle.id, allowBusy);
            window.resizeApp.live = {
              handle: sessionHandle, readBuild, tools: agent.tools, editor, busy, dirty, problem, relay: agent.relayHandoff,
              panel: agent.panel, catalogReady: !materials.baseLoading && agent.panel.requestTotal !== undefined,
              switchProject: async id => activate(await projectActions.openProject(id)),
            };
          });
          window.resizeApp?.onRender(project?.history.query.token.confirmedGeneration);
          ${render}`) + `
          export function App() { return <ResizeSuspense fallback={null}><ResizeApp /></ResizeSuspense>; }
        `;
    },
  };
}

async function installAppProbe(context) {
  await context.addInitScript(() => {
    window.resizeApp = {
      onRender() {},
      holdPublication(generation) {
        const gate = Promise.withResolvers();
        this.onRender = next => {
          if (!(next >= generation)) return;
          this.publicationHeld = true;
          throw gate.promise;
        };
        this.releasePublication = () => { this.onRender = () => {}; gate.resolve(); };
      },
      async holdCommit(when) {
        const { libraryStorage } = await import("/src/libraryStorage.ts");
        const db = libraryStorage();
        const commit = db.commitProject;
        const gate = Promise.withResolvers();
        this.releaseCommit = gate.resolve;
        db.commitProject = async encoded => {
          db.commitProject = commit;
          this.atCommit = true;
          if (when === "before") await gate.promise;
          const result = await commit(encoded);
          this.durable = result;
          if (when === "after") await gate.promise;
          return result;
        };
      },
      async candidate(opId, edit) {
        const { prepareEdit } = await import("/src/agentEditCandidates.ts");
        const { handle } = this.live;
        const binding = handle.bindWriter();
        const read = () => ({ build: this.live.readBuild(), selection: this.live.tools.read(handle.id) });
        const { projectId, revision, contextRevision, selectionRevision } = read().build;
        const host = { projectId, owner: "resize-ui-preview-owner", windowId: handle.id, verify: binding.verify, read };
        return { host, ...await prepareEdit(host, { opId, edit, guards: { projectId, revision, contextRevision, selectionRevision } }) };
      },
      resizeInput(opId, size) {
        const { projectId, revision, contextRevision } = this.live.readBuild();
        return { opId, size, guards: { projectId, revision, contextRevision } };
      },
      authority(owner = "resize-test-owner", verify = () => {}) {
        const { handle } = this.live;
        return { projectId: handle.readProject().id, windowId: handle.id, owner, verify() {
          if (!handle.isCurrent()) throw new Error("Project changed");
          verify();
        } };
      },
      keyedResize(input, authority = this.authority()) {
        const { handle, tools } = this.live;
        return tools.runProjectTool(handle.id, "project.resize", input, () => { throw new Error("Resize cannot transfer"); }, authority);
      },
      complete(attempt) {
        return attempt.then(result => ({ result }), error => ({ code: error.code, message: error.message }));
      },
    };
  });
}

const resizeName = "调整当前工程尺寸";
const suspendedLock = "写入范围超出新尺寸，已暂停写入，请重新选择或解除限制";
const labels = ["宽 X", "高 Y", "长 Z"];

async function openResize(page) {
  await button(page, "工程库").click();
  await page.getByRole("dialog", { name: "本机工程", exact: true }).getByRole("button", { name: resizeName, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: resizeName, exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function setDimensions(dialog, width, height, length) {
  for (const [index, value] of [width, height, length].entries()) await dialog.getByRole("textbox", { name: labels[index] }).fill(String(value));
}

async function applyDimensions(page, width, height, length) {
  const dialog = await openResize(page);
  await setDimensions(dialog, width, height, length);
  await button(page, "应用尺寸").click();
  await expect(dialog).toBeHidden();
  await saved(page);
  await expect(page.locator(".app-footer")).toContainText(`建筑尺寸 ${width} × ${height} × ${length}`);
}

async function bootStudio(page, base) {
  await page.route("https://**/*", route => route.abort());
  await page.goto(base);
  await saved(page);
  await page.waitForFunction(() => window.resizeApp.live?.catalogReady);
}

async function seedStudio(page, base, id, options = {}) {
  await page.evaluate(async ({ id, options }) => {
    const f = resizeFixture;
    const { size = f.size(8, 6, 7), blocks = [], ...extra } = options;
    await f.create(id, size, new f.SceneHistory(blocks), extra);
    localStorage.setItem("voxel:last-project", id);
  }, { id, options });
  await bootStudio(page, base);
}

async function planCell(page, width, length, x, z) {
  const canvas = page.locator(".canvas-area .plan-canvas");
  const { width: w, height: h } = await canvas.boundingBox();
  const tile = Math.max(4, Math.min(38, (w - 56) / width, (h - 56) / length));
  return { x: (w - width * tile) / 2 + (x + 0.5) * tile, y: (h - length * tile) / 2 + (z + 0.5) * tile };
}

async function setup(page, url) {
  await page.goto(url);
  await page.evaluate(async modules => {
    const { SceneHistory, SceneOverlay } = await import(modules.core);
    const { sameWorkflowValue } = await import(modules.geometry);
    const { encodeProjectFile, decodeProjectFile } = await import(modules.projectFile);
    const { createSchematic, encodeSchematic, decodeSchematic } = await import(modules.schematic);
    const { buildProjectBounds } = await import(modules.buildEdit);
    const { planBuildOperations } = await import(modules.buildOperations);
    const storage = await import("/src/storage.ts");
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { commitProjectResize } = await import("/src/projectResizeStorage.ts");
    const { projectSceneProjection } = await import("/src/projectSceneProjection.ts");
    const { decodeProjectCommit, projectCommitDigest, projectHeadToken } = await import("/src/projectPersistenceProtocol.ts");
    const { prepareProjectWrite } = await import("/src/projectWriteSet.ts");
    const { agentOperationKey, readEditReceipt } = await import("/src/agentOperations.ts");
    const { openProjectDatabase } = await import("/src/projectIdb.ts");
    const db = libraryStorage();
    const size = (width = 1, height = 1, length = 1) => ({ width, height, length });
    const point = (x = 0, y = 0, z = 0) => ({ x, y, z });
    const stone = "minecraft:stone", air = "minecraft:air";
    const block = (x, y = 0, z = 0, state = stone) => ({ x, y, z, state });
    const check = (value, message) => { if (!value) throw new Error(message); };
    const equal = (actual, expected, message) => {
      check(sameWorkflowValue(actual, expected), message + "\n" + JSON.stringify({ actual, expected }));
    };
    const reject = async (attempt, code, message) => {
      try { await attempt; } catch (error) {
        if (code !== undefined && error.code !== code || message && !message.test(error.message)) throw error;
        return error;
      }
      throw new Error("Expected rejection " + code);
    };
    const create = async (id, plot, history = new SceneHistory(), extra = {}) => {
      const title = history.titleAtVersion(id, history.version);
      await storage.createProject({ id, title, size: plot, updated: 1, snapshot: history.exportSnapshot(), ...extra });
      return storage.loadProjectScene(id);
    };
    const resize = (scene, target, options = {}) => commitProjectResize({
      scene, target, query: projectSceneProjection(scene.history, scene.head).query, readScope: () => ({ writeRange: null }),
      verifyCurrent() {}, origin: { kind: "user" }, ...options,
    });
    const rows = (id, attachmentRefs) => db.projectHistory({ projectHistory: id, attachmentRefs });
    const exportFull = async id => decodeProjectFile(encodeProjectFile(await storage.loadProjectBundle(id)));
    const move = async (scene, cursor) => {
      const { head, history } = scene;
      const patch = new SceneOverlay(history).stageMove(cursor);
      await storage.saveProjectPatch({ head, patch, projectScene: scene, opId: crypto.randomUUID(),
        moveTitle: history.titleAtVersion(head.summary.title, cursor) });
      return storage.loadProjectScene(head.id);
    };
    const append = async (scene, blocks) => {
      const patch = new SceneOverlay(scene.history).stageEdit({ blocks });
      const { receipt } = await storage.saveProjectPatch({ head: scene.head, patch, projectScene: scene, opId: crypto.randomUUID() });
      return receipt;
    };
    const operation = (key, opId = key) => ({ kind: "agent", key, buildOperation(change) {
      const { head, historyLength, generation, previousSize, size, changed } = change;
      return { digest: "logical-" + opId, receipt: { opId, projectId: head.id, status: "committed", scope: "durable",
        action: "project.resize", replayed: false },
      result: { projectId: head.id, name: head.summary.title, revision: generation, switched: false,
        history: { cursor: head.cursor, length: historyLength }, previousSize, size, changed } };
    } });
    const track = () => {
      const seen = [], restore = [];
      for (const [prototype, methods] of [
        [IDBObjectStore.prototype, ["get", "put", "add", "getAll"]], [IDBIndex.prototype, ["getAll", "openCursor"]],
      ]) {
        for (const method of methods) {
          const original = prototype[method];
          prototype[method] = function (...args) {
            seen.push([this.objectStore?.name ?? this.name, method]);
            return original.apply(this, args);
          };
          restore.push(() => { prototype[method] = original; });
        }
      }
      return () => { restore.forEach(reset => reset()); return seen; };
    };
    const intercept = (handle) => {
      const commit = db.commitProject;
      db.commitProject = bytes => handle(bytes, commit);
      return () => { db.commitProject = commit; };
    };
    const seedRun = async (head, commit = db.commitProject, archived = false) => {
      const id = head.id;
      const run = { schemaVersion: 2, projectId: id, runId: "run-" + id, runVersion: 1,
        currentInstance: null, baseMarker: "seed", graph: { instances: [], edges: [] }, nodes: {}, artifacts: {} };
      const request = prepareProjectWrite({ projectId: id, opId: "seed-run", expected: projectHeadToken(head), mutation: { kind: "none" },
        checks: [{ store: "workflowRuns", id, runVersion: null }],
        writes: [{ store: "workflowRuns", id, value: { id, run, ...(archived && { archived }) } }] });
      const result = await commit(request.encoded);
      equal(result.status, "committed", "seeded active slot through v2");
    };
    const deleteAttachment = async id => {
      const database = await openProjectDatabase();
      await new Promise((resolve, reject) => {
        const tx = database.transaction("projectPayloads", "readwrite");
        tx.objectStore("projectPayloads").delete(id);
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    };
    Object.assign(window, { resizeFixture: { SceneHistory, SceneOverlay, db, storage, size, point, block, air, check, equal, reject,
      create, resize, rows, exportFull, move, append, operation, track, intercept, seedRun, deleteAttachment, projectHeadToken,
      projectSceneProjection, decodeProjectCommit, projectCommitDigest, createSchematic, encodeSchematic, decodeSchematic,
      agentOperationKey, readEditReceipt, buildProjectBounds, planBuildOperations } });
  }, modules);
}

test("project resize on the production v2 IndexedDB adapter", { timeout: 150_000 }, async t => {
  const server = await startTestVite({ root: studio, configFile: false, logLevel: "error",
    plugins: [resizeAppProbe(), { name: "project-resize-fixture", configureServer({ middlewares }) {
      middlewares.use("/project-resize-probe", (_request, response) => {
        response.setHeader("Content-Type", "text/html");
        response.end("<!doctype html><title>Project resize probe</title>");
      });
    } }] });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  t.after(() => browser.close());
  t.diagnostic(`Chromium ${browser.version()}`);
  const base = `http://127.0.0.1:${server.httpServer.address().port}`;
  const url = base + "/project-resize-probe";
  async function scenario(name, run) {
    await t.test(name, async () => {
      const context = await browser.newContext();
      try {
        await installAppProbe(context);
        const page = await context.newPage();
        await setup(page, url);
        await run(page, context);
      } finally {
        await context.close();
      }
    });
  }

  await scenario("10×1×1 erased block and redo enforce the same retained minimum", async page => {
    await page.evaluate(async () => {
      const f = resizeFixture;
      const { id } = (await f.create("erased", f.size(10))).head;
      await f.append(await f.storage.loadProjectScene(id), [f.block(9)]);
      await f.append(await f.storage.loadProjectScene(id), [f.block(9, 0, 0, f.air)]);
      let scene = await f.storage.loadProjectScene(id);
      const before = await f.rows(id);
      const stop = f.track();
      const error = await f.reject(f.resize(scene, f.size(9), { origin: f.operation("too-small") }), "project_resize_would_clip", /X=9.*position 1/);
      const calls = stop();
      f.equal(error.details, { requestedSize: f.size(9), minimumSize: f.size(10), occupiedBounds: null, blockedBy: ["history"] },
        "erased block retained at X=9");
      f.equal(calls.filter(([store, method]) => store === "projectEdits" && method === "getAll").length, 1, "one indexed history read");
      f.check(!calls.some(([, method]) => method === "put" || method === "add"), "failed shrink writes nothing");
      f.check(!await f.db.projectCommitReceipt(id, "too-small"), "failed validation creates no receipt");
      f.equal(await f.rows(id), before, "failed resize preserves head, base and edits");

      scene = await f.move(scene, 0);
      f.equal(scene.history.blockCount, 0, "origin is empty with both edits on redo");
      const redo = await f.reject(f.resize(scene, f.size(9)), "project_resize_would_clip");
      f.equal(redo.details.minimumSize, f.size(10), "redo retains the high coordinate");
      const exported = await f.exportFull(id);
      f.equal(exported.snapshot.edits[1][0].state, f.air, "full export includes deletion");
      const reopened = await f.storage.createProjectBundle(exported);
      f.equal((await f.storage.loadProjectScene(reopened.id)).history.latestVersion, 2, "full export reopens with redo");
    });
  });

  await scenario("sparse corners and removed parts preserve independent floors and entity bytes", async page => {
    await page.evaluate(async () => {
      const f = resizeFixture;
      const masked = { id: "manual", name: "Sparse region", manual: true, min: f.point(1), max: f.point(2, 18, 2),
        cells: [f.point(1), f.point(2, 18, 2)] };
      const component = { id: "component", name: "Empty component", min: f.point(1), max: f.point(2, 1, 16),
        boxes: [{ min: f.point(1), max: f.point(2, 1, 16) }] };
      const chest = { ...f.block(19, 0, 0, "minecraft:chest"), entity: Uint8Array.of(0, 3, 255) };
      const history = new f.SceneHistory([chest, f.block(0, 15), f.block(0, 0, 12)], [component]);
      history.apply([{ ...chest, entity: Uint8Array.of(0, 7, 255) }], [masked]);
      history.apply([], [{ ...masked, max: f.point(1), cells: [f.point(1)] }, { id: component.id, removed: true }]);
      history.apply([], [{ id: masked.id, removed: true }]);
      const scene = await f.create("sparse", f.size(512, 512, 256), history);
      const before = await f.rows(scene.head.id);
      const error = await f.reject(f.resize(scene, f.size(19, 17, 16)), "project_resize_would_clip");
      f.equal(error.details.minimumSize, f.size(20, 19, 17), "records all sparse axis and part maxima");
      f.equal(error.details.occupiedBounds, { from: f.point(), to: f.point(19, 15, 12) }, "occupied bounds ignore parts");
      f.equal(error.details.blockedBy, ["history", "parts"], "names both clipped categories");
      const result = await f.resize(scene, f.size(20, 19, 17));
      const after = await f.rows(scene.head.id);
      f.equal(result.receipt.before, f.projectHeadToken(before.head), "changed before token");
      f.equal(result.receipt.after, { ...f.projectHeadToken(before.head), generation: before.head.generation + 1 }, "changed after token");
      f.equal(after.base, before.base, "base and entity bytes unchanged");
      f.equal(after.edits, before.edits, "all edit and mask data unchanged");
      f.equal(after.head, result.head, "constructed head matches storage");
      f.equal(after.edits.find(edit => edit.position === 1).blocks[0].entity, [0, 7, 255], "entity-only edit survives");
      const bundle = await f.exportFull(scene.head.id);
      f.equal(bundle.snapshot.partEdits[0].changes[0].cells, masked.cells, "masked holes survive portable export");
    });
  });

  await scenario("resize leaves every position traversable across rename, checkout and a sibling branch", async page => {
    await page.evaluate(async () => {
      const f = resizeFixture;
      const history = new f.SceneHistory();
      history.apply([f.block(2)]);
      history.retitle("timeline", "Renamed");
      history.apply([f.block(11)]);
      let scene = await f.create("timeline", f.size(15), history, { title: "Renamed" });
      scene = await f.move(scene, 2);
      const fork = await f.append(scene, [f.block(4)]);
      f.check(fork.createdProjectId, "real checkout and append forked the old redo tip");
      scene = await f.storage.loadProjectScene(scene.head.id);
      const before = await f.rows(scene.head.id);
      f.equal(before.edits.length, 4, "real index contains three path nodes and the high sibling");
      const updated = await f.resize(scene, f.size(5));
      f.equal(updated.head.latestEditId, before.head.latestEditId, "resize creates no branch");
      f.equal((await f.rows(scene.head.id)).edits, before.edits, "immutable sibling and path nodes retained");
      f.equal((await f.db.projectHead(fork.createdProjectId)).summary.size, f.size(15), "sibling retains its separate dimensions");
      f.equal((await f.exportFull(fork.createdProjectId)).snapshot.edits[2][0].x, 11, "sibling still exports high block");
      const expectAt = [[0, "timeline", 0], [1, "timeline", 1], [2, "Renamed", 1], [3, "Renamed", 2]];
      for (const [cursor, title, count] of [...expectAt, expectAt[2], expectAt[1], expectAt[2], expectAt[0]]) {
        scene = await f.move(await f.storage.loadProjectScene(scene.head.id), cursor);
        f.equal([scene.history.version, scene.head.summary.title, scene.history.blockCount], [cursor, title, count], "checkout/undo/redo");
        f.equal(scene.head.summary.size, f.size(5), "dimensions stay outside history");
      }
      await f.append(scene, [f.block(3)]);
      const exported = await f.exportFull(scene.head.id);
      const reopened = await f.storage.createProjectBundle(exported);
      f.equal((await f.exportFull(reopened.id)).snapshot, exported.snapshot, "new branch exports and reopens with full history");
    });
  });

  await scenario("redo recipes include bounds and ownership while orphan recipes stay independent", async page => {
    await page.evaluate(async () => {
      const f = resizeFixture;
      const history = new f.SceneHistory();
      const marker = "program-" + "a".repeat(64), orphan = "program-" + "b".repeat(64);
      history.apply([], [], { marker });
      history.undo();
      const recipe = (marker, bound, own) => ({ marker, recipe: { code: "build();", seed: 0,
        parts: [{ name: "Wall", bounds: { from: f.point(), to: bound }, own: { from: f.point(), to: own }, writes: 1 }] } });
      const kept = recipe(marker, f.point(6, 0, 6), f.point(9, 4, 2));
      const discarded = recipe(orphan, f.point(49, 49, 49), f.point(49, 49, 49));
      const scene = await f.create("recipes", f.size(20, 10, 10), history, { programState: [kept, discarded] });
      const before = await f.rows(scene.head.id, ["programStateId"]);
      const error = await f.reject(f.resize(scene, f.size(8, 4, 2)), "project_resize_would_clip");
      f.equal(error.details.minimumSize, f.size(10, 5, 7), "redo recipe bounds and ownership both contribute independent extrema");
      f.equal(error.details.blockedBy, ["recipes"], "no block or part imposes this floor");
      const result = await f.resize(scene, f.size(10, 5, 7));
      const after = await f.rows(scene.head.id, ["programStateId"]);
      f.equal(after.head.programStateId, before.head.programStateId, "program attachment identity survives");
      f.equal(after.payloads, before.payloads, "program history bytes and orphan recipe retained");
      f.equal(after.edits, before.edits, "program edit unchanged");
      f.equal((await f.exportFull(scene.head.id)).recipes, [kept], "full export includes only retained recipes");
      await f.deleteAttachment(after.head.programStateId);
      const opened = { head: result.head, history: scene.history };
      await f.reject(f.resize(opened, f.size(9, 5, 3), { origin: f.operation("missing-attachment") }), "project_resize_invalid_data", /Reopen/);
      f.check(!await f.db.projectCommitReceipt(scene.head.id, "missing-attachment"), "missing recipe attachment fails closed");
    });
  });

  await scenario("a source-backed project keeps offset, bytes and empty borders across export and reopen", async page => {
    await page.evaluate(async () => {
      const f = resizeFixture;
      const original = f.size(8, 4, 6);
      const document = { ...f.createSchematic(original), offset: [3, -4, 8] };
      const history = new f.SceneHistory([f.block(0)]);
      const bytes = await f.encodeSchematic(document, history.blocks());
      const created = await f.storage.createProjectBundle({ sourceProjectId: "blueprint", sourceRevision: 3, title: "Source",
        size: original, snapshot: history.exportSnapshot(), source: bytes, sourceFormat: "schem",
        assets: [{ id: "local", title: "Wide asset", width: 28, height: 1, length: 1, blocks: [f.block(27)] }] });
      const id = created.id;
      let scene = await f.storage.loadProjectScene(id);
      const before = await f.rows(id, ["sourceId", "assetsId"]);
      const source = { id: scene.head.sourceId, size: created.document.size };
      const expanded = f.size(20, 10, 15);
      await f.resize(scene, expanded);
      scene = await f.storage.loadProjectScene(id);
      await f.reject(f.resize(scene, original), "project_resize_invalid_data", /original blueprint dimensions.*Reopen/);
      await f.reject(f.resize(scene, original, { source: { ...source, id: "stale-source" } }), "project_resize_invalid_data");
      const error = await f.reject(f.resize(scene, f.size(7, 3, 5), { source }), "project_resize_would_clip");
      f.equal(error.details.minimumSize, original, "source size includes empty border");
      f.equal(error.details.blockedBy, ["source"], "visible cell fits and source alone blocks");
      const resized = await f.resize(scene, original, { source });
      const after = await f.rows(id, ["sourceId", "assetsId"]);
      f.equal(after.head, { ...before.head, generation: before.head.generation + 2,
        summary: { ...before.head.summary, updated: resized.head.summary.updated } }, "source and local asset refs unchanged");
      f.equal(after.payloads, before.payloads, "source and asset bytes unchanged");
      const exported = await f.exportFull(id);
      const reopened = await f.storage.createProjectBundle(exported);
      f.equal(reopened.document.offset, document.offset, "original offset survives full round trip");
      f.equal(reopened.document.size, original, "reopened original dimensions");
      f.equal(Array.from(reopened.source), Array.from(bytes), "portable round trip retains the exact original bytes");
      f.equal(exported.assets[0].blocks[0].x, 27, "asset coordinates stay local");
      f.check(!Object.hasOwn((await f.db.projectHead(reopened.id)).summary, "expandable"), "portable import still omits expandable");

      scene = await f.storage.loadProjectScene(id);
      const oversized = f.size(101, 100, 100);
      const growth = await f.resize(scene, oversized);
      f.equal((await f.exportFull(id)).size, oversized, "portable export succeeds above the Sponge volume cap");
      const { document: originalSource } = reopened;
      await f.reject(f.encodeSchematic({ ...originalSource, size: growth.size }, history.blocks()), undefined, /1,000,000 cell limit/);
      const fitted = await f.encodeSchematic({ ...originalSource, size: expanded }, history.blocks());
      const decoded = await f.decodeSchematic(fitted);
      f.equal(decoded.size, expanded, "source-backed Sponge export uses the resized plot");
      f.equal(decoded.offset, document.offset, "source-backed Sponge export preserves original offset");
    });
  });

  await scenario("spawn headroom and exterior tour targets are validated while inspection is preserved", async page => {
    await page.evaluate(async () => {
      const f = resizeFixture;
      const spawn = { ...f.point(), facing: "north" };
      const waypoint = { id: "far", name: "Keep exact camera", eye: f.point(-500, -70, 500), target: f.point(20.5), projection: "orthographic", scale: 0.5 };
      const inspection = { spawn, waypoints: [waypoint], supplies: { "minecraft:stone": 2 }, blocksPerMinute: 15 };
      const flat = await f.create("empty-spawn", f.size(5, 3, 5), undefined, { inspection });
      const error = await f.reject(f.resize(flat, f.size(2)), "project_resize_would_clip", /spawn.*height 2/);
      f.equal(error.details.minimumSize, f.size(1, 2, 1), "empty scene still needs standing headroom");
      const shrunk = await f.resize(flat, f.size(1, 2, 1));
      f.equal(shrunk.head.inspectionId, flat.head.inspectionId, "inspection identity retained");

      const stand = { ...inspection, spawn: { ...f.point(1, 2, 1), facing: "west" } };
      const floor = new f.SceneHistory([f.block(1, 1, 1)]);
      const supported = await f.create("standing", f.size(5, 5, 5), floor, { inspection: stand });
      const headroom = await f.reject(f.resize(supported, f.size(2, 3, 2)), "project_resize_would_clip", /spawn.*height 4/);
      f.equal(headroom.details.minimumSize, f.size(2, 4, 2), "ceil(feet + headroom) is exact");
      await f.resize(supported, f.size(2, 4, 2));
      const unsupported = await f.create("unsupported", f.size(5, 5, 5), undefined, { inspection: stand });
      await f.reject(f.resize(unsupported, f.size(4, 5, 5)), "project_resize_navigation", /reset the saved spawn/);

      const route = [
        { position: f.point(-1, -2, 0), target: f.point(11, 0, 0), label: "  exterior  " },
        { position: f.point(-2, 0, 1), target: f.point(), hold: 2 },
      ];
      const touring = { ...inspection, route };
      const exterior = await f.create("exterior", f.size(10, 5, 5), undefined, { inspection: touring });
      const before = await f.rows(exterior.head.id, ["inspectionId"]);
      await f.reject(f.resize(exterior, f.size(5, 3, 4)), "project_resize_navigation", /too far.*reset the saved tour/);
      f.equal(await f.rows(exterior.head.id, ["inspectionId"]), before, "route rejection writes nothing");
      await f.resize(exterior, f.size(6, 3, 4));
      const after = await f.rows(exterior.head.id, ["inspectionId"]);
      f.equal(after.payloads, before.payloads, "exact waypoints, route, rates and supplies survive");
      f.equal(after.head.inspectionId, before.head.inspectionId, "inspection ref stays immutable");
      f.equal((await f.exportFull(exterior.head.id)).inspection, touring, "portable inspection preserves external views");
    });
  });

  await scenario("workflow current locks, archived and unarchived slots, strict mode and historical geometry", async page => {
    await page.evaluate(async () => {
      const f = resizeFixture;
      const empty = { guides: [], ownership: [] };
      const locked = { ...empty, shellLock: { baseMarker: "accepted", partIds: [] } };
      const protectedScene = await f.create("protected", f.size(10), new f.SceneHistory([], [], locked));
      await f.seedRun(protectedScene.head, undefined, true);
      await f.reject(f.resize(protectedScene, f.size(11)), "project_resize_workflow", /protected shell/);
      f.equal((await f.storage.loadProjectScene("protected")).history.workflowState(), locked, "archive did not drop the retained lock");

      const free = await f.create("free-archive", f.size(10));
      await f.seedRun(free.head, undefined, true);
      const archivedRow = await f.db.get("workflowRuns", free.head.id);
      await f.resize(free, f.size(9));
      f.equal(await f.db.get("workflowRuns", free.head.id), archivedRow, "archived slot allows resize and is byte-stable");

      const active = await f.create("active-no-lock", f.size(10));
      await f.seedRun(active.head);
      f.equal((await f.db.get("workflowRuns", active.head.id)).run.currentInstance, null, "completed slot remains occupied");
      for (const width of [9, 10, 11]) {
        await f.reject(f.resize(active, f.size(width), { origin: f.operation("run-blocked") }), "project_resize_workflow", /unarchived workflow/);
      }
      f.check(!await f.db.projectCommitReceipt(active.head.id, "run-blocked"), "fresh keyed no-op is also gated");

      const strict = await f.create("strict", f.size(10), undefined, { workflowMode: "strict_replication" });
      f.check(!await f.db.get("workflowRuns", strict.head.id), "strict project has no run");
      await f.reject(f.resize(strict, f.size(11)), "project_resize_workflow", /strict replication mode/);

      const history = new f.SceneHistory();
      const guide = { guideId: "guide", name: "Retained plan", kind: "mass", boxes: [{ min: f.point(), max: f.point(8) }] };
      history.applyWorkflow([], { ...locked, guides: [guide] }, { marker: "saved-lock-and-geometry" });
      history.undo();
      const past = await f.create("past", f.size(10, 1, 1), history);
      const before = await f.rows(past.head.id);
      const failure = await f.reject(f.resize(past, f.size(8)), "project_resize_workflow", /history position 1/);
      f.equal(failure.details.historyPosition, 1, "redo workflow geometry is checked at its original position");
      await f.resize(past, f.size(9));
      const after = await f.rows(past.head.id);
      f.equal(after.edits, before.edits, "historical lock and guide retained exactly");
      const restored = await f.move(await f.storage.loadProjectScene(past.head.id), 1);
      f.equal(restored.history.workflowState(), { ...locked, guides: [guide] }, "retained locked workflow can be restored");
    });
  });

  await scenario("scope is checked twice, including mask-only corruption and a change during shrink validation", async page => {
    await page.evaluate(async () => {
      const f = resizeFixture;
      const scene = await f.create("scope", f.size(10));
      const mask = new Set(["0,0,0", "7,0,0"]);
      const inside = { writeRange: { min: f.point(), max: f.point(7) }, writeMask: mask };
      const outside = { writeRange: { min: f.point(), max: f.point(8) }, writeMask: new Set(["0,0,0", "8,0,0"]) };
      const clip = f.size(8);
      await f.reject(f.resize(scene, clip, { readScope: () => outside }), "project_resize_scope");
      await f.reject(f.resize(scene, f.size(20), { readScope: () => ({ writeRange: null, writeMask: mask }) }), "project_resize_scope");
      let reads = 0;
      await f.reject(f.resize(scene, clip, { readScope: () => ++reads === 1 ? inside : outside,
        origin: f.operation("scope-changed") }), "project_resize_scope");
      f.equal(reads, 2, "scope checked again immediately before sending");
      f.check(!await f.db.projectCommitReceipt(scene.head.id, "scope-changed"), "live scope race cannot write");
      let verified = 0;
      await f.reject(f.resize(scene, clip, { verifyCurrent() {
        if (++verified === 2) throw Object.assign(new Error("Live context changed"), { code: "stale_guards" });
      } }), "stale_guards", /Live context changed/);
      f.equal(await f.db.projectHead(scene.head.id), scene.head, "stale live binding produces no write");
      const projection = f.projectSceneProjection(scene.history, scene.head);
      const query = projection.query;
      f.projectSceneProjection(scene.history, scene.head, projection, undefined, true);
      await f.reject(f.resize(scene, clip, { query }), "stale_guards");
      await f.resize(scene, clip, { readScope: () => inside });
      f.check(inside.writeMask === mask, "mask object remains intact");
      f.equal([...mask], ["0,0,0", "7,0,0"], "the holes have not widened");
    });
  });

  await scenario("growth uses a bounded read set and a guarded keyed no-op writes only the receipt", async (page, context) => {
    const { id, token, key } = await page.evaluate(async () => {
      const f = resizeFixture;
      for (const [id, flag] of [["legacy", undefined], ["fixed", false], ["expandable", true]]) {
        const options = flag === undefined ? {} : { expandable: flag };
        const history = new f.SceneHistory([f.block(399, 0, 0), f.block(0, 399, 100)]);
        history.apply([f.block(398, 0, 100)]);
        const scene = await f.create(id, f.size(400, 400, 200), history, options);
        const before = await f.rows(id);
        const end = f.track();
        const resized = await f.resize(scene, f.size(512, 512, 256));
        const calls = end();
        f.check(!calls.some(([store]) => ["projectBases", "projectEdits", "projectPayloads"].includes(store)), "growth never accesses full history or payloads");
        if (flag === undefined) f.check(!Object.hasOwn(resized.head.summary, "expandable"), "legacy absence preserved");
        else f.equal(resized.head.summary.expandable, flag, "explicit flag preserved");
        const reopened = await f.storage.loadProjectScene(id);
        f.equal(reopened.head, resized.head, "the flag and size survive a cold open");
        f.equal((await f.rows(id)).edits, before.edits, "growth preserves history rows");
      }
      const oversizedLegacy = await f.create("oversized-legacy", f.size(769));
      f.equal(oversizedLegacy.head.summary.size, f.size(769), "otherwise valid existing sizes can still open");
      await f.reject(f.resize(oversizedLegacy, f.size(769)), undefined, /size.width: integer/);
      await f.resize(oversizedLegacy, f.size(768));
      const id = "legacy";
      const scene = await f.storage.loadProjectScene(id);
      const saved = await f.rows(id);
      const opId = "same-size";
      const authority = { projectId: id, owner: "owner", windowId: "first", verify() {} };
      const key = await f.agentOperationKey(authority, opId);
      let envelope;
      const restore = f.intercept((bytes, commit) => { envelope = bytes; return commit(bytes); });
      const end = f.track();
      const unchanged = await f.resize(scene, f.size(512, 512, 256), { origin: f.operation(key, opId) });
      const calls = end();
      restore();
      f.check(unchanged.head === scene.head && unchanged.changed === false, "no-op retains original in-memory head");
      f.equal(await f.rows(id), saved, "no-op leaves project, base, edits and updated time untouched");
      f.equal(calls.filter(([, action]) => action === "add" || action === "put").map(([store]) => store), ["projectCommitReceipts"],
        "only a receipt row is written");
      const { mutation, expected, expectedWorkflow, writeOrigin, ...wire } = f.decodeProjectCommit(envelope);
      f.equal(mutation, { kind: "update", updated: mutation.updated, summary: { size: f.size(512, 512, 256) } }, "size-only v2 update");
      f.equal([expectedWorkflow, writeOrigin, expected], [null, "agent", f.projectHeadToken(scene.head)], "fresh no-op uses both guards");
      f.equal(Object.keys(wire).sort(), ["formatVersion", "opId", "projectId", "result"], "no side writes, patches or payloads");
      const receipt = await f.db.projectCommitReceipt(id, key);
      f.equal(receipt, unchanged.receipt, "durable no-op receipt");
      f.equal(receipt.requestDigest, await f.projectCommitDigest(envelope), "receipt binds exact prepared bytes");
      f.equal(receipt.before, receipt.after, "no-op generation and scene token unchanged");
      f.equal(receipt.result.operation.result, { projectId: id, name: id, revision: scene.head.generation, switched: false,
        history: { cursor: 1, length: 1 }, previousSize: scene.head.summary.size, size: scene.head.summary.size, changed: false },
        "keyed no-op reply is bound to current generation");
      return { id, token: receipt.after, key };
    });

    // Keep the same IndexedDB library across both a reload and a second window.
    await setup(page, url);
    const second = await context.newPage();
    await setup(second, url);
    assert.deepEqual(await page.evaluate(async id => {
      const head = await resizeFixture.db.projectHead(id);
      return [head.summary.size, Object.hasOwn(head.summary, "expandable")];
    }, id), [{ width: 512, height: 512, length: 256 }, false]);
    assert.deepEqual(await second.evaluate(async ({ id, key }) => {
      const f = resizeFixture;
      const same = await f.readEditReceipt({ projectId: id, owner: "owner", windowId: "second", verify() {} }, { opId: "same-size" });
      const other = await f.readEditReceipt({ projectId: id, owner: "another", windowId: "second", verify() {} }, { opId: "same-size" });
      return [same.status, same.before, same.after, other.status, (await f.db.projectCommitReceipt(id, key)).after];
    }, { id, key }), ["committed", token.generation, token.generation, "unknown", token]);
  });

  await scenario("a run opening during CAS and a metadata-only generation change both defeat stale guards", async page => {
    await page.evaluate(async () => {
      const f = resizeFixture;
      for (const [key, target] of [["raced-ui", f.size(11)], ["raced-agent-noop", f.size(10)]]) {
        const scene = await f.create(key, f.size(10));
        let submitted;
        const restore = f.intercept(async (bytes, commit) => {
          submitted = f.decodeProjectCommit(bytes);
          await f.seedRun(scene.head, commit);
          return commit(bytes);
        });
        const options = key === "raced-ui" ? {} : { origin: f.operation(key) };
        await f.reject(f.resize(scene, target, options), "stale_guards");
        restore();
        f.equal(submitted.expectedWorkflow, null, "CAS explicitly requires a free slot");
        f.equal(await f.db.projectHead(scene.head.id), scene.head, "run creation left the head unchanged and CAS wrote nothing");
        f.check(!await f.db.projectCommitReceipt(scene.head.id, submitted.opId), "CAS conflict leaves no resize receipt");
        f.check(await f.db.get("workflowRuns", scene.head.id), "racing run survives");
      }

      const scene = await f.create("metadata-race", f.size(10));
      let winner, attempted = 0;
      const restore = f.intercept(async (bytes, commit) => {
        attempted++;
        const write = f.decodeProjectCommit(bytes);
        const update = { ...write, opId: "metadata", mutation: { kind: "update", updated: 40, summary: { expandable: true } } };
        const result = await commit(JSON.stringify(update));
        f.equal(result.status, "committed", "metadata-only update wins first");
        winner = result.receipt.after;
        return commit(bytes);
      });
      await f.reject(f.resize(scene, f.size(11)), "stale_guards");
      restore();
      await f.reject(f.resize(scene, f.size(11)), "stale_guards");
      const head = await f.db.projectHead(scene.head.id);
      f.equal(winner, { ...f.projectHeadToken(scene.head), generation: scene.head.generation + 1 }, "only metadata generation changed");
      f.equal(head.summary.size, f.size(10), "no resize rebase across metadata");
      f.equal(attempted, 1, "CAS conflict did not submit against a new generation");
    });
  });

  await scenario("exact receipt recovery survives lost responses, forged responses, and a superseding commit", async page => {
    await page.evaluate(async () => {
      const f = resizeFixture;
      const scene = await f.create("lost", f.size(10));
      const attempts = [];
      const restore = f.intercept(async (bytes, commit) => {
        attempts.push(bytes);
        await commit(bytes);
        throw new Error("Lost the response after IndexedDB completed");
      });
      const result = await f.resize(scene, f.size(11), { origin: f.operation("lost-response") });
      restore();
      f.equal(attempts, [attempts[0], attempts[0]], "both guarded attempts send identical bytes");
      f.equal(result.head.generation, scene.head.generation + 1, "response losses recover exactly one write");
      f.equal(result.receipt, await f.db.projectCommitReceipt(scene.head.id, "lost-response"), "stored receipt establishes success");

      let latest = await f.storage.loadProjectScene(scene.head.id);
      const tamper = f.intercept(async (bytes, commit) => {
        const truth = await commit(bytes);
        return { ...truth, receipt: { ...truth.receipt, after: { ...truth.receipt.after, revision: 12 }, requestDigest: "bogus" } };
      });
      const checked = await f.resize(latest, f.size(12));
      tamper();
      f.equal(checked.receipt.after.revision, latest.head.revision, "an invalid response cannot bypass the durable receipt check");

      latest = await f.storage.loadProjectScene(scene.head.id);
      const supersede = f.intercept(async (bytes, commit) => {
        const result = await commit(bytes);
        if (result.status !== "committed") return result;
        const followUp = f.decodeProjectCommit(bytes);
        const later = { ...followUp, opId: "winner", expected: result.receipt.after,
          mutation: { kind: "update", updated: 98, summary: { size: f.size(14) } } };
        f.equal((await commit(JSON.stringify(later))).status, "committed", "a newer resize wins before retry");
        throw new Error("Lost original response after the newer write");
      });
      const older = await f.resize(latest, f.size(13));
      supersede();
      f.equal(older.status, "superseded", "a recovered old receipt is a result, not a head to publish");
      f.check(!Object.hasOwn(older, "head"), "superseded evidence cannot be adopted");
      f.equal(older.size, f.size(13), "original result retained");
      f.equal((await f.db.projectHead(scene.head.id)).summary.size, f.size(14), "storage remains on the winner");

      latest = await f.storage.loadProjectScene(scene.head.id);
      const lostBeforeCommit = f.intercept(async () => { throw new Error("No commit response"); });
      await f.reject(f.resize(latest, f.size(15), { origin: f.operation("unknown") }), "result_unknown", /identical arguments and opId/);
      lostBeforeCommit();
      f.check(!await f.db.projectCommitReceipt(scene.head.id, "unknown"), "missing receipt cannot be guessed");
      f.equal(await f.db.projectHead(scene.head.id), latest.head, "unknown outcome leaves saved head intact");
    });
  });

  await scenario("an intervening run cannot erase an exact receipt, and different bytes require logical replay", async page => {
    await page.evaluate(async () => {
      const f = resizeFixture;
      const scene = await f.create("lost-with-run", f.size(10));
      let attempts = 0;
      const afterRun = f.intercept(async (bytes, commit) => {
        attempts++;
        const reply = await commit(bytes);
        if (attempts !== 1) {
          f.equal(reply.status, "conflict", "run prevents the guarded resend");
          return reply;
        }
        const nextHead = await f.db.projectHead(scene.head.id);
        await f.seedRun(nextHead, commit);
        throw new Error("Dropped committed response");
      });
      const result = await f.resize(scene, f.size(11), { origin: f.operation("lost-with-run") });
      afterRun();
      f.equal(result.receipt.after, f.projectHeadToken(await f.db.projectHead(scene.head.id)), "exact receipt remains authoritative");
      f.equal(attempts, 2, "recovery uses one resend and a receipt read");
      f.check(await f.db.get("workflowRuns", scene.head.id), "intervening run survives recovery");

      const duplicate = await f.create("duplicate", f.size(10));
      const before = await f.rows(duplicate.head.id);
      const differentBytes = f.intercept(async (bytes, commit) => {
        const request = f.decodeProjectCommit(bytes);
        request.mutation.updated -= 1;
        const winner = await commit(JSON.stringify(request));
        f.equal(winner.status, "committed", "same logical key won with a different timestamp");
        return commit(bytes);
      });
      await f.reject(f.resize(duplicate, f.size(11), { origin: f.operation("competing") }), "op_id_conflict");
      differentBytes();
      const after = await f.rows(duplicate.head.id);
      f.equal(after.edits, before.edits, "competing attempt created no edits");
      f.equal(after.head.generation, duplicate.head.generation + 1, "only the winning delivery advanced generation");
      const receipt = await f.db.projectCommitReceipt(duplicate.head.id, "competing");
      f.equal(receipt.result.operation.digest, "logical-competing", "logical replay can recover the winner's original result");
      f.equal(receipt.result.operation.result.revision, after.head.generation, "receipt reports the winning generation");
    });
  });

  await scenario("Agent creation keeps optional sizes, activation, and the omitted-size digest", async page => {
    await page.evaluate(async () => {
      const f = resizeFixture;
      const { runProjectTool } = await import("/src/agentProjects.ts");
      const scene = await f.create("creation-origin", f.size(10));
      let active = scene;
      const host = { current: () => ({ projectId: active.head.id, revision: active.head.generation, contextRevision: 3, projectScene: active }),
        activeProject: () => active, activate: async id => active = await f.storage.loadProjectScene(id) };
      const args = { name: "Default project", opId: "default", expectedProjectId: scene.head.id,
        expectedRevision: scene.head.generation, expectedContextRevision: 3 };
      const created = await runProjectTool("project.create", args, host);
      const saved = await f.db.projectCreationReceipt(args.opId);
      const originalDigest = await f.projectCommitDigest(JSON.stringify([args.name, args.expectedProjectId, args.expectedRevision, args.expectedContextRevision]));
      f.equal(saved.requestDigest, originalDigest, "omitted size keeps the original digest tuple");
      f.equal([created.status, created.switched, created.projectId], ["active", true, active.head.id], "creation activates the new project");
      f.equal(active.head.summary.size, f.size(19, 12, 17), "default create dimensions");
      f.equal(active.head.summary.expandable, true, "default Agent create stays expandable");
      const replay = await runProjectTool("project.create", args, host);
      f.equal(replay.projectId, created.projectId, "original create receipt replays after activation");
      const custom = { ...args, name: "Custom project", opId: "custom", expectedProjectId: active.head.id, size: f.size(21, 4, 5) };
      await runProjectTool("project.create", custom, host);
      f.equal(active.head.summary.size, custom.size, "explicit create dimensions use the shared parser");
      const projectBeforeFailure = active.head.id;
      await f.reject(runProjectTool("project.create", { ...custom, opId: "bad-size", size: f.size(512, 512, 257) }, host),
        "invalid_project_size", /67108864 cell limit/);
      f.equal(active.head.id, projectBeforeFailure, "invalid create leaves the active project alone");
      f.check(!await f.db.projectCreationReceipt("bad-size"), "invalid create saves no receipt");
    });
  });

  await scenario("Studio creates expandable blanks and fallback while the cabin stays fixed", async page => {
    await page.route("https://**/*", route => route.abort());
    await page.goto(base);
    await saved(page);
    const readActive = () => page.evaluate(async () => {
      const { loadProjectScene } = await import("/src/storage.ts");
      const { head, history } = await loadProjectScene(localStorage.getItem("voxel:last-project"));
      return { id: head.id, summary: head.summary, generation: head.generation, blocks: history.blockCount };
    });
    const cabin = await readActive();
    assert.equal(cabin.id, "starter");
    assert.ok(cabin.blocks > 0);
    assert.equal(Object.hasOwn(cabin.summary, "expandable"), false);
    await applyDimensions(page, 20, 12, 17);
    assert.equal(Object.hasOwn((await readActive()).summary, "expandable"), false);

    const library = page.getByRole("dialog", { name: "本机工程" });
    await button(page, "工程库").click();
    await library.getByRole("button", { name: "新建工程", exact: true }).click();
    const create = page.getByRole("dialog", { name: "新建工程" });
    await create.getByRole("textbox", { name: "名称" }).fill("Expandable blank");
    assert.equal(await create.locator("input").count(), 1);
    await create.getByRole("button", { name: "创建工程" }).click();
    await expect(create).toBeHidden();
    await saved(page);
    const blank = await readActive();
    assert.notEqual(blank.id, cabin.id);
    assert.equal(blank.blocks, 0);
    assert.equal(blank.generation, 1);
    assert.equal(blank.summary.expandable, true);
    assert.deepEqual(blank.summary.size, { width: 19, height: 12, length: 17 });

    // Drive the existing construction planner and IndexedDB commit with the UI-created project.
    await setup(page, url);
    await page.evaluate(async ({ blank, cabin }) => {
      const f = resizeFixture;
      const construct = async id => {
        const scene = await f.storage.loadProjectScene(id);
        const { generation, summary } = scene.head;
        const context = { projectId: id, projectScene: scene, scene: scene.history, generation, windowSessionId: "construction",
          selectionRevision: 0, selection: null, expandable: summary.expandable, projectBounds: f.buildProjectBounds(summary.size) };
        const input = { expectedProjectId: id, expectedRevision: generation, expectedContextRevision: 0,
          operationId: "outside", windowSessionId: "construction", label: "Extend foundation",
          operations: [{ type: "fill", from: f.point(19), to: f.point(21), block: "minecraft:stone" }] };
        return { scene, context, input };
      };
      const { scene, context, input } = await construct(blank.id);
      const preview = f.planBuildOperations(context, input);
      f.equal(preview.changes.length, 3, "real construction crosses the default X boundary");
      f.equal(await f.db.projectHead(blank.id), scene.head, "preview leaves dimensions and revision alone");
      await f.storage.commitAgentBuildOperations(context, input);
      const grown = await f.storage.loadProjectScene(blank.id);
      f.equal(grown.head.summary.size, f.size(22, 12, 17), "construction expands the new blank only on commit");
      f.equal(grown.history.blockAt(f.point(21))?.state, "minecraft:stone", "out-of-bounds operation persisted");

      const fixed = await construct(cabin.id);
      await f.reject(f.storage.commitAgentBuildOperations(fixed.context, fixed.input), "position_outside_project");
      f.equal(await f.db.projectHead(cabin.id), fixed.scene.head, "cabin dimensions and flag survive rejection");
    }, { blank, cabin });
    await page.goto(base);
    await saved(page);
    await applyDimensions(page, 23, 12, 17);
    await button(page, "工程库").click();
    await library.getByRole("button", { name: "归档 云杉小屋" }).click();
    await expect(library.getByRole("button", { name: "归档 云杉小屋" })).toHaveCount(0);
    await library.getByRole("button", { name: "归档 Expandable blank" }).click();
    await expect(library.getByRole("button", { name: /未命名建筑.*当前工程/ })).toBeVisible();
    await saved(page);
    const fallback = await readActive();
    assert.notEqual(fallback.id, blank.id);
    assert.equal(fallback.summary.expandable, true);
    assert.deepEqual(fallback.summary.size, blank.summary.size);
    assert.equal(fallback.generation, 1);
    assert.equal(fallback.blocks, 0);
    await button(page, "关闭").click();
    await applyDimensions(page, 5, 4, 3);
    assert.equal((await readActive()).summary.expandable, true);
  });

  await scenario("resize form labels, keyboard, numeric limits and narrow layout preserve a same-ID save", async page => {
    await seedStudio(page, base, "resize-form");
    await page.setViewportSize({ width: 360, height: 780 });
    const form = await openResize(page);
    const width = form.getByRole("textbox", { name: "宽 X" });
    await expect(width).toBeFocused();
    await expect(width).toHaveValue("8");
    await expect(form.getByRole("textbox", { name: "高 Y" })).toHaveValue("6");
    await expect(form.getByRole("textbox", { name: "长 Z" })).toHaveValue("7");
    await expect(form.getByText("8 × 6 × 7 · 336 格")).toBeVisible();
    await expect(button(page, "应用尺寸")).toBeDisabled();
    const placement = await form.locator(".resize-fields").evaluate(grid => ({
      overflow: grid.scrollWidth > grid.clientWidth,
      rows: Array.from(grid.querySelectorAll("input"), input => input.getBoundingClientRect().top),
    }));
    assert.equal(placement.overflow, false);
    assert.ok(placement.rows[0] < placement.rows[1] && placement.rows[1] < placement.rows[2]);
    await width.fill("17");
    await page.keyboard.press("Escape");
    await expect(form).toBeHidden();
    await expect(button(page, "工程库")).toBeFocused();
    await openResize(page);
    await expect(width).toHaveValue("8");
    for (const input of ["", "0", "-1", "2.5", "12abc", "1e2", "769", "9999999999999999999999999"]) {
      await width.fill(input);
      await expect(width).toHaveAttribute("aria-invalid", "true");
      await expect(button(page, "应用尺寸")).toBeDisabled();
      await expect(form.getByRole("alert")).toContainText("1–768 的整数");
    }
    await setDimensions(form, 512, 512, 257);
    await expect(form.getByRole("alert")).toContainText("67,108,864");
    await expect(form.getByText("67,371,008 格", { exact: true })).toBeVisible();
    await expect(button(page, "应用尺寸")).toBeDisabled();
    await setDimensions(form, 512, 512, 256);
    await expect(button(page, "应用尺寸")).toBeEnabled();
    await setDimensions(form, 10, 7, 9);
    await expect(form.getByText("630 格", { exact: true })).toBeVisible();
    await page.evaluate(() => {
      const p = resizeApp;
      p.before = { ...p.live.handle.observeResize(), handle: p.live.handle, relay: p.live.relay };
    });
    await form.getByRole("textbox", { name: "长 Z" }).press("Enter");
    await expect(form).toBeHidden();
    await expect(button(page, "工程库")).toBeFocused();
    await expect(page.getByText("工程尺寸已调整为 10 × 7 × 9。")).toBeVisible();
    await saved(page);
    await expect(page.locator(".app-footer")).toContainText("建筑尺寸 10 × 7 × 9");
    assert.deepEqual(await page.evaluate(() => {
      const { live, before } = resizeApp;
      const { writer } = live.handle.observeResize();
      const liveBuild = live.readBuild();
      return [live.handle === before.handle, live.relay === before.relay, writer === before.writer, liveBuild.projectId,
        liveBuild.revision - before.readable.generation, writer.history.latestVersion, writer.head.revision];
    }), [true, true, true, "resize-form", 1, 0, 0]);
    await page.reload();
    await saved(page);
    await expect(page.locator(".app-footer")).toContainText("建筑尺寸 10 × 7 × 9");
  });

  await scenario("source-backed import and retained history errors keep the draft open for correction", async page => {
    const bytes = await page.evaluate(async () => {
      const f = resizeFixture;
      return Array.from(await f.encodeSchematic(f.createSchematic(f.size(6, 4, 5)), [f.block(0)]));
    });
    await seedStudio(page, base, "before-source");
    await page.getByLabel("选择蓝图或工程包", { exact: true }).setInputFiles({
      name: "Resize source.schem", mimeType: "application/octet-stream", buffer: Buffer.from(bytes),
    });
    await button(page, "作为新工程打开").click();
    await saved(page);
    const original = await page.evaluate(() => resizeApp.live.handle.readProject().id);
    await applyDimensions(page, 9, 5, 6);
    const form = await openResize(page);
    await expect(form.getByText("原始蓝图最小尺寸")).toBeVisible();
    await expect(form.getByText("6 × 4 × 5", { exact: true })).toBeVisible();
    await setDimensions(form, 5, 4, 5);
    await button(page, "应用尺寸").click();
    await expect(form.getByRole("alert")).toContainText("至少需要 6 × 4 × 5");
    await expect(form.getByRole("textbox", { name: "宽 X" })).toHaveValue("5");
    await setDimensions(form, 6, 4, 5);
    await button(page, "应用尺寸").click();
    await expect(form).toBeHidden();
    assert.deepEqual(await page.evaluate(() => {
      const { id, size, document, expandable } = resizeApp.live.handle.readProject();
      return [id, size, document.size, expandable ?? null];
    }), [original, { width: 6, height: 4, length: 5 }, { width: 6, height: 4, length: 5 }, null]);
  });

  await scenario("delayed CAS and suspended render keep the old reader blocked until the same writer publishes", async page => {
    await seedStudio(page, base, "resize-barrier");
    const form = await openResize(page);
    await setDimensions(form, 10, 7, 9);
    const generation = await page.evaluate(async () => {
      const p = resizeApp;
      const { handle, readBuild, relay } = p.live;
      p.before = { ...handle.observeResize(), handle, relay, binding: handle.bindWriter(), readBuild, build: readBuild() };
      p.holdPublication(p.before.build.revision + 1);
      await p.holdCommit("after");
      return p.before.build.revision;
    });
    await button(page, "应用尺寸").click();
    await page.waitForFunction(() => resizeApp.durable?.status === "committed");
    await expect(form.locator("form")).toHaveAttribute("aria-busy", "true");
    await expect(button(page, "关闭")).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(form).toBeVisible();
    assert.deepEqual(await page.evaluate(() => {
      const p = resizeApp;
      return [p.durable.receipt.after.generation, p.before.handle.observeResize().writer.head.generation,
        p.before.readBuild(true).revision];
    }), [generation + 1, generation, generation]);
    await page.evaluate(() => {
      const p = resizeApp;
      p.readReached = false;
      p.before.handle.awaitReadable({ ...p.before.writer.head, generation: p.before.build.revision + 1 }).then(() => {
        p.readReached = true;
        p.firstRead = p.live.readBuild(true);
      });
      p.releaseCommit();
    });
    await page.waitForFunction(() => resizeApp.publicationHeld);
    assert.deepEqual(await page.evaluate(() => {
      const p = resizeApp;
      const observed = p.before.handle.observeResize();
      let blocked;
      try { p.before.readBuild(true); } catch (error) { blocked = error.message; }
      return [observed.writer === p.before.writer, p.before.binding.isCurrent(), observed.writer.head.generation,
        observed.readable.generation, p.before.build.query.token.confirmedGeneration, p.readReached, blocked];
    }), [true, true, generation + 1, generation, generation, false, "工程已更新，请重新读取。"]);
    await page.evaluate(() => resizeApp.releasePublication());
    await expect(form).toBeHidden();
    await saved(page);
    assert.deepEqual(await page.evaluate(() => {
      const p = resizeApp;
      return [p.live.handle === p.before.handle, p.live.relay === p.before.relay, p.live.handle.observeResize().writer === p.before.writer,
        p.firstRead.revision, p.firstRead.query.token.confirmedGeneration, p.firstRead.size, p.firstRead.projectBounds.max];
    }), [true, true, true, generation + 1, generation + 1, { width: 10, height: 7, length: 9 }, { x: 9, y: 6, z: 8 }]);
  });

  await scenario("plan grid and picking use the new edge and a prepared edit cannot cross generations", async page => {
    await seedStudio(page, base, "resize-plan", { expandable: true });
    await button(page, "分层视图").click();
    const canvas = page.locator(".canvas-area .plan-canvas");
    const oldPlan = await canvas.elementHandle();
    await page.evaluate(async () => {
      const operation = { type: "fill", from: { x: 0, y: 0, z: 0 }, to: { x: 0, y: 0, z: 0 }, block: "minecraft:stone" };
      resizeApp.oldCandidate = await resizeApp.candidate("pre-resize", { kind: "operations", label: "Preview before resize", operations: [operation] });
    });
    await applyDimensions(page, 12, 7, 9);
    assert.equal(await oldPlan.evaluate(element => element.isConnected), false);
    await expect(page.getByRole("spinbutton", { name: "建筑层坐标" })).toHaveAttribute("max", "6");
    await page.getByRole("spinbutton", { name: "建筑层坐标" }).fill("6");
    await button(page, "放置").click();
    await canvas.click({ position: await planCell(page, 12, 9, 11, 8) });
    await saved(page);
    const state = await page.evaluate(async () => {
      const { loadProjectScene } = await import("/src/storage.ts");
      const { head, history } = await loadProjectScene("resize-plan");
      return [head.generation, history.blockCount, history.blockAt({ x: 11, y: 6, z: 8 })?.state];
    });
    assert.deepEqual(state.slice(0, 2), [3, 1]);
    assert.match(state[2], /^minecraft:/);
    await canvas.click({ position: await planCell(page, 12, 9, 12, 8) });
    await page.evaluate(() => resizeApp.live.editor.actions.setCell({ x: 12, z: 8 }, "place", 6));
    await saved(page);
    assert.equal(await page.evaluate(() => resizeApp.live.readBuild().revision), 3);
    await openResize(page);
    await button(page, "取消").focus();
    await page.keyboard.press("Control+z");
    await page.keyboard.press("Meta+z");
    await button(page, "取消").click();
    assert.equal(await page.evaluate(() => resizeApp.live.readBuild().query.blockCount), 1);
    assert.equal(await page.evaluate(async () => {
      const { commitEdit } = await import("/src/agentEditCandidates.ts");
      const { host, previewId } = resizeApp.oldCandidate;
      try { await commitEdit(host, { previewId, opId: "stale-after-resize" }); } catch (error) { return error.code; }
    }), "stale_guards");
    await button(page, "撤销").click();
    await saved(page);
    await expect(page.locator(".app-footer")).toContainText("建筑尺寸 12 × 7 × 9");
    assert.equal(await page.evaluate(() => resizeApp.live.readBuild().query.blockCount), 0);
    await button(page, "重做").click();
    await saved(page);
    assert.equal(await page.evaluate(() => resizeApp.live.readBuild().query.blockCount), 1);
  });

  await scenario("3D refit clears clipped selection, mask, cut and camera across plan and detached capture", async page => {
    await seedStudio(page, base, "resize-viewport");
    await page.waitForFunction(() => resizeApp.viewport?.renderer);
    await button(page, "自由视角").click();
    await button(page, "工程库").click();
    await expect(button(page, resizeName)).toBeDisabled();
    await button(page, "关闭").click();
    await button(page, "退出自由视角").click();
    await page.evaluate(async () => {
      const p = resizeApp;
      p.firstViewport = p.viewport;
      const { editor } = p.live;
      const outside = { min: { x: 0, y: 0, z: 0 }, max: { x: 7, y: 5, z: 6 } };
      editor.actions.changeLayer(5);
      editor.actions.applyViewportSelection({ kind: "blocks", positions: [outside.min, outside.max] });
      editor.actions.setClip(true);
      editor.actions.setCut(outside);
      editor.agent.setStructureView({ maxLayer: 5, focus: outside, lighting: "studio", grid: true, showPreview: true });
      editor.agent.setAgentViewCommand({ id: "obsolete-camera", focus: outside, pose: { position: { x: 100, y: 100, z: 100 }, target: outside.max } });
      const { saveAsset } = await import("/src/storage.ts");
      const mutation = p.live.handle.beginAssetMutation();
      try {
        const result = await saveAsset({ projectId: "resize-viewport", title: "Single stone", expectedGeneration: p.live.readBuild(true).revision,
          size: { width: 1, height: 1, length: 1 }, blocks: [{ x: 0, y: 0, z: 0, state: "minecraft:stone" }] });
        await mutation.changed("resize-viewport", result.generation);
      } finally { mutation.release(); }
    });
    await expect(page.getByText("Y 0–5 · 已标记 2 格")).toBeVisible();
    await expect(button(page, "切片")).toHaveAttribute("aria-pressed", "true");
    await page.evaluate(() => { resizeApp.stale = resizeApp.live.editor.actions; });
    await applyDimensions(page, 4, 3, 4);
    await expect(button(page, "切片")).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByRole("region", { name: "三轴剖切" })).toHaveCount(0);
    await expect(page.getByText("建筑选区", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /填充/ })).toHaveCount(0);
    assert.deepEqual(await page.evaluate(() => {
      const p = resizeApp;
      const { editor, readBuild } = p.live;
      const build = readBuild();
      const pose = p.viewport.renderer.cameraPose();
      const grid = p.viewport.renderer.grid.geometry.getAttribute("position");
      return [p.viewport.renderer === p.firstViewport.renderer, p.viewport.resetKey !== p.firstViewport.resetKey,
        p.viewport.size, p.latestFit === p.viewport.resetKey, pose.target.x, grid.count, grid.getX(grid.count - 1),
        editor.view.layer, editor.view.structureView.maxLayer,
        editor.view.structureView.lighting, editor.view.structureView.grid, editor.view.structureView.showPreview,
        editor.view.structureView.focus ?? null, editor.viewport.agentViewCommand ?? null,
        build.canvasRange, build.canvasMask ?? null, build.view.section];
    }), [true, true, { width: 4, height: 3, length: 4 }, true, 2, 20, 4, 2, 2, "studio", true, true, null, null, null, null, null]);
    const before = await page.evaluate(() => resizeApp.live.readBuild().revision);
    await page.evaluate(() => {
      resizeApp.stale.fillArea();
      resizeApp.stale.namePart(new Event("submit"));
    });
    await button(page, "素材库").click();
    await page.getByRole("button", { name: /Single stone/ }).click();
    await expect(button(page, "放置此版本")).toBeDisabled();
    await button(page, "放置此版本").evaluate(button => button.click());
    await button(page, "关闭").click();
    assert.equal(await page.evaluate(() => resizeApp.live.readBuild().revision), before);
    await button(page, "分层视图").click();
    await expect(page.getByRole("spinbutton", { name: "建筑层坐标" })).toHaveValue("2");
    const capture = () => page.evaluate(async () => {
      const { handle, tools, readBuild, editor } = resizeApp.live;
      const image = await tools.runProjectTool(handle.id, "scene_viewport", { expectedRevision: readBuild().revision }, () => {});
      return { key: editor.viewport.agentViewportMemory.current?.key, panel: image.view.panel,
        target: image.pose.target, data: image.image.data.length };
    });
    const oldCapture = await capture();
    assert.equal(oldCapture.panel, "plan");
    assert.ok(oldCapture.data > 100);
    await applyDimensions(page, 8, 6, 7);
    await applyDimensions(page, 4, 3, 4);
    assert.equal(await page.evaluate(() => resizeApp.live.editor.viewport.agentViewportMemory.current), null);
    const newCapture = await capture();
    assert.equal(newCapture.key, oldCapture.key);
    assert.ok(newCapture.data > 100);
    await button(page, "三维视图").click();
    await page.waitForFunction(key => resizeApp.viewport?.resetKey === key && resizeApp.live.editor.view.mode === "3d", newCapture.key);
    assert.ok(await page.evaluate(() => resizeApp.viewport.remembered));
    const inViewport = await capture();
    assert.equal(inViewport.panel, "3d");
    assert.ok(inViewport.data > 100);
  });

  await scenario("two windows publish size and history preview and suspend a clipped private lock until explicit action", async (page, context) => {
    await seedStudio(page, base, "resize-windows");
    const second = await context.newPage();
    await bootStudio(second, base);
    await second.evaluate(() => {
      const p = resizeApp;
      p.original = p.live.handle;
      p.writer = p.live.handle.observeResize().writer;
      p.live.editor.actions.changeLayer(5);
      p.live.editor.actions.applyViewportSelection({ kind: "blocks", positions: [{ x: 0, y: 0, z: 0 }, { x: 7, y: 5, z: 6 }] });
    });
    await button(second, "锁定选区为写入范围").click();
    await button(second, "将选区设为参考").click();
    const guards = await second.evaluate(() => {
      const current = resizeApp.live.readBuild();
      return [current.contextRevision, current.selectionRevision];
    });
    await second.getByRole("textbox", { name: "给 Agent 的协作请求" }).fill("尚未发送的协作说明");
    await button(second, "工程历史").click();
    const history = second.getByRole("spinbutton", { name: "历史预览层 Y" });
    await history.fill("5");
    await expect(history).toHaveValue("5");
    const oldHistory = await history.elementHandle();
    await applyDimensions(page, 4, 3, 4);
    await expect(history).toHaveAttribute("max", "2");
    await expect(history).toHaveValue("2");
    assert.equal(await oldHistory.evaluate(element => element.isConnected), false);
    await button(second, "关闭").click();
    await expect(second.getByText(suspendedLock, { exact: true })).toBeVisible();
    await expect(second.getByRole("textbox", { name: "给 Agent 的协作请求" })).toHaveValue("尚未发送的协作说明");
    assert.deepEqual(await second.evaluate(() => {
      const p = resizeApp;
      const { handle, readBuild } = p.live;
      const build = readBuild();
      const edit = p.live.tools.read(handle.id);
      return [handle === p.original, handle.observeResize().writer === p.writer, build.revision, build.reference, build.canvasRange,
        build.contextRevision, build.selectionRevision, build.writeRange.max, build.writeMask.size, edit.writeMask.size];
    }), [true, true, 2, null, null, guards[0] + 1, guards[1] + 1, { x: 7, y: 5, z: 6 }, 0, 0]);
    const attempt = (opId, kind) => second.evaluate(async ({ opId, kind }) => {
      const p = resizeApp;
      const target = { x: 0, y: 0, z: 0 };
      const edit = kind === "cells" ? { kind, edits: [{ position: target, state: "minecraft:stone" }] }
        : { kind, label: "Attempt to paint the origin", operations: [{ type: "fill", from: target, to: target, block: "minecraft:stone" }] };
      try {
        const { host, previewId } = await p.candidate(opId, edit);
        await p.live.tools.commitCandidate(p.live.handle.id, host, { previewId, opId: opId + "-commit" });
        return "committed";
      } catch (error) { return error.code ?? error.message; }
    }, { opId, kind });
    await second.evaluate(() => resizeApp.live.editor.actions.setCell({ x: 0, z: 0 }, "inspect", 0));
    assert.equal(await attempt("blocked-operations", "operations"), "position_outside_selection");
    assert.equal(await attempt("blocked-cells", "cells"), "range-outside-write-scope");
    assert.equal(await second.evaluate(() => resizeApp.live.readBuild().query.blockCount), 0);
    await applyDimensions(page, 8, 6, 7);
    await expect(second.locator(".app-footer")).toContainText("建筑尺寸 8 × 6 × 7");
    await expect(second.getByText(suspendedLock, { exact: true })).toBeVisible();
    assert.equal(await attempt("blocked-after-grow", "operations"), "position_outside_selection");
    await button(second, "锁定选区为写入范围").click();
    await expect(second.getByText(suspendedLock, { exact: true })).toHaveCount(0);
    assert.equal(await attempt("allowed-after-reselect", "operations"), "committed");
    await second.evaluate(() => resizeApp.live.editor.actions.applyViewportSelection({
      kind: "blocks", positions: [{ x: 0, y: 0, z: 0 }, { x: 7, y: 0, z: 0 }],
    }));
    await button(second, "锁定选区为写入范围").click();
    await expect(page.locator(".app-footer")).toContainText("1 方块");
    await applyDimensions(page, 7, 6, 7);
    await expect(second.getByText(suspendedLock, { exact: true })).toBeVisible();
    await button(second, "解除写入限制").click();
    await expect(second.getByText(suspendedLock, { exact: true })).toHaveCount(0);
    assert.equal(await second.evaluate(() => resizeApp.live.readBuild().writeRange), null);
    await second.reload();
    await saved(second);
    await expect(second.locator(".app-footer")).toContainText("建筑尺寸 7 × 6 × 7");
    assert.equal(await second.evaluate(() => resizeApp.live.handle.readProject().history.query.blockCount), 1);
  });

  await scenario("a clipped local lock rejects resize and growth retains mask holes and a contained selection", async page => {
    await seedStudio(page, base, "resize-valid-mask");
    await page.evaluate(() => resizeApp.live.editor.actions.applyViewportSelection({
      kind: "blocks", positions: [{ x: 0, y: 0, z: 0 }, { x: 3, y: 0, z: 0 }],
    }));
    await button(page, "锁定选区为写入范围").click();
    await page.evaluate(() => { resizeApp.lock = resizeApp.live.readBuild().writeMask; });
    const form = await openResize(page);
    await setDimensions(form, 3, 4, 4);
    await button(page, "应用尺寸").click();
    await expect(form.getByRole("alert")).toContainText("写入范围超出目标尺寸");
    await setDimensions(form, 9, 7, 8);
    await button(page, "应用尺寸").click();
    await expect(form).toBeHidden();
    assert.deepEqual(await page.evaluate(() => {
      const build = resizeApp.live.readBuild();
      return [build.writeMask === resizeApp.lock, [...build.writeMask], [...build.canvasMask], build.canvasRange.max];
    }), [true, ["0,0,0", "3,0,0"], ["0,0,0", "3,0,0"], { x: 3, y: 0, z: 0 }]);
  });

  await scenario("a clipped end layer clears the plan area and disables a pending name before fill can use it", async (page, context) => {
    await seedStudio(page, base, "resize-area");
    const second = await context.newPage();
    await bootStudio(second, base);
    await button(second, "分层视图").click();
    await button(second, "框选").click();
    const canvas = second.locator(".canvas-area .plan-canvas");
    async function selectArea(width, length) {
      const canvasBox = await canvas.boundingBox();
      const first = await planCell(second, width, length, 0, 0);
      const last = await planCell(second, width, length, 1, 1);
      await second.mouse.move(canvasBox.x + first.x, canvasBox.y + first.y);
      await second.mouse.down();
      await second.mouse.move(canvasBox.x + last.x, canvasBox.y + last.y);
      await second.mouse.up();
    }
    await selectArea(8, 7);
    await second.getByRole("spinbutton", { name: "选区结束层" }).fill("5");
    await button(second, "命名部件").click();
    const name = second.getByRole("dialog", { name: "命名部件" });
    await name.getByRole("textbox", { name: "名称" }).fill("Old area");
    await expect(name.getByRole("button", { name: "保存", exact: true })).toBeEnabled();
    await second.evaluate(() => { resizeApp.oldArea = resizeApp.live.editor.actions; });
    await applyDimensions(page, 4, 3, 4);
    await expect(name.getByRole("alert")).toHaveText("选区已清除，请重新选择。");
    const submit = name.getByRole("button", { name: "保存", exact: true });
    await expect(submit).toBeDisabled();
    await submit.evaluate(control => control.click());
    await second.evaluate(() => {
      resizeApp.oldArea.fillArea();
      resizeApp.oldArea.namePart(new Event("submit"));
    });
    await button(second, "取消").click();
    await expect(second.getByRole("spinbutton", { name: "选区结束层" })).toHaveCount(0);
    assert.equal(await second.evaluate(() => resizeApp.live.readBuild().query.blockCount), 0);
    await selectArea(4, 4);
    await second.getByRole("button", { name: /用.*填充/ }).click();
    await saved(second);
    assert.deepEqual(await second.evaluate(() => {
      const build = resizeApp.live.readBuild();
      return [build.query.blockCount, build.parts.length, build.revision];
    }), [4, 0, 3]);
  });

  await scenario("pending out-of-bounds drafts enter conflict rather than rebasing onto a passive shrink", async (page, context) => {
    await seedStudio(page, base, "resize-draft-winner");
    const second = await context.newPage();
    await bootStudio(second, base);
    await second.evaluate(async () => {
      await resizeApp.holdCommit("before");
      resizeApp.live.editor.actions.setCell({ x: 7, z: 6 }, "place", 5);
    });
    await second.waitForFunction(() => resizeApp.atCommit);
    await button(second, "工程库").click();
    await expect(button(second, resizeName)).toBeDisabled();
    await button(second, "关闭").click();
    await applyDimensions(page, 4, 3, 4);
    await expect(second.locator(".save-status")).toHaveText("失败或冲突");
    await second.waitForFunction(() => resizeApp.live.handle.observeResize().writer.state.winner?.generation === 2);
    assert.deepEqual(await second.evaluate(() => {
      const { handle } = resizeApp.live;
      return [handle.readProject().size, handle.observeResize().writer.pending, handle.readProject().history.query.blockCount];
    }), [{ width: 8, height: 6, length: 7 }, 1, 1]);
    await second.evaluate(() => resizeApp.releaseCommit());
    await second.waitForFunction(() => !resizeApp.live.handle.observeResize().writer.state.running);
    await expect(second.getByRole("button", { name: "另存副本" })).toBeVisible();
    await button(second, "丢弃未保存改动").click();
    await saved(second);
    await expect(second.locator(".app-footer")).toContainText("建筑尺寸 4 × 3 × 4");
    assert.equal(await second.evaluate(() => resizeApp.live.readBuild().query.blockCount), 0);
  });

  await scenario("a two-window generation update and a CAS conflict require reopening the resize draft", async (page, context) => {
    await seedStudio(page, base, "resize-stale");
    const other = await context.newPage();
    await bootStudio(other, base);
    const stale = await openResize(page);
    await setDimensions(stale, 12, 6, 7);
    await applyDimensions(other, 9, 6, 7);
    await expect(stale.getByRole("alert")).toContainText("工程已更新");
    await expect(stale.getByRole("textbox", { name: "宽 X" })).toHaveValue("12");
    await expect(button(page, "应用尺寸")).toBeDisabled();
    await button(page, "取消").click();

    const form = await openResize(page);
    await setDimensions(form, 11, 6, 7);
    await page.evaluate(async () => {
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const { saveProjectPatch } = await import("/src/storage.ts");
      const db = libraryStorage();
      const commit = db.commitProject;
      db.commitProject = async encoded => {
        db.commitProject = commit;
        const { head } = resizeApp.live.handle.readConfirmed(true);
        await saveProjectPatch({ head, summary: { title: "CAS winner" }, opId: crypto.randomUUID() });
        return commit(encoded);
      };
    });
    await button(page, "应用尺寸").click();
    await expect(form.getByRole("alert")).toContainText("工程已更新");
    await expect(page.locator(".project-title")).toHaveText("CAS winner");
    await expect(page.locator(".app-footer")).toContainText("建筑尺寸 9 × 6 × 7");
    assert.equal(await page.evaluate(() => resizeApp.live.handle.observeResize().writer.head.generation), 3);
    await button(page, "取消").click();
    await applyDimensions(page, 11, 6, 7);
  });

  await scenario("a superseded committed receipt reconciles to the winner after unlocking", async page => {
    await seedStudio(page, base, "resize-superseded");
    const form = await openResize(page);
    await setDimensions(form, 10, 6, 7);
    await page.evaluate(async () => {
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const { decodeProjectCommit } = await import("/src/projectPersistenceProtocol.ts");
      const { saveProjectPatch, loadProjectScene } = await import("/src/storage.ts");
      const db = libraryStorage();
      const original = db.commitProject;
      let attempts = 0;
      db.commitProject = async encoded => {
        if (++attempts === 1) {
          const result = await original(encoded);
          const { opId, projectId } = decodeProjectCommit(encoded);
          const { head } = await loadProjectScene(projectId);
          resizeApp.superseded = { opId, after: result.receipt.after.generation };
          db.commitProject = original;
          await saveProjectPatch({ head, summary: { size: { width: 12, height: 6, length: 7 } }, opId: crypto.randomUUID() });
          db.commitProject = loseReply;
        }
        throw new Error("Resize response was lost");
      };
      const loseReply = async () => {
        db.commitProject = original;
        throw new Error("Resize retry response was lost");
      };
    });
    await button(page, "应用尺寸").click();
    await expect(form.getByRole("alert")).toContainText("尺寸已保存。工程随后又更新了");
    await expect(page.locator(".app-footer")).toContainText("建筑尺寸 12 × 6 × 7");
    assert.deepEqual(await page.evaluate(async () => {
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const { opId } = resizeApp.superseded;
      const receipt = await libraryStorage().projectCommitReceipt("resize-superseded", opId);
      return [receipt.after.generation, resizeApp.live.handle.observeResize().readable.generation, resizeApp.live.busy];
    }), [2, 3, ""]);
  });

  await scenario("a same-key resize winner reconciles without a broadcast and preserves the storage conflict", async page => {
    await seedStudio(page, base, "resize-key-race");
    assert.deepEqual(await page.evaluate(async editTransaction => {
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const { decodeProjectCommit } = await import("/src/projectPersistenceProtocol.ts");
      const { projectEditUpdates } = await import("/src/projectEditQueue.ts");
      const { EditOperationError } = await import(editTransaction);
      const p = resizeApp;
      const { handle } = p.live;
      const { writer } = handle.observeResize();
      const db = libraryStorage();
      const commit = db.commitProject;
      const post = BroadcastChannel.prototype.postMessage;
      const broadcasts = [];
      BroadcastChannel.prototype.postMessage = function (message) {
        if (this.name === projectEditUpdates) broadcasts.push(message);
        return post.call(this, message);
      };
      const key = "same-key-race";
      const digest = "same-logical-resize-arguments";
      let winner;
      let loser;
      db.commitProject = async encoded => {
        db.commitProject = commit;
        const request = decodeProjectCommit(encoded);
        request.mutation.updated -= 1;
        winner = await commit(JSON.stringify(request));
        loser = await commit(encoded);
        return loser;
      };
      p.sameKey = { handle, writer, broadcasts, restore: () => { BroadcastChannel.prototype.postMessage = post; } };
      const operation = handle.beginOperation("正在调整工程尺寸", { saving: true });
      try {
        await operation.resize({
          target: { width: 10, height: 6, length: 7 },
          verifyCurrent: () => operation.verify(),
          readScope: () => p.live.readBuild(true),
          origin: { kind: "agent", key, buildOperation(change) {
            const { head, generation, historyLength, previousSize, size, changed } = change;
            return {
              digest,
              receipt: { opId: "same-key", projectId: head.id, status: "committed", scope: "durable",
                action: "project.resize", replayed: false },
              result: { projectId: head.id, name: head.summary.title, revision: generation, switched: false,
                history: { cursor: head.cursor, length: historyLength }, previousSize, size, changed },
            };
          } },
        });
        throw new Error("Expected the original storage conflict");
      } catch (error) {
        const receipt = await db.projectCommitReceipt(writer.head.id, key);
        return {
          error: error instanceof EditOperationError ? error.code : error.message,
          message: error.message,
          winner: winner?.status, loser: loser?.status, durable: receipt?.after.generation,
          digest: receipt?.result.operation.digest, locked: operation.isCurrent(),
          local: handle.readConfirmed(true).head.generation, broadcasts: broadcasts.length,
        };
      } finally {
        operation.release();
      }
    }, modules.editTransaction), {
      error: "op_id_conflict", message: "This opId already names a different prepared request.",
      winner: "committed", loser: "opIdReused", durable: 2, digest: "same-logical-resize-arguments", locked: true,
      local: 1, broadcasts: 0,
    });
    // No other page, broadcast, or explicit refresh advances this session.
    await expect(page.locator(".app-footer")).toContainText("建筑尺寸 10 × 6 × 7");
    await saved(page);
    assert.deepEqual(await page.evaluate(() => {
      const p = resizeApp;
      const { handle, writer, broadcasts, restore } = p.sameKey;
      restore();
      return [p.live.handle === handle, handle.observeResize().writer === writer, p.live.readBuild().revision,
        p.live.busy, broadcasts.length];
    }), [true, true, 2, "", 0]);
  });

  await scenario("an unconfirmed storage failure retains form values and allows a clean retry after refresh", async page => {
    await seedStudio(page, base, "resize-storage-recovery");
    const form = await openResize(page);
    await setDimensions(form, 10, 6, 7);
    await page.evaluate(async () => {
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const db = libraryStorage();
      const commit = db.commitProject;
      resizeApp.failedAttempts = 0;
      db.commitProject = async () => {
        if (++resizeApp.failedAttempts === 2) db.commitProject = commit;
        throw new Error("The adapter is unavailable");
      };
    });
    await button(page, "应用尺寸").click();
    await expect(form.getByRole("alert")).toContainText("暂时无法确认尺寸调整结果");
    await expect(form.getByRole("textbox", { name: "宽 X" })).toHaveValue("10");
    assert.deepEqual(await page.evaluate(async () => {
      const { loadProjectScene } = await import("/src/storage.ts");
      return [resizeApp.failedAttempts, (await loadProjectScene("resize-storage-recovery")).head.generation];
    }), [2, 1]);
    await button(page, "应用尺寸").click();
    await expect(form).toBeHidden();
    await saved(page);
    await expect(page.locator(".app-footer")).toContainText("建筑尺寸 10 × 6 × 7");
  });

  await scenario("strict mode and unarchived runs explain why a resize is unavailable", async page => {
    await page.evaluate(async () => {
      const f = resizeFixture;
      const live = await f.create("resize-workflow-run", f.size(8, 6, 7));
      await f.seedRun(live.head);
      const history = new f.SceneHistory();
      history.applyWorkflow([], { ownership: [], guides: [{ guideId: "guide", name: "Retained plan", kind: "mass",
        boxes: [{ min: f.point(), max: f.point(7) }] }] }, { marker: "saved-guide" });
      history.undo();
      await f.create("resize-workflow-history", f.size(8, 6, 7), history);
    });
    await seedStudio(page, base, "resize-strict", { workflowMode: "strict_replication" });
    let form = await openResize(page);
    await setDimensions(form, 9, 6, 7);
    await button(page, "应用尺寸").click();
    await expect(form.getByRole("alert")).toHaveText("当前工程处于严格复刻模式。请使用工作流关卡，或先切换到自由模式再调整尺寸。");
    await button(page, "取消").click();
    await button(page, "工程库").click();
    await button(page, "resize-workflow-run").click();
    await saved(page);
    form = await openResize(page);
    await setDimensions(form, 9, 6, 7);
    await button(page, "应用尺寸").click();
    await expect(form.getByRole("alert")).toContainText("工程有未归档的工作流，请先归档。");
    await button(page, "取消").click();
    await button(page, "工程库").click();
    await button(page, "resize-workflow-history").click();
    await saved(page);
    form = await openResize(page);
    await setDimensions(form, 7, 6, 7);
    await button(page, "应用尺寸").click();
    await expect(form.getByRole("alert")).toHaveText("历史位置 1 的工作流范围超出目标尺寸，请增大目标尺寸。");
  });

  await scenario("equivalent UI and keyed targets publish the same dimensions, history and editor state", async page => {
    await seedStudio(page, base, "resize-parity", { blocks: [{ x: 0, y: 0, z: 0, state: "minecraft:stone" }] });
    await button(page, "分层视图").click();
    const target = { width: 5, height: 4, length: 5 };
    async function selectOldEdge() {
      await page.evaluate(() => {
        const { actions } = resizeApp.live.editor;
        actions.changeLayer(5);
        actions.applyViewportSelection({ kind: "blocks", positions: [{ x: 7, y: 5, z: 6 }] });
      });
    }
    async function observe() {
      return page.evaluate(() => {
        const { handle, readBuild, editor } = resizeApp.live;
        const build = readBuild();
        const { head, history } = handle.readConfirmed();
        return {
          projectId: head.id, name: head.summary.title, revision: build.revision,
          history: { cursor: head.cursor, length: history.latestVersion }, size: build.size,
          layer: editor.view.layer, blockCount: build.query.blockCount, selection: build.canvasRange,
        };
      });
    }
    await selectOldEdge();
    await applyDimensions(page, 5, 4, 5);
    const ui = await observe();
    assert.deepEqual([ui.size, ui.layer, ui.selection, ui.blockCount], [target, 3, null, 1]);

    await applyDimensions(page, 8, 6, 7);
    await selectOldEdge();
    const before = await observe();
    const reply = await page.evaluate(async size => {
      const p = resizeApp;
      const { handle, tools } = p.live;
      const { writer } = handle.observeResize();
      const input = p.resizeInput("resize-parity", size);
      const direct = await p.complete(tools.runProjectTool(handle.id, "project.resize", input, () => {}));
      if (direct.code !== "invalid_op_id") throw new Error("Unkeyed resize reached the project writer.");
      const result = await p.keyedResize(input);
      if (p.live.handle !== handle || handle.observeResize().writer !== writer ||
          p.live.readBuild(true).revision !== result.revision) throw new Error("The original build was not readable when resize returned.");
      return result;
    }, target);
    await saved(page);
    await expect(page.locator(".app-footer")).toContainText("建筑尺寸 5 × 4 × 5");
    const agent = await observe();
    assert.deepEqual(agent, { ...ui, revision: before.revision + 1 });
    assert.deepEqual(reply, { projectId: ui.projectId, name: ui.name, revision: agent.revision, history: ui.history, size: ui.size,
      previousSize: before.size, changed: true, switched: false });
  });

  await scenario("a keyed duplicate recovers the durable winner and replays across windows only for its owner", async (page, context) => {
    await seedStudio(page, base, "resize-duplicate");
    const { input, reply } = await page.evaluate(async () => {
      const p = resizeApp;
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const { decodeProjectCommit } = await import("/src/projectPersistenceProtocol.ts");
      const { agentOperationKey } = await import("/src/agentOperations.ts");
      const db = libraryStorage();
      const input = p.resizeInput("duplicate", { width: 10, height: 6, length: 7 });
      const mutable = structuredClone(input);
      const commit = db.commitProject;
      let submissions = 0;
      let competing;
      db.commitProject = async encoded => {
        submissions++;
        const request = decodeProjectCommit(encoded);
        request.mutation.updated -= 1;
        competing = await commit(JSON.stringify(request));
        return commit(encoded);
      };
      // Pause keyed dispatch after it queues, before the asynchronous digest is taken.
      const locks = navigator.locks;
      const requestLock = locks.request;
      const queued = Promise.withResolvers();
      const release = Promise.withResolvers();
      locks.request = function (name, run) {
        locks.request = requestLock;
        queued.resolve();
        return requestLock.call(this, name, async () => { await release.promise; return run(); });
      };
      try {
        const first = p.keyedResize(mutable);
        await queued.promise;
        mutable.size.width = 14;
        mutable.guards.revision += 5;
        const second = p.keyedResize(input);
        release.resolve();
        const [reply, replay] = await Promise.all([first, second]);
        const opKey = await agentOperationKey(p.authority(), input.opId);
        const durable = await db.projectCommitReceipt(input.guards.projectId, opKey);
        if (submissions !== 1 || competing?.status !== "committed" || durable.after.generation !== input.guards.revision + 1 ||
            reply.size.width !== 10 || JSON.stringify(reply) !== JSON.stringify(replay) ||
            JSON.stringify(reply) !== JSON.stringify(durable.result.operation.result)) throw new Error("Wrong duplicate result or durable winner.");
        return { input, reply };
      } finally {
        db.commitProject = commit;
        locks.request = requestLock;
      }
    });
    await expect(page.locator(".app-footer")).toContainText("建筑尺寸 10 × 6 × 7");
    await saved(page);
    const other = await context.newPage();
    await bootStudio(other, base);
    assert.deepEqual(await other.evaluate(async ({ input, reply }) => {
      const { readEditReceipt } = await import("/src/agentOperations.ts");
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const p = resizeApp;
      const same = await p.keyedResize(input);
      const rejected = await p.complete(p.keyedResize(input, p.authority("other-owner")));
      const stored = await readEditReceipt(p.authority(), input);
      const isolated = await readEditReceipt(p.authority("other-owner"), input);
      const { head, edits } = await libraryStorage().projectHistory({ projectHistory: input.guards.projectId });
      return [same, stored.after, isolated.status, rejected.code, head.generation, edits.length, p.live.readBuild().revision, reply.revision];
    }, { input, reply }), [reply, 2, "unknown", "stale_guards", 2, 0, 2, 2]);
  });

  await scenario("keyed resize checks live context and collaboration before submission and authority before a retry", async (page, context) => {
    await seedStudio(page, base, "resize-guards");
    const other = await context.newPage();
    await bootStudio(other, base);
    async function start(opId, at) {
      await page.evaluate(async ({ opId, at }) => {
        const p = resizeApp;
        const { libraryStorage } = await import("/src/libraryStorage.ts");
        const db = libraryStorage();
        const commit = db.commitProject;
        const state = db.workflowProjectState;
        const gate = Promise.withResolvers();
        let validOwner = true;
        p.inFlight = { phase: "waiting", submissions: 0, resume: gate.resolve, revoke: () => { validOwner = false; } };
        db.workflowProjectState = async (...args) => {
          const result = await state(...args);
          if (at === "validation") {
            db.workflowProjectState = state;
            p.inFlight.phase = "held";
            await gate.promise;
          }
          return result;
        };
        db.commitProject = async encoded => {
          p.inFlight.submissions++;
          if (at === "retry") {
            p.inFlight.phase = "held";
            await gate.promise;
            throw new Error("Storage disconnected before CAS");
          }
          return commit(encoded);
        };
        const input = p.resizeInput(opId, { width: 10, height: 6, length: 7 });
        const authority = p.authority(undefined, () => {
          if (!validOwner) throw Object.assign(new Error("Unpaired owner"), { code: "owner_mismatch" });
        });
        p.inFlight.result = p.complete(p.keyedResize(input, authority)).finally(() => {
          db.commitProject = commit;
          db.workflowProjectState = state;
        });
      }, { opId, at });
      await page.waitForFunction(() => resizeApp.inFlight.phase === "held");
    }
    async function release() {
      return page.evaluate(async () => {
        const pending = resizeApp.inFlight;
        pending.resume();
        const response = await pending.result;
        return [response.code, pending.submissions];
      });
    }

    await start("context-race", "validation");
    const oldContext = await page.evaluate(() => resizeApp.live.readBuild(true).contextRevision);
    await other.evaluate(() => resizeApp.live.panel.submitRequest("A newer collaboration context", []));
    await page.waitForFunction(old => resizeApp.live.readBuild(true).contextRevision > old, oldContext);
    assert.deepEqual(await release(), ["stale_guards", 0]);
    await saved(page);

    await start("finish-race", "validation");
    await other.evaluate(() => resizeApp.live.panel.finishInbox());
    await page.waitForFunction(() => resizeApp.live.readBuild(true).finished);
    assert.deepEqual(await release(), ["collaboration_finished", 0]);
    await saved(page);
    await other.evaluate(() => resizeApp.live.panel.submitRequest("Resume collaboration", []));
    await page.waitForFunction(() => !resizeApp.live.readBuild().finished);

    await start("owner-race", "retry");
    await page.evaluate(() => resizeApp.inFlight.revoke());
    assert.deepEqual(await release(), ["owner_mismatch", 1]);
    await saved(page);
    assert.deepEqual(await page.evaluate(async () => {
      const p = resizeApp;
      const { readEditReceipt } = await import("/src/agentOperations.ts");
      const authority = p.authority();
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const db = libraryStorage();
      const commit = db.commitProject;
      const attempts = [];
      let committed;
      db.commitProject = async encoded => {
        attempts.push(encoded);
        if (attempts.length === 1) throw new Error("Storage failure before CAS");
        committed = await commit(encoded);
        throw new Error("Resize response lost after IndexedDB committed");
      };
      try {
        const missing = await Promise.all(["context-race", "finish-race", "owner-race"].map(opId => readEditReceipt(authority, { opId })));
        const result = await p.keyedResize(p.resizeInput("owner-race", { width: 10, height: 6, length: 7 }), authority);
        const receipt = await readEditReceipt(authority, { opId: "owner-race" });
        const { head, edits } = await db.projectHistory({ projectHistory: authority.projectId });
        return [missing.map(row => row.status), result.revision, attempts.length, attempts[0] === attempts[1],
          committed.status, receipt.after, head.generation, edits.length];
      } finally { db.commitProject = commit; }
    }), [["unknown", "unknown", "unknown"], 2, 2, true, "committed", 2, 2, 0]);
  });

  await scenario("keyed resize rejects a metadata-only generation race and a newly occupied workflow slot", async page => {
    await seedStudio(page, base, "resize-cas-guards");
    async function race(mutation) {
      return page.evaluate(async mutation => {
        const p = resizeApp;
        const { libraryStorage } = await import("/src/libraryStorage.ts");
        const { saveProjectPatch } = await import("/src/storage.ts");
        const { prepareProjectWrite } = await import("/src/projectWriteSet.ts");
        const { projectHeadToken } = await import("/src/projectPersistenceProtocol.ts");
        const db = libraryStorage();
        const { head } = p.live.handle.readConfirmed();
        const input = p.resizeInput(mutation, { width: 10, height: 6, length: 7 });
        const commit = db.commitProject;
        let slot;
        db.commitProject = async encoded => {
          db.commitProject = commit;
          if (mutation === "metadata") {
            await saveProjectPatch({ head, summary: { title: "New saved metadata" }, opId: "metadata-winner" });
          } else {
            const id = head.id;
            const run = { schemaVersion: 2, projectId: id, runId: "just-opened", runVersion: 1, currentInstance: null,
              baseMarker: "race", graph: { instances: [], edges: [] }, nodes: {}, artifacts: {} };
            slot = (await commit(prepareProjectWrite({ projectId: id, opId: "run-winner", expected: projectHeadToken(head),
              mutation: { kind: "none" }, checks: [{ store: "workflowRuns", id, runVersion: null }],
              writes: [{ store: "workflowRuns", id, value: { id, run } }] }).encoded)).status;
          }
          return commit(encoded);
        };
        const result = await p.complete(p.keyedResize(input));
        const { project, run } = await db.workflowProjectState(head.id);
        return [result.code, project.generation, project.revision, project.summary.size, run?.run.runId, slot];
      }, mutation);
    }
    const original = { width: 8, height: 6, length: 7 };
    assert.deepEqual(await race("metadata"), ["stale_guards", 2, 0, original, undefined, undefined]);
    await expect(page.locator(".project-title")).toHaveText("New saved metadata");
    await saved(page);
    assert.deepEqual(await race("run"), ["stale_guards", 2, 0, original, "just-opened", "committed"]);
    await saved(page);
    const failure = await page.evaluate(async size => {
      const p = resizeApp;
      const { readEditReceipt } = await import("/src/agentOperations.ts");
      const input = p.resizeInput("same-size-with-run", size);
      const { error } = await p.keyedResize(input);
      const receipt = await readEditReceipt(p.authority(), input);
      return [error, receipt.status, p.live.readBuild(true).revision];
    }, original);
    assert.equal(failure[0].code, "project_resize_workflow");
    assert.match(failure[0].reason, /Archive the run/);
    assert.deepEqual(failure.slice(1), ["unknown", 2]);
  });

  await scenario("an acknowledged CAS on the old project never publishes into a replacement session", async page => {
    await page.evaluate(async () => resizeFixture.create("resize-successor", resizeFixture.size(4, 3, 5)));
    await seedStudio(page, base, "resize-departed");
    await page.evaluate(async () => {
      const p = resizeApp;
      await p.holdCommit("after");
      p.departing = p.live.handle;
      p.departingInput = p.resizeInput("switch-after-cas", { width: 10, height: 6, length: 7 });
      p.departingResult = p.complete(p.keyedResize(p.departingInput));
    });
    await page.waitForFunction(() => resizeApp.durable?.status === "committed");
    await page.evaluate(() => { void resizeApp.live.switchProject("resize-successor"); });
    await expect(page.locator(".project-title")).toHaveText("resize-successor");
    const result = await page.evaluate(async () => {
      const p = resizeApp;
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const { agentOperationKey } = await import("/src/agentOperations.ts");
      p.releaseCommit();
      const old = await p.departingResult;
      const active = p.live.handle;
      const db = libraryStorage();
      const key = await agentOperationKey({ ...p.authority(), projectId: p.departingInput.guards.projectId }, p.departingInput.opId);
      const receipt = await db.projectCommitReceipt(p.departingInput.guards.projectId, key);
      const stored = await db.projectHead(active.readProject().id);
      return [old.message, p.departing.isCurrent(), active.isCurrent(), receipt.after.generation, stored.generation,
        stored.summary.size, active.readProject().size];
    });
    assert.match(result[0], /Project changed|工程已切换/);
    assert.deepEqual(result.slice(1), [false, true, 2, 1, { width: 4, height: 3, length: 5 }, { width: 4, height: 3, length: 5 }]);
    await expect(page.locator(".app-footer")).toContainText("建筑尺寸 4 × 3 × 5");
    await saved(page);
  });

  await scenario("the injected native bridge receives the same v2 resize envelope and replays two lost replies", async page => {
    await seedStudio(page, base, "resize-native");
    const exercised = await page.evaluate(async () => {
      const p = resizeApp;
      const { decodeProjectCommit, planProjectCommit, projectCommitDigest, projectHeadToken, projectReceiptId } =
        await import("/src/projectPersistenceProtocol.ts");
      const { agentOperationKey, readEditReceipt } = await import("/src/agentOperations.ts");
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const web = libraryStorage();
      const input = p.resizeInput("native-keyed-resize", { width: 10, height: 7, length: 8 });
      const { head: original } = p.live.handle.readConfirmed();
      const authority = p.authority();
      const key = await agentOperationKey(authority, input.opId);
      const receipts = new Map();
      const requests = [];
      const states = [];
      let head = original;
      window.__TAURI__ = { core: { async invoke(command, args) {
        if (command === "library_get") {
          if (args.creationOpId) return null;
          return args.keys.map(({ store, id }) => {
            if (store === "projects" && id === original.id) return head;
            if (store === "projectCommitReceipts") return receipts.get(id) ?? null;
            return null;
          });
        }
        if (command !== "library_commit" || Object.keys(args).join() !== "projectCommit") throw new Error("Unexpected native request");
        const bytes = args.projectCommit;
        requests.push(bytes);
        const request = decodeProjectCommit(bytes);
        const plan = planProjectCommit(request, await projectCommitDigest(bytes), { current: head,
          receipt: receipts.get(projectReceiptId(request.projectId, request.opId)) });
        states.push(plan.result.status);
        if (plan.result.status === "committed") {
          head = plan.projects[0].value;
          receipts.set(plan.result.receipt.id, plan.result.receipt);
        }
        throw new Error("Native response dropped after dispatch");
      } } };
      try {
        const reply = await p.keyedResize(input, authority);
        const retry = await p.keyedResize(input, authority);
        const receipt = await readEditReceipt(authority, input);
        const { mutation, result, ...envelope } = decodeProjectCommit(requests[0]);
        return { input, key, reply, retry, receipt, states, sameBytes: requests[0] === requests[1],
          savedRows: receipts.size, envelope, mutation, operation: result.operation, expected: projectHeadToken(original),
          localGeneration: p.live.readBuild().revision, webGeneration: (await web.projectHead(original.id)).generation };
      } finally { delete window.__TAURI__; }
    });
    const { input, key, expected, envelope, mutation, operation, reply, retry, receipt } = exercised;
    assert.deepEqual(envelope, { formatVersion: 2, projectId: input.guards.projectId, opId: key,
      expected, expectedWorkflow: null, writeOrigin: "agent" });
    assert.deepEqual(mutation, { kind: "update", summary: { size: input.size }, updated: mutation.updated });
    assert.ok(Number.isSafeInteger(mutation.updated));
    assert.match(operation.digest, /^[0-9a-f]{64}$/i);
    assert.deepEqual(operation.result, reply);
    assert.deepEqual(retry, reply);
    assert.deepEqual(receipt, { ...operation.receipt, before: 1, after: 2 });
    assert.deepEqual([exercised.states, exercised.sameBytes, exercised.savedRows, exercised.localGeneration, exercised.webGeneration],
      [["committed", "replayed"], true, 1, 2, 1]);
    await expect(page.locator(".app-footer")).toContainText("建筑尺寸 10 × 7 × 8");
  });
});
