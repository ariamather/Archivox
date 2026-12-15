import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { authoredShellGraph } from "./workflow-semantic-fixtures.mjs";
import { localWorkspace, button, expect, openWorkflow, saved, withStudioBrowser } from "../agent/browser-harness.mjs";
import { writeVerifyMarker } from "../verify-marker.mjs";

import { calibrationPhoto, cropCalibrationPhoto, pickCalibration, readCalibration } from "./workflow-replication-calibration.mjs";
import { boardReplicaAdvance, providerReplicaAdvance } from "./workflow-replication-advance.mjs";

const photo = fileURLToPath(new URL("../../packages/core/test/fixtures/workflow-replication/ref-front.png", import.meta.url));
const title = "复刻画板验收";

async function withReplicationProject(browser, base, scenario, { strict = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 1460, height: 920 } });
  try {
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("https://piston-data.mojang.com/**", route => route.abort());
    await page.goto(base);
    await saved(page);
    if (strict) {
      const buffer = Buffer.from(encodeProjectFile({ sourceProjectId: "strict-board", sourceRevision: 1, title,
        size: { width: 19, height: 12, length: 17 }, snapshot: new SceneHistory().exportSnapshot(), assets: [], workflowMode: "strict_replication" }));
      await page.locator('input[type=file][accept*=".voxelproj"]').setInputFiles({ name: "strict.voxelproj", mimeType: "application/octet-stream", buffer });
      await button(page, "作为独立副本打开").click();
      await expect(page.getByRole("heading", { name: title })).toBeVisible();
      await button(page, "关闭消息").click();
    } else {
      await button(page, "新建建筑").click();
      await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill(title);
      await button(page, "创建工程").click();
    }
    await saved(page);
    await button(page, "工作流画板").click();
    const board = page.getByRole("complementary", { name: "工作流画板" });
    const stage = id => board.locator(`[data-workflow-node="${id}"]`);
    await scenario({ page, board, stage, base, title });
    assert.deepEqual(errors, [], scenario.name);
  } finally {
    await context.close();
  }
}

async function openStyleReference(page, board, stage, base) {
  const agent = page.getByRole("complementary", { name: "建筑 Agent" });
  if (!await agent.isVisible()) await button(page, "Agent").click();
  if (!await agent.getByText("本机 MCP 已就绪", { exact: true }).isVisible()) await button(page, "MCP").click();
  const client = await localWorkspace(page, base, title);
  await openWorkflow(client, authoredShellGraph({ interior: false, style: true, roles: true }));
  await button(page, "Agent").click();
  await expect(button(board, "创建工作流")).toHaveCount(0);
  await stage("ref.style").getByRole("heading").click();
  return client;
}

function cardStyles(stage, id) {
  return stage(id).evaluate(card => {
    const properties = (element, keys) => keys.map(key => getComputedStyle(element).getPropertyValue(key));
    const socket = card.parentElement.querySelector(".workflow-graph-socket");
    return {
      card: properties(card, ["width", "padding", "border-width", "border-style", "border-radius", "font-size"]),
      title: properties(card.querySelector("h3"), ["font-size", "font-weight", "line-height"]),
      badge: properties(card.querySelector(".workflow-node-heading > span"), ["font-size", "border-radius"]),
      meta: properties(card.querySelector(".workflow-node-meta"), ["font-size", "color"]),
      action: properties(card.querySelector(".workflow-node-actions button"), ["font-size", "padding", "border-radius"]),
      portLabel: properties(socket.querySelector(".workflow-graph-socket-label"), ["font-size", "font-weight"]),
      dot: getComputedStyle(socket, "::after").width,
    };
  });
}

