import assert from "node:assert/strict";
import test from "node:test";
import { newWorkflowRun, reduceWorkflowRun } from "../../apps/studio/src/workflowRunState.ts";
import { authoredShellGraph } from "./workflow-semantic-fixtures.mjs";
import { workflowFixture } from "../../packages/core/test/workflow-fixture.ts";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { finalizeShellConflict } from "../../packages/workflow-kernel/src/workflowCandidateBatch.ts";

const initial = () => newWorkflowRun("project", "initial", "standard", 1, { humanApproval: true, graph: authoredShellGraph() });
const fixtures = {
  "plan.shell": { nodeId: "plan.shell", macro: workflowFixture().macro },
};
const standardStep = { projectGeneration: 1, caller: "user", history: new SceneHistory() };
function step(row, nodeId, action, args = {}, context = standardStep) {
  const scene = { guides: [], ownership: [], macro: row.run.artifacts["plan.shell"]?.macro };
  return reduceWorkflowRun(row, { nodeId, action, opId: "test", expectedRunVersion: row.run.runVersion, ...args },
    { ...standardStep, repairAuthority: { scene, cursor: 0, marker: row.run.baseMarker, generation: context.projectGeneration }, ...context });
}
const submit = (row, artifact, context) => step(row, artifact.nodeId, "submit", { artifact }, context);
function candidate(row, nodeId, baseGeneration, affectedPartIds = []) {
  return { nodeId, candidate: { candidateId: "candidate-" + nodeId, projectId: "project", baseMarker: row.run.baseMarker,
    baseGeneration, nodeId, engine: "scoped_v2", changes: [], ownership: [], affectedPartIds,
    summary: { added: 0, removed: 0, replaced: 0 } } };
}
function report(nodeId, candidateId, issues = [], complete = true) {
  return { nodeId, report: { nodeId, candidateId, issues, views: [], coverage: { visited: 0, complete }, counts: {} } };
}
async function plan(row = initial()) {
  for (const nodeId of ["plan.shell"]) {
    row = await step(row, nodeId, "start");
    row = await submit(row, fixtures[nodeId]);
  }
  return row;
}
async function exterior(row = initial()) {
  row = await step(await plan(row), "plan.shell", "approve");
  row = await step(row, "build.shell", "start");
  row = await submit(row, candidate(row, "build.shell", 1));
  row = await step(row, "review.shell", "start");
  row = await submit(row, report("review.shell", "candidate-build.shell"));
  return step(row, "review.shell", "approve", {}, { projectGeneration: 1, sceneMarker: "approved-shell" });
}
async function interior() {
  let row = await exterior();
  const context = { projectGeneration: 2, approvedShellMarker: "approved-shell" };
  row = await step(row, "plan.rooms", "start", {}, context);
  return submit(row, { nodeId: "plan.rooms", interior: { ...workflowFixture().interior, baseMarker: "approved-shell", permits: [] } }, context);
}

test("presets and configuration enforce enabled input chains and construction approvals", async () => {
  assert.throws(() => newWorkflowRun("project", "initial", "anything", 1), /Unknown workflow preset/);
  assert.equal(initial().run.nodes["review.interior"].enabled, true);
  const exteriorOnly = newWorkflowRun("project", "initial", "standard", 1, { humanApproval: true, graph: authoredShellGraph({ interior: false }) });
  assert.equal(exteriorOnly.run.nodes["plan.rooms"], undefined);
  assert.equal((await exterior(exteriorOnly)).run.currentInstance, null);
  const disconnected = structuredClone(initial().run.graph);
  disconnected.edges = disconnected.edges.filter(edge => edge.from !== "plan.shell");
  await assert.rejects(step(initial(), "plan.shell", "configure", { graph: disconnected }), /shared scene domain .* in sequence/);
  const missingLock = { ...disconnected, edges: disconnected.edges.filter(edge => edge.to !== "build.interior" || edge.type !== "SHELL_LOCK") };
  await assert.rejects(step(initial(), "plan.shell", "configure", { graph: missingLock }), /SHELL_LOCK: required input is disconnected/);
  await assert.rejects(step(initial(), "review.shell", "configure", { config: { breakpoint: false } }), /Only layout nodes/);
  let run = await plan(await step(initial(), "plan.shell", "configure", { config: { breakpoint: false } }));
  assert.equal(run.run.nodes["plan.shell"].status, "succeeded");
  assert.equal((await step(run, "build.shell", "start")).run.nodes["build.shell"].status, "running");
  const stale = await step(run, "plan.shell", "rerun");
  await assert.rejects(step(stale, "build.shell", "start"), /requires a current, approved plan.shell/);
});

