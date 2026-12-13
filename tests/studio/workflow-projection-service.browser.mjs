import assert from "node:assert/strict";
import { test } from "node:test";
import { workflow as workflowTools } from "../../apps/relay/catalog.mjs";
import { viteFsUrl } from "../support/test-host.mjs";
import { sandbox } from "./workflow-service-harness.mjs";

const graph = {
  instances: ["shell", "rooms"].flatMap(branch => [
    { id: `brief.${branch}`, typeId: "brief", config: {} },
    { id: `palette.${branch}`, typeId: "palette", config: {} },
  ]),
  edges: ["shell", "rooms"].map(branch => ({ from: `brief.${branch}`, to: `palette.${branch}`, type: "SEMANTIC_PLAN" })),
};

for (const compact of [false, true]) {
  test(`a live layout approval receipt can guard construction and replay (compact=${compact})`, async t => {
    const { page } = await sandbox(t);
    const result = await page.evaluate(async compact => {
      await seed(undefined, false, []);
      scope.live = true;
      await create(plannedWholeGraph());
      await step("plan.plot", "execute", (await readRun()).run.nodeContract.exampleInput);
      const approval = { ...await args("plan.plot", "approve"), compact };
      const receipt = await invoke("workflow.step", approval, "user");
      const build = await invoke("workflow.step", { expectedProjectId: approval.expectedProjectId,
        expectedRevision: receipt.revision, expectedContextRevision: receipt.contextRevision,
        runId: receipt.run.runId, expectedRunVersion: receipt.run.runVersion, opId: crypto.randomUUID(),
        nodeId: "build.whole", action: "execute", input: { jobs: [{ partId: "floor", code: 'voxel.block(0,0,0,"stone")' }] } });
      return { approval, receipt, build, replay: await invoke("workflow.step", approval, "user") };
    }, compact);
    assert.equal(result.receipt.revision, result.approval.expectedRevision + 1);
    assert.equal(result.receipt.contextRevision, result.approval.expectedContextRevision + 1);
    assert.equal(result.build.run.currentInstance, "review.finish");
    assert.deepEqual(result.replay, result.receipt);
  });
}

function matchesFull(compact, full, projectId) {
  assert.deepEqual(compact.guards, { projectId, revision: full.revision, contextRevision: full.contextRevision });
  assert.equal(compact.status, full.status);
  assert.deepEqual(compact.stopReason, full.stopReason);
  const { run } = compact;
  assert.deepEqual(Object.keys(run).filter(key => key !== "candidateId").sort(),
    ["availableCommands", "currentInstance", "currentNode", "graphFingerprint", "nodeContract", "runId", "runVersion"]);
  assert.match(run.graphFingerprint, /^[a-f0-9]{64}$/u);
  for (const key of ["runId", "runVersion", "candidateId", "currentInstance", "availableCommands"]) assert.deepEqual(run[key], full.run[key], key);
  assert.deepEqual(run.nodeContract, full.run.nodeContract ?? null);
  const node = full.run.nodes[run.currentInstance];
  const expected = node && Object.fromEntries(["typeId", "config", "status", "attempt"].map(key => [key, node[key]]));
  assert.deepEqual(run.currentNode, expected ? { ...expected, id: run.currentInstance } : null);
}

