import { exerciseSaveBoundary, rejectDirtyReads, remoteDownloadClaim, remoteWorkflowApproval, saveBoundaries, workflowRefresh } from "./confirmed-read-barriers.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { button, expect, saved } from "../agent/browser-harness.mjs";
import { startTestVite, viteFsUrl } from "../support/test-host.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
const core = viteFsUrl(new URL("../../packages/core/src/index.ts", import.meta.url));
const projectId = "session-fixture";
const title = "会话工程";

function sessionProbe() {
  return {
    name: "project-session-probe",
    enforce: "pre",
    configureServer({ middlewares }) {
      middlewares.use("/session-seed", (_request, response) => {
        response.setHeader("Content-Type", "text/html");
        response.end("<!doctype html><title>Project session seed</title>");
      });
    },
    transform(code, id) {
      if (id.endsWith("/src/project/useProjectSession.ts")) {
        const handle = "      id,\n      signal,";
        const refresh = "  async function refresh(";
        assert.equal(code.split(handle).length, 2, "Locate the production session handle");
        assert.equal(code.split(refresh).length, 2, "Locate the production refresh");
        return code.replace(handle, handle + "\n      observe: () => ({ session: id, signal, writer: current()?.writer, published: readable }),")
          .replace(refresh, `  async function refresh(...args: Parameters<typeof refreshProject>) {
            const result = refreshProject(...args);
            if (!args[3]) {
              window.sessionProbe.onRefresh?.(result);
              if (window.sessionProbe.afterRefresh) return result.then(window.sessionProbe.afterRefresh);
            }
            return result;
          }
          async function refreshProject(`);
      }
      if (!id.endsWith("/src/App.tsx")) return;
      const declaration = "export function App() {";
      const render = 'return <WorkbenchFrame header={header}';
      assert.equal(code.split(declaration).length, 2, "Locate the production App component");
      assert.equal(code.split(render).length, 2, "Locate the production App render");
      // Keep the real writer, reader, and layout effects. The probe exposes them and can suspend a render.
      return `import { Suspense as SessionSuspense } from "react";\n` + code
        .replace(declaration, "function SessionApp() {")
        .replace(render, `
          useLayoutEffect(() => {
            if (!sessionHandle) return;
            window.sessionProbe.app = {
              live: sessionHandle.observe,
              beginOperation: sessionHandle.beginOperation,
              stageCell: () => projectActions.edit(sessionHandle, "test", overlay => overlay.stageEdit({ blocks: [
                { x: 1, y: 0, z: 0, state: "minecraft:gold_block" }] })),
              workspace: { session: projectSession, tools: agent.tools, model: agent.model, runWorkflowTool: workflow.agent.call },
              workflowReady: workflow.board.snapshot.read.status === "ready",
              boardRead: workflow.board.snapshot.read,
              readProject: sessionHandle.readProject,
              contextReady: agent.panel.requestTotal !== undefined && !materials.baseLoading,
              library: libraryState.projects,
              notice,
              read: sessionHandle.awaitReadable,
              refresh: sessionHandle.refresh,
              readBuild: () => agent.readBuild(projectSession),
              tools: agent.tools,
              bindWriter: sessionHandle.bindWriter,
              beginAssetMutation: sessionHandle.beginAssetMutation,
              selectWithAgent: targetId => {
                const build = agent.readBuild(projectSession);
                return agent.tools.runProjectTool(projectSession, "project.select", {
                  id: targetId, expectedProjectId: build.projectId, expectedRevision: build.revision,
                  expectedContextRevision: build.contextRevision,
                }, id => { window.sessionProbe.transferred = id; });
              },
            };
          });
          window.sessionProbe.onRender(project?.history.query.token.confirmedGeneration);
          ${render}`) + `
          export function App() { return <SessionSuspense fallback={null}><SessionApp /></SessionSuspense>; }
        `;
    },
  };
}

