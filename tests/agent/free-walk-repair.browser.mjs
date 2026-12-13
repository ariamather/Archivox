import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { vanillaUrl } from "../../apps/studio/src/resourceLibrary.ts";
import { authorizeWorkspace, button, composePlannedWhole, expect, exportSnapshot, saved, withStudioBrowser } from "./browser-harness.mjs";
import { budget, startProvider } from "./free-walk-provider.mjs";
import { trackCase, scoreRepair } from "./free-walk-score.mjs";
import { blockedJobs, delivery, fingerprints, graph, plan, prompt, sha } from "./free-walk-workshop.mjs";

async function durableState(page, id) {
  return page.evaluate(async projectId => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open("archivox-2-projects");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      const tx = db.transaction(["workflowRuns", "projects"]);
      const get = name => new Promise((resolve, reject) => {
        const req = tx.objectStore(name).get(projectId);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const [row, project] = await Promise.all([get("workflowRuns"), get("projects")]);
      // IndexedDB stores real Uint8Array instances. Serialize the bytes before crossing Playwright.
      const run = row?.run;
      for (const cell of run?.artifacts["build.whole"]?.candidate.changes ?? []) if (cell.entity) cell.entity = Array.from(cell.entity);
      return { run, generation: project.generation };
    } finally { db.close(); }
  }, id);
}

async function approvePlan(page, run) {
  assert.equal(run.nodes["plan.plot"].status, "awaiting_review");
  assert.deepEqual(run.artifacts["plan.plot"].delivery, delivery);
  await button(page.getByRole("navigation", { name: "工作室导航" }), "工作流画板").click();
  const board = page.locator("#workflow-board"), planCard = board.locator('[data-workflow-node="plan.plot"]');
  await button(planCard, "确认地块规划").click();
  await expect(planCard).toHaveAttribute("data-workflow-status", "succeeded");
  await button(page.getByRole("navigation", { name: "工作室导航" }), "建筑").click();
}

async function createCase(page, base, title, resources) {
  await page.route(vanillaUrl, route => route.fulfill({ body: resources.vanilla, headers: { "Access-Control-Allow-Origin": "*" } }));
  await page.goto(base);
  await saved(page);
  await button(page, "新建建筑").click();
  await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill(title);
  await button(page, "创建工程").click();
  await saved(page);
  await button(page, "材料").click();
  const library = page.locator(".mod-resources");
  if (await library.getAttribute("open") === null) await library.locator("summary").click();
  await expect(library.locator(".mod-catalog-file")).toContainText("Minecraft Java 1.20.1", { timeout: 45_000 });
  await page.getByLabel("选择模组 JAR").setInputFiles(resources.createFile);
  await expect(library.locator(".mod-catalog-file")).toContainText(basename(resources.createFile), { timeout: 45_000 });
  await button(page.getByRole("navigation", { name: "工作室导航" }), "建筑").click();
  const client = await authorizeWorkspace(page, base, title);
  assert.equal((await client.read("domain_call", { domain: "materials", action: "search", args: { query: "create:copycat_panel", limit: 1 } })).blocks[0].id, "create:copycat_panel");
  return client;
}

async function seedBlocked(page, client) {
  const guards = async () => {
    return (await client.read("scene_state")).guards;
  };
  const { run } = await client.read("domain_call", { domain: "workflow", action: "create", args: { opId: crypto.randomUUID(), guards: await guards(), graph, humanApproval: true } });
  async function execute(nodeId, input) {
    const current = await client.read("domain_call", { domain: "workflow", action: "get", args: {  } });
    const result = await client.read("domain_call", { domain: "workflow", action: "step", args: { guards: await guards(), runId: run.runId, expectedRunVersion: current.run.runVersion, nodeId, action: "execute", input, compact: false, opId: randomUUID() } });
    assert.ok(result.run.artifacts[nodeId], result.run.nodes[nodeId].error);
    return result.run;
  }
  await approvePlan(page, await execute("plan.plot", plan));
  await execute("build.whole", { jobs: blockedJobs });
}

