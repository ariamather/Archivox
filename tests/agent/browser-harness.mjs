import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readStudioBuild } from "../../apps/web/server.mjs";
import { decodeProjectFile } from "../../packages/project-file/src/index.ts";
import { authorizeInBrowser, jsonPost } from "./mcp-browser.cjs";
import { closeTestRelay, startTestWebRelay } from "../support/test-host.mjs";

const require = createRequire(import.meta.url);
const playwrightPath = process.env.PLAYWRIGHT_PATH ?? "playwright";
const { chromium } = require(playwrightPath);
const { expect } = require(playwrightPath + "/test");
export { expect };

export const button = (page, name) => page.getByRole("button", { name, exact: true });
export const saved = page => expect(page.locator(".save-status")).toHaveText("已存于本机");

export async function exportSnapshot(page) {
  await saved(page);
  await button(page, "更多导出选项").click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: /便携工程包 \(\.voxelproj\)/ }).click();
  return decodeProjectFile(await readFile(await (await download).path())).snapshot;
}

export async function authorizeWorkspace(page, base, title, options) {
  await button(page, "生成配对码").click();
  const pairing = page.getByLabel("配对码", { exact: true });
  await expect(pairing).toHaveText(/^[0-9A-F]{5}-[0-9A-F]{5}$/);
  const token = await authorizeInBrowser(page.context(), await pairing.textContent(), title, base, options);
  await expect(page.getByText("已连接此工程")).toBeVisible();
  return workspaceClient(base, token);
}

export async function captureTestClipboard(page, { deny = false } = {}) {
  // Keep synthetic prompts inside the browser fixture. Never write to the host clipboard.
  await page.evaluate(deny => {
    window.testClipboard = { deny, writes: 0, text: "" };
    navigator.clipboard.writeText = async text => {
      const clipboard = window.testClipboard;
      clipboard.writes++;
      if (clipboard.deny) throw new DOMException("Test clipboard denied", "NotAllowedError");
      clipboard.text = text;
    };
  }, deny);
}

export async function localWorkspace(page, base, title) {
  await saved(page);
  const heading = page.locator(".project-title");
  title ??= await heading.innerText();
  await expect(heading).toHaveText(title);
  const projectId = await page.evaluate(() => localStorage.getItem("voxel:last-project"));
  assert.ok(projectId, "Studio should have published its current project ID");
  await expect(page.getByText("本机 MCP 已就绪", { exact: true })).toBeAttached({ timeout: 20_000 });
  const client = await workspaceClient(base);
  const scene = await client.read("scene_state");
  assert.equal(scene.projectId, projectId);
  assert.equal(scene.name, title);
  return client;
}

export async function workspaceClient(base, token) {
  async function rpc(method, params) {
    const response = await jsonPost("/mcp", { jsonrpc: "2.0", id: randomUUID(), method, params },
      { "MCP-Protocol-Version": "2025-11-25", ...(token && { Authorization: "Bearer " + token }) }, base);
    assert.equal(response.status, 200);
    const body = await response.text();
    if (token) assert.equal(body.includes(token), false, "Tool responses must never echo credentials");
    const envelope = JSON.parse(body);
    assert.ok(envelope.result, JSON.stringify(envelope.error));
    return envelope.result;
  }
  async function call(name, args = {}, expectedError = false) {
    const result = await rpc("tools/call", { name, arguments: args });
    assert.equal(Boolean(result.isError), expectedError, `${name}: ${JSON.stringify(result.structuredContent)}`);
    return result;
  }
  const read = async (...args) => (await call(...args)).structuredContent;
  const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "voxel-browser-acceptance", version: "1" } });
  assert.equal(init.protocolVersion, "2025-11-25");
  return { rpc, call, read, token };
}

export async function openWorkflow(client, graph, { humanApproval } = {}) {
  const { guards } = await client.read("scene_state");
  return client.read("domain_call", { domain: "workflow", action: "create", args: {
    opId: randomUUID(), guards, graph, ...(humanApproval !== undefined && { humanApproval }),
  } });
}

