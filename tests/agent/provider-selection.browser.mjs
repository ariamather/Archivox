import { writeVerifyMarker } from "../verify-marker.mjs";
import assert from "node:assert/strict";
import { button, expect, exportSnapshot, saved, withStudioBrowser } from "./browser-harness.mjs";

const box = { from: { x: 1, y: 1, z: 1 }, to: { x: 3, y: 2, z: 3 } };
const guards = state => state.guards;

await withStudioBrowser(async (browser, base) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(base);
  await saved(page);
  const baseline = await exportSnapshot(page);
  await button(page, "模型 API").click();
  await page.getByLabel("API 基础网址").fill(base + "/v1");
  await page.getByLabel("模型标识").fill("workspace-selection");
  await button(page, "保存模型设置").click();
  let state;
  let turns = 0;
  let holdReply;
  const held = new Promise(resolve => { holdReply = resolve; });
  let received;
  const lastRequest = new Promise(resolve => { received = resolve; });
  await page.route(base + "/v1/chat/completions", async route => {
    try {
      const { messages } = route.request().postDataJSON();
      const latest = messages.at(-1);
      const value = latest.role === "tool" ? JSON.parse(latest.content) : undefined;
      let next;
      switch (++turns) {
        case 1: next = ["scene_state", {}]; break;
        case 2:
          state = value;
          next = ["domain_call", { domain: "construction", action: "set_selection", args: { opId: "select", guards: guards(state), box } }];
          break;
        case 3:
          assert.equal(value.revision, state.revision);
          assert(value.contextRevision > state.contextRevision);
          next = ["scene_context", { marks: "summary" }];
          break;
        case 4:
          assert.deepEqual(value.selection, box);
          assert.equal(value.restricted, false);
          next = ["domain_call", { domain: "construction", action: "set_view", args: { opId: "night", guards: guards(value), lighting: "night", grid: true } }];
          break;
        case 5:
          assert.equal(value.view.lighting, "night");
          assert.equal(value.view.grid, true);
          break;
        case 6:
          received();
          await held;
          next = ["domain_call", { domain: "construction", action: "set_selection", args: { opId: "clear", guards: guards(state), clear: true } }];
          break;
        default: throw Error("Unexpected provider turn " + turns);
      }
      const message = next ? { role: "assistant", content: null, tool_calls: [{ id: "tool-" + turns, type: "function",
        function: { name: next[0], arguments: JSON.stringify(next[1]) } }] } : { role: "assistant", content: "已核对选区和夜间视图。" };
      await route.fulfill({ json: { choices: [{ message }] } });
    } catch (error) {
      errors.push(error.message);
      await route.abort().catch(() => {});
    }
  });
  const task = page.getByRole("textbox", { name: "建筑任务", exact: true });
  const feedback = page.locator(".agent-result");
  await task.fill("检查选区并调整视图");
  await button(page, "请求模型预览").click();
  await expect(feedback).toHaveText("已核对选区和夜间视图。", { timeout: 12000 });
  assert.equal(turns, 5);
  await task.fill("等待用户核对范围");
  await button(page, "请求模型预览").click();
  await lastRequest;
  try {
    await button(page, "锁定选区为写入范围").click();
    await expect(feedback).toHaveText("请求已停止。");
  } finally { holdReply(); }
  assert.equal(turns, 6);
  assert.deepEqual(await exportSnapshot(page), baseline);
  assert.deepEqual(errors, []);
  console.log("Provider continued after its own selection and view changes. A user scope change cancelled the next model turn with the scene intact.");
});

await writeVerifyMarker(import.meta.url);