test("submitted guides pause for review and candidate/report submissions guard their exact base", async () => {
  let row = await plan();
  assert.equal(row.run.nodes["plan.shell"].status, "awaiting_review");
  assert.deepEqual(row.run.artifacts["plan.shell"], fixtures["plan.shell"]);
  await assert.rejects(step(row, "build.shell", "start"), /approved plan.shell/);
  row = await step(row, "plan.shell", "approve");
  row = await step(row, "build.shell", "start");
  await assert.rejects(submit(row, candidate(row, "build.shell", 2)), /candidate base changed/);
  row = await submit(row, candidate(row, "build.shell", 1));
  await assert.rejects(step(row, "review.shell", "configure", { graph: { ...row.run.graph, instances: row.run.graph.instances.filter(({ id }) => id !== "review.shell"),
    edges: row.run.graph.edges.filter(({ from, to }) => from !== "review.shell" && to !== "review.shell") } }), /SHELL_LOCK|review|approval gate/i);
  await assert.rejects(step(row, "review.shell", "start", {}, { projectGeneration: 2 }), /candidate base changed/);
  row = await step(row, "review.shell", "start");
  await assert.rejects(submit(row, report("review.shell", "other")), /match the current candidate/);
  row = await submit(row, report("review.shell", "candidate-build.shell"));
  await assert.rejects(step(row, "review.shell", "approve"), /atomic candidate scene write/);
  row = await step(row, "review.shell", "approve", {}, { ...standardStep, sceneMarker: "approved-shell" });
  assert.equal(row.run.artifacts["build.shell"].candidate.candidateId, "candidate-build.shell");
  assert.equal(row.run.artifacts["review.shell"].report.candidateId, "candidate-build.shell");
  assert.equal(row.run.baseMarker, "approved-shell");
});

test("blocking findings and incomplete inspections stop approval", async () => {
  let row = await step(await plan(), "plan.shell", "approve");
  row = await step(row, "build.shell", "start");
  row = await submit(row, candidate(row, "build.shell", 1));
  row = await step(row, "review.shell", "start");
  for (const artifact of [report("review.shell", "candidate-build.shell", [{ severity: "error", rule: "floating_clusters", repairNode: "build.shell" }]),
    report("review.shell", "candidate-build.shell", [], false)]) {
    const reviewing = await submit(row, artifact);
    await assert.rejects(step(reviewing, "review.shell", "approve", {}, { ...standardStep, sceneMarker: "never" }), /blocking inspection findings/);
  }
});

test("inspection settings patch the selected gate and allow reinspection of a pending candidate", async () => {
  const configure = (row, nodeId, inspection) => step(row, nodeId, "configure", { config: { inspection } });
  await assert.rejects(configure(initial(), "build.shell", { rules: { facade_symmetry: "warning" } }), /Only review nodes/);
  await assert.rejects(configure(initial(), "review.shell", { rules: { typo: "off" } }), /unknown field/);
  await assert.rejects(configure(initial(), "review.shell", { doorSweep: "strict" }), /expected off, warning, error/);

  let row = await step(await plan(), "plan.shell", "approve");
  row = await step(row, "review.shell", "configure", { config: { maxRetries: 0 } });
  row = await configure(row, "review.shell", { rules: { enclosure_seal: "error" } });
  row = await step(row, "build.shell", "start");
  row = await submit(row, candidate(row, "build.shell", 1));
  row = await step(row, "review.shell", "start");
  const hash = row.run.nodes["review.shell"].inputHash;
  await assert.rejects(configure(row, "review.shell", { doorSweep: "warning" }), /active attempt/);
  row = await submit(row, report("review.shell", "candidate-build.shell", [{ severity: "error", rule: "floating_clusters", repairNode: "build.shell" }]));
  const same = await configure(row, "review.shell", { rules: { enclosure_seal: "error" } });
  assert.equal(same.run.nodes["review.shell"].status, "awaiting_review");
  const revised = await configure(row, "review.shell", { doorSweep: "warning", rules: { facade_symmetry: "warning" } });
  assert.equal(revised.run.nodes["review.shell"].status, "ready");
  assert.equal(revised.run.artifacts["review.shell"], undefined);
  assert.equal(revised.run.artifacts["build.shell"], row.run.artifacts["build.shell"]);
  assert.deepEqual(revised.run.nodes["review.shell"].inspection, { doorSweep: "warning", rules: { ...row.run.nodes["review.interior"].inspection.rules, enclosure_seal: "error", facade_symmetry: "warning" } });
  assert.deepEqual(revised.run.nodes["review.interior"].inspection, initial().run.nodes["review.interior"].inspection);
  assert.equal((await step(revised, "review.shell", "start")).run.nodes["review.shell"].inputHash, hash);
});

