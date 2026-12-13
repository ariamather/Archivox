import { writeVerifyMarker } from "../verify-marker.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { basename, join } from "node:path";
import { decodeJavaStructure } from "../../packages/schematic/src/java-structure.ts";
import { authorizeWorkspace, button, expect, saved, withStudioBrowser } from "./browser-harness.mjs";
import { assertCatalogResult, box, examples, exerciseConstruction, findExamples, guards, marker, modelBlock,
  nbtStates, operationBlocks, operationsFor, programBlocks, programFor, readPlaced, returnedStates,
  staleModelBlock, verifyCreateArchive, verifyNoCreate, writeBox } from "./create-agent-fixture.mjs";

const [create = process.env.VOXEL_CREATE_608_JAR, replacement = process.env.VOXEL_DECORATIVE_BLOCKS_JAR] = process.argv.slice(2);
assert.ok(create && replacement, "Pass the Create 6.0.8 JAR and a distinct resource JAR to test invalidation.");
await verifyCreateArchive(create);
const title = "Create 代理验收";
const model = "create-agent-http-fixture";
const placed = [...operationBlocks, ...programBlocks];

async function importCatalog(page, path) {
  const resources = page.locator(".mod-resources");
  const materialTab = button(page, "材料");
  if (await materialTab.getAttribute("aria-pressed") === "false") await materialTab.click();
  if (await resources.getAttribute("open") === null) await resources.locator("summary").click();
  await page.getByLabel("选择模组 JAR").setInputFiles(path);
  await expect(resources.locator(".mod-catalog-file")).toContainText(basename(path), { timeout: 45000 });
}

async function lock(page, api) {
  const current = await api.read("scene_state");
  await api.read("domain_call", { domain: "construction", action: "set_selection", args: { opId: crypto.randomUUID(), guards: guards(current), box: writeBox } });
  await button(page, "锁定选区为写入范围").click();
  const context = await api.read("scene_context");
  assert.equal(context.restricted, true);
  assert.deepEqual(context.selection, writeBox);
}

async function modelEndpoint(origin) {
  const plans = new Map();
  const server = createServer(async (request, response) => {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    response.setHeader("Access-Control-Allow-Private-Network", "true");
    if (request.method === "OPTIONS") return response.writeHead(204).end();
    let plan;
    try {
      assert.equal(request.url, "/v1/chat/completions");
      assert.equal(request.headers.origin, origin);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      assert.equal(body.model, model);
      plan = plans.get(JSON.parse(body.messages.find(message => message.role === "user").content).task);
      assert.ok(plan);
      const calls = body.messages.filter(message => message.role === "assistant").flatMap(message => message.tool_calls ?? []);
      plan.results = calls.map(({ id, function: { name } }, index) => {
        assert.equal(name, plan.steps[index][0]);
        const message = body.messages.find(item => item.role === "tool" && item.tool_call_id === id);
        assert.ok(message);
        const result = JSON.parse(message.content);
        assert.equal(result.error, undefined, JSON.stringify(result));
        return result;
      });
      const step = plan.steps[calls.length];
      let message = { role: "assistant", content: "Create 材料核对完成。" };
      if (step) {
        const [name, args] = step;
        assert.ok(body.tools.some(entry => entry.function.name === name), name);
        plan.issued.push(name);
        message = { role: "assistant", content: null, tool_calls: [{ id: "create-http-" + plan.issued.length, type: "function",
          function: { name, arguments: JSON.stringify(typeof args === "function" ? args(plan.results) : args) } }] };
      }
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message }] }));
    } catch (error) {
      if (plan) plan.error = error;
      response.writeHead(502).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { plans, url: `http://127.0.0.1:${server.address().port}/v1`, async close() {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  } };
}

async function modelWorkflow(page, base, api) {
  const endpoint = await modelEndpoint(base);
  try {
    await button(page, "模型 API").click();
    await page.getByLabel("API 基础网址").fill(endpoint.url);
    await page.getByLabel("模型标识").fill(model);
    await button(page, "保存模型设置").click();
    const opening = ["domain_call", { domain: "materials", action: "search", args: { query: examples[1].zh, until: "1.20.1" } }];
    async function ask(task, steps, locator) {
      const plan = { steps, issued: [] };
      endpoint.plans.set(task, plan);
      await page.getByRole("textbox", { name: "建筑任务", exact: true }).fill(task);
      await button(page, "请求模型预览").click();
      try { await expect(locator).toBeVisible({ timeout: 15000 }); }
      catch (error) { throw plan.error ?? error; }
      assert.deepEqual(plan.issued, steps.map(([name]) => name));
      assertCatalogResult(plan.results[0], examples[1]);
      return plan;
    }
    await ask("按中文名称查询传动杆", [opening], page.getByText("Create 材料核对完成。", { exact: true }));
    const before = await readPlaced(api, placed);
    const action = page.getByRole("article", { name: "建造改动预览" });
    await ask("在确认后放置一格传动杆", [
      opening, ["scene_state", {}],
      ["domain_call", ([, current]) => ({ domain: "program", action: "preview", args: { opId: "create-model-program", guards: guards(current), label: "HTTP 模型的传动杆",
        code: programFor([modelBlock]) } })],
    ], action);
    assert.deepEqual((await readPlaced(api, placed)).cells, before.cells);
    await button(action, "应用改动").click();
    await expect(page.locator(".agent-receipt")).toContainText("已应用");
    const applied = await readPlaced(api, [...placed, modelBlock]);
    assert.equal(applied.state.blockCount, before.state.blockCount + 1);

    const buildPreview = page.getByRole("article", { name: "建造改动预览" });
    await ask("暂存更换目录前的施工预览", [
      opening, ["scene_state", {}],
      ["domain_call", ([, current]) => ({ domain: "construction", action: "preview_operations", args: { opId: "create-model-stale-operation", guards: guards(current), label: "更换资源后无效的预览",
        operations: operationsFor([staleModelBlock]) } })],
    ], buildPreview);
    assert.deepEqual((await readPlaced(api, [...placed, modelBlock])).cells, applied.cells);
    await importCatalog(page, replacement);
    await expect(buildPreview).toBeHidden({ timeout: 10000 });
    const afterReplacement = await readPlaced(api, [...placed, modelBlock]);
    assert.deepEqual(afterReplacement.cells, applied.cells);
    assert.equal(afterReplacement.state.revision, applied.state.revision);
    await findExamples(api);
    await button(page, "移除 " + basename(create)).click();
    await expect(page.locator(".mod-catalog-file")).not.toContainText(basename(create));
    await verifyNoCreate(api);

    await importCatalog(page, create);
    await expect(buildPreview).toBeHidden();
    assert.deepEqual((await readPlaced(api, [...placed, modelBlock])).cells, applied.cells);
  } finally { await endpoint.close(); }
}