async function committedProject({ page, board, stage, base }, baseline) {
  const execute = (id, action = "继续") => button(stage(id), action).click();
  const viewport = board.getByRole("region", { name: "工作流节点画布" });
  const edge = (from, to, type) => viewport.locator(`[data-workflow-edge="${from}:${to}:${type}"]`);
  const socket = key => viewport.locator(`[data-workflow-socket="${key}"]`);
  await board.getByRole("button", { name: /^照片复刻/ }).click();
  await expect(viewport.locator("[data-graph-node]")).toHaveCount(6);
  await expect(viewport.locator("[data-workflow-socket]")).toHaveCount(20);
  await expect(viewport.locator("[data-workflow-edge]")).toHaveCount(10);
  assert.deepEqual(await cardStyles(stage, "plan.macro"), baseline);
  assert.deepEqual(await cardStyles(stage, "ref.photo"), baseline);
  await expect.poll(() => stage("ref.photo").getByRole("img").evaluate(image => image.naturalWidth)).toBeGreaterThan(0);
  await expect(stage("plan.brief").locator(".workflow-plan-brief")).toBeVisible();
  await expect(stage("palette.roles").getByText("模板材料 · 待绑定")).toBeVisible();
  await expect(stage("plan.macro").locator(".workflow-guide-preview canvas")).toBeVisible();
  for (const [from, to, type] of [
    ["ref.photo", "plan.brief", "REFERENCE_PACK"], ["ref.photo", "plan.macro", "REFERENCE_PACK"], ["ref.photo", "review.g2", "REFERENCE_PACK"],
    ["review.g2", "plan.macro", "INSPECTION_REPORT"], ["review.g2", "build.shell", "INSPECTION_REPORT"],
  ]) {
    const wire = edge(from, to, type);
    await expect(wire).toHaveAttribute("d", / C /);
    for (const [node, side] of [[from, "output"], [to, "input"]]) {
      const target = side === "output" && type === "INSPECTION_REPORT" ? "-" + to : "";
      const port = socket(`${node}-${side}-${type}${target}`);
      await expect(port).toHaveAttribute("data-port-type", type);
      await expect(port).toHaveAttribute("data-connected", "true");
      await expect(port.locator(".workflow-graph-socket-label")).toBeVisible();
    }
  }
  const drawer = board.getByRole("region", { name: "节点审图抽屉" });
  for (const id of ["ref.photo", "plan.macro", "review.g2"]) {
    await stage(id).getByRole("heading").click();
    await expect(drawer).toBeVisible();
    await expect(viewport).toBeVisible();
    await button(drawer, "收起审图").click();
    await expect(drawer).toBeHidden();
  }
  const approval = board.getByRole("checkbox", { name: "开启人工审批" });
  await expect(approval).not.toBeChecked();
  await approval.check();
  await button(board, "创建工作流").click();
  await expect(approval).toBeDisabled();
  await expect(approval).toBeChecked();
  await expect(button(stage("plan.brief"), "使用示例")).toHaveCount(0);
  await button(drawer, "收起审图").click();
  await socket("plan.brief-input-REFERENCE_PACK").click();
  await expect(board.getByRole("group", { name: "人工门" })).toHaveCount(0);
  await expect(button(board, "连接室内阶段")).toHaveCount(0);
  await expect(viewport.locator("[data-graph-node]")).toHaveCount(6);
  await stage("ref.photo").getByRole("heading").click();
  const synthetic = await calibrationPhoto(page);
  await board.getByLabel("照片朝向").selectOption("front");
  await board.getByLabel("参考照片", { exact: true }).setInputFiles(synthetic.file);
  await cropCalibrationPhoto(page, board);
  await button(board, "上传照片").click();
  await expect(board.getByRole("img", { name: "正面参考照片" })).toBeVisible();
  await button(board, "添加检查项").click();
  await board.getByLabel("检查项名称").fill("立面材质");
  await board.getByLabel("核验层").selectOption("build");
  await board.getByRole("group", { name: "照片预期" }).getByLabel("类型").selectOption("enum");
  await board.getByRole("group", { name: "照片预期" }).getByLabel("值").fill("stone-brick");
  const calibrationResources = () => page.evaluate(() => performance.getEntriesByType("resource")
    .filter(e => /WorkflowReplicationViewport.*\.js/u.test(e.name)).length);
  assert.equal(await calibrationResources(), 0);
  const fittedText = await pickCalibration(page, board, synthetic.points);
  assert.ok(await calibrationResources() > 0);
  await button(board, "应用机位并批准参考").click();
  await expect(stage("ref.photo")).toHaveAttribute("data-workflow-status", "succeeded");
  const locked = await readCalibration(page);
  assert.ok(locked.approved);
  assert.equal(locked.datum.blocksPerMeter, 1.5);
  assert.deepEqual(locked.reference.crop, { x: .1, y: .1, width: .8, height: .8 });
  assert.ok(locked.fit.error.maxPixels < 3);
  assert.deepEqual(locked.fit.camera.anchors.map(a => a.world), [
    { x: 0, y: 0, z: 9 }, { x: 12, y: 0, z: 9 }, { x: 12, y: 7.5, z: 9 },
    { x: 0, y: 7.5, z: 9 }, { x: 12, y: 7.5, z: 0 }, { x: 12, y: 0, z: 0 },
  ]);
  await page.reload();
  await saved(page);
  await button(page, "工作流画板").click();
  await stage("ref.photo").getByRole("heading").click();
  await board.getByLabel("角点校准照片").selectOption({ index: 1 });
  await expect(board.getByLabel("校准重投影误差")).toHaveText(fittedText);
  assert.deepEqual(await readCalibration(page), locked);
  await button(drawer, "收起审图").click();
  await stage("plan.macro").getByRole("heading").click();
  await expect(drawer.getByRole("article", { name: "布局与机位审核" })).toBeVisible();
  await page.setViewportSize({ width: 760, height: 800 });
  const narrowGraph = await viewport.boundingBox(), narrowDrawer = await drawer.boundingBox();
  assert.ok(narrowDrawer.y >= narrowGraph.y + narrowGraph.height && narrowDrawer.height > 100);
  await page.setViewportSize({ width: 1460, height: 920 });
  await execute("plan.brief", "使用示例");
  await execute("palette.roles", "使用示例");

  await button(stage("plan.macro"), "编辑输入").click();
  await stage("plan.macro").getByLabel("新增导引 ID").fill("future-wing");
  await button(stage("plan.macro"), "添加导引").click();
  await stage("plan.macro").getByLabel("最大坐标 1 X").fill("20");
  await stage("plan.macro").getByLabel("最小坐标 1 X").fill("20");
  await execute("plan.macro");
  await expect(stage("plan.macro")).toHaveAttribute("data-workflow-status", "awaiting_review");
  await expect(button(stage("plan.macro"), "继续")).toHaveCount(0);
  await expect(board.getByLabel("垂直视角（度）", { exact: true })).toBeDisabled();
  const g1 = button(board, "冻结机位并批准布局");
  await expect(g1).toHaveAccessibleDescription("还需预览 1 张参考图。");
  await button(board, "预览低模对照").click();
  await expect(board.getByRole("img", { name: "候选渲染" })).toBeVisible();
  await expect(g1).toBeDisabled();
  await expect(g1).toHaveAccessibleDescription("请先同意扩展工程。");
  await board.getByLabel(/同意将工程从/).check();
  await g1.click();
  await expect(stage("plan.macro")).toHaveAttribute("data-workflow-status", "succeeded");
  const g1Calibration = await readCalibration(page);
  assert.deepEqual(g1Calibration.camera, locked.fit.camera);
  assert.ok(g1Calibration.approval.layoutHash);
  const shell = stage("build.shell");
  await button(shell, "编辑输入").click();
  await shell.getByLabel("导引", { exact: true }).selectOption("ground-floor");
  await shell.getByLabel("施工代码").fill('voxel.scope("ground-floor", () => voxel.block(0,0,0,"@wall"))');
  await execute("build.shell");
  await execute("review.g2");
  await expect(stage("review.g2")).toHaveAttribute("data-workflow-status", "awaiting_review");
  await expect(button(stage("review.g2"), "批准")).toHaveCount(0);
  await stage("review.g2").getByRole("heading").click();
  await expect(button(board, "批准并提交外壳")).toBeDisabled();

  await button(board, "进入独立审图").click();
  const independent = board.getByRole("region", { name: "独立审图" });
  await button(independent, "读取对照图").click();
  await expect(independent.getByRole("img", { name: "候选渲染" })).toBeVisible();
  await button(independent, "选取整个候选面板").click();
  await independent.getByLabel("记录实测值").check();
  await independent.getByLabel("观察类别").fill("stone-brick");
  await button(independent, "确认本项审阅").click();
  await button(independent, "提交独立审图").click();
  await expect(independent).toHaveCount(0);

  await button(board, "读取对照图").click();
  await button(board, "使用独立审图证据框").click();
  await button(board, "预览所选裁片").click();
  await expect(board.getByRole("img", { name: "所选候选裁片" })).toBeVisible();
  if (process.env.WORKFLOW_CUSTOM_CANVAS_PROOF) {
    await mkdir(process.env.WORKFLOW_CUSTOM_CANVAS_PROOF, { recursive: true });
    await page.screenshot({ path: join(process.env.WORKFLOW_CUSTOM_CANVAS_PROOF, "shell-review.png") });
  }
  await button(board, "确认本项审阅").click();
  await button(board, "批准并提交外壳").click();
  await expect(board.getByText("外壳已批准并提交。")).toBeVisible();
  assert.deepEqual(await readCalibration(page), g1Calibration);
  await button(drawer, "收起审图").click();
  await expect(board).toContainText("已完成 6/6");
  await button(board, "归档当前运行").click();
  await button(board, "确认归档").click();
  await expect(button(board, "创建工作流")).toBeVisible();
  await page.reload();
  await saved(page);
  await button(page, "工作流画板").click();
  await expect(button(board, "照片复刻")).toHaveAttribute("aria-pressed", "true");
  await expect(stage("ref.photo")).toHaveAttribute("data-workflow-status", "preview");
  await button(board, "解锁工程写入").click();
  await button(board, "确认切换到自由模式").click();
  await expect(button(board, "解锁工程写入")).toHaveCount(0);
  await expect(button(board, "导入建筑精装")).toHaveAttribute("aria-pressed", "true");
  await openStyleReference(page, board, stage, base);
  await expect(board.getByText(/Planning rerun would cross committed construction\. Use partIds/)).toBeVisible();
  await expect(board.getByLabel("参考照片", { exact: true })).toBeDisabled();
  await expect(board.getByLabel("照片朝向")).toBeDisabled();
  await expect(button(board, "上传照片")).toBeDisabled();
  console.log("Studio accepted cropped photo calibration, cold reload, G1 expansion, G2 review and commit, and archived unlock. Style photo upload was blocked by committed construction.", { points: locked.fit.camera.anchors.length, meanPixels: locked.fit.error.meanPixels, maxPixels: locked.fit.error.maxPixels });
}

