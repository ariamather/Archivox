import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeProjectFile, encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { withStudioBrowser } from "./browser-harness.mjs";
import { writeVerifyMarker } from "../verify-marker.mjs";

async function verifyProvider(browser, studio, fixture) {
const origin = new URL(studio).origin;
const sourceProject = decodeProjectFile(await readFile(fixture));
const before = SceneHistory.fromSnapshot(sourceProject.snapshot).blocks();
const traffic = [];
let hold = false;
let delayed;
let notifyRequest;
const testKey = "fixture-credential";
const windowTask = "在圈定的斜屋面开一扇天窗。";
const deniedViewTask = "未允许截图。";
const allowedViewTask = "请从正面检查建筑。";
const viewReply = "已查看正面。";
const templateTask = "旋转伪装方块并换成橡木。";
const templatePosition = { x: 4, y: 2, z: 4 };
const templateState = "copycats:copycat_byte[top_northwest=true]";
const templateCalls = [
  ["domain_call", { domain: "template", action: "read", args: { position: templatePosition } }],
  ["domain_call", { domain: "template", action: "preview", args: { position: templatePosition, edit: { turns: 1,
    cells: { top_northwest: { material: "minecraft:oak_log[axis=x]" } },
  } } }],
];
const windowPositions = [{ x: 7, y: 7, z: 4 }, { x: 7, y: 7, z: 5 }, { x: 7, y: 7, z: 6 }];
const windowEdits = windowPositions.map((position, index) => ({ position, state: index === 1 ? "minecraft:glass" : null }));
const reference = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlXtC0AAAAASUVORK5CYII=", "base64");
const windowCalls = [
  ["scene_state", {}],
  ["scene_selection", {}],
  ["scene_read_blocks", { positions: [{ x: 0, y: 0, z: 0 }] }],
  ["scene_read_blocks", { positions: windowPositions }],
  ["edit_preview", { edit: { kind: "cells", edits: windowEdits } }],
];
const server = createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") { res.writeHead(204).end(); return; }
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") { res.writeHead(404).end(); return; }
  let json = "";
  for await (const piece of req) json += piece;
  const body = JSON.parse(json);
  traffic.push({ body, auth: req.headers.authorization, origin: req.headers.origin });
  const user = body.messages[1].content;
  const task = JSON.parse(typeof user === "string" ? user : user[0].text).task;
  const round = body.messages.filter(message => message.role === "tool").length;
  const viewTask = task === allowedViewTask || task === deniedViewTask;
  const calls = task === windowTask ? windowCalls : task === templateTask ? templateCalls : undefined;
  const results = body.messages.filter(message => message.role === "tool").map(message => JSON.parse(message.content));
  const material = { fromBlockId: "minecraft:spruce_stairs", toBlockId: "minecraft:dark_oak_stairs" };
  let [name, args] = viewTask ? ["scene_render", { source: "direction", direction: "front" }] : calls ? structuredClone(calls[round]) :
    body.tools.length === 1 ? ["edit_preview", material] :
      round ? ["edit_preview", { opId: "model-material", guards: results[0].guards, edit: { kind: "material", ...material } }] : ["scene_selection", {}];
  if (task === windowTask && args.edit) Object.assign(args, { opId: "model-skylight", guards: results[1].guards });
  if (task === templateTask && args.action === "preview") Object.assign(args.args, { opId: "model-template", guards: results[0].guards });
  const respond = () => {
    res.setHeader("Content-Type", "application/json");
    const message = viewTask && round ? { role: "assistant", content: viewReply } : {
      role: "assistant", tool_calls: [{ type: "function", id: `fixture-${round}`, function: { name, arguments: JSON.stringify(args) } }],
    };
    res.end(JSON.stringify({ choices: [{ message }] }));
  };
  if (hold) { delayed = respond; notifyRequest(); } else respond();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8000);
  const failures = [];
  page.on("pageerror", e => failures.push(e.message));
  const button = name => page.getByRole("button", { name, exact: true });
  const saved = () => page.locator(".save-status").filter({ hasText: "已存于本机" }).waitFor();
  async function exportBlocks() {
    await saved();
    await button("更多导出选项").click();
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: /便携工程包 \(\.voxelproj\)/ }).click();
    return SceneHistory.fromSnapshot(decodeProjectFile(await readFile(await (await download).path())).snapshot).blocks();
  }
  async function inspect({ x, y, z }) {
    await button("结构").click();
    const form = page.locator(".coordinate-form");
    if (!await form.isVisible()) await page.getByText("按坐标查看", { exact: true }).click();
    for (const [axis, value] of Object.entries({ x, y, z })) await form.locator(`[name=${axis}]`).fill(String(value));
    await form.getByRole("button", { name: "查看", exact: true }).click();
  }
  await page.goto(studio);
  await saved();
  await page.locator('input[type="file"][accept*=".voxelproj"]').setInputFiles(fixture);
  await button("作为独立副本打开").click();
  await button("双坡屋顶").click();
  await button("模型 API").click();
  await page.getByLabel("API 基础网址").fill("http://127.0.0.1:" + server.address().port + "/v1");
  await page.getByLabel("模型标识").fill("http-fixture");
  await page.getByLabel("API Key", { exact: true }).fill(testKey);
  await button("保存模型设置").click();
  await page.getByRole("textbox", { name: "建筑任务", exact: true }).fill("把云杉楼梯换成深色橡木楼梯，保留朝向。");
  await button("预览选区换材").click();
  await page.getByText("选区 125 格 · 改动 109 格 · 跳过 0 格").waitFor();
  assert.equal(traffic.length, 1);
  assert.deepEqual(traffic[0].body.tools.map(tool => tool.function.name), ["edit_preview"]);
  assert.deepEqual(await exportBlocks(), before);
  await button("放弃预览").click();
  traffic.length = 0;
  await button("请求模型预览").click();
  await page.getByText("选区 125 格 · 改动 109 格 · 跳过 0 格").waitFor();
  assert.equal(traffic.length, 2);
  const [{body, auth, origin: actualOrigin}] = traffic;
  assert.equal(actualOrigin, origin);
  assert.equal(auth, "Bearer " + testKey);
  const sent = JSON.parse(body.messages.find(msg => msg.role === "user").content);
  assert.deepEqual(Object.keys(sent).sort(), ["selection", "task"]);
  assert.equal(sent.selection.blockCount, 125);
  assert.equal(sent.selection.materials.find(m => m.blockId === "minecraft:spruce_stairs").count, 109);
  assert.deepEqual(await exportBlocks(), before, "preview must be read-only");
  await button("应用改动").click();
  await page.getByText(/已应用 109 格/).waitFor();
  const after = await exportBlocks();
  const expected = before.map(b => b.state.startsWith("minecraft:spruce_stairs") ?
    { ...b, state: b.state.replace("minecraft:spruce_stairs", "minecraft:dark_oak_stairs") } : b);
  assert.deepEqual(after, expected, "every block, position, and state");
  await button("撤销").click();
  await saved();
  assert.deepEqual(await exportBlocks(), before);

  // Preparing a model task with an explicit image and mark stays local until submission.
  await inspect(windowPositions[0]);
  const taskField = page.getByRole("textbox", { name: "建筑任务", exact: true });
  await taskField.fill(windowTask);
  await button("附上所选方块坐标").click();
  await page.getByLabel("模型参考图", { exact: true }).setInputFiles({ name: "reference.png", mimeType: "image/png", buffer: reference });
  await button("双坡屋顶").click();
  assert.equal(await taskField.inputValue(), windowTask);
  await button("移除参考图 reference.png").waitFor();
  assert.equal(traffic.length, 2, "preparing the task must not contact the provider");
  await button("请求模型预览").click();
  await page.getByRole("article", { name: "建造改动预览" }).waitFor();
  assert.equal(traffic.length, 7, "four reads plus one final proposal over HTTP");
  const turns = traffic.slice(2).map(({ body }) => body);
  const [first] = turns;
  assert.equal(first.messages[1].content[1].image_url.url, `data:image/png;base64,${reference.toString("base64")}`);
  assert.deepEqual(JSON.parse(first.messages[1].content[0].text).markedPositions, [windowPositions[0]]);
  assert(first.tools.some(tool => tool.function.name === "domain_call"));
  assert(first.tools.every(tool => tool.function.name !== "edit_commit"), "legacy preview apply tools must stay out of the model request");
  const last = turns.at(-1);
  const results = last.messages.filter(message => message.role === "tool");
  assert.deepEqual(results.map(result => result.tool_call_id), ["fixture-0", "fixture-1", "fixture-2", "fixture-3"]);
  const [project, selection, outside, exact] = results.map(message => JSON.parse(message.content));
  assert.equal(project.parts[0].name, "双坡屋顶");
  assert.equal(project.blockCount, before.length);
  assert.equal(project.projectId, project.guards.projectId);
  assert.equal(selection.blockCount, 125);
  assert.equal(outside.error.code, "position_outside_selection");
  assert.deepEqual(exact.blocks.map(block => block.position), windowPositions);
  assert(exact.blocks.every(block => block.blockId === "minecraft:spruce_stairs" && block.properties.facing === "east"));
  assert(turns.every(body => !JSON.stringify(body).includes(testKey)));
  assert.deepEqual(await exportBlocks(), before, "construction preview must remain read-only");
  await button("应用改动").click();
  await page.getByText(/已应用 3 格/).waitFor();
  const skylight = before.flatMap(block => {
    const edit = windowEdits.find(({ position }) => position.x === block.x && position.y === block.y && position.z === block.z);
    return !edit ? [block] : edit.state ? [{ ...block, state: edit.state }] : [];
  });
  assert.deepEqual(await exportBlocks(), skylight, "window edits affect only the proposed positions");
  await button("撤销").click();
  assert.deepEqual(await exportBlocks(), before, "one undo restores all three cells");

  const allowView = page.getByRole("checkbox", { name: "允许模型查看建筑截图" });
  await button("移除参考图 reference.png").click();
  await button("移除标记 7, 7, 4").click();
  await taskField.fill(deniedViewTask);
  assert.equal(await allowView.isChecked(), false, "building screenshot consent defaults to off");
  await button("请求模型预览").click();
  await page.getByText(/模型返回的内容不符合工作台协议/).waitFor();
  assert.equal(traffic.length, 10, "invalid unsolicited screenshots are retried only within the correction budget");
  assert(traffic[7].body.tools.every(tool => tool.function.name !== "scene_render"));
  assert.equal(typeof traffic[7].body.messages[1].content, "string");
  await taskField.fill(allowedViewTask);
  await allowView.check();
  await button("请求模型预览").click();
  await page.getByText(viewReply, { exact: true }).waitFor();
  assert.equal(traffic.length, 12);
  assert(traffic[10].body.tools.some(tool => tool.function.name === "scene_render"));
  const viewTurn = traffic[11].body;
  assert(viewTurn.tools.every(tool => tool.function.name !== "scene_render"), "allow one capture per request");
  const { generation, baseMaterials, ...view } = JSON.parse(viewTurn.messages.at(-2).content);
  assert.deepEqual(view, { view: "front", width: 640, height: 480, imageFollows: true });
  assert(Number.isSafeInteger(generation));
  assert(["loading", "unavailable", "minecraft:1.20.1"].includes(baseMaterials));
  assert.equal(viewTurn.messages.at(-1).role, "user");
  const jpeg = viewTurn.messages.at(-1).content[1].image_url.url;
  assert.match(jpeg, /^data:image\/jpeg;base64,\/9j\//u);
  const jpegBytes = Buffer.from(jpeg.split(",")[1], "base64");
  assert(jpegBytes.length > 1000 && jpegBytes.length <= 72 * 1024);
  assert.deepEqual([...jpegBytes.subarray(-2)], [255, 217]);
  assert.equal(await allowView.isChecked(), true, "retain the user's building screenshot consent after the request");

  await button("双坡屋顶").click();
  await page.getByRole("textbox", { name: "建筑任务", exact: true }).fill("把云杉楼梯换成深色橡木楼梯，保留朝向。");
  hold = true;
  const request = new Promise(resolve => { notifyRequest = resolve; });
  await button("请求模型预览").click();
  await request;
  await button("工程库").click();
  await button("云杉小屋").click();
  await page.getByRole("heading", { name: "云杉小屋", exact: true }).waitFor();
  delayed();
  assert.equal(await page.getByRole("article", { name: "换材预览" }).count(), 0);
  assert.deepEqual(await exportBlocks(), before, "switching projects cannot transfer a delayed model proposal");

  hold = false;
  const templateScene = SceneHistory.fromSnapshot(sourceProject.snapshot);
  templateScene.apply([{ ...templatePosition, state: templateState }]);
  const templateBefore = templateScene.blocks();
  const templateTitle = "模型模板验收";
  const templateFixture = encodeProjectFile({ ...sourceProject, title: templateTitle, snapshot: templateScene.exportSnapshot() });
  await page.locator('input[type="file"][accept*=".voxelproj"]').setInputFiles({
    name: "model-template.voxelproj", mimeType: "application/octet-stream", buffer: Buffer.from(templateFixture),
  });
  await button("作为独立副本打开").click();
  await page.getByRole("heading", { name: templateTitle }).waitFor();
  await inspect(templatePosition);
  await button("模型 API").click();
  await taskField.fill(templateTask);
  await button("请求模型预览").click();
  const templatePreview = page.getByRole("article", { name: "模板改动预览" });
  await templatePreview.getByText("minecraft:oak_log[axis=z]").waitFor();
  const templateRead = JSON.parse(traffic.at(-1).body.messages.at(-1).content);
  assert.equal(templateRead.state, templateState);
  assert.deepEqual(templateRead.cells.filter(cell => cell.enabled).map(cell => cell.key), ["top_northwest"]);
  assert.deepEqual(await exportBlocks(), templateBefore, "template preview must remain read-only");
  await button("应用改动").click();
  await page.getByText(/已应用 1 格/).waitFor();
  const templateAfter = (await exportBlocks()).find(block => block.x === templatePosition.x && block.y === templatePosition.y && block.z === templatePosition.z);
  assert.match(templateAfter.state, /top_northeast=true/);
  assert(templateAfter.entity?.length, "applying the scoped template stores the new material data");
  await button("撤销").click();
  assert.deepEqual(await exportBlocks(), templateBefore);
  await page.reload();
  await saved();
  assert.equal(await page.evaluate(k => JSON.stringify(localStorage).includes(k) || JSON.stringify(sessionStorage).includes(k), testKey), false);
  assert.deepEqual(failures, []);
  console.log("Chrome / BYOK HTTP fixture: material replacement; model task with explicit reference photo and mark; scoped project/selection/block reads; opt-in JPEG named view; window and template previews, exact applies and undo; project-switch cancellation; session-only key.");
} finally {
  server.closeAllConnections();
  server.close();
}
}

const scratch = await mkdtemp(join(tmpdir(), "voxel-provider-fixture-"));
try {
  const fixture = process.argv[2] ?? join(scratch, "roof.voxelproj");
  if (!process.argv[2]) execFileSync(process.execPath,
    [fileURLToPath(new URL("./make-roof-fixture.mjs", import.meta.url)), fixture], { stdio: "inherit" });
  if (process.env.STUDIO_URL && !process.env.VOXEL_STUDIO_BUILD) {
    const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || "playwright");
    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
    try { await verifyProvider(browser, process.env.STUDIO_URL, fixture); }
    finally { await browser.close(); }
  } else {
    await withStudioBrowser((browser, base) => verifyProvider(browser, base, fixture));
  }
  await writeVerifyMarker(import.meta.url);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
