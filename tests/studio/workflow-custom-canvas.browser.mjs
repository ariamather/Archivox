import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { plannedWholeGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { exerciseReviewWaivers } from "./workflow-review-waivers.mjs";
import { localWorkspace, button, expect, exportSnapshot, openWorkflow, saved, withStudioBrowser } from "../agent/browser-harness.mjs";
import { writeVerifyMarker } from "../verify-marker.mjs";

const evidence = process.env.WORKFLOW_CUSTOM_CANVAS_PROOF;
if (evidence) await mkdir(evidence, { recursive: true });

const modArchives = { create: process.env.VOXEL_CREATE_608_JAR, copycats: process.env.VOXEL_COPYCATS_307_JAR };
const materialBranches = {};

async function importMaterialSources(page) {
  const archives = Object.values(modArchives).filter(Boolean);
  if (!archives.length) return;
  await button(page, "材料").click();
  const library = page.locator(".mod-resources");
  await library.locator("summary").click();
  await page.getByLabel("选择模组 JAR").setInputFiles(archives);
  for (const archive of archives) await expect(library.locator(".mod-catalog-file")).toContainText(basename(archive), { timeout: 45000 });
}

async function workflowRunCount(page) {
  return page.evaluate(async () => {
    const read = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await read(indexedDB.open("archivox-2-projects"));
    try { return await read(db.transaction("workflowRuns").objectStore("workflowRuns").count()); }
    finally { db.close(); }
  });
}

const floorDialog = page => page.getByRole("dialog", { name: "点地板插旗" });

async function clickFloor(picker, dx = 0) {
  const surface = picker.getByRole("region", { name: "三维建筑画布" });
  await expect(surface.locator("canvas.build-gl:visible, canvas.build-fallback:visible").first()).toBeVisible();
  const bounds = await surface.boundingBox();
  await surface.click({ position: { x: bounds.width / 2 + dx, y: bounds.height / 2 } });
}

async function exerciseFloorFlags(browser, base) {
  const page = await browser.newPage({ viewport: { width: 1520, height: 960 } });
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  const size = { width: 7, length: 7, height: 6 };
  const blocks = Array.from({ length: 49 }, (_, index) => ({ x: index % 7, y: 0, z: Math.floor(index / 7), state: "minecraft:stone" }));
  blocks.push({ x: 3, y: 2, z: 3, state: "minecraft:stone" });
  const snapshot = new SceneHistory(blocks).exportSnapshot();
  await page.goto(base);
  await saved(page);
  await page.locator('input[type=file][accept*=".voxelproj"]').setInputFiles({ name: "floor.voxelproj", mimeType: "application/octet-stream",
    buffer: Buffer.from(encodeProjectFile({ sourceProjectId: "floor-test", sourceRevision: 1, title: "插旗场景", size, snapshot, assets: [] })) });
  await button(page, "作为独立副本打开").click();
  await expect(page.getByRole("heading", { name: "插旗场景" })).toBeVisible();
  const before = await exportSnapshot(page);
  await button(page, "关闭消息").click();
  await button(page.getByRole("navigation", { name: "工作室导航" }), "工作流画板").click();
  const board = page.locator("#workflow-board");
  await expect(button(board, "导入建筑精装")).toHaveAttribute("aria-pressed", "true");
  await expect(board.locator("[data-graph-node]")).toHaveCount(3);
  await expect(board.locator('[data-graph-node="base.shell"]')).toBeVisible();
  assert.equal(await workflowRunCount(page), 0);
  await button(page, "检查通行").click();
  const walk = page.getByRole("dialog", { name: "检查已保存场景的通行" });
  await expect(walk.getByLabel("入口 X")).toBeHidden();
  const picker = floorDialog(page);
  const loadedPicker = () => page.evaluate(() => performance.getEntriesByType("resource").some(({ name }) => name.includes("/WorkflowFloorDialog-")));
  assert.equal(await loadedPicker(), false);
  await button(walk, "📍 视口选入口").click();
  await button(picker, "顶视图").click();
  assert.equal(await loadedPicker(), true);
  await expect(async () => { await clickFloor(picker); await expect(picker).toContainText("(3, 3, 3)", { timeout: 400 }); }).toPass({ timeout: 10000 });
  await picker.getByRole("slider", { name: "剖切上限 Y" }).press("Home");
  await expect(async () => { await clickFloor(picker); await expect(picker).toContainText("净空不足", { timeout: 400 }); }).toPass({ timeout: 10000 });
  if (evidence) await picker.screenshot({ path: join(evidence, "section-headroom.png") });
  await clickFloor(picker, 65);
  await expect(picker).toContainText("可站立：有支撑，脚部净空通过");
  await button(picker, "完成标记").click();
  await expect(walk.getByLabel("入口 Y")).toHaveValue("1");
  await expect(walk.getByLabel("入口 X")).not.toHaveValue("3");
  await walk.getByLabel("名称", { exact: true }).fill("阅览室");
  await button(walk, "🚩 视口加必达房间点").click();
  await expect(picker).toContainText("阅览室");
  await button(picker, "顶视图").click();
  await picker.getByRole("slider").press("Home");
  await expect(async () => { await clickFloor(picker, -65); await expect(picker).toContainText("可站立：有支撑，脚部净空通过", { timeout: 400 }); }).toPass({ timeout: 10000 });
  await button(picker, "完成标记").click();
  await button(walk, "🚩 视口加必达房间点").click();
  await button(picker, "顶视图").click();
  await expect(async () => { await clickFloor(picker); await expect(picker).toContainText("目的地 2 · (3, 3, 3)", { timeout: 400 }); }).toPass({ timeout: 10000 });
  await button(picker, "完成标记").click();
  await expect(walk.getByLabel("名称", { exact: true }).last()).toHaveValue("目的地 2");
  await button(walk, "移除目的地").last().click();
  await button(walk, "运行检查").click();
  await expect(walk.getByText(/已达 1\/1/)).toBeVisible();
  await button(walk, "清除入口").click();
  await expect(walk.getByLabel("入口 X")).toHaveValue("");
  await button(walk, "移除目的地").click();
  await expect(walk.getByLabel("目的地 1 Y")).toHaveValue("");
  await expect(walk.getByText(/已达 1\/1/)).toHaveCount(0);
  await button(walk, "关闭").click();
  await button(page, "收起工作流画板").click();
  assert.deepEqual(await exportSnapshot(page), before, "placing scene flags only reads the saved project");
  await page.close();
}

await withStudioBrowser(async (browser, base) => {
  await exerciseFloorFlags(browser, base);
  const context = await browser.newContext({ viewport: { width: 1520, height: 960 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await page.goto(base);
  await saved(page);
  await button(page, "新建建筑").click();
  await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill("自由编排验收");
  await button(page, "创建工程").click();
  await saved(page);
  await importMaterialSources(page);
  const open = button(page.getByRole("navigation", { name: "工作室导航" }), "工作流画板");
  await open.click();
  const board = page.locator("#workflow-board");
  const scenes = board.getByRole("group", { name: "选择建造场景" });
  const freePlotChoice = button(scenes, "整栋自由建");
  const canvas = board.getByRole("region", { name: "工作流节点画布" });
  const cards = canvas.locator("[data-graph-node]");
  const card = id => canvas.locator('[data-graph-node="' + id + '"]');
  const drawer = board.getByRole("region", { name: "节点审图抽屉" });
  const library = board.getByRole("region", { name: "工作流模块库" });
  const shot = name => evidence && page.screenshot({ path: join(evidence, name + ".png") });
  async function add(id, label) {
    await button(board, "+ 加入画布").click();
    await button(library, "加入 " + label).click();
    await expect(card(id)).toBeVisible();
  }
  async function reopen() {
    await page.reload();
    await saved(page);
    if (!await board.isVisible()) await open.click();
  }

  const layoutKey = await page.evaluate(() =>
    "voxel-studio:workflow-layout:" + JSON.stringify([localStorage.getItem("voxel:last-project"), null]));
  const setLayout = version => page.evaluate(({ key, version }) => {
    localStorage.setItem(key, JSON.stringify({ version, positions: { "build.whole": { x: 125, y: 180 } },
      camera: { x: 400, y: 300, zoom: 0.75 } }));
  }, { key: layoutKey, version });
  await setLayout(1);
  await reopen();
  await expect(card("build.whole")).not.toHaveCSS("left", "125px");
  await setLayout(2);
  await reopen();
  await expect(card("build.whole")).toHaveCSS("left", "125px");
  await expect(card("build.whole")).toHaveCSS("top", "180px");
  await expect(canvas.locator(".workflow-graph-world")).toHaveCSS("transform", "matrix(0.75, 0, 0, 0.75, 0, 0)");
  await page.evaluate(key => localStorage.removeItem(key), layoutKey);
  await reopen();

  await button(board, "检查通行").click();
  const walk = board.getByRole("dialog", { name: "检查已保存场景的通行" });
  await walk.getByLabel("名称", { exact: true }).fill("书房");
  await walk.getByText("高级坐标输入", { exact: true }).click();
  for (const [label, coordinates] of [["入口", [1, 1, 1]], ["目的地 1", [2, 1, 1]]]) {
    for (const [i, axis] of ["X", "Y", "Z"].entries()) await walk.getByLabel(label + " " + axis).fill(String(coordinates[i]));
  }
  await button(walk, "运行检查").click();
  await expect(walk.getByText(/已达 0\/1/)).toBeVisible();
  await expect(walk.getByText(/书房.*受阻/)).toBeVisible();
  await button(walk, "关闭").click();
  await expect(button(board, "创建工作流")).toBeVisible();

  await expect(scenes.getByRole("button")).toHaveCount(4);
  await expect(freePlotChoice).toHaveAttribute("aria-pressed", "true");
  await expect(cards).toHaveCount(2);
  await expect(canvas.locator("[data-workflow-edge]")).toHaveCount(2);
  await expect(card("build.whole")).toBeVisible();
  const approval = board.getByRole("checkbox", { name: "开启人工审批" });
  await expect(approval).not.toBeChecked();
  await approval.check();
  await button(scenes, "外壳再室内").click();
  await expect(approval).toBeChecked();
  await expect(cards).toHaveCount(4);
  await expect(card("review.shell")).toBeVisible();
  await button(scenes, "照片复刻").click();
  await expect(cards).toHaveCount(3);
  await expect(card("ref.photo")).toBeVisible();
  await expect(canvas.locator('[data-workflow-edge="ref.photo:build.shell:STYLE_REFERENCE"]')).toHaveCount(1);
  assert.equal(await workflowRunCount(page), 0, "opening the board and changing templates only previews graphs");
  await reopen();
  await expect(freePlotChoice).toHaveAttribute("aria-pressed", "true");
  await expect(board.getByText("旧版模板与配方", { exact: true })).toHaveCount(0);
  await approval.check();
  await button(board, "空白画布").click();
  await expect(approval).toBeChecked();
  await expect(cards).toHaveCount(0);
  await expect(button(board, "创建工作流")).toBeDisabled();
  await button(board, "+ 加入画布").click();
  assert.ok(await library.getByRole("button", { name: /^加入 / }).count() >= 9);
  for (const title of ["输入参考", "规划导引", "施工生成", "验收提交"]) await expect(library.getByRole("heading", { name: title })).toBeVisible();
  await expect(library).toContainText("风格参考");
  await expect(library).toContainText("已验收外壳");
  assert.doesNotMatch(await library.innerText(), /[A-Z]+_[A-Z]+/);
  const contrast = await button(board, "+ 加入画布").evaluate(element => {
    const { color, backgroundColor } = getComputedStyle(element);
    const luminance = rgb => rgb.match(/\d+/g).slice(0, 3).reduce((n, v, i) => {
      const s = Number(v) / 255;
      return n + [0.2126, 0.7152, 0.0722][i] * (s < .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4);
    }, 0);
    return (Math.max(luminance(color), luminance(backgroundColor)) + .05) /
      (Math.min(luminance(color), luminance(backgroundColor)) + .05);
  });
  assert.ok(contrast >= 4.5, "expanded module library button contrast " + contrast);
  await shot("module-library");
  await button(library, "加入 总体规划").click();
  await expect(card("plan.brief")).toBeVisible();
  await add("palette.roles", "本地材料绑定");
  await add("ref.style", "风格参考");
  await add("plan.macro", "主体空间导引");
  const wire = (from, to, type) => canvas.locator('[data-workflow-edge="' + [from, to, type].join(":") + '"]');
  const socket = (id, side, type) => canvas.locator('[data-workflow-socket="' + [id, side, type].join("-") + '"]');
  await expect(canvas.locator("[data-workflow-edge]")).toHaveCount(0);
  await expect(button(board, "创建工作流")).toBeEnabled();
  await add("build.shell", "外壳施工 · 角色材料");
  await expect(button(board, "创建工作流")).toBeDisabled();
  await button(card("build.shell"), "移除 build.shell").click();
  await button(board, "适应画布").click();
  await socket("plan.brief", "output", "SEMANTIC_PLAN").dragTo(socket("palette.roles", "input", "SEMANTIC_PLAN"));
  await expect(wire("plan.brief", "palette.roles", "SEMANTIC_PLAN")).toHaveCount(1);
  await socket("ref.style", "output", "STYLE_REFERENCE").dragTo(socket("plan.brief", "input", "STYLE_REFERENCE"));
  await expect(wire("ref.style", "plan.brief", "STYLE_REFERENCE")).toHaveCount(1);
  await expect(socket("ref.style", "output", "REFERENCE_PACK")).toHaveCount(0);
  await expect(button(board, "创建工作流")).toBeEnabled();
  await button(board, "创建工作流").click();
  await expect(button(board, "创建工作流")).toHaveCount(0);
  await expect(approval).toBeChecked();
  await expect(approval).toBeDisabled();
  await reopen();
  await expect(cards).toHaveCount(4);
  await expect(canvas.locator("[data-workflow-edge]")).toHaveCount(2);
  for (const [id, title] of [["ref.style", "风格参考"], ["plan.macro", "主体空间导引"]]) {
    await card(id).getByRole("heading").click();
    await expect(drawer.locator("header")).toContainText(id + " · " + title);
    await expect(board.locator(".workflow-review-gates")).toHaveCount(0);
    if (id === "plan.macro") await shot("node-drawer");
    await button(drawer, "收起审图").click();
  }
  await expect(button(board, "续接室内阶段")).toHaveCount(0);
  await expect(button(board, "连接室内阶段")).toHaveCount(0);
  await button(board, "+ 加入画布").click();
  await button(library, "定位 本地材料绑定").click();
  await expect(drawer.locator("header")).toContainText("palette.roles");
  await button(drawer, "收起审图").click();
  await button(card("palette.roles"), "移除 palette.roles").click();
  await expect(card("palette.roles")).toHaveCount(0);
  await reopen();
  await expect(cards).toHaveCount(3);
  await expect(wire("plan.brief", "palette.roles", "SEMANTIC_PLAN")).toHaveCount(0);
  await socket("plan.brief", "input", "STYLE_REFERENCE").click();
  await button(board, "断开连线").click();
  await expect(wire("ref.style", "plan.brief", "STYLE_REFERENCE")).toHaveCount(0);
  await reopen();
  await expect(canvas.locator("[data-workflow-edge]")).toHaveCount(0);
  // A lone construction module starts on a draft. Repairing it must leave creation available.
  await button(board, "收起工作流画板").click();
  await button(page, "新建建筑").click();
  await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill("自由地块验收");
  await button(page, "创建工程").click();
  await saved(page);
  await open.click();
  await expect(scenes.getByRole("button")).toHaveCount(4);
  await expect(board.getByRole("combobox", { name: "工作流模板" })).toHaveCount(0);
  await expect(freePlotChoice).toBeEnabled();
  await button(board, "收起工作流画板").click();
  await button(page, "分层视图").click();
  await button(page, "检查").click();
  await page.locator(".plan-canvas").click();
  await open.click();
  await expect(freePlotChoice).toBeDisabled();
  await expect(board).toContainText("范围冲突");
  await button(board, "收起工作流画板").click();
  await page.locator(".plan-canvas").press("Escape");
  await open.click();
  await expect(freePlotChoice).toBeEnabled();
  await button(board, "空白画布").click();
  await button(board, "+ 加入画布").click();
  await button(library, "加入 整栋施工").click();
  await expect(card("build.whole")).toBeVisible();
  await expect(button(board, "创建工作流")).toBeDisabled();
  await button(board, "补齐施工前置与验收").click();
  await expect(freePlotChoice).toHaveAttribute("aria-pressed", "true");
  await expect(button(board, "创建工作流")).toBeEnabled();
  await expect(cards).toHaveCount(2);
  await expect(canvas.locator("[data-workflow-edge]")).toHaveCount(2);
  await expect(button(board, "+ 加入画布")).toBeEnabled();
  await expect(canvas.locator('[data-port-type="ROLE_PALETTE"]')).toHaveCount(0);
  await expect(canvas.locator('[data-workflow-socket="review.finish-output-INSPECTION_REPORT-build.whole"]')).toHaveCount(1);
  const palette = board.locator(".workflow-palette-strip");
  await expect(palette).not.toHaveAttribute("open", "");
  await palette.locator("summary").click();
  await expect(palette.getByRole("listitem")).toHaveCount(24);
  await shot("palette-strip");
  await button(palette, "下一页").click();
  await expect(palette).toContainText("第 2 页");
  const state = "minecraft:oak_stairs[facing=east,half=top]";
  const originFilter = palette.getByRole("combobox", { name: "方块来源" });
  await originFilter.selectOption("minecraft");
  await palette.getByRole("searchbox").fill(state);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
  await button(palette, "复制 " + state).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), state);
  await palette.getByRole("searchbox").fill("minecraft:oak_stairs[facing=invalid]");
  await expect(palette.getByRole("listitem")).toHaveCount(0);
  for (const [namespace, name] of [["create", "shaft[axis=z]"], ["copycats", "copycat_byte[bottom_northwest=true]"]]) {
    await originFilter.selectOption(namespace);
    if (!modArchives[namespace]) {
      await expect(palette.getByRole("listitem")).toHaveCount(0);
      materialBranches[namespace] = "skipped-no-jars";
      continue;
    }
    const codes = palette.locator("li code");
    assert((await codes.allTextContents()).every(state => state.startsWith(namespace + ":")));
    await palette.getByRole("searchbox").fill(name);
    await expect(codes).toHaveCount(1);
    const canonical = await codes.textContent();
    assert(canonical.startsWith(namespace + ":" + name.split("[")[0] + "["));
    assert(canonical.includes(name.slice(name.indexOf("[") + 1, -1)));
    await button(palette, "复制 " + canonical).click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), canonical);
    await shot("palette-" + namespace);
    materialBranches[namespace] = "passed";
  }
  await palette.locator("summary").click();
  const client = await connectWorkspace(page, base, "自由地块验收");
  await openWorkflow(client, plannedWholeGraph(), { humanApproval: true });
  await expect(cards).toHaveCount(3);
  await expect(canvas.locator("[data-workflow-edge]")).toHaveCount(3);
  await expect(canvas.locator("[data-workflow-socket]")).toHaveCount(6);
  const plan = card("plan.plot");
  if (!await plan.getByLabel("建筑朝向").isVisible()) await button(plan, "编辑输入").click();
  await plan.getByText("阶段设置", { exact: true }).click();
  await expect(plan.getByRole("checkbox", { name: /人工断点/ })).toBeChecked();
  await expect(plan.getByRole("checkbox", { name: /人工断点/ })).toBeDisabled();
  await plan.getByText("阶段设置", { exact: true }).click();
  await expect(plan.getByLabel("楼层（JSON）")).toBeHidden();
  await expect(plan.getByLabel("新增导引 ID")).toHaveCount(0);
  await plan.getByLabel("建筑朝向").selectOption("-x");
  await plan.getByLabel("要求具名目的地可达").check();
  await plan.getByLabel("名称", { exact: true }).fill("阁楼");
  await button(plan, "📍 视口选入口").click();
  const picker = floorDialog(page);
  // Keep the same perspective ray while moving the planning grid upward.
  // Intersecting the old ground and merely replacing its Y would leave X/Z identical.
  await expect(async () => { await clickFloor(picker); await expect(picker).toContainText("待施工后实测净空", { timeout: 400 }); }).toPass({ timeout: 10000 });
  const horizontal = () => Promise.all(["X", "Z"].map(axis => plan.getByLabel("入口 " + axis).inputValue()));
  const match = /入口 · \((\d+), 1, (\d+)\)/.exec(await picker.innerText());
  assert.ok(match);
  const lower = match.slice(1);
  await picker.getByRole("slider", { name: "规划地板 Y" }).press("ArrowRight");
  await expect(async () => { await clickFloor(picker); await expect(picker).toContainText("待施工后实测净空", { timeout: 400 }); }).toPass({ timeout: 10000 });
  await button(picker, "完成标记").click();
  await expect(plan.getByLabel("入口 Y")).toHaveValue("2");
  assert.notDeepEqual(await horizontal(), lower);
  await button(plan, "🚩 视口加必达房间点").click();
  await button(picker, "顶视图").click();
  await expect(async () => { await clickFloor(picker, -35); await expect(picker).toContainText("阁楼 · (", { timeout: 400 }); }).toPass({ timeout: 10000 });
  if (evidence) await picker.screenshot({ path: join(evidence, "plot-flag.png") });
  await button(picker, "完成标记").click();
  await expect(plan.getByLabel("目的地 1 Y")).toHaveValue("1");
  const feetLabels = ["入口", "目的地 1"].flatMap(label => ["X", "Y", "Z"].map(axis => label + " " + axis));
  const marked = await Promise.all(feetLabels.map(label => plan.getByLabel(label).inputValue()));
  await button(plan, "继续").click();
  await expect(button(plan, "确认地块规划")).toBeVisible();
  await expect(button(scenes, "外壳再室内")).toBeDisabled();
  await expect(plan.getByLabel("建筑朝向")).toHaveValue("-x");
  await expect(plan.getByLabel("名称", { exact: true })).toHaveValue("阁楼");
  await plan.getByText("高级坐标输入", { exact: true }).click();
  for (const [index, label] of feetLabels.entries()) {
    await expect(plan.getByLabel(label)).toHaveValue(marked[index]);
    await plan.getByLabel(label).fill(String([1, 1, 1, 2, 1, 1][index]));
  }
  await plan.getByLabel("名称", { exact: true }).fill("书房");
  await button(plan, "确认地块规划").click();
  const build = card("build.whole");
  await expect(build.getByLabel("部件 ID")).toBeVisible();
  await build.getByLabel("部件 ID").fill("wall");
  await build.getByLabel("施工代码").fill('voxel.block(0,0,0,"minecraft:stone")');
  await button(build, "继续").click();
  await button(card("review.finish"), "继续").click();
  await expect(card("review.finish")).toContainText("书房");
  await expect(button(card("review.finish"), "批准")).toBeDisabled();
  await reopen();
  await expect(plan).toHaveAttribute("data-status", "succeeded");
  await expect(button(card("review.finish"), "批准")).toBeDisabled();
  try {
    await exerciseReviewWaivers({ card, reopen });
  } catch (error) {
    console.error("Review board status:", await board.locator('[role="alert"], .workflow-board-message').allTextContents(),
      "N4:", await card("build.whole").getAttribute("data-status"), "N5:", await card("review.finish").getAttribute("data-status"));
    throw error;
  }
  await button(board, "归档当前运行").click();
  await button(board, "确认归档").click();
  await expect(freePlotChoice).toBeDisabled();
  await expect(board).toContainText("既有布局");
  assert.deepEqual(errors, []);
  console.log("Semantic template previews, semantic graph edits, floor flags, palette copy, walk rejection, and waiver replay passed.");
});

await writeVerifyMarker(import.meta.url, materialBranches);

async function connectWorkspace(page, base, title) {
  const agent = page.getByRole("complementary", { name: "建筑 Agent" });
  if (!await agent.isVisible()) await button(page, "Agent").click();
  if (!await agent.getByText("本机 MCP 已就绪", { exact: true }).isVisible()) await button(agent, "MCP").click();
  const client = await localWorkspace(page, base, title);
  await button(page, "Agent").click();
  return client;
}
