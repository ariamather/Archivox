import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createTemplateGraph } from "../../packages/core/src/workflowTemplates.ts";
import { plannedWholeGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { authorizeWorkspace, button, expect, exportSnapshot, saved, withStudioBrowser } from "../agent/browser-harness.mjs";
import { writeVerifyMarker } from "../verify-marker.mjs";

const packagedOnly = process.argv.includes("--dist");
if (!process.argv.includes("--source")) {
  await withStudioBrowser(async (browser, base) => {
    await buildImplicitPlot(browser, base);
    await buildFreePlot(browser, base);
  });
  await writeVerifyMarker(import.meta.url, { freePlot: "passed" }, "workflow-free-composition-dist");
}
if (!packagedOnly) await import("./workflow-serial-service.browser.mjs");

async function buildFreePlot(browser, base) {
  const context = await browser.newContext({ viewport: { width: 1680, height: 1000 } });
  const page = await context.newPage();
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await page.goto(base);
  await saved(page);
  await button(page, "新建建筑").click();
  const title = "整地块飞檐与屋顶返修";
  await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill(title);
  await button(page, "创建工程").click();
  await saved(page);
  const client = await authorizeWorkspace(page, base, title);
  async function guards() {
    return (await client.read("scene_state")).guards;
  }
  const run = async () => (await client.read("domain_call", { domain: "workflow", action: "get", args: {  } })).run;
  async function request(nodeId, action = "execute", input = {}) {
    const { runId, runVersion } = await run();
    return { guards: await guards(), runId, expectedRunVersion: runVersion, nodeId, action, input, opId: randomUUID(), compact: false };
  }
  const step = async (...args) => client.read("domain_call", { domain: "workflow", action: "step", args: await request(...args) });
  const nav = page.getByRole("navigation", { name: "工作室导航" });
  await button(nav, "工作流画板").click();
  const board = page.getByRole("complementary", { name: "工作流画板" });
  const canvas = board.getByRole("region", { name: "工作流节点画布" });
  await expect(canvas.locator("[data-workflow-node]")).toHaveCount(2);
  await expect(canvas.locator("[data-workflow-edge]")).toHaveCount(2);
  const initial = await client.read("domain_call", { domain: "workflow", action: "create", args: { opId: crypto.randomUUID(), guards: await guards(), graph: plannedWholeGraph(), humanApproval: true } });
  assert.equal(initial.run.currentInstance, "plan.plot");
  const { instances, nodes } = await run();
  assert.deepEqual(Object.keys(nodes).sort(), ["build.whole", "plan.plot", "review.finish"]);
  assert.equal(nodes["plan.plot"].contract.nodeId, "plan.plot");
  assert.deepEqual(instances.map(node => node.id), ["plan.plot", "build.whole", "review.finish"]);
  assert.ok(instances.every(node => !node.inputs.includes("ROLE_PALETTE")));
  const floor = y => ({ min: { x: 1, y, z: 1 }, max: { x: 4, y, z: 4 } });
  const storeys = [{ storeyId: "ground", floor: floor(0), surfaceY: 1, nextFloorBottomY: 3 },
    { storeyId: "upper", floor: floor(3), surfaceY: 4, nextFloorBottomY: 7 }];
  const delivery = { kind: "walkable", entry: [1,1,2], targets: [{ id: "study", name: "书房", feet: [3,1,2] }] };
  const plan = await step("plan.plot", "execute", { macro: { front: "+z", storeys }, delivery });
  assert.equal(plan.run.nodes["plan.plot"].status, "awaiting_review");
  const plot = board.locator('[data-workflow-node="plan.plot"]');
  await button(plot, "确认地块规划").click();
  await expect(plot).toHaveAttribute("data-workflow-status", "succeeded");
  const wall = { partId: "wall", code: 'voxel.box(0,0,0,5,0,5,"stone");voxel.box(1,1,4,4,5,4,"oak_log[axis=y]")' };
  const roof = { partId: "roof", code: 'voxel.box(0,6,3,6,6,5,"oak_planks")' };
  const build = await request("build.whole", "execute", { jobs: [wall, roof] });
  const first = await client.read("domain_call", { domain: "workflow", action: "step", args: build });
  assert.ok(first.run.artifacts["build.whole"], JSON.stringify(first));
  const fingerprint = first.run.artifacts["build.whole"].candidate.catalogHash;
  assert.match(fingerprint, /^[0-9a-f]{64}$/);
  assert.deepEqual(await client.read("domain_call", { domain: "workflow", action: "step", args: build }), first);
  const mismatch = await client.read("domain_call", { domain: "workflow", action: "step", args: { ...build, input: { jobs: [wall] } } }, true);
  assert.equal(mismatch.error.code, "op_id_conflict");
  await client.read("domain_call", { domain: "materials", action: "search", args: { query: "stone", limit: 24 } });
  async function approveRoof() {
    const inspection = await step("review.finish");
    const report = inspection.run.artifacts["review.finish"].report;
    assert.equal(report.verdict.walkStatus, "passed");
    assert.equal(report.assessment.reached, 1);
    assert.equal(report.verdict.eligible, true);
    const accepted = await step("review.finish", "approve", { candidateId: report.candidateId, verdict: "pass" });
    assert.equal(accepted.status, "succeeded");
    assert.equal(accepted.run.nodes["palette.roles"], undefined);
    assert.equal(accepted.run.artifacts["palette.roles"], undefined);
  }
  await approveRoof();
  await step("review.finish", "rerun", { partIds: ["roof"], feedback: "把挑檐向东移一格。" });
  const changed = await step("build.whole", "execute", { jobs: [{ ...roof, code: 'voxel.box(1,6,3,7,6,5,"spruce_planks")' }] });
  assert.deepEqual(changed.run.artifacts["build.whole"].candidate.affectedPartIds, ["roof"]);
  assert.equal(changed.run.artifacts["build.whole"].candidate.catalogHash, fingerprint);
  await approveRoof();
  await button(nav, "建筑").click();
  const history = SceneHistory.fromSnapshot(await exportSnapshot(page));
  const final = history.blocks(), owners = history.workflowState().ownership;
  const part = (rows, id) => rows.find(row => row.partId === id);
  assert.ok(history.undo());
  assert.deepEqual(part(history.workflowState().ownership, "wall"), part(owners, "wall"));
  assert.equal(history.blockAt({ x: 0, y: 6, z: 3 }).state, "minecraft:oak_planks");
  assert.ok(history.redo());
  assert.deepEqual(history.blocks(), final);
  assert.deepEqual(history.workflowState().ownership, owners);
  assert.equal(history.blockAt({ x: 0, y: 6, z: 3 }), undefined);
  assert.equal(history.blockAt({ x: 7, y: 6, z: 3 }).state, "minecraft:spruce_planks");
  console.log("Real MCP and Studio approved a walkable whole_build, repaired only roof, then round-tripped both committed roofs through exported history.");
  await context.close();
}

async function buildImplicitPlot(browser, base) {
  const context = await browser.newContext({ viewport: { width: 1520, height: 960 } });
  const page = await context.newPage();
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await page.goto(base);
  await saved(page);
  await button(page, "新建建筑").click();
  const title = "无布局通行验收";
  await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill(title);
  await button(page, "创建工程").click();
  await saved(page);
  const client = await authorizeWorkspace(page, base, title);
  const call = (action, args) => client.read("domain_call", { domain: "workflow", action, args });
  const state = () => client.read("scene_state");
  const graph = structuredClone(createTemplateGraph("whole_build"));
  graph.instances.find(node => node.typeId === "review").config.delivery = {
    kind: "walkable", entry: [0, 1, 0], targets: [{ id: "desk", name: "Desk", feet: [2, 1, 0] }],
  };
  const created = await call("create", { opId: randomUUID(), guards: (await state()).guards, graph, humanApproval: true });
  assert.equal(created.run.currentInstance, "build.whole");
  assert.deepEqual((await call("get", {})).run.instances.map(node => node.id), ["build.whole", "review.finish"]);
  const step = async (nodeId, action, input) => {
    const { run } = await call("get", {});
    return call("step", { guards: (await state()).guards, runId: run.runId, expectedRunVersion: run.runVersion,
      nodeId, action, input, opId: randomUUID(), compact: false });
  };
  const job = end => ({ jobs: [{ partId: "floor", code: `voxel.box(0,0,0,${end},0,0,"stone")` }] });
  const baseline = (await state()).guards.revision;
  const draft = await step("build.whole", "execute", job(0));
  assert.equal(draft.run.artifacts["build.whole"].candidate.guideId, "plot");
  assert.equal((await state()).guards.revision, baseline);
  const blocked = (await step("review.finish", "execute", {})).run.artifacts["review.finish"].report;
  assert.equal(blocked.verdict.eligible, false);
  assert.equal(blocked.verdict.walkStatus, "blocked");
  await step("review.finish", "rerun", { partIds: ["floor"] });
  await step("build.whole", "execute", job(2));
  const report = (await step("review.finish", "execute", {})).run.artifacts["review.finish"].report;
  assert.equal(report.assessment.targets[0].status, "reached");
  assert.equal(report.verdict.walkStatus, "passed");
  const approved = await step("review.finish", "approve", { candidateId: report.candidateId, verdict: "pass" });
  assert.equal(approved.status, "succeeded");
  await page.reload();
  await saved(page);
  const history = SceneHistory.fromSnapshot(await exportSnapshot(page));
  assert.deepEqual(history.workflowState().macro.guides.map(guide => guide.guideId), ["plot"]);
  assert.deepEqual(history.workflowState().ownership.map(part => [part.partId, part.guideId]), [["floor", "plot"]]);
  assert.ok(history.undo());
  assert.deepEqual(history.workflowState(), { guides: [], ownership: [] });
  assert.ok(history.redo());
  assert.equal(history.blockAt({ x: 2, y: 0, z: 0 }).state, "minecraft:stone");
  console.log("Implicit plot stayed out of history until approval, blocked unreachable walkable delivery, and committed after targeted repair.");
  await context.close();
}
