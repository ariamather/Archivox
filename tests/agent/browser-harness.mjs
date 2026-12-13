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
import { closeTestRelay, startTestRelay } from "../support/test-host.mjs";

const require = createRequire(import.meta.url);
const playwrightPath = process.env.PLAYWRIGHT_PATH ?? "playwright";
const { chromium } = require(playwrightPath);
const { expect } = require(playwrightPath + "/test");
export { expect };

const oauthGrantLabel = "改用 OAuth 配对码";
export const button = (page, name) => page.getByRole("button", {
  // Existing fixtures use the original label to select OAuth.
  name: name === "生成配对码" ? oauthGrantLabel : name,
  exact: true,
});
export const saved = (page) => expect(page.locator(".save-status")).toHaveText("已存于本机");
export const directGrantButton = page => button(page, "授权 4 小时并复制");
export const oauthGrantButton = page => button(page, oauthGrantLabel);

export async function exportSnapshot(page) {
  await saved(page);
  await button(page, "更多导出选项").click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: /便携工程包 \(\.voxelproj\)/ }).click();
  return decodeProjectFile(await readFile(await (await download).path())).snapshot;
}

export async function authorizeWorkspace(page, base, title, options) {
  await oauthGrantButton(page).click();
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

export async function requestDirectGrant(page, base, activate = () => directGrantButton(page).click()) {
  const before = Date.now();
  const [response] = await Promise.all([
    page.waitForResponse(response => response.url() === base + "/studio/connect" && response.status() === 201),
    activate(),
  ]);
  const grant = await response.json();
  assert.equal(response.request().postDataJSON().authMode, "direct");
  assert.equal(grant.authMode, "direct");
  assert.ok(typeof grant.accessToken === "string" && grant.accessToken.length > 0, "Relay should issue a synthetic bearer");
  assert.equal("code" in grant, false);
  assert.equal(grant.expiresAt - grant.claimBy, (4 * 60 - 5) * 60_000);
  assert.ok(grant.expiresAt >= before + 4 * 60 * 60_000);
  assert.ok(grant.expiresAt <= Date.now() + 4 * 60 * 60_000);
  return { ...grant, lease: response.request().postDataJSON().lease };
}

export async function copiedDirectToken(page, base, { accessToken, lease }) {
  const read = () => page.evaluate(() => window.testClipboard.text);
  await expect.poll(async () => (await read()).includes(accessToken), { message: "Clipboard should receive the direct bearer" }).toBe(true);
  const prompt = await read();
  for (const required of [base + "/mcp", "Authorization", "Bearer", "scene_state"]) {
    assert.ok(prompt.includes(required), `Direct instructions should include ${required}`);
  }
  assert.equal(prompt.includes(lease), false, "Direct instructions must keep the window lease private");
  assert.equal(prompt.includes("/studio/"), false);
  await page.evaluate(() => { window.testClipboard.text = ""; });
  const offset = prompt.indexOf(accessToken);
  return prompt.slice(offset, offset + accessToken.length);
}

export async function authorizeDirectWorkspace(page, base) {
  await captureTestClipboard(page);
  const grant = await requestDirectGrant(page, base);
  return workspaceClient(base, await copiedDirectToken(page, base, grant));
}

export async function workspaceClient(base, token) {
  async function rpc(method, params) {
    const response = await jsonPost("/mcp", { jsonrpc: "2.0", id: randomUUID(), method, params },
      { Authorization: "Bearer " + token, "MCP-Protocol-Version": "2025-11-25" }, base);
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.equal(body.includes(token), false, "Tool responses must never echo credentials");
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

export async function withStudioBrowser(test, { mode } = {}) {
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
    relay = await startTestRelay({ serveUi });
    browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
    await test(browser, relay.base, build);
  } finally {
    try {
      await browser?.close();
    } finally {
      try { if (relay) await closeTestRelay(relay); }
      finally { await rm(scratch, { recursive: true, force: true }); }
    }
  }
}
