import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { button, captureTestClipboard, expect, localWorkspace, saved, workspaceClient } from "./browser-harness.mjs";
import { jsonPost } from "./mcp-browser.cjs";

const titleOf = page => page.locator(".project-title").innerText();
const paused = page => page.getByText("本地 MCP 已暂停。", { exact: true });
const closePath = "/studio/close";
const unavailability = async api => {
  assert.equal((await api.read("scene_state", {}, true)).error.code, "studio_unavailable");
  assert.equal((await api.read("edit_receipt", { opId: "offline-read" }, true)).error.code, "studio_unavailable");
};
const project = (api, action, args = {}) => api.read("domain_call", { domain: "project", action, args });

function waitStudio(page, base, path, status) {
  return page.waitForResponse(response => response.request().method() === "POST" &&
    response.url() === base + path && response.status() === status);
}

async function open(context, url) {
  const page = await context.newPage();
  await page.goto(url);
  await saved(page);
  return page;
}

async function pause(page, base) {
  await Promise.all([waitStudio(page, base, closePath, 204), button(page, "暂停本地 MCP").click()]);
  await expect(paused(page)).toBeAttached();
}

async function checkClipboard(page, base) {
  await captureTestClipboard(page, { deny: true });
  await button(page, "复制地址").click();
  await expect(page.getByText("无法写入剪贴板，请选中地址复制。")).toBeVisible();
  await expect(page.locator(".relay-address")).toHaveText(base + "/mcp");
  await expect(page.getByLabel("配对码")).toHaveCount(0);
  await page.evaluate(() => { window.testClipboard.deny = false; });
  await button(page, "复制地址").click();
  await expect.poll(() => page.evaluate(() => window.testClipboard.text)).toBe(base + "/mcp");
  assert.equal(await page.evaluate(() => window.testClipboard.writes), 2);
}

async function clipboardAndSiblingPause(browser, base) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const page = await open(context, base);
    const api = await localWorkspace(page, base);
    const original = await api.read("scene_state");
    await checkClipboard(page, base);
    const sibling = await open(context, base);
    await expect(sibling.getByText("正在核对残留租约…")).toBeAttached();
    await pause(page, base);
    await expect(paused(sibling)).toBeAttached();
    await unavailability(api);
    await sibling.reload();
    await saved(sibling);
    await expect(paused(sibling)).toBeAttached();
    await button(page, "恢复本地 MCP").click();
    await localWorkspace(page, base, original.name);
    await expect(paused(sibling)).toBeAttached();
    assert.equal((await api.read("scene_state")).projectId, original.projectId);
    await pause(page, base);
    await unavailability(api);
  } finally { await context.close(); }
}

async function lateRegistration(browser, base) {
  const context = await browser.newContext();
  const reply = Promise.withResolvers();
  const release = Promise.withResolvers();
  try {
    const page = await context.newPage();
    const path = base + "/studio/connect";
    await page.route(path, async route => {
      const response = await route.fetch();
      reply.resolve({ status: response.status(), lease: route.request().postDataJSON().lease });
      await release.promise;
      await route.fulfill({ response }).catch(() => {});
    }, { times: 1 });
    await page.goto(base);
    await saved(page);
    const { status, lease } = await reply.promise;
    assert.equal(status, 201);
    const closed = waitStudio(page, base, closePath, 204);
    await button(page, "暂停本地 MCP").click();
    release.resolve();
    assert.ok((await closed).request().postDataJSON().lease === lease, "only the pending lease is released");
    await unavailability(await workspaceClient(base));
    await button(page, "恢复本地 MCP").click();
    await localWorkspace(page, base);
    await pause(page, base);
  } finally {
    release.resolve();
    await context.close();
  }
}

async function oldHealthAndFailedPoll(browser, base) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const health = base + "/health";
    await page.route(health, route => route.fulfill({ json: { ok: true, service: "voxel-studio-relay" } }));
    const registrations = [];
    page.on("request", request => {
      if (request.url() === base + "/studio/connect") registrations.push(request.postDataJSON().protocol);
    });
    await page.goto(base);
    await saved(page);
    await expect(page.getByText("中继版本或部署入口不匹配，请检查配置。")).toBeVisible();
    assert.deepEqual(registrations, []);
    await page.unroute(health);
    const polls = base + "/studio/poll";
    await page.route(polls, route => route.abort("connectionreset"), { times: 1 });
    const failed = page.waitForEvent("requestfailed", { predicate: request => request.url() === polls });
    await button(page, "重试").click();
    await failed;
    await localWorkspace(page, base);
    assert.deepEqual(registrations, [2], "a transient poll failure should retain the registration");
    await pause(page, base);
  } finally { await context.close(); }
}

