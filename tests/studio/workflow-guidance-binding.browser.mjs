import assert from "node:assert/strict";
import test from "node:test";
import historicalDefinitions from "../../packages/core/src/skills/historical-builtins.json" with { type: "json" };
import builtinHashes from "../../packages/core/test/fixtures/builtin-guidance-hashes.json" with { type: "json" };
import { guidanceDigest } from "../../packages/core/src/skills/guidance.ts";
import { plannedWholeGraph, plannedImportedGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import { openPage, sandbox } from "./workflow-service-harness.mjs";

const graph = plannedWholeGraph();
const plot = graph.instances.find(node => node.typeId === "layout").id;
const build = graph.instances.find(node => node.typeId === "build").id;
const review = graph.instances.find(node => node.typeId === "review").id;

function saveDraft(page, node, additionalInstructions, skills = []) {
  return page.evaluate(async ({ node, additionalInstructions, skills }) => {
    const { readGuidanceState, saveNodeGuidance } = await import("/src/skills/storage.ts");
    const { projectId } = read();
    const { guidanceRevision } = await readGuidanceState(projectId, false);
    await saveNodeGuidance(projectId, node, { additionalInstructions, skills }, guidanceRevision, "user");
  }, { node, additionalInstructions, skills });
}

test("workflow creation freezes builtins for layout and build while leaving base and review empty", async t => {
  const { page } = await sandbox(t);
  const imported = plannedImportedGraph();
  const result = await page.evaluate(async imported => {
    await seed({ width: 5, height: 4, length: 5 }, false, [], [{ x: 0, y: 0, z: 0, state: "minecraft:stone" }]);
    await create(imported);
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { frozenNodeGuidance } = await import("/src/workflowGuidanceBinding.ts");
    const { readGuidanceState } = await import("/src/skills/storage.ts");
    const { projectId } = read(), store = libraryStorage();
    const row = await store.get("workflowRuns", projectId);
    const { runId, runVersion } = row.run;
    const bindings = row.guidanceBindings;
    const receipt = await store.get("workflowReceipts", bindings["plan.rooms"].captureReceiptId);
    const frozen = Object.fromEntries(await Promise.all(imported.instances.map(async ({ id }) =>
      [id, await frozenNodeGuidance(projectId, runId, runVersion, id, bindings[id])])));
    const legacy = await frozenNodeGuidance(projectId, runId, runVersion, "plan.rooms");
    return { bindings, frozen, legacy, receipt: receipt.guidanceCapture, nodes: (await readGuidanceState(projectId, false)).nodes };
  }, imported);
  assert.deepEqual(result.nodes, {});
  assert.deepEqual(result.receipt, result.frozen);
  const skills = id => result.frozen[id].skills.map(skill => skill.skillId);
  assert.deepEqual(skills("plan.rooms"), ["builtin:plan-primitives-guide"]);
  assert.deepEqual(skills("build.interior"), ["builtin:build-primitives-guide"]);
  for (const id of ["plan.rooms", "build.interior"]) {
    const [skill] = result.frozen[id].skills;
    assert.equal(skill.contentHash, builtinHashes.current[skill.skillId]);
  }
  assert.deepEqual(skills("base.shell"), []);
  assert.deepEqual(skills("review.interior"), []);
  assert.deepEqual(result.legacy, { nodeId: "plan.rooms", additionalInstructions: "", skills: [] });
  for (const [id, capture] of Object.entries(result.frozen)) {
    assert.equal(result.bindings[id].guidanceHash, await guidanceDigest(capture));
  }
});

test("a created run keeps its old build Skill after the project is reopened with the new pin", async t => {
  for (const [index, definition] of historicalDefinitions.entries()) {
    if (definition.skillId !== "builtin:build-primitives-guide") continue;
    const { contentHash } = builtinHashes.historicalVersions[index];
    const { page, context } = await sandbox(t);
    const { skillId, name, ...text } = definition;
    const oldPin = { skillId, name, contentHash };
    const currentPin = { skillId, name, contentHash: builtinHashes.current[skillId] };
    await page.evaluate(() => seed({ width: 5, height: 4, length: 5 }, false, []));
    await saveDraft(page, build, "Original build instructions", [oldPin]);
    const created = await page.evaluate(graph => create(graph), graph);
    await saveDraft(page, build, "New build instructions", [currentPin]);
    await page.close();

    const reopened = await openPage(context);
    await reopened.evaluate(() => reload());
    const state = await reopened.evaluate(async build => {
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const { frozenNodeGuidance } = await import("/src/workflowGuidanceBinding.ts");
      const { readGuidanceState } = await import("/src/skills/storage.ts");
      const { projectId } = read();
      const { run, guidanceBindings } = await libraryStorage().get("workflowRuns", projectId);
      const binding = guidanceBindings[build];
      const frozen = await frozenNodeGuidance(projectId, run.runId, run.runVersion, build, binding);
      return { runId: run.runId, binding, frozen, state: await readGuidanceState(projectId, false) };
    }, build);
    assert.equal(state.runId, created.run.runId);
    assert.deepEqual(state.state.nodes[build].skills, [currentPin]);
    assert.equal(state.state.blobs[oldPin.contentHash], undefined);
    assert.deepEqual(state.frozen, { nodeId: build, additionalInstructions: "Original build instructions", skills: [{ ...oldPin, ...text }] });
    assert.equal(state.binding.guidanceHash, await guidanceDigest(state.frozen));
  }
});

test("frozen guidance is private, survives edits and refreshes only the explicit review rerun target", async t => {
  const { context, page } = await sandbox(t);
  const editor = await openPage(context);
  await page.evaluate(() => seed({ width: 5, height: 4, length: 5 }, false, []));
  await editor.evaluate(() => reload());
  const pin = await editor.evaluate(async () => {
    const { saveLibrarySkill } = await import("/src/skills/storage.ts");
    const { skillId, contentHash, name } = await saveLibrarySkill({
      name: "Masonry", description: "Stone details", content: "Private masonry notes."
    }, "user");
    return { skillId, contentHash, name };
  });
  await saveDraft(editor, build, "Original build instructions", [pin]);
  await saveDraft(editor, plot, "Original plot instructions");
  await page.evaluate(graph => create(graph), graph);

  await saveDraft(editor, plot, "Edited plot instructions");
  await saveDraft(editor, build, "First build revision");
  await editor.evaluate(async skillId => (await import("/src/skills/storage.ts")).deleteLibrarySkill(skillId, "user"), pin.skillId);

  const result = await page.evaluate(async ({ graph, plot, build, review }) => {
    const { frozenNodeGuidance } = await import("/src/workflowGuidanceBinding.ts");
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { projectIdbTransaction } = await import("/src/projectIdb.ts");
    const { readGuidanceState, saveNodeGuidance } = await import("/src/skills/storage.ts");
    const { workflowDigest } = await import("/src/workflowRunState.ts");
    const store = libraryStorage(), { projectId } = read();
    const stored = () => store.get("workflowRuns", projectId);
    const provider = () => invoke("workflow.get", {}, "provider");
    const before = await stored();
    const createReplay = await create(graph);
    const repeated = await stored();
    const initial = await provider(), user = await invoke("workflow.get", {}, "user"), mcp = await readRun();
    await step(plot);
    const approval = await args(plot, "approve");
    await invoke("workflow.step", approval, "user");
    const execution = await args(build, "execute", { jobs: [{ partId: "beam", code: 'voxel.block(2,0,2,"stone")' }] });
    await invoke("workflow.step", execution);
    await step(review);
    const pending = await provider();
    const restart = await args(review, "rerun");
    const rerun = await invoke("workflow.step", restart, "user");
    const after = await stored();
    const { guidanceRevision } = await readGuidanceState(projectId, false);
    await saveNodeGuidance(projectId, build, { additionalInstructions: "Second build revision", skills: [] }, guidanceRevision, "user");
    const replay = await invoke("workflow.step", restart, "user");
    const current = await provider();
    const { runId, runVersion } = after.run;
    const original = await frozenNodeGuidance(projectId, runId, runVersion, build, before.guidanceBindings[build]);
    const refreshed = await frozenNodeGuidance(projectId, runId, runVersion, build, current.guidanceBinding);
    const receiptFor = async (opId, phase) => store.get("workflowReceipts",
      JSON.stringify([projectId, `workflow-${phase}:` + await workflowDigest(opId)]));
    await projectIdbTransaction(["workflowRuns"], "readwrite", (work, done) => {
      const write = work.transaction.objectStore("workflowRuns").put({ ...after, guidanceBindings: { ...after.guidanceBindings, [build]: null } });
      work.after([write], () => done());
    });
    const corrupted = await provider();
    const rejected = await frozenNodeGuidance(projectId, runId, runVersion, build, corrupted.guidanceBinding).then(() => false, () => true);
    return { before, repeated, createReplay, initial, user, mcp, pending, rerun, replay, current, after, original, refreshed,
      started: await receiptFor(execution.opId, "start"), approval: await receiptFor(approval.opId, "final"),
      capture: await receiptFor(restart.opId, "final"), corrupted: corrupted.guidanceBinding, rejected };
  }, { graph, plot, build, review });

  const { before, after } = result;
  assert.deepEqual(result.repeated, before);
  assert.equal(result.createReplay.run.runId, before.run.runId);
  assert.deepEqual(Object.keys(before.guidanceBindings).sort(), [plot, build, review].sort());
  assert.equal(new Set(Object.values(before.guidanceBindings).map(binding => binding.captureReceiptId)).size, 1);
  assert.deepEqual(result.initial.guidanceBinding, before.guidanceBindings[plot]);
  assert.deepEqual(result.pending.guidanceBinding, before.guidanceBindings[review]);
  for (const response of [result.user, result.mcp]) assert.equal(Object.hasOwn(response, "guidanceBinding"), false);
  for (const response of [result.initial, result.user, result.mcp, result.pending, result.current, result.rerun]) {
    assert.doesNotMatch(JSON.stringify(response), /Private masonry notes|Original .* instructions|build revision|guidanceCapture|guidanceBindings/);
  }
  assert.deepEqual(result.started.guidanceBindings, { [build]: before.guidanceBindings[build] });
  assert.equal(Object.hasOwn(result.started, "guidanceCapture"), false);
  assert.deepEqual(result.approval.guidanceBindings, { [plot]: before.guidanceBindings[plot] });
  assert.equal(Object.hasOwn(result.approval, "guidanceCapture"), false);
  assert.equal(result.current.run.currentInstance, build);
  assert.deepEqual(result.current.guidanceBinding, after.guidanceBindings[build]);
  assert.deepEqual(Object.keys(result.capture.guidanceCapture), [build]);
  assert.deepEqual(result.capture.guidanceBindings, { [build]: after.guidanceBindings[build] });
  for (const id of [plot, review]) assert.deepEqual(before.guidanceBindings[id], after.guidanceBindings[id]);
  assert.deepEqual(result.rerun, result.replay);
  assert.equal(result.original.additionalInstructions, "Original build instructions");
  assert.equal(result.original.skills[0].content, "Private masonry notes.");
  assert.equal(result.refreshed.additionalInstructions, "First build revision");
  assert.deepEqual(result.refreshed.skills, []);
  assert.equal(result.corrupted, null);
  assert.equal(result.rejected, true);
});

test("selected-guide rerun freezes the layout that receives feedback", async t => {
  const { page } = await sandbox(t);
  const authored = {
    instances: graph.instances.map(node => node.id === plot ? { ...node, config: { ...node.config, guides: "authored" } } : node),
    edges: [...graph.edges, { from: review, to: plot, type: "INSPECTION_REPORT" }],
  };
  await page.evaluate(async ({ authored, plot, build, review }) => {
    await seed({ width: 6, height: 5, length: 6 }, false, []);
    await create(authored, { humanApproval: true });
    const bounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 5, y: 3, z: 5 } };
    await step(plot, "execute", { macro: { front: "+z", storeys: [],
      guides: [{ guideId: "shell", name: "Shell", kind: "mass", boxes: [bounds] }] } });
    await approve(plot);
    await step(build, "execute", { jobs: [{ partId: "shell", guideId: "shell", code: 'voxel.block(0,0,0,"stone")' }] });
    await step(review);
  }, { authored, plot, build, review });
  await saveDraft(page, plot, "Revised layout instruction");
  await saveDraft(page, review, "Revised review instruction");
  const result = await page.evaluate(async ({ plot, review }) => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { frozenNodeGuidance } = await import("/src/workflowGuidanceBinding.ts");
    const { projectId } = read(), store = libraryStorage();
    const row = () => store.get("workflowRuns", projectId);
    const before = await row();
    const rejected = await step(review, "rerun", { guideIds: ["unknown"] }).then(() => false, () => true);
    const afterRejection = await row();
    await step(review, "rerun", { guideIds: ["shell"] });
    const after = await row();
    const { runId, runVersion } = after.run;
    const binding = after.guidanceBindings[plot];
    return { before, afterRejection, after, rejected, frozen: await frozenNodeGuidance(projectId, runId, runVersion, plot, binding),
      receipt: await store.get("workflowReceipts", binding.captureReceiptId) };
  }, { plot, review });
  assert.equal(result.rejected, true);
  assert.deepEqual(result.afterRejection, result.before);
  assert.deepEqual(Object.keys(result.receipt.guidanceCapture), [plot]);
  assert.equal(result.frozen.additionalInstructions, "Revised layout instruction");
  for (const id of [build, review]) assert.deepEqual(result.after.guidanceBindings[id], result.before.guidanceBindings[id]);
});

