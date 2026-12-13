import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { button, expect, saved } from "../agent/browser-harness.mjs";
import { startTestVite, viteFsUrl } from "../support/test-host.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
const studio = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
const core = viteFsUrl(new URL("../../packages/core/src/index.ts", import.meta.url));
const status = page => page.locator(".save-status");
const place = page => button(page.locator(".block-actions"), "放置");
const erase = page => button(page.locator(".block-actions"), "擦除");
const beforeUnload = page => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));

async function seed(context, base, count) {
  const page = await context.newPage();
  await page.goto(base + "/queue-fixture");
  await page.evaluate(async ({ core, count }) => {
    const { SceneHistory } = await import(core);
    const { createProject } = await import("/src/storage.ts");
    const blocks = Array.from({ length: count }, (_, i) => ({ x: Math.floor(i / 1600), y: Math.floor(i / 40) % 40,
      z: i % 40, state: "minecraft:cobblestone" }));
    await createProject({ id: "fifo", title: "FIFO 工程", size: { width: Math.max(40, Math.ceil(count / 1600)), height: 40, length: 40 },
      updated: 1, snapshot: new SceneHistory(blocks).exportSnapshot() });
    localStorage.setItem("voxel:last-project", "fifo");
  }, { core, count });
  await page.close();
}

async function open(context, base) {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await page.goto(base + "/?perf=1");
  await saved(page);
  await button(page, "分层视图").click();
  await expect(page.locator(".plan-canvas")).toBeVisible();
  return { page, errors };
}

async function inspect(page, x, y = 0, z = 0) {
  const form = page.locator(".coordinate-form");
  if (!await form.isVisible()) await page.getByText("按坐标查看", { exact: true }).click();
  for (const [axis, value] of Object.entries({ x, y, z })) await form.locator(`[name=${axis}]`).fill(String(value));
  await button(form, "查看").click();
  await expect(page.locator(".inspect-section .section-heading")).toContainText(`X ${x} · Y ${y} · Z ${z}`);
}

async function probe(page) {
  await page.evaluate(async core => {
    const { SceneHistory, SceneOverlay } = await import(core);
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const db = libraryStorage();
    const calls = [], encoded = [], receipts = [], clicks = [];
    const undo = [];
    for (const [proto, methods] of [[IDBObjectStore.prototype, ["get", "getKey", "getAll", "openCursor", "add", "put"]],
      [IDBIndex.prototype, ["getAll", "openCursor"]]]) for (const method of methods) {
      const original = proto[method];
      proto[method] = function (...args) {
        const store = this.objectStore ?? this;
        calls.push([store.name, method, store.transaction.durability]);
        if (store.name === "projectCommitReceipts" && method === "add") receipts.push(args[0].opId);
        return original.apply(this, args);
      };
      undo.push(() => { proto[method] = original; });
    }
    const encode = TextEncoder.prototype.encode;
    TextEncoder.prototype.encode = function (data) {
      const bytes = encode.call(this, data);
      if (typeof data === "string" && data.startsWith('{"formatVersion":2,"projectId":"fifo",')) encoded.push([bytes.length, data]);
      return bytes;
    };
    undo.push(() => { TextEncoder.prototype.encode = encode; });
    for (const ctor of [SceneHistory, SceneOverlay]) for (const method of ["exportSnapshot", "blocks"]) {
      const original = ctor.prototype[method];
      ctor.prototype[method] = () => { throw new Error(`${ctor.name}.${method} called during ordinary writes`); };
      undo.push(() => { ctor.prototype[method] = original; });
    }
    document.addEventListener("click", event => {
      if (event.target.closest?.(".block-actions button")) clicks.push({ at: event.timeStamp, trusted: event.isTrusted });
    }, true);
    window.probe = { calls, encoded, receipts, clicks, undo: () => undo.forEach(restore => restore()), db };
  }, core);
}

