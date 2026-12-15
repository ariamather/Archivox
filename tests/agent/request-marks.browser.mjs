import { writeVerifyMarker } from "../verify-marker.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { localWorkspace, button, expect, exportSnapshot, saved, withStudioBrowser } from "./browser-harness.mjs";

const title = "双楼同名窗 · 协作请求验收";
const blank = "空白隔离工程";
const privateNote = "只保存在本地的便签，不提供给协作工具。";
const r1Text = "请只读核对两栋楼里的同名「窗」，列出各自的部件路径。分别读取两条已提交请求的标记，并各用一行「本条：部件 ID」「另一条：部件 ID」写出实际匹配。如果只说「窗」仍有歧义，请先确认。";
const r2Text = "请把另一栋楼的窗作为第二份参考，保持工程现状。";
const modelReply = "部件分别是北楼/窗#north-window 和南楼/窗#south-window。\n本条：north-window\n另一条：south-window\n请确认你指哪一扇窗。";
const secondModelReply = "按名称查到北楼/窗和南楼/窗，两个部件均属于当前工程。";
const p = (x, y, z = 4) => ({ x, y, z });
const projectSize = { width: 18, height: 10, length: 9 };
const windows = [
  { parent: "north", id: "north-window", building: "北楼", bounds: { from: p(2, 2, 3), to: p(3, 2, 4) },
    hole: p(2, 2, 4), text: r1Text },
  { parent: "south", id: "south-window", building: "南楼", bounds: { from: p(11, 6), to: p(13, 7) }, text: r2Text },
];
const writable = { from: p(6, 1, 6), to: p(8, 2, 6) };
const unrelated = { from: p(5, 6, 7), to: p(6, 7, 7) };
const empty = { from: p(16, 1, 6), to: p(16, 1, 6) };
const tools = ["scene_parts", "scene_context", "domain_call"];

function cells({ from, to }) {
  const result = [];
  for (let x = from.x; x <= to.x; x++) for (let y = from.y; y <= to.y; y++) {
    for (let z = from.z; z <= to.z; z++) result.push({ x, y, z });
  }
  return result;
}

function markCells({ bounds, hole }) {
  return cells(bounds).filter(position => !hole || position.x !== hole.x || position.y !== hole.y || position.z !== hole.z);
}

function fixture() {
  const part = (id, name, { from: min, to: max }) => ({ id, name, min, max });
  const parts = [
    part("north", "北楼", { from: p(1, 1, 3), to: p(4, 4, 5) }),
    part("south", "南楼", { from: p(10, 5, 3), to: p(14, 8, 5) }),
    ...windows.map(({ id, bounds }) => part(id, "窗", bounds)),
    part("write", "施工限区", writable),
    part("unrelated", "当前标记", unrelated),
    part("empty", "空部件", empty),
  ];
  const fill = (positions, state) => positions.map(position => ({ ...position, state }));
  const blocks = [ ...fill(markCells(windows[0]), "minecraft:glass"),
    ...fill(markCells(windows[1]), "minecraft:blue_stained_glass"),
    ...fill(cells(writable), "minecraft:stone_bricks"), ...fill(cells(unrelated), "minecraft:spruce_planks") ];
  const snapshot = new SceneHistory(blocks, parts).exportSnapshot();
  const bytes = encodeProjectFile({ sourceProjectId: "request-marks-fixture", sourceRevision: 1, title,
    size: projectSize, snapshot, assets: [] });
  return { bytes: Buffer.from(bytes), snapshot };
}

async function seedLegacyNote(page) {
  await page.evaluate(text => new Promise((resolve, reject) => {
    const open = indexedDB.open("archivox-2-agent");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("notes", "readwrite");
      tx.objectStore("notes").add({
        id: "legacy-private-note", projectId: localStorage.getItem("voxel:last-project"), created: 1, text,
      });
      tx.onabort = () => { db.close(); reject(tx.error); };
      tx.oncomplete = () => { db.close(); resolve(); };
    };
  }), privateNote);
}

async function pickSparseWindow(page) {
  const closeNotice = button(page, "关闭消息");
  if (await closeNotice.isVisible()) await closeNotice.click();
  await button(page, "三维视图").click();
  await button(page, "顶视图").click();
  await button(page, "框选").click();
  await button(page, "连续表面").click();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const canvas = page.getByRole("region", { name: "三维建筑画布" });
  const { x, y, width, height } = await canvas.boundingBox();
  const { width: plotWidth, length: plotLength } = projectSize;
  const scale = 0.81 / Math.max(plotWidth / width, plotLength / height);
  const { x: blockX, z: blockZ } = windows[0].bounds.from;
  await page.mouse.click(x + width / 2 + (blockX + 0.5 - plotWidth / 2) * scale,
    y + height / 2 + (blockZ + 0.5 - plotLength / 2) * scale);
  await expect(page.locator(".area-section")).toContainText("已标记 3 格");
}

