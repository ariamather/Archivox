import { plannedShellGraph, plannedImportedGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { compileWorkflowGraph, readWorkflowGraph } from "../../packages/core/src/workflowGraph.ts";
import { workflowFixture } from "../../packages/core/test/workflow-fixture.ts";
import { newWorkflowRun, reduceWorkflowRun } from "../../apps/studio/src/workflowRunState.ts";
import { workflowAvailableCommands } from "../../apps/studio/src/workflowCommandDispatcher.ts";
import { workflowPlanningRestartAllowed, workflowPlanningRestartIssue } from "../../apps/studio/src/workflowLayoutRepairPolicy.ts";

const shell = "plan.shell", rooms = "plan.rooms", build = "build.shell", review = "review.shell", interior = "review.interior";
const feedback = (from, to) => ({ from, to, type: "INSPECTION_REPORT" });
const { macro } = workflowFixture();
const scene = { macro, guides: macro.guides, ownership: [] };
const freshAuthority = { scene, marker: "layout", cursor: 3, generation: 5 };

function authoredGraph(source = review) {
  const template = plannedShellGraph();
  const instances = template.instances.map(instance => instance.id === shell
    ? { ...instance, config: { ...instance.config, guides: "authored" } } : instance);
  return { instances, edges: [...template.edges, feedback(source, shell)] };
}

function ambiguousGraph() {
  const graph = authoredGraph(interior);
  const second = { ...graph.instances.find(instance => instance.id === shell), id: "plan.other" };
  return { instances: [second, ...graph.instances.map(instance => instance.id === rooms
    ? { ...instance, config: { ...instance.config, basis: "macro" } } : instance)],
  edges: [...graph.edges.filter(edge => edge.to !== rooms || edge.type !== "SHELL_LOCK"),
    { from: second.id, to: rooms, type: "MACRO_GUIDES" }, feedback(interior, second.id)] };
}

function pending() {
  const row = newWorkflowRun("project", "layout", "standard", 1, { graph: authoredGraph() });
  const { run } = row;
  for (const [id, status] of [[shell, "succeeded"], [build, "succeeded"], [review, "awaiting_review"]]) {
    Object.assign(run.nodes[id], { status, attempt: 1 });
  }
  run.currentInstance = review;
  run.artifacts[shell] = { nodeId: shell, macro };
  run.artifacts[build] = { nodeId: build, candidate: { nodeId: build, candidateId: "first", projectId: "project",
    baseMarker: "layout", baseGeneration: 5, affectedPartIds: ["front"], changes: [], ownership: [], engine: "scoped_v2" } };
  run.artifacts[review] = { nodeId: review, report: { nodeId: review, candidateId: "first" } };
  row.sceneNodes = [shell];
  row.execution = { generation: 5, feedback: { [review]: "keep me" }, history: [{ nodeId: shell, marker: "layout", position: 3 }] };
  return row;
}

function rerun(row, id = review, input = { guideIds: ["front"] }, authority = freshAuthority) {
  return reduceWorkflowRun(row, { action: "rerun", nodeId: id, expectedRunVersion: row.run.runVersion, opId: "repair-attempt", ...input },
    { caller: "user", projectGeneration: 5, repairAuthority: authority });
}

test("the compiler indexes a non-direct layout ancestor and rejects ambiguous layout feedback routes", async () => {
  const graph = authoredGraph(interior);
  const compiled = compileWorkflowGraph(graph);
  assert.deepEqual(compiled.reviewFeedback[interior], { build: "build.interior", layout: shell });
  assert.equal(compiled.inputs["build.interior"].MACRO_GUIDES, undefined);
  assert.ok(compiled.downstream[shell].includes(interior));
  const ambiguous = ambiguousGraph();
  assert.throws(() => readWorkflowGraph(ambiguous), /multiple layout feedback targets.*plan.other.*plan.shell.*Remove/);

});

test("guide feedback checks its selected target, live basis, scope and restart budgets before changing the run", async () => {
  const row = pending();
  const reopened = await rerun(row);
  assert.deepEqual(reopened.run.nodes[shell].staleGuideIds, ["front"]);
  assert.equal(reopened.run.nodes[build].status, "stale");
  assert.equal(reopened.run.nodes[review].status, "stale");
  assert.deepEqual(reopened.execution, row.execution);
  assert.equal(row.run.nodes[review].status, "awaiting_review");
  await assert.rejects(rerun(row, review, { guideIds: ["ghost"] }), /current guideIds/);
  await assert.rejects(rerun(row, review, undefined, { ...freshAuthority, generation: 6 }), /history has changed/);
  await assert.rejects(rerun(row, review, undefined, { ...freshAuthority,
    scope: { projectBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } } } }), /write scope/);
  row.run.nodes[build].attempt = row.run.nodes[build].maxRetries + 1;
  await assert.rejects(rerun(row), /build.shell retry limit/);
});