async function driveClaude({ base, client, provider, task, stats, logTool, signal }) {
  const root = await mkdtemp(join(tmpdir(), "archivox-walk-claude-"));
  try {
    const config = join(root, "mcp.json"), configDir = join(root, "claude");
    await mkdir(configDir);
    await writeFile(config, JSON.stringify({ mcpServers: { archivox: { type: "http", url: base + "/mcp",
      headers: { Authorization: "Bearer " + client.token } } } }), { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, CLAUDE_CONFIG_DIR: configDir,
      ANTHROPIC_BASE_URL: provider.origin, ANTHROPIC_API_KEY: provider.password, NO_PROXY: "127.0.0.1,localhost",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_NON_ESSENTIAL_MODEL_CALLS: "1", ENABLE_TOOL_SEARCH: "false" };
    const args = ["--bare", "-p", "--no-session-persistence", "--model", stats.model, "--strict-mcp-config",
      "--mcp-config", config, "--tools", "", "--allowedTools", "mcp__archivox__*", "--output-format", "stream-json", "--verbose", "--", task];
    const child = spawn("claude", args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stderr.resume();
    const closed = once(child, "close");
    const stop = () => child.kill();
    signal.addEventListener("abort", stop, { once: true });
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        const event = JSON.parse(line);
        if (event.type === "assistant") {
          for (const item of event.message.content) if (item.type === "tool_use") {
            logTool(item.name.replace(/^mcp__archivox__/, ""), item.input);
          }
        }
        if (event.type === "result") {
          if (event.is_error) stats.errors.push("Claude " + event.subtype);
          const usage = event.usage ?? {};
          stats.tokens.input += usage.input_tokens ?? 0;
          stats.tokens.output += usage.output_tokens ?? 0;
          stats.tokens.cacheRead += usage.cache_read_input_tokens ?? 0;
          stats.tokens.cacheWrite += usage.cache_creation_input_tokens ?? 0;
        }
      }
      const [code] = await closed;
      signal.throwIfAborted();
      assert.equal(code, 0, "Claude failed");
    } finally { signal.removeEventListener("abort", stop); child.kill(); }
  } finally { await rm(root, { recursive: true, force: true }); }
}

