import assert from "node:assert/strict";
import { test } from "node:test";
import { sandbox } from "./workflow-service-harness.mjs";

const catalogTools = [/\bmaterials\.gradient\b/, /\bmaterials\.family\b/];
const unpermittedCarve = /voxel\.carve\(x,\s*y,\s*z\)/;

for (const mode of ["plot", "authored"]) {
  test(`${mode} layout with a guide named plot publishes an executable whole-build example`, async t => {
    const { page } = await sandbox(t);
    const result = await page.evaluate(async mode => {
      await seed(undefined, false, []);
      const graph = structuredClone(plannedWholeGraph());
      graph.instances.find(node => node.id === "plan.plot").config.guides = mode;
      await create(graph, { humanApproval: true });
      const layout = (await readRun()).run.nodeContract;
      const macro = structuredClone(layout.exampleInput.macro);
      if (mode === "authored") {
        macro.guides = [{ guideId: "plot", name: "Custom footprint", kind: "mass",
          boxes: [{ min: { x: 5, y: 0, z: 7 }, max: { x: 7, y: 2, z: 9 } }] }];
      }
      await step(layout.nodeId, layout.action, { macro });
      await approve(layout.nodeId);
      const full = await readRun();
      const compact = await invoke("workflow.get", { compact: true });
      const { nodeId, action, exampleInput } = (mode === "plot" ? full : compact).run.nodeContract;
      const built = await fullStep(nodeId, action, exampleInput);
      const candidate = (await persisted()).artifacts["build.whole"]?.candidate;
      await fullStep("review.finish", "execute");
      const repair = { partIds: [exampleInput.jobs[0].partId] };
      const rescheduled = await invoke("workflow.step", { ...await args("review.finish", "rerun", repair), compact: true });
      const fullRepair = await invoke("workflow.get", { compact: false });
      return { layout, full: full.run.nodeContract, compact: compact.run.nodeContract,
        guideIds: scene().macro.guides.map(guide => guide.guideId), build: built.run.nodes["build.whole"],
        rescheduled, fullRepair,
        next: built.run.currentInstance, inputError: built.error ?? built.inputError, changes: candidate?.changes };
    }, mode);
    assert.deepEqual(result.guideIds, ["plot"]);
    assert.deepEqual(result.compact, result.full);
    const [job] = result.full.exampleInput.jobs;
    assert.equal(Object.hasOwn(job, "guideId"), mode === "authored");
    if (mode === "authored") assert.equal(job.guideId, "plot");
    assert.equal(result.rescheduled.error, undefined);
    assert.equal(result.rescheduled.run.currentInstance, "build.whole");
    assert.deepEqual(result.rescheduled.run.nodeContract.stalePartIds, [job.partId]);
    assert.deepEqual(result.fullRepair.run.nodeContract.stalePartIds, result.rescheduled.run.nodeContract.stalePartIds);
    assert.equal(result.inputError, undefined);
    assert.equal(result.build.status, "awaiting_review", result.build.error);
    assert.equal(result.next, "review.finish");
    const [change] = result.changes;
    const [x, z] = mode === "authored" ? [5, 7] : [0, 0];
    assert.deepEqual({ x: change.x, y: change.y, z: change.z }, { x, y: 0, z });
    for (const tool of catalogTools) assert.match(result.layout.hint, tool);
  });
}

test("an unrelated catalog build does not add catalog hints to a role-bound layout", async t => {
  const { page } = await sandbox(t);
  const hints = await page.evaluate(async () => {
    await seed(undefined, false, []);
    const graph = structuredClone(authoredShellGraph({ roles: true }));
    graph.instances.find(node => node.id === "build.interior").config.materials = "catalog";
    graph.edges = graph.edges.filter(edge => edge.type !== "ROLE_PALETTE" || !["plan.rooms", "build.interior"].includes(edge.to));
    await create(graph, { humanApproval: true });
    await bindHousePalette();
    const current = await readRun();
    await step("plan.shell", "execute", { macro: starterMacro(read().size) });
    await approve("plan.shell");
    await buildHouse("build.shell");
    await step("review.shell");
    await approve("review.shell");
    const other = await readRun();
    return { roles: current.run.nodeContract, catalog: other.run.nodeContract };
  });
  assert.equal(hints.roles.nodeId, "plan.shell");
  assert.equal(hints.catalog.nodeId, "plan.rooms");
  for (const tool of catalogTools) {
    assert.doesNotMatch(hints.roles.hint ?? "", tool);
    assert.match(hints.catalog.hint, tool);
  }
});