async function blankProject({ page, board, stage, base }) {
  await openStyleReference(page, board, stage, base);
  await board.getByLabel("照片朝向").selectOption("back");
  await board.getByLabel("参考照片", { exact: true }).setInputFiles(photo);
  await button(board, "上传照片").click();
  await expect(board.getByRole("img", { name: "背面参考照片" })).toBeVisible();
  await expect(board.getByLabel("角点校准照片")).toHaveCount(0);
  await button(board, "保存风格参考包").click();
  await expect(stage("ref.style")).toHaveAttribute("data-workflow-status", "succeeded");
  await expect(button(stage("plan.brief"), "编辑输入")).toBeEnabled();
  console.log("A blank project saved a style reference with a rear photo and no corner controls, and the brief was editable.");
}

async function automaticBatch({ page, board, stage, base }) {
  const client = await openStyleReference(page, board, stage, base);
  const advance = button(board, "推进工作流");
  for (const [facing, file, label] of [
    ["front", photo, "正面"], ["back", (await calibrationPhoto(page)).file, "背面"],
  ]) {
    await board.getByLabel("照片朝向").selectOption(facing);
    await board.getByLabel("参考照片", { exact: true }).setInputFiles(file);
    await button(board, "上传照片").click();
    await expect(board.getByRole("img", { name: label + "参考照片" })).toBeVisible();
    await expect(stage("ref.style")).not.toHaveAttribute("data-workflow-status", "succeeded");
  }
  await board.getByLabel("使用正面照片").uncheck();
  await advance.click();
  await expect(board).toContainText(/plan.brief.*请在当前节点填写所需输入/);
  await expect(stage("ref.style")).toHaveAttribute("data-workflow-status", "succeeded");
  const { pack: { references } } = await client.read("domain_call", { domain: "workflow", action: "get", args: { review: { scopeId: "root" } } });
  assert.equal(references.length, 1);
  assert.equal(references[0].facing, "-z");
  console.log("Board advance saved the selected attachment from the two-photo batch.");
}