test("retained descendant output blocks feedback and direct layout restart despite a stale status", async () => {
  const row = pending();
  row.run.nodes[interior].status = "stale";
  // The current shell report is upstream of this committed sibling output, so checking only its route misses it.
  row.execution.history.push({ nodeId: interior, marker: "earlier-furniture", position: 2 });
  const before = structuredClone(row);
  await assert.rejects(rerun(row), /committed construction.*partIds.*roll back/);
  await assert.rejects(rerun(row, shell, {}), /committed construction/);
  assert.deepEqual(row, before);
  row.execution.history[1].reverted = true;
  assert.deepEqual((await rerun(row)).run.nodes[shell].staleGuideIds, ["front"]);
  row.execution.history[1] = { nodeId: interior, marker: "redo-only", position: 4 };
  assert.deepEqual((await rerun(row)).run.nodes[shell].staleGuideIds, ["front"]);
});

test("live locks and ownership with unknown or buried provenance fail closed independently of acceptance", async () => {
  const row = pending();
  const buried = { partId: "front", guideId: "old-room", historyMarker: "before-reset", spans: [] };
  const carrier = { partId: "cover", guideId: "other-plan", historyMarker: "another-run",
    spans: [{ state: "minecraft:stone", under: [{ partId: buried.partId, state: "minecraft:oak_planks" }] }] };
  for (const authority of [
    { ...freshAuthority, scene: { ...scene, shellLock: { baseMarker: "stale-shell", partIds: ["front"] } } },
    { ...freshAuthority, scene: { ...scene, ownership: [buried, carrier] } },
  ]) {
    const before = structuredClone(row);
    await assert.rejects(rerun(row, review, undefined, authority), /committed construction/);
    await assert.rejects(rerun(row, shell, {}, authority), /committed construction/);
    assert.deepEqual(row, before);
  }
  const replacement = await rerun(row, review, { partIds: ["front"] });
  assert.deepEqual(replacement.run.nodes[build].stalePartIds, ["front"]);
  assert.equal(replacement.run.nodes[shell].status, "succeeded");
});

const source = "design.statement", palette = "material.catalog", isolated = "standalone.note", base = "base.shell";
const constructionIssue = /committed construction.*partIds.*roll back/i;
const acceptance = marker => ({ candidateId: marker, marker, generation: 5, verdict: "pass" });
const owner = (partId, historyMarker, under = []) => ({ partId, guideId: "front", historyMarker,
  spans: [{ start: { x: 0, y: 0, z: 0 }, length: 1, state: "minecraft:stone", under }] });

function planningBranch() {
  const graph = structuredClone(plannedShellGraph());
  graph.instances.unshift({ id: source, typeId: "brief", config: {} }, { id: palette, typeId: "palette", config: {} },
    { id: isolated, typeId: "brief", config: {} });
  graph.edges.push({ from: source, to: palette, type: "SEMANTIC_PLAN" }, { from: palette, to: rooms, type: "ROLE_PALETTE" });
  return graph;
}

function staged(graph) {
  const row = newWorkflowRun("project", "layout", "standard", 1, { graph });
  for (const node of Object.values(row.run.nodes)) Object.assign(node, { status: "succeeded", attempt: 1 });
  row.run.currentInstance = null;
  row.run.artifacts[source] = { nodeId: source, plan: {} };
  row.run.artifacts[palette] = { nodeId: palette, palette: {} };
  row.run.artifacts[review] = { nodeId: review, report: {} };
  row.execution = { generation: 5, feedback: { [isolated]: "keep", [shell]: "keep too" }, history: [] };
  return row;
}

