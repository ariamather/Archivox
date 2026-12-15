import { writeVerifyMarker } from "../verify-marker.mjs";
import assert from "node:assert/strict";
import { authorizeWorkspace, button, expect, saved, withStudioBrowser } from "./browser-harness.mjs";

const title = "云杉小屋";
const privateText = "私人便签";
const firstText = "第一条协作请求，没有参考标记。";
const delayedText = "切换工程时尚未写完的请求";
const laterProject = "请求写入隔离验收";
const requests = page => page.getByRole("list", { name: "已提交的协作请求" });
const editor = page => page.getByRole("textbox", { name: "给 Agent 的协作请求" });

async function seedPrivateNote(page) {
  await page.evaluate(text => new Promise((resolve, reject) => {
    const open = indexedDB.open("archivox-2-agent");
    open.onupgradeneeded = () => open.transaction.abort();
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("notes", "readwrite");
      tx.objectStore("notes").add({ id: "private-note", projectId: "starter", created: 1, text });
      tx.onabort = () => { db.close(); reject(tx.error); };
      tx.oncomplete = () => { db.close(); resolve(); };
    };
  }), privateText);
}

async function start(page, base) {
  await page.goto(base);
  await saved(page);
}

async function submitRequest(page, text) {
  await editor(page).fill(text);
  await button(page, "提交协作请求").click();
  await expect(editor(page)).toHaveValue("");
  await expect(requests(page).getByText(text, { exact: true })).toBeVisible();
  return requests(page).getByRole("listitem").filter({ hasText: text }).getByLabel("请求 ID").textContent();
}

async function withholdFirstWrite(page) {
  await page.evaluate(() => {
    const original = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function(stores, mode, options) {
      if (Array.isArray(stores) && stores.includes("build-requests") && mode === "readwrite") {
        IDBDatabase.prototype.transaction = original;
        throw new DOMException("测试存储写入失败", "QuotaExceededError");
      }
      return original.call(this, stores, mode, options);
    };
  });
}

async function holdRequestTransaction(page, store = "build-requests") {
  await page.evaluate(async store => new Promise((resolve, reject) => {
    const open = indexedDB.open("archivox-2-agent");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(store, "readwrite");
      let stopped = false;
      window.releaseRequestTransaction = () => { stopped = true; };
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => db.close();
      function keepOpen() {
        if (!stopped) tx.objectStore(store).get("transaction-lease").onsuccess = keepOpen;
      }
      tx.objectStore(store).get("transaction-lease").onsuccess = () => { keepOpen(); resolve(); };
    };
  }), store);
}