async function strictAutomaticBatch({ page, board, stage }) {
  await button(board, "照片复刻").click();
  await button(board, "创建工作流").click();
  for (const [facing, file, label] of [
    ["front", photo, "正面"], ["back", (await calibrationPhoto(page)).file, "背面"],
  ]) {
    await board.getByLabel("照片朝向").selectOption(facing);
    await board.getByLabel("参考照片", { exact: true }).setInputFiles(file);
    await button(board, "上传照片").click();
    await expect(board.getByRole("img", { name: label + "参考照片" })).toBeVisible();
    await expect(stage("ref.photo")).not.toHaveAttribute("data-workflow-status", "succeeded");
  }
  await board.getByLabel("使用背面照片").uncheck();
  await board.getByLabel("每米方块数").fill("2");
  await button(board, "添加检查项").click();
  await board.getByLabel("检查项名称").fill("实际照片的语义目标");
  await board.getByLabel("核验层").selectOption("build");
  await board.getByRole("group", { name: "照片预期" }).getByLabel("类型").selectOption("enum");
  await board.getByRole("group", { name: "照片预期" }).getByLabel("值").fill("stone-brick");
  await button(board, "推进工作流").click();
  await expect(stage("ref.photo")).toHaveAttribute("data-workflow-status", "succeeded");
  const { pack, actor } = await page.evaluate(async () => {
    const read = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await read(indexedDB.open("archivox-2-projects"));
    try {
      const rows = await read(db.transaction("workflowRuns").objectStore("workflowRuns").getAll());
      const { run } = rows.find(row => row.run?.preset === "replication");
      return { pack: run.artifacts["ref.photo"].reference, actor: run.replication.referenceApproval.actor };
    } finally { db.close(); }
  });
  assert.deepEqual(pack.references.map(ref => ref.facing), ["+z"]);
  assert.deepEqual(pack.checklist.map(item => item.label), ["实际照片的语义目标"]);
  assert.equal(pack.datum.blocksPerMeter, 2);
  assert.equal(actor.kind, "system");
  console.log("One board advance used the selected strict photo and authored checklist, then automatically approved G0.");
}

await withStudioBrowser(async (browser, base) => {
  let baseline;
  await withReplicationProject(browser, base, async context => {
    baseline = await cardStyles(context.stage, "build.whole");
    await blankProject(context);
  });
  await withReplicationProject(browser, base, context => committedProject(context, baseline), { strict: true });
  await withReplicationProject(browser, base, automaticBatch);
  await withReplicationProject(browser, base, strictAutomaticBatch, { strict: true });
  await withReplicationProject(browser, base, boardReplicaAdvance, { strict: true });
  await withReplicationProject(browser, base, context => providerReplicaAdvance(context, "repair"), { strict: true });
  await withReplicationProject(browser, base, context => providerReplicaAdvance(context, "exhaust"), { strict: true });
});
await writeVerifyMarker(import.meta.url, {
  committedProject: "passed", blankProject: "passed", automaticBatch: "passed", strictAutomaticBatch: "passed",
  boardReplicaAdvance: "passed", providerReplicaRepair: "passed", providerReplicaExhaustion: "passed",
});
