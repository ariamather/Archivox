import { writeVerifyMarker } from "../verify-marker.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { importBlockEntity } from "../../packages/schematic/src/exchange-common.ts";
import { authorizeWorkspace, button, expect, exportSnapshot, saved, withStudioBrowser } from "./browser-harness.mjs";

const title = "A 窗、B 墙 · Agent 验收";
const partA = "A 窗";
const partB = "B 墙";
const point = (x, y, z = 4) => ({ x, y, z });
const a = { from: point(1, 1), to: point(7, 5) };
const b = { from: point(10, 1), to: point(16, 5) };
const windowA = { from: point(3, 3), to: point(5, 4) };
const windowB = { from: point(12, 3), to: point(14, 4) };
const whole = { from: point(0, 0, 0), to: point(17, 6, 8) };
const task = "参考 A 窗的空洞，在 B 墙开一扇同样的窗，只允许改 B 墙。请先读取 A 窗和 B 墙的格子，并查看正面。";
const verifyReply = "复查完成，A 窗保留，B 墙已有同样的开口。";
const toolsInChain = ["scene_state", "scene_context", "inbox.marks", "scene_read_blocks", "scene_render", "construction.preview_operations"];
function posKey(position) {
  const [x, y, z] = Array.isArray(position) ? position : [position.x, position.y, position.z];
  return `${x},${y},${z}`;
}
const isInside = (position, { from, to }) =>
  ["x", "y", "z"].every(axis => from[axis] <= position[axis] && position[axis] <= to[axis]);
const guards = ({ projectId, revision, contextRevision }) => ({
  projectId, revision, contextRevision,
});
const eraseWindow = { type: "fill", ...windowB, block: "air" };

async function fixture() {
  const blocks = [];
  for (const box of [a, b]) {
    for (let x = box.from.x; x <= box.to.x; x++) {
      for (let y = box.from.y; y <= box.to.y; y++) {
        const p = point(x, y);
        if (!isInside(p, windowA)) blocks.push({ ...p, state: x === 13 && y === 3 ? "minecraft:bricks" : "minecraft:stone_bricks" });
      }
    }
  }
  const chestPosition = point(13, 1, 3);
  blocks.push(
    { ...point(12, 3, 3), state: "minecraft:glass" },
    { ...point(13, 0, 3), state: "minecraft:cobblestone" },
    { ...chestPosition, state: "minecraft:chest[facing=north,type=single,waterlogged=false]",
      entity: await importBlockEntity({ id: "minecraft:chest", CustomName: '{"text":"窗口验收物品箱"}' }, Object.values(chestPosition)) },
  );
  const parts = [[partA, a], [partB, b]].map(([name, { from: min, to: max }], index) => ({ id: "wall-" + index, name, min, max }));
  const snapshot = new SceneHistory(blocks, parts).exportSnapshot();
  const data = encodeProjectFile({ sourceProjectId: "reference-window-fixture", sourceRevision: 1, title,
    size: { width: 18, height: 7, length: 9 }, snapshot, assets: [] });
  return { bytes: Buffer.from(data), snapshot };
}

async function loadFixture(page, base, sample) {
  await page.goto(base);
  await saved(page);
  await page.locator('input[type="file"][accept*=".voxelproj"]').setInputFiles({
    name: "reference-window.voxelproj", mimeType: "application/octet-stream", buffer: sample.bytes,
  });
  await button(page, "作为独立副本打开").click();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await saved(page);
  await button(page, partA).click();
  await button(page, "将选区设为参考").click();
  await button(page, partB).click();
  await button(page, "锁定选区为写入范围").click();
  await button(page, "三维视图").click();
}

function assertWindow(snapshot, baseline) {
  const source = SceneHistory.fromSnapshot(baseline);
  const before = source.blocks();
  const expected = before.filter(block => !isInside(block, windowB));
  assert.equal(before.length - expected.length, 6);
  const changed = SceneHistory.fromSnapshot(snapshot);
  assert.deepEqual(changed.blocks(), expected, "only the six B cells changed, including unchanged typed block entity data outside B");
  assert.deepEqual(changed.parts(), source.parts());
  assert.equal(snapshot.cursor, baseline.cursor + 1, "the window is one history entry");
}

