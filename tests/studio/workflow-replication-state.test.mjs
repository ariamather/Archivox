import { strictPhotoGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { workflowArtifactsFor, workflowReceiptsFor,
  workflowReferenceFor, workflowRunScope } from "../../packages/core/src/workflow.ts";
import { box, size, workflowFixture } from "../../packages/core/test/workflow-fixture.ts";
import { bindWorkflowPalette } from "../../packages/workflow-kernel/src/workflowPalette.ts";
import { compileWorkflowCandidate } from "../../apps/studio/src/agentProgramsV2.ts";
import { newWorkflowRun, planReplicationLayout, reduceWorkflowRun } from "../../apps/studio/src/workflowRunState.ts";
import { authoredShellGraph, replicaFitoutGraph } from "./workflow-semantic-fixtures.mjs";
import { createTestSsr } from "../support/test-host.mjs";

import { workflowCandidateSource, workflowCandidateGate } from "../../apps/studio/src/workflowRunGraph.ts";
import { workflowAutomaticActor } from "../../apps/studio/src/workflowApprovalAuthority.ts";

const newRun = (humanApproval = true) =>
  newWorkflowRun("project", "initial", "replication", 1, { graph: strictPhotoGraph(), humanApproval });
const reference = { scopeId: "root", approved: true, reference: { packHash: "approved-photos" } };
function withReference(row) {
  const { run } = row, id = "ref.photo";
  return { ...row, run: { ...run, artifacts: { ...run.artifacts, [id]: { ...reference, nodeId: id } },
    nodes: { ...run.nodes, [id]: { ...run.nodes[id], status: "succeeded" } } } };
}
function step(row, nodeId, action, args = {}, context = {}) {
  return reduceWorkflowRun(row, { nodeId, action, opId: "step", expectedRunVersion: row.run.runVersion, ...args },
    { projectGeneration: 1, caller: "user", repairAuthority: { scene: {
      macro: row.run.artifacts["plan.macro"]?.macro, guides: [], ownership: [] },
      marker: row.run.baseMarker, cursor: 0, generation: context.projectGeneration ?? 1 }, ...context });
}
async function submit(row, artifact, context) {
  const started = await step(row, artifact.nodeId, "start", {}, context);
  return step(started, artifact.nodeId, "submit", { artifact }, context);
}
const plan = { nodeId: "plan.brief", plan: { brief: "Replicate the exterior", style: "brick", components: ["wall"], roles: ["@wall"] } };
const palette = { nodeId: "palette.roles", palette: await bindWorkflowPalette(plan.plan, { "@wall": "minecraft:bricks" }) };
const layout = (macro = workflowFixture().macro) => ({ nodeId: "plan.macro", ...planReplicationLayout(macro, size) });
const g1 = { sceneMarker: "approved-layout", replicationApproval: { gate: "G1", size } };

async function macroDraft() {
  const planned = await submit(withReference(newRun()), plan);
  return submit(await submit(planned, palette), layout());
}

function geometry() {
  const { floor } = workflowFixture();
  const front = { ...floor, partId: "front-part", guideId: "front", spans: [
    { ...floor.spans[0], start: { x: 1, y: 1, z: 9 }, length: 3, state: "minecraft:bricks" },
  ] };
  return { floor, front };
}

const pass = candidateId => ({ nodeId: "review.g2", report: { nodeId: "review.g2", candidateId, coverage: { complete: true, visited: 10 }, issues: [], counts: {}, views: [] } });
const hashes = { candidateHash: "1".repeat(64), packHash: "2".repeat(64), cameraHash: "3".repeat(64), checklistHash: "4".repeat(64) };
function g2Approval(row) {
  const { candidateId } = row.run.artifacts["build.shell"].candidate;
  row.run.replication = { budgets: [], evidence: { receipt: { version: 1, scopeId: "root", hashes, items: [] }, results: [] } };
  return { replicationApproval: { gate: "G2", candidateId, hashes }, sceneMarker: "scope-lock" };
}

async function pendingReview() {
  const approved = await step(await macroDraft(), "plan.macro", "approve", {}, g1);
  const { front, floor } = geometry();
  const candidate = { candidateId: "initial-candidate", nodeId: "build.shell", projectId: "project", baseMarker: "approved-layout", baseGeneration: 1,
    engine: "scoped_v2", changes: [front, floor].flatMap(part => part.spans.map(({ start, state }) => ({ ...start, state }))),
    ownership: [front, floor], affectedPartIds: [front.partId, floor.partId], summary: { added: 2, removed: 0, replaced: 0 } };
  return submit(await submit(approved, { nodeId: "build.shell", candidate }), pass(candidate.candidateId));
}

let vite, executeWorkflowNode, executeConstruction, prepareReplicationLayoutApproval, workflowAvailableCommands;
before(async () => {
  const root = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
  vite = await createTestSsr({ root, configFile: false });
  ({ executeWorkflowNode, executeConstruction, prepareReplicationLayoutApproval } = await vite.ssrLoadModule("/src/workflowExecution.ts"));
  ({ workflowAvailableCommands } = await vite.ssrLoadModule("/src/workflowCommandDispatcher.ts"));
});
after(() => vite?.close());

function recoveryCommands(row, options = {}) {
  return workflowAvailableCommands(row.run, "provider", { stale: false, layoutRepair: () => false,
    layoutRestart: () => true, ...options });
}

const bareRerun = nodeId => ({ nodeId, action: "rerun" });

for (const humanApproval of [false, true]) {
  test(`${humanApproval ? "human" : "automatic"} replication resumes each failed exterior execution in place`, async () => {
    const { front, floor } = geometry();
    const candidate = { candidateId: "retry-candidate", nodeId: "build.shell", projectId: "project", baseMarker: g1.sceneMarker,
      baseGeneration: 1, engine: "scoped_v2", changes: [front, floor].flatMap(part =>
        part.spans.map(({ start, state }) => ({ ...start, state }))), ownership: [front, floor],
      affectedPartIds: [front.partId, floor.partId], summary: { added: 2, removed: 0, replaced: 0 } };
    let row = withReference(newRun(humanApproval));
    const caller = "provider";
    for (const artifact of [plan, palette, layout(), { nodeId: "build.shell", candidate }, pass(candidate.candidateId)]) {
      const { nodeId } = artifact;
      const started = await step(row, nodeId, "start", {}, { caller });
      const failed = await step(started, nodeId, "fail", { error: "Execution failed" }, { caller });
      assert.equal(started.run.runVersion, row.run.runVersion + 1);
      assert.equal(failed.run.runVersion, started.run.runVersion + 1);
      const { attempt } = failed.run.nodes[nodeId];
      assert.equal(attempt, row.run.nodes[nodeId].attempt + 1);
      assert.equal(failed.run.nodes[nodeId].status, "failed");
      assert.deepEqual(recoveryCommands(failed), [bareRerun(nodeId)]);
      assert.deepEqual(recoveryCommands(failed, { stale: true }), []);
      assert.deepEqual(recoveryCommands(failed, { hasAttempt: true }), []);
      await assert.rejects(step(failed, nodeId, "start", {}, { caller }), /not ready/);
      const ready = await step(failed, nodeId, "rerun", {}, { caller });
      assert.equal(ready.run.runVersion, failed.run.runVersion + 1);
      assert.deepEqual(ready.run.nodes[nodeId], { ...row.run.nodes[nodeId], status: "ready", attempt });
      assert.equal(ready.run.currentInstance, nodeId);
      assert.deepEqual(ready.run.artifacts, failed.run.artifacts);
      assert.deepEqual(ready.run.replication, failed.run.replication);
      assert.deepEqual(ready.run.checkReceipts, failed.run.checkReceipts);
      assert.deepEqual(ready.sceneNodes, failed.sceneNodes);
      for (const other of Object.keys(row.run.nodes).filter(id => id !== nodeId)) {
        assert.deepEqual(ready.run.nodes[other], failed.run.nodes[other]);
      }
      const restarted = await step(ready, nodeId, "start", {}, { caller });
      assert.equal(restarted.run.runVersion, ready.run.runVersion + 1);
      assert.equal(restarted.run.nodes[nodeId].attempt, attempt + 1);
      row = await step(restarted, nodeId, "submit", { artifact }, { caller });
      assert.equal(row.run.runVersion, restarted.run.runVersion + 1);
      if (nodeId !== "plan.macro") continue;
      assert.ok(!recoveryCommands(row).some(command => command.action === "rerun"));
      const actor = workflowAutomaticActor;
      const automatic = { domain: { replication: { budgets: [], layoutApproval: { approvedBy: actor } }, approvalActor: actor },
        automaticApproval: { basis: "layout", caller, actor }, caller };
      row = await step(row, nodeId, "approve", humanApproval ? {} : { operation: "G1" }, { ...g1, ...!humanApproval && automatic });
    }
    assert.equal(row.run.nodes["review.g2"].status, "awaiting_review");
    assert.ok(!recoveryCommands(row).some(command => command.action === "rerun" && command.operation === undefined));
  });
}

test("failed replication retries reject missing authority, scope injection and expired bindings", async () => {
  const id = "palette.roles";
  const planned = await submit(withReference(newRun()), plan);
  const failed = await step(await step(planned, id, "start"), id, "fail");
  const rejectsRetry = async (change, error) => {
    const row = structuredClone(failed);
    change(row);
    assert.ok(!recoveryCommands(row).some(command => command.nodeId === id && command.action === "rerun"));
    await assert.rejects(step(row, id, "rerun"), error);
  };
  await rejectsRetry(({ run }) => delete run.artifacts["plan.brief"], /approved plan.brief/);
  await rejectsRetry(({ run }) => { run.nodes["plan.macro"].status = "running"; }, /current failed replication/);
  await rejectsRetry(({ run }) => { run.nodes["plan.brief"].status = "failed"; }, /approved plan.brief/);
  await rejectsRetry(({ run }) => { run.artifacts["ref.photo"].approved = false; }, /Approve the reference at G0/);
  await rejectsRetry(({ run }) => { run.nodes[id].attempt = run.nodes[id].maxRetries + 1; }, /retry limit/);
  await rejectsRetry(({ run }) => { run.nodes["plan.macro"].status = "awaiting_review"; }, /current failed replication/);
  await rejectsRetry(({ run }) => { run.nodes["review.g2"].status = "succeeded"; }, /approved shell/);
  await assert.rejects(step(failed, id, "rerun", { expectedRunVersion: failed.run.runVersion - 1 }), /version/);
  await assert.rejects(step({ ...failed, execution: { attempt: { nodeId: id } } }, id, "rerun"), /current failed replication/);
  await assert.rejects(step({ ...failed, execution: { generation: 0 } }, id, "rerun"), /scene is stale/);
  await assert.rejects(step(failed, id, "rerun", {}, { repairAuthority: { marker: "other" } }), /scene is stale/);
  await assert.rejects(step(failed, id, "rerun", {}, { repairAuthority: { marker: failed.run.baseMarker,
    scene: { ownership: [geometry().floor] } } }), /committed construction/);
  for (const args of [{ partIds: [] }, { guideIds: [] }, { operation: "repair" }, { artifact: palette }]) {
    await assert.rejects(step(failed, id, "rerun", args));
  }

  const review = "review.g2";
  const pending = await pendingReview();
  const withReport = await step(pending, review, "fail");
  assert.deepEqual(recoveryCommands(withReport), []);
  await assert.rejects(step(withReport, review, "rerun"), /current failed replication/);
  const runningReview = structuredClone(pending);
  delete runningReview.run.artifacts[review];
  runningReview.run.nodes[review].status = "running";
  const failedReview = await step(runningReview, review, "fail");
  await assert.rejects(step(failedReview, review, "rerun", { partIds: ["front-part"] }), /empty rerun/);
  await assert.rejects(step(failedReview, review, "rerun", {}, { replicationRepairRule: "stair_headroom" }), /empty rerun/);
  await assert.rejects(step(failedReview, review, "rerun", {}, { replicationReinspection: true }), /empty rerun/);
  await assert.rejects(step(failedReview, review, "rerun", {}, { projectGeneration: 2 }), /candidate base changed/);
  const wrongProducer = structuredClone(failedReview);
  wrongProducer.run.artifacts["build.shell"].candidate.nodeId = "another-build";
  await assert.rejects(step(wrongProducer, review, "rerun"), /no longer belongs/);
  const exhausted = structuredClone(failedReview);
  exhausted.run.nodes[review].attempt = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(recoveryCommands(exhausted), []);
  await assert.rejects(step(exhausted, review, "rerun"), /attempt limit/);
  await assert.rejects(step({ ...failedReview, shellMarker: "locked" }, review, "rerun"), /already committed/);
  failedReview.run.replication = { budgets: [], reinspection: { candidateId: "initial-candidate", rounds: 2 } };
  failedReview.run.checkReceipts = [{ scopeId: "root", nodeId: "build.shell", receipt: "candidate-check" }];
  const retriedReview = await step(failedReview, review, "rerun");
  assert.deepEqual(retriedReview.run.replication, failedReview.run.replication);
  assert.deepEqual(retriedReview.run.checkReceipts, failedReview.run.checkReceipts);
  assert.deepEqual(retriedReview.run.artifacts, failedReview.run.artifacts);

  const repaired = await step(pending, review, "rerun", { partIds: ["front-part"] });
  const build = "build.shell";
  const lostBuild = await step(await step(repaired, build, "start"), build, "fail");
  const retried = await step(lostBuild, build, "rerun");
  assert.deepEqual(retried.run.artifacts, lostBuild.run.artifacts);
  assert.deepEqual(retried.run.nodes[build].stalePartIds, ["front-part"]);
  const context = { size, projectId: "project", revision: 1, expandable: true,
    projectBounds: box(0, 0, 0, 11, 9, 11), writeRange: null, blocks: [] };
  await assert.rejects(executeConstruction(build, { jobs: [{ partId: "floor-part", guideId: "floor", code: "voxel.block(0,0,0,'stone')" }] },
    retried.run, context, { macro: layout().macro, guides: layout().macro.guides, ownership: [] }, []), /exactly the selected parts/);
});

test("replication fixes the exterior bindings and keeps role and scope lookup on semantic artifacts", async () => {
  const row = newRun(), { run } = row;
  assert.equal(workflowRunScope(run), "root");
  assert.equal(run.currentInstance, "ref.photo");
  assert.equal(workflowCandidateSource(run, "review.g2"), "build.shell");
  assert.equal(workflowCandidateGate(run, "build.shell"), "review.g2");
  await assert.rejects(step(row, "plan.brief", "start"), /G0/);
  await assert.rejects(step(row, "plan.macro", "configure", { config: { breakpoint: false } }), /configuration is fixed/);
  const wired = run.graph;
  const disconnected = { ...wired, edges: wired.edges.filter(edge => edge.type !== "REFERENCE_PACK") };
  assert.throws(() => newWorkflowRun("project", "initial", "replication", 1, { graph: disconnected }), /evidence connections/);
  assert.equal(newWorkflowRun("project", "initial", "standard", 1, { graph: wired }).run.preset, "replication");

  const scoped = { ...withReference(row).run, artifacts: { ...withReference(row).run.artifacts,
    "plan.brief": plan, "palette.roles": { ...palette, scopeId: "wing" } },
    checkReceipts: [{ scopeId: "root", nodeId: "plan.macro", receipt: { hash: "layout" } },
      { scopeId: "wing", nodeId: "build.shell", receipt: { hash: "wing-build" } }] };
  assert.equal(workflowReferenceFor(scoped, "wing"), undefined);
  assert.equal(workflowArtifactsFor(scoped, "reference")[0].nodeId, "ref.photo");
  assert.deepEqual(workflowArtifactsFor(scoped, "plan"), [plan]);
  assert.deepEqual(workflowArtifactsFor(scoped, "plan", "wing"), [scoped.artifacts["palette.roles"]]);
  assert.deepEqual(workflowReceiptsFor(scoped, "build"), []);
  assert.deepEqual(workflowReceiptsFor(scoped, "build", "wing"), [scoped.checkReceipts[1]]);
});

test("strict plan.macro executes a checked draft, and G1 applies the exact bounded size under the live write scope", async () => {
  const history = new SceneHistory(), blank = history.exportSnapshot();
  const previewSize = { width: 4, height: 4, length: 4 };
  const context = { size: previewSize, projectId: "project", revision: 1, expandable: false,
    projectBounds: box(0, 0, 0, 3, 3, 3), writeRange: null, blocks: [] };
  let row = await submit(withReference(newRun()), plan);
  const bound = await executeWorkflowNode({}, context, history, row.run, "palette.roles", { bindings: { "@wall": "minecraft:bricks" } });
  row = await submit(row, bound.artifact);
  row = await step(row, "plan.macro", "start");
  const { macro } = workflowFixture();
  const result = await executeWorkflowNode({}, context, history, row.run, "plan.macro", { macro });
  const { artifact } = result;
  assert.equal(result.state, undefined);
  assert.deepEqual(artifact.requiredBounds, { width: 10, height: 9, length: 10 });
  assert.deepEqual(history.exportSnapshot(), blank);
  await assert.rejects(step(row, "plan.macro", "submit", { artifact }, { sceneMarker: "draft-write" }), /draft/);
  await assert.rejects(step(row, "plan.macro", "submit", { artifact: { ...artifact, requiredBounds: previewSize } }), /declared bounds/);
  row = await step(row, "plan.macro", "submit", { artifact });
  assert.equal(row.run.currentInstance, "plan.macro");
  assert.equal(row.run.nodes["plan.macro"].status, "awaiting_review");
  await assert.rejects(step(row, "build.shell", "start"), /approved plan.macro/);
  await assert.rejects(step(row, "plan.macro", "approve"), /Human approval at G1/);

  assert.throws(() => prepareReplicationLayoutApproval(artifact, context, history.workflowState()), /Confirm the required expansion/);
  assert.throws(() => prepareReplicationLayoutApproval(artifact, { ...context, writeRange: context.projectBounds },
    history.workflowState(), true), /write range/);
  assert.throws(() => prepareReplicationLayoutApproval(artifact, { ...context, writeMask: new Set(["1,0,1"]) },
    history.workflowState(), true), /write mask/);
  assert.throws(() => prepareReplicationLayoutApproval({ ...artifact, requiredBounds: size }, context, history.workflowState(), true), /no longer match/);
  const approved = prepareReplicationLayoutApproval(artifact, context, history.workflowState(), true);
  await assert.rejects(step(row, "plan.macro", "approve", {}, { replicationApproval: { gate: "G1", size: approved.size } }), /atomic layout/);
  await assert.rejects(step(row, "plan.macro", "approve", {}, { ...g1, replicationApproval: { gate: "G1", size } }), /exact submitted/);
  const browserCredentials = { ...g1, projectSize: previewSize, replicationApproval: { gate: "G1", size: approved.size },
    layoutApproval: { size: approved.size, confirmExpansion: true } };
  await assert.rejects(step(row, "plan.macro", "approve", {}, { ...browserCredentials, layoutApproval: undefined }), /required expansion/);
  await assert.rejects(step(row, "plan.macro", "approve", {}, { ...browserCredentials, layoutApproval: { size, confirmExpansion: true } }),
    /exact submitted/);
  assert.equal((await step(row, "plan.macro", "approve", {}, browserCredentials)).run.currentInstance, "build.shell");
  assert.equal(history.applyWorkflow([], approved.state, { marker: g1.sceneMarker }), true);
  row = await step(row, "plan.macro", "approve", { artifact: approved.artifact },
    { ...g1, replicationApproval: { gate: "G1", size: approved.size } });
  assert.equal(row.run.currentInstance, "build.shell");
  assert.deepEqual(history.workflowState().macro, row.run.artifacts["plan.macro"].macro);
  for (const [extent, expected] of [[-1, /integer/], [768, /integer/], [511, /supported build volume/]]) {
    const huge = { front: "+z", storeys: [], guides: [{ guideId: "mass", name: "Mass", kind: "mass",
      boxes: [box(0, 0, 0, extent, extent, extent)] }] };
    assert.throws(() => planReplicationLayout(huge, previewSize), expected);
  }
  const built = await executeWorkflowNode({}, { ...context, size, projectBounds: box(0, 0, 0, 11, 9, 11) }, new SceneHistory(),
    { ...row.run, preset: "standard" }, "plan.macro", { macro });
  assert.ok(built.state.macro);
  assert.equal(built.artifact.requiredBounds, undefined);
});

test("review.g2 routes guide repair to plan.macro and invalidates downstream drafts and receipts", async () => {
  const row = await pendingReview();
  row.run.checkReceipts = [{ scopeId: "root", nodeId: "plan.macro", receipt: "layout" }, { scopeId: "root", nodeId: "build.shell", receipt: "build" },
    { scopeId: "wing", nodeId: "build.shell", receipt: "elsewhere" }];
  await assert.rejects(step(row, "review.g2", "rerun", { guideIds: ["missing"] }), /current guideIds/);
  await assert.rejects(step(row, "review.g2", "rerun", { guideIds: ["front"], partIds: ["front-part"] }), /either selected/);
  await assert.rejects(step(row, "plan.macro", "rerun"), /route it through shell review/);
  await assert.rejects(step(row, "review.g2", "rerun", { guideIds: ["front"] }, { projectGeneration: 2 }), /candidate base changed/);
  const repaired = await step(row, "review.g2", "rerun", { guideIds: ["front"] });
  assert.equal(repaired.run.currentInstance, "plan.macro");
  assert.deepEqual(repaired.run.nodes["plan.macro"].staleGuideIds, ["front"]);
  assert.equal(repaired.run.nodes["build.shell"].status, "stale");
  assert.equal(repaired.run.nodes["review.g2"].status, "stale");
  assert.deepEqual(Object.keys(repaired.run.artifacts), ["ref.photo", "plan.brief", "palette.roles", "plan.macro"]);
  assert.deepEqual(repaired.run.checkReceipts, [row.run.checkReceipts[2]]);
  assert.equal(row.run.artifacts["review.g2"].report.candidateId, "initial-candidate");

  const started = await step(repaired, "plan.macro", "start");
  const changed = structuredClone(repaired.run.artifacts["plan.macro"].macro);
  changed.guides[1].name = "Widened front";
  const outside = structuredClone(changed);
  outside.guides[0].name = "Changed overall mass";
  await assert.rejects(step(started, "plan.macro", "submit", { artifact: layout(outside) }), /only edit the selected guides/);
  const failed = await step(started, "plan.macro", "fail");
  const retry = await step(failed, "plan.macro", "rerun");
  assert.deepEqual(retry.run.nodes["plan.macro"].staleGuideIds, ["front"]);
  assert.deepEqual(retry.run.artifacts, failed.run.artifacts);
  assert.deepEqual(retry.run.checkReceipts, failed.run.checkReceipts);
  const restarted = await step(retry, "plan.macro", "start");
  await assert.rejects(step(restarted, "plan.macro", "submit", { artifact: layout(outside) }), /only edit the selected guides/);
  const pending = await step(restarted, "plan.macro", "submit", { artifact: layout(changed) });
  await assert.rejects(step(pending, "plan.macro", "approve", { artifact: layout(outside) }, g1), /exact submitted/);
  const approved = await step(pending, "plan.macro", "approve", {}, g1);
  assert.equal(approved.run.nodes["plan.macro"].staleGuideIds, undefined);
  assert.equal(approved.run.currentInstance, "build.shell");
});

test("the reducer infers rule repair scope only from current hard stair evidence", async () => {
  const row = await pendingReview();
  const { candidate } = row.run.artifacts["build.shell"];
  const { report } = row.run.artifacts["review.g2"];
  const [part, other] = candidate.ownership;
  const [span] = part.spans;
  const finding = { rule: "stair_headroom", severity: "error", repairNode: "build.shell", partId: part.partId,
    bounds: { min: span.start, max: span.start }, positions: [span.start], observed: 1, expected: 2, message: "Headroom is blocked." };
  report.issues = [finding];
  const context = { replicationRepairRule: finding.rule };
  await assert.rejects(step(row, "review.g2", "rerun", { partIds: [other.partId] }, context), /requires only a valid rule/);
  await assert.rejects(step(row, "review.g2", "rerun", {}, { ...context, projectGeneration: 2 }), /candidate base changed/);
  await assert.rejects(step(row, "review.g2", "rerun", { expectedRunVersion: row.run.runVersion - 1 }, context), /version/i);
  await assert.rejects(step(row, "review.g2", "rerun", {}, { ...context, sceneMarker: "raw-write" }), /cannot write/);
  for (const replacement of [
    { ...report, candidateId: "old-report" },
    { ...report, issues: [{ ...finding, partId: other.partId }] },
    { ...report, issues: [{ ...finding, severity: "warning" }] },
    { ...report, issues: [{ ...finding, severity: "unknown" }] },
    { ...report, coverage: { complete: false, visited: 10 } },
  ]) {
    const stale = structuredClone(row);
    stale.run.artifacts["review.g2"].report = replacement;
    await assert.rejects(step(stale, "review.g2", "rerun", {}, context), /current candidate|current hard findings/);
  }
  const protectedPart = structuredClone(row);
  protectedPart.run.artifacts["build.shell"].candidate.affectedPartIds = [other.partId];
  await assert.rejects(step(protectedPart, "review.g2", "rerun", {}, context), /exact editable construction parts/);
  const repaired = await step(row, "review.g2", "rerun", {}, context);
  assert.equal(repaired.run.currentInstance, "build.shell");
  assert.deepEqual(repaired.run.nodes["build.shell"].stalePartIds, [part.partId]);
  assert.equal(repaired.run.artifacts["review.g2"], undefined);
  assert.deepEqual(repaired.run.artifacts["build.shell"].candidate, candidate);
  assert.deepEqual(report.issues, [finding]);
});

test("review.g2 targets owned build.shell parts and allows independent repair cycles beyond the ordinary attempt ceiling", async () => {
  let row = await pendingReview();
  const g2 = g2Approval(row);
  await assert.rejects(step(row, "review.g2", "approve", {}, { sceneMarker: g2.sceneMarker }), /Human approval at G2/);
  await assert.rejects(step(row, "review.g2", "approve", {}, { replicationApproval: { gate: "G2" } }), /atomic candidate scene write/);
  await assert.rejects(step(row, "review.g2", "rerun", { partIds: ["unknown"] }), /current partIds/);
  await assert.rejects(step(row, "build.shell", "rerun", { partIds: ["front-part"] }), /at the shell review/);
  row.run.checkReceipts = [{ scopeId: "root", nodeId: "plan.macro", receipt: "layout" }, { scopeId: "root", nodeId: "build.shell", receipt: "build" }];
  for (let retry = 0; retry < 4; retry++) {
    row = await step(row, "review.g2", "rerun", { partIds: ["front-part"] });
    assert.equal(row.run.currentInstance, "build.shell");
    assert.deepEqual(row.run.nodes["build.shell"].stalePartIds, ["front-part"]);
    assert.equal(row.run.nodes["plan.macro"].status, "succeeded");
    assert.equal(row.run.artifacts["review.g2"], undefined);
    assert.deepEqual(row.run.checkReceipts, [{ scopeId: "root", nodeId: "plan.macro", receipt: "layout" }]);
    row = await step(row, "build.shell", "start");
    const old = row.run.artifacts["build.shell"];
    const artifact = structuredClone(old);
    artifact.candidate.candidateId = `candidate-${retry}`;
    const material = retry % 2 ? "minecraft:stone_bricks" : "minecraft:polished_andesite";
    artifact.candidate.ownership[0].spans[0].state = material;
    artifact.candidate.changes[0].state = material;
    const otherWrite = structuredClone(artifact);
    otherWrite.candidate.changes[1].state = "minecraft:gold_block";
    await assert.rejects(step(row, "build.shell", "submit", { artifact: otherWrite }), /only change the selected parts/);
    const otherOwner = structuredClone(artifact);
    otherOwner.candidate.ownership[1].spans[0].state = "minecraft:gold_block";
    await assert.rejects(step(row, "build.shell", "submit", { artifact: otherOwner }), /only change the selected parts/);
    row = await step(row, "build.shell", "submit", { artifact });
    row = await submit(row, pass(artifact.candidate.candidateId));
  }
  assert.equal(row.run.nodes["build.shell"].attempt, 5);
  assert.equal(row.run.nodes["review.g2"].attempt, 5);
  const committed = await step(row, "review.g2", "approve", {}, g2Approval(row));
  assert.equal(committed.shellMarker, g2.sceneMarker);
  assert.equal(committed.run.currentInstance, null);
});

test("construction execution rejects jobs outside the selected repair parts before dispatch", async () => {
  const pending = await pendingReview();
  const row = await step(pending, "review.g2", "rerun", { partIds: ["front-part"] });
  const layout = row.run.artifacts["plan.macro"].macro;
  const context = { size, projectId: "project", revision: 1, expandable: true,
    projectBounds: box(0, 0, 0, 11, 9, 11), writeRange: null, blocks: [] };
  const scene = { macro: layout, guides: layout.guides, ownership: [] };
  const { artifact } = await executeWorkflowNode({}, context, new SceneHistory(), row.run, "palette.roles", { bindings: { "@wall": "minecraft:bricks" } });
  row.run.artifacts["palette.roles"] = artifact;
  await assert.rejects(executeConstruction("build.shell", { jobs: [{ partId: "floor-part", guideId: "floor", code: "voxel.block(0,0,0,'stone')" }] },
    row.run, context, scene, []), /exactly the selected parts/);
  await assert.rejects(executeConstruction("build.shell", { jobs: [{ partId: "front-part", guideId: "house", code: "voxel.block(0,0,0,'stone')" }] },
    row.run, context, scene, []), /does not belong to the approved guide/);
});

test("a scoped_v2 repair folds real worker deltas and keeps an unselected buried owner", async t => {
  const worker = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  Object.defineProperty(globalThis, "Worker", { configurable: true, value: class {
    postMessage({ kind, request }) {
      assert.equal(kind, "compile");
      let diagnostics;
      void compileWorkflowCandidate(request, { onDiagnostics: value => { diagnostics = value; } })
        .then(candidate => this.onmessage?.({ data: { kind, candidate, diagnostics } }),
          error => this.onmessage?.({ data: { kind, error: error.message } }));
    }
    terminate() {}
  } });
  t.after(() => worker ? Object.defineProperty(globalThis, "Worker", worker) : delete globalThis.Worker);

  let row = await step(await macroDraft(), "plan.macro", "approve", {}, g1);
  const context = { size, projectId: "project", revision: 1, projectBounds: box(0, 0, 0, 11, 9, 11), writeRange: null, blocks: [] };
  const macro = row.run.artifacts["plan.macro"].macro;
  const scene = { macro, guides: macro.guides, ownership: [] };
  const history = new SceneHistory([], [], scene);
  const { artifact: binding } = await executeWorkflowNode({}, context, history, row.run, "palette.roles", { bindings: { "@wall": "minecraft:bricks" } });
  row.run.artifacts["palette.roles"] = binding;
  row = await step(row, "build.shell", "start");
  const initial = await executeConstruction("build.shell", { jobs: [
    { partId: "base-front", guideId: "front", code: 'voxel.scope("front", {}, () => voxel.box(0,0,0,2,0,0,"stone"))' },
    { partId: "front-part", guideId: "front", code: 'voxel.scope("front", { priority: 1 }, () => voxel.box(0,0,0,2,0,0,"bricks"))' },
  ] }, row.run, context, scene, []);
  assert.ok(initial.ownership.find(part => part.partId === "front-part").spans[0].under.some(layer => layer.partId === "base-front"));
  row = await step(row, "build.shell", "submit", { artifact: { nodeId: "build.shell", candidate: initial } });
  row = await submit(row, pass(initial.candidateId));
  row = await step(row, "review.g2", "rerun", { partIds: ["front-part"] });
  row = await step(row, "build.shell", "start");
  const candidate = await executeConstruction("build.shell", {
    partId: "front-part", guideId: "front", code: 'voxel.scope("front", { priority: 1 }, () => voxel.block(0,0,0,"glass"))',
  }, row.run, context, scene, []);
  assert.deepEqual(candidate.changes.map(cell => cell.state), ["minecraft:glass", "minecraft:stone", "minecraft:stone"]);
  assert.equal(candidate.ownership.find(part => part.partId === "base-front").spans[0].length, 2);
  row = await step(row, "build.shell", "submit", { artifact: { nodeId: "build.shell", candidate } });
  assert.equal(row.run.currentInstance, "review.g2");
  assert.equal(history.blockCount, 0);
});

const photo = { refId: "front-photo", source: "front.png", sha256: "a".repeat(64), width: 32, height: 32, facing: "+z" };
const stylePack = { mode: "style", references: [photo], checklist: [], overrides: [] };
const strictPack = { ...stylePack, mode: "strict", datum: { origin: { x: 0, y: 0, z: 0 }, front: "+z", blocksPerMeter: 1 },
  checklist: [{ checkId: "finish", label: "Brick finish", priority: "P0", layer: "palette", refId: photo.refId,
    refBox: { x: 0, y: 0, width: 1, height: 1 }, expected: { kind: "enum", value: "brick" }, guideIds: [] }] };
const configureReferenceAt = (nodeId, row, reference, caller = "mcp") => step(row, nodeId, "configure", { operation: "reference" },
  { domain: { reference: reference && { nodeId, scopeId: "root", approved: false, reference } }, caller });

const changeReference = (row, pack, caller) => configureReferenceAt("ref.photo", row, pack, caller);
const configureStyle = (row, pack, caller) => configureReferenceAt("ref.style", row, pack, caller);

test("the strict reference instance requires human G0 approval and releases its connected brief", async () => {
  const initial = newRun();
  const draft = await changeReference(initial, strictPack);
  assert.equal(draft.run.nodes["plan.brief"].status, "ready");
  assert.equal(draft.run.nodes["ref.photo"].status, "awaiting_review");
  assert.equal(draft.run.currentInstance, "ref.photo");
  await assert.rejects(step(draft, "plan.brief", "start"), /G0/);
  const reference = { ...draft.run.artifacts["ref.photo"], approved: true };
  const approval = { domain: { reference, replication: { budgets: [], referenceApproval: { digest: "digest", actorId: "studio" } } } };
  await assert.rejects(step(draft, "ref.photo", "approve", { operation: "G0" }, { ...approval, caller: "mcp" }), /human decision/);
  await assert.rejects(step(draft, "plan.brief", "approve", { operation: "G0" }, approval), /not available/);
  const approved = await step(draft, "ref.photo", "approve", { operation: "G0" }, approval);
  assert.equal(approved.run.currentInstance, "plan.brief");
  assert.equal(approved.run.nodes["ref.photo"].status, "succeeded");
  assert.equal(approved.run.nodes["ref.photo"].attempt, 1);


});

test("style reference supplies generated planning context and never rewrites an explicit plan", async () => {
  const graph = authoredShellGraph({ roles: true, style: true });
  const row = newWorkflowRun("project", "initial", "standard", 1, { graph });
  assert.equal(row.run.currentInstance, "ref.style");
  await assert.rejects(step(row, "plan.brief", "start"), /approved ref.style/);
  const ready = await configureStyle(row, stylePack);
  assert.equal(ready.run.nodes["ref.style"].status, "succeeded");
  assert.equal(ready.run.currentInstance, "plan.brief");
  const history = new SceneHistory();
  const context = { size, projectId: "project", revision: 1, projectBounds: box(0, 0, 0, 11, 9, 11), blocks: [], writeRange: null };
  const { workflowStyleContext } = await vite.ssrLoadModule("/src/workflowExecution.ts");
  const generated = { artifact: { ...plan, styleContext: workflowStyleContext(ready.run, "plan.brief") } };
  assert.deepEqual(generated.artifact.styleContext, { references: [{ refId: photo.refId, source: photo.source, facing: photo.facing }], cues: [] });
  assert.deepEqual((await executeWorkflowNode({}, context, history, ready.run, "plan.brief", { plan: plan.plan })).artifact, plan);
  const forged = { ...generated.artifact, styleContext: { ...generated.artifact.styleContext, cues: ["Altered style"] } };
  await assert.rejects(submit(ready, forged), /does not match the connected reference/);
  await assert.rejects(configureStyle(ready, undefined), /Detach the style reference/);

  const planned = await submit(ready, generated.artifact);
  await assert.rejects(submit(planned, { ...palette, styleContext: generated.artifact.styleContext }), /unknown field/);
  const detached = await step(planned, "plan.brief", "configure", { graph: { ...graph, edges: graph.edges.filter(edge => edge.from !== "ref.style") } });
  assert.equal(detached.run.nodes["plan.brief"].status, "stale");
  assert.equal(detached.run.nodes["ref.style"].status, "succeeded");
  const cleared = await configureStyle(detached, undefined);
  const removed = await step(cleared, "plan.brief", "configure", { graph: {
    instances: detached.run.graph.instances.filter(({ id }) => id !== "ref.style"), edges: detached.run.graph.edges,
  } });
  assert.equal(removed.run.nodes["ref.style"], undefined);
  assert.equal(removed.run.artifacts["ref.style"], undefined);
  assert.equal(removed.run.currentInstance, "plan.brief");
});

test("same-run strict interior needs a matching G2 receipt and its live scope lock", async () => {
  const pending = await pendingReview();
  const credentials = g2Approval(pending);
  const graph = replicaFitoutGraph();
  assert.equal((await step(pending, "review.g2", "configure", { graph })).run.currentInstance, "review.g2");
  await assert.rejects(step(pending, "review.g2", "approve", {}, { ...credentials,
    replicationApproval: { ...credentials.replicationApproval, hashes: { ...hashes, cameraHash: "0".repeat(64) } } }), /four-hash receipt/);
  const shell = await step(pending, "review.g2", "approve", {}, credentials);
  assert.equal(shell.run.currentInstance, null);
  assert.equal(shell.strictShell.candidateId, shell.run.artifacts["build.shell"].candidate.candidateId);
  const live = { approvedShellMarker: credentials.sceneMarker };
  const forged = structuredClone(shell);
  forged.run.nodes["build.interior"] = { ...pending.run.nodes["build.shell"], nodeId: "build.interior", enabled: true };
  await assert.rejects(step(forged, "build.interior", "configure", { config: { maxRetries: 4 } }, live), /Unknown workflow instance build.interior/);
  await assert.rejects(step(shell, "review.g2", "configure", { graph }), /current shell committed by G2/);
  await assert.rejects(step(shell, "plan.rooms", "configure", { graph }, live), /Unknown workflow node/);
  assert.equal((await step(shell, "review.g2", "configure", { graph: { ...graph, edges: graph.edges.filter(edge => edge.from !== "review.interior") } }, live)).run.currentInstance, "plan.rooms");
  let extended = await step(shell, "review.g2", "configure", { graph }, live);
  assert.equal(extended.run.currentInstance, "plan.rooms");
  const retries = { config: { maxRetries: 4 } };
  await assert.rejects(step(extended, "build.interior", "configure", retries), /current shell committed by G2/);
  await assert.rejects(step(extended, "build.interior", "configure", retries, { ...live, caller: "provider" }), /Studio user/);
  await assert.rejects(step(extended, "review.g2", "configure", retries, live), /configuration is fixed/);
  await assert.rejects(step(extended, "build.interior", "configure", { config: { engine: "legacy_v1" } }, live), /scoped_v2/);
  await assert.rejects(step(extended, "plan.rooms", "configure", { config: { breakpoint: false } }, live), /human permits/);
  await assert.rejects(step(extended, "plan.rooms", "configure", { config: { enabled: false } }, live), /config.enabled: unknown field/);
  extended = await step(extended, "build.interior", "configure", retries, live);
  extended = await step(extended, "review.interior", "configure", { config: { inspection: { doorSweep: "warning" } } }, live);
  assert.equal(extended.run.nodes["build.interior"].maxRetries, 4);
  assert.equal(extended.run.nodes["review.interior"].inspection.doorSweep, "warning");
  const historical = { ...shell };
  delete historical.strictShell;
  assert.equal((await step(historical, "review.g2", "configure", { graph }, live)).run.currentInstance, "plan.rooms");
  await assert.rejects(step(extended, "review.g2", "rollback", {}, live), /detach the strict interior/);
  await assert.rejects(step(extended, "plan.rooms", "start", {}, { approvedShellMarker: "other" }), /current shell committed by G2/);
  const started = await step(extended, "plan.rooms", "start", {}, live);
  const fixture = workflowFixture();
  const shellLock = { ...fixture.shellLock, baseMarker: live.approvedShellMarker };
  const scene = { ...fixture.accepted, shellLock, scopeLock: { ...shellLock, scopeId: "root" } };
  const interior = { ...fixture.interior, baseMarker: shellLock.baseMarker,
    permits: fixture.interior.permits.map(permit => ({ ...permit, baseMarker: shellLock.baseMarker })) };
  const context = { size, projectId: "project", revision: 1, projectBounds: box(0, 0, 0, 11, 9, 11), blocks: [], writeRange: null };
  started.run.artifacts["palette.roles"] = (await executeWorkflowNode({}, context, new SceneHistory(), started.run, "palette.roles",
    { bindings: { "@wall": "minecraft:bricks" } })).artifact;
  await assert.rejects(executeWorkflowNode({}, context, new SceneHistory([], [], { ...scene, scopeLock: undefined }),
    started.run, "plan.rooms", { interior }), /approved G2 shell/);
  const wrong = { ...interior, permits: interior.permits.map(permit => ({ ...permit, baseMarker: "other" })) };
  await assert.rejects(step(started, "plan.rooms", "submit", { artifact: { nodeId: "plan.rooms", interior: wrong } }, live), /approved exterior shell/);
  const planned = await executeWorkflowNode({}, context, new SceneHistory([], [], scene), started.run, "plan.rooms", { interior });
  const review = await step(started, "plan.rooms", "submit", { artifact: planned.artifact }, { ...live, sceneMarker: "interior-layout" });
  const ready = await step(review, "plan.rooms", "approve", {}, live);
  const candidate = { ...ready.run.artifacts["build.shell"].candidate, nodeId: "build.interior", candidateId: "interior-candidate", baseMarker: ready.run.baseMarker };
  const constructed = await submit(ready, { nodeId: "build.interior", candidate }, live);
  const artifact = { nodeId: "review.interior", report: { ...pass(candidate.candidateId).report, nodeId: "review.interior" } };
  const inspected = await submit(constructed, artifact, live);
  const repaired = await step(inspected, "build.interior", "rerun", { partIds: ["new-room"] }, live);
  assert.equal(repaired.run.currentInstance, "build.interior");
  assert.equal(repaired.run.nodes["plan.rooms"].status, "succeeded");
  assert.equal(repaired.strictShell.marker, live.approvedShellMarker);
  const complete = await step(inspected, "review.interior", "approve", {}, { ...live, sceneMarker: "rooms-built" });
  assert.equal(complete.run.currentInstance, null);
  assert.deepEqual(complete.strictShell, shell.strictShell);
  await assert.rejects(step(complete, "review.g2", "configure", { graph: shell.run.graph }, live), /Roll back the applied workflow output/);
});
