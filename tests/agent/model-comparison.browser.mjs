// Run one case in a clean Studio using either the workbench or a real, isolated Claude Code process.
// API uses the expressly configured BYOK base. The isolated CLI is restricted to a loopback service.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { houseTask, matchingHouseCells } from "./house-provider.browser.mjs";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { authoredShellGraph } from "../studio/workflow-semantic-fixtures.mjs";
import { authorizeWorkspace, button, expect, exportSnapshot, openWorkflow, saved, withStudioBrowser } from "./browser-harness.mjs";
import { writeVerifyMarker } from "../verify-marker.mjs";

const [arm, scenario, roofFile] = process.argv.slice(2);
if (scenario === "free_walk_repair") {
  const { compareFreeWalk } = await import("./free-walk-repair.browser.mjs");
  const options = process.argv.slice(4);
  if (process.env.VOXEL_VERIFY_RUN_DIR && !options.includes("--report")) {
    options.push("--report", join(process.env.VOXEL_VERIFY_RUN_DIR, "free-walk-repair.json"));
  }
  await compareFreeWalk(arm, options);
  if (!process.exitCode && options.includes("--fixture")) await writeVerifyMarker(import.meta.url, undefined, "free-walk-model-fixture");
} else await compareModels();

async function compareModels() {
const prompts = {
  roof: "把选区内的 minecraft:spruce_stairs 换成 minecraft:dark_oak_stairs。保留朝向。",
  house: houseTask,
  workflow: "在空工程用标准 plan.brief–review.interior 工作流建两层木石工坊，含楼梯、阁楼和有工作台的一楼工作间。请在 review.interior 查看室内图，退回 build.interior 将一楼工作间的工作台改成书架，保留楼梯和阁楼，再看新候选图完成。plan.shell 和 plan.rooms 的规划由用户批准。"
};
assert.ok(["api", "claude"].includes(arm) && Object.hasOwn(prompts, scenario));
if (scenario === "roof") assert.ok(roofFile, "Supply the roof fixture as the third argument.");
const endpoint = new URL(process.env.STUDIO_MODEL_BASE_URL || process.env.STUDIO_MODEL_ENDPOINT);
endpoint.pathname = endpoint.pathname.replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
const local = endpoint.hostname === "127.0.0.1" && endpoint.protocol === "http:";
assert.ok((local || endpoint.protocol === "https:" && (arm === "api" || endpoint.href === "https://api.deepseek.com/v1")) &&
  !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash);
if (process.env.STUDIO_MODEL_BASE_URL && process.env.STUDIO_MODEL_ENDPOINT) {
  const configured = new URL(process.env.STUDIO_MODEL_ENDPOINT);
  configured.pathname = configured.pathname.replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
  assert.equal(configured.href, endpoint.href);
}
const model = process.env.STUDIO_MODEL_ID;
assert.ok(model);
const stats = { arm, scenario, model, tools: [], requests: 0, errors: [], nodes: [], inputTokens: 0, outputTokens: 0 };
const task = prompts[scenario];
const started = Date.now();
const errorCode = message => {
  const secret = process.env.STUDIO_MODEL_KEY;
  return (secret ? String(message).replaceAll(secret, "[redacted]") : String(message)).replace(/\s+/g, " ").slice(0, 180);
};

// The CLI receives a one-run token. Only messages/count_tokens and messages for the selected model
// can reach the authorized official endpoint. Do not persist headers or conversation bodies.
async function startMessagesGateway() {
  const password = randomUUID();
  const gateway = createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url, "http://127.0.0.1");
      if (req.method !== "POST" || !["/v1/messages", "/v1/messages/count_tokens"].includes(pathname) ||
          !(req.headers["x-api-key"] === password || req.headers.authorization === "Bearer " + password)) {
        res.writeHead(403).end(); return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      if (JSON.parse(body).model !== model) { res.writeHead(403).end(); return; }
      if (pathname === "/v1/messages") {
        if (stats.requests >= 20) {
          stats.errors.push("20 model requests reached");
          res.writeHead(403).end();
          return;
        }
        stats.requests++;
      }
      const reply = await fetch("https://api.deepseek.com/anthropic" + pathname, { method: "POST", redirect: "error",
        headers: { "Content-Type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": process.env.STUDIO_MODEL_KEY },
        body, signal: AbortSignal.timeout(150_000) });
      if (!reply.ok) stats.errors.push("HTTP " + reply.status);
      res.writeHead(reply.status, { "Content-Type": reply.headers.get("content-type") || "application/json" });
      if (reply.body) await pipeline(Readable.fromWeb(reply.body), res);
      else res.end();
    } catch { if (!res.headersSent) res.writeHead(502); res.end(); }
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  return { password, origin: "http://127.0.0.1:" + gateway.address().port, close: () => {
    gateway.closeAllConnections(); gateway.close();
  } };
}