test("scoped interior reruns invalidate dependent artifacts and exterior reruns expire the full interior", async () => {
  let row = await interior();
  const context = { projectGeneration: 2, approvedShellMarker: "approved-shell" };
  assert.equal(row.run.nodes["plan.rooms"].status, "awaiting_review");
  row = await step(row, "plan.rooms", "approve", {}, context);
  row = await step(row, "build.interior", "start", {}, context);
  row = await submit(row, candidate(row, "build.interior", 2, ["shaft", "workshop"]), context);
  row = await step(row, "review.interior", "start", {}, context);
  row = await submit(row, report("review.interior", "candidate-build.interior"), context);
  row = await step(row, "review.interior", "approve", {}, { ...context, sceneMarker: "approved-interior" });
  assert.equal(row.run.currentInstance, null);

  const revision = { projectGeneration: 3 };
  await assert.rejects(step(row, "plan.rooms", "rerun", { partIds: ["workshop"] }, revision), /committed construction.*partIds/);
  const scoped = await step(row, "build.interior", "rerun", { partIds: ["workshop", "workshop"] }, revision);
  assert.equal(scoped.run.nodes["review.shell"].status, "succeeded");
  assert.equal(scoped.run.currentInstance, "build.interior");
  assert.deepEqual(scoped.run.nodes["build.interior"].stalePartIds, ["workshop"]);
  assert.deepEqual(scoped.run.nodes["review.interior"].stalePartIds, ["workshop"]);
  assert.equal(scoped.run.nodes["review.interior"].status, "stale");
  assert.equal(scoped.run.artifacts["review.interior"].report.candidateId, "candidate-build.interior");
  assert.equal(scoped.shellMarker, "approved-shell");

  const shell = await step(scoped, "build.shell", "rerun", { partIds: ["roof"] }, revision);
  assert.equal(shell.run.currentInstance, "build.shell");
  assert.equal(shell.shellMarker, undefined);
  assert.equal(shell.run.nodes["review.shell"].status, "stale");
  assert.equal(shell.run.nodes["review.interior"].status, "stale");
  assert.equal(shell.run.nodes["build.interior"].stalePartIds, undefined);
});