export async function composePlannedWhole(board) {
  await button(board, "空白画布").click();
  const library = board.getByRole("region", { name: "工作流模块库" });
  for (const label of ["全幅地块导引", "整栋施工", "验收并提交"]) {
    await button(board, "+ 加入画布").click();
    await button(library, "加入 " + label).click();
  }
  await button(board, "适应画布").click();
  for (const [from, to, type] of [
    ["plan.plot", "build.whole", "MACRO_GUIDES"],
    ["build.whole", "review.finish", "CANDIDATE_SCENE"],
    ["review.finish", "build.whole", "INSPECTION_REPORT"],
  ]) {
    const socket = (id, side) => board.locator(`[data-node-id="${id}"][data-port-direction="${side}"][data-port-type="${type}"]`);
    await socket(from, "output").click();
    await socket(to, "input").click();
    await expect(board.locator(`[data-workflow-edge="${from}:${to}:${type}"]`)).toHaveCount(1);
  }
}

function loopbackOrigin(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") && parsed.port) {
      return parsed.origin;
    }
  } catch { /* Ignore non-HTTP pages such as about:blank. */ }
}

async function releaseLocalPage(page) {
  if (page.isClosed()) return;
  const origin = loopbackOrigin(page.url());
  if (!origin) return;
  await page.goto("about:blank", { waitUntil: "commit", timeout: 2_000 }).catch(() => {});
  const deadline = Date.now() + 1_500;
  while (Date.now() < deadline) {
    try {
      const response = await jsonPost("/mcp", { jsonrpc: "2.0", id: "release-check", method: "tools/call", params: { name: "scene_state", arguments: {} } },
        { "MCP-Protocol-Version": "2025-11-25" }, origin);
      const body = await response.json().catch(() => null);
      if (body?.result?.structuredContent?.error?.code === "studio_unavailable") return;
    } catch { return; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

function wrapLocalContext(context) {
  const wrapPage = page => {
    const close = page.close.bind(page);
    page.close = async (...args) => {
      await releaseLocalPage(page);
      return close(...args);
    };
    return page;
  };
  const newPage = context.newPage.bind(context);
  context.newPage = async (...args) => wrapPage(await newPage(...args));
  const close = context.close.bind(context);
  context.close = async (...args) => {
    for (const page of context.pages()) await releaseLocalPage(page);
    return close(...args);
  };
  return context;
}

function wrapLocalBrowser(browser) {
  const newContext = browser.newContext.bind(browser);
  const newPage = browser.newPage.bind(browser);
  return new Proxy(browser, {
    get(target, prop, receiver) {
      if (prop === "newContext") return async (...args) => wrapLocalContext(await newContext(...args));
      if (prop === "newPage") return async (...args) => {
        const page = await newPage(...args);
        const close = page.close.bind(page);
        page.close = async (...closeArgs) => {
          await releaseLocalPage(page);
          return close(...closeArgs);
        };
        return page;
      };
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export async function withStudioBrowser(test, { mode, hostedOAuth = false } = {}) {
  const scratch = await mkdtemp(join(tmpdir(), "voxel-browser-acceptance-"));
  let browser;
  let relay;
  try {
    const build = process.env.VOXEL_STUDIO_BUILD ?? join(scratch, "build");
    if (!process.env.VOXEL_STUDIO_BUILD) {
      const studio = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
      const vite = join(dirname(require.resolve("vite/package.json", { paths: [studio] })), "bin", "vite.js");
      const viteArgs = [vite, "build", "--outDir", build, "--emptyOutDir"];
      if (mode) viteArgs.push("--mode", mode);
      execFileSync(process.execPath, viteArgs, { cwd: studio, stdio: "inherit" });
    }
    const serveUi = await readStudioBuild(build);
    relay = await startTestWebRelay({ serveUi, hostedOAuth });
    browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
    await test(hostedOAuth ? browser : wrapLocalBrowser(browser), relay.base, build);
  } finally {
    try {
      await browser?.close();
    } finally {
      try { if (relay) await closeTestRelay(relay); }
      finally { await rm(scratch, { recursive: true, force: true }); }
    }
  }
}
