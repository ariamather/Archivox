import { writeVerifyMarker } from "../verify-marker.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { decodeSchematic } from "../../packages/schematic/src/index.ts";
import { button, expect, exportSnapshot, saved, withStudioBrowser } from "./browser-harness.mjs";

const model = "fixture-workflow";
const done = "模型已核对工具回执。";
const draftTitle = "模型项目历史验收";
const renamedTitle = "模型项目重命名";
const fixtureTitle = "模型工作流试验场";
const publishTitle = "工作流确认展品";
const firstRequest = "请验收场地可游览性。";
const followupRequest = "请再核对入口。";
const position = (x, y, z) => ({ x, y, z });
const spawn = { ...position(3, 1, 5), facing: "east" };
const stops = [
  { position: position(3.5, 2.5, 5.5), target: position(3.5, 2.5, 7.5), hold: 4, look: 0, label: "入口" },
  { position: position(3.5, 2.5, 7.5), target: position(6.5, 2.5, 7.5), travel: 1, hold: 1, look: 24, label: "转角" },
];
const lever = position(1, 1, 1), piston = position(2, 1, 1), head = position(3, 1, 1), moved = position(4, 1, 1);
const part = { id: "model-entry", name: "模型入口", group: "验收部件",
  boxes: [{ from: position(2, 0, 5), to: position(4, 0, 5) }], cells: [position(2, 0, 7)], blocks: ["stone"] };
const state = ["scene_state"];
const context = ["scene_context"];
const extension = (name, args = {}) => [name, args];
const change = (name, args = {}) => extension(name, ([current]) => ({ opId: crypto.randomUUID(), guards: current.guards, ...args }));

function modelRequest([name, args = {}], results) {
  const input = typeof args === "function" ? args(results) : args;
  if (!name.includes(".")) return { name, input };
  const [domain, action] = name.split(".");
  return { name: "domain_call", input: { domain, action, args: input } };
}

function modeledAction(call) {
  if (call.name !== "domain_call") return call.name;
  const { domain, action } = JSON.parse(call.arguments);
  return domain + "." + action;
}

function fixture() {
  const blocks = [];
  for (let x = 2; x <= 8; x++) for (let z = 2; z <= 8; z++) blocks.push({ ...position(x, 0, z), state: "minecraft:stone" });
  blocks.push({ ...position(5, 1, 5), state: "minecraft:stone_bricks" },
    { ...position(5, 2, 5), state: "minecraft:stone_bricks" },
    { ...lever, state: "minecraft:lever[powered=false]" },
    { ...piston, state: "minecraft:sticky_piston[extended=false,facing=east]" },
    { ...head, state: "minecraft:cobblestone" });
  return { blocks, bytes: Buffer.from(encodeProjectFile({ sourceProjectId: "provider-workflow-fixture", sourceRevision: 1,
    title: fixtureTitle, size: { width: 10, height: 8, length: 10 }, snapshot: new SceneHistory(blocks).exportSnapshot(), assets: [] })) };
}

async function startFixtureProvider(base) {
  const plans = new Map();
  let nextId = 0;
  const server = createServer(async (request, response) => {
    response.setHeader("Access-Control-Allow-Origin", base);
    response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    response.setHeader("Access-Control-Allow-Private-Network", "true");
    if (request.method === "OPTIONS") return response.writeHead(204).end();
    let plan;
    try {
      assert.equal(request.url, "/v1/chat/completions");
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      assert.equal(body.model, model);
      const user = body.messages.find(message => message.role === "user");
      const { task } = JSON.parse(user.content);
      plan = plans.get(task);
      assert.ok(plan, `unexpected prompt ${task}`);
      const calls = body.messages.filter(message => message.role === "assistant").flatMap(message => message.tool_calls ?? []);
      plan.results = calls.map((call, index) => {
        assert.equal(modeledAction(call.function), plan.steps[index][0]);
        const result = JSON.parse(body.messages.find(message => message.role === "tool" && message.tool_call_id === call.id).content);
        assert.equal(result.error, undefined, `${call.function.name} returned ${JSON.stringify(result.error)}`);
        return result;
      });
      plan.images = body.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
        .filter(part => part.type === "image_url").map(part => part.image_url.url);
      const step = plan.steps[calls.length];
      if (calls.length === 0) {
        assert.equal(body.tools.some(tool => tool.function.name === "scene_render"), plan.allowScreenshot,
          "Current viewport export follows the user’s screenshot permission");
      }
      let message = { role: "assistant", content: done };
      if (step) {
        const { name, input: parameters } = modelRequest(step, plan.results);
        assert.ok(body.tools.some(tool => tool.function.name === name), `provider was not offered ${name}`);
        message = { role: "assistant", content: null, tool_calls: [{ id: "workflow-" + ++nextId, type: "function",
          function: { name, arguments: JSON.stringify(parameters) } }] };
      }
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message }] }));
      if (step) plan.issued.push(step[0]);
    } catch (error) {
      if (plan) plan.error = error;
      response.writeHead(502).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { plans, endpoint: `http://127.0.0.1:${server.address().port}/v1`, close: async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  } };
}

