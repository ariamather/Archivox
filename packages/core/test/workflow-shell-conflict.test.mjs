import assert from "node:assert/strict";
import test from "node:test";
import { projectRunToProtocol, shellDiffApproved, createTemplateGraph, compileWorkflowGraph,
  validateInteriorLayoutSpec, validateWorkflowSceneState } from "../src/index.ts";
import { workflowCommandActions, workflowModuleRegistry } from "../src/workflowModules/index.ts";
import { size, workflowFixture } from "./workflow-fixture.ts";
import { plannedImportedGraph } from "./fixtures/workflow-graphs.ts";

test("imported fitout uses its declared base, real room geometry and its own baseline marker", () => {
  const graph = plannedImportedGraph();
  assert.deepEqual(compileWorkflowGraph(graph).interiorBasis["plan.rooms"], { basis: "imported", producerId: "base.shell" });
  const disconnected = { ...graph, edges: graph.edges.filter(edge => edge.to !== "plan.rooms") };
  assert.throws(() => compileWorkflowGraph(disconnected), /SHELL_LOCK: required input is disconnected/);
  const { planned, interior, macro } = workflowFixture();
  const marker = "macro:" + "a".repeat(64), layout = { ...interior, baseMarker: marker, permits: [] };
  const context = { macro, size, ownership: [], macroMarker: marker };
  assert.deepEqual(validateInteriorLayoutSpec(layout, context), layout);
  const scene = { ...planned, shellLock: undefined, ownership: [], interior: undefined, interiorPlan: layout };
  assert.deepEqual(validateWorkflowSceneState(scene, size).interiorPlan, layout);
  assert.throws(() => validateInteriorLayoutSpec(layout, { ...context, macroMarker: "other" }), /approved macro/);
  assert.throws(() => validateInteriorLayoutSpec({ ...layout, permits: interior.permits }, context), /apertures/);
  assert.throws(() => validateWorkflowSceneState({ ...scene, importedShellMarker: marker }, size), /unknown field/);
});

test("Interior review shell decisions require a human and the four exact identity fields", () => {
  const capabilities = template => {
    const graph = createTemplateGraph(template);
    const review = graph.instances.find(node => node.typeId === "review");
    return workflowModuleRegistry.review.commands(review.config);
  };
  const interior = capabilities("imported_fitout"), exterior = capabilities("shell_then_interior");
  for (const op of ["approveShellDiff", "rejectShellDiff"]) {
    assert.equal(workflowCommandActions[op], "configure");
    assert.ok(interior.commands.includes(op));
    assert.ok(interior.humanCommands.includes(op));
    assert.ok(!exterior.commands.includes(op));
  }
  const binding = { candidateId: "c", baseMarker: "marker", baseGeneration: 9, diffDigest: "a".repeat(64) };
  const diff = { ...binding, cells: [], clusters: [], shellSource: "imported_shell" };
  const approval = { ...binding, opId: "signed" };
  assert.equal(shellDiffApproved(diff, approval), true);
  for (const key of Object.keys(binding)) assert.equal(shellDiffApproved(diff, { ...approval, [key]: "changed" }), false);
  assert.equal(shellDiffApproved(diff, { ...approval, opId: "" }), false);
  assert.equal(shellDiffApproved(undefined, approval), false);
});

test("four-object projection exposes detachable, pageable conflict evidence and matching approval only", () => {
  const binding = { candidateId: "c", baseMarker: "base", baseGeneration: 8, diffDigest: "f".repeat(64) };
  const shellConflictDiff = { ...binding, shellSource: "imported_shell", cells: [], clusters: [] };
  for (let i = 0; i < 1500; i++) shellConflictDiff.cells.push({ position: { x: i % 50, y: 0, z: Math.floor(i / 50) }, partId: "trim",
    before: "minecraft:stone", after: "minecraft:glass", clusterId: "cluster:0,0,0" });
  shellConflictDiff.clusters.push({ id: "cluster:0,0,0", bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 49, y: 0, z: 29 } },
    sampleCoord: { x: 0, y: 0, z: 0 }, cellCount: 1500, touchesEntity: false });
  const candidate = { ...binding, projectId: "p", nodeId: "build.interior", engine: "scoped_v2", ownership: [], changes: [], shellConflictDiff,
    affectedPartIds: ["trim"], summary: { added: 0, removed: 0, replaced: 1500 } };
  const report = { nodeId: "review.interior", candidateId: "c", issues: [], views: [], counts: {}, coverage: { complete: true, visited: 1500 } };
  const graph = createTemplateGraph("imported_fitout");
  const nodes = Object.fromEntries(graph.instances.map(({ id }) => [id, { enabled: true, engine: "scoped_v2",
    status: id === "review.interior" ? "awaiting_review" : "succeeded" }]));
  const run = { graph, projectId: "p", baseMarker: "base", shellSource: "imported_shell", preset: "standard",
    nodes, currentInstance: "review.interior", artifacts: {
      "build.interior": { nodeId: "build.interior", candidate }, "review.interior": { nodeId: "review.interior", report },
    }, shellDiffApproval: { ...binding, opId: "user-op" } };
  const projection = projectRunToProtocol(run);
  assert.equal(projection.base.shellSource, "imported_shell");
  assert.equal(projection.review.shellDiffApproved, true);
  assert.equal(projection.candidate.shellDiffApproved, true);
  assert.deepEqual(projection.review.shellConflictDiff, { ...binding, shellSource: "imported_shell", cellCount: 1500, clusterCount: 1 });
  assert.deepEqual(projection.review.shellDiffApproval, run.shellDiffApproval);
  const json = JSON.stringify(projection);
  assert.ok(Buffer.byteLength(json) > 98_304);
  assert.deepEqual(JSON.parse(json).candidate.shellConflictDiff, shellConflictDiff);
  projection.candidate.shellConflictDiff.cells.length = 0;
  assert.equal(shellConflictDiff.cells.length, 1500);
  assert.equal(projectRunToProtocol({ ...run, shellDiffApproval: { ...run.shellDiffApproval, baseGeneration: 7 } }).review.shellDiffApproved, false);
  const mismatchedSource = projectRunToProtocol({ ...run, shellSource: "shell_lock" });
  assert.equal(mismatchedSource.candidate.shellDiffApproved, false);
  assert.equal(mismatchedSource.review.shellDiffApproved, false);
  assert.equal(projectRunToProtocol(run, { baseMarker: "obsolete" }).candidate, null);
});
