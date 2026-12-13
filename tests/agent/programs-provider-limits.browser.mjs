import { writeVerifyMarker } from "../verify-marker.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { button, expect, exportSnapshot, saved, withStudioBrowser } from "./browser-harness.mjs";

const model = "fixture-program-limits";
const taskProgram = "验收：提交满长度建造程序。";
const taskRecipe = "验收：读取完整建造程序。";
const taskUpload = "验收：传输满长度 GMV1 分块。";
const prefix = "voxel.box(0,0,0,2,0,1,'minecraft:quartz_block');";
const source = prefix + "/*" + "x".repeat(160_000 - prefix.length - 4) + "*/";
const payload = JSON.stringify({ format: "gmv1", palette: ["glass"], parts: ["模型验收/窗台"], runs: [[0,1,0,2,0,0]] });
const upload = payload + " ".repeat(600_000 - payload.length);

await withStudioBrowser(async (browser, base) => {
  const errors = [];
  const observed = { missing: null, recipeLength: 0, chunkLength: 0 };
  let nextId = 0;
  const provider = createServer(async (request, response) => {
    response.setHeader("Access-Control-Allow-Origin", base);
    response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    response.setHeader("Access-Control-Allow-Private-Network", "true");
    if (request.method === "OPTIONS") { response.writeHead(204).end(); return; }
    try {
      assert.equal(request.url, "/v1/chat/completions");
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      assert.equal(body.model, model);
      const { task } = JSON.parse(body.messages.find(message => message.role === "user").content);
      const prior = body.messages.filter(message => message.role === "assistant").flatMap(message => message.tool_calls ?? [])
        .map(call => {
          const args = JSON.parse(call.function.arguments);
          const value = JSON.parse(body.messages.find(message => message.role === "tool" && message.tool_call_id === call.id).content);
          if (call.function.name === "domain_call") return { name: args.domain + "." + args.action, args: args.args, result: value };
          return { name: call.function.name, args, result: value };
        });
      const state = prior.find(call => call.name === "scene_state")?.result;
      const guards = state?.guards;
      const action = (domain, action, args = {}) => ["domain_call", { domain, action, args }];

      function select() {
        if (task === taskProgram) {
          if (!state) return ["scene_state", {}];
          const attempt = prior.find(call => call.name === "program.preview");
          if (!attempt) {
            return action("program", "preview", { opId: "program", label: "浏览器模型满长程序", code: source });
          }
          observed.missing = attempt.result.error;
          assert.equal(observed.missing.code, "missing_arguments");
          assert.deepEqual(observed.missing.missing, ["$.args.guards"]);
          return action("program", "preview", { opId: "program", guards, label: "浏览器模型满长程序", code: source });
        }
        if (task === taskRecipe) {
          const recipe = prior.find(call => call.name === "program.recipe")?.result;
          if (!recipe) return action("program", "recipe");
          assert.equal(recipe.recipe.code, source);
          observed.recipeLength = recipe.recipe.code.length;
          const examples = prior.filter(call => call.name === "program.example");
          if (!examples.length) return action("program", "example");
          assert.deepEqual(examples[0].result.examples.map(({ engine, id }) => [engine, id]).sort(), [
            ["scoped_v2", "standalone_plot"],
            ["scoped_v2", "lantern_pavilion"],
            ["scoped_v2", "canton_tower_loft"],
            ["scoped_v2", "switchback_stair"],
            ["scoped_v2", "staggered_tower_windows"],
            ["scoped_v2", "mirrored_arcade_ring"],
            ["scoped_v2", "masonry_glyph"],
            ["scoped_v2", "hip_roof_skylight"],
          ].sort());
          if (examples.length === 1) return action("program", "example", { id: "standalone_plot" });
          assert.equal(examples[1].result.id, "standalone_plot");
          assert.equal(examples[1].result.engine, "scoped_v2");
          assert.match(examples[1].result.code, /voxel\.scope\("plot"/u);
          if (examples.length === 2) return action("program", "example", { id: "mirrored_arcade_ring" });
          assert.equal(examples[2].result.engine, "scoped_v2");
          assert.match(examples[2].result.code, /voxel\.transformed/);
          return null;
        }
        assert.equal(task, taskUpload);
        if (!state) return ["scene_state", {}];
        const chunk = prior.find(call => call.name === "project.upload_chunk");
        if (!chunk) return action("project", "upload_chunk", { opId: "chunk", uploadId: "model-limit", index: 0, total: 1, data: upload });
        assert.equal(chunk.result.received, 1);
        assert.deepEqual(chunk.result.missing, []);
        observed.chunkLength = chunk.args.data.length;
        return action("project", "preview_import", { opId: "import", guards, uploadId: "model-limit", label: "浏览器模型满长分块" });
      }

      const selected = select();
      const message = selected ? { role: "assistant", content: null, tool_calls: [{ id: "fixture-" + ++nextId,
        type: "function", function: { name: selected[0], arguments: JSON.stringify(selected[1]) } }] }
        : { role: "assistant", content: "已核对完整程序源码。" };
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message }] }));
    } catch (error) {
      errors.push(error);
      response.writeHead(502).end();
    }
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(base);
    await saved(page);
    await button(page, "模型 API").click();
    await page.getByLabel("API 基础网址").fill(`http://127.0.0.1:${provider.address().port}/v1`);
    await page.getByLabel("模型标识").fill(model);
    await button(page, "保存模型设置").click();
    const action = page.getByRole("article", { name: "建造改动预览" });
    const feedback = page.locator(".agent-result");
    async function ask(text, actionName) {
      const api = button(page, "模型 API");
      if (await api.getAttribute("aria-pressed") === "false") await api.click();
      const task = page.getByRole("textbox", { name: "建筑任务", exact: true });
      await task.fill(text);
      await button(page, "请求模型预览").click();
      if (!actionName) {
        await expect(feedback).toContainText("已核对完整程序源码").catch(error => { throw errors[0] ?? error; });
        return;
      }
      const proposal = action;
      await expect(proposal.or(feedback).first()).toBeVisible();
      if (!await proposal.isVisible()) throw errors[0] ?? new Error(await feedback.textContent());
    }
    async function approve(label) {
      await action.getByRole("button", { name: "应用改动", exact: true }).click();
      await expect(action).toBeHidden();
      await expect(page.locator(".agent-receipt")).toContainText("已应用");
    }

    const baseline = await exportSnapshot(page);
    await ask(taskProgram, "program.preview");
    assert.deepEqual(await exportSnapshot(page), baseline);
    await approve("浏览器模型满长程序");
    const built = await exportSnapshot(page);
    assert.equal(built.cursor, baseline.cursor + 1);
    assert.equal(SceneHistory.fromSnapshot(built).blocks().length - SceneHistory.fromSnapshot(baseline).blocks().length, 6);
    await ask(taskRecipe);
    await ask(taskUpload, "project.preview_import");
    assert.deepEqual(await exportSnapshot(page), built);
    await approve("浏览器模型满长分块");
    const imported = await exportSnapshot(page);
    assert.equal(imported.cursor, built.cursor + 1);
    assert.equal(SceneHistory.fromSnapshot(imported).blocks().length - SceneHistory.fromSnapshot(built).blocks().length, 2);
    assert.equal(observed.recipeLength, 160_000);
    assert.equal(observed.chunkLength, 600_000);
    assert.deepEqual(errors, []);
    console.log("Hosted model API accepted and corrected a missing guard, and carried 160,000 program/recipe characters and one 600,000-character chunk through ordinary confirmation.");
  } finally {
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
  }
});

await writeVerifyMarker(import.meta.url);
