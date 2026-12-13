import assert from "node:assert/strict";
import { test } from "node:test";
import { plannedWholeGraph, plannedShellGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import { assertAdvanceReason, sandbox } from "./workflow-service-harness.mjs";

const size = { width: 6, height: 5, length: 6 };
const box = { min: { x: 0, y: 0, z: 0 }, max: { x: 5, y: 3, z: 5 } };
const macro = { front: "+z", storeys: [], guides: [{ guideId: "shell", kind: "mass", name: "Shell", boxes: [box] }] };

function feedbackGraph(template, layout, review) {
  const { instances, edges } = (template === "whole_build" ? plannedWholeGraph() : plannedShellGraph());
  return { instances: instances.map(instance => instance.id === layout
    ? { ...instance, config: { ...instance.config, guides: "authored", gate: "human" } } : instance),
  edges: [...edges, { from: review, to: layout, type: "INSPECTION_REPORT" }] };
}

test("a free pending review discovers and reopens the exact authored layout without moving history", async t => {
  const { page } = await sandbox(t);
  const graph = feedbackGraph("whole_build", "plan.plot", "review.finish");
  const result = await page.evaluate(async ({ graph, size, macro }) => {
    await seed(size, false, []);
    await create(graph, { humanApproval: true });
    await fullStep("plan.plot", "execute", { macro });
    await approve("plan.plot");
    await fullStep("build.whole", "execute", { jobs: [{ partId: "shell", guideId: "shell", code: 'voxel.block(0,0,0,"stone")' }] });
    await fullStep("review.finish");
    const before = { scene: scene(), timeline: read().timeline };
    const summary = (await readRun()).run;
    const wrong = await fullStep("review.finish", "rerun", { guideIds: ["room"] })
      .then(() => null, error => error.message);
    await fullStep("review.finish", "rerun", { guideIds: ["shell"], feedback: "Revise the shell guide." });
    const after = { scene: scene(), timeline: read().timeline };
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const row = await libraryStorage().get("workflowRuns", read().projectId);
    const configured = await fullStep("plan.plot", "configure", { graph }, "user").then(() => null, error => error.message);
    return { before, after, summary, wrong, configured, run: row.run, feedback: row.execution.feedback };
  }, { graph, size, macro });
  assert.match(result.summary.nodeContract.rerun.source, /plan.plot.*shell/);
  assert.match(result.wrong, /current guideIds/);
  assert.match(result.configured, /finish the selected layout repair/i);
  assert.equal(result.run.currentInstance, "plan.plot");
  assert.deepEqual(result.run.nodes["plan.plot"].staleGuideIds, ["shell"]);
  assert.equal(result.feedback["plan.plot"], "Revise the shell guide.");
  assert.deepEqual(result.after, result.before);
});

test("automatic layout feedback reopens only the measured guide and applies the repaired draft", async t => {
  const { page } = await sandbox(t);
  const graph = feedbackGraph("whole_build", "plan.plot", "review.finish");
  graph.edges = graph.edges.filter(edge => !(edge.from === "review.finish" && edge.to === "build.whole"));
  graph.instances = graph.instances.map(instance => instance.id === "review.finish"
    ? { ...instance, config: { ...instance.config, inspection: { rules: { floating_clusters: "error" } } } } : instance);
  const result = await page.evaluate(async ({ graph, size, macro }) => {
    await seed(size, false, []);
    await create(graph);
    const before = await fullStep("plan.plot", "execute", { macro });
    await fullStep("build.whole", "execute", { jobs: [{ partId: "beam", guideId: "shell", code: 'voxel.block(0,2,0,"stone")' }] });
    await fullStep("review.finish");
    const blocked = await readRun();
    const position = read().timeline.position;
    macro.guides[0].name = "Repaired shell";
    let unchanged;
    const driven = await driveWorkflow({
      afterStep: ({ action }) => { if (action === "rerun") unchanged = read().timeline.position === position; },
      resolveInput: ({ nodeId, commands }) => {
        const job = { partId: "beam", guideId: "shell", code: 'voxel.box(0,0,0,0,2,0,"stone")' };
        if (nodeId === "plan.plot") return { command: commands[0], input: { macro } };
        if (nodeId === "build.whole") return { command: commands[0], input: { jobs: [job] } };
      },
    });
    const [repair, draft, accepted] = driven.receipts;
    return { before, blocked, driven, repair, unchanged, draft, accepted, scene: scene() };
  }, { graph, size, macro });
  assert.equal(result.before.run.nodes["plan.plot"].status, "succeeded");
  assert.deepEqual(result.blocked.run.reviewRepair, { nodeId: "review.finish", action: "rerun", input: { guideIds: ["shell"] } });
  assert.ok(result.blocked.run.availableCommands.some(command => command.nodeId === "review.finish" && command.action === "rerun"));
  assert.deepEqual(result.repair.run.nodes["plan.plot"].staleGuideIds, ["shell"]);
  assert.equal(result.unchanged, true);
  assertAdvanceReason(result.driven, "completed");
  assert.deepEqual(result.driven.requests, ["plan.plot", "build.whole", "review.finish"]);
  assert.deepEqual(result.driven.writes.map(({ nodeId, action }) => [nodeId, action]), [
    ["review.finish", "rerun"], ["plan.plot", "execute"], ["plan.plot", "approve"],
    ["build.whole", "execute"], ["review.finish", "execute"], ["review.finish", "approve"],
  ]);
  assert.deepEqual(result.driven.writes[0].input, result.blocked.run.reviewRepair.input);
  assert.equal(result.draft.status, "awaiting_review");
  assert.equal(result.accepted.run.nodes["plan.plot"].status, "succeeded");
  assert.equal(result.scene.macro.guides[0].name, "Repaired shell");
});

test("ancestor layout feedback preserves a committed shell and earlier interior generation through retries", async t => {
  const { page } = await sandbox(t);
  const graph = feedbackGraph("shell_then_interior", "plan.shell", "review.interior");
  const result = await page.evaluate(async ({ graph, size, macro, box }) => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const storage = libraryStorage();
    await seed(size, false, []);
    await create(graph, { humanApproval: true });
    await fullStep("plan.shell", "execute", { macro });
    await approve("plan.shell");
    await fullStep("build.shell", "execute", { jobs: [{ partId: "floor", guideId: "shell", code: 'voxel.box(0,0,0,5,0,5,"stone")' }] });
    await fullStep("review.shell");
    const approval = await args("review.shell", "approve");
    const original = await invoke("workflow.step", approval, "user");
    const entry = { x: 2, y: 1, z: 5 };
    await fullStep("plan.rooms", "execute", { interior: { baseMarker: scene().shellLock.baseMarker, entry,
      guides: [{ guideId: "room", kind: "room", name: "Room", boxes: [box] }],
      portals: [{ portalId: "entry", from: "room", to: "outside", position: entry, facing: "+z" }],
      clearances: [], mechanicalAxes: [], permits: [] } });
    await approve("plan.rooms");
    async function inspect(material) {
      await fullStep("build.interior", "execute", { jobs: [{ partId: "shell", guideId: "room", code: 'voxel.block(1,1,1,"' + material + '")' }] });
      await fullStep("review.interior");
    }
    await inspect("oak_planks");
    await approve("review.interior");
    await fullStep("build.interior", "rerun", { partIds: ["shell"] });
    await inspect("bricks");
    const snapshot = async () => ({ row: await storage.get("workflowRuns", read().projectId), scene: scene(), project: read() });
    const before = await snapshot();
    const summary = (await readRun()).run;
    const reject = request => request.then(() => null, error => error.message);
    const ancestor = await reject(step("review.interior", "rerun", { guideIds: ["shell"], feedback: "Change the facade." }));
    const direct = await reject(step("plan.shell", "rerun"));
    const after = await snapshot();
    const replay = await invoke("workflow.step", approval, "user");
    await fullStep("review.interior", "rerun", { partIds: ["shell"], feedback: "Only the bench." });
    const reopened = await snapshot();
    return { ancestor, direct, before, after, summary, reopened, original, replay };
  }, { graph, size, macro, box });
  assert.match(result.ancestor, /committed construction.*partIds.*roll back/);
  assert.match(result.direct, /committed construction/);
  assert.deepEqual(result.after, result.before);
  assert.deepEqual(result.replay, result.original);
  assert.ok(result.summary.nodeContract.rerun.optional.some(field => field.includes("partIds") && field.includes("build.interior")));
  assert.ok(result.summary.nodeContract.rerun.optional.every(field => !field.includes("guideIds")));
  assert.ok(result.summary.availableCommands.some(({ nodeId, action }) => nodeId === "review.interior" && action === "rerun"));
  assert.ok(result.summary.availableCommands.every(({ nodeId, action }) => nodeId !== "plan.shell" || action !== "rerun"));
  assert.deepEqual(result.reopened.row.run.nodes["build.interior"].stalePartIds, ["shell"]);
  assert.equal(result.reopened.row.execution.feedback["build.interior"], "Only the bench.");
  assert.deepEqual(result.reopened.scene, result.before.scene);
  assert.deepEqual(result.reopened.project, result.before.project);
});
