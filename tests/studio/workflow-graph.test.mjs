import { createTemplateGraph } from "../../packages/core/src/workflowTemplates.ts";
import { plannedWholeGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import { workflowBuildScope, workflowUsesFreePlot, mergeWorkflowBuildGuides } from "../../apps/studio/src/workflowBuildScope.ts";
import { workflowUsesPlot } from "../../packages/core/src/workflowGraph.ts";
import { workflowBoardOverlays } from "../../apps/studio/src/workflowBoardModel.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { newWorkflowRun, planReplicationLayout, reduceWorkflowRun } from "../../apps/studio/src/workflowRunState.ts";
import { authoredShellGraph } from "./workflow-semantic-fixtures.mjs";
import { size, workflowFixture } from "../../packages/core/test/workflow-fixture.ts";

function step(row, nodeId, action, args = {}, context = {}) {
  return reduceWorkflowRun(row, { nodeId, action, opId: "op", expectedRunVersion: row.run.runVersion, ...args },
    { projectGeneration: 1, ...context });
}

const semanticRun = () => newWorkflowRun("project", "initial", "standard", 1, { graph: authoredShellGraph(), humanApproval: true });
function semanticStep(row, id, action, args, context) {
  const approvedMacro = row.run.artifacts["plan.shell"]?.macro;
  return step(row, id, action, args, {
    repairAuthority: { scene: { macro: approvedMacro, guides: approvedMacro?.guides ?? [], ownership: [] },
      cursor: 0, generation: 1, marker: row.run.baseMarker }, ...context,
  });
}
async function submitSemantic(row, artifact) {
  return semanticStep(await semanticStep(row, artifact.nodeId, "start"), artifact.nodeId, "submit", { artifact });
}

test("free draft expansion requires a human and exact checked bounds in an atomic scene write", async () => {
  let row = semanticRun();
  row = await semanticStep(row, "plan.shell", "configure", { config: { breakpoint: false } });
  row = await semanticStep(row, "plan.shell", "start");
  const projectSize = { width: 4, height: 4, length: 4 };
  const artifact = { nodeId: "plan.shell", ...planReplicationLayout(workflowFixture().macro, projectSize) };
  await assert.rejects(semanticStep(row, "plan.shell", "submit", { artifact }, { sceneMarker: "premature" }), /draft/);
  row = await semanticStep(row, "plan.shell", "submit", { artifact });
  assert.equal(row.run.nodes["plan.shell"].status, "awaiting_review");
  assert.equal(row.run.baseMarker, "initial");
  await assert.rejects(semanticStep(row, "build.shell", "start"), /approved plan.shell/);
  await assert.rejects(semanticStep(row, "plan.shell", "approve", { artifact: { nodeId: "plan.shell", macro: artifact.macro } }), /retain the checked layout/);
  const context = { sceneMarker: "expanded", projectSize, layoutApproval: { size: artifact.requiredBounds, confirmExpansion: true }, caller: "user" };
  await assert.rejects(semanticStep(row, "plan.shell", "approve", {}, { ...context, caller: "mcp" }), /Studio user/);
  await assert.rejects(semanticStep(row, "plan.shell", "approve", {}, { ...context, sceneMarker: undefined }), /atomic scene write/);
  await assert.rejects(semanticStep(row, "plan.shell", "approve", {}, { ...context, layoutApproval: { ...context.layoutApproval, confirmExpansion: false } }),
    /required expansion/);
  await assert.rejects(semanticStep(row, "plan.shell", "approve", {}, { ...context, layoutApproval: { ...context.layoutApproval, size } }), /expansion/);
  const complete = await semanticStep(row, "plan.shell", "approve", {}, context);
  assert.equal(complete.run.currentInstance, "build.shell");
  assert.equal(complete.run.baseMarker, "expanded");
  assert.deepEqual(complete.run.artifacts["plan.shell"], artifact);
});

test("free review.shell reruns selected layout guides only through an actual inspection feedback edge", async () => {
  let row = semanticRun();
  const { macro: original } = workflowFixture();
  row = await submitSemantic(row, { nodeId: "plan.shell", macro: original });
  row = await semanticStep(row, "plan.shell", "approve");
  const candidate = { candidateId: "candidate", projectId: "project", baseMarker: row.run.baseMarker, baseGeneration: 1,
    nodeId: "build.shell", engine: "scoped_v2", changes: [], ownership: [], affectedPartIds: [],
    summary: { added: 0, removed: 0, replaced: 0 } };
  row = await submitSemantic(row, { nodeId: "build.shell", candidate });
  row = await submitSemantic(row, { nodeId: "review.shell", report: { nodeId: "review.shell", candidateId: candidate.candidateId,
    issues: [], counts: {}, views: [], coverage: { complete: true, visited: 1 } } });
  await assert.rejects(semanticStep(row, "review.shell", "rerun", { guideIds: ["front"] }), /Connect the review.shell → plan.shell/);
  row = await semanticStep(row, "review.shell", "configure", { graph: authoredShellGraph({ layoutFeedback: true }) });
  await assert.rejects(semanticStep(row, "review.shell", "rerun", { guideIds: ["missing"] }), /current guideIds/);
  const reopened = await semanticStep(row, "review.shell", "rerun", { guideIds: ["front"] });
  assert.equal(reopened.run.currentInstance, "plan.shell");
  assert.deepEqual(reopened.run.nodes["plan.shell"].staleGuideIds, ["front"]);
  assert.equal(reopened.run.nodes["build.shell"].status, "stale");
  assert.equal(reopened.run.nodes["review.shell"].status, "stale");
  const started = await semanticStep(reopened, "plan.shell", "start");
  const after = structuredClone(original);
  after.guides[0].name = "Unselected edit";
  await assert.rejects(semanticStep(started, "plan.shell", "submit", { artifact: { nodeId: "plan.shell", ...planReplicationLayout(after, size) } }),
    /only edit the selected guides/);
  after.guides[0].name = original.guides[0].name;
  after.guides[1].name = "Refined front";
  const repaired = await semanticStep(started, "plan.shell", "submit", { artifact: { nodeId: "plan.shell", ...planReplicationLayout(after, size) } });
  assert.equal(repaired.run.nodes["plan.shell"].status, "awaiting_review");
  const committed = await semanticStep(repaired, "plan.shell", "approve", {}, { caller: "user", projectSize: size, sceneMarker: "repaired-layout",
    layoutApproval: { size, confirmExpansion: false } });
  assert.equal(committed.run.currentInstance, "build.shell");
  assert.equal(committed.run.nodes["plan.shell"].staleGuideIds, undefined);
});

test("editing a preconstruction plan.rooms draft removes deleted published guides from the 3D overlay", () => {
  const guide = guideId => ({ guideId, name: guideId, boxes: [] });
  const macro = guide("house"), old = guide("old-room"), edited = guide("new-room");
  const scene = { guides: [macro, old], interiorPlan: { guides: [old], permits: [] } };
  const items = workflowBoardOverlays(scene, { nodeId: "plan.rooms", interior: { guides: [edited], permits: [] } });
  assert.deepEqual(items.map(({ id, kind }) => [id, kind]), [["guide:house", "guide"], ["guide:new-room", "pending"]]);
});

test("compiled optional guides fail closed when wired and produce a full plot when absent", () => {
  const context = { size, projectBounds: {
    min: { x: 0, y: 0, z: 0 }, max: { x: size.width - 1, y: size.height - 1, z: size.length - 1 },
  } };
  const scene = { guides: [], ownership: [] };
  const implicit = createTemplateGraph("whole_build");
  assert.equal(workflowUsesFreePlot(implicit), true);
  assert.equal(workflowUsesPlot(implicit), false);
  const built = workflowBuildScope(newWorkflowRun("plot", "base", "standard", 1, { graph: implicit }).run, "build.whole", scene, context);
  assert.equal(built.defaultGuideId, "plot");
  assert.deepEqual(built.guides[0].boxes, [context.projectBounds]);
  assert.deepEqual(scene, { guides: [], ownership: [] });
  const wired = newWorkflowRun("plot", "base", "standard", 1, { graph: plannedWholeGraph() }).run;
  wired.artifacts["plan.plot"] = { nodeId: "plan.plot", macro: built.implicitMacro };
  const planned = built.scene;
  assert.throws(() => workflowBuildScope(wired, "build.whole", planned, context), /current, approved plan.plot guides/);
  wired.nodes["plan.plot"].status = "succeeded";
  wired.nodes["plan.plot"].enabled = false;
  assert.throws(() => workflowBuildScope(wired, "build.whole", planned, context), /current, approved plan.plot guides/);
  wired.nodes["plan.plot"].enabled = true;
  assert.equal(workflowBuildScope(wired, "build.whole", planned, context).implicit, false);
  // An implicit plot can coexist with an authored plan used later in the same graph.
  const wing = { ...built.guides[0], guideId: "wing", name: "Existing guide" };
  const macro = { ...built.implicitMacro, front: "-x", guides: [wing] };
  const earlier = { ...scene, guides: [wing], macro };
  const fromEarlier = workflowBuildScope(newWorkflowRun("plot", "base", "standard", 1, { graph: implicit }).run,
    "build.whole", earlier, context);
  const merged = mergeWorkflowBuildGuides(earlier, fromEarlier, []);
  assert.deepEqual(merged.macro, { ...macro, guides: [wing, built.guides[0]] });
  const authored = structuredClone(plannedWholeGraph());
  authored.instances[0].config.guides = "authored";
  const explicit = newWorkflowRun("plot", "base", "standard", 1, { graph: authored }).run;
  explicit.nodes["plan.plot"].status = "succeeded";
  explicit.artifacts["plan.plot"] = { nodeId: "plan.plot", macro };
  assert.deepEqual(workflowBuildScope(explicit, "build.whole", merged, context).guides, [wing]);
  const wrongSelector = structuredClone(implicit);
  wrongSelector.instances[0].config.guideSelector = ["missing"];
  const wrong = newWorkflowRun("plot", "base", "standard", 1, { graph: wrongSelector }).run;
  assert.throws(() => workflowBuildScope(wrong, "build.whole", scene, context), /guideSelector/);
});

test("a default room includes buried shell geometry, clips to the write box and avoids occupied guide IDs", () => {
  const point = (x, y, z) => ({ x, y, z });
  const box = (min, max) => ({ min, max });
  const shell = { source: "shell_lock", marker: "accepted" };
  const constructionBounds = box(point(3, 1, 3), point(5, 3, 5));
  const context = { size, projectBounds: box(point(0, 0, 0), point(31, 31, 31)), writeRange: constructionBounds };
  const existing = { guideId: "room", kind: "room", name: "Prior room", boxes: [constructionBounds] };
  const scene = { guides: [existing], shellLock: { baseMarker: shell.marker, partIds: ["exterior"] }, ownership: [
    { partId: "exterior", guideId: "shell", spans: [{ start: point(6, 4, 6), length: 2, state: "minecraft:stone", under: [] }] },
    { partId: "cover", guideId: existing.guideId, spans: [
      { start: point(2, 0, 2), length: 2, state: "minecraft:air", under: [{ partId: "exterior", state: "minecraft:stone" }] },
    ] },
  ] };
  const run = newWorkflowRun("inside", "base", "standard", 1, { graph: createTemplateGraph("shell_then_interior") }).run;
  const scope = workflowBuildScope(run, "build.interior", scene, context, shell);
  assert.throws(() => workflowBuildScope(run, "build.interior", { ...scene, ownership: [] }, context, shell), /nonempty shell geometry/);
  assert.equal(scope.defaultGuideId, "room-2");
  assert.deepEqual(scope.guides[0].boxes, [constructionBounds]);
  assert.deepEqual(scope.scene.interior.permits, []);
  assert.deepEqual(scope.scene.interior.portals, []);
  assert.deepEqual(mergeWorkflowBuildGuides(scene, scope, scene.ownership), scene);
  const parts = [...scene.ownership, { partId: "new", guideId: "room-2", spans: [] }];
  const committed = mergeWorkflowBuildGuides(scene, scope, parts);
  assert.deepEqual(committed.guides.map(guide => guide.guideId), ["room", "room-2"]);
  assert.equal(committed.interior, undefined);
  assert.deepEqual(committed.shellLock, scene.shellLock);
});