test("compact snapshots keep caller permissions, guards and contracts across guarded writes", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed(undefined, false, []);
    const empty = await invoke("workflow.get", { compact: true });
    const fullEmpty = await invoke("workflow.get", { compact: false });
    const reject = promise => promise.then(() => "", error => error.message);
    const invalid = [];
    for (const page of ["layout", "review", "assessment", "protocolPage", "projectionNodeId"]) {
      for (const compact of [true, false]) invalid.push(await reject(invoke("workflow.get", { [page]: {}, compact })));
    }
    const invalidType = await reject(invoke("workflow.get", { compact: null }));
    await create(plannedWholeGraph(), { humanApproval: true });
    scope.live = true;
    const read = async caller => [await invoke("workflow.get", { compact: true }, caller), await invoke("workflow.get", {}, caller)];
    const stepFrom = (snapshot, command, input, opId = crypto.randomUUID()) => {
      const { projectId, revision, contextRevision } = snapshot.guards;
      return { expectedProjectId: projectId, expectedRevision: revision, expectedContextRevision: contextRevision,
        runId: snapshot.run.runId, expectedRunVersion: snapshot.run.runVersion, nodeId: command.nodeId, action: command.action,
        input, opId, compact: true };
    };
    const command = ({ run }, action, operation) => run.availableCommands.find(row =>
      row.nodeId === run.currentInstance && row.action === action && row.operation === operation);
    const [initial] = await read("mcp");
    const request = stepFrom(initial, command(initial, "execute"), initial.run.nodeContract.exampleInput);
    const invalidStepType = await reject(invoke("workflow.step", { ...request, compact: 1 }));
    const invalidCore = await invoke("workflow.step", { ...request, input: { compact: true } });
    const [first, concurrent] = await Promise.all([invoke("workflow.step", request, "mcp", undefined, "owner"),
      invoke("workflow.step", request, "mcp", undefined, "owner")]);
    const conflict = await reject(invoke("workflow.step", { ...request, compact: false }, "mcp", undefined, "owner"));
    const foreignReplay = await reject(invoke("workflow.step", request, "mcp", undefined, "other-owner"));
    const active = await Promise.all(["user", "mcp", "provider"].map(read));
    const [user] = active[0];
    const approval = stepFrom({ ...user, guards: first.guards }, command(user, "approve"), user.run.nodeContract.approve.exampleInput);
    const second = await invoke("workflow.step", approval, "user");
    const fullSecond = await invoke("workflow.get", {}, "user");
    const replay = await invoke("workflow.step", request, "mcp", undefined, "owner");
    const fullFalse = await invoke("workflow.get", { compact: false }, "user");
    const loser = await reject(invoke("workflow.step", { ...approval, opId: crypto.randomUUID() }, "user"));
    await edit();
    const stale = await read("user");
    const { workflowDigest } = await import("/src/workflowRunState.ts");
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const start = await libraryStorage().get("workflowReceipts",
      JSON.stringify([first.guards.projectId, "workflow-start:" + await workflowDigest(request.opId)]));
    return { empty, fullEmpty, invalid, invalidType, invalidStepType, invalidCore, initial, first, concurrent, conflict, foreignReplay, start: start.start,
      active, second, fullSecond, fullFalse, replay, loser, stale };
  });
  const { empty, invalid, active, initial, first, second, fullSecond } = result;
  const { revision, contextRevision } = result.fullEmpty;
  assert.deepEqual(empty, { status: "ready", revision, contextRevision,
    guards: { projectId: "test-project", revision, contextRevision }, run: null });
  assert.deepEqual(result.fullEmpty, { status: "ready", revision, contextRevision, run: null, protocol: null });
  assert.equal(invalid.length, 10);
  for (const message of invalid) assert.match(message, /Choose one workflow page/);
  assert.match(result.invalidType, /compact must be a boolean/);
  assert.match(result.invalidStepType, /compact must be a boolean/);
  assert.match(result.invalidCore.error.message, /compact.*Unexpected workflow field/);
  assert.equal(result.invalidCore.delta, undefined);
  for (const [compact, full] of [...active, result.stale, [first, active[1][1]], [second, fullSecond]]) matchesFull(compact, full, "test-project");
  assert.equal(result.stale[0].run.currentNode.status, "stale");
  assert.ok(active[0][0].run.availableCommands.some(command => command.action === "approve"));
  for (const [compact] of active.slice(1)) assert.ok(!compact.run.availableCommands.some(command => command.action === "approve"));
  assert.deepEqual(first.delta, { nodeId: "plan.plot", action: "execute", fromRunVersion: initial.run.runVersion,
    toRunVersion: initial.run.runVersion + 2, changedNodes: [{ id: "plan.plot", status: "awaiting_review", attempt: 1 }],
    changedArtifactNodeIds: ["plan.plot"] });
  assert.equal(second.delta.fromRunVersion, first.delta.toRunVersion);
  assert.deepEqual(Object.keys(result.start).sort(), ["graphFingerprint", "nodes", "runVersion"]);
  assert.equal(result.start.runVersion, first.delta.fromRunVersion);
  assert.equal(result.start.graphFingerprint, first.run.graphFingerprint);
  assert.equal(second.guards.revision, first.guards.revision + 1);
  assert.equal(second.guards.contextRevision, first.guards.contextRevision + 1);
  assert.equal(second.run.graphFingerprint, initial.run.graphFingerprint);
  assert.deepEqual(result.fullFalse, fullSecond);
  assert.deepEqual(result.replay, first);
  assert.deepEqual(result.concurrent, first);
  assert.match(result.conflict, /different arguments/);
  assert.match(result.foreignReplay, /different arguments/);
  assert.match(result.loser, /changed/);
});