async function setup(page, base, sample) {
  await page.goto(base);
  await saved(page);
  await page.locator('input[type="file"][accept*=".voxelproj"]').setInputFiles({
    name: "request-marks.voxelproj", mimeType: "application/octet-stream", buffer: sample.bytes,
  });
  await button(page, "作为独立副本打开").click();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await saved(page);
  await button(page, "施工限区").click();
  await button(page, "锁定选区为写入范围").click();
  for (const { building, hole, text } of windows) {
    if (hole) await pickSparseWindow(page);
    else {
      const buildingRow = page.locator(".part-tree > li").filter({ has: button(page, building) });
      await button(buildingRow, "窗").click();
    }
    await button(page, "将选区设为参考").click();
    const request = page.getByRole("textbox", { name: "给 Agent 的协作请求" });
    await request.fill(text);
    await button(page, "提交协作请求").click();
    await expect(page.getByText(text, { exact: true })).toBeVisible();
    await expect(request).toHaveValue("");
    await expect(page.locator(".agent-build-scope").getByText("未设置", { exact: true })).toBeVisible();
  }
  // Live marks and the currently selected part are distinct from both sent snapshots.
  await button(page, "当前标记").click();
  await button(page, "将选区设为参考").click();
  await seedLegacyNote(page);
  await expect(page.getByText(privateNote, { exact: true })).toHaveCount(0);
}

function checkComponents(result) {
  const named = result.components.filter(component => component.name === "窗");
  assert.equal(named.length, 2);
  const validated = windows.map(spec => {
    const component = named.find(entry => entry.id === spec.id);
    assert.ok(component);
    assert.equal(component.parent, spec.parent);
    assert.equal(component.path, spec.building + "/窗#" + spec.id);
    assert.deepEqual(component.boxes, [spec.bounds]);
    assert.equal(component.blockCount, markCells(spec).length);
    return component.id;
  });
  const emptyPart = result.components.find(component => component.id === "empty");
  assert.equal(emptyPart.blockCount, 0);
  assert.equal(emptyPart.occupied, null);
  return validated;
}

function requestsByText(context) {
  assert.equal(context.requests.length, 2);
  assert(!JSON.stringify(context).includes(privateNote));
  const requests = windows.map(spec => {
    const request = context.requests.find(item => item.text === spec.text);
    assert(request?.id);
    assert.equal(request.context.maskCells, markCells(spec).length);
    assert.deepEqual(request.context.maskBounds, spec.bounds);
    assert.deepEqual(request.context.selection, spec.hole ? null : spec.bounds);
    return request;
  });
  assert.notEqual(requests[0].id, requests[1].id);
  return requests;
}

function checkMarkPages(first, second, requestId, spec) {
  const expected = markCells(spec);
  assert.equal(first.requestId, requestId);
  assert.equal(second.requestId, requestId);
  assert.equal(first.total, expected.length);
  assert.equal(second.total, expected.length);
  assert.equal(first.offset, 0);
  assert.equal(first.nextOffset, 2);
  assert.equal(second.offset, 2);
  assert.equal(second.nextOffset, null);
  assert.deepEqual([...first.items, ...second.items], expected);
}

async function verifyMarks(mcp, requests) {
  for (const [index, { id }] of requests.entries()) {
    const args = { requestId: id, format: "cells" };
    const first = await mcp.read("domain_call", { domain: "inbox", action: "marks", args: { ...args, limit: 2 } });
    const second = await mcp.read("domain_call", { domain: "inbox", action: "marks", args: { ...args, offset: first.nextOffset } });
    checkMarkPages(first, second, id, windows[index]);
  }
}

