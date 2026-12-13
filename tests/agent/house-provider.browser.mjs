import { writeVerifyMarker } from "../verify-marker.mjs";
import assert from "node:assert/strict";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { button, expect, exportSnapshot, saved, withStudioBrowser } from "./browser-harness.mjs";

export const houseTask = "在空工程原点建 7×7 的单层木屋。底板占 x=0..6、z=0..6、y=0，平屋顶完整覆盖同一范围的 y=4，四面木墙占 y=1..3。底板、屋顶和墙均用橡木木板。北墙 z=0 正中留宽一格高两格的空门洞，东西墙中心各装一格无色玻璃方块（y=2），其余墙体封实，屋内留空。用 domain_call 的 program.preview 提交一次待确认的施工程序。";
const fixtureCode = `
voxel.box(0,0,0,6,4,6,"minecraft:oak_planks");
voxel.clearOwn(1,1,1,5,3,5);
voxel.clearOwn(3,1,0,3,2,0);
voxel.set(0,2,3,"minecraft:glass");
voxel.set(6,2,3,"minecraft:glass");`;
export function matchingHouseCells(scene) {
  let matched = 0;
  for (let x = 0; x <= 6; x++) for (let z = 0; z <= 6; z++) for (let y = 0; y <= 4; y++) {
    const state = scene.blockAt({ x, y, z })?.state;
    const wall = x === 0 || x === 6 || z === 0 || z === 6;
    const doorway = x === 3 && z === 0 && (y === 1 || y === 2);
    const window = (x === 0 || x === 6) && z === 3 && y === 2;
    const expected = y > 0 && y < 4 && (!wall || doorway) ? undefined : window ? "minecraft:glass" : "minecraft:oak_planks";
    if (state === expected) matched++;
  }
  return matched;
}

if (import.meta.main) await withStudioBrowser(async (browser, base) => {
  const page = await browser.newPage();
  const endpoint = base + "/house-fixture/v1";
  const completion = endpoint.replace(/\/+$/, "") + "/chat/completions";
  const exchanges = [];
  page.on("response", response => {
    if (response.url() === completion && response.request().method() === "POST") exchanges.push(response);
  });
  await page.route(completion, async route => {
    const messages = route.request().postDataJSON().messages;
    const stateReply = messages.find(message => message.role === "tool");
    const state = stateReply && JSON.parse(stateReply.content);
    const name = state ? "domain_call" : "scene_state";
    const args = state ? { domain: "program", action: "preview", args: { opId: "house", guards: state.guards, label: "木屋", code: fixtureCode } } : {};
    const call = { id: name, type: "function", function: { name, arguments: JSON.stringify(args) } };
    await route.fulfill({ json: { choices: [{ message: { role: "assistant", tool_calls: [call] } }] } });
  });
  await page.goto(base);
  await saved(page);
  await button(page, "新建建筑").click();
  await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill("木屋验收");
  await button(page, "创建工程").click();
  await saved(page);
  const baseline = await exportSnapshot(page);
  assert.equal(SceneHistory.fromSnapshot(baseline).blocks().length, 0);
  await button(page, "模型 API").click();
  await page.getByLabel("API 基础网址").fill(endpoint);
  await page.getByLabel("模型标识").fill("house-fixture");
  await button(page, "保存模型设置").click();
  await page.getByRole("textbox", { name: "建筑任务", exact: true }).fill(houseTask);
  await button(page, "请求模型预览").click();
  const proposal = page.getByRole("article", { name: "建造改动预览" });
  await expect(proposal).toBeVisible({ timeout: 60_000 });
  assert.deepEqual(await exportSnapshot(page), baseline);
  await button(proposal, "应用改动").click();
  await expect(proposal).toBeHidden();
  const built = await exportSnapshot(page);
  const scene = SceneHistory.fromSnapshot(built);
  assert.equal(built.cursor, baseline.cursor + 1);
  assert.equal(scene.blocks().length, 168);
  assert.equal(matchingHouseCells(scene), 245);
  await button(page, "撤销").click();
  const undone = SceneHistory.fromSnapshot(await exportSnapshot(page));
  assert.equal(undone.version, baseline.cursor);
  assert.deepEqual(undone.blocks(), []);
  assert.deepEqual(undone.parts(), SceneHistory.fromSnapshot(baseline).parts());
  const replies = await Promise.all(exchanges.map(response => response.json()));
  const toolCalls = replies.flatMap(reply => reply.choices[0].message.tool_calls ?? []).length;
  console.log(JSON.stringify({ mode: "fixture", responses: replies.length, toolCalls, blocks: scene.blocks().length, undo: true }));
  await writeVerifyMarker(import.meta.url);
});