test("a shell receipt binds a user's exact review.interior decision and the accepted change retains the original entity for undo", async () => {
  const generation = 2, context = { projectGeneration: generation, approvedShellMarker: "approved-shell" };
  let row = await step(await interior(), "plan.rooms", "approve", {}, context);
  row = await step(row, "build.interior", "start", {}, context);
  row.run.shellSource = "imported_shell";
  const position = { x: 1, y: 2, z: 3 }, bytes = Uint8Array.of(10, 0, 0, 0);
  const original = { ...position, state: "minecraft:chest", entity: bytes };
  const history = new SceneHistory([original]);
  const draft = candidate(row, "build.interior", generation, ["room"]);
  draft.candidate.changes = [{ ...position, state: "minecraft:air" }];
  draft.candidate.ownership = [{ partId: "room", guideId: "room", spans: [{ start: position, length: 1,
    state: "minecraft:air", priority: 0, under: [{ state: original.state }] }] }];
  draft.candidate = await finalizeShellConflict(draft.candidate, [original], { ownership: [], guides: [],
    importedShellMarker: row.run.baseMarker, interior: { baseMarker: row.run.baseMarker, guides: [], permits: [] } },
  "interior", { source: "imported_shell", marker: row.run.baseMarker });
  const diff = draft.candidate.shellConflictDiff;
  assert.equal(diff.clusters[0].touchesEntity, true);
  row = await submit(row, draft, context);
  row = await step(row, "review.interior", "start", {}, context);
  row = await submit(row, report("review.interior", diff.candidateId), context);
  const { candidateId, baseMarker, baseGeneration, diffDigest } = diff;
  const shellDecision = { candidateId, baseMarker, baseGeneration, diffDigest, opId: "shell-user" };
  const decide = (caller, overrides = {}) => step(row, "review.interior", "update", { operation: "approveShellDiff", opId: shellDecision.opId },
    { ...context, caller, shellDecision: { ...shellDecision, ...overrides } });
  const commit = saved => step(saved, "review.interior", "approve", {}, { ...context, sceneMarker: "accepted-interior" });
  await assert.rejects(commit(row), /shell/i);
  for (const caller of ["api", "mcp", "agent", undefined]) await assert.rejects(decide(caller), /user/i);
  for (const mismatch of [{ candidateId: "repair" }, { baseMarker: "moved" }, { baseGeneration: 3 }, { diffDigest: "other" }, { opId: "other" }]) {
    await assert.rejects(decide("user", mismatch));
  }
  const signed = await decide("user");
  assert.deepEqual(signed.run.shellDiffApproval, shellDecision);
  assert.deepEqual(history.blockAt(position).entity, bytes);
  for (const changed of [{ baseMarker: "moved" }, { baseGeneration: 3 }, { candidateId: "repair" }, { diffDigest: "other" }]) {
    const stale = structuredClone(signed);
    Object.assign(stale.run.artifacts["build.interior"].candidate.shellConflictDiff, changed);
    await assert.rejects(commit(stale));
  }
  const accepted = await commit(signed);
  history.apply(accepted.run.artifacts["build.interior"].candidate.changes);
  const reopened = SceneHistory.fromSnapshot(history.exportSnapshot());
  assert.equal(reopened.blockAt(position), undefined);
  reopened.undo();
  assert.deepEqual(reopened.blockAt(position), original);
  reopened.redo();
  assert.equal(reopened.blockAt(position), undefined);
});

test("retry limits survive failure, rollback and upstream reruns", async () => {
  const fresh = initial();
  assert.equal(fresh.run.nodes["plan.shell"].maxRetries, 12);
  assert.equal((await step(fresh, "plan.shell", "configure", { config: { maxRetries: 50 } })).run.nodes["plan.shell"].maxRetries, 50);
  await assert.rejects(step(fresh, "plan.shell", "configure", { config: { maxRetries: 51 } }), /0 to 50/);
  let row = await step(fresh, "plan.shell", "configure", { config: { maxRetries: 1 } });
  row = await step(row, "plan.shell", "start");
  row = await step(row, "plan.shell", "fail", { error: "first failure" });
  assert.equal(row.run.nodes["plan.shell"].error, "first failure");
  row = await step(row, "plan.shell", "rerun");
  row = await step(row, "plan.shell", "start");
  assert.equal(row.run.nodes["plan.shell"].attempt, 2);
  row = await step(row, "plan.shell", "fail");
  await assert.rejects(step(row, "plan.shell", "rerun"), /retry limit/);
  row = await step(row, "plan.shell", "rollback");
  await assert.rejects(step(row, "plan.shell", "start"), /retry limit/);

  row = await step(await plan(), "plan.shell", "approve");
  row = await step(row, "build.shell", "configure", { config: { maxRetries: 0 } });
  row = await step(row, "build.shell", "start");
  row = await submit(row, candidate(row, "build.shell", 1));
  await assert.rejects(step(row, "build.shell", "rerun"), /retry limit/);
  row = await step(row, "plan.shell", "rerun");
  row = await step(row, "plan.shell", "start");
  row = await submit(row, fixtures["plan.shell"]);
  row = await step(row, "plan.shell", "approve");
  await assert.rejects(step(row, "build.shell", "start"), /retry limit/);
});

test("rolling back an applied exterior requires its scene revision and reopens construction", async () => {
  const row = await exterior();
  const context = { projectGeneration: 2, approvedShellMarker: "approved-shell" };
  await assert.rejects(step(row, "review.shell", "rollback", {}, context), /requires a scene snapshot/);
  const rolledBack = await step(row, "review.shell", "rollback", {}, { ...context, sceneMarker: "restored" });
  assert.equal(rolledBack.run.currentInstance, "build.shell");
  assert.equal(rolledBack.run.baseMarker, "restored");
  assert.equal(rolledBack.run.nodes["review.shell"].status, "stale");
  assert.equal(rolledBack.run.artifacts["review.shell"], undefined);
  assert.equal(rolledBack.shellMarker, undefined);
  assert.deepEqual(rolledBack.sceneNodes, []);
});