async function open(page, base, empty) {
  await page.goto(base + "/session-seed");
  await page.evaluate(async ({ core, projectId, title, empty }) => {
    const { SceneHistory } = await import(core);
    const { createProject } = await import("/src/storage.ts");
    await createProject({ id: projectId, title, updated: 1, size: { width: 5, height: 5, length: 5 },
      snapshot: new SceneHistory(empty ? [] : [{ x: 0, y: 0, z: 0, state: "minecraft:stone" }]).exportSnapshot() });
    localStorage.setItem("voxel:last-project", projectId);
  }, { core, projectId, title, empty });
  await page.addInitScript(() => {
    window.sessionProbe = {
      onRender() {},
      watch(promise, afterRead = () => null) {
        const result = { status: "pending" };
        promise.then(afterRead).then(value => Object.assign(result, { status: "readable", value }),
          error => Object.assign(result, { status: "rejected", reason: error?.name, message: error?.message }));
        return result;
      },
      holdPublication(target) {
        const gate = Promise.withResolvers();
        this.releasePublication = () => { this.onRender = () => {}; gate.resolve(); };
        this.onRender = generation => {
          if (generation === undefined || generation < target) return;
          this.publicationHeld = true;
          throw gate.promise;
        };
      },
      async stageAgent(edit, owner, opId) {
        const { prepareEdit } = await import("/src/agentEditCandidates.ts");
        const { app } = this;
        const { session } = app.live();
        const { projectId, revision, contextRevision } = app.readBuild();
        const { selectionRevision } = app.tools.read(session);
        const host = { projectId, owner, windowId: session,
          verify: () => { if (this.app.live().session !== session) throw new Error("Session switched"); },
          read: () => ({ build: app.readBuild(), selection: app.tools.read(session) }),
        };
        const { previewId } = await prepareEdit(host, { opId, guards: { projectId, revision, contextRevision, selectionRevision }, edit });
        return { host, previewId };
      },
      async holdCommit() {
        const { libraryStorage } = await import("/src/libraryStorage.ts");
        const storage = libraryStorage();
        const commit = storage.commitProject;
        const gate = Promise.withResolvers();
        this.releaseCommit = gate.resolve;
        storage.commitProject = async (...args) => {
          storage.commitProject = commit;
          const result = await commit(...args);
          this.durable = result.receipt.after;
          await gate.promise;
          return result;
        };
      },
      watchHeads() {
        this.announced = [];
        this.heads = new BroadcastChannel("voxel-project-edit-update");
        this.heads.onmessage = ({ data }) => this.announced.push(data.head.generation);
      },
      nextRefresh(trigger) {
        const next = Promise.withResolvers();
        const timeout = setTimeout(() => next.reject(new Error("Background refresh did not run")), 5000);
        this.onRefresh = promise => {
          this.onRefresh = undefined;
          clearTimeout(timeout);
          next.resolve(promise);
        };
        trigger();
        return next.promise;
      },
    };
  });
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await page.goto(base + "/?perf=1");
  await saved(page);
  await expect(page.locator(".project-title")).toHaveText(title);
}

async function selectOrigin(page) {
  await page.evaluate(async () => {
    const { app } = window.sessionProbe;
    const { session } = app.live();
    const { projectId, revision, contextRevision } = app.readBuild();
    const origin = { x: 0, y: 0, z: 0 };
    await app.tools.runStructureTool(session, "construction.set_selection", { box: { from: origin, to: origin },
      expectedProjectId: projectId, expectedRevision: revision, expectedContextRevision: contextRevision });
  });
  await page.waitForFunction(() => {
    const { app } = window.sessionProbe;
    return Boolean(app.tools.read(app.live().session).selection);
  });
}

async function heldWriterBinding(page) {
  await page.waitForFunction(() => {
    const probe = window.sessionProbe;
    return probe.publicationHeld || (probe.outcome && probe.outcome.status !== "pending");
  });
  return page.evaluate(() => {
    const probe = window.sessionProbe;
    if (!probe.publicationHeld) throw new Error(probe.outcome.message ?? "Operation finished before publication was held");
    const changed = probe.app.live().writer !== probe.old.writer;
    let rejected = false;
    try { probe.prior.verify(); } catch { rejected = true; }
    return { changed, current: probe.prior.isCurrent(), rejected, outcome: probe.outcome.status,
      locked: probe.app.beginAssetMutation() === undefined };
  });
}

