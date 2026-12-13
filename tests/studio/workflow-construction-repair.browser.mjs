import assert from "node:assert/strict";
import { test } from "node:test";
import { sandbox } from "./workflow-service-harness.mjs";

test("expired construction drafts require a full rerun while approved parts survive partial repairs", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const { executeConstruction } = await import("/src/workflowExecution.ts");
    const { loadProject } = await import("/src/storage.ts");
    const { workflowMarker } = await import("/src/workflowExecutionStorage.ts");
    const rejected = request => request.then(result => result.error?.message, error => error.message);
    const job = (partId, x, state) => ({ partId, code: `voxel.block(${x},0,1,${JSON.stringify(state)})` });
    const a = job("a", 1, "stone"), b = job("b", 2, "bricks"), repairedA = job("a", 1, "oak_planks");
    const gold = { x: 5, y: 0, z: 5, state: "minecraft:gold_block" };
    const diamond = { x: 4, y: 0, z: 4, state: "minecraft:diamond_block" };
    const build = jobs => step("build.whole", "execute", { jobs });
    const repair = () => step("build.whole", "rerun", { partIds: ["a"] });
    const snapshot = async () => ({ run: await persisted(), blocks: read().blocks, ownership: scene().ownership });
    const accept = async () => { await step("review.finish"); await approve("review.finish"); };

    await seed({ width: 6, height: 6, length: 6 }, false, []);
    await create(plannedWholeGraph(), { humanApproval: true });
    await step("plan.plot");
    await approve("plan.plot");
    await step("build.whole", "configure", { maxRetries: 6 }, "user");
    await build([a, b]);
    await step("review.finish", "configure", { maxRetries: 6 }, "user");
    await step("review.finish");
    const beforeCatalogChange = await snapshot();
    const wrongPart = await step("build.whole", "rerun", { partIds: ["absent"] }, "mcp");
    const afterWrongPart = await snapshot();
    scope.blockCatalog = { "local:beam": { states: {} } };
    const obsoleteCatalog = await rejected(repair());
    const afterCatalogRejection = await snapshot();
    delete scope.blockCatalog;
    await edit([gold]);
    const pending = await snapshot();
    const staleRerun = await rejected(repair());
    const afterRejection = await snapshot();

    // A previously admitted partial rerun can still reach the executor after an upgrade.
    const oldRun = structuredClone(pending.run);
    const live = SceneHistory.fromSnapshot((await loadProject(read().projectId)).snapshot);
    oldRun.baseMarker = workflowMarker(live);
    oldRun.nodes["build.whole"].stalePartIds = ["a"];
    const staleExecute = await rejected(executeConstruction("build.whole", { jobs: [repairedA] }, oldRun,
      read(), live.workflowState(), live.blocks()));

    await step("build.whole", "rerun");
    await build([a, b]);
    await accept();
    const committed = await snapshot();
    await edit([diamond]);
    await repair();
    await build([repairedA]);
    await accept();
    const repaired = await snapshot();

    await step("build.whole", "rerun");
    await build([repairedA, job("b", 2, "sandstone")].map(part => ({ ...part, replacePart: true })));
    await step("review.finish");
    await edit();
    const newerDraft = await snapshot();
    const newerRerun = await rejected(repair());
    return { beforeCatalogChange, wrongPart, afterWrongPart, obsoleteCatalog, afterCatalogRejection, pending, staleRerun, staleExecute, afterRejection,
      committed, repaired, newerDraft, newerRerun,
      afterNewerRejection: await snapshot() };
  });
  assert.deepEqual(result.wrongPart.error.details, { reason: "invalid_part", path: "input.partIds", nodeId: "build.whole", partId: "absent" });
  assert.equal(result.wrongPart.error.recovery.next, "correct_input");
  assert.equal(result.wrongPart.run.runVersion, result.beforeCatalogChange.run.runVersion);
  assert.deepEqual(result.afterWrongPart, result.beforeCatalogChange);
  assert.match(result.obsoleteCatalog, /draft material catalog has changed.*Rebuild all parts/);
  assert.deepEqual(result.afterCatalogRejection, result.beforeCatalogChange);
  for (const error of [result.staleRerun, result.staleExecute, result.newerRerun]) {
    assert.match(error, /expired.*without partIds.*rebuild all parts/i);
  }
  assert.deepEqual(result.afterRejection, result.pending);
  assert.deepEqual(result.afterNewerRejection, result.newerDraft);
  assert.equal(result.newerDraft.run.artifacts["build.whole"].candidate.changes.some(block => block.state === "minecraft:sandstone"), true);
  const committedStates = result.committed.blocks.map(block => block.state).sort();
  assert.deepEqual(committedStates, ["minecraft:bricks", "minecraft:gold_block", "minecraft:stone"]);
  const repairedStates = result.repaired.blocks.map(block => block.state).sort();
  assert.deepEqual(repairedStates, ["minecraft:bricks", "minecraft:diamond_block", "minecraft:gold_block", "minecraft:oak_planks"]);
  const [a, b] = result.repaired.ownership;
  assert.equal(a.partId, "a");
  assert.deepEqual(a.spans.map(({ start, length, state }) => ({ start, length, state })),
    [{ start: { x: 1, y: 0, z: 1 }, length: 1, state: "minecraft:oak_planks" }]);
  assert.equal(b.partId, "b");
  assert.deepEqual(b, result.committed.ownership.find(part => part.partId === "b"));
});