async function realFaults(page) {
  await page.evaluate(async () => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const db = libraryStorage();
    const attempts = [];
    const control = { mode: "pass", connected: true, attempts, receiptReads: 0, aborts: 0 };
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (...args) {
      if (this.name === "projectCommitReceipts" && control.mode === "abort") {
        control.aborts++;
        const request = add.apply(this, args);
        this.transaction.abort();
        return request;
      }
      return add.apply(this, args);
    };
    window.faults = control;
    window.__TAURI__ = { core: { async invoke(command, args) {
      if (command === "library_commit" && args.projectCommit) {
        const encoded = args.projectCommit;
        attempts.push(encoded);
        if (control.mode === "before" || control.mode === "beforeAbort") {
          const abort = control.mode === "beforeAbort";
          control.mode = "pass";
          await new Promise(resolve => { control.release = resolve; });
          if (abort) control.mode = "abort";
        }
        if (!control.connected) throw new Error("断联");
        const mode = control.mode;
        const result = await db.commitProject(encoded);
        if (mode === "after" || mode === "lose") {
          control.mode = "pass";
          if (mode === "after") await new Promise(resolve => { control.release = resolve; });
          else {
            control.connected = false;
            throw new Error("响应丢失");
          }
        }
        if (mode === "wrongReceiptId" && result.status === "committed") {
          control.mode = "pass";
          return { ...result, receipt: { ...result.receipt, id: "wrong-receipt" } };
        }
        return result;
      }
      if (command === "library_get" && args.keys) {
        return Promise.all(args.keys.map(async ({ store, id }) => {
          if (store === "projectCommitReceipts") {
            control.receiptReads++;
            if (!control.connected) throw new Error("断联");
          }
          return (store === "projects" ? await db.projectHead(id) : await db.get(store, id)) ?? null;
        }));
      }
      if (command === "library_get" && args.projectHistory) {
        control.historyReads = (control.historyReads ?? 0) + 1;
        return db.projectHistory(args);
      }
      if (command === "library_list" && args.store === "projects") return db.listProjects();
      throw new Error(`Unexpected bridge command ${command}`);
    } } };
  });
}

const eventStats = page => page.evaluate(() => window.__VS_PERF_DATA__.snapshot());
const mode = (page, mode) => page.evaluate(next => { window.faults.mode = next; }, mode);
const held = page => page.waitForFunction(() => typeof window.faults.release === "function");
const release = page => page.evaluate(() => { window.faults.release(); window.faults.release = undefined; });

async function read(page, id = "fifo") {
  return page.evaluate(async id => {
    const { history, head } = await (await import("/src/storage.ts")).loadProjectScene(id);
    return { head, blocks: history.blocks(), history: history.version, latest: history.latestVersion };
  }, id);
}

async function receipts(page, opIds, id = "fifo") {
  return page.evaluate(async ({ opIds, id }) => {
    const db = (await import("/src/libraryStorage.ts")).libraryStorage();
    return Promise.all(opIds.map(opId => db.projectCommitReceipt(id, opId)));
  }, { opIds, id });
}