function offersRestart(row, id, authority) {
  return workflowAvailableCommands(row.run, "user", { stale: false, layoutRepair: () => false,
    layoutRestart: target => workflowPlanningRestartAllowed(row, target, authority) })
    .some(command => command.nodeId === id && command.action === "rerun");
}

test("plot, palette and root brief restarts check the whole data branch while leaving an independent brief available", async () => {
  const row = staged(planningBranch());
  row.shellMarker = "accepted-shell";
  row.sceneNodes = [shell, review, rooms, interior];
  row.execution.accepted = { [review]: acceptance(row.shellMarker), [interior]: acceptance("accepted-room") };
  row.execution.history = [{ nodeId: review, marker: row.shellMarker, position: 2 }, { nodeId: interior, marker: "accepted-room", position: 3 }];
  row.run.checkReceipts = [{ nodeId: review, scopeId: "root" }, { nodeId: interior, scopeId: "root" }];
  const authority = { ...freshAuthority, scene: { ...scene, shellLock: { baseMarker: row.shellMarker, partIds: ["floor"] },
    ownership: [owner("floor", row.shellMarker), owner("bench", "accepted-room")] } };
  const before = structuredClone({ row, authority });
  for (const target of [source, palette, shell, rooms]) {
    assert.equal(offersRestart(row, target, authority), false, target);
    await assert.rejects(rerun(row, target, {}, authority), constructionIssue, target);
  }
  await assert.rejects(rerun(row, rooms, { partIds: ["bench"] }, authority), constructionIssue);
  assert.equal(offersRestart(row, isolated, authority), true);
  const independent = await rerun(row, isolated, {}, authority);
  for (const id of [source, palette, shell, build, review, rooms, interior]) assert.deepEqual(independent.run.nodes[id], row.run.nodes[id]);
  assert.deepEqual(independent.execution, row.execution);
  assert.deepEqual(independent.run.checkReceipts, row.run.checkReceipts);
  assert.equal(independent.shellMarker, row.shellMarker);
  assert.deepEqual({ row, authority }, before);
});

test("a live upstream shell and an imported base permit unmaterialized interior revisions", async () => {
  const existing = staged(planningBranch());
  existing.shellMarker = "host-shell";
  existing.sceneNodes = [review, rooms];
  existing.execution.accepted = { [review]: acceptance(existing.shellMarker) };
  existing.run.nodes[interior].status = "awaiting_review";
  const floor = owner("floor", "older-shell");
  const covering = owner("pillar", existing.shellMarker, [{ partId: "floor", state: "minecraft:stone" }]);
  const shellLock = { baseMarker: existing.shellMarker, partIds: ["floor", "pillar"] };
  const authority = { ...freshAuthority, scene: { ...scene, shellLock, scopeLock: { ...shellLock, scopeId: "root" },
    ownership: [{ ...floor, spans: [] }, covering] } };
  assert.equal(offersRestart(existing, rooms, authority), true);
  const draft = await rerun(existing, rooms, {}, authority);
  assert.equal(draft.shellMarker, existing.shellMarker);
  assert.equal(draft.run.nodes[review].status, "succeeded");
  assert.equal(draft.run.nodes[rooms].status, "ready");
  assert.equal(draft.run.nodes[interior].status, "stale");
  assert.deepEqual(draft.execution, existing.execution);

  const imported = staged(plannedImportedGraph());
  imported.run.shellSource = "imported_shell";
  imported.run.artifacts[base] = { nodeId: base, base: { source: "imported_shell" } };
  imported.run.nodes[interior].status = "awaiting_review";
  assert.equal(offersRestart(imported, rooms, freshAuthority), true);
  assert.equal((await rerun(imported, rooms, {}, freshAuthority)).run.nodes[rooms].status, "ready");
  imported.sceneNodes = [interior];
  assert.match(workflowPlanningRestartIssue(imported, base, freshAuthority), constructionIssue);
  await assert.rejects(rerun(imported, base, {}, freshAuthority), /action is not available/);
});