await withStudioBrowser(async (browser, base) => {
  const session = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const page = await session.newPage();
    await page.goto(base);
    await saved(page);
    const initial = await authorizeWorkspace(page, base, await page.locator("h1").textContent());
    const old = await initial.read("scene_state");
    await initial.read("domain_call", { domain: "project", action: "create", args: { opId: crypto.randomUUID(), guards: guards(old), name: title } });
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    await lock(page, initial);
    await verifyNoCreate(initial);
    const state = await initial.read("scene_state");
    const vanilla = await initial.read("domain_call", { domain: "construction", action: "preview_operations", args: { opId: crypto.randomUUID(), guards: guards(state), label: "原版保留对照", operations: [{ type: "set", from: marker, block: "stone" }] } });
    assert.equal(vanilla.diff.changed, 1);
    await initial.read("edit_commit", { opId: "create-vanilla-commit", previewId: vanilla.previewId });

    await importCatalog(page, create);
    await findExamples(initial);
    const { operations, final } = await exerciseConstruction(initial);
    await button(page, "撤销").click();
    await saved(page);
    assert.deepEqual((await readPlaced(initial, operationBlocks)).cells, operations.cells);
    await button(page, "重做").click();
    await saved(page);
    const redone = await readPlaced(initial, placed);
    assert.deepEqual(redone.cells, final.cells);
    assert.ok(redone.cells.some(([x, y, z, id]) => x === marker.x && y === marker.y && z === marker.z && id === "stone"));

    await page.reload();
    await saved(page);
    const reopened = await authorizeWorkspace(page, base, title);
    const persisted = await readPlaced(reopened, placed);
    assert.deepEqual(persisted.cells, redone.cells);
    assert.equal(persisted.state.projectId, redone.state.projectId);
    assert.equal(persisted.state.revision, redone.state.revision);
    await findExamples(reopened);
    await lock(page, reopened);
    await modelWorkflow(page, base, reopened);

    const snapshot = await readPlaced(reopened, [...placed, modelBlock]);
    await button(page, "更多导出选项").click();
    const downloaded = page.waitForEvent("download");
    await page.getByRole("button", { name: /Java 结构 \/ Create 蓝图/ }).click();
    const file = await downloaded;
    assert.equal(file.suggestedFilename(), title + ".nbt");
    const bytes = await readFile(await file.path());
    const nbt = await decodeJavaStructure(bytes);
    assert.deepEqual(nbtStates(nbt.blocks), returnedStates(snapshot.cells));
    if (process.env.CREATE_QA_DIR) await writeFile(join(process.env.CREATE_QA_DIR, "web-create-roundtrip.nbt"), bytes);
    await page.getByLabel("选择蓝图或工程包").setInputFiles({
      name: "Create 代理 NBT 回读.nbt", mimeType: "application/octet-stream", buffer: bytes,
    });
    await button(page, "作为新工程打开").click();
    await saved(page);
    const importedTitle = await page.locator("h1").textContent();
    const reimported = await authorizeWorkspace(page, base, importedTitle);
    const imported = await reimported.read("scene_state");
    const region = await reimported.read("scene_read_blocks", { revision: imported.revision, box: box({ x: 0, y: 0, z: 0 }, { x: imported.size.x - 1, y: imported.size.y - 1, z: imported.size.z - 1 }) });
    assert.notEqual(imported.projectId, snapshot.state.projectId);
    assert.deepEqual(returnedStates(region.blocks), returnedStates(snapshot.cells));
    console.log("Create 6.0.8 Chrome OAuth MCP + HTTP model passed: multilingual catalog and family, both construction flows, atomic rejection, undo/redo and reload, replacement invalidation and .nbt round-trip.");
  } finally { await session.close(); }
});

await writeVerifyMarker(import.meta.url);