async function openProvider(page) {
  const region = page.getByRole("region", { name: "实时协作", exact: true });
  const api = button(region, "模型 API");
  if (await api.getAttribute("aria-pressed") === "false") await api.click();
  return region;
}

function workflowClient(page, provider) {
  let serial = 0;
  const action = page.getByRole("article", { name: "模型操作确认" });
  const feedback = page.locator(".agent-result");
  return async function ask(label, steps, { proposal, allowScreenshot = false, during } = {}) {
    const task = `工作流验收 ${++serial} ${label}`;
    const plan = { steps, results: [], images: [], issued: [], allowScreenshot };
    provider.plans.set(task, plan);
    const region = await openProvider(page);
    await region.getByLabel("允许模型查看建筑截图").setChecked(allowScreenshot);
    await region.getByRole("textbox", { name: "建筑任务", exact: true }).fill(task);
    await button(region, "请求模型预览").click();
    if (during) await during(plan);
    try {
      if (proposal) {
        const pending = action.getByText(`模型请求执行 ${proposal}`, { exact: true });
        await expect(pending.or(feedback).first()).toBeVisible();
        if (!await pending.isVisible()) throw new Error(await feedback.textContent());
      } else await expect(feedback).toHaveText(done);
    } catch (error) { throw plan.error ?? error; }
    assert.deepEqual(plan.issued, steps.map(step => step[0]));
    assert.equal(plan.results.length, steps.length - (proposal ? 1 : 0));
    return { ...plan, async approve() {
      await button(action, "确认执行").click();
      await expect(action).toBeHidden();
    }, async decline() {
      await button(action, "放弃操作").click();
      await expect(action).toBeHidden();
    }, async completed() { await expect(feedback).toHaveText("操作已完成。"); } };
  };
}

const heading = (page, name) => page.getByRole("heading", { name, exact: true });
const inbox = page => page.getByRole("list", { name: "已提交的协作请求" });
const requestCard = (page, text) => inbox(page).getByRole("listitem").filter({ hasText: text });

async function submitRequest(page, text) {
  const input = page.getByRole("textbox", { name: "给 Agent 的协作请求" });
  await input.fill(text);
  await button(page, "提交协作请求").click();
  await expect(input).toHaveValue("");
  await expect(requestCard(page, text)).toBeVisible();
  return (await requestCard(page, text).getByLabel("请求 ID").textContent()).trim();
}

