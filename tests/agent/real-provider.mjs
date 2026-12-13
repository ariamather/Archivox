import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decodeProjectFile, encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { importBlockEntity } from "../../packages/schematic/src/exchange-common.ts";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright");
const argument = process.argv[2];
if (!argument) throw new Error("Supply the roof .voxelproj or pass --window for the generated wall fixture.");
const windowTest = argument === "--window";
const studio = process.env.STUDIO_URL ?? "http://127.0.0.1:4175/";
const endpoint = process.env.STUDIO_MODEL_ENDPOINT;
const model = process.env.STUDIO_MODEL_ID;
if (!endpoint || !model) throw new Error("Set STUDIO_MODEL_ENDPOINT and STUDIO_MODEL_ID.");
const testKey = process.env.STUDIO_MODEL_KEY ?? "";
const artifactDir = process.env.STUDIO_WINDOW_ARTIFACT_DIR;

const wallTitle = "石砖外墙 · 开窗验收";
const wallPart = "石砖外墙";
const wallRange = { min: { x: 3, y: 1, z: 4 }, max: { x: 9, y: 5, z: 4 } };
const windowTask = "请先从正对墙面的视角看一眼截图，再读取选区和窗洞位置的方块状态。在选中的墙上开一扇左右居中的窗，窗洞宽三格、高两格，下方留两排原砖，上方留一排原砖。窗洞留空，不加玻璃或边框。请给我预览。";
const key = ({ x, y, z }) => `${x},${y},${z}`;
const opening = new Set(["5,3,4", "5,4,4", "6,3,4", "6,4,4", "7,3,4", "7,4,4"]);

async function makeWallFixture() {
  const blocks = [];
  for (let x = 2; x <= 10; x++) {
    blocks.push({ x, y: 0, z: 4, state: "minecraft:cobblestone" });
    blocks.push({ x, y: 6, z: 4, state: "minecraft:spruce_planks" });
    for (let y = 1; y <= 5; y++) {
      const state = x === 2 || x === 10 ? "minecraft:stripped_spruce_log[axis=y]"
        : x === 6 && y === 3 ? "minecraft:bricks" : "minecraft:stone_bricks";
      blocks.push({ x, y, z: 4, state });
    }
  }
  // A block directly behind the future opening is outside the selected plane.
  blocks.push({ x: 5, y: 3, z: 3, state: "minecraft:glass" });
  const chest = await importBlockEntity({ id: "minecraft:chest", CustomName: '{"text":"外墙验收物品箱"}' }, [8, 1, 3]);
  blocks.push({ x: 8, y: 0, z: 3, state: "minecraft:cobblestone" });
  blocks.push({ x: 8, y: 1, z: 3, state: "minecraft:chest[facing=north,type=single,waterlogged=false]", entity: chest });
  const scene = new SceneHistory(blocks, [{ id: "wall", name: wallPart, ...wallRange }]);
  return encodeProjectFile({ sourceProjectId: "wall-window-fixture", sourceRevision: 1, title: wallTitle,
    size: { width: 13, height: 8, length: 9 }, snapshot: scene.exportSnapshot(), assets: [] });
}

const bytes = windowTest ? await makeWallFixture() : await readFile(argument);
const source = decodeProjectFile(bytes);
const fixture = windowTest ? { name: "wall-window.voxelproj", mimeType: "application/octet-stream",
  buffer: Buffer.from(bytes) } : argument;