await withStudioBrowser(async (browser, base) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 930 } });
  const page = await context.newPage();
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await page.goto(base);
  await saved(page);
  const title = scenario === "roof" ? "云杉小屋 · 屋顶换材验收" : "模型对照";
  if (scenario === "roof") {
    await page.locator('input[type=file][accept*=".voxelproj"]').setInputFiles(roofFile);
    await button(page, "作为独立副本打开").click();
    await button(page, "双坡屋顶").click();
  } else {
    await button(page, "新建建筑").click();
    await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill(title);
    await button(page, "创建工程").click();
  }
  await saved(page);
  const initial = await exportSnapshot(page);
  const before = SceneHistory.fromSnapshot(initial);
  const verdicts = [];
  let workspace;
  if (scenario === "workflow") {
    workspace = await authorizeWorkspace(page, base, title);
    await openWorkflow(workspace, authoredShellGraph({ roles: true }), { humanApproval: true });
  }
  const pending = [];
  async function approveLayout(node) {
    const nav = page.getByRole("navigation", { name: "工作室导航" });
    await button(nav, "工作流画板").click();
    const card = page.locator(`[data-workflow-node="${node}"]`);
    await card.getByRole("button", { name: /继续|批准/ }).click();
    await expect(card.getByText("已完成", { exact: true })).toBeVisible();
    await button(nav, "建筑").click();
  }
  if (arm === "api") {
    const completion = endpoint.href.replace(/\/$/, "") + "/chat/completions";
    page.on("request", req => {
      if (req.url() !== completion || req.method() !== "POST") return;
      stats.requests++;
      const messages = req.postDataJSON().messages;
      const initial = messages.find(message => message.role === "user");
      const node = JSON.parse(initial.content).nodeId;
      if (node) stats.nodes.push(node);
      const lastTool = messages.findLast(message => message.role === "tool");
      if (lastTool) {
        const result = JSON.parse(lastTool.content);
        if (result.error) stats.errors.push(result.error.code);
      }
    });
    page.on("response", response => {
      if (response.url() !== completion || response.request().method() !== "POST") return;
      pending.push((async () => {
        if (!response.ok()) { stats.errors.push("HTTP " + response.status()); return; }
        const reply = await response.json();
        stats.inputTokens += reply.usage?.prompt_tokens ?? 0;
        stats.outputTokens += reply.usage?.completion_tokens ?? 0;
        for (const call of reply.choices?.[0]?.message?.tool_calls ?? []) {
          const args = JSON.parse(call.function.arguments);
          const action = call.function.name === "domain_call" ? args.domain + "." + args.action : call.function.name;
          stats.tools.push(action);
          if (action === "workflow.step") verdicts.push([args.args.nodeId, args.args.action]);
        }
      })().catch(error => stats.errors.push(errorCode(error.message))));
    });
    await button(page, "模型 API").click();
    await page.getByLabel("API 基础网址").fill(endpoint.href);
    await page.getByLabel("模型标识").fill(model);
    if (!local && process.env.STUDIO_MODEL_KEY) await page.getByLabel("API Key", { exact: true }).fill(process.env.STUDIO_MODEL_KEY);
    await button(page, "保存模型设置").click();
    const feedback = page.locator(".agent-result");
    for (let cycle = 0; cycle < 3; cycle++) {
      const api = button(page, "模型 API");
      if (await api.getAttribute("aria-pressed") === "false") await api.click();
      await page.getByRole("textbox", { name: "建筑任务", exact: true }).fill(task);
      if (scenario === "workflow") await page.getByLabel("允许模型查看建筑截图").check();
      const materialOnly = scenario === "roof" && process.argv.includes("--material-only");
      await button(page, materialOnly ? "预览选区换材" : scenario === "workflow" ? "用模型推进工作流" : "请求模型预览").click();
      const apply = button(page, "应用改动");
      const confirm = button(page, "确认执行");
      await expect(apply.or(confirm).or(feedback).first()).toBeVisible({ timeout: 200_000 });
      if (await apply.isVisible() || await confirm.isVisible()) {
        assert.deepEqual(await exportSnapshot(page), initial);
        await (await apply.isVisible() ? apply : confirm).click();
        await saved(page);
        break;
      }
      const result = await feedback.textContent();
      if (scenario === "workflow" && result.includes("等待你") && cycle < 2 &&
          ["plan.shell", "plan.rooms"].includes(stats.nodes.at(-1))) {
        await approveLayout(stats.nodes.at(-1));
        continue;
      }
      stats.feedback = errorCode(result);
      break;
    }
    await Promise.all(pending);
  } else {
    workspace ??= await authorizeWorkspace(page, base, title);
    const { token } = workspace;
    const root = await mkdtemp(join(tmpdir(), "archivox-local-claude-"));
    const gateway = local ? undefined : await startMessagesGateway();
    try {
      const configDir = join(root, "claude");
      await mkdir(configDir);
      const config = join(root, "mcp.json");
      await writeFile(config, JSON.stringify({ mcpServers: { archivox: { type: "http", url: base + "/mcp",
        headers: { Authorization: "Bearer " + token } } } }), { mode: 0o600 });
      const env = { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_BASE_URL: gateway?.origin || endpoint.origin,
        ANTHROPIC_API_KEY: gateway?.password || "local-benchmark-placeholder", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_NON_ESSENTIAL_MODEL_CALLS: "1", ENABLE_TOOL_SEARCH: "false", NO_PROXY: "127.0.0.1,localhost" };
      const args = ["--bare", "-p", "--no-session-persistence", "--model", model, "--strict-mcp-config", "--mcp-config", config,
        "--tools", "", "--allowedTools", "mcp__archivox__*", "--output-format", "stream-json", "--verbose", "--", task];
      const child = spawn("claude", args, { cwd: root, env, stdio: ["ignore","pipe","pipe"] });
      child.stderr.resume();
      const closed = once(child, "close");
      const timer = setTimeout(() => { stats.errors.push("240s case limit"); child.kill(); }, 240_000);
      try {
        for await (const line of createInterface({ input: child.stdout })) {
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          if (event.type === "assistant") {
            if (!gateway) stats.requests++;
            for (const item of event.message.content ?? []) if (item.type === "tool_use") {
              const name = item.name.replace(/^mcp__archivox__/, "");
              const action = name === "domain_call" ? item.input.domain + "." + item.input.action : name;
              stats.tools.push(action);
              if (action === "workflow.step") {
                stats.nodes.push(item.input.args.nodeId);
                verdicts.push([item.input.args.nodeId, item.input.args.action]);
              }
            }
          }
          if (event.type === "user") for (const item of event.message.content ?? []) {
            if (item.type === "tool_result" && item.is_error) stats.errors.push("MCP tool error");
            if (item.type !== "tool_result" || scenario !== "workflow") continue;
            const node = stats.nodes.at(-1);
            if (["plan.shell", "plan.rooms"].includes(node) && JSON.stringify(item.content).includes("waiting_for_user")) await approveLayout(node);
          }
          if (event.type === "result") {
            stats.feedback = errorCode(event.result || event.subtype);
            stats.inputTokens = event.usage?.input_tokens ?? 0;
            stats.outputTokens = event.usage?.output_tokens ?? 0;
          }
        }
        const [code] = await closed;
        if (code) stats.errors.push("Claude exit " + code);
      } finally { clearTimeout(timer); child.kill(); }
    } finally { gateway?.close(); await rm(root, { recursive: true, force: true }); }
    const apply = button(page, "应用改动");
    if (await apply.isVisible()) await apply.click();
  }
  await saved(page);
  const built = SceneHistory.fromSnapshot(await exportSnapshot(page));
  const blocks = built.blocks();
  stats.blocks = blocks.length;
  if (scenario === "roof") {
    const expected = before.blocks().map(b => b.state.startsWith("minecraft:spruce_stairs") ?
      { ...b, state: b.state.replace("minecraft:spruce_stairs", "minecraft:dark_oak_stairs") } : b);
    stats.correct = blocks.length === expected.length && blocks.every((b, i) =>
      b.x === expected[i].x && b.y === expected[i].y && b.z === expected[i].z && b.state === expected[i].state);
    if (stats.correct) {
      await button(page, "撤销").click();
      const restored = SceneHistory.fromSnapshot(await exportSnapshot(page));
      assert.deepEqual(restored.blocks(), before.blocks());
    }
  } else if (scenario === "house") {
    stats.matchedCells = matchingHouseCells(built);
    stats.correct = blocks.length === 168 && stats.matchedCells === 245;
  } else {
    if (!workspace) {
      await button(page, "本地 MCP").click();
      workspace = await authorizeWorkspace(page, base, title);
    }
    const { run, status } = await workspace.read("domain_call", { domain: "workflow", action: "get", args: {  } });
    stats.finalNode = run?.currentInstance ?? null;
    stats.workflowStatus = status;
    const readView = stats.tools.filter(name => name === "workflow.view").length;
    stats.viewRequests = readView;
    stats.verdicts = verdicts;
    stats.correct = status === "succeeded" && run?.nodes["review.interior"]?.status === "succeeded" && readView >= 2 &&
      verdicts.some(([node, action]) => ["build.interior", "review.interior"].includes(node) && action === "rerun") &&
      verdicts.some(([node, action]) => node === "review.interior" && action === "approve") &&
      blocks.some(b => b.state === "minecraft:bookshelf") && Boolean(built.workflowState().shellLock);
  }
  stats.elapsedSeconds = Math.round((Date.now() - started) / 1000);
  console.log(JSON.stringify(stats));
});
}
