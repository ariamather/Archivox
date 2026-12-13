import { writeVerifyMarker } from "../verify-marker.mjs";
import { authoredShellGraph, houseExecutionInput } from "../studio/workflow-semantic-fixtures.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { authorizeWorkspace, button, openWorkflow, expect, saved, withStudioBrowser } from "./browser-harness.mjs";

const guards = ({ projectId, revision, contextRevision }) => ({
  projectId, revision, contextRevision,
});

await withStudioBrowser(async (browser, base) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await page.goto(base);
  await saved(page);
  await page.getByRole("button", { name: "新建建筑" }).click();
  await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill("工作流集成验收");
  await button(page, "创建工程").click();
  await saved(page);
  const jar = process.env.VOXEL_CREATE_608_JAR;
  if (jar) {
    await button(page, "材料").click();
    const resources = page.locator(".mod-resources");
    if (await resources.getAttribute("open") === null) await resources.locator("summary").click();
    await page.getByLabel("选择模组 JAR").setInputFiles(jar);
    await expect(resources.locator(".mod-catalog-file")).toContainText("643", { timeout: 45_000 });
  }

  async function connect() {
    const client = await authorizeWorkspace(page, base, "工作流集成验收");
    assert.equal((await client.rpc("tools/list", {})).tools.length, 13);
    const workflow = await client.read("domain_describe", { domain: "workflow" });
    assert.deepEqual(workflow.items.map(item => item.action), ["get", "create", "step", "view", "attach_reference"]);
    return client;
  }

  let client = await connect();
  const state = () => client.read("scene_state");
  async function step(nodeId, action = "execute", input) {
    const { run } = await client.read("domain_call", { domain: "workflow", action: "get", args: {  } });
    const context = await state();
    if (action === "execute") input ??= houseExecutionInput(run, nodeId, context.size, Boolean(jar));
    const args = {
      guards: guards(context), opId: randomUUID(), runId: run.runId, expectedRunVersion: run.runVersion,
      nodeId, action, compact: false, ...(input && { input })
    };
    return client.read("domain_call", { domain: "workflow", action: "step", args: args });
  }

  await openWorkflow(client, authoredShellGraph({ roles: true }), { humanApproval: true });
  const { run: start } = await client.read("domain_call", { domain: "workflow", action: "get", args: {  } });
  const n1 = { guards: guards(await state()), runId: start.runId, nodeId: "plan.brief", expectedRunVersion: start.runVersion, action: "execute" };
  const { error } = await client.read("domain_call", { domain: "workflow", action: "step", args: { ...n1, opId: randomUUID(), input: { plan: { brief: "A hall" } } } }, true);
  assert.match(error.message, /input\.plan\.style/);
  assert.deepEqual(error.exampleInput, start.nodeContract.exampleInput);
  const plan = { ...error.exampleInput.plan, roles: ["@wall", "@floor", "@roof", "@window", "@furniture", ...(jar ? ["@shaft"] : [])] };
  await client.read("domain_call", { domain: "workflow", action: "step", args: { ...n1, opId: randomUUID(), input: { plan } } });
  await step("palette.roles");
  const beforeGuide = await state();
  const macro = await step("plan.shell");
  assert.equal(macro.status, "waiting_for_user");
  assert.equal(macro.run.nodes["plan.shell"].status, "awaiting_review");
  const planned = await state();
  assert.equal(planned.projectId, beforeGuide.projectId);
  await page.reload();
  await saved(page);
  client = await connect();
  const resumed = await client.read("domain_call", { domain: "workflow", action: "get", args: {  } });
  assert.equal(resumed.run.runId, macro.run.runId);
  assert.equal(resumed.run.nodes["plan.shell"].status, "awaiting_review");

  async function approve(node) {
    const boardButton = button(page.getByRole("navigation", { name: "工作室导航" }), "工作流画板");
    const card = page.locator('[data-workflow-node="' + node + '"]');
    if (!await card.isVisible()) await boardButton.click();
    await card.getByRole("button", { name: /继续|批准/ }).click();
    await saved(page);
    await expect.poll(async () => (await client.read("domain_call", { domain: "workflow", action: "get", args: {  } })).run.nodes[node].status).toBe("succeeded");
  }
  await approve("plan.shell");

  const selection = { from: { x: 1, y: 1, z: 1 }, to: { x: 2, y: 2, z: 2 } };
  await client.read("domain_call", { domain: "construction", action: "set_selection", args: { opId: crypto.randomUUID(), guards: guards(await state()), box: selection } });
  const beforeExterior = await state();
  const built = await step("build.shell");
  const afterDraft = await state();
  assert.equal(afterDraft.revision, beforeExterior.revision, "candidate leaves project generation unchanged");
  const draftId = built.run.artifacts["build.shell"].candidate.candidateId;
  const outer = await step("review.shell");
  const exterior = outer.run.artifacts["review.shell"].report;
  assert.equal(exterior.candidateId, draftId);
  assert.equal(exterior.views.filter(view => view.kind === "exterior").length, 4);
  assert.ok(exterior.views.some(view => view.kind === "elevation" && view.projection === "orthographic"));

  async function imageChecks(report) {
    const current = await state();
    const editor = await client.read("scene_context");
    assert.deepEqual(editor.selection, selection);
    const mainView = async () => (await client.call("scene_render", { revision: current.revision, source: "viewport" })).structuredContent;
    const frame = await mainView();
    for (const view of report.views) {
      const result = await client.call("domain_call", { domain: "workflow", action: "view", args: { runId: macro.run.runId, candidateId: report.candidateId, viewId: view.viewId } });
      const images = result.content.filter(item => item.type === "image");
      assert.equal(images.length, 1);
      assert.equal(images[0].mimeType, "image/png");
      const bytes = Buffer.from(images[0].data, "base64");
      assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.ok(bytes.length > 1000);
    }
    const next = await mainView();
    assert.deepEqual(next.cameraPose, frame.cameraPose);
    assert.deepEqual(next.section, frame.section);
    assert.deepEqual((await state()).view, current.view);
    assert.deepEqual((await client.read("scene_context")).selection, editor.selection);
    assert.equal((await state()).revision, current.revision);
  }
  await imageChecks(exterior);
  await approve("review.shell");
  assert.ok((await state()).revision > afterDraft.revision);
  const interior = await step("plan.rooms");
  assert.equal(interior.status, "waiting_for_user");
  await page.reload();
  await saved(page);
  client = await connect();
  assert.equal((await client.read("domain_call", { domain: "workflow", action: "get", args: {  } })).run.nodes["plan.rooms"].status, "awaiting_review");
  await approve("plan.rooms");
  await client.read("domain_call", { domain: "construction", action: "set_selection", args: { opId: crypto.randomUUID(), guards: guards(await state()), box: selection } });
  const beforeRoom = await state();
  await step("build.interior");
  assert.equal((await state()).revision, beforeRoom.revision);
  const checked = await step("review.interior");
  const report = checked.run.artifacts["review.interior"].report;
  assert.equal(Object.keys(report.counts).length, 6);
  assert.ok(report.views.some(view => view.kind === "floor_plan" && view.projection === "orthographic"));
  assert.ok(report.views.some(view => view.kind === "floor_oblique"));
  assert.ok(report.views.some(view => view.kind === "vertical_section" && view.retainedHalfSpace));
  if (jar) assert.ok(report.views.some(view => view.kind === "vertical_section" && view.guideId === "drive"));
  assert.ok(report.views.some(view => view.kind === "interior" && view.fov === 75));
  await imageChecks(report);
  await approve("review.interior");
  assert.equal((await client.read("domain_call", { domain: "workflow", action: "get", args: {  } })).run.currentInstance, null);
  assert.deepEqual(errors, []);
  console.log("Workflow MCP and board: plan.brief–review.interior, durable BP1/BP2, isolated candidates, six diagnostics, "
    + exterior.views.length + " exterior / " + report.views.length + " interior views, live frame unchanged"
    + (jar ? ", official Create 6.0.8 (643 blocks)." : "."));
});

await writeVerifyMarker(import.meta.url);