test("production App FIFO in Chrome and real IndexedDB", { timeout: 360_000 }, async t => {
  const server = await startTestVite({ root: studio, configFile: false, logLevel: "error",
    plugins: [{ name: "queue-fixture", configureServer({ middlewares }) {
      middlewares.use("/queue-fixture", (_request, response) => {
        response.setHeader("Content-Type", "text/html");
        response.end("<!doctype html><title>Phase 2 FIFO fixture</title>");
      });
    } }] });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.httpServer.address().port}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
  t.after(() => browser.close());
  t.diagnostic(`Chrome ${browser.version()}`);

  async function scenario(name, count, work) {
    await t.test(name, async t => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 940 } });
      try { await seed(context, base, count); await work(context, t); }
      finally { await context.close(); }
    });
  }

  await scenario("32 trusted clicks at 5 Hz over a 64,000-block scene", 64_000, async (context, t) => {
    const { page, errors } = await open(context, base);
    await inspect(page, 0);
    await probe(page);
    const locators = [place(page), erase(page)];
    const started = performance.now();
    for (let i = 0; i < 32; i++) {
      await delay(Math.max(0, started + i * 200 - performance.now()));
      await locators[i % 2].click({ timeout: 2_000 });
    }
    await saved(page);
    const data = await page.evaluate(() => {
      const { calls, encoded, receipts, clicks, undo } = window.probe;
      undo();
      return { calls, encoded: [...new Map(encoded.map(item => [item[1], item])).values()], receipts, clicks };
    });
    const { events, counters } = await eventStats(page);
    const marks = name => events.filter(event => event.name === name);
    assert.equal(data.clicks.length, 32);
    assert(data.clicks.every(click => click.trusted));
    const clickHz = 31_000 / (data.clicks.at(-1).at - data.clicks[0].at);
    assert(clickHz >= 4.8 && clickHz <= 5.2, `actual click rate: ${clickHz}`);
    assert.equal(counters.inputRejected ?? 0, 0);
    assert.equal(marks("input").length, 32);
    assert.equal(marks("feedback").length, 32);
    assert.equal(marks("persistStart").length, 32);
    const acks = marks("persisted");
    assert.equal(acks.length, 32);
    assert.equal(data.encoded.length, 32);
    assert.deepEqual(data.receipts, acks.map(event => event.opId));
    assert(!data.calls.some(([store, method]) => store === "projectBases" || method === "getAll" || method === "openCursor"));
    assert(data.calls.filter(([store, method]) => store === "projectCommitReceipts" && method === "add").every(row => row[2] === "strict"));
    const durable = await receipts(page, data.receipts);
    for (const [i, ack] of acks.entries()) {
      const input = marks("input")[i];
      const feedback = marks("feedback")[i];
      const send = marks("persistStart")[i];
      const [bytes, encoded] = data.encoded[i];
      const request = JSON.parse(encoded);
      assert.equal(ack.editId, input.editId);
      assert.equal(feedback.editId, input.editId);
      assert.equal(send.opId, ack.opId);
      assert(input.at <= feedback.at && feedback.at <= send.at && send.at <= ack.at);
      assert.equal(ack.generation, i + 2);
      assert.equal(ack.revision, i + 1);
      assert.equal(durable[i].before.generation, i + 1);
      assert.deepEqual(durable[i].before, request.expected);
      assert.equal(durable[i].after.headEditId, request.mutation.edit.nodeId);
      if (i) assert.deepEqual(durable[i].before, durable[i - 1].after);
      assert.equal(request.mutation.edit.blocks.length, 1);
      assert(bytes < 1024);
    }
    const p95 = name => {
      const sorted = marks(name).map((event, i) => event.at - data.clicks[i].at).sort((a, b) => a - b);
      return sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(2);
    };
    t.diagnostic(JSON.stringify({ clicks: data.clicks.length, clickHz, receiptCount: durable.length, bytes: [...new Set(data.encoded.map(row => row[0]))],
      feedbackP95Ms: p95("feedback"), persistedP95Ms: p95("persisted"), idb: Object.fromEntries([...new Set(data.calls.map(row => row[0]))]
        .map(store => [store, data.calls.filter(row => row[0] === store).length])) }));
    assert.deepEqual(errors, []);
    await page.close();
    const reopened = (await open(context, base)).page;
    const final = await read(reopened);
    assert.equal(final.head.generation, 33);
    assert.equal(final.head.blockRevision, 32);
    assert.equal(final.history, 32);
    assert.equal(final.blocks.length, 63_999);
    assert(!final.blocks.some(block => block.x === 0 && block.y === 0 && block.z === 0));
  });

  await scenario("589,824 blocks: single-cell wire payload and no hot full-scene reads or writes", 589_824, async (context, t) => {
    const { page, errors } = await open(context, base);
    await inspect(page, 0);
    await probe(page);
    await place(page).click();
    await saved(page);
    const result = await page.evaluate(() => {
      const { encoded, calls, receipts, undo } = window.probe;
      undo();
      return { bytes: [...new Set(encoded.map(row => row[0]))], calls, receipts };
    });
    assert.equal(result.receipts.length, 1);
    assert.equal(result.bytes.length, 1);
    assert(result.bytes[0] < 1024);
    assert.deepEqual(result.calls.map(row => row.slice(0, 2)).sort(), [
      ["projectCommitReceipts", "add"], ["projectCommitReceipts", "get"], ["projectEdits", "add"],
      ["projectEdits", "getKey"], ["projects", "get"], ["projects", "put"],
    ]);
    const [receipt] = await receipts(page, result.receipts);
    assert.equal(receipt.after.generation, 2);
    assert.deepEqual(errors, []);
    t.diagnostic(JSON.stringify({ bytes: result.bytes[0], idb: result.calls }));
  });

  await scenario("two windows: A reached disk, B stayed queued, remote winner froze writes, retry and copy", 0, async context => {
    const { page: local, errors } = await open(context, base);
    await realFaults(local);
    await mode(local, "after");
    await inspect(local, 1);
    await place(local).click();
    await held(local);
    await inspect(local, 2);
    await place(local).click();
    await expect(status(local)).toHaveText("保存中 2 步");
    assert(await beforeUnload(local));
    const { page: remote } = await open(context, base);
    await inspect(remote, 3);
    await place(remote).click();
    await saved(remote);
    await expect(status(local)).toHaveText("失败或冲突");
    await expect(local.locator(".toast")).toContainText("本窗口已确认版本 1 · 未确认 2 步 · 数据库当前版本 3");
    await expect(place(local)).toBeDisabled();
    await expect(button(local, "另存副本")).toBeDisabled();
    await release(local);
    await expect(local.locator(".toast")).toContainText("本窗口已确认版本 2 · 未确认 1 步 · 数据库当前版本 3");
    await button(local, "重试保存").click();
    await expect(button(local, "另存副本")).toBeEnabled();
    assert.equal(await local.evaluate(() => window.faults.attempts.length), 1);
    await button(local, "另存副本").click();
    await saved(local);
    const copy = await local.evaluate(() => localStorage.getItem("voxel:last-project"));
    assert.notEqual(copy, "fifo");
    assert.deepEqual((await read(local, copy)).blocks.map(block => block.x), [1, 2]);
    assert.deepEqual((await read(remote)).blocks.map(block => block.x), [1, 3]);
    assert.equal(await beforeUnload(local), false);
    assert.deepEqual(errors, []);
  });

  await scenario("aborted transaction and disconnect preserve two steps for an exact retry", 0, async context => {
    const { page, errors } = await open(context, base);
    await realFaults(page);
    await inspect(page, 4);
    await mode(page, "beforeAbort");
    await place(page).click();
    await held(page);
    await inspect(page, 5);
    await place(page).click();
    await expect(status(page)).toHaveText("保存中 2 步");
    await release(page);
    await expect(status(page)).toHaveText("失败或冲突");
    await expect(button(page, "重试保存")).toBeEnabled();
    const failed = await page.evaluate(() => ({ attempts: window.faults.attempts, aborts: window.faults.aborts }));
    assert.equal(failed.aborts, 2);
    assert.deepEqual(failed.attempts, [failed.attempts[0], failed.attempts[0]]);
    assert.equal((await read(page)).head.generation, 1);
    assert.deepEqual(await receipts(page, [JSON.parse(failed.attempts[0]).opId]), [undefined]);
    await page.evaluate(() => { window.faults.mode = "pass"; window.faults.connected = false; });
    await button(page, "重试保存").click();
    await expect(button(page, "重试保存")).toBeEnabled();
    assert.equal(await page.evaluate(() => window.faults.attempts.length), 2);
    await page.evaluate(() => { window.faults.connected = true; });
    await button(page, "重试保存").click();
    await saved(page);
    const complete = await page.evaluate(() => window.faults.attempts);
    assert.equal(complete.length, 4);
    assert.equal(complete[2], failed.attempts[0]);
    assert.notEqual(JSON.parse(complete[3]).opId, JSON.parse(complete[2]).opId);
    assert.deepEqual((await read(page)).blocks.map(block => block.x), [4, 5]);
    assert.deepEqual(errors, []);
  });

  await scenario("capacity rejects the 25th edit while earlier steps stay in order", 0, async context => {
    const { page } = await open(context, base);
    await realFaults(page);
    await mode(page, "before");
    await inspect(page, 0);
    for (let i = 0; i < 24; i++) await (i % 2 ? erase(page) : place(page)).click();
    await held(page);
    await expect(status(page)).toHaveText("保存中 24 步");
    const target = place(page);
    await expect(target).toBeDisabled();
    const box = await target.boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page.locator(".toast")).toContainText("保存队列已满");
    assert.equal((await eventStats(page)).counters["inputRejected.overflow"], 1);
    assert.equal(await page.evaluate(() => window.faults.attempts.length), 1);
    await release(page);
    await saved(page);
    const { events } = await eventStats(page);
    assert.deepEqual(events.filter(event => event.name === "persisted").map(event => event.generation),
      Array.from({ length: 24 }, (_, i) => i + 2));
    assert.equal((await read(page)).head.generation, 25);
  });

  await scenario("remote commits first: discard two queued drafts and load the winner", 0, async context => {
    const { page: local } = await open(context, base);
    const { page: remote } = await open(context, base);
    await realFaults(local);
    await mode(local, "before");
    await inspect(local, 1);
    await place(local).click();
    await held(local);
    await inspect(local, 2);
    await place(local).click();
    await expect(status(local)).toHaveText("保存中 2 步");
    await inspect(remote, 3);
    await place(remote).click();
    await saved(remote);
    await expect(local.locator(".toast")).toContainText("本窗口已确认版本 1 · 未确认 2 步 · 数据库当前版本 2");
    await release(local);
    await expect(button(local, "重试保存")).toBeEnabled();
    const id = await local.evaluate(() => JSON.parse(window.faults.attempts[0]).opId);
    assert.deepEqual(await receipts(remote, [id]), [undefined]);
    assert.equal(await local.evaluate(() => window.faults.attempts.length), 1);
    await button(local, "丢弃未保存改动").click();
    await saved(local);
    const scene = await read(local);
    assert.equal(scene.head.generation, 2);
    assert.deepEqual(scene.blocks.map(block => block.x), [3]);
    assert.equal(await beforeUnload(local), false);
  });

  await scenario("lost response, delayed receipt and discard keep remote winner", 0, async context => {
    const { page: local } = await open(context, base);
    await realFaults(local);
    await mode(local, "lose");
    await inspect(local, 6);
    await place(local).click();
    await expect(status(local)).toHaveText("失败或冲突");
    assert(await beforeUnload(local));
    const { page: remote } = await open(context, base);
    await inspect(remote, 7);
    await place(remote).click();
    await saved(remote);
    await expect(local.locator(".toast")).toContainText("数据库当前版本 3");
    await local.evaluate(() => { window.faults.connected = true; });
    await button(local, "重试保存").click();
    await expect(local.locator(".toast")).toContainText("本窗口已确认版本 2 · 未确认 0 步 · 数据库当前版本 3");
    const { events } = await eventStats(local);
    const firstSend = events.find(event => event.name === "persistStart");
    const replay = events.find(event => event.name === "persistReplayed");
    assert.equal(replay.opId, firstSend.opId);
    assert.equal(replay.editId, firstSend.editId);
    assert.equal((await receipts(local, [replay.opId]))[0].after.generation, 2);
    assert.equal(await local.evaluate(() => window.faults.attempts.length), 1);
    await button(local, "载入已保存工程").click();
    await saved(local);
    await inspect(local, 7);
    await expect(erase(local)).toBeEnabled();
    assert.deepEqual((await read(local)).blocks.map(block => block.x), [6, 7]);
  });

  await scenario("an incorrect receipt ID leaves the draft pending until its durable receipt is recovered", 0, async context => {
    const { page, errors } = await open(context, base);
    await realFaults(page);
    await mode(page, "wrongReceiptId");
    await inspect(page, 6);
    await place(page).click();
    await expect(status(page)).toHaveText("失败或冲突");
    await expect(page.locator(".toast")).toContainText("工程提交回执与待保存改动不匹配");
    await expect(page.locator(".toast")).toContainText("本窗口已确认版本 1 · 未确认 1 步");
    assert(await beforeUnload(page));
    const opId = await page.evaluate(() => JSON.parse(window.faults.attempts[0]).opId);
    assert.equal((await receipts(page, [opId]))[0].after.generation, 2);
    await button(page, "重试保存").click();
    await saved(page);
    assert.equal(await page.evaluate(() => window.faults.attempts.length), 1);
    assert.equal(await beforeUnload(page), false);
    assert.deepEqual((await read(page)).blocks.map(block => block.x), [6]);
    assert.deepEqual(errors, []);
  });

  await scenario("confirmed copy preserves the current cursor, redo, and attachments without reopening the base", 0, async context => {
    const setup = await context.newPage();
    await setup.goto(base + "/queue-fixture");
    const id = "copy-source";
    const program = { marker: "program-" + "a".repeat(64), recipe: { code: "return 0;", seed: 1, parts: [] } };
    const inspection = { waypoints: [], supplies: {}, blocksPerMinute: 37 };
    await setup.evaluate(async ({ core, id, program, inspection }) => {
      const { SceneHistory, SceneOverlay } = await import(core);
      const { createProject } = await import("/src/storage.ts");
      const history = new SceneHistory();
      const overlay = new SceneOverlay(history);
      overlay.confirm(overlay.stageEdit({ blocks: [{ x: 1, y: 0, z: 0, state: "minecraft:stone" }],
        meta: { marker: program.marker } }));
      overlay.confirm(overlay.stageEdit({ blocks: [{ x: 2, y: 0, z: 0, state: "minecraft:glass" }] }));
      overlay.confirm(overlay.stageMove(1));
      await createProject({ id, title: "确认工程", updated: 1, expandable: true, origin: { projectId: "original", revision: 7 },
        size: { width: 8, height: 6, length: 4 }, inspection,
        programState: [{ ...program, owner: "source-owner", receipt: { projectId: id } }],
        snapshot: history.exportSnapshot(), blockRevision: history.blockRevision });
      localStorage.setItem("voxel:last-project", id);
    }, { core, id, program, inspection });
    await setup.close();

    const { page, errors } = await open(context, base);
    const original = await read(page, id);
    await realFaults(page);
    await button(page, "工程库").click();
    await button(page, "复制当前工程").click();
    await saved(page);
    await expect(page.locator(".project-title")).toHaveText("确认工程 · 副本");
    await expect(page.locator(".app-footer")).toContainText("建筑尺寸 8 × 6 × 4");
    await expect(button(page, "重做")).toBeEnabled();
    const { copyId, attempts, historyReads } = await page.evaluate(() => ({
      copyId: localStorage.getItem("voxel:last-project"), attempts: window.faults.attempts.map(encoded => JSON.parse(encoded)),
      historyReads: window.faults.historyReads ?? 0,
    }));
    assert.notEqual(copyId, id);
    assert.equal(historyReads, 0);
    assert.deepEqual(attempts.map(request => [request.projectId, request.mutation.kind]), [[id, "copy"]]);

    const copy = await read(page, copyId);
    assert.equal(copy.head.generation, 1);
    assert.equal(copy.head.summary.title, "确认工程 · 副本");
    assert.equal(copy.head.summary.expandable, true);
    assert.equal(copy.head.summary.archived, false);
    assert.deepEqual(copy.head.summary.origin, { projectId: id, revision: original.head.generation });
    for (const key of ["baseId", "headEditId", "latestEditId", "cursor", "revision", "blockRevision", "inspectionId", "programStateId"]) {
      assert.equal(copy.head[key], original.head[key], key);
    }
    assert.deepEqual(copy.blocks, original.blocks);
    assert.equal(copy.history, 1);
    assert.equal(copy.latest, 2);
    const record = await page.evaluate(async id => (await (await import("/src/storage.ts")).loadProjectScene(id)).record, copyId);
    assert.deepEqual(record.inspection, inspection);
    assert.deepEqual(record.programState, [program]);
    await button(page, "重做").click();
    await saved(page);
    const redone = await read(page, copyId);
    assert.equal(redone.head.generation, 2);
    assert.equal(redone.head.revision, original.head.revision + 1);
    assert.equal(redone.head.blockRevision, original.head.blockRevision + 1);
    assert.deepEqual(redone.blocks.map(block => block.x), [1, 2]);
    assert.deepEqual(await read(page, id), original);
    assert.deepEqual(errors, []);
  });

  await scenario("inspection cannot inherit a pending Undo's current-only admission", 0, async context => {
    const setup = await context.newPage();
    await setup.goto(base + "/queue-fixture");
    const id = "legacy-inspection";
    await setup.evaluate(async ({ core, id }) => {
      const { SceneHistory } = await import(core);
      const { projectRowsFromSnapshot, encodeProjectCommit } = await import("/src/projectPersistenceProtocol.ts");
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const history = new SceneHistory();
      for (let i = 0; i < 32_769; i++) {
        history.apply([{ x: 0, y: 0, z: 0, state: i % 2 ? "minecraft:glass" : "minecraft:stone" }]);
      }
      const summary = { title: id, updated: 1, size: { width: 1, height: 1, length: 1 } };
      const rows = projectRowsFromSnapshot(history.exportSnapshot(), { id, baseId: id, generation: 1, summary }, String);
      const result = await libraryStorage().commitProject(encodeProjectCommit({ formatVersion: 2, projectId: id, opId: "seed",
        expected: null, mutation: { kind: "create", ...rows } }));
      if (result.status !== "committed") throw Error("Legacy project creation failed");
      localStorage.setItem("voxel:last-project", id);
    }, { core, id });
    await setup.close();

    const { page, errors } = await open(context, base);
    await button(page, "三维视图").click();
    await button(page, "相机与导览").click();
    await realFaults(page);
    await mode(page, "after");
    await button(page, "撤销").click();
    await held(page);
    await button(page, "保存当前镜头").click();
    await expect(page.locator(".toast")).toContainText("Choose current-only export explicitly");
    await expect(page.locator(".build-tour-stops li")).toHaveCount(0);
    await expect(status(page)).toHaveText("保存中 1 步");
    await release(page);
    await saved(page);
    assert.equal(await beforeUnload(page), false);
    assert.equal(await page.evaluate(() => window.faults.attempts.length), 1);
    const { head } = await read(page, id);
    assert.equal(head.generation, 2);
    assert.equal(head.cursor, 32_768);
    assert.equal(head.inspectionId, null);
    assert.deepEqual(errors, []);
  });

  await scenario("two relative history clicks keep their order across a held portability check", 0, async context => {
    const setup = await context.newPage();
    await setup.goto(base + "/queue-fixture");
    const id = "relative-history";
    await setup.evaluate(async ({ core, id }) => {
      const { SceneHistory } = await import(core);
      const { createProject, saveAsset } = await import("/src/storage.ts");
      const history = new SceneHistory();
      const size = { width: 8, height: 4, length: 4 };
      const block = x => ({ x, y: 0, z: 0, state: "minecraft:stone" });
      history.apply([block(1)], [], { title: { before: "Start", after: "First" } });
      history.apply([block(2)], [], { title: { before: "First", after: "Second" } });
      history.restoreVersion(0);
      await createProject({ id, title: "Start", updated: 1, size, snapshot: history.exportSnapshot() });
      await saveAsset({ projectId: id, expectedGeneration: 1, title: "Stone", size, blocks: [block(1)] });
      localStorage.setItem("voxel:last-project", id);
    }, { core, id });
    await setup.close();

    const { page, errors } = await open(context, base);
    for (const [label, cursor, xs, title] of [["重做", 2, [1, 2], "Second"], ["撤销", 0, [], "Start"]]) {
      await page.reload();
      await saved(page);
      const before = await read(page, id);
      await page.evaluate(() => {
        const post = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function(task, ...args) {
          if (task.kind !== "preflight") return post.call(this, task, ...args);
          Worker.prototype.postMessage = post;
          window.releaseHistoryCheck = () => post.call(this, task, ...args);
        };
      });
      await button(page, label).click();
      await page.waitForFunction(() => Boolean(window.releaseHistoryCheck));
      await button(page, label).click();
      await expect(status(page)).toHaveText("保存中 2 步");
      assert.equal((await read(page, id)).head.generation, before.head.generation);
      await page.evaluate(() => window.releaseHistoryCheck());
      await saved(page);
      const after = await read(page, id);
      assert.equal(after.head.generation, before.head.generation + 2);
      assert.equal(after.head.revision, before.head.revision + 2);
      assert.equal(after.head.blockRevision, before.head.blockRevision + 2);
      assert.equal(after.history, cursor);
      assert.deepEqual(after.blocks.map(block => block.x), xs);
      await expect(page.locator(".project-title")).toHaveText(title);
      assert.equal(after.head.summary.title, title);
    }
    assert.deepEqual(errors, []);
  });

  await scenario("Agent project tools select and delete projects and create a fallback when empty", 0, async context => {
    const page = await context.newPage();
    await page.goto(base + "/queue-fixture");
    const result = await page.evaluate(async core => {
      const { SceneHistory } = await import(core);
      const { createProject, loadProjectScene, readProjectHead } = await import("/src/storage.ts");
      const { runProjectTool } = await import("/src/agentProjects.ts");
      const projects = [
        { id: "select", title: "Select", updated: 10 },
        { id: "delete", title: "Delete", updated: 11 },
        { id: "fallback", title: "Fallback", updated: 12 },
      ];
      const snapshot = new SceneHistory([{ x: 1, y: 1, z: 1, state: "minecraft:stone" }]).exportSnapshot();
      await Promise.all(projects.map(value => createProject({
        ...value, snapshot, size: { width: 4, height: 4, length: 4 },
      })));
      let active = await loadProjectScene("fifo");
      const host = {
        current: () => ({ projectScene: active, projectId: active.head.id, revision: active.head.generation, contextRevision: 1 }),
        activate: async id => active = await loadProjectScene(id),
        deleted: async () => {},
        confirmDelete: () => true,
      };
      const call = (name, args) => runProjectTool(name, { ...args, expectedProjectId: active.head.id,
        expectedRevision: active.head.generation, expectedContextRevision: 1 }, host);
      const listed = await call("project.list", {});
      const selected = await call("project.select", { id: projects[0].id });
      const removedOther = await call("project.delete", { id: projects[1].id, name: projects[1].title });
      const fallback = await call("project.delete", { id: projects[0].id, name: projects[0].title });
      const blocks = active.history.blocks();
      await call("project.delete", { id: "fifo", name: "FIFO 工程" });
      const created = await call("project.delete", { id: "fallback", name: "Fallback" });
      return { listed, selected, removedOther, fallback, blocks, created, active: active.head,
        removed: await Promise.all([...projects.map(({ id }) => id), "fifo"].map(readProjectHead)) };
    }, core);
    assert.deepEqual(result.listed.projects.slice(0, 3).map(({ id }) => id), ["fallback", "delete", "select"]);
    assert.deepEqual([result.selected.projectId, result.selected.revision, result.selected.switched], ["select", 1, true]);
    assert.equal(result.removedOther.deleted, true);
    assert.deepEqual([result.fallback.projectId, result.fallback.revision, result.fallback.switched, result.fallback.deleted],
      ["fallback", 1, true, true]);
    assert.deepEqual(result.removed, [undefined, undefined, undefined, undefined]);
    assert.deepEqual(result.blocks, [{ x: 1, y: 1, z: 1, state: "minecraft:stone" }]);
    assert.equal(result.created.projectId, result.active.id);
    assert.equal(result.active.generation, 1);
    assert.equal(result.active.summary.expandable, true);
  });

  await scenario("closing an in-flight window keeps only its durable first step", 0, async context => {
    const { page: local } = await open(context, base);
    await realFaults(local);
    await mode(local, "after");
    await inspect(local, 8);
    await place(local).click();
    await held(local);
    await inspect(local, 9);
    await place(local).click();
    await expect(status(local)).toHaveText("保存中 2 步");
    const opId = await local.evaluate(() => JSON.parse(window.faults.attempts[0]).opId);
    assert(await beforeUnload(local));
    const { page: remote } = await open(context, base);
    assert.equal((await receipts(remote, [opId]))[0].after.generation, 2);
    await local.close({ runBeforeUnload: false });
    await remote.reload();
    await saved(remote);
    const confirmed = await read(remote);
    assert.equal(confirmed.head.generation, 2);
    assert.deepEqual(confirmed.blocks.map(block => block.x), [8]);
    assert.equal(await beforeUnload(remote), false);
  });
});