async function testMcp(page, base, sample) {
  const baseline = await exportSnapshot(page);
  assert.deepEqual(baseline, sample.snapshot);
  const mcp = await localWorkspace(page, base, title);
  const names = (await mcp.rpc("tools/list")).tools.map(tool => tool.name);
  assert(tools.every(name => names.includes(name)));
  assert((await mcp.read("domain_describe", { domain: "inbox" })).items.some(item => item.action === "marks"));
  const context = await mcp.read("scene_context");
  assert.equal(context.restricted, true);
  assert.deepEqual(context.selection, writable);
  assert.deepEqual(context.maskBounds, unrelated);
  const requests = requestsByText(context);
  await verifyMarks(mcp, requests);
  const listing = await mcp.read("scene_parts");
  const ids = checkComponents(listing);
  const filter = { revision: listing.revision, name: "窗", revision: listing.revision, limit: 1 };
  const first = await mcp.read("scene_parts", filter);
  const second = await mcp.read("scene_parts", { ...filter, offset: first.nextOffset });
  assert.equal(first.total, 2);
  assert.equal(second.total, 2);
  assert.equal(second.nextOffset, null);
  assert.deepEqual(new Set([...first.components, ...second.components].map(item => item.id)), new Set(ids));
  assert.deepEqual(await mcp.read("scene_context"), context, "tool queries leave live marks and write authority intact");
  assert.deepEqual(await exportSnapshot(page), baseline);

  await page.reload();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await expect(page.getByText(r1Text, { exact: true })).toBeVisible();
  await expect(page.getByText(r2Text, { exact: true })).toBeVisible();
  const fresh = await localWorkspace(page, base, title);
  const restored = await fresh.read("scene_context");
  assert.equal(restored.restricted, false, "reloading does not grant a previous window's locked write scope");
  assert.deepEqual(requestsByText(restored).map(row => row.id), requests.map(row => row.id));
  assert.deepEqual(checkComponents(await fresh.read("scene_parts")), ids);
  await verifyMarks(fresh, requests);
  assert.deepEqual(await exportSnapshot(page), baseline);

  await button(page, "工程库").click();
  await button(page, "新建工程").click();
  await page.getByLabel("名称").fill(blank);
  const release = Promise.withResolvers();
  await page.route(base + "/studio/connect", async route => {
    await release.promise;
    await route.continue();
  }, { times: 1 });
  try {
    await Promise.all([
      page.waitForResponse(response => response.url() === base + "/studio/close" && response.status() === 204),
      button(page, "创建工程").click(),
    ]);
    await expect(page.getByRole("heading", { name: blank, exact: true })).toBeVisible();
    const past = await fresh.read("domain_call", { domain: "inbox", action: "marks", args: { requestId: requests[0].id } }, true);
    assert.equal(past.error.code, "studio_unavailable");
  } finally {
    release.resolve();
  }
  const other = await localWorkspace(page, base, blank);
  const missing = await other.read("domain_call", { domain: "inbox", action: "marks", args: { requestId: requests[0].id } }, true);
  assert.equal(missing.error.code, "request_not_found");
  const otherContext = await other.read("scene_context");
  assert.deepEqual(otherContext.requests, []);
  assert.equal(otherContext.restricted, false);
  assert.deepEqual((await other.read("scene_parts")).components, []);
  assert.deepEqual(SceneHistory.fromSnapshot(await exportSnapshot(page)).blocks(), []);
  console.log("Chrome + local MCP: R1/R2 exact pages, stable IDs and paths, refresh, and cross-project rejection.");
}

function modelTask(messages) {
  const user = messages.find(message => message.role === "user");
  return JSON.parse(typeof user.content === "string" ? user.content : user.content[0].text);
}

function receivedModelResults(body) {
  return body.messages.flatMap(message => (message.tool_calls ?? []).map(call => {
    const returned = body.messages.find(item => item.role === "tool" && item.tool_call_id === call.id);
    assert.ok(returned, "model tool result must have the matching call ID");
    const input = JSON.parse(call.function.arguments);
    const value = JSON.parse(returned.content);
    if (call.function.name === "domain_call") return { name: input.domain + "." + input.action, args: input.args, value };
    return { name: call.function.name, args: input, value };
  }));
}