await withStudioBrowser(async (browser, base) => {
  const workspace = await browser.newContext();
  const first = await workspace.newPage();
  await start(first, base);
  await expect(editor(first)).toBeVisible();
  await seedPrivateNote(first);
  await expect(first.getByText(privateText, { exact: true })).toHaveCount(0);
  await expect.poll(() => first.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open("archivox-2-agent");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const note = db.transaction("notes").objectStore("notes").get("private-note");
      note.onerror = () => { db.close(); reject(note.error); };
      note.onsuccess = () => { db.close(); resolve({ version: db.version, note: note.result }); };
    };
  }))).toEqual({ version: 1, note: { id: "private-note", projectId: "starter", created: 1, text: privateText } });

  await withholdFirstWrite(first);
  await editor(first).fill(firstText);
  await button(first, "提交协作请求").click();
  await expect(first.getByRole("alert")).toContainText("测试存储写入失败");
  await expect(editor(first)).toHaveValue(firstText);
  const oldId = await submitRequest(first, firstText);
  const initial = await authorizeWorkspace(first, base, title);
  const original = await initial.read("scene_context");
  await initial.call("domain_call", { domain: "inbox", action: "complete", args: { opId: crypto.randomUUID(), guards: { projectId: original.projectId, revision: original.revision, contextRevision: original.contextRevision }, ids: [oldId] } });

  const second = await workspace.newPage();
  await start(second, base);
  const siblingText = "另一窗口同时提交的请求";
  const ids = await Promise.all([submitRequest(first, "同一工程窗口一"), submitRequest(second, siblingText)]);
  assert.notEqual(ids[0], ids[1]);
  await expect(requests(first).getByText(siblingText, { exact: true })).toBeVisible();
  for (let index = 4; index <= 17; index++) await submitRequest(first, `协作请求 ${index}`);
  await expect(requests(first).getByRole("listitem")).toHaveCount(16);
  await button(first, "查看更早的请求").click();
  await expect(requests(first).getByText(firstText, { exact: true })).toBeVisible();
  await expect(requests(first).getByLabel("请求 ID")).toHaveText(oldId);
  await button(first, "返回最近请求").click();
  await expect(requests(first).getByRole("listitem")).toHaveCount(16);

  await first.reload();
  await saved(first);
  await expect(requests(first).getByRole("listitem")).toHaveCount(16);
  let mcp = await authorizeWorkspace(first, base, title);
  let context = await mcp.read("scene_context");
  assert.equal(context.requests.length, 16);
  assert.equal(context.voxelStudio.requestCount, 17);
  assert(!context.requests.some(({ id, text }) => id === oldId || text === privateText));
  assert.deepEqual(await mcp.read("domain_call", { domain: "inbox", action: "marks", args: { requestId: oldId, format: "cells" } }),
    { requestId: oldId, format: "cells", cells: 0, total: 0, offset: 0, items: [], nextOffset: null });

  await holdRequestTransaction(second, "build-request-scopes");
  try {
    await first.evaluate(() => {
      const original = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function(stores, mode, options) {
        if (Array.isArray(stores) && stores.includes("build-request-scopes") && (!mode || mode === "readonly")) {
          window.startedRequestScopeRead = true;
          IDBDatabase.prototype.transaction = original;
        }
        return original.call(this, stores, mode, options);
      };
    });
    const readInFlight = mcp.read("domain_call", { domain: "inbox", action: "marks", args: { requestId: oldId, format: "cells" } }, true);
    await first.waitForFunction(() => window.startedRequestScopeRead === true);
    await button(first, "断开连接").click();
    const revoked = await readInFlight;
    assert.equal(revoked.error.code, "window_closed");
    assert.equal(revoked.items, undefined);
  } finally { await second.evaluate(() => window.releaseRequestTransaction()); }
  mcp = await authorizeWorkspace(first, base, title);
  context = await mcp.read("scene_context");

  await editor(first).fill(delayedText);
  await button(first, "提交协作请求").click();
  await expect(first.getByRole("alert")).toContainText("已达 16 条");
  await expect(editor(first)).toHaveValue(delayedText);
  await mcp.call("domain_call", { domain: "inbox", action: "complete", args: { opId: crypto.randomUUID(), guards: { projectId: context.projectId, revision: context.revision, contextRevision: context.contextRevision }, ids: [context.requests[0].id] } });
  await holdRequestTransaction(second);
  try {
    await button(first, "提交协作请求").click();
    await expect(editor(first)).toBeDisabled();
    await button(first, "工程库").click();
    await button(first, "新建工程").click();
    await first.getByLabel("名称").fill(laterProject);
    await button(first, "创建工程").click();
    await expect(first.getByRole("heading", { name: laterProject, exact: true })).toBeVisible();
    await saved(first);
  } finally { await second.evaluate(() => window.releaseRequestTransaction()); }
  await expect(requests(second).getByText(delayedText, { exact: true })).toBeVisible();
  const other = await authorizeWorkspace(first, base, laterProject);
  assert.deepEqual((await other.read("scene_context")).requests, []);
  const foreign = (await other.read("domain_call", { domain: "inbox", action: "marks", args: { requestId: oldId } }, true)).error;
  const nonexistent = (await other.read("domain_call", { domain: "inbox", action: "marks", args: { requestId: "b897b46a-670b-4357-b27d-ccab02414ea9" } }, true)).error;
  assert.equal(foreign.code, "request_not_found");
  assert.deepEqual(foreign, nonexistent);
  console.log("Chrome: fresh agent database, private note isolation, retry, paging/reload, empty marks, authorization revoked during read, and identical foreign/missing errors passed.");
}, { hostedOAuth: true });

await writeVerifyMarker(import.meta.url);