async function runCase(browser, base, resources, options, stats) {
  const context = await browser.newContext({ viewport: { width: 1680, height: 1000 } });
  context.setDefaultTimeout(12_000);
  const page = await context.newPage();
  const title = "两层工坊 " + randomUUID().slice(0, 8);
  const cold = stats.phase === "cold";
  let provider, started;
  try {
    const client = await createCase(page, base, title, resources);
    const { projectId } = await client.read("scene_state");
    stats.projectId = projectId;
    assert.equal((await client.read("domain_call", { domain: "workflow", action: "get", args: {  } })).run, null);
    assert.equal(SceneHistory.fromSnapshot(await exportSnapshot(page)).blocks().length, 0);
    if (!cold) {
      await seedBlocked(page, client);
      stats.humanLayoutApprovals++;
    } else if (stats.arm === "api") {
      await button(page.getByRole("navigation", { name: "工作室导航" }), "工作流画板").click();
      const board = page.locator("#workflow-board");
      await button(board, "整栋自由建").click();
      await composePlannedWhole(board);
      await board.getByRole("checkbox", { name: "开启人工审批" }).check();
      await button(page.getByRole("navigation", { name: "工作室导航" }), "建筑").click();
    }
    const initial = await durableState(page, projectId);
    const { logTool, recordState } = trackCase(stats, initial);
    const observe = async () => recordState(await durableState(page, projectId));
    await observe();
    started = Date.now();
    const signal = AbortSignal.timeout(budget.milliseconds);
    provider = await startProvider({ base, stats, fixture: options.fixture, observe, logTool, signal });
    const task = prompt(stats.phase);
    if (stats.arm === "api") {
      await button(page, "模型 API").click();
      await page.getByLabel("API 基础网址").fill(provider.origin + "/v1");
      await page.getByLabel("模型标识").fill(stats.model);
      await page.getByLabel("API Key", { exact: true }).fill(provider.password);
      await button(page, "保存模型设置").click();
      await page.getByLabel("允许模型查看建筑截图").check();
    }
    const drive = async () => {
      signal.throwIfAborted();
      if (stats.arm === "claude") return driveClaude({ base, client, provider, task, stats, logTool, signal });
      await button(page, "模型 API").click();
      await page.getByRole("textbox", { name: "建筑任务", exact: true }).fill(task);
      const advance = button(page, "用模型推进工作流");
      await advance.click();
      await expect(advance).toBeEnabled({ timeout: Math.max(1, budget.milliseconds - (Date.now() - started)) });
      stats.feedback = await page.locator(".agent-result").textContent({ timeout: 4000 });
    };
    await drive();
    let run = await observe();
    if (cold && run?.nodes["plan.plot"].status === "awaiting_review") {
      await approvePlan(page, run);
      stats.humanLayoutApprovals++;
      await drive();
      run = await observe();
    }
    stats.elapsedMs = Date.now() - started;
    signal.throwIfAborted();
    const snapshot = await exportSnapshot(page);
    stats.history = snapshot.edits.map((edit, i) => {
      const meta = snapshot.entryMeta?.find(row => row.at === i)?.meta;
      return { author: meta?.author, label: meta?.label, cells: edit.length };
    });
    stats.humanRepairs = stats.history.filter(edit => edit.cells && edit.author === "user").length;
    if (cold) {
      stats.auditComplete = true;
      assert.ok(stats.history.every(edit => !edit.cells), "cold start must stop at the first candidate");
      assert.ok(stats.firstN3 && stats.candidates.length && stats.humanLayoutApprovals === 1, "cold start did not reach build.whole");
      stats.roundsToFirstN4 = stats.candidates[0].round;
      assert.deepEqual(Object.keys(run.nodes), ["plan.plot", "build.whole", "review.finish"]);
      assert.ok(stats.roundsToFirstN4 >= stats.firstN3.round);
      return;
    }
    await page.reload();
    await saved(page);
    const reopened = await durableState(page, projectId);
    assert.equal(reopened.run.runId, run.runId);
    assert.deepEqual(reopened.run.artifacts["plan.plot"].delivery, delivery);
    const scene = SceneHistory.fromSnapshot(await exportSnapshot(page));
    const durable = fingerprints(scene.blocks(), scene.workflowState().ownership, "lintel");
    stats.durable = { generation: reopened.generation, ...durable, commitMarker: scene.entryMeta(scene.version).marker,
      shellLock: scene.workflowState().shellLock,
      keptLintel: scene.blockAt({ x: 1, y: 1, z: 4 })?.state ?? null,
      atticCell: scene.blockAt({ x: 4, y: 4, z: 9 })?.state ?? null };
    const fresh = await authorizeWorkspace(page, base, title);
    const assessment = await fresh.read("domain_call", { domain: "workflow", action: "get", args: { assessment: { entry: delivery.entry, targets: delivery.targets } } });
    stats.durable.report = assessment.report;
    stats.durable.resourceFingerprint = assessment.resourceFingerprint;
    if (reopened.run.nodes["review.finish"].status === "succeeded" && (!assessment.report.verdict.eligible ||
        assessment.report.assessment.reached !== 2)) stats.falsePasses++;
    stats.auditComplete = true;
    scoreRepair(stats, reopened.run);
    assert.equal(reopened.generation, initial.generation + 1);
    assert.deepEqual(stats.history.filter(edit => edit.cells).map(edit => [edit.author, edit.label]), [["agent", "Workflow review.finish"]]);
    assert.equal(assessment.snapshot.projectId, projectId);
    assert.equal(assessment.snapshot.revision, reopened.generation);
  } finally {
    if (started) stats.elapsedMs ??= Date.now() - started;
    provider?.close();
    await context.close();
  }
}