test("each source of committed evidence independently closes the reducer and planning discovery", async () => {
  for (const [label, change] of Object.entries({
    sceneNodes: row => { row.sceneNodes = [interior]; },
    accepted: row => { row.execution.accepted = { [interior]: acceptance("unrelated-cursor") }; },
    history: row => { row.execution.history = [{ nodeId: interior, marker: "retained", position: 2 }]; },
    shellMarker: row => { row.shellMarker = "retained-shell"; },
    scopeLock: (_row, live) => { live.scene.scopeLock = { baseMarker: "unattributed", scopeId: "other", partIds: [] }; },
    under: (_row, live) => {
      live.scene.shellLock = { baseMarker: "upstream", partIds: ["carrier"] };
      live.scene.ownership = [owner("carrier", "upstream", [{ partId: "missing", state: "minecraft:stone" }])];
    },
  })) {
    const row = staged(planningBranch());
    for (const id of [review, interior]) row.run.nodes[id].status = "stale";
    const authority = structuredClone(freshAuthority);
    change(row, authority);
    const before = structuredClone({ row, authority });
    const target = label === "shellMarker" ? shell : source;
    assert.equal(offersRestart(row, target, authority), false, label);
    await assert.rejects(rerun(row, target, {}, authority), constructionIssue, label);
    assert.deepEqual({ row, authority }, before);
  }
  const draft = staged(planningBranch());
  for (const id of [review, interior]) draft.run.nodes[id].status = "awaiting_review";
  await assert.rejects(rerun(draft, source, {}, null), /current scene and history/);
  assert.equal((await rerun(draft, source, {}, freshAuthority)).run.nodes[source].status, "ready");
});

test("a connected style reference can revise a draft and cannot invalidate committed construction", async () => {
  const reference = "source.photo";
  const graph = planningBranch();
  graph.instances.unshift({ id: reference, typeId: "reference", config: { mode: "style" } });
  graph.edges.push({ from: reference, to: source, type: "STYLE_REFERENCE" });
  const row = staged(graph);
  row.run.nodes[interior].status = "awaiting_review";
  const pack = { mode: "style", references: [{ refId: "front", source: "front.png", sha256: "a".repeat(64),
    width: 32, height: 32, facing: "+z" }], checklist: [], overrides: [] };
  const revise = (saved, repairAuthority, replacement = pack) => reduceWorkflowRun(saved, {
    action: "configure", operation: "reference", nodeId: reference, expectedRunVersion: saved.run.runVersion, opId: `revise-${saved.run.runVersion}`,
  }, { caller: "user", projectGeneration: 5,
    repairAuthority, domain: { reference: replacement && { nodeId: reference, scopeId: "root", approved: false, reference: replacement } } });
  const next = await revise(row, freshAuthority);
  assert.equal(next.run.nodes[interior].status, "stale");
  assert.equal(next.run.nodes[review].status, "succeeded");
  const repeated = await revise(next, freshAuthority);
  assert.equal(repeated.run.nodes[reference].attempt, next.run.nodes[reference].attempt + 1);
  assert.deepEqual(repeated.run.nodes[interior], next.run.nodes[interior]);
  await assert.rejects(revise(row, undefined), /current scene and history/);
  await assert.rejects(revise(next, freshAuthority, null), /Detach the style reference/);
  const live = { ...freshAuthority, scene: { ...scene, ownership: [owner("old-bench", "unattributed")] } };
  const before = structuredClone({ next, live });
  await assert.rejects(revise(next, live, { ...pack, references: [{ ...pack.references[0], source: "changed.png" }] }), constructionIssue);
  await assert.rejects(revise(next, live), constructionIssue);
  assert.equal(workflowAvailableCommands(next.run, "user", { stale: false, layoutRepair: () => false,
    layoutRestart: target => workflowPlanningRestartAllowed(next, target, live) })
    .some(command => command.nodeId === reference && command.operation === "reference"), false);
  assert.deepEqual({ next, live }, before);
});
