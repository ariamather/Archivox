import assert from "node:assert/strict";
import { test } from "node:test";
import { sandbox } from "./workflow-service-harness.mjs";
import { review, build, plot, floating, grounded, hardReviewGraph, approval } from "./workflow-review-verdict-helpers.mjs";

test("review guidance follows user waivers and invalidates pass when resources change", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async ({ graph, plot, build, review, floating, grounded }) => {
    const { workflowNodeContract } = await import("/src/workflowNodeContract.ts");
    await seed({ width: 5, height: 4, length: 5 }, false, []);
    await create(graph, { humanApproval: true });
    await step(plot);
    await approve(plot);
    await step(build, "execute", floating);
    await step(review);
    const blocked = await readRun();
    const { candidateId, waivableFindings } = blocked.run.artifacts[review].report;
    for (const { findingId } of waivableFindings) {
      await step(review, "waive", { candidateId, findingId, reason: "Suspended display" }, "user");
    }
    const waived = await readRun();
    const selectPlot = () => invoke("workflow.get", { projectionNodeId: plot });
    const waivedSelected = await selectPlot();
    host.previews = () => new Map([["test:replacement", { models: [] }]]);
    const changed = await readRun(), changedSelected = await selectPlot();
    const reject = changed.run.nodeContract.approve.exampleInput;
    await step(review, "approve", reject, "mcp");
    const repaired = await readRun(), blocks = read().blocks.length;
    await step(build, "execute", grounded);
    await step(review);
    const clean = await readRun();
    const direct = workflowNodeContract(review, await persisted(), scene);
    delete host.previews;
    const outdated = await readRun(), outdatedSelected = await selectPlot();
    return { blocked, waived, waivedSelected, changed, changedSelected,
      current: repaired.run.currentInstance, blocks, clean, direct, outdated, outdatedSelected };
  }, { graph: hardReviewGraph(), plot, build, review, floating, grounded });

  approval(result.blocked, "fail", ["fail"]);
  assert.equal(result.waived.protocol.review.verdict.eligible, true);
  assert.equal(result.waived.protocol.review.waivers[0].actor, "user");
  const pass = approval(result.waived, "pass", ["pass", "fail"]);
  assert.deepEqual(result.waivedSelected.run.nodeContract, result.waived.run.nodeContract);
  assert.equal(result.changed.protocol.review, null);
  approval(result.changed, "fail", ["fail"], pass.candidateId);
  assert.deepEqual(result.changedSelected.run.nodeContract, result.changed.run.nodeContract);
  assert.equal(result.current, build);
  assert.equal(result.blocks, 0);
  const cleanPass = approval(result.clean, "pass", ["pass", "fail"]);
  assert.deepEqual(result.direct.approve, result.clean.run.nodeContract.approve);
  assert.equal(result.outdated.protocol.review, null);
  approval(result.outdated, "fail", ["fail"], cleanPass.candidateId);
  assert.deepEqual(result.outdatedSelected.run.nodeContract, result.outdated.run.nodeContract);
});