const before = SceneHistory.fromSnapshot(source.snapshot);
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(90000);
  const failures = [];
  page.on("pageerror", e => failures.push(e.message));
  const button = name => page.getByRole("button", { name, exact: true });
  const saved = () => page.locator(".save-status").filter({ hasText: "已存于本机" }).waitFor();
  async function exportProjectBytes() {
    await saved();
    await button("更多导出选项").click();
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: /便携工程包 \(\.voxelproj\)/ }).click();
    return readFile(await (await download).path());
  }
  const exportProject = async () => decodeProjectFile(await exportProjectBytes());
  const exportScene = async () => SceneHistory.fromSnapshot((await exportProject()).snapshot);
  await page.goto(studio);
  await saved();
  await page.locator('input[type="file"][accept*=".voxelproj"]').setInputFiles(fixture);
  await button("作为独立副本打开").click();
  await page.getByRole("heading", { name: source.title, exact: true }).waitFor();
  await button(windowTest ? wallPart : "双坡屋顶").click();
  await button("模型 API").click();
  await page.getByLabel("API 基础网址").fill(endpoint);
  await page.getByLabel("模型标识").fill(model);
  await page.getByLabel("API Key", { exact: true }).fill(testKey);
  await button("保存模型设置").click();
  const taskField = page.getByLabel("建筑任务", { exact: true });
  if (windowTest) {
    const completionUrl = new URL(endpoint.trim().replace(/\/+$/u, "") + "/chat/completions");
    const exchanges = [];
    page.on("response", response => {
      if (response.url() === completionUrl.href && response.request().method() === "POST") exchanges.push(response);
    });
    const baseline = await exportProject();
    assert.deepEqual(baseline.snapshot, source.snapshot, "the ordinary import preserves the wall and all surrounding blocks");
    const consent = page.getByRole("checkbox", { name: "允许模型查看建筑截图" });
    assert.equal(await consent.isChecked(), false, "the building image initially requires consent");
    await consent.check();
    await taskField.fill(windowTask);
    await button("请求模型预览").click();
    const preview = page.getByRole("article", { name: "建造改动预览" });
    const feedback = page.locator(".agent-result");
    await preview.or(feedback).first().waitFor();
    if (!await preview.isVisible()) throw new Error(`Model did not submit a build preview: ${await feedback.textContent()}`);
    await preview.getByText("改动 6 格 · 放置 0 · 替换 0 · 清除 6 · 未变 0", { exact: true }).waitFor();
    assert.equal(await consent.isChecked(), false, "the building image consent resets after the request");
    assert.deepEqual((await exportProject()).snapshot, baseline.snapshot, "preview must not write blocks, parts, or history");

    assert(exchanges.every(response => response.ok()), "all browser requests to the model endpoint must succeed");
    const finalResponse = exchanges.at(-1);
    assert(finalResponse, "the browser must receive a response directly from the configured endpoint");
    const { messages, tools } = finalResponse.request().postDataJSON();
    assert(tools.every(tool => tool.function.name !== "edit_commit"),
      "the model cannot directly apply a staged Studio preview");
    const reads = messages.flatMap(message => message.tool_calls ?? []);
    const result = call => JSON.parse(messages.find(message => message.role === "tool" && message.tool_call_id === call.id).content);
    const viewCalls = reads.filter(call => call.function.name === "scene_render");
    assert.equal(viewCalls.length, 1);
    const view = JSON.parse(viewCalls[0].function.arguments).direction;
    assert(["front", "back"].includes(view), "the model must ask for a view facing the wall");
    const viewResult = result(viewCalls[0]);
    assert.equal(viewResult.view, view);
    assert.equal(viewResult.imageFollows, true);
    const images = messages.flatMap(message => Array.isArray(message.content) ?
      message.content.filter(content => content.type === "image_url").map(content => content.image_url.url) : []);
    assert.equal(images.length, 1);
    assert.match(images[0], /^data:image\/jpeg;base64,\/9j\//u);
    const dimensions = await page.evaluate(async url => {
      const bitmap = await createImageBitmap(await (await fetch(url)).blob());
      const size = [bitmap.width, bitmap.height];
      bitmap.close();
      return size;
    }, images[0]);
    assert(dimensions.every(dimension => dimension >= 100), "the model received a decodable building screenshot");
    assert.deepEqual(dimensions, [viewResult.width, viewResult.height]);

    const selectionCall = reads.find(call => call.function.name === "scene_selection");
    assert(selectionCall, "the model must inspect the selected wall");
    const selection = result(selectionCall);
    assert.deepEqual(selection.range, wallRange);
    assert.equal(selection.blockCount, 35);
    const blockReads = reads.filter(call => call.function.name === "scene_read_blocks").flatMap(call => result(call).blocks ?? []);
    const states = new Map(blockReads.map(({ position, state }) => [key(position), state]));
    for (const block of before.blocks().filter(block => opening.has(key(block)))) {
      assert.equal(states.get(key(block)), block.state, `the model receives the true state at ${key(block)}`);
    }
    const reply = await finalResponse.json();
    const proposals = reply.choices[0].message.tool_calls;
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].function.name, "edit_preview");
    const { edit: { kind, edits } } = JSON.parse(proposals[0].function.arguments);
    assert.equal(kind, "cells");
    assert.deepEqual(edits.map(({ position }) => key(position)).sort(), [...opening].sort(), "exactly the six window cells must be proposed");
    assert(edits.every(({ state }) => state === null || state === "minecraft:air"), "the window is an unobstructed opening");

    await preview.getByRole("button", { name: "应用改动", exact: true }).click();
    await page.getByText(/已应用 6 格/).waitFor();
    const appliedBytes = await exportProjectBytes();
    const applied = SceneHistory.fromSnapshot(decodeProjectFile(appliedBytes).snapshot);
    assert.equal(applied.version, before.version + 1, "confirmation records a single history edit");
    assert.deepEqual(applied.blocks(), before.blocks().filter(block => !opening.has(key(block))), "all other blocks and states remain unchanged");
    assert.deepEqual(applied.parts(), before.parts());
    await button("撤销").click();
    const undone = await exportScene();
    assert.equal(undone.version, before.version);
    assert.deepEqual(undone.blocks(), before.blocks(), "one undo restores every block and state");
    assert.deepEqual(undone.parts(), before.parts());
    assert.deepEqual(failures, []);
    if (artifactDir) {
      await mkdir(artifactDir, { recursive: true });
      await writeFile(join(artifactDir, "开窗验收-已确认.voxelproj"), appliedBytes);
      await writeFile(join(artifactDir, "开窗验收-模型所见.jpg"), Buffer.from(images[0].split(",")[1], "base64"));
    }
    console.log(`Real provider window passed: ${exchanges.length} HTTP turns, ${view} JPEG ${dimensions.join("×")}, exact states read, six cells previewed and applied, no other changes, one undo.`);
  } else {
    await taskField.fill("把选区内的 minecraft:spruce_stairs 换成 minecraft:dark_oak_stairs。保留朝向。");
    await button("请求模型预览").click();
    await page.getByText("选区 125 格 · 改动 109 格 · 跳过 0 格").waitFor();
    assert.deepEqual((await exportScene()).blocks(), before.blocks(), "preview must be read-only");
    await button("应用改动").click();
    await page.getByText(/已应用 109 格/).waitFor();
    const expected = before.blocks().map(block => block.state.startsWith("minecraft:spruce_stairs") ?
      { ...block, state: block.state.replace("minecraft:spruce_stairs", "minecraft:dark_oak_stairs") } : block);
    assert.deepEqual((await exportScene()).blocks(), expected, "every block, position, and state");
    await button("撤销").click();
    assert.deepEqual((await exportScene()).blocks(), before.blocks());
    assert.deepEqual(failures, []);
    console.log("Real model proposed the requested pair. Preview read-only, 109 replacements retain all states, one undo restores every input block.");
  }
} finally { await browser.close(); }