function chooseModelQuery(body) {
  const results = receivedModelResults(body);
  if (modelTask(body.messages).task === r2Text) {
    const catalog = results.find(result => result.name === "scene_parts")?.value;
    if (!catalog) return ["scene_parts", {}];
    const matching = results.find(result => result.name === "scene_parts" && result.args.name === "窗");
    if (!matching) return ["scene_parts", { name: "窗" }];
    assert.deepEqual(matching.args, { name: "窗" });
    assert(catalog.projectId);
    assert.equal(matching.value.projectId, catalog.projectId);
    assert.equal(matching.value.total, 2);
    assert.deepEqual(new Set(matching.value.components.map(item => item.id)), new Set(checkComponents(catalog)));
    assert(matching.value.components.every(item => item.name === "窗"));
    if (!results.some(result => result.name === "scene_context")) return ["scene_context", { marks: "summary" }];
    return null;
  }
  const context = results.find(result => result.name === "scene_context")?.value;
  if (!context) return ["scene_context", {}];
  const requests = requestsByText(context);
  assert.equal(modelTask(body.messages).requestId, requests[0].id);
  assert.equal(context.restricted, true);
  assert.deepEqual(context.selection, writable);
  const listing = results.find(result => result.name === "scene_parts")?.value;
  if (!listing) return ["scene_parts", {}];
  checkComponents(listing);
  for (const [index, { id }] of requests.entries()) {
    const pages = results.filter(result => result.name === "inbox.marks" && result.args.requestId === id);
    const args = { requestId: id, format: "cells" };
    if (pages.length === 0) return ["domain_call", { domain: "inbox", action: "marks", args: { ...args, limit: 2 } }];
    if (pages.length === 1) return ["domain_call", { domain: "inbox", action: "marks", args: { ...args, offset: pages[0].value.nextOffset } }];
    checkMarkPages(pages[0].value, pages[1].value, id, windows[index]);
  }
  // After two paged historical lookups the model may still need the actual blocks in both candidates.
  for (const [index, spec] of windows.entries()) {
    const region = results.find(item => item.name === "scene_read_blocks" && item.args.box.from.x === spec.bounds.from.x);
    if (!region) return ["scene_read_blocks", { box: spec.bounds, revision: listing.revision }];
    assert.deepEqual(region.value.box, spec.bounds);
    const state = index === 0 ? "glass" : "blue_stained_glass";
    const expected = markCells(spec).map(({ x, y, z }) => [x, y, z, state].join(","));
    assert.deepEqual(region.value.blocks.map(row => row.join(",")).sort(), expected.sort());
  }
  return null;
}