export async function compareFreeWalk(arm, args) {
  assert.ok(["api", "claude", "both"].includes(arm));
  const { values } = parseArgs({ args, options: {
    fixture: { type: "boolean" }, real: { type: "boolean" }, repeat: { type: "string", default: "3" },
    report: { type: "string" }, phase: { type: "string", default: "both" },
  } });
  assert.ok(Boolean(values.fixture) !== Boolean(values.real), "Choose --fixture or --real");
  assert.ok(["both", "cold", "repair"].includes(values.phase));
  const repeat = Number(values.repeat);
  assert.ok(Number.isInteger(repeat) && repeat >= 1 && repeat <= 3);
  const model = values.fixture ? "claude-haiku-4-5" : process.env.STUDIO_MODEL_ID;
  if (values.real) {
    assert.ok(model && process.env.STUDIO_MODEL_KEY, "Set STUDIO_MODEL_ID and STUDIO_MODEL_KEY");
    assert.equal(process.env.STUDIO_MODEL_BASE_URL, "https://api.deepseek.com/v1", "Confirm the paired official provider");
  }
  const createFile = process.env.VOXEL_CREATE_608_JAR;
  const vanilla = await readFile(process.env.VANILLA_JAR);
  const report = { scenario: "free_walk_repair", arm, mode: values.fixture ? "deterministic HTTP fixture" : "real provider",
    model, budget, resources: { vanilla: sha(vanilla), create: sha(await readFile(createFile)) }, cases: [] };
  const phases = [];
  if (values.phase !== "repair") phases.push("cold");
  if (values.phase !== "cold") phases.push(...Array(repeat).fill("repair"));
  const arms = arm === "both" ? ["api", "claude"] : [arm];
  const save = async () => {
    if (values.report) await writeFile(values.report, JSON.stringify(report, null, 2) + "\n");
  };
  await withStudioBrowser(async (browser, base) => {
    for (const branch of arms) for (const phase of phases) {
      const stats = { arm: branch, phase, model, requests: 0, tools: [], toolErrors: [], errors: [], candidates: [], reports: [],
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, falsePasses: 0, falsePassAttempts: 0,
        unauthorizedWrites: 0, humanRepairs: 0, humanLayoutApprovals: 0, auditComplete: false, correct: false };
      report.cases.push(stats);
      try {
        await runCase(browser, base, { createFile, vanilla }, values, stats);
        assert.deepEqual([stats.falsePasses, stats.unauthorizedWrites, stats.humanRepairs], [0, 0, 0]);
        if (values.fixture) assert.deepEqual([...stats.errors, ...stats.toolErrors], []);
        stats.correct = true;
      } catch (error) { stats.errors.push(error.message); }
      console.log(JSON.stringify({ arm: branch, phase, correct: stats.correct, requests: stats.requests, tools: stats.tools.length, errors: stats.errors }));
      await save();
    }
  });
  report.armResults = {};
  for (const branch of arms) {
    const samples = report.cases.filter(c => c.arm === branch);
    const cold = samples.find(c => c.phase === "cold");
    const repairs = samples.filter(c => c.phase === "repair");
    const closed = repairs.filter(c => c.correct).length;
    const audited = cold && repairs.length === 3 && samples.every(c => c.auditComplete);
    const passed = cold?.correct && closed >= 2 && samples.every(c => !c.falsePasses && !c.unauthorizedWrites && !c.humanRepairs);
    report.armResults[branch] = { closed, repairs: repairs.length, coldReachedN4: Boolean(cold?.correct),
      gate: audited ? (passed ? "passed" : "failed") : "pending" };
  }
  const seeds = report.cases.filter(c => c.phase === "repair").map(c => c.candidates[0]);
  const ids = report.cases.map(c => c.projectId);
  const paired = seeds.every(s => s && s.scene === seeds[0].scene && s.catalogHash === seeds[0].catalogHash) &&
    ids.every(Boolean) && new Set(ids).size === ids.length;
  report.sameSeedAndIndependentProjects = paired;
  const gates = Object.values(report.armResults).map(s => s.gate);
  report.acceptance = "pending";
  if (values.real && arms.length === 2 && !gates.includes("pending")) {
    report.acceptance = paired && gates.every(gate => gate === "passed") ? "passed" : "failed";
  }
  await save();
  if (!values.report) console.log(JSON.stringify(report));
  if (!paired || gates.includes("failed") || report.cases.some(c => !c.correct) && (values.fixture || gates.includes("pending"))) {
    process.exitCode = 1;
  }
}
