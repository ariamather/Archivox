import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { button, expect, saved, withStudioBrowser } from "../agent/browser-harness.mjs";
import { writeVerifyMarker } from "../verify-marker.mjs";

await withStudioBrowser(async (browser, base) => {
  const context = await browser.newContext({ viewport: { width: 1536, height: 980 } });
  await context.route("https://piston-data.mojang.com/**", route => route.abort());
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(base);
  await saved(page);

  const board = page.getByRole("complementary", { name: "工作流画板" });
  const drawer = board.getByRole("region", { name: "节点审图抽屉" });
  const library = page.getByRole("dialog", { name: "本机技能库" });
  const instructions = drawer.getByRole("textbox", { name: "附加指令", exact: true });
  const pins = drawer.locator(".skill-pin-list li");
  const card = id => board.locator(`[data-workflow-node="${id}"]`);
  const skill = name => library.getByRole("article", { name, exact: true });

  async function createProject(name) {
    await button(page, "新建建筑").click();
    await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill(name);
    await button(page, "创建工程").click();
    await saved(page);
  }
  async function openBoard() {
    if (!await board.isVisible()) {
      await button(page.getByRole("navigation", { name: "工作室导航" }), "工作流画板").click();
    }
  }
  async function addPlanningNode() {
    await button(board, "+ 加入画布").click();
    await button(board.getByRole("region", { name: "工作流模块库" }), "加入 全幅地块导引").click();
    await expect(card("plan.plot")).toBeVisible();
  }
  async function configure(id) {
    await button(card(id), `${id} 节点配置`).click();
    await expect(instructions).toBeVisible();
  }
  async function save() {
    await button(drawer, "保存节点配置").click();
    await expect(drawer.getByText("节点配置已保存。", { exact: true })).toBeVisible();
  }
  async function closeLibrary() { await button(library, "关闭技能库").click(); }
  async function closeDrawer() { await button(drawer, "收起审图").click(); }

  await createProject("语义节点配置验收");
  await openBoard();
  await addPlanningNode();
  await button(board, "技能库").click();
  const planningSkill = "规划导引与交通布局指南", buildingSkill = "建筑原语组合与细化指南";
  await expect(skill(planningSkill)).toContainText("内置");
  await expect(button(skill(planningSkill), "编辑技能")).toBeDisabled();
  await expect(button(skill(planningSkill), "删除技能")).toBeDisabled();
  await expect(library.getByRole("heading", { name: "本机技能库 · 0/64" })).toBeVisible();
  await button(library, "新建技能").click();
  await library.getByLabel("技能名称").fill("入口");
  await library.getByLabel("技能正文").fill("保留两处侧门");
  await button(library, "保存到技能库").click();
  await expect(skill("入口")).toBeVisible();
  await library.locator('input[type="file"]').setInputFiles({ name: "roof.md", mimeType: "text/markdown",
    buffer: Buffer.from("---\nname: 屋面\ndescription: 坡面做法\n---\n保留屋脊") });
  await expect(library.getByLabel("技能名称")).toHaveValue("屋面");
  await button(library, "保存到技能库").click();
  await expect(skill("屋面")).toBeVisible();
  await closeLibrary();

  await configure("plan.plot");
  await expect(pins.first()).toContainText(planningSkill);
  await expect(pins.first()).toContainText("内置");
  await pins.first().getByText("预览正文").click();
  await expect(pins.first().locator("pre")).toContainText("WorkflowGuide.loftProfile");
  await instructions.fill("木".repeat(1366));
  await expect(drawer.getByText("4098 / 4096 字节 · UTF-8")).toBeVisible();
  await expect(button(drawer, "保存节点配置")).toBeDisabled();
  await instructions.fill("门廊保留两侧入口");
  await button(drawer, "打开技能库").click();
  for (const name of ["屋面", "入口"]) await button(skill(name), "挂载到此节点").click();
  await closeLibrary();
  await button(drawer, "上移 入口").click();
  await button(drawer, "上移 入口").click();
  await expect(pins.nth(0)).toContainText("入口");
  await expect(pins.nth(1)).toContainText(planningSkill);
  await expect(pins.nth(2)).toContainText("屋面");

  await configure("build.whole");
  await expect(instructions).toHaveValue("");
  await expect(pins).toHaveCount(1);
  await expect(pins.first()).toContainText(buildingSkill);
  await button(drawer, `卸载 ${buildingSkill}`).click();
  await save();
  await configure("plan.plot");
  await expect(instructions).toHaveValue("门廊保留两侧入口");
  await button(drawer, "保留编辑并使用最新修订").click();
  await save();

  await page.reload();
  await saved(page);
  await openBoard();
  await addPlanningNode();
  await configure("build.whole");
  await expect(pins).toHaveCount(0);
  await instructions.fill("墙面保留留白");
  await button(drawer, "打开技能库").click();
  await button(skill("入口"), "挂载到此节点").click();
  await button(skill(buildingSkill), "挂载到此节点").click();
  await closeLibrary();
  await save();

  await page.reload();
  await saved(page);
  await openBoard();
  await addPlanningNode();
  await configure("build.whole");
  await expect(instructions).toHaveValue("墙面保留留白");
  await expect(pins).toHaveCount(2);
  await expect(pins.first()).toContainText("入口");
  await expect(pins.last()).toContainText(buildingSkill);
  await configure("plan.plot");
  await expect(instructions).toHaveValue("门廊保留两侧入口");
  await expect(pins.nth(0)).toContainText("入口");
  await expect(pins.nth(1)).toContainText(planningSkill);
  await expect(pins.nth(2)).toContainText("屋面");
  await closeDrawer();

  await button(board, "技能库").click();
  await button(skill("屋面"), "编辑技能").click();
  await library.getByLabel("技能名称").fill("屋脊");
  await library.getByLabel("技能正文").fill("保留主屋脊");
  await button(library, "保存到技能库").click();
  await expect(skill("屋脊")).toBeVisible();
  await closeLibrary();
  await configure("plan.plot");
  await expect(pins.last()).toContainText("库中有新版本");
  await pins.last().getByText("预览正文").click();
  await expect(pins.last().locator("pre")).toHaveText("保留屋脊");
  await button(pins.last(), "同步库版本").click();
  await save();
  await expect(pins.last().locator("pre")).toHaveText("保留主屋脊");
  await button(drawer, "打开技能库").click();
  await button(skill("屋脊"), "删除技能").click();
  await button(skill("屋脊"), "确认删除技能").click();
  await expect(skill("屋脊")).toHaveCount(0);
  await closeLibrary();
  await expect(pins.last()).toContainText("已从技能库删除");
  await expect(pins.last().locator("pre")).toHaveText("保留主屋脊");
  await closeDrawer();

  await button(board, "创建工作流").click();
  await expect(button(board, "创建工作流")).toHaveCount(0);
  await configure("plan.plot");
  await expect(instructions).toHaveValue("门廊保留两侧入口");
  await expect(pins.last()).toContainText("屋脊");
  await instructions.fill("保留现有入口和平台");
  await save();
  await button(drawer, "阶段与审图").click();
  await expect(drawer.getByText("阶段设置", { exact: true })).toBeVisible();
  await page.reload();
  await saved(page);
  await openBoard();
  await expect(button(board, "创建工作流")).toHaveCount(0);
  await configure("plan.plot");
  await expect(instructions).toHaveValue("保留现有入口和平台");

  await button(board, "收起工作流画板").click();
  const title = "照片复刻节点配置验收";
  const bytes = encodeProjectFile({ sourceProjectId: randomUUID(), sourceRevision: 0, title,
    size: { width: 16, height: 12, length: 16 }, snapshot: new SceneHistory().exportSnapshot(),
    assets: [], workflowMode: "strict_replication" });
  await page.locator('input[type=file][accept*=".voxelproj"]').setInputFiles({ name: "strict.voxelproj",
    mimeType: "application/octet-stream", buffer: Buffer.from(bytes) });
  await button(page, "作为独立副本打开").click();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await saved(page);
  await openBoard();
  await board.getByRole("button", { name: /^照片复刻/ }).click();
  await configure("ref.photo");
  await expect(instructions).toHaveValue("");
  await instructions.fill("请核对正立面照片");
  await save();
  await closeDrawer();
  await button(board, "创建工作流").click();
  await expect(button(board, "创建工作流")).toHaveCount(0);
  await configure("ref.photo");
  await expect(instructions).toHaveValue("请核对正立面照片");
  await expect(drawer.locator(".workflow-review-workbench")).toBeHidden();
  await button(drawer, "阶段与审图").click();
  await expect(drawer.getByLabel("参考照片", { exact: true })).toBeAttached();
  await expect(drawer.getByRole("region", { name: "建筑复刻审图" })).toBeVisible();
  assert.deepEqual(errors, []);
  await context.close();
  console.log("Skill CRUD, ordered pins, saved semantic-node drafts, and strict replication review verified in Studio.");
});

await writeVerifyMarker(import.meta.url);
