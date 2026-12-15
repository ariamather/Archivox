import assert from "node:assert/strict";
import { plannedWholeGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import { authorizeWorkspace, button, expect, openWorkflow, saved } from "./browser-harness.mjs";

export function workflowActions(client) {
  const workflow = (action, args = {}) => client.read("domain_call", { domain: "workflow", action, args });
  return {
    get: () => workflow("get"),
    async step(nodeId, action, input = {}) {
      const { run } = await workflow("get");
      const { guards } = await client.read("scene_state");
      const result = await workflow("step", { guards, opId: crypto.randomUUID(), runId: run.runId,
        expectedRunVersion: run.runVersion, nodeId, action, input, compact: false });
      assert.notEqual(result.run.nodes[nodeId].status, "failed", JSON.stringify(result.run.nodes[nodeId]));
      return result.run;
    },
  };
}

export async function startPlot(page, base, title) {
  const client = await authorizeWorkspace(page, base, title);
  const scene = await client.read("scene_state");
  const projectId = await page.evaluate(() => localStorage.getItem("voxel:last-project"));
  assert.deepEqual([scene.projectId, scene.name], [projectId, title]);
  const actions = workflowActions(client);
  await openWorkflow(client, plannedWholeGraph(), { humanApproval: true });
  const { run } = await actions.get();
  await actions.step("plan.plot", "execute", { ...run.nodeContract.exampleInput, delivery: { kind: "structure" } });
  await approveLayout(page, "plan.plot");
  return { client, ...actions };
}

export async function approveLayout(page, node) {
  const navigation = page.getByRole("navigation", { name: "工作室导航" });
  await button(navigation, "工作流画板").click();
  const card = page.locator(`[data-workflow-node="${node}"]`);
  await card.getByRole("button", { name: /确认地块规划|继续|批准/ }).click();
  await expect(card).toHaveAttribute("data-workflow-status", "succeeded");
  await button(navigation, "建筑").click();
  await saved(page);
}

export function png(result) {
  const images = result.content.filter(item => item.type === "image");
  assert.equal(images.length, 1);
  assert.equal(images[0].mimeType, "image/png");
  const bytes = Buffer.from(images[0].data, "base64");
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  return bytes;
}

export async function observeSceneReads(page) {
  await page.addInitScript(() => {
    globalThis.__VS_PERF__ = true;
    const get = IDBObjectStore.prototype.get;
    let runRows = 0;
    IDBObjectStore.prototype.get = function (...args) {
      if (this.name === "workflowRuns") runRows++;
      return get.apply(this, args);
    };
    window.sceneReadCounts = () => {
      const { counters } = window.__VS_PERF_DATA__.snapshot();
      return { runRows, arrays: counters.sceneBlocksMaterialized ?? 0, overlays: counters.workflowCandidateOverlays ?? 0 };
    };
  });
}
