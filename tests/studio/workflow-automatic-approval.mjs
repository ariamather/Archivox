import assert from "node:assert/strict";
import { test } from "node:test";
import { assertAdvanceReason, openPage, sandbox } from "./workflow-service-harness.mjs";
import { build, floating, grounded, hardReviewGraph, offered, plot, review } from "./workflow-review-verdict-helpers.mjs";

async function pendingReview(page, { connected = true, maxRetries, jobs = floating } = {}) {
  const graph = hardReviewGraph();
  if (!connected) graph.edges = graph.edges.filter(edge => !(edge.from === review && edge.to === build && edge.type === "INSPECTION_REPORT"));
  return page.evaluate(async ({ graph, plot, build, review, maxRetries, jobs }) => {
    await seed(undefined, false, []);
    await create(graph);
    if (maxRetries !== undefined) await step(build, "configure", { maxRetries }, "user");
    await step(plot);
    await step(plot, "approve", {}, "mcp");
    await step(build, "execute", jobs);
    return fullStep(review);
  }, { graph, plot, build, review, maxRetries, jobs });
}

test("automatic layout approval races on the run and project head and replays the single winning edit", async t => {
  const { context, page } = await sandbox(t);
  const other = await openPage(context);
  const request = await page.evaluate(async () => {
    await seed(undefined, false, []);
    await create(plannedWholeGraph());
    await step("plan.plot");
    return args("plan.plot", "approve", {});
  });
  await other.evaluate(() => reload());
  let arrived = 0, release;
  const ready = new Promise(resolve => { release = resolve; });
  await Promise.all([page, other].map(async tab => {
    await tab.exposeFunction("raceLayout", () => {
      if (++arrived === 2) release();
      return ready;
    });
    await tab.evaluate(async () => {
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const db = libraryStorage(), commit = db.commitProject;
      db.commitProject = async request => {
        db.commitProject = commit;
        await raceLayout();
        return commit.call(db, request);
      };
    });
  }));
  const otherRequest = { ...request, opId: request.opId + "-contender" };
  const race = await Promise.allSettled([page.evaluate(request => invoke("workflow.step", request, "user"), request),
    other.evaluate(request => invoke("workflow.step", request, "user"), otherRequest)]);
  const winner = race.findIndex(result => result.status === "fulfilled");
  assert.ok(winner >= 0);
  assert.equal(race[1 - winner].status, "rejected");
  assert.match(race[1 - winner].reason.message, /Workflow or project changed/);
  const winningRequest = winner === 0 ? request : otherRequest;
  const cold = await openPage(context);
  const saved = await cold.evaluate(async winningRequest => {
    await reload();
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const row = await libraryStorage().get("workflowRuns", read().projectId);
    const replay = await invoke("workflow.step", winningRequest, "user");
    const differentCaller = await invoke("workflow.step", winningRequest, "mcp").then(() => "", e => e.message);
    return { replay, differentCaller, audit: row.execution.history, revision: read().revision, cursor: read().timeline.position };
  }, winningRequest);
  assert.deepEqual(saved.replay, race[winner].value);
  assert.match(saved.differentCaller, /different arguments/);
  assert.equal(saved.revision, request.expectedRevision + 1);
  assert.equal(saved.cursor, 1);
  assert.equal(saved.audit.length, 1);
  assert.deepEqual(saved.audit[0].approval, { actor: { kind: "system", actorId: "workflow-auto" }, caller: "user", basis: "layout" });
});