async function projects(page, ask) {
  const originalTitle = await page.locator("h1").innerText();
  const readProjects = async () => (await ask("列工程", [["project.list"]])).results[0].projects;
  const original = (await readProjects()).find(project => project.name === originalTitle);
  assert.ok(original?.id);
  const create = [context, change("project.create", { name: draftTitle })];
  const dismissed = await ask("放弃新建工程", create, { proposal: "project.create" });
  await dismissed.decline();
  assert.equal((await readProjects()).some(project => project.name === draftTitle), false);
  let pending = await ask("新建工程", create, { proposal: "project.create" });
  assert.equal(pending.results[0].projectId, original.id);
  await expect(heading(page, originalTitle)).toBeVisible();
  await pending.approve();
  await expect(heading(page, draftTitle)).toBeVisible();
  const created = (await readProjects()).find(project => project.name === draftTitle);
  assert.ok(created?.id && created.id !== original.id);

  pending = await ask("重命名", [context, change("project.rename", { name: renamedTitle })], { proposal: "project.rename" });
  assert.equal(pending.results[0].projectId, created.id);
  await expect(heading(page, draftTitle)).toBeVisible();
  await pending.approve();
  await pending.completed();
  await expect(heading(page, renamedTitle)).toBeVisible();
  const size = { width: 26, height: 15, length: 22 };
  const proposeResize = label => ask(label, [state, change("project.resize", { size })], { proposal: "project.resize" });
  const declined = await proposeResize("放弃调整尺寸");
  const [beforeResize] = declined.results;
  await expect(page.locator(".app-footer")).toContainText("建筑尺寸 19 × 12 × 17");
  await declined.decline();
  const [unchanged] = (await ask("放弃后核对尺寸", [state])).results;
  assert.deepEqual([unchanged.guards, unchanged.dimensions], [beforeResize.guards, beforeResize.dimensions]);
  pending = await proposeResize("确认调整尺寸");
  await expect(page.locator(".app-footer")).toContainText("建筑尺寸 19 × 12 × 17");
  await pending.approve();
  await pending.completed();
  const [afterResize] = (await ask("确认后核对尺寸", [state])).results;
  assert.deepEqual([afterResize.projectId, afterResize.revision, afterResize.dimensions],
    [created.id, beforeResize.revision + 1, size]);
  await expect(page.locator(".app-footer")).toContainText("建筑尺寸 26 × 15 × 22");
  const history = (await ask("查看改名历史", [["history.list"], ["history.list", ([summary]) => ({ changeId: summary.entries[0].id, limit: 1 })]])).results;
  assert.equal(history[0].cursor, 1);
  assert.deepEqual(history[0].entries.map(entry => [entry.beforeName, entry.afterName, entry.applied]), [[draftTitle, renamedTitle, true]]);
  assert.deepEqual([history[1].total, history[1].deltas, history[1].nextOffset], [0, [], null]);
  for (const [from, to, position] of [[renamedTitle, draftTitle, 0], [draftTitle, renamedTitle, 1]]) {
    pending = await ask(`历史定位 ${position}`, [context, change("history.checkout", { position })], { proposal: "history.checkout" });
    await expect(heading(page, from)).toBeVisible();
    await pending.approve();
    await pending.completed();
    await expect(heading(page, to)).toBeVisible();
    const [timeline] = (await ask(`核对历史位置 ${position}`, [["history.list"]])).results;
    assert.equal(timeline.cursor, position);
    assert.equal(timeline.entries[0].applied, position === 1);
  }

  pending = await ask("切回原工程", [context, change("project.select", { id: original.id })], { proposal: "project.select" });
  await expect(heading(page, renamedTitle)).toBeVisible();
  await pending.approve();
  await expect(heading(page, originalTitle)).toBeVisible();
  for (const decision of ["dismiss", "accept"]) {
    pending = await ask(`删除工程 ${decision}`, [context, change("project.delete", { id: created.id, name: renamedTitle })], { proposal: "project.delete" });
    assert.equal(pending.results[0].projectId, original.id);
    let confirmation;
    page.once("dialog", async dialog => { confirmation = dialog.message(); await dialog[decision](); });
    await pending.approve();
    assert.match(confirmation, /永久删除「模型项目重命名」/u);
    await expect(heading(page, originalTitle)).toBeVisible();
    assert.equal((await readProjects()).some(project => project.id === created.id), decision === "dismiss");
  }
  console.log("BYOK project list, new/rename/resize/select confirmation, history detail, two checkouts, delete cancellation and approval passed.");
}