test("concurrent creation captures once, and removed instance IDs get a new binding when reinserted", async t => {
  const { context, page } = await sandbox(t);
  const other = await openPage(context);
  await page.evaluate(() => seed({ width: 5, height: 4, length: 5 }, false, []));
  await other.evaluate(() => reload());
  const customId = "constructor";
  const expanded = { ...graph, instances: [...graph.instances, { id: customId, typeId: "brief", config: {} }] };
  const created = await Promise.all([page, other].map(tab => tab.evaluate(graph => create(graph), graph)));
  assert.equal(created[0].run.runId, created[1].run.runId);

  await saveDraft(page, customId, "First draft for added node");
  const first = await page.evaluate(async ({ plot, expanded }) => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const store = libraryStorage(), { projectId } = read();
    const before = await store.get("workflowRuns", projectId);
    const { openProjectDatabase } = await import("/src/projectIdb.ts");
    const db = await openProjectDatabase();
    const count = await new Promise((resolve, reject) => {
      const request = db.transaction("workflowReceipts").objectStore("workflowReceipts").count();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const request = await args(plot, "configure", { graph: expanded });
    const added = await invoke("workflow.step", request, "user");
    return { count, before, request, added, after: await store.get("workflowRuns", projectId) };
  }, { plot, expanded });
  assert.equal(first.count, 1);
  assert.equal(first.added.run.nodes[customId].attempt, 0);
  const firstBinding = first.after.guidanceBindings[customId];
  assert.ok(firstBinding.captureReceiptId);

  await saveDraft(other, customId, "Second draft for added node");
  const state = await other.evaluate(async ({ plot, graph, expanded, customId, first }) => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { frozenNodeGuidance } = await import("/src/workflowGuidanceBinding.ts");
    const store = libraryStorage(), { projectId } = read();
    const stored = () => store.get("workflowRuns", projectId);
    await step(plot, "configure", { graph }, "user");
    const removed = await stored();
    const replay = await invoke("workflow.step", first.request, "user");
    await step(plot, "configure", { graph: expanded }, "user");
    const added = await stored();
    const { runId, runVersion } = added.run;
    const binding = added.guidanceBindings[customId];
    const frozen = (...args) => frozenNodeGuidance(projectId, runId, runVersion, ...args);
    const denied = promise => promise.then(() => false, () => true);
    const original = await frozen(customId, first.after.guidanceBindings[customId]);
    const current = await frozen(customId, binding);
    const invalid = await Promise.all([
      denied(frozen(customId, null)), denied(frozen(customId, {})),
      denied(frozen(customId, { ...binding, guidanceHash: "0".repeat(64) })),
      denied(frozen(plot, binding)), denied(frozenNodeGuidance("other", runId, runVersion, customId, binding)),
      denied(frozenNodeGuidance(projectId, "other", runVersion, customId, binding)),
      denied(frozenNodeGuidance(projectId, runId, runVersion - 1, customId, binding)),
    ]);
    return { removed, replay, added, original, current, invalid };
  }, { plot, graph, expanded, customId, first });
  assert.equal(Object.hasOwn(state.removed.guidanceBindings, customId), false);
  assert.deepEqual(state.replay, JSON.parse(JSON.stringify(first.added)));
  assert.notEqual(state.added.guidanceBindings[customId].captureReceiptId, firstBinding.captureReceiptId);
  assert.deepEqual(state.added.guidanceBindings[plot], first.before.guidanceBindings[plot]);
  assert.equal(state.original.additionalInstructions, "First draft for added node");
  assert.equal(state.current.additionalInstructions, "Second draft for added node");
  assert.ok(state.invalid.every(Boolean));
});