test("automatic approval stops at a changed project and only the Studio user can reconcile the layout", async t => {
  const { context, page } = await sandbox(t);
  const other = await openPage(context);
  const request = await page.evaluate(async () => {
    await seed(undefined, false, []);
    await create(plannedWholeGraph());
    await step("plan.plot");
    return args("plan.plot", "approve", {});
  });
  await other.evaluate(async () => {
    await reload();
    await edit([{ x: 31, y: 0, z: 31, state: "minecraft:stone" }]);
  });
  const result = await page.evaluate(async request => {
    const { loadProject } = await import("/src/storage.ts");
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const deny = promise => promise.then(() => "", e => e.message);
    const staleGuard = await deny(invoke("workflow.step", request, "provider"));
    await reload();
    const before = await persisted();
    const stale = await readRun();
    const user = await invoke("workflow.get", {}, "user");
    const stopped = await driveWorkflow({ caller: "user" });
    const denied = await deny(step("plan.plot", "approve", {}, "provider"));
    const untouched = await persisted();
    const reconciled = await step("plan.plot", "approve", {}, "user");
    const project = await loadProject(read().projectId);
    const row = await libraryStorage().get("workflowRuns", project.id);
    return { staleGuard, before, stale, user, stopped, denied, untouched, reconciled, blocks: read().blocks,
      author: project.snapshot.entryMeta.at(-1).meta.author, approval: row.execution.history.at(-1).approval };
  }, request);
  assert.match(result.staleGuard, /Workflow or project changed/);
  assert.equal(result.stale.stopReason.code, "stale_workflow");
  assert.equal(offered(result.stale, plot, "approve"), undefined);
  assert.ok(offered(result.user, plot, "approve"));
  assert.equal(result.user.run.nodeContract.approve.requiresHuman, true);
  assertAdvanceReason(result.stopped, "conflict");
  assert.deepEqual(result.stopped.writes, []);
  assert.deepEqual(result.stopped.requests, []);
  assert.match(result.denied, /saved workflow scene is stale/);
  assert.deepEqual(result.untouched, result.before);
  assert.equal(result.reconciled.run.nodes[plot].status, "succeeded");
  assert.equal(result.author, "user");
  assert.equal(result.approval, undefined);
  assert.deepEqual(result.blocks, [{ x: 31, y: 0, z: 31, state: "minecraft:stone" }]);
});

test("automatic review uses exact part feedback and persists candidate-bound structural acceptance", async t => {
  const { context, page } = await sandbox(t);
  const first = await pendingReview(page);
  assert.equal(first.status, "awaiting_review");
  assert.deepEqual(first.run.reviewRepair, { nodeId: review, action: "rerun", input: { partIds: ["beam"] } });
  const prepared = await page.evaluate(async ({ first, build, review, grounded }) => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const readRow = () => libraryStorage().get("workflowRuns", read().projectId);
    const deny = promise => promise.then(reply => reply.error?.message ?? "", e => e.message);
    const oldId = first.protocol.candidate.candidateId;
    const before = await readRow();
    const deniedHard = await deny(step(review, "approve", { candidateId: oldId }));
    const afterDenial = await readRow();
    const { nodeId, action, input } = first.run.reviewRepair;
    const rerun = await fullStep(nodeId, action, input);
    await step(build, "execute", grounded);
    await step(review);
    const eligible = await readRun();
    const candidateId = eligible.protocol.candidate.candidateId;
    const expired = await deny(step(review, "approve", { candidateId: oldId }, "provider"));
    const missing = await deny(step(review, "approve", {}, "user"));
    const forged = await deny(step(review, "approve", { candidateId, approvedBy: "workflow-auto" }, "mcp"));
    const request = await args(review, "approve", { candidateId });
    host.previews = () => new Map([["test:replacement", { models: [] }]]);
    const resourceChanged = await deny(invoke("workflow.step", request, "provider"));
    const changed = await readRun();
    let reads = 0;
    host.previews = () => ++reads === 1 ? undefined : new Map([["test:replacement", { models: [] }]]);
    const changedBeforeCommit = await deny(invoke("workflow.step", request, "provider"));
    delete host.previews;
    return { unchanged: JSON.stringify(before) === JSON.stringify(afterDenial), deniedHard, rerun, eligible, expired,
      missing, forged, request, resourceChanged, changed, changedBeforeCommit, blocks: read().blocks, renders: calls.renders.length };
  }, { first, build, review, grounded });
  assert.equal(prepared.unchanged, true);
  assert.match(prepared.deniedHard, /Hard inspection findings/);
  assert.deepEqual(prepared.rerun.run.nodes[build].stalePartIds, ["beam"]);
  assert.match(prepared.expired, /expired/);
  assert.match(prepared.missing, /candidateId/);
  assert.match(prepared.forged, /Unexpected workflow field/);
  assert.match(prepared.resourceChanged, /inspection resources have changed/);
  assert.match(prepared.changedBeforeCommit, /inspection resources have changed/);
  assert.ok(!prepared.changed.run.nodeContract.approve?.allowedVerdicts.includes("pass"));
  assert.deepEqual(prepared.eligible.run.nodeContract.approve.exampleInput, prepared.request.input);
  assert.deepEqual(prepared.blocks, []);
  assert.equal(prepared.renders, 0);

  const cold = await openPage(context);
  const committed = await cold.evaluate(async ({ request, review }) => {
    await reload();
    const before = read();
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const accepted = await invoke("workflow.step", request, "provider");
    const row = await libraryStorage().get("workflowRuns", before.projectId);
    const replay = await invoke("workflow.step", request, "provider");
    const next = read();
    return { accepted, replay, blocks: next.blocks, revisionDelta: next.revision - before.revision,
      cursorDelta: next.timeline.position - before.timeline.position,
      audit: row.execution.history.at(-1).approval, receipt: row.execution.accepted[review] };
  }, { request: prepared.request, review });
  assert.equal(committed.accepted.status, "succeeded");
  assert.deepEqual(committed.replay, committed.accepted);
  assert.equal(committed.revisionDelta, 1);
  assert.equal(committed.cursorDelta, 1);
  assert.equal(committed.blocks.length, 1);
  assert.deepEqual(committed.audit, { actor: { kind: "system", actorId: "workflow-auto" }, caller: "provider", basis: "structural",
    candidateId: prepared.request.input.candidateId, resourceFingerprint: prepared.eligible.protocol.review.report.resourceFingerprint });
  assert.deepEqual(committed.receipt.approval, committed.audit);
  assert.deepEqual(committed.accepted.run.artifacts[review].approval, committed.audit);
});