async function testModel(page, base, sample) {
  const exchanges = [];
  const errors = [];
  let modelPosts = 0;
  const upstream = process.env.STUDIO_MODEL_ENDPOINT;
  const model = upstream ? process.env.STUDIO_MODEL_ID : "request-marks-fixture";
  const key = upstream ? process.env.STUDIO_MODEL_KEY ?? "" : "local-request-marks";
  if (upstream) assert(model, "Set STUDIO_MODEL_ID for the optional real model run.");
  const provider = createServer(async (request, response) => {
    response.setHeader("Access-Control-Allow-Origin", base);
    response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    response.setHeader("Access-Control-Allow-Private-Network", "true");
    if (request.method === "OPTIONS") { response.writeHead(204).end(); return; }
    modelPosts++;
    try {
      assert.equal(request.url, "/v1/chat/completions");
      assert.equal(request.method, "POST");
      assert.equal(request.headers.origin, base);
      assert.ok(request.headers.authorization === (key ? "Bearer " + key : undefined), "model endpoint authentication");
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      assert.equal(body.model, model);
      assert(!JSON.stringify(body).includes(privateNote), "private notes stay local");
      if (key) assert(!JSON.stringify(body).includes(key), "credentials stay out of model messages");
      const { task, requestId } = modelTask(body.messages);
      assert(task === r1Text || !upstream && task === r2Text);
      assert(requestId);
      assert(tools.every(name => body.tools.some(item => item.function.name === name)));
      let result;
      if (upstream) {
        const headers = { "Content-Type": "application/json", Origin: base };
        if (key) headers.Authorization = "Bearer " + key;
        const real = await fetch(upstream.replace(/\/+$/u, "") + "/chat/completions", {
          method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(40000),
        });
        assert.equal(real.status, 200, "real provider HTTP status");
        result = await real.json();
      } else {
        const query = chooseModelQuery(body);
        const [name, args] = query ?? [];
        result = { choices: [{ message: { role: "assistant", ...(query ? { content: null, tool_calls: [{
          id: "fixture-" + exchanges.length, type: "function", function: { name, arguments: JSON.stringify(args) },
        }] } : { content: task === r2Text ? secondModelReply : modelReply }) } }] };
      }
      exchanges.push({ body, message: result.choices[0].message });
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
    } catch (error) {
      errors.push(error);
      response.writeHead(502).end();
    }
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  try {
    await button(page, "模型 API").click();
    await page.getByLabel("API 基础网址").fill(`http://127.0.0.1:${provider.address().port}/v1`);
    await page.getByLabel("模型标识").fill(model);
    if (key) await page.getByLabel("API Key", { exact: true }).fill(key);
    await button(page, "保存模型设置").click();
    const requestCard = text => page.getByRole("list", { name: "已提交的协作请求" }).getByRole("listitem")
      .filter({ has: page.getByText(text, { exact: true }) });
    const requestIds = await Promise.all(windows.map(spec => requestCard(spec.text).getByLabel("请求 ID").innerText()));
    assert.equal(new Set(requestIds).size, windows.length);
    const taskInput = page.getByRole("textbox", { name: "建筑任务", exact: true });
    const reply = page.locator(".agent-result");
    await button(requestCard(r1Text), "用此请求询问模型").click();
    await expect(taskInput).toHaveValue(r1Text);
    const quotedRequest = page.getByText(/引用的协作请求/u).locator("code");
    await expect(quotedRequest).toHaveText(/^[\w-]+$/u);
    const selectedId = await quotedRequest.textContent();
    assert.equal(modelPosts, 0, "prefilling a submitted request does not send it to the provider");
    await button(page, "请求模型预览").click();
    try { await expect(reply).toHaveText(upstream ? /\S/u : modelReply, { timeout: upstream ? 95000 : 15000 }); }
    catch (error) { throw errors[0] ?? error; }
    if (errors.length) throw errors[0];
    const latest = exchanges.at(-1);
    assert(latest.message.content?.trim());
    await expect(reply).toHaveText(latest.message.content.trim());
    assert.match(latest.message.content, /北楼/u);
    assert.match(latest.message.content, /南楼/u);
    assert.match(latest.message.content, /本条[：:]\s*`?north-window`?(?:\s|$)/u);
    assert.match(latest.message.content, /另一条[：:]\s*`?south-window`?(?:\s|$)/u);
    const { requestId } = modelTask(exchanges[0].body.messages);
    assert.equal(requestId, selectedId);
    const results = receivedModelResults(latest.body);
    const candidates = results.filter(row => row.name === "scene_parts")
      .flatMap(row => row.value.components);
    const marks = results.filter(row => row.name === "inbox.marks");
    assert.equal(requestId, requestIds[0]);
    assert.deepEqual(new Set(marks.map(row => row.args.requestId)), new Set(requestIds));
    // The inbox can deliver the second request ID with an earlier tool reply. Check what the model actually read.
    const positionKey = ({ x, y, z }) => [x, y, z].join(",");
    for (const [index, spec] of windows.entries()) {
      assert(candidates.some(part => part.id === spec.id && part.parent === spec.parent && part.name === "窗"
        && part.path === spec.building + "/窗#" + spec.id));
      const returned = marks.filter(row => row.args.requestId === requestIds[index]).flatMap(({ value }) => {
        assert.equal(value.requestId, requestIds[index]);
        return value.format === "boxes" ? value.boxes.flatMap(cells) : value.items;
      });
      assert.deepEqual(new Set(returned.map(positionKey)), new Set(markCells(spec).map(positionKey)));
    }
    if (!upstream) {
      const priorPosts = modelPosts;
      const r2Id = requestIds[1];
      await button(requestCard(r2Text), "用此请求询问模型").click();
      await expect(taskInput).toHaveValue(r2Text);
      await expect(quotedRequest).toHaveText(r2Id);
      await expect(reply).toHaveCount(0);
      assert.equal(modelPosts, priorPosts, "loading R2 does not make an automatic provider request");
      const firstSecondExchange = exchanges.length;
      await button(page, "请求模型预览").click();
      try { await expect(reply).toHaveText(secondModelReply); }
      catch (error) { throw errors[0] ?? error; }
      const second = exchanges.slice(firstSecondExchange);
      assert.equal(modelPosts - priorPosts, 4);
      assert.equal(second.length, 4);
      for (const { body } of second) assert.equal(modelTask(body.messages).requestId, r2Id);
      const beforeScope = results.find(result => result.name === "scene_context").value;
      const afterScope = receivedModelResults(second.at(-1).body).find(result => result.name === "scene_context").value;
      for (const field of ["projectId", "revision", "contextRevision", "restricted", "selection", "maskBounds", "maskCells"]) {
        assert.deepEqual(afterScope[field], beforeScope[field], "model queries do not change the scene or " + field);
      }
      assert.deepEqual(requestsByText(afterScope).map(request => request.id), requestIds);
      console.log("Chrome + browser Chat Completions: loading R2 cleared the R1 reply locally; explicit R2 request queried two matches in the catalog project.");
    }
    assert.deepEqual(await exportSnapshot(page), sample.snapshot);
    console.log(`Chrome + browser Chat Completions (${upstream ? "real provider" : "deterministic local model"}): selected R1 without sending, queried distinct R1/R2 marks and same-name components, kept private notes local, no edits.`);
  } finally {
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
  }
}

await withStudioBrowser(async (browser, base) => {
  const sample = fixture();
  for (const test of [testMcp, testModel]) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const failures = [];
      page.on("pageerror", error => failures.push(error.message));
      await setup(page, base, sample);
      await test(page, base, sample);
      assert.deepEqual(failures, []);
    } finally { await context.close(); }
  }
});

await writeVerifyMarker(import.meta.url);
