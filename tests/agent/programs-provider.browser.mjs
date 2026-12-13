import assert from "node:assert/strict";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { button, expect, exportSnapshot, saved, withStudioBrowser } from "./browser-harness.mjs";

const endpoint = process.env.STUDIO_MODEL_ENDPOINT;
const model = process.env.STUDIO_MODEL_ID;
const diagnoseGuard = process.env.STUDIO_PROGRAM_GUARD_DIAGNOSTIC === "1";
if (!endpoint || !model) throw new Error("Set STUDIO_MODEL_ENDPOINT and STUDIO_MODEL_ID for a live model.");
const title = "程序验收 · 观景亭";

await withStudioBrowser(async (browser, base) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(90_000);
  const calls = [];
  const results = [];
  const responses = [];
  const endpointUrl = new URL(endpoint.replace(/\/+$/, "") + "/chat/completions").href;
  page.on("response", response => {
    if (response.url() === endpointUrl && response.request().method() === "POST" && response.ok()) {
      responses.push(response);
    }
  });
  const action = page.getByRole("article", { name: "模型操作确认" });
  const task = page.getByRole("textbox", { name: "建筑任务", exact: true });
  const feedback = page.locator(".agent-result");
  const guardInstruction = " 动作参数必须传刚读取的 guards 与独立 opId，扩展动作通过 domain_call 调用。";
  async function ask(instruction, expected) {
    const api = button(page, "模型 API");
    if (await api.getAttribute("aria-pressed") === "false") await api.click();
    const authorization = expected ? "在此模型 API 会话中，发出改动工具调用只会让工作台展示待我确认的提案；模型本身无法写入。请实际发出工具调用，不要只在文字里提议。" : "";
    const diagnostic = expected === "program.preview" && diagnoseGuard;
    const diagnosticInstructions = "这是接口纠错验收：在第一次 program.preview 调用中有意漏掉整个 guards，其余参数完整传入。收到 missing_arguments 后，从已读上下文原样补填 guards 并重试。";
    await task.fill(instruction + authorization + (diagnostic ? diagnosticInstructions : expected ? guardInstruction : ""));
    await button(page, "请求模型预览").click();
    if (!expected) {
      await expect(feedback).toBeVisible({ timeout: 90_000 });
    } else {
      const proposal = expected === "program.preview" ? page.getByRole("article", { name: "建造改动预览" }) : action.getByText(`模型请求执行 ${expected}`);
      await expect(proposal.or(feedback).first()).toBeVisible({ timeout: 90_000 });
      if (!await proposal.isVisible()) throw new Error(await feedback.textContent());
    }
    // The UI can render the reply before Playwright finishes reading its body.
    for (const response of responses.splice(0)) {
      const payload = await response.json();
      for (const call of payload.choices[0].message.tool_calls ?? []) {
        const args = JSON.parse(call.function.arguments);
        calls.push(call.function.name === "domain_call" ? { name: args.domain + "." + args.action, args: args.args } : { name: call.function.name, args });
      }
      const message = response.request().postDataJSON().messages.findLast(message => message.role === "tool");
      if (message) results.push(JSON.parse(message.content));
    }
  }
  async function approve() {
    await action.getByRole("button", { name: "确认执行", exact: true }).click();
    await expect(action).toBeHidden();
    await saved(page);
  }

  await page.goto(base);
  await saved(page);
  await button(page, "模型 API").click();
  await page.getByLabel("API 基础网址").fill(endpoint);
  await page.getByLabel("模型标识").fill(model);
  await page.getByLabel("API Key", { exact: true }).fill(process.env.STUDIO_MODEL_KEY ?? "");
  await button(page, "保存模型设置").click();

  await ask(`先读取现在的 scene_state 和 scene_context，然后只提出 project.create，新工程名精确为「${title}」。我会在工作台确认。`, "project.create");
  await approve();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  const empty = await exportSnapshot(page);
  assert.equal(SceneHistory.fromSnapshot(empty).blocks().length, 0);

  await ask("请先调用 program.capabilities，再读当前 scene_state 与 scene_context。为这个空工程写一段精简的 JavaScript（约 15–25 行），做一座木石观景亭，使用 scoped_v2，明确建出平台和屋面，材料使用完整方块 ID。建筑落在 x=20–25、y=0–8、z=2–8 以内，至少一个方块到 x=24 或更远。材料和细部由你决定。只用 program.preview 提交程序（含 guards、opId、code 和 label），我会确认。", "program.preview");
  assert.deepEqual(await exportSnapshot(page), empty);
  await button(page.getByRole("article", { name: "建造改动预览" }), "应用改动").click();
  await saved(page);
  const applied = await exportSnapshot(page);
  const scene = SceneHistory.fromSnapshot(applied);
  assert.equal(applied.cursor, empty.cursor + 1);
  assert.ok(scene.blocks().length >= 24);
  assert.ok(scene.blocks().every(({ x, y, z }) => x >= 20 && x <= 25 && y >= 0 && y <= 8 && z >= 2 && z <= 8));
  assert.ok(scene.blocks().some(({ x }) => x >= 24));
  assert.deepEqual(scene.parts().map(part => part.id), ["voxel-part:build"]);
  if (diagnoseGuard) {
    assert.ok(calls.some(call => call.name === "program.preview" && !Object.hasOwn(call.args, "guards")));
    assert.ok(results.some(result => result.error?.code === "missing_arguments" && result.error.missing.includes("$.args.guards")));
  }
  const opId = await page.locator(".agent-receipt").getAttribute("data-op-id");
  assert.ok(opId);
  await ask("我已经确认程序。用 scene_state 取得当前修订，再用 scene_inspect 读取保存建筑，调用 program.recipe 核对建造源码。请报告实际占用方块数。");
  assert.ok((await feedback.textContent()).includes(String(scene.blocks().length)));
  assert.ok(results.some(result => result.blockCount === scene.blocks().length));

  await ask(`用 edit_receipt 查询 opId=${opId}，并报告已保存的回执状态。`);
  assert.ok(results.some(result => result.opId === opId && result.status === "committed"));
  assert.deepEqual(await exportSnapshot(page), applied);
  await ask(`为验证回撤，请读取 scene_state，提出 history.checkout 到游标 ${empty.cursor}。我会确认。`, "history.checkout");
  await approve();
  const undone = SceneHistory.fromSnapshot(await exportSnapshot(page));
  assert.equal(undone.blocks().length, 0);
  assert.equal(undone.canRedo, true);

  for (const tool of ["project.create", "program.capabilities", "program.preview", "scene_inspect", "program.recipe", "edit_receipt", "history.checkout"]) {
    assert.ok(calls.some(call => call.name === tool), `Live model never called ${tool}`);
  }
  console.log(JSON.stringify({ model, blocks: scene.blocks().length, parts: scene.parts().length,
    toolCalls: calls.map(call => call.name), preConfirmationSnapshotUnchanged: true, idempotentCommit: true, redoRetained: true,
    missingGuardCorrected: diagnoseGuard }));
});
