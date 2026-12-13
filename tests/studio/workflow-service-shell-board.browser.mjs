import { authoredShellGraph, houseExecutionInput } from "./workflow-semantic-fixtures.mjs";
import assert from "node:assert/strict";
import { authorizeWorkspace, button, expect, openWorkflow, saved, withStudioBrowser } from "../agent/browser-harness.mjs";

await withStudioBrowser(async (browser, base) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await page.goto(base);
  await saved(page);
  await button(page, "新建建筑").click();
  await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill("外壳重跑验收");
  await button(page, "创建工程").click();
  await saved(page);
  const client = await authorizeWorkspace(page, base, "外壳重跑验收");
  await openWorkflow(client, authoredShellGraph({ roles: true }), { humanApproval: true });
  await button(page, "工作流画板").click();
  const board = page.getByRole("complementary", { name: "工作流画板" });
  const stage = id => board.locator(`[data-workflow-node="${id}"]`);
  const status = (id, expected) => expect(stage(id)).toHaveAttribute("data-workflow-status", expected);
  async function advance(id, action = "继续", expected = "succeeded") {
    await button(stage(id), action).click();
    await status(id, expected);
  }
  async function execute(nodeId, expected = "succeeded") {
    const { projectId, revision, contextRevision, size } = await client.read("scene_state");
    const { run } = await client.read("domain_call", { domain: "workflow", action: "get", args: {  } });
    const input = houseExecutionInput(run, nodeId, size);
    const result = await client.read("domain_call", { domain: "workflow", action: "step", args: { guards: { projectId: projectId, revision: revision, contextRevision: contextRevision }, runId: run.runId, expectedRunVersion: run.runVersion, opId: crypto.randomUUID(), nodeId, action: "execute", ...(input && { input }) } });
    assert.equal(result.run.nodes[nodeId].error, undefined);
    await status(nodeId, expected);
  }
  async function shell() {
    await execute("build.shell");
    await advance("review.shell", "继续", "awaiting_review");
    await advance("review.shell", "批准");
  }
  async function interiorPlan() {
    await execute("plan.rooms", "awaiting_review");
    await advance("plan.rooms");
  }

  await execute("plan.brief");
  await execute("palette.roles");
  await execute("plan.shell", "awaiting_review");
  await advance("plan.shell");
  await shell();
  await interiorPlan();

  await advance("build.shell", "重跑", "ready");
  await status("plan.rooms", "stale");
  await shell();
  await interiorPlan();
  await execute("build.interior");
  await advance("review.interior", "继续", "awaiting_review");
  await advance("review.interior", "批准");
  await expect(board).toContainText("已完成 8/8");

  await advance("build.shell", "重跑", "ready");
  for (const id of ["plan.rooms", "build.interior", "review.interior"]) await status(id, "stale");
  await shell();
  await interiorPlan();
  await execute("build.interior");
  await advance("review.interior", "继续", "awaiting_review");
  await advance("review.interior", "批准");
  await expect(board).toContainText("已完成 8/8");
  assert.deepEqual(errors, []);
  await context.close();
  console.log("Board shell rerun passed after plan.rooms and review.interior, and the renewed interior reached review.interior approval.");
});