async function structureAndExports(page, ask, sample) {
  const pending = await ask("设置结构部件", [context, change("construction.set_components", { components: [part] })], { proposal: "construction.set_components" });
  await expect(button(page, part.name)).toBeHidden();
  await pending.approve();
  await pending.completed();
  await expect(button(page, part.name)).toBeVisible();
  const [directory] = (await ask("读取结构部件", [["scene_parts"]])).results;
  const entry = directory.components.find(item => item.id === part.id);
  assert.equal(entry.path, part.name);
  assert.equal(entry.blockCount, 4);
  assert.equal(entry.group, part.group);
  assert.deepEqual(entry.boxes, part.boxes);
  assert.deepEqual(entry.cells, part.cells);

  let download = page.waitForEvent("download", { timeout: 15000 }).catch(error => error);
  const [, blueprint] = (await ask("导出 Java 蓝图", [state, ["project.export", ([current]) => ({
    format: "schem", version: "1.20", download: true, opId: crypto.randomUUID(), revision: current.revision,
  })]])).results;
  assert.equal(blueprint.format, "schem");
  assert.equal(blueprint.version, "1.20");
  assert.equal(blueprint.downloaded, true);
  const blueprintFile = await download;
  if (blueprintFile instanceof Error) throw blueprintFile;
  const file = await readFile(await blueprintFile.path());
  assert.equal(file.length, blueprint.bytes);
  const decoded = await decodeSchematic(file);
  assert.equal(decoded.sourceSpongeVersion, 2);
  assert.equal(decoded.blocks.length, sample.blocks.length);
  assert.ok(decoded.blocks.some(block => block.state === "minecraft:stone_bricks"));

  const view = button(page, "三维视图");
  if (await view.getAttribute("aria-pressed") !== "true") await view.click();
  download = page.waitForEvent("download", { timeout: 18000 }).catch(error => error);
  const capture = await ask("导出当前三维镜头", [state, ["scene_render", ([current]) => ({
    source: "viewport",
    download: true, opId: crypto.randomUUID(), revision: current.revision,
  })]], { allowScreenshot: true });
  const [current, render] = capture.results;
  assert.equal(render.revision, current.revision);
  assert.equal(render.view.currentView, true);
  assert.equal(render.imageFollows, true);
  assert.ok(render.cameraPose);
  assert.equal(capture.images.length, 1);
  assert.match(capture.images[0], /^data:image\/png;base64,iVBORw0KGgo/u);
  const renderFile = await download;
  if (renderFile instanceof Error) throw renderFile;
  const png = await readFile(await renderFile.path());
  assert.deepEqual(png, Buffer.from(capture.images[0].split(",")[1], "base64"));
  const pixels = await page.evaluate(async url => {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0, 64, 64);
    const rgba = context.getImageData(0, 0, 64, 64).data;
    const colors = new Set();
    for (let index = 0; index < rgba.length; index += 4) colors.add(rgba.slice(index, index + 4).join(","));
    return { width: image.width, height: image.height, colors: colors.size };
  }, capture.images[0]);
  assert.ok(pixels.width >= 256 && pixels.height >= 256 && pixels.colors > 5, JSON.stringify(pixels));
  console.log("BYOK confirmed the structure tree and downloaded a decodable schematic and the same real PNG supplied to the model.");
}

async function navigation(page, ask) {
  const snapshot = await exportSnapshot(page);
  const [, empty] = (await ask("查看空导览", [state, ["navigation.tour"]])).results;
  assert.equal(empty.stops, null);
  for (const [name, payload] of [["navigation.set_spawn", { spawn }], ["navigation.set_tour", { stops }]]) {
    const pending = await ask(name, [context, change(name, payload)], { proposal: name });
    await pending.approve();
    await pending.completed();
  }
  const [route, clear, blocked] = (await ask("读取和检查导览", [["navigation.tour"], ["navigation.check_tour"],
    ["navigation.check_tour", { stops: [stops[0], { ...stops[1], position: position(6.5, 2.5, 5.5) }] }]])).results;
  assert.deepEqual(route.stops, stops);
  assert.equal(route.timeline[1].label, "转角");
  assert.equal(clear.clear, true);
  assert.equal(blocked.clear, false);
  assert.ok(blocked.collisions.some(collision => collision.at.x === 5));
  const [, walk] = (await ask("进入漫游", [context, change("navigation.walk")])).results;
  assert.equal(walk.status, "walking");
  assert.equal(walk.source, "agent");
  assert.deepEqual(walk.spawn, spawn);
  assert.deepEqual(walk.feet, position(3.5, 1, 5.5));
  await expect(page.getByLabel("漫游位置")).toContainText("X 3.50");
  await page.keyboard.press("Escape");
  await expect(page.getByLabel("漫游位置")).toHaveCount(0);
  const play = await ask("播放导览", [context, change("navigation.play_tour", { kind: "route" })], {
    during: async () => {
      await expect(button(page, "停止导览")).toBeVisible();
      await button(page, "暂停导览").click();
    },
  });
  assert.equal(play.results[1].status, "playing");
  await expect(button(page, "继续导览")).toBeVisible();
  await button(page, "停止导览").click();
  await expect(button(page, "停止导览")).toHaveCount(0);

  const [, paused, initial, used, stepped, reset] = (await ask("红石临时试运行", [context,
    change("navigation.redstone", { action: "pause" }), change("navigation.redstone", { action: "reset" }),
    change("navigation.redstone", { action: "use", cell: lever }),
    change("navigation.redstone", { action: "step", ticks: 4, cells: [piston, head, moved] }),
    change("navigation.redstone", { action: "reset", cells: [head, moved] })])).results;
  assert.equal(paused.status.mode, "paused");
  assert.equal(initial.status.mode, "paused");
  assert.equal(used.used, true);
  assert.equal(stepped.status.tick, used.status.tick + 4);
  assert.match(stepped.cells[0].state, /extended=true/u);
  assert.match(stepped.cells[1].state, /piston_head/u);
  assert.equal(stepped.cells[2].state, "cobblestone");
  assert.deepEqual(reset.cells.map(cell => cell.state), ["cobblestone", null]);
  await page.getByText("红石试运行", { exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "启用试运行" })).toBeChecked();
  assert.deepEqual(await exportSnapshot(page), snapshot);
  console.log("BYOK spawn and route confirmations, route collision, walk exit, tour pause and stop, temporary redstone and untouched build history passed.");
}