for (const compact of [false, true]) {
  test(`${compact ? "compact" : "full"} get publishes an executable example for the selected authored guide`, async t => {
    const { page } = await sandbox(t);
    const result = await page.evaluate(async compact => {
      await seed({ width: 10, height: 6, length: 6 }, false, []);
      const graph = structuredClone(authoredShellGraph({ interior: false }));
      graph.instances.find(node => node.id === "build.shell").config.partPrefix = "facade-";
      await create(graph, { humanApproval: true });
      const guide = (guideId, x) => ({ guideId, kind: "mass", name: guideId,
        boxes: [{ min: { x, y: 0, z: 1 }, max: { x: x + 2, y: 3, z: 3 } }] });
      await step("plan.shell", "execute", { macro: { front: "+z", storeys: [], guides: [guide("west", 1), guide("east", 6)] } });
      await approve("plan.shell");
      const job = (guideId, state) => ({ partId: guideId + "-wall", guideId,
        code: `voxel.scope(${JSON.stringify(guideId)}, () => voxel.block(0,0,0,${JSON.stringify(state)}))` });
      await step("build.shell", "execute", { jobs: [job("west", "bricks"), job("east", "oak_planks")] });
      await step("review.shell");
      await step("review.shell", "rerun", { partIds: ["facade-east-wall"] });

      const raw = await invoke("workflow.get", { compact });
      const { revision, contextRevision, run } = raw;
      const input = run.nodeContract.exampleInput;
      const repaired = await invoke("workflow.step", { expectedProjectId: read().projectId, expectedRevision: revision,
        expectedContextRevision: contextRevision, runId: run.runId, expectedRunVersion: run.runVersion,
        opId: crypto.randomUUID(), nodeId: "build.shell", action: "execute", input, compact });
      if (repaired.run?.currentInstance !== "review.shell") throw Error(JSON.stringify(repaired));
      const repairedRun = await persisted();
      await step("review.shell");
      await approve("review.shell");
      return { input, candidate: repairedRun.artifacts["build.shell"].candidate, blocks: read().blocks,
        ownership: scene().ownership, protocolCandidate: raw.protocol?.candidate };
    }, compact);
    assert.deepEqual(result.input.jobs.map(({ partId, guideId }) => ({ partId, guideId })), [{ partId: "east-wall", guideId: "east" }]);
    assert.equal(result.protocolCandidate, compact ? undefined : null);
    assert.deepEqual(result.candidate.affectedPartIds, ["facade-east-wall", "facade-west-wall"]);
    const expected = [{ x: 1, y: 0, z: 1, state: "minecraft:bricks" }, { x: 6, y: 0, z: 1, state: "minecraft:stone" }];
    assert.deepEqual(result.blocks, expected);
    assert.deepEqual(result.ownership.map(({ partId, guideId, spans }) => ({ partId, guideId,
      cells: spans.map(({ start, state, length }) => ({ ...start, state, length })) })), [
      { partId: "facade-east-wall", guideId: "east", cells: [{ ...expected[1], length: 1 }] },
      { partId: "facade-west-wall", guideId: "west", cells: [{ ...expected[0], length: 1 }] },
    ]);
  });
}

test("QuickJS ownership and compiler failures retain only source diagnostics through the worker and replay", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed({ width: 6, height: 6, length: 6 }, false, []);
    const from = await create({ template: "whole_build" });
    const submit = (reply, opId, action, input) => {
      const { projectId, revision, contextRevision } = reply.guards;
      return invoke("workflow.step", { expectedProjectId: projectId, expectedRevision: revision, expectedContextRevision: contextRevision,
        runId: reply.run.runId, expectedRunVersion: reply.run.runVersion, nodeId: "build.whole", opId, action, input, compact: true });
    };
    const snapshot = () => ({ blocks: read().blocks, revision: read().revision, cursor: read().timeline.position, scene: scene() });
    const before = snapshot();
    const jobs = [
      { partId: "wall", code: 'voxel.block(1,0,1,"stone")' },
      { partId: "intruder", code: 'try { voxel.block(1,0,1,"bricks") } catch {}' },
    ];
    const conflict = await submit(from, "protected", "execute", { jobs });
    const afterConflict = snapshot();
    const retry = await submit(conflict, "retry-conflict", "rerun", {});
    const forged = 'throw Object.assign(new Error("authored rejection"), {details:{partId:"other",position:{x:8,y:9,z:10}}})';
    const invalid = await submit(retry, "compile-error", "execute", { jobs: [{ partId: "wall", code: forged }] });
    const afterInvalid = snapshot();
    const replay = await submit(from, "protected", "execute", { jobs });
    const corrected = await submit(invalid, "retry-compiler", "rerun", {});
    const repaired = await submit(corrected, "corrected", "execute", { jobs: jobs.slice(0, 1) });
    return { from, conflict, invalid, repaired, replay, before, afterConflict, afterInvalid };
  });
  assert.equal(result.conflict.status, "failed");
  assert.equal(result.conflict.run.runVersion, result.from.run.runVersion + 2);
  assert.deepEqual(result.conflict.inputError.details, { reason: "ownership_conflict", stage: "program",
    nodeId: "build.whole", partId: "intruder", position: { x: 1, y: 0, z: 1 } });
  assert.match(result.conflict.inputError.message, /Equal-priority ownership conflict at \(1,0,1\)/u);
  assert.equal(result.conflict.inputError.recovery.next, "rerun_then_execute");
  assert.deepEqual(result.afterConflict, result.before);
  assert.deepEqual(result.replay, result.conflict);
  assert.deepEqual(result.invalid.inputError.details, { reason: "compile_failed", stage: "program", nodeId: "build.whole", partId: "wall" });
  assert.match(result.invalid.inputError.message, /authored rejection/);
  assert.deepEqual(result.afterInvalid, result.before);
  assert.equal(result.repaired.run.currentInstance, "review.finish");
  assert.ok(result.repaired.run.candidateId);
});