async function assertPng(page, data) {
  assert.equal(Buffer.from(data, "base64").subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const size = await page.evaluate(async (base64) => {
    const blob = await (await fetch("data:image/png;base64," + base64)).blob();
    const bitmap = await createImageBitmap(blob);
    const result = [bitmap.width, bitmap.height];
    bitmap.close();
    return result;
  }, data);
  assert(size.every(dimension => dimension > 0));
  return size;
}

async function testMcp(page, base, baseline) {
  const { rpc, call, read, token } = await authorizeWorkspace(page, base, title);
  const list = (await rpc("tools/list")).tools.map(tool => tool.name);
  assert(["scene_state", "scene_context", "scene_read_blocks", "scene_render", "domain_call"].every(name => list.includes(name)));
  assert(list.includes("scene_inspect"));
  const previous = await read("scene_state");
  assert.equal(previous.name, title);
  assert.deepEqual(previous.size, { x: 18, y: 7, z: 9 });
  const inspected = await call("scene_inspect", { revision: previous.revision });
  assert(inspected.content.every(entry => entry.type === "text"));
  const inspection = inspected.structuredContent;
  assert.deepEqual(JSON.parse(inspected.content[0].text), inspection);
  assert.equal(inspection.blockCount, 67);
  assert.equal(inspection.revision, previous.revision);
  assert.deepEqual(inspection.bounds, { from: point(1, 0, 3), to: point(16, 5, 4) });
  const context = await read("scene_context");
  assert.equal(context.projectId, previous.projectId);
  assert.equal(context.revision, previous.revision);
  assert.equal(context.restricted, true);
  assert.deepEqual(context.selection, b);
  assert.equal(context.voxelStudio.restrictionCells, 35);
  const marks = await read("domain_call", { domain: "inbox", action: "marks", args: { format: "cells" } });
  assert.equal(marks.cells, 35);
  assert.equal(marks.total, 35);
  assert.equal(new Set(marks.items.map(posKey)).size, 35);
  assert(marks.items.every(position => isInside(position, a)));
  await button(page, partA).click();
  assert.deepEqual(await read("scene_context"), context, "ordinary selection does not change the locked range or marks");
  await button(page, "三维视图").click();
  // Reading A stays possible even while writing is locked to B.
  const source = await read("scene_read_blocks", { revision: previous.revision, box: a });
  assert.equal(source.blocks.length, 29);
  assert.equal(source.total, 29);
  assert.deepEqual(source.blocks[0], [1, 1, 4, "stone_bricks"]);
  const firstPage = await read("scene_read_blocks", { revision: previous.revision, box: a, limit: 4 });
  const secondPage = await read("scene_read_blocks", { revision: previous.revision, box: a, offset: firstPage.nextOffset });
  assert.equal(firstPage.nextOffset, 4);
  assert.equal(secondPage.offset, 4);
  assert.deepEqual([...firstPage.blocks, ...secondPage.blocks], source.blocks);
  const target = await read("scene_read_blocks", { revision: previous.revision, box: b });
  assert.equal(target.blocks.length, 35);
  const canvas = page.locator(".build-viewport canvas:visible").first();
  const camera = await canvas.screenshot();

  async function render(revision) {
    const reply = await call("scene_render", { revision: revision, source: "scene", view: { camera: "front", focus: whole } });
    const frame = reply.content.find(entry => entry.type === "image");
    assert.equal(frame?.mimeType, "image/png");
    await assertPng(page, frame.data);
    return frame.data;
  }
  const beforeFrame = await render(previous.revision);
  const pose = { position: point(13, 4.5, 14), target: point(13, 3, 4) };
  const section = await call("scene_render", { revision: previous.revision, source: "scene", view: { pose, focus: b, section: b, width: 640, height: 360 } });
  const sectionFrame = section.content.find(entry => entry.type === "image");
  assert.equal(sectionFrame?.mimeType, "image/png");
  assert.deepEqual(await assertPng(page, sectionFrame.data), [640, 360]);
  assert.deepEqual(section.structuredContent.cameraPose.eye, pose.position);
  assert.deepEqual(section.structuredContent.cameraPose.target, pose.target);
  assert.deepEqual(section.structuredContent.view.section, b);
  assert.notEqual(sectionFrame.data, beforeFrame);
  assert.deepEqual(await canvas.screenshot(), camera, "MCP still capture preserves the user's view");

  const disallowed = { type: "set", from: a.from, block: "air" };
  const mixed = await call("domain_call", { domain: "construction", action: "preview_operations", args: { opId: crypto.randomUUID(), guards: guards(context), label: "混入 A 的无效批次", operations: [eraseWindow, disallowed] } }, true);
  assert.match(mixed.structuredContent.error.code, /outside.selection|outside.scope/u);
  await call("domain_call", { domain: "construction", action: "preview_operations", args: { opId: crypto.randomUUID(), guards: { ...guards(context), contextRevision: context.contextRevision + 1 }, label: "陈旧上下文", operations: [eraseWindow] } }, true);
  assert.deepEqual(await exportSnapshot(page), baseline, "mixed or stale batch adds no cells or history");

  const preview = await read("domain_call", { domain: "construction", action: "preview_operations", args: { opId: crypto.randomUUID(), guards: guards(context), label: "参考 A 窗在 B 墙开窗", operations: [eraseWindow] } });
  assert.deepEqual(await exportSnapshot(page), baseline);
  await read("edit_commit", { opId: "locked-window-commit", previewId: preview.previewId });
  assertWindow(await exportSnapshot(page), baseline);
  const applied = await read("scene_state");
  assert(applied.revision > previous.revision);
  assert.equal((await read("scene_inspect", { revision: applied.revision })).blockCount, 61);
  assert.deepEqual((await read("scene_read_blocks", { revision: applied.revision, box: a })).blocks, source.blocks);
  assert.equal((await read("scene_read_blocks", { revision: applied.revision, box: b })).blocks.length, 29);
  const afterFrame = await render(applied.revision);
  assert.notEqual(afterFrame, beforeFrame, "the same offscreen view changes after carving the opening");

  if (process.env.VOXEL_MCP_CLIENT) {
    const { openCliClient } = await import("./cli-client.mjs");
    const client = await openCliClient(process.env.VOXEL_MCP_CLIENT, base, token);
    try { assert.equal((await client.call("scene_state")).revision, applied.revision); }
    finally { await client.close(); }
  }
  await button(page, "撤销").click();
  const reverted = await exportSnapshot(page);
  assert.equal(reverted.cursor, baseline.cursor);
  assert.deepEqual(SceneHistory.fromSnapshot(reverted).blocks(), SceneHistory.fromSnapshot(baseline).blocks());
  assert.equal(await render((await read("scene_state")).revision), beforeFrame);
  const unlock = button(page, "解除写入限制");
  await unlock.click();
  const open = await read("scene_context");
  assert.equal(open.restricted, false);
  assert.deepEqual(open.maskBounds, a);
  const unlocked = await read("domain_call", { domain: "construction", action: "preview_operations", args: { opId: crypto.randomUUID(), guards: guards(open), label: "未锁定时施工", operations: [eraseWindow] } });
  await read("edit_commit", { opId: "unlocked-window-commit", previewId: unlocked.previewId });
  const current = await read("scene_state");
  assert.equal((await read("scene_read_blocks", { revision: current.revision, box: b })).total, 29);
  assert.equal((await read("scene_read_blocks", { revision: current.revision, box: a })).total, 29);
  await button(page, "撤销").click();
  assert.deepEqual(SceneHistory.fromSnapshot(await exportSnapshot(page)).blocks(), SceneHistory.fromSnapshot(baseline).blocks());
  console.log("Chrome + OAuth MCP: exact A marks, locked B, six cells only, atomic and stale rejection, verified PNGs, one undo.");
}

function actionName(name, args) {
  return name === "domain_call" ? args.domain + "." + args.action : name;
}

function chooseModelCall(body, verifying) {
  const seen = new Map();
  for (const message of body.messages) {
    if (message.role !== "assistant") continue;
    for (const call of message.tool_calls ?? []) {
      const result = body.messages.find(item => item.role === "tool" && item.tool_call_id === call.id);
      assert.ok(result, "the provider receives every tool result it requested");
      const id = actionName(call.function.name, JSON.parse(call.function.arguments));
      seen.set(id, [...(seen.get(id) ?? []), JSON.parse(result.content)]);
    }
  }
  const context = seen.get("scene_context")?.[0];
  if (!context) return ["scene_context", {}];
  const scene = seen.get("scene_state")?.[0];
  if (!scene) return ["scene_state", {}];
  const marks = seen.get("inbox.marks")?.[0];
  if (!marks) return ["domain_call", { domain: "inbox", action: "marks", args: { format: "boxes" } }];
  assert.equal(context.restricted, true);
  assert.deepEqual(context.selection, b);
  assert.equal(marks.cells, 35);
  const referenceBox = context.maskBounds;
  assert.deepEqual(referenceBox, a);
  assert.deepEqual(marks.boxes, [referenceBox]);
  const regions = seen.get("scene_read_blocks") ?? [];
  const reference = regions.find(region => isInside(region.box.from, referenceBox));
  if (!reference) return ["scene_read_blocks", { box: referenceBox, revision: scene.revision }];
  const target = regions.find(region => isInside(region.box.from, context.selection));
  if (!target) return ["scene_read_blocks", { box: context.selection, revision: scene.revision }];
  if (!seen.has("scene_render")) return ["scene_render", { source: "scene", revision: scene.revision, view: { camera: "front" } }];

  modelImage(body);
  assert.equal(reference.blocks.length, 29);
  const occupied = new Set(reference.blocks.map(posKey));
  const targetOccupied = new Set(target.blocks.map(posKey));
  assert.equal(target.blocks.length, verifying ? 29 : 35);
  const operations = [];
  for (let x = referenceBox.from.x; x <= referenceBox.to.x; x++) {
    for (let y = referenceBox.from.y; y <= referenceBox.to.y; y++) {
      const referencePosition = point(x, y, referenceBox.from.z);
      if (occupied.has(posKey(referencePosition))) continue;
      const from = point(x - referenceBox.from.x + context.selection.from.x,
        y - referenceBox.from.y + context.selection.from.y, context.selection.from.z);
      assert.equal(targetOccupied.has(posKey(from)), !verifying);
      operations.push({ type: "set", from, block: "air" });
    }
  }
  assert.equal(operations.length, 6);
  if (verifying) return null;
  return ["domain_call", { domain: "construction", action: "preview_operations", args: { opId: "model-window-stage", guards: context.guards, label: "在 B 墙按 A 窗开洞", operations } }];
}

function modelImage({ messages }) {
  const images = messages.flatMap(({ content }) => Array.isArray(content)
    ? content.filter(part => part.type === "image_url").map(part => part.image_url.url) : []);
  assert.equal(images.length, 1);
  assert.match(images[0], /^data:image\/png;base64,/u);
  return images[0].split(",")[1];
}

async function testModel(page, base, baseline) {
  const errors = [];
  const replies = [];
  const upstream = process.env.STUDIO_MODEL_ENDPOINT;
  const model = upstream ? process.env.STUDIO_MODEL_ID : "reference-window-fixture";
  const key = upstream ? process.env.STUDIO_MODEL_KEY ?? "" : "local-window-acceptance";
  if (upstream) assert(model, "Set STUDIO_MODEL_ID for the optional real model run.");
  const server = createServer(async (request, response) => {
    response.setHeader("Access-Control-Allow-Origin", base);
    response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    response.setHeader("Access-Control-Allow-Private-Network", "true");
    if (request.method === "OPTIONS") { response.writeHead(204).end(); return; }
    try {
      assert.equal(request.url, "/v1/chat/completions");
      assert.equal(request.method, "POST");
      assert.equal(request.headers.origin, base);
      assert.ok(request.headers.authorization === (key ? "Bearer " + key : undefined), "model endpoint authentication");
      const bytes = [];
      for await (const chunk of request) bytes.push(chunk);
      const body = JSON.parse(Buffer.concat(bytes));
      assert.equal(body.model, model);
      if (key) assert.equal(JSON.stringify(body).includes(key), false, "credentials never appear in messages or tools");
      const serialized = JSON.stringify(body.messages);
      const verifying = body.messages.some(message => message.role === "user" &&
        (typeof message.content === "string" ? message.content : message.content[0]?.text)?.includes("施工后复核"));
      assert(serialized.includes(task));
      if (verifying) assert(!body.tools.some(tool => tool.function.name === "edit_preview"));
      if (upstream) {
        const headers = { "Content-Type": "application/json", Origin: base };
        if (key) headers.Authorization = "Bearer " + key;
        const provider = await fetch(upstream.replace(/\/+$/u, "") + "/chat/completions", {
          method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(40000),
        });
        assert.equal(provider.status, 200, "real provider HTTP status");
        const result = await provider.json();
        const message = result.choices?.[0]?.message;
        const tool = message?.tool_calls?.[0]?.function;
        replies.push({ name: tool && actionName(tool.name, JSON.parse(tool.arguments)), body, content: message?.content });
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
        return;
      }
      const chosen = chooseModelCall(body, verifying);
      if (chosen) assert(body.tools.some(tool => tool.function.name === chosen[0]), `Model call ${chosen[0]} is not advertised`);
      const [name, args] = chosen ?? [];
      replies.push({ name: actionName(name, args), args, body });
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: {
        role: "assistant", ...(chosen ? { content: null, tool_calls: [{
          id: "fixture-" + replies.length, type: "function", function: { name, arguments: JSON.stringify(args) },
        }] } : { content: verifyReply }),
      } }] }));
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
    await page.getByLabel("模型标识").fill(model);
    if (key) await page.getByLabel("API Key", { exact: true }).fill(key);
    await button(page, "保存模型设置").click();
    const input = page.getByRole("textbox", { name: "建筑任务", exact: true });
    await input.fill(task);
    const viewConsent = page.getByRole("checkbox", { name: "允许模型查看建筑截图" });
    assert.equal(await viewConsent.isChecked(), false);
    await viewConsent.check();
    const canvas = page.locator(".build-viewport canvas:visible").first();
    const camera = await canvas.screenshot();
    await button(page, "请求模型预览").click();
    const preview = page.getByRole("article", { name: "建造改动预览" });
    try { await expect(preview).toContainText("改动 6 格", { timeout: 45000 }); }
    catch (error) { throw errors[0] ?? error; }
    assert.deepEqual(errors, []);
    assert.equal(replies.at(-1).name, "construction.preview_operations");
    if (!upstream) assert(toolsInChain.every(name => replies.some(reply => reply.name === name)));
    assert.deepEqual(await canvas.screenshot(), camera, "model still capture preserves the user's view");
    assert.deepEqual(await exportSnapshot(page), baseline, "the model proposal stays read-only until approval");
    const beforeReview = replies.at(-1).body;
    await button(page, "应用改动").click();
    try { await expect(page.locator(".agent-result")).toHaveText(upstream ? /\S/u : verifyReply, { timeout: 45000 }); }
    catch (error) { throw errors[0] ?? error; }
    if (upstream) {
      assert(replies.at(-1).content?.trim());
      await expect(page.locator(".agent-result")).toHaveText(replies.at(-1).content.trim());
    }
    const firstImage = modelImage(beforeReview);
    const reviewImage = modelImage(replies.at(-1).body);
    await assertPng(page, firstImage);
    await assertPng(page, reviewImage);
    assert.notEqual(reviewImage, firstImage, "the post-apply model capture sees the changed B wall");
    assertWindow(await exportSnapshot(page), baseline);
    await button(page, "撤销").click();
    const reverted = await exportSnapshot(page);
    assert.equal(reverted.cursor, baseline.cursor);
    assert.deepEqual(SceneHistory.fromSnapshot(reverted).blocks(), SceneHistory.fromSnapshot(baseline).blocks());
    console.log(`Chrome + browser Chat Completions (${upstream ? "real provider" : "deterministic local fixture"}): A/B reads, consented still, exact read-only preview, approval, review and one undo.`);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

await withStudioBrowser(async (browser, base) => {
  const sample = await fixture();
  for (const test of [testMcp, testModel]) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const failures = [];
      page.on("pageerror", error => failures.push(error.message));
      await loadFixture(page, base, sample);
      const before = await exportSnapshot(page);
      assert.deepEqual(before, sample.snapshot);
      await test(page, base, before);
      assert.deepEqual(failures, []);
    } finally { await context.close(); }
  }
});

await writeVerifyMarker(import.meta.url);
