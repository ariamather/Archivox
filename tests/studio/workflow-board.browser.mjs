import { authoredShellGraph, houseExecutionInput } from "./workflow-semantic-fixtures.mjs";
import assert from "node:assert/strict";
import { join } from "node:path";
import { authorizeWorkspace, button, expect, openWorkflow, saved, withStudioBrowser } from "../agent/browser-harness.mjs";

async function verifyDiagram(stage, name) {
  const diagram = stage.getByRole("img", { name, exact: true });
  await expect(diagram).toBeVisible();
  await expect.poll(() => diagram.evaluate(canvas => {
    const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
    return data.filter((value, index) => index % 4 === 3 && value > 0).length;
  })).toBeGreaterThan(100);
}

await withStudioBrowser(async (browser, base) => {
  const context = await browser.newContext({ viewport: { width: 1500, height: 920 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await page.goto(base);
  await saved(page);
  await button(page, "新建建筑").click();
  await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill("画板验收");
  await button(page, "创建工程").click();
  await saved(page);

  const board = page.getByRole("complementary", { name: "工作流画板" });
  const launcher = button(page.getByRole("navigation", { name: "工作室导航" }), "工作流画板");
  const stage = id => board.locator('[data-workflow-node="' + id + '"]');
  const stageButton = (id, name) => button(stage(id), name);
  const status = (id, expected) => expect(stage(id)).toHaveAttribute("data-workflow-status", expected);
  const guideRow = id => page.locator('[data-workflow-guide="' + id + '"]');
  const footer = page.locator(".app-footer");
  const guideCanvas = page.locator(".workflow-guide-canvas");
  const split = button(board, "并排预览");
  const next = async (id, expected = "succeeded", action = "继续") => {
    await stageButton(id, action).click();
    await status(id, expected);
  };

  const agent = page.getByRole("complementary", { name: "建筑 Agent" });
  const toggleAgent = button(page, "Agent");
  const request = agent.getByRole("textbox", { name: "给 Agent 的协作请求" });
  await expect(agent).toBeVisible();
  await toggleAgent.click();
  await expect(agent).toBeHidden();
  await toggleAgent.click();
  await expect(agent).toBeVisible();
  await expect(agent.getByText("写入范围", { exact: true })).toBeVisible();
  await expect(request).toBeVisible();
  await expect(button(agent, "提交协作请求")).toBeVisible();
  await expect(button(agent, "改用 OAuth 配对码")).toBeVisible();
  await expect(agent.locator(".relay-address")).toHaveText(base + "/mcp");
  for (const name of ["本地任务", "实时协作", "添加任务附件", "保存到本地任务", "复制任务", "用模型预览"]) {
    await expect(agent.getByRole("button", { name, exact: true, includeHidden: true })).toHaveCount(0);
  }
  await expect(agent.getByRole("textbox", { name: "给 Agent 的本地任务", includeHidden: true })).toHaveCount(0);
  await expect(agent.locator(".agent-tabs, .agent-notes-host")).toHaveCount(0);
  await expect(request).toBeEditable();
  await launcher.click();
  await expect(board).toBeVisible();
  await toggleAgent.click();
  await button(agent, "模型 API").click();
  await expect(agent.getByLabel("API 基础网址")).toBeVisible();
  await expect(board).toBeVisible();
  await button(page, "本地 MCP").click();
  let client = await authorizeWorkspace(page, base, "画板验收");
  await client.rpc("initialize", {
    protocolVersion: "2025-11-25", capabilities: { experimental: { voxelStudioWorkflow: { version: 1 } } },
    clientInfo: { name: "workflow-board-check", version: "1" },
  });
  await toggleAgent.click();
  await expect(button(board, "创建工作流")).toBeEnabled();
  await openWorkflow(client, authoredShellGraph({ roles: true }), { humanApproval: true });
  await expect(stage("plan.brief")).toHaveAttribute("aria-current", "step");
  await expect(board.locator("[data-workflow-node]")).toHaveCount(8);

  await stage("build.shell").getByText("阶段设置", { exact: true }).click();
  await expect(stage("build.shell").getByLabel("施工引擎")).toHaveCount(0);
  await stage("plan.shell").getByText("阶段设置", { exact: true }).click();
  const breakpoint = stage("plan.shell").getByRole("checkbox", { name: "BP1 人工断点" });
  await breakpoint.click();
  await expect(breakpoint).not.toBeChecked();
  await breakpoint.click();
  await expect(breakpoint).toBeChecked();

  await stageButton("plan.brief", "编辑输入").click();
  await stage("plan.brief").getByRole("textbox", { name: "风格" }).fill("砖木画板验收");
  await next("plan.brief");
  await expect(stage("plan.brief")).toContainText("砖木画板验收");
  await stage("plan.brief").getByText("反馈与重跑范围", { exact: true }).click();
  const feedback = stage("plan.brief").getByRole("textbox", { name: "反馈", exact: true });
  await feedback.fill("保留新的砖木风格");
  await next("plan.brief", "ready", "重跑");
  await expect(stage("plan.brief")).toContainText("上次重跑反馈 · 保留新的砖木风格");
  await stageButton("plan.brief", "清空反馈与范围").click();
  await expect(feedback).toHaveValue("");
  await stageButton("plan.brief", "编辑输入").click();
  await expect(stage("plan.brief").getByRole("textbox", { name: "风格" })).toHaveValue("砖木画板验收");
  await next("plan.brief");
  await next("palette.roles", "succeeded", "使用示例");
  await next("palette.roles", "ready", "回退");
  await next("palette.roles", "succeeded", "使用示例");
  const color = stage("palette.roles").locator(".workflow-swatch:not([data-missing-tone])").first();
  await expect(color).toBeVisible();
  assert.notEqual(await color.evaluate(node => getComputedStyle(node).backgroundColor), "rgba(0, 0, 0, 0)");

  await split.click();
  await button(page, "详情").click();
  let guards = await client.read("scene_state");
  const box = { from: { x: 1, y: 1, z: 1 }, to: { x: 3, y: 3, z: 3 } };
  await client.read("domain_call", { domain: "construction", action: "set_selection", args: { opId: crypto.randomUUID(), guards: { projectId: guards.projectId, revision: guards.revision, contextRevision: guards.contextRevision }, box } });
  guards = await client.read("scene_state");
  const before = (await client.call("scene_render", { revision: guards.revision, source: "viewport" })).structuredContent;
  async function execute(client, nodeId) {
    const { projectId, revision, contextRevision, size } = await client.read("scene_state");
    const { run } = await client.read("domain_call", { domain: "workflow", action: "get", args: {  } });
    const input = houseExecutionInput(run, nodeId, size);
    return client.read("domain_call", { domain: "workflow", action: "step", args: { guards: { projectId: projectId, revision: revision, contextRevision: contextRevision }, runId: run.runId, expectedRunVersion: run.runVersion, opId: crypto.randomUUID(), nodeId, action: "execute", ...(input && { input }) } });
  }
  await execute(client, "plan.shell");
  await status("plan.shell", "awaiting_review");
  await verifyDiagram(stage("plan.shell"), "主体导引空间示意");
  await expect(footer).toContainText(/0 方块/);
  await expect(guideRow("guide:house")).toBeVisible();
  await expect(guideCanvas).toBeVisible();
  const afterGuides = await client.read("scene_state");
  const after = (await client.call("scene_render", { revision: afterGuides.revision, source: "viewport" })).structuredContent;
  assert.deepEqual(after.cameraPose, before.cameraPose);
  assert.deepEqual((await client.read("scene_context")).selection, box);
  await button(page, "顶视图").click();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  // Locate a painted wireframe pixel in the unobstructed part of the real viewport.
  const point = await guideCanvas.evaluate(canvas => {
    const bounds = canvas.getBoundingClientRect();
    const ctx = canvas.getContext("2d");
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
      const [r, g, b, a] = data.slice((y * canvas.width + x) * 4, (y * canvas.width + x) * 4 + 4);
      if (a > 210 && b > 140 && b > g + 30 && r < 130) {
        const clientX = bounds.left + x * bounds.width / canvas.width;
        const clientY = bounds.top + y * bounds.height / canvas.height;
        if (document.elementFromPoint(clientX, clientY)?.classList.contains("build-surface")) return { x: clientX, y: clientY };
      }
    }
  });
  assert.ok(point, "an accessible purple pending guide wireframe is visible");
  await page.mouse.click(point.x, point.y);
  const selectedGuide = page.locator(".workflow-guide-tree button[aria-pressed=true]");
  await expect(selectedGuide).toHaveCount(1);
  await expect(stage("plan.shell").getByRole("textbox", { name: "导引名称" })).toBeVisible();
  const firstSelected = await selectedGuide.textContent();
  await page.mouse.click(point.x, point.y);
  await expect(selectedGuide).not.toHaveText(firstSelected);

  await page.reload();
  await saved(page);
  if (!await agent.isVisible()) await toggleAgent.click();
  if (!await button(agent, "改用 OAuth 配对码").isVisible()) await button(page, "本地 MCP").click();
  client = await authorizeWorkspace(page, base, "画板验收");
  await client.rpc("initialize", { protocolVersion: "2025-11-25",
    capabilities: { experimental: { voxelStudioWorkflow: { version: 1 } } },
    clientInfo: { name: "workflow-board-check", version: "1" } });
  await toggleAgent.click();
  await launcher.click();
  await button(page, "详情").click();
  await status("plan.shell", "awaiting_review");
  await guideRow("guide:house").getByRole("button").click();
  await stage("plan.shell").getByRole("textbox", { name: "导引名称" }).fill("手工确认主体");
  await expect(guideRow("guide:house")).toContainText("手工确认主体");
  await next("plan.shell");
  await expect(guideRow("guide:house")).toContainText("手工确认主体");
  await expect(footer).toContainText(/0 方块/);

  await execute(client, "build.shell");
  await status("build.shell", "succeeded");
  await expect(stage("build.shell").locator(".workflow-candidate-counts")).toContainText(/\b[1-9][\d,]*\s*新增/u);
  await board.getByRole("checkbox", { name: "显示施工候选" }).check();
  await expect(footer).toContainText(/0 方块/);
  await next("review.shell", "awaiting_review");
  await stageButton("review.shell", "查看图像").click();
  const image = stage("review.shell").getByRole("img");
  await expect(image).toBeVisible();
  const imageInfo = await image.evaluate(async element => {
    await element.decode();
    return { width: element.naturalWidth, height: element.naturalHeight, source: element.src.slice(0, 35) };
  });
  assert.equal(imageInfo.width, 768);
  assert.equal(imageInfo.height, 768);
  assert.ok(imageInfo.source.startsWith("data:image/png;base64,iVBORw0KGgo"));
  await expect(stage("review.shell").locator("figcaption")).toContainText("正交投影");
  const thumbnail = stage("review.shell").getByRole("button", { name: /^放大候选视图 /u }).first();
  const tile = thumbnail.locator("[data-view-thumbnail]");
  await expect(tile).toHaveCSS("background-image", /^url\("data:image\/png;base64,/u);
  const compact = await tile.evaluate(async element => {
    const data = getComputedStyle(element).backgroundImage.slice(5, -2);
    const bitmap = await createImageBitmap(await (await fetch(data)).blob());
    const result = [bitmap.width, bitmap.height];
    bitmap.close();
    return result;
  });
  assert.deepEqual(compact, [148, 148]);
  if (process.env.WORKFLOW_GRAPH_PROOF) {
    await page.screenshot({ path: join(process.env.WORKFLOW_GRAPH_PROOF, "workflow-thumbnails.png") });
  }
  await thumbnail.click();
  const lightbox = page.locator(".workflow-view-dialog");
  const largeImage = lightbox.getByRole("img");
  await expect(largeImage).toBeVisible();
  assert.deepEqual(await largeImage.evaluate(async element => {
    await element.decode();
    return [element.naturalWidth, element.naturalHeight];
  }), [768, 768]);
  if (process.env.WORKFLOW_GRAPH_PROOF) {
    await page.screenshot({ path: join(process.env.WORKFLOW_GRAPH_PROOF, "workflow-image-enlarged.png") });
  }
  await page.keyboard.press("Escape");
  await expect(lightbox).toBeHidden();
  await next("review.shell", "succeeded", "批准");

  await execute(client, "plan.rooms");
  await status("plan.rooms", "awaiting_review");
  await verifyDiagram(stage("plan.rooms"), "室内导引空间示意");
  await expect(guideRow("permit:attic-stairwell")).toBeVisible();
  await guideRow("permit:attic-stairwell").getByRole("button").click();
  await expect(stage("plan.rooms").getByRole("spinbutton", { name: "最小坐标 1 X" })).toBeVisible();
  await next("plan.rooms");
  await stageButton("build.interior", "编辑输入").click();
  await expect(stage("build.interior").getByLabel("绕 Y 轴旋转")).toBeVisible();
  await expect(stage("build.interior").getByText("定域开洞", { exact: true })).toHaveCount(0);
  await stageButton("build.interior", "取消编辑").click();
  await execute(client, "build.interior");
  await status("build.interior", "succeeded");
  await expect(stage("build.interior").locator(".workflow-candidate-counts")).toContainText(/\b[1-9][\d,]*\s*新增/u);
  await next("review.interior", "awaiting_review");
  await stage("review.interior").getByRole("combobox", { name: "候选视图", exact: true }).selectOption({ label: "平面 · ground plan" });
  await stageButton("review.interior", "查看图像").click();
  await expect(stage("review.interior").getByRole("img", { name: "ground plan" })).toBeVisible();
  await next("review.interior", "succeeded", "批准");
  await expect(board).toContainText("工作流已完成");
  await expect(footer).not.toContainText(/\b0 方块/);
  await button(board, "收起工作流画板").click();
  await expect(launcher).toBeFocused();
  await expect(guideCanvas).toHaveCount(0);
  await expect(page.getByRole("region", { name: "三维建筑画布" })).toBeVisible();
  assert.equal(before.cameraPose.projection, "perspective");

  // The responsive board leaves both the canvas and model panel reachable in the document.
  await launcher.click();
  await expect(button(page, "详情")).toHaveAttribute("aria-pressed", "true");
  await page.setViewportSize({ width: 420, height: 810 });
  await expect(button(page, "详情")).toHaveAttribute("aria-pressed", "false");
  await split.click();
  await toggleAgent.click();
  await expect(board).toBeVisible();
  await button(page, "模型 API").click();
  await expect(board).toBeVisible();
  await expect(page.getByRole("region", { name: "三维建筑画布" })).toBeVisible();
  await button(board, "归档当前运行").click();
  await button(board, "确认归档").click();
  await expect(button(board, "创建工作流")).toBeVisible();
  await expect(footer).not.toContainText(/\b0 方块/);
  assert.deepEqual(errors, []);
  await context.close();
  await verifyLoftPreview(browser, base);
});

async function verifyLoftPreview(browser, base) {
  const context = await browser.newContext({ viewport: { width: 1500, height: 920 } });
  const page = await context.newPage();
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await page.goto(base);
  await saved(page);
  await button(page, "新建建筑").click();
  const title = "椭圆剖面导引验收";
  await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill(title);
  await button(page, "创建工程").click();
  await saved(page);

  const client = await authorizeWorkspace(page, base, title);
  const { run } = await openWorkflow(client, authoredShellGraph({ interior: false }), { humanApproval: true });
  const { guards } = await client.read("scene_state");
  const nodeId = "plan.shell";
  const macro = { front: "+z", storeys: [], guides: [{
    guideId: "tower", name: "椭圆塔", kind: "mass",
    boxes: [{ min: { x: 2, y: 0, z: 2 }, max: { x: 12, y: 8, z: 12 } }],
    loftProfile: { kind: "ellipse", slices: [
      { y: 0, rx: 4, rz: 2 }, { y: 4, rx: 2, rz: 1, yaw: 45 }, { y: 9, rx: 4, rz: 2, yaw: 90 },
    ] },
  }] };
  await button(page, "工作流画板").click();
  const board = page.getByRole("complementary", { name: "工作流画板" });
  const stage = board.locator(`[data-workflow-node="${nodeId}"]`);
  await client.read("domain_call", { domain: "workflow", action: "step", args: {
    guards, runId: run.runId, expectedRunVersion: run.runVersion, opId: crypto.randomUUID(),
    nodeId, action: "execute", input: { macro },
  } });
  await expect(stage).toHaveAttribute("data-workflow-status", "awaiting_review");
  await verifyDiagram(stage, "主体导引包络预览");
  await expect(stage.getByText("包络预览 ·", { exact: true })).toBeVisible();
  await expect(stage.getByRole("img", { name: "主体导引空间示意", exact: true })).toHaveCount(0);

  await button(stage, "继续").click();
  await expect(stage).toHaveAttribute("data-workflow-status", "succeeded");
  await verifyDiagram(stage, "主体导引包络预览");
  if (process.env.WORKFLOW_GRAPH_PROOF) {
    await stage.screenshot({ path: join(process.env.WORKFLOW_GRAPH_PROOF, "workflow-loft-envelope.png") });
  }
  await context.close();
}

console.log("Workflow Board browser acceptance passed.");
