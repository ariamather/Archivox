import { button, expect } from "../agent/browser-harness.mjs";

// Continue from the blocked single-part walk reviewed by the custom-canvas scenario.
export async function exerciseReviewWaivers({ card, reopen }) {
  const gate = card("review.finish"), hard = gate.getByRole("region", { name: "硬伤与必验拦截" });
  const approve = button(gate, "批准");
  const forms = hard.locator(".workflow-waiver");
  await expect(forms.first()).toBeVisible();
  const page = gate.page(), summary = page.locator("#workflow-board .workflow-protocol-summary");
  await summary.locator("summary").click();
  await expect(summary).toContainText("1 个受影响部件");
  await expect(summary).toContainText("要求通行至 1 个目的地");
  await hard.getByRole("button", { name: "定位视角" }).first().click();
  await expect(page.locator("#workflow-board")).toBeHidden();
  await expect(page.getByRole("region", { name: "三维建筑画布" }).first()).toBeVisible();
  await reopen();
  await expect(forms.first()).toBeVisible();
  const total = await forms.count();
  for (let i = 0; i < total; i++) {
    const row = forms.first();
    await row.locator("summary").click();
    const save = button(row, "记录人工豁免");
    await expect(save).toBeDisabled();
    await row.getByLabel("放行原因").fill("封闭展品仅供外观展示");
    await save.click();
    await expect(gate.getByText(`⚪ 已人工豁免 ${i + 1} 项`, { exact: true })).toBeVisible();
    await expect(forms).toHaveCount(total - i - 1);
  }
  await expect(approve).toBeEnabled();
  await reopen();
  await expect(approve).toBeEnabled();
  await expect(gate.getByText("⚪ 已人工豁免 " + total + " 项")).toBeVisible();
  await expect(gate.getByText("放行原因 · 封闭展品仅供外观展示").first()).toBeVisible();
  await gate.getByText("反馈与重跑范围", { exact: true }).click();
  await gate.getByLabel("部件 ID（以逗号分隔）").fill("wall");
  await button(gate, "重跑施工").click();
  const build = card("build.whole");
  await build.getByLabel("部件 ID", { exact: true }).fill("wall");
  await build.getByLabel("施工代码").fill('voxel.block(0,0,0,"minecraft:stone"); voxel.block(0,0,1,"minecraft:stone")');
  await button(build, "继续").click();
  await button(gate, "继续").click();
  await expect(forms.first()).toBeVisible();
  await expect(approve).toBeDisabled();
  await expect(gate.getByText(/已人工豁免/)).toHaveCount(0);
  await hard.getByRole("button", { name: "让 Agent 局部返修" }).first().click();
  await expect(build.getByLabel("部件 ID", { exact: true })).toBeVisible();
}