test("automatic ordinary repair uses the published producer fallback and stops at the saved retry limit", async t => {
  const { context, page } = await sandbox(t);
  const first = await pendingReview(page, { connected: false, maxRetries: 1 });
  assert.equal(first.status, "awaiting_review");
  assert.deepEqual(first.run.reviewRepair, { nodeId: build, action: "rerun", input: {} });
  const cold = await openPage(context);
  const result = await cold.evaluate(async ({ build, review, floating }) => {
    await reload();
    const driven = await driveWorkflow({ resolveInput: ({ commands, nodeId }) => {
      if (nodeId === build) return { command: commands[0], input: floating };
    } });
    const checked = driven.result.state;
    if (driven.result.reason !== "human") return { driven };
    const before = await persisted();
    const denied = await step(build, "rerun");
    const refused = await step(review, "approve", { candidateId: checked.protocol.candidate.candidateId }, "provider");
    const stopped = await driveWorkflow();
    return { driven, stopped, checked, denied, refused, before, after: await persisted(), summary: await readRun(), blocks: read().blocks };
  }, { build, review, floating });
  assertAdvanceReason(result.driven, "human");
  assert.deepEqual(result.driven.writes.map(({ nodeId, action, input }) => [nodeId, action, input]),
    [[build, "rerun", {}], [build, "execute", floating], [review, "execute", {}]]);
  assert.deepEqual(result.driven.requests, [build, review]);
  assert.notEqual(first.protocol.candidate.candidateId, result.checked.protocol.candidate.candidateId);
  assert.equal(result.stopped.result.reason, "human");
  assert.deepEqual(result.stopped.writes, []);
  assert.deepEqual(result.stopped.requests, []);
  assert.equal(result.checked.status, "waiting_for_user");
  assert.equal(result.summary.status, "waiting_for_user");
  assert.equal(result.summary.stopReason.code, "retry_exhausted");
  assert.equal(result.summary.run.nodes[review].status, "awaiting_review");
  assert.equal(result.summary.run.reviewRepair, undefined);
  assert.equal(offered(result.summary, build, "rerun"), undefined);
  assert.equal(offered(result.summary, review, "approve"), undefined);
  assert.match(result.denied.error.message, /retry limit reached/);
  assert.match(result.refused.error.message, /Hard inspection findings/);
  for (const refusal of [result.denied, result.refused]) {
    assert.equal(refusal.stopReason.code, "retry_exhausted");
    assert.equal(refusal.error.recovery.retryable, false);
    assert.equal(refusal.error.recovery.next, "studio");
    assert.equal(refusal.run.runVersion, result.before.runVersion);
  }
  assert.deepEqual(result.before, result.after);
  assert.deepEqual(result.blocks, []);
});
