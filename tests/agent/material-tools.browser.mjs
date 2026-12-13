import { writeVerifyMarker } from "../verify-marker.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { authorizeWorkspace, button, expect, exportSnapshot, saved, withStudioBrowser } from "./browser-harness.mjs";

const title = "材料与支撑验收";
const position = (x, y, z = 2) => ({ x, y, z });
const block = (x, y, state) => ({ ...position(x, y), state: "minecraft:" + state });
const queries = [
  ["search", { query: "oak stairs", tone: "#a58651", category: "stairs", limit: 1 }],
  ["gradient", { from: "white_wool", to: "black_wool", steps: 5, pool: ["wool"] }],
  ["family", { id: "oak_stairs" }],
  ["support", { parts: ["Town"], tolerance: 1 }],
  ["bill", { onlyVisible: true }],
  ["feasibility", { onlyVisible: true }],
];

function fixture() {
  const blocks = [
    block(0, 1, "stone"), block(1, 0, "stone"), block(0, 2, "oak_slab[type=double]"),
    block(1, 2, "oak_planks"), block(2, 2, "oak_planks"), block(3, 2, "oak_slab[type=top]"),
    block(0, 3, "oak_door[half=lower]"), block(0, 4, "oak_door[half=upper]"),
    block(6, 2, "diamond_block"), block(7, 2, "glass"),
  ];
  const parts = [
    { id: "town", name: "Town", min: position(0, 2, 1), max: position(4, 5, 3) },
    { id: "hall", name: "Hall", min: position(0, 2), max: position(3, 4) },
  ];
  const snapshot = new SceneHistory(blocks, parts).exportSnapshot();
  const bytes = encodeProjectFile({ sourceProjectId: "materials-acceptance", sourceRevision: 1, title,
    size: { width: 10, height: 8, length: 6 }, snapshot, assets: [] });
  return { bytes: Buffer.from(bytes), snapshot };
}

function assertRead(name, result) {
  assert(!result.error, JSON.stringify(result));
  if (name === "search") {
    assert.equal(result.blocks[0].id, "minecraft:oak_stairs");
    assert.equal(result.blocks[0].distance, 0);
    assert.equal(result.blocks[0].defaults.half, "bottom");
  } else if (name === "gradient") {
    assert.deepEqual(result.blocks, ["white_wool", "light_gray_wool", "gray_wool", "black_wool"]);
  } else if (name === "family") {
    assert.equal(result.form, "stairs");
    assert.equal(result.forms.door, "oak_door");
  } else if (name === "support") {
    assert.equal(result.checkedParts, 1);
    assert.equal(result.overhangingParts, 1);
    assert.equal(result.parts[0].part, "Town/Hall");
    assert.equal(result.parts[0].deepestDrop, 2);
    assert.equal(result.parts[0].overhanging, 2);
  } else if (name === "bill") {
    assert.equal(result.totalItems, 6);
    assert.equal(result.materials.find(row => row.id === "minecraft:oak_slab").count, 3);
    assert(!result.materials.some(row => row.id === "minecraft:diamond_block"));
  } else {
    assert.equal(result.onlyVisible, true);
    assert.equal(result.structureBlocks, 6);
    assert.equal(result.highestTier, 0);
    assert(result.hours.total >= result.teamHours);
  }
}

async function modelQueries(page, origin) {
  let rounds = 0;
  const errors = [];
  const report = "已核对配色、支撑和 Hall 的材料。";
  const server = createServer(async (request, response) => {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Content-Type");
    response.setHeader("Access-Control-Allow-Private-Network", "true");
    if (request.method === "OPTIONS") { response.writeHead(204).end(); return; }
    try {
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/v1/chat/completions");
      assert.equal(request.headers.origin, origin);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const names = new Set(body.tools.map(entry => entry.function.name));
      assert(names.has("domain_call"));
      const sent = body.messages.flatMap(message => message.tool_calls ?? []);
      for (const call of sent) {
        const answer = body.messages.find(message => message.role === "tool" && message.tool_call_id === call.id);
        assert(answer);
        assert.equal(call.function.name, "domain_call");
        const { domain, action } = JSON.parse(call.function.arguments);
        assert.equal(domain, "materials");
        assertRead(action, JSON.parse(answer.content));
      }
      const query = queries[sent.length];
      const message = query ? { role: "assistant", content: null, tool_calls: [{
        id: "materials-" + sent.length, type: "function", function: { name: "domain_call", arguments: JSON.stringify({ domain: "materials", action: query[0], args: query[1] }) },
      }] } : { role: "assistant", content: report };
      rounds++;
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message }] }));
    } catch (error) {
      errors.push(error);
      response.writeHead(502).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await button(page, "模型 API").click();
    await page.getByLabel("API 基础网址").fill(`http://127.0.0.1:${server.address().port}/v1`);
    await page.getByLabel("模型标识").fill("materials-fixture");
    await button(page, "保存模型设置").click();
    await page.getByRole("textbox", { name: "建筑任务", exact: true }).fill("请核对配色、支撑和 Hall 的材料。");
    await button(page, "请求模型预览").click();
    try { await expect(page.locator(".agent-result")).toHaveText(report); }
    catch (error) { throw errors[0] ?? error; }
    assert.deepEqual(errors, []);
    assert.equal(rounds, queries.length + 1);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

await withStudioBrowser(async (browser, base) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const page = await context.newPage();
    const sample = fixture();
    page.setDefaultTimeout(15000);
    await page.goto(base);
    await saved(page);
    await page.getByLabel("选择蓝图或工程包").setInputFiles({
      name: "material-tools.voxelproj", mimeType: "application/octet-stream", buffer: sample.bytes,
    });
    await button(page, "作为独立副本打开").click();
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    const mcp = await authorizeWorkspace(page, base, title);
    const listing = (await mcp.read("domain_describe", { domain: "materials" })).items;
    assert(queries.every(([action]) => listing.some(item => item.action === action && item.effect === "read")));
    assert.equal((await mcp.read("domain_call", { domain: "materials", action: "bill", args: {  } })).totalItems, 10);
    await button(page, "只看 Hall").click();
    for (const [action, args] of queries) assertRead(action, await mcp.read("domain_call", { domain: "materials", action, args }));
    await button(page, "Hall").click();
    await button(page, "三维视图").click();
    await modelQueries(page, base);
    assert.deepEqual(await exportSnapshot(page), sample.snapshot);
    console.log("Chrome OAuth MCP and Chat Completions HTTP: all six material tools, part isolation and support, and unchanged project.");
  } finally { await context.close(); }
});

await writeVerifyMarker(import.meta.url);