async function windowClose(browser, { base, server }) {
  const context = await browser.newContext();
  const closed = Promise.withResolvers();
  const track = (request, response) => {
    if (request.method === "POST" && request.url === closePath) {
      response.once("finish", () => closed.resolve(response.statusCode));
    }
  };
  try {
    const parent = await context.newPage();
    await parent.goto(base + "/render.html");
    const [page] = await Promise.all([context.waitForEvent("page"), parent.evaluate(base => { window.open(base); }, base)]);
    const api = await localWorkspace(page, base);
    server.on("request", track);
    const pageClosed = page.waitForEvent("close");
    await page.evaluate(() => window.close()).catch(() => {});
    await pageClosed;
    await expect.poll(() => api.read("scene_state", {}, true).then(result => result.error.code).catch(() => null))
      .toBe("studio_unavailable");
    assert.equal(await Promise.race([closed.promise, new Promise(resolve => setTimeout(resolve, 3_000, "no close received"))]), 204);
    await unavailability(api);
  } finally {
    server.off("request", track);
    await context.close();
  }
}

async function holdSwitchResult(page, base, api, args) {
  const posted = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route(base + "/studio/result", async route => {
    const body = route.request().postDataJSON();
    if (!body.result?.switched) return route.continue();
    posted.resolve();
    await release.promise;
    await route.continue();
  });
  const selecting = project(api, "select", args);
  void selecting.catch(() => {});
  try {
    await posted.promise;
    assert.equal((await api.read("scene_state", {}, true)).error.code, "studio_busy");
  } finally {
    release.resolve();
  }
  return selecting;
}

async function projectSwitch(browser, base) {
  const context = await browser.newContext();
  try {
    const page = await open(context, base);
    const api = await localWorkspace(page, base);
    const original = await api.read("scene_state");
    const name = "本机切换验收";
    const size = { width: 44, height: 24, length: 36 };
    const created = await project(api, "create", { opId: randomUUID(), guards: original.guards, name, size });
    assert.equal(created.switched, true);
    const current = await api.read("scene_state");
    assert.equal(current.projectId, created.projectId);
    assert.deepEqual(current.dimensions, size);
    page.once("dialog", dialog => dialog.dismiss());
    const cancelled = await project(api, "delete", { opId: randomUUID(), guards: current.guards, id: current.projectId, name });
    assert.deepEqual(cancelled, { deleted: false, projectId: current.projectId });
    assert.deepEqual((await api.read("scene_state")).guards, current.guards);
    const args = { opId: randomUUID(), guards: current.guards, id: original.projectId };
    const selected = await holdSwitchResult(page, base, api, args);
    assert.equal(selected.projectId, original.projectId);
    assert.equal(await titleOf(page), original.name);
    assert.equal((await api.read("scene_state")).projectId, original.projectId);
    assert.equal((await project(api, "select", args)).switched, false);
    await pause(page, base);
  } finally { await context.close(); }
}

export async function verifyLocalEndpoint(browser, base, url) {
  const context = await browser.newContext();
  try {
    const page = await open(context, url);
    await localWorkspace(page, base);
    await checkClipboard(page, base);
    await pause(page, base);
  } finally { await context.close(); }
}

export async function verifyLocalMcp(browser, relay) {
  const { base } = relay;
  await clipboardAndSiblingPause(browser, base);
  await lateRegistration(browser, base);
  await oldHealthAndFailedPoll(browser, base);
  await windowClose(browser, relay);
  await projectSwitch(browser, base);
  const response = await jsonPost("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" },
    { "MCP-Protocol-Version": "2025-11-25" }, base);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).result.tools.length, 13);
  console.log("Local MCP passed: pure URL, clipboard denial, sibling pause, delayed registration, old protocol, poll recovery, close and project handoff.");
}