async function inboxWorkflow(page, ask) {
  const first = await submitRequest(page, firstRequest);
  const [, posted] = (await ask("发布进度卡", [context, change("inbox.post", { text: "已检查游览路线。", next: ["请复核入口。"] })])).results;
  assert.equal(posted.shown, true);
  await expect(page.getByRole("list", { name: "Agent 动态" })).toContainText("请复核入口。");
  const [, timeout] = (await ask("等待期间无用户输入", [context, ["inbox.wait", ([current]) => ({
    afterContextRevision: current.contextRevision, timeoutMs: 100,
  })]])).results;
  assert.equal(timeout.status, "waiting");
  let second;
  const [, waited] = (await ask("等待用户留言", [context, ["inbox.wait", ([current]) => ({
    afterContextRevision: current.contextRevision, timeoutMs: 6000,
  })]], { during: async plan => {
    await expect.poll(() => plan.issued.at(-1)).toBe("inbox.wait");
    second = await submitRequest(page, followupRequest);
  } })).results;
  assert.equal(waited.status, "changed");
  assert.ok(waited.requests.some(request => request.id === second));
  const [, completion] = (await ask("完成指定请求", [context, change("inbox.complete", { ids: [first] })])).results;
  assert.equal(completion.projectId, waited.projectId);
  assert.ok(completion.contextRevision > waited.contextRevision);
  await expect(requestCard(page, firstRequest)).toContainText("已完成");
  await expect(requestCard(page, followupRequest)).not.toContainText("已完成");
  const [remaining] = (await ask("核对剩余请求", [context])).results;
  assert.deepEqual(remaining.requests.map(request => request.id), [second]);

  const [, suggested, repeated] = (await ask("建议画廊确认", [context, change("inbox.suggest_publish", { name: publishTitle }),
    change("inbox.suggest_publish", { name: publishTitle })])).results;
  assert.deepEqual(suggested, { shown: true });
  assert.deepEqual(repeated, { shown: false, reason: "already_offered" });
  assert.equal(await page.evaluate(() => window.workflowOffers.length), 0);
  await button(page, "打开发布确认").click();
  const dialog = page.getByRole("dialog", { name: "画廊发布确认" });
  await expect(dialog).toContainText(publishTitle);
  assert.deepEqual(await page.evaluate(() => window.workflowOffers.map(offer => [offer.projectId, offer.name])),
    [[completion.projectId, publishTitle]]);
  await button(dialog, "关闭").click();
  await expect(dialog).toBeHidden();
  console.log("BYOK posted a real inbox card, waited for user input, completed only the requested item and opened gallery review only after user opt-in.");
}

await withStudioBrowser(async (browser, base) => {
  const provider = await startFixtureProvider(base);
  const session = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    await session.addInitScript(() => {
      window.workflowOffers = [];
      window.voxelStudioPublishHost = { origin: location.origin, signedIn: () => true,
        openPublishDialog: offer => {
          window.workflowOffers.push(offer);
          const dialog = document.createElement("dialog");
          dialog.setAttribute("aria-label", "画廊发布确认");
          dialog.textContent = offer.name;
          const close = document.createElement("button");
          close.textContent = "关闭";
          close.onclick = () => dialog.close();
          dialog.append(close);
          document.body.append(dialog);
          dialog.showModal();
        },
      };
    });
    const page = await session.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(base);
    await saved(page);
    await openProvider(page);
    await page.getByLabel("API 基础网址").fill(provider.endpoint);
    await page.getByLabel("模型标识").fill(model);
    await button(page, "保存模型设置").click();
    const ask = workflowClient(page, provider);
    await projects(page, ask);

    const sample = fixture();
    await page.getByLabel("选择蓝图或工程包").setInputFiles({ name: "provider-workflow.voxelproj",
      mimeType: "application/octet-stream", buffer: sample.bytes });
    await button(page, "作为独立副本打开").click();
    await expect(heading(page, fixtureTitle)).toBeVisible();
    await saved(page);
    await structureAndExports(page, ask, sample);
    await navigation(page, ask);
    await inboxWorkflow(page, ask);
  } finally {
    await session.close();
    await provider.close();
  }
});

await writeVerifyMarker(import.meta.url);