for (const policy of ["off", "review"]) {
  test(`imported interior guidance follows the paired shellDiff=${policy} policy`, async t => {
    const { page } = await sandbox(t);
    const result = await page.evaluate(async policy => {
      const size = { width: 5, height: 4, length: 5 };
      const shell = { x: 0, y: 2, z: 0, state: "minecraft:stone" };
      const blocks = [shell];
      for (let x = 0; x < size.width; x++) {
        for (let z = 0; z < size.length; z++) blocks.push({ x, y: 0, z, state: "minecraft:stone" });
      }
      await seed(size, false, [], blocks);
      scope.live = true;
      const graph = structuredClone(plannedImportedGraph());
      graph.instances.find(node => node.id === "review.interior").config.shellDiff = policy;
      await create(graph, { humanApproval: true });
      await step("base.shell");
      const layout = (await readRun()).run.nodeContract;
      await step(layout.nodeId, layout.action, layout.exampleInput);
      await approve(layout.nodeId);
      const build = (await readRun()).run.nodeContract;
      const interior = (await persisted()).artifacts["plan.rooms"].interior;
      const { guideId } = interior.guides[0];
      const opening = { partId: "opening", guideId, code: "voxel.carve(0,2,0)" };
      const jobs = [{ partId: "furniture", guideId, code: 'voxel.block(1,1,1,"minecraft:crafting_table")' }];
      let blockedCarve;
      if (policy === "review") {
        jobs.push(opening);
      } else {
        const blocked = await fullStep(build.nodeId, build.action, { jobs: [opening] });
        blockedCarve = blocked.run.nodes[build.nodeId].error;
        await step(build.nodeId, "rerun");
      }
      const built = await fullStep(build.nodeId, build.action, { jobs });
      await step("review.interior");
      const pending = await invoke("workflow.get", {}, "user");
      const diff = (await persisted()).artifacts[build.nodeId].candidate.shellConflictDiff;
      return { build, blockedCarve, status: built.run.nodes[build.nodeId].status, error: built.run.nodes[build.nodeId].error,
        marker: interior.baseMarker, permits: interior.permits, shell: read().blocks.find(block => block.y === 2),
        diff, publishedDiff: pending.protocol.review.shellConflictDiff, shellReview: pending.run.nodeContract.shellReview };
    }, policy);
    assert.equal(result.build.nodeId, "build.interior");
    assert.equal(result.status, "awaiting_review", result.error);
    assert.ok(result.marker);
    assert.deepEqual(result.permits, []);
    assert.equal(result.shell.state, "minecraft:stone");
    if (policy === "review") {
      assert.match(result.build.hint, unpermittedCarve);
      assert.match(result.build.hint, /review\.interior.*Studio user.*shell difference/i);
      assert.equal(result.diff.shellSource, "imported_shell");
      assert.deepEqual(result.diff.cells.map(cell => cell.partId), ["opening"]);
      assert.equal(result.publishedDiff.diffDigest, result.diff.diffDigest);
      assert.ok(result.shellReview.operations.includes("approveShellDiff"));
    } else {
      assert.match(result.build.hint, /(?:preserve|keep|leave).*\b(?:imported|shell)\b/i);
      assert.doesNotMatch(result.build.hint, /voxel\.carve|approve the shell difference/i);
      assert.match(result.blockedCarve, /voxel\.carve needs an aperture ID/);
      assert.equal(result.diff, undefined);
      assert.equal(result.publishedDiff, undefined);
      assert.equal(result.shellReview, undefined);
    }
  });
}

test("an owned shell with shell review off advertises and accepts a named aperture permit", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed();
    const graph = structuredClone(authoredShellGraph({ roles: true }));
    graph.instances.find(node => node.id === "review.interior").config.shellDiff = "off";
    await create(graph, { humanApproval: true });
    await bindHousePalette();
    await step("plan.shell", "execute", { macro: starterMacro(read().size) });
    await approve("plan.shell");
    await buildHouse("build.shell");
    await step("review.shell");
    await approve("review.shell");
    await draftRooms();
    await approve("plan.rooms");
    const build = (await readRun()).run.nodeContract;
    const [permit] = scene().interior.permits;
    const { x, y, z } = permit.boxes[0].min;
    const original = read().blocks.find(block => block.x === x && block.y === y && block.z === z);
    const built = await fullStep(build.nodeId, build.action, { jobs: [{ partId: "stair-opening", guideId: "stair",
      code: `voxel.carve(${JSON.stringify(permit.apertureId)},${x},${y},${z})` }] });
    const candidate = (await persisted()).artifacts[build.nodeId]?.candidate;
    return { build, state: built.run.nodes[build.nodeId], candidate, at: { x, y, z }, original,
      apertureId: permit.apertureId, marker: permit.baseMarker, shellMarker: scene().shellLock.baseMarker };
  });
  assert.equal(result.build.nodeId, "build.interior");
  assert.match(result.build.hint, /voxel\.carve\([^)]*apertureId/i);
  assert.match(result.build.hint, /\bpermit/i);
  assert.doesNotMatch(result.build.hint, unpermittedCarve);
  assert.doesNotMatch(result.build.hint, /approve the shell difference/i);
  assert.equal(result.apertureId, "attic-stairwell");
  assert.equal(result.marker, result.shellMarker);
  assert.ok(result.original);
  assert.equal(result.state.status, "awaiting_review", result.state.error);
  assert.equal(result.candidate.summary.removed, 1);
  assert.equal(result.candidate.shellConflictDiff, undefined);
  assert.deepEqual(result.candidate.changes.map(({ x, y, z }) => ({ x, y, z })), [result.at]);
});