test("Studio project session races in Chrome and IndexedDB", { timeout: 240_000 }, async t => {
  const server = await startTestVite({ logLevel: "error", plugins: [sessionProbe()] }, { startPort: 19425 });
  const base = `http://127.0.0.1:${server.httpServer.address().port}`;
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
  t.after(() => browser.close());

  async function scenario(name, run, { empty = false } = {}) {
    await t.test(name, async () => {
      const context = await browser.newContext();
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      try {
        await open(page, base, empty);
        await run(page);
        assert.deepEqual(errors, []);
      } finally { await page.context().close(); }
    });
  }

  for (const boundary of saveBoundaries) await scenario("published reads during save " + boundary,
    page => exerciseSaveBoundary(page, boundary, selectOrigin, core));
  for (const source of ["scene", "viewport"]) {
    await scenario("a remote edit before the " + source + " save claim prevents the download", page => remoteDownloadClaim(page, source, core));
    await scenario("the " + source + " receipt CAS rejects an edit after the head check", page => remoteDownloadClaim(page, source, core, true));
  }
  await scenario("a dirty interactive edit denies all five read endpoints", rejectDirtyReads);
  await scenario("remote approval publishes a coherent workflow before the board reloads", remoteWorkflowApproval, { empty: true });
  await scenario("a remote workflow-only version loads one run and duplicate notifications reuse it", workflowRefresh);

  await scenario("reopening the same project aborts the old session and its confirmed reader", async page => {
    await page.evaluate(() => {
      const probe = window.sessionProbe;
      probe.old = probe.app.live();
      probe.waiter = probe.watch(probe.app.read({ ...probe.old.writer.head, generation: probe.old.writer.head.generation + 1 }));
    });
    assert.equal(await page.evaluate(() => window.sessionProbe.waiter.status), "pending");
    await button(page, "工程库").click();
    await page.getByRole("dialog", { name: "本机工程" }).getByRole("button", { name: /会话工程.*当前工程/ }).click();
    await saved(page);
    await page.waitForFunction(() => {
      const probe = window.sessionProbe;
      const { session, published } = probe.app.live();
      return published?.session === session && session !== probe.old.session;
    });
    const outcome = await page.evaluate(async () => {
      const probe = window.sessionProbe;
      const next = probe.app.live();
      await probe.app.read(next.writer.head);
      return { sameProject: next.writer.head.id === probe.old.writer.head.id, sameGeneration: next.writer.head.generation === probe.old.writer.head.generation,
        freshWriter: next.writer !== probe.old.writer, abortedOld: probe.old.signal.aborted, abortedNew: next.signal.aborted,
        reader: probe.waiter.status };
    });
    assert.deepEqual(outcome, { sameProject: true, sameGeneration: true, freshWriter: true, abortedOld: true, abortedNew: false, reader: "rejected" });
  });

  await scenario("replacing a writer within one session discards a late refresh from the old writer", async page => {
    const earlier = await page.evaluate(async () => {
      const probe = window.sessionProbe;
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const { saveProjectPatch } = await import("/src/storage.ts");
      const storage = libraryStorage();
      probe.old = probe.app.live();
      probe.oldBinding = probe.app.bindWriter();
      const head = probe.old.writer.head;
      const earlier = await saveProjectPatch({ head, summary: { title: "早到的持久化版本" }, opId: crypto.randomUUID() });
      const gate = Promise.withResolvers();
      probe.releaseHistory = gate.resolve;
      const projectHistory = storage.projectHistory;
      storage.projectHistory = async (...args) => {
        storage.projectHistory = projectHistory;
        const rows = await projectHistory(...args);
        probe.heldGeneration = rows.head.generation;
        await gate.promise;
        return rows;
      };
      probe.earlier = probe.watch(probe.app.refresh());
      return earlier.head;
    });
    await expect.poll(() => page.evaluate(() => window.sessionProbe.heldGeneration)).toBe(earlier.generation);
    const winner = await page.evaluate(async head => {
      const probe = window.sessionProbe;
      const { saveProjectPatch } = await import("/src/storage.ts");
      const winner = await saveProjectPatch({ head, summary: { title: "较新的持久化版本" }, opId: crypto.randomUUID() });
      await probe.app.refresh();
      const installed = probe.app.live();
      probe.winner = installed.writer;
      return { session: installed.session === probe.old.session, sameLifetime: installed.signal === probe.old.signal,
        freshWriter: installed.writer !== probe.old.writer, generation: installed.published.generation, durable: winner.head.generation };
    }, earlier);
    assert.deepEqual(winner, { session: true, sameLifetime: true, freshWriter: true, generation: earlier.generation + 1, durable: earlier.generation + 1 });
    await page.evaluate(() => window.sessionProbe.releaseHistory());
    await expect.poll(() => page.evaluate(() => window.sessionProbe.earlier.status)).toBe("readable");
    await expect(page.locator(".project-title")).toHaveText("较新的持久化版本");
    assert.deepEqual(await page.evaluate(() => {
      const probe = window.sessionProbe;
      const live = probe.app.live();
      let rejected = false;
      try { probe.oldBinding.verify(); } catch { rejected = true; }
      return [live.session === probe.old.session, live.writer === probe.winner, live.published.generation, probe.oldBinding.isCurrent(), rejected];
    }), [true, true, winner.durable, false, true]);
  });

  await scenario("a competing head during detached verification denies the edit before publication", async page => {
    await page.evaluate(async () => {
      const { app } = window.sessionProbe;
      const { saveAsset } = await import("/src/storage.ts");
      const { head } = app.live().writer;
      await saveAsset({ projectId: head.id, expectedGeneration: head.generation, title: "Lamp",
        size: { width: 1, height: 1, length: 1 }, blocks: [{ x: 0, y: 0, z: 0, state: "minecraft:stone" }] });
      await app.refresh();
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function(task, ...args) {
        if (task.kind !== "preflight") return post.call(this, task, ...args);
        Worker.prototype.postMessage = post;
        window.sessionProbe.resumePreflight = () => post.call(this, task, ...args);
      };
    });
    await page.locator(".project-title").click();
    const dialog = page.getByRole("dialog", { name: "重命名工程" });
    await dialog.getByLabel("名称").fill("Local");
    await button(dialog, "保存").click();
    await page.waitForFunction(() => Boolean(window.sessionProbe.resumePreflight));
    await expect(page.locator(".save-status")).toHaveText("保存中 1 步");
    const state = () => page.evaluate(() => {
      const { writer } = window.sessionProbe.app.live();
      return [writer.state.pending, writer.state.unconfirmed, writer.state.winner?.generation];
    });
    assert.deepEqual(await state(), [0, 1, undefined]);
    const winner = await page.evaluate(async () => {
      const probe = window.sessionProbe;
      const { head } = probe.app.live().writer;
      const { saveProjectPatch } = await import("/src/storage.ts");
      const remote = await saveProjectPatch({ head, opId: "remote", summary: { title: "Winner" } });
      probe.watchHeads();
      probe.heads.postMessage({ projectId: head.id, head: remote.receipt.after });
      return remote.head.generation;
    });
    await expect.poll(state).toEqual([0, 1, winner]);
    await page.evaluate(() => window.sessionProbe.resumePreflight());
    await expect.poll(state).toEqual([0, 0, winner]);
    await expect(page.locator(".save-status")).toHaveText("失败或冲突");
    await expect(page.locator(".project-title")).toHaveText(title);
    const durableTitle = await page.evaluate(async id => (await (await import("/src/storage.ts")).readProjectHead(id)).summary.title, projectId);
    assert.equal(durableTitle, "Winner");
  });

  await scenario("confirmed readers wait after a durable receipt until React publishes the committed head", async page => {
    const generation = await page.evaluate(async () => {
      const probe = window.sessionProbe;
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const storage = libraryStorage();
      const disk = Promise.withResolvers();
      const render = Promise.withResolvers();
      probe.releaseDisk = disk.resolve;
      probe.releaseRender = () => { probe.onRender = () => {}; render.resolve(); };
      const commitProject = storage.commitProject;
      storage.commitProject = async (...args) => {
        storage.commitProject = commitProject;
        probe.writing = true;
        await disk.promise;
        const result = await commitProject(...args);
        probe.receipt = result.receipt;
        return result;
      };
      const head = probe.app.live().writer.head;
      probe.onRender = confirmedGeneration => {
        if (confirmedGeneration <= head.generation || confirmedGeneration === undefined) return;
        probe.suspended = true;
        throw render.promise;
      };
      probe.waiter = probe.watch(probe.app.read({ ...head, generation: head.generation + 1, revision: head.revision + 1 }),
        () => probe.app.readBuild().revision);
      return head.generation;
    });
    await page.locator(".project-title").click();
    const rename = page.getByRole("dialog", { name: "重命名工程" });
    await rename.getByLabel("名称").fill("提交后的工程");
    await button(rename, "保存").click();
    await page.waitForFunction(() => window.sessionProbe.writing);
    assert.deepEqual(await page.evaluate(async id => {
      const probe = window.sessionProbe;
      const { readProjectHead } = await import("/src/storage.ts");
      return [probe.app.live().writer.pending, (await readProjectHead(id)).generation, probe.waiter.status];
    }, projectId), [1, generation, "pending"]);
    await page.evaluate(() => window.sessionProbe.releaseDisk());
    await page.waitForFunction(() => window.sessionProbe.suspended);
    const beforeCommit = await page.evaluate(async id => {
      const probe = window.sessionProbe;
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const durable = await libraryStorage().projectCommitReceipt(id, probe.receipt.opId);
      const live = probe.app.live();
      return { durable: durable.after.generation, writer: live.writer.head.generation, pending: live.writer.pending,
        published: live.published?.generation, reader: probe.waiter.status };
    }, projectId);
    assert.equal(beforeCommit.durable, generation + 1);
    assert.equal(beforeCommit.writer, generation + 1);
    assert.equal(beforeCommit.pending, 0);
    assert.ok(beforeCommit.published === undefined || beforeCommit.published === generation);
    assert.equal(beforeCommit.reader, "pending");
    assert.equal(await page.evaluate(() => {
      try { window.sessionProbe.app.readBuild(); return true; } catch { return false; }
    }), false);
    await page.evaluate(() => window.sessionProbe.releaseRender());
    await expect(page.locator(".project-title")).toHaveText("提交后的工程");
    await expect.poll(() => page.evaluate(() => window.sessionProbe.waiter)).toEqual({ status: "readable", value: generation + 1 });
  });

  await scenario("an Agent handoff holds its busy owner across project activation", async page => {
    const targetId = "handoff-target";
    await page.evaluate(async ({ targetId, core }) => {
      const probe = window.sessionProbe;
      const { SceneHistory } = await import(core);
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const { createProject } = await import("/src/storage.ts");
      await createProject({ id: targetId, title: "交接工程", updated: 1, size: { width: 5, height: 5, length: 5 },
        snapshot: new SceneHistory().exportSnapshot() });
      const gate = Promise.withResolvers();
      probe.releaseList = gate.resolve;
      probe.old = probe.app.live();
      probe.oldTools = probe.app.tools;
      const storage = libraryStorage();
      const listProjects = storage.listProjects;
      storage.listProjects = async (...args) => {
        storage.listProjects = listProjects;
        probe.listHeld = true;
        await gate.promise;
        return listProjects(...args);
      };
      probe.handoff = probe.watch(probe.app.selectWithAgent(targetId), result => result);
    }, { targetId, core });
    await page.waitForFunction(() => window.sessionProbe.listHeld);
    assert.deepEqual(await page.evaluate(() => {
      const probe = window.sessionProbe;
      const live = probe.app.live();
      return { transferred: probe.transferred, project: live.writer.head.id, newSession: live.session !== probe.old.session,
        oldAborted: probe.old.signal.aborted, locked: probe.app.beginAssetMutation() === undefined, handoff: probe.handoff.status };
    }), { transferred: targetId, project: targetId, newSession: true, oldAborted: true, locked: true, handoff: "pending" });
    assert.equal(await page.evaluate(async () => {
      const { oldTools, old } = window.sessionProbe;
      try {
        await oldTools.runStructureTool(old.session, "construction.set_view", {});
        return false;
      } catch { return true; }
    }), true);
    await page.evaluate(() => window.sessionProbe.releaseList());
    await expect.poll(() => page.evaluate(() => window.sessionProbe.handoff.status)).toBe("readable");
    assert.deepEqual(await page.evaluate(() => {
      const probe = window.sessionProbe;
      const owner = probe.app.beginAssetMutation();
      owner?.release();
      return { switched: probe.handoff.value.switched, available: Boolean(owner) };
    }), { switched: true, available: true });
  });

  await scenario("Agent owners can reuse an operation ID within one project session", async page => {
    await selectOrigin(page);
    assert.deepEqual(await page.evaluate(async () => {
      const probe = window.sessionProbe;
      const { app } = probe;
      const { session } = app.live();
      const { projectId, generation } = app.tools.read(session);
      const material = fromBlockId => ({ kind: "material", fromBlockId, toBlockId: "minecraft:stone" });
      const first = await probe.stageAgent(material("minecraft:stone"), "owner-one", "shared-preview");
      const second = await probe.stageAgent(material("minecraft:dirt"), "owner-two", "shared-preview");
      const results = [];
      for (const { host, previewId } of [first, second, first, second]) {
        const { receipt, legacy } = await app.tools.commitCandidate(session, host, { opId: "shared-operation", previewId });
        results.push([legacy.windowSessionId, receipt.replayed, receipt.after === generation]);
      }
      const { readEditReceipt } = await import("/src/agentOperations.ts");
      const receipt = await readEditReceipt({ projectId, owner: session, windowId: session, verify() {} }, { opId: "shared-operation" });
      return { results, sessionReceipt: receipt.status };
    }), { results: [["owner-one", false, true], ["owner-two", false, true], ["owner-one", true, true], ["owner-two", true, true]],
      sessionReceipt: "unknown" });
  });

  await scenario("an Agent edit retry adopts its durable receipt on a stale window", async page => {
    await selectOrigin(page);
    await page.evaluate(async () => {
      const probe = window.sessionProbe;
      const { app, watch } = probe;
      probe.old = app.live();
      const { session } = probe.old;
      const { selection } = app.tools.read(session);
      const { host, previewId } = await probe.stageAgent({ kind: "cells",
        edits: [{ position: selection.min, state: "minecraft:glass" }] }, "remote-owner", "prepare-durable-edit");
      const input = { opId: "durable-edit", previewId };
      const { commitEdit } = await import("/src/agentEditCandidates.ts");
      const first = await commitEdit(host, input);
      probe.expected = { ...first, receipt: { ...first.receipt, replayed: true } };
      probe.prior = app.bindWriter();
      probe.holdPublication(first.receipt.after);
      probe.outcome = watch(app.tools.commitCandidate(session, host, input), result => result);
    });
    const held = await heldWriterBinding(page);
    assert.deepEqual(held, { changed: true, current: false, rejected: true, outcome: "pending", locked: true });
    await page.evaluate(() => window.sessionProbe.releasePublication());
    await expect.poll(() => page.evaluate(() => window.sessionProbe.outcome.status)).not.toBe("pending");
    const edit = await page.evaluate(async () => {
      const { app, prior, outcome, expected } = window.sessionProbe;
      const { readProjectHead } = await import("/src/storage.ts");
      const live = app.live();
      return { outcome, expected, stale: !prior.isCurrent(),
        live: live.published.generation, durable: (await readProjectHead(live.writer.head.id)).generation,
        block: live.writer.history.blockAt({ x: 0, y: 0, z: 0 }).state };
    });
    assert.deepEqual(edit.outcome, { status: "readable", value: edit.expected });
    assert.deepEqual([edit.stale, edit.live, edit.block], [true, edit.durable, "minecraft:glass"]);
  });

  await scenario("an Agent program retry loads its durable receipt on a stale window", async page => {
    await page.waitForFunction(() => window.sessionProbe.app?.contextReady);
    const program = await page.evaluate(async () => {
      const { app, watch } = window.sessionProbe;
      const { session } = app.live();
      const context = app.readBuild();
      const { projectId, revision, contextRevision } = context;
      const edits = await import("/src/agentEditCandidates.ts");
      const { readProjectHead } = await import("/src/storage.ts");
      const host = { projectId, owner: "remote-owner", windowId: session, verify: () => {},
        read: () => ({ build: context }) };
      const preview = await edits.prepareProgramEdit(host, { opId: "prepare-program", kind: "program",
        guards: { projectId, revision, contextRevision }, args: {} }, async () => ({
          label: "Program", code: "voxel.set(0, 0, 0, 'minecraft:glass');", seed: 1,
          delta: { changes: [{ x: 0, y: 0, z: 0, state: "minecraft:glass" }], writes: 1, parts: [] },
        }));
      const input = { opId: "durable-program", previewId: preview.previewId };
      const committed = await edits.commitEdit(host, input);
      const expected = { ...committed, receipt: { ...committed.receipt, replayed: true } };
      const outcome = watch(app.tools.commitCandidate(session, host, input), result => result);
      while (outcome.status === "pending") await new Promise(requestAnimationFrame);
      const live = app.live();
      return { outcome, expected, live: live.published.generation, durable: (await readProjectHead(projectId)).generation,
        block: live.writer.history.blockAt({ x: 0, y: 0, z: 0 }).state };
    });
    assert.deepEqual(program.outcome, { status: "readable", value: program.expected });
    assert.deepEqual([program.live, program.block], [program.durable, "minecraft:glass"]);
  });

  await scenario("Agent rename returns its committed result after a metadata rebase", async page => {
    await page.waitForFunction(() => window.sessionProbe.app?.contextReady);
    const generation = await page.evaluate(async () => {
      const probe = window.sessionProbe;
      const { app, watch } = probe;
      probe.old = app.live();
      const { session, writer } = probe.old;
      probe.prior = app.bindWriter();
      const { projectId, revision, contextRevision } = app.readBuild();
      const { saveAsset, readProjectHead, saveProjectPatch } = await import("/src/storage.ts");
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const storage = libraryStorage();
      const commit = storage.commitProject;
      storage.commitProject = async encoded => {
        storage.commitProject = commit;
        await saveAsset({ projectId, expectedGeneration: revision, title: "并发素材",
          size: { width: 1, height: 1, length: 1 }, blocks: [{ x: 0, y: 0, z: 0, state: "minecraft:stone" }] });
        await saveProjectPatch({ head: await readProjectHead(projectId), opId: crypto.randomUUID(),
          inspection: { waypoints: [], supplies: { "minecraft:stone": 7 }, blocksPerMinute: 30 } });
        return commit(encoded);
      };
      probe.holdPublication(revision + 3);
      probe.outcome = watch(app.tools.runProjectTool(session, "project.rename", { name: "重命名后的工程",
        expectedProjectId: projectId, expectedRevision: revision, expectedContextRevision: contextRevision }, () => {}), result => result);
      return writer.head.generation;
    });
    const held = await heldWriterBinding(page);
    assert.deepEqual(held, { changed: false, current: true, rejected: false, outcome: "pending", locked: true });
    await page.evaluate(() => window.sessionProbe.releasePublication());
    await expect.poll(() => page.evaluate(() => window.sessionProbe.outcome.status)).not.toBe("pending");
    const { outcome, durable, asset, inspection } = await page.evaluate(async id => {
      const { app, outcome } = window.sessionProbe;
      const { readProjectHead } = await import("/src/storage.ts");
      return { outcome, durable: await readProjectHead(id), asset: app.live().writer.head.assetsId, inspection: app.readProject().inspection };
    }, projectId);
    assert.equal(durable.generation, generation + 3);
    assert.equal(durable.summary.title, "重命名后的工程");
    assert.ok(asset);
    assert.equal(asset, durable.assetsId);
    assert.deepEqual(inspection, { waypoints: [], supplies: { "minecraft:stone": 7 }, blocksPerMinute: 30 });
    assert.deepEqual([outcome.status, outcome.value?.revision], ["readable", durable.generation], outcome.message);
    await expect(page.locator(".project-title")).toHaveText("重命名后的工程");
  });

  await scenario("an Agent rename publishes its rebased receipt before loading a newer scene", async page => {
    await page.waitForFunction(() => window.sessionProbe.app?.contextReady);
    const generation = await page.evaluate(async () => {
      const probe = window.sessionProbe;
      const { app, watch } = probe;
      probe.old = app.live();
      probe.prior = app.bindWriter();
      const { session } = probe.old;
      const context = app.readBuild();
      const { projectId, revision, contextRevision } = context;
      const edits = await import("/src/agentEditCandidates.ts");
      const { saveProjectPatch, loadProjectScene } = await import("/src/storage.ts");
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const storage = libraryStorage();
      const commit = storage.commitProject;
      storage.commitProject = async encoded => {
        storage.commitProject = commit;
        await saveProjectPatch({ head: probe.old.writer.head, opId: crypto.randomUUID(),
          inspection: { waypoints: [], supplies: {}, blocksPerMinute: 45 } });
        storage.commitProject = async rebased => {
          storage.commitProject = commit;
          const result = await commit(rebased);
          const { head, history } = await loadProjectScene(projectId);
          const host = { projectId, owner: "remote-owner", windowId: session, verify: () => {},
            read: () => ({ build: { ...context, revision: head.generation, projectScene: { head, history } } }) };
          const preview = await edits.prepareProgramEdit(host, { kind: "program", opId: "prepare-later-program", args: {},
            guards: { projectId, revision: head.generation, contextRevision } }, async () => ({
              label: "Later program", code: "voxel.set(0, 0, 0, 'minecraft:glass');", seed: 1,
              delta: { changes: [{ x: 0, y: 0, z: 0, state: "minecraft:glass" }], writes: 1, parts: [] },
            }));
          probe.laterProgram = preview.previewId;
          await edits.commitEdit(host, { opId: "later-program", previewId: preview.previewId });
          return result;
        };
        return commit(encoded);
      };
      probe.holdPublication(revision + 2);
      probe.outcome = watch(app.tools.runProjectTool(session, "project.rename", { name: "先提交的重命名",
        expectedProjectId: projectId, expectedRevision: revision, expectedContextRevision: contextRevision }, () => {}), result => result);
      return revision;
    });
    const held = await heldWriterBinding(page);
    assert.deepEqual(held, { changed: false, current: true, rejected: false, outcome: "pending", locked: true });
    assert.deepEqual(await page.evaluate(() => {
      const { app } = window.sessionProbe;
      const { inspection, programState } = app.readProject();
      return [app.live().writer.head.generation, inspection.blocksPerMinute, programState];
    }), [generation + 2, 45, undefined]);
    await page.evaluate(() => window.sessionProbe.releasePublication());
    await expect.poll(() => page.evaluate(() => window.sessionProbe.outcome.value?.revision)).toBe(generation + 2);
    await expect.poll(() => page.evaluate(() => {
      const { app, old, prior } = window.sessionProbe;
      const live = app.live();
      return [live.writer !== old.writer, prior.isCurrent(), live.published?.generation,
        live.writer.history.blockAt({ x: 0, y: 0, z: 0 }).state, app.readProject().programState?.[0]?.marker === window.sessionProbe.laterProgram];
    })).toEqual([true, false, generation + 3, "minecraft:glass", true]);
  });

  for (const trigger of ["focus", "project broadcast"]) {
    await scenario(`a ${trigger} cannot adopt an Agent edit before its writer receives the receipt`, async page => {
      await selectOrigin(page);
      const original = await page.evaluate(async () => {
        const probe = window.sessionProbe;
        const { app } = probe;
        probe.old = app.live();
        probe.watchHeads();
        await probe.holdCommit();
        const { generation, selection } = app.tools.read(probe.old.session);
        const { host, previewId } = await probe.stageAgent({ kind: "cells",
          edits: [{ position: selection.min, state: "minecraft:glass" }] }, "remote-owner", "prepare-pending-edit");
        probe.operation = probe.watch(app.tools.commitCandidate(probe.old.session, host, { opId: "pending-edit", previewId }), result => result);
        return generation;
      });
      await page.waitForFunction(() => window.sessionProbe.durable);
      const held = await page.evaluate(async trigger => {
        const probe = window.sessionProbe;
        await probe.nextRefresh(() => {
          if (trigger === "focus") window.dispatchEvent(new Event("focus"));
          else {
            // Another window can relay this same durable head before this caller receives it.
            probe.heads.postMessage({ projectId: probe.old.writer.head.id, head: probe.durable });
          }
        });
        const live = probe.app.live();
        probe.releaseCommit();
        return { sameWriter: live.writer === probe.old.writer, generation: live.writer.head.generation };
      }, trigger);
      await expect.poll(() => page.evaluate(() => window.sessionProbe.operation.status)).not.toBe("pending");
      assert.deepEqual(await page.evaluate(() => {
        const probe = window.sessionProbe;
        const live = probe.app.live();
        return { result: probe.operation.status, sameWriter: live.writer === probe.old.writer,
          generation: live.published.generation, listed: probe.app.library[0].generation };
      }), { result: "readable", sameWriter: true, generation: original + 1, listed: original + 1 });
      assert.deepEqual(held, { sameWriter: true, generation: original });
      await expect.poll(() => page.evaluate(() => window.sessionProbe.announced)).toEqual([original + 1]);
    });
  }

  await scenario("a workflow broadcast cannot bypass publication of a user asset save", async page => {
    await selectOrigin(page);
    await button(page, "素材库").click();
    const panel = page.getByRole("dialog", { name: "本机素材" });
    await button(panel, "保存选区").click();
    await panel.getByLabel("素材名称").fill("并发保存的素材");
    const original = await page.evaluate(async () => {
      const probe = window.sessionProbe;
      probe.old = probe.app.live();
      probe.watchHeads();
      await probe.holdCommit();
      return probe.old.writer.head.generation;
    });
    await button(panel, "保存素材").click();
    await page.waitForFunction(() => window.sessionProbe.durable);
    const held = await page.evaluate(async () => {
      const probe = window.sessionProbe;
      const { announceWorkflowUpdate } = await import("/src/workflowExecutionStorage.ts");
      await probe.nextRefresh(() => announceWorkflowUpdate(probe.old.writer.head.id));
      const live = probe.app.live();
      probe.releaseCommit();
      return [live.writer === probe.old.writer, live.writer.head.generation];
    });
    await expect(panel).toHaveCount(0);
    assert.deepEqual(held, [true, original]);
    assert.deepEqual(await page.evaluate(() => {
      const probe = window.sessionProbe;
      const live = probe.app.live();
      return [probe.app.notice, live.writer === probe.old.writer, live.published.generation, probe.app.library[0].generation];
    }), ["素材已保存。", true, original + 1, original + 1]);
    await expect.poll(() => page.evaluate(() => window.sessionProbe.announced)).toEqual([original + 1]);
  });

  await scenario("a refresh begun before the lock cannot publish while an asset mutation owns it", async page => {
    const original = await page.evaluate(async () => {
      const probe = window.sessionProbe;
      probe.old = probe.app.live();
      probe.watchHeads();
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const { saveAsset } = await import("/src/storage.ts");
      const storage = libraryStorage();
      const readHead = storage.projectHead;
      const gate = Promise.withResolvers();
      storage.projectHead = async (...args) => {
        storage.projectHead = readHead;
        await gate.promise;
        return readHead(...args);
      };
      probe.refresh = probe.app.refresh();
      const operation = probe.app.beginAssetMutation();
      const { id, generation } = probe.old.writer.head;
      const result = await saveAsset({ projectId: id, expectedGeneration: generation, title: "保存期间读取",
        size: { width: 1, height: 1, length: 1 }, blocks: [{ x: 0, y: 0, z: 0, state: "minecraft:stone" }] });
      gate.resolve();
      await probe.refresh;
      probe.heldWriter = probe.app.live().writer;
      try { await operation.changed(id, result.generation); }
      finally { operation.release(); }
      return generation;
    });
    assert.deepEqual(await page.evaluate(() => {
      const probe = window.sessionProbe;
      const live = probe.app.live();
      return [probe.heldWriter === probe.old.writer, live.writer === probe.old.writer, live.published.generation];
    }), [true, true, original + 1]);
    await expect.poll(() => page.evaluate(() => window.sessionProbe.announced)).toEqual([original + 1]);
  });

  await scenario("a passive snapshot crossing a completed lock reloads the latest durable head", async page => {
    const latest = await page.evaluate(async () => {
      const probe = window.sessionProbe;
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const { saveProjectPatch } = await import("/src/storage.ts");
      const storage = libraryStorage();
      const head = probe.app.live().writer.head;
      const earlier = await saveProjectPatch({ head, summary: { title: "锁前快照" }, opId: crypto.randomUUID() });
      const loaded = Promise.withResolvers();
      const gate = Promise.withResolvers();
      const projectHistory = storage.projectHistory;
      storage.projectHistory = async (...args) => {
        storage.projectHistory = projectHistory;
        const rows = await projectHistory(...args);
        loaded.resolve(rows.head.generation);
        await gate.promise;
        return rows;
      };
      const refresh = probe.app.refresh();
      const snapshot = await loaded.promise;
      const operation = probe.app.beginAssetMutation();
      const latest = await saveProjectPatch({ head: earlier.head, summary: { title: "锁后的最新工程" }, opId: crypto.randomUUID() });
      operation.release();
      gate.resolve();
      await refresh;
      return { durable: latest.head.generation, original: head.generation, snapshot };
    });
    assert.equal(latest.snapshot, latest.original + 1);
    await expect(page.locator(".project-title")).toHaveText("锁后的最新工程");
    assert.equal(await page.evaluate(() => window.sessionProbe.app.live().published.generation), latest.durable);
  });

  await scenario("a workflow update received under the lock is refreshed after release", async page => {
    const held = await page.evaluate(async () => {
      const probe = window.sessionProbe;
      const { saveProjectPatch } = await import("/src/storage.ts");
      const { announceWorkflowUpdate } = await import("/src/workflowExecutionStorage.ts");
      const { head } = probe.app.live().writer;
      const operation = probe.app.beginAssetMutation();
      await saveProjectPatch({ head, summary: { title: "另一窗口的工程" }, opId: crypto.randomUUID() });
      await probe.nextRefresh(() => announceWorkflowUpdate(head.id));
      const stayed = probe.app.live().writer.head.generation === head.generation;
      operation.release();
      return stayed;
    });
    assert.equal(held, true);
    await expect(page.locator(".project-title")).toHaveText("另一窗口的工程");
  });

  await scenario("a stale release cannot unlock the next asset mutation", async page => {
    assert.equal(await page.evaluate(() => {
      const probe = window.sessionProbe;
      const first = probe.app.beginAssetMutation();
      const blockedBeforeRender = probe.app.beginAssetMutation() === undefined;
      probe.old = probe.app.live();
      probe.releaseFirst = first.release;
      first.release();
      return blockedBeforeRender;
    }), true);
    await button(page, "工程库").click();
    await page.getByRole("dialog", { name: "本机工程" }).getByRole("button", { name: /会话工程.*当前工程/ }).click();
    await saved(page);
    await page.waitForFunction(() => window.sessionProbe.app.live().session !== window.sessionProbe.old.session);
    assert.deepEqual(await page.evaluate(() => {
      const { app, releaseFirst } = window.sessionProbe;
      const second = app.beginAssetMutation();
      releaseFirst();
      const stillLocked = app.beginAssetMutation() === undefined;
      second.release();
      const next = app.beginAssetMutation();
      next?.release();
      return { stillLocked, available: Boolean(next) };
    }), { stillLocked: true, available: true });
  });
});