test("compact graph and mode steps report stable membership deltas and new guards", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async graph => {
    await seed(undefined, false, []);
    await create(graph);
    await step("brief.shell", "execute", { plan: { brief: "shell", style: "plain", components: ["wall"], roles: ["@wall"] } });
    const before = await invoke("workflow.get", { compact: true }, "user");
    const revised = { instances: graph.instances.filter(({ id }) => id.endsWith(".rooms")),
      edges: graph.edges.filter(edge => edge.from.endsWith(".rooms")) };
    const request = { ...await args("brief.rooms", "configure", { graph: revised }), compact: true };
    const configured = await invoke("workflow.step", request, "user");
    const configureFull = await invoke("workflow.get", {}, "user");
    const mode = async (state, mode) => {
      const { projectId, revision, contextRevision } = state.guards;
      const { nodeId, action, operation } = state.run.availableCommands.find(command => command.operation === "mode");
      return invoke("workflow.step", { expectedProjectId: projectId, expectedRevision: revision, expectedContextRevision: contextRevision,
        runId: state.run.runId, expectedRunVersion: state.run.runVersion, nodeId, action,
        input: { operation, mode }, compact: true, opId: crypto.randomUUID() }, "user");
    };
    const strict = await mode(configured, "strict_replication");
    const strictFull = await invoke("workflow.get", {}, "user");
    const free = await mode(strict, "free");
    const freeFull = await invoke("workflow.get", {}, "user");
    return { before, configured, configureFull, strict, strictFull, free, freeFull };
  }, graph);
  const { before, configured, configureFull, strict, strictFull, free, freeFull } = result;
  for (const [compact, full] of [[configured, configureFull], [strict, strictFull], [free, freeFull]]) matchesFull(compact, full, "test-project");
  assert.notEqual(configured.run.graphFingerprint, before.run.graphFingerprint);
  assert.equal(configured.delta.graphChanged, true);
  assert.deepEqual(configured.delta.removedNodeIds, ["brief.shell", "palette.shell"]);
  assert.deepEqual(configured.delta.removedArtifactNodeIds, ["brief.shell"]);
  assert.equal(strict.run.graphFingerprint, configured.run.graphFingerprint);
  assert.equal(strict.delta.operation, "mode");
  assert.deepEqual(strict.delta.changedNodes, []);
  assert.deepEqual(strict.run.availableCommands.map(command => command.operation), ["mode"]);
  assert.equal(strict.guards.revision, configured.guards.revision + 1);
  assert.equal(free.guards.revision, strict.guards.revision + 1);
  assert.ok(free.run.availableCommands.some(command => command.action === "execute"));
});

test("compact issue samples prioritize blocking evidence and retain actionable finding IDs", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const { workflowCompactReview } = await import("/src/workflowCompactDto.ts");
    const { workflowViewLimit } = await import("/src/workflowSavedViews.ts");
    const bounds = { min: { x: 0, y: 1, z: 2 }, max: { x: 2, y: 3, z: 4 } };
    const issues = ["warning", "error", "unknown", "error", "error", "error"].map((severity, index) => ({
      rule: "stair_headroom", repairNode: "build.interior", severity, bounds, partId: String(index),
      message: "Larger report diagnostics", positions: [bounds.min], repairPositions: [bounds.max],
    }));
    const views = Array.from({ length: workflowViewLimit + 1 }, (_, index) => ({ viewId: "view-" + index, eye: bounds.min }));
    return { limit: workflowViewLimit, review: workflowCompactReview({ nodeId: "review.interior", candidateId: "candidate", issues, views },
      [{ issueIndex: 3, findingId: "bound-finding" }], { eligible: false }) };
  });
  const { review, limit } = result;
  assert.equal(review.issueCount, 6);
  assert.deepEqual(review.issues.map(({ partId }) => partId), ["1", "3", "4"]);
  assert.deepEqual(review.issues.map(({ findingId }) => findingId), [undefined, "bound-finding", undefined]);
  for (const issue of review.issues) {
    const fields = ["bounds", "partId", "repairNode", "rule", "severity"];
    if (issue.findingId) fields.push("findingId");
    assert.deepEqual(Object.keys(issue).sort(), fields.sort());
  }
  assert.deepEqual(review.viewIds, Array.from({ length: limit }, (_, index) => "view-" + index));
});

test("branch views preserve write authority and archive against their frozen head", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async graph => {
    const { archiveWorkflowRun, readArchivedWorkflowProjection } = await import("/src/workflowStorage.ts");
    const plan = branch => ({ brief: branch, style: "plain", components: [branch], roles: [`@${branch}`] });
    const execute = async (nodeId, input) => {
      const result = await fullStep(nodeId, "execute", input);
      if (result.run?.nodes[nodeId].status !== "succeeded") throw new Error(JSON.stringify(result.error ?? result.run?.nodes[nodeId]));
    };
    await seed(undefined, false, []);
    await create(graph);
    await execute("brief.shell", { plan: plan("shell") });
    await execute("palette.shell", { bindings: { "@shell": "minecraft:stone" } });
    await execute("brief.rooms", { plan: plan("rooms") });
    const active = await readRun();
    const selected = await invoke("workflow.get", { projectionNodeId: "palette.shell" });
    const repeated = await readRun();
    await execute("palette.rooms", { bindings: { "@rooms": "minecraft:oak_planks" } });
    const complete = await readRun();
    const { projectId, runId, runVersion } = complete.run;
    await archiveWorkflowRun(projectId, runVersion);
    const closed = await readRun();
    const archive = await readArchivedWorkflowProjection(projectId, runId, "palette.rooms");
    await edit();
    await create();
    const reopened = await readRun();
    const archiveAfterEdit = await readArchivedWorkflowProjection(projectId, runId, "palette.rooms");
    return { active, selected, repeated, complete, closed, archive, reopened, archiveAfterEdit };
  }, graph);

  const { active, selected, repeated, complete, closed, archive, reopened, archiveAfterEdit } = result;
  assert.deepEqual(active, repeated);
  assert.equal(active.run.currentInstance, "palette.rooms");
  assert.equal(active.protocol.projectionNodeId, active.run.nodeContract.nodeId);
  assert.equal(active.protocol.planSourceId, "brief.rooms");
  assert.deepEqual(Object.keys(active.run.nodeContract.exampleInput.bindings), ["@rooms"]);
  assert.equal(selected.run.currentInstance, active.run.currentInstance);
  assert.deepEqual(selected.run.availableCommands, active.run.availableCommands);
  assert.deepEqual(selected.run.nodeContract, active.run.nodeContract);
  assert.equal(selected.protocol.projectionNodeId, selected.run.projectionContract.nodeId);
  assert.equal(selected.protocol.planSourceId, "brief.shell");
  assert.deepEqual(Object.keys(selected.run.projectionContract.exampleInput.bindings), ["@shell"]);
  assert.equal(complete.run.currentInstance, null);
  assert.equal(complete.protocol.brief.plan, null);
  assert.deepEqual(complete.protocol.selectableNodeIds, graph.instances.map(node => node.id));
  assert.equal(closed.run, null);
  assert.equal(closed.protocol, null);
  assert.equal(archive.projectionStatus, "historical");
  assert.equal(archive.planSourceId, "brief.rooms");
  assert.notEqual(reopened.protocol.base.revision, archive.base.revision);
  assert.deepEqual(archiveAfterEdit, archive);
});

test("oversized projections carry the selected view across page reads", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async ({ graph, fixture }) => {
    await seed(undefined, false, []);
    graph.instances.push(...Array.from({ length: 190 }, (_, i) => ({ id: `brief.extra-${i}`, typeId: "brief", config: {} })));
    await create(graph);
    const components = Array.from({ length: 64 }, (_, i) => "房".repeat(250) + i);
    const planned = await fullStep("brief.shell", "execute", { plan: { brief: "Shell " + "建".repeat(1_500), style: "plain", components, roles: ["@shell"] } });
    if (planned.run?.nodes["brief.shell"].status !== "succeeded") throw new Error(JSON.stringify(planned.error ?? planned.run?.nodes["brief.shell"]));
    await (await import(fixture)).installReader();
    await reader.publish();
    const before = reader.counters.runs;
    const selected = await reader.get({ projectionNodeId: "palette.shell" });
    const { protocolPage } = selected;
    if (!protocolPage) throw new Error("Expected selected projection to paginate");
    const pages = await readProtocolPages(protocolPage, reader.get);
    if (reader.counters.runs !== before) throw Error("Warm protocol pages loaded a run payload");
    const reject = cursor => reader.get({ protocolPage: cursor }).then(() => "", error => error.message);
    const retargeted = await reject({ ...protocolPage, projectionNodeId: "palette.rooms" });
    await step("palette.shell", "execute", { bindings: { "@shell": "minecraft:stone" } });
    await reader.publish();
    const expired = await reject(protocolPage);
    return { selected, pages, retargeted, expired, components,
      readBytes: new TextEncoder().encode(JSON.stringify(selected)).length };
  }, { graph, fixture: viteFsUrl(new URL("./workflow-read-fixture.mjs", import.meta.url)) });

  assert.equal(result.selected.protocol, null);
  assert.equal(result.selected.protocolPage.projectionNodeId, "palette.shell");
  assert.equal(result.pages.value.projectionNodeId, "palette.shell");
  assert.deepEqual(result.pages.value.brief.plan.components, result.components);
  assert.ok(result.pages.pages > 1);
  assert.ok(result.readBytes <= workflowTools.limits.readBytes);
  assert.ok(result.pages.maxPageBytes <= workflowTools.limits.readBytes);
  assert.match(result.retargeted, /expired/);
  assert.match(result.expired, /expired/);
});
