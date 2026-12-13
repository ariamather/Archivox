import assert from "node:assert/strict";
import { test } from "node:test";
import { authoredShellGraph } from "./workflow-semantic-fixtures.mjs";
import { openPage, sandbox } from "./workflow-service-harness.mjs";

test("an explicit graph edit is atomic, survives reload, and replays its guarded receipt after contention", async t => {
  const { page, context } = await sandbox(t);
  const other = await openPage(context);
  const graph = authoredShellGraph({ roles: true });
  await page.evaluate(async graph => { await seed(); await create(graph); }, graph);
  await other.evaluate(() => reload());
  const invalid = await page.evaluate(async graph => {
    const before = await persisted();
    graph.edges.push({ from: "review.interior", to: "build.shell", type: "CANDIDATE_SCENE" });
    const denied = await step("plan.brief", "configure", { graph }, "user").then(() => "", error => error.message);
    return { before, after: await persisted(), denied };
  }, graph);
  assert.match(invalid.denied, /CANDIDATE_SCENE|incompatible/);
  assert.deepEqual(invalid.before, invalid.after);

  const edits = [authoredShellGraph({ roles: true, interior: false }), authoredShellGraph({ roles: true, layoutFeedback: true })];
  const tabs = [page, other];
  const requests = await Promise.all(tabs.map((tab, i) => tab.evaluate(graph =>
    args("plan.brief", "configure", { graph }), edits[i])));
  const results = await Promise.allSettled(tabs.map((tab, i) => tab.evaluate(request =>
    invoke("workflow.step", request, "user"), requests[i])));
  const winners = results.flatMap((result, i) => result.status === "fulfilled" ? [i] : []);
  assert.equal(winners.length, 1);
  const [winner] = winners, request = requests[winner];
  assert.match(results[1 - winner].reason.message, /changed/);
  const reopened = await openPage(context);
  await reopened.evaluate(() => reload());
  const saved = await reopened.evaluate(async () => ({
    row: await persisted(), user: await invoke("workflow.get", {}, "user"), agent: await readRun(),
  }));
  assert.deepEqual(saved.row.graph, request.input.graph);
  assert.deepEqual(saved.user.run.connections, request.input.graph.edges);
  assert.deepEqual(saved.user.run.instances.map(({ id }) => id).sort(), request.input.graph.instances.map(({ id }) => id).sort());
  assert.ok(saved.user.run.instances.every(({ enabled }) => enabled));
  assert.equal(saved.user.run.currentInstance, "plan.brief");
  assert.equal(saved.user.run.nodeContract.nodeId, "plan.brief");
  assert.deepEqual(saved.user.run.availableCommands.filter(({ action }) => action === "execute"), saved.agent.run.availableCommands);
  assert.ok(saved.user.run.availableCommands.some(command => command.operation === "mode"));
  assert.equal(saved.row.runVersion, request.expectedRunVersion + 1);

  const replay = await reopened.evaluate(async ({ request, graph }) => {
    await step("plan.brief", "configure", { graph }, "user");
    const before = await persisted();
    const receipt = await invoke("workflow.step", request, "user");
    const collision = await invoke("workflow.step", { ...request, input: { graph } }, "user").then(() => "", error => error.message);
    return { receipt, collision, before, after: await persisted() };
  }, { request, graph });
  assert.deepEqual(replay.receipt, results[winner].value);
  assert.match(replay.collision, /different arguments/);
  assert.deepEqual(replay.after, replay.before);
});

test("pending and applied layouts protect their graph inputs while the detached palette stays available to construction", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const graph = authoredShellGraph({ roles: true });
    const detached = { ...graph, edges: graph.edges.filter(({ to, type }) => to !== "plan.shell" || type !== "ROLE_PALETTE") };
    const configure = graph => step("plan.shell", "configure", { graph }, "user");
    const snapshot = async () => ({ project: read(), run: await persisted(), scene: scene() });
    const reject = promise => promise.then(() => "", error => error.message);
    await seed();
    await create(graph, { humanApproval: true });
    const bound = await bindHousePalette();
    const held = await configure(detached);
    const macro = starterMacro(read().size);
    const expanded = structuredClone(macro);
    expanded.guides[0].boxes[0].max.x = 33;
    const before = await snapshot();
    const draft = await step("plan.shell", "execute", { macro: expanded });
    const beforePending = await snapshot();
    const pending = await reject(configure(graph));
    const afterPending = await snapshot();
    await step("plan.shell", "rerun");
    await step("plan.shell", "execute", { macro });
    await approve("plan.shell");
    const beforeApplied = await snapshot();
    const applied = await reject(configure(graph));
    const afterApplied = await snapshot();
    await step("plan.shell", "rollback", {}, "user");
    const afterRollback = await snapshot();
    await configure(graph);
    await step("plan.shell", "execute", { macro });
    await approve("plan.shell");
    return { bound: bound.run, held: held.run, draft, before, beforePending, pending, afterPending, beforeApplied, applied, afterApplied,
      afterRollback, accepted: await persisted() };
  });
  assert.equal(result.held.nodes["palette.roles"].status, "succeeded");
  assert.deepEqual(result.held.artifacts["palette.roles"], result.bound.artifacts["palette.roles"]);
  assert.ok(result.held.connections.some(edge => edge.from === "palette.roles" && edge.to === "build.shell"));
  assert.equal(result.held.currentInstance, "plan.shell");
  assert.equal(result.draft.status, "waiting_for_user");
  assert.deepEqual(result.draft.run.artifacts["plan.shell"].requiredBounds, { width: 34, height: 32, length: 32 });
  assert.deepEqual(result.beforePending.project, result.before.project);
  assert.deepEqual(result.beforePending.scene, result.before.scene);
  assert.match(result.pending, /plan.shell|pending review/);
  assert.deepEqual(result.afterPending, result.beforePending);
  assert.match(result.applied, /roll back the applied workflow output/i);
  assert.deepEqual(result.afterApplied, result.beforeApplied);
  assert.deepEqual(result.afterRollback.scene, result.before.scene);
  assert.equal(result.accepted.nodes["plan.shell"].status, "succeeded");
  assert.equal(result.accepted.currentInstance, "build.shell");
});

test("pending candidates survive feedback wire edits and repair routes only while connected", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const reject = promise => promise.then(() => "", error => error.message);
    const snapshot = async () => ({ run: await persisted(), project: read(), scene: scene() });
    await seed();
    const drafted = await plan({ humanApproval: true });
    await approve("plan.shell");
    await buildHouse("build.shell");
    const graph = drafted.run.graph;
    const configure = graph => step("build.shell", "configure", { graph }, "user");
    const beforeCandidate = await snapshot();
    const withoutGate = { instances: graph.instances.filter(instance => !["review.shell", "plan.rooms", "build.interior", "review.interior"].includes(instance.id)),
      edges: graph.edges.filter(edge => ["plan.brief", "palette.roles", "plan.shell", "build.shell"].includes(edge.from) &&
        ["plan.brief", "palette.roles", "plan.shell", "build.shell"].includes(edge.to)) };
    const candidateDenied = await reject(configure(withoutGate));
    const afterCandidate = await snapshot();
    const split = { ...graph, edges: graph.edges.filter(({ from, to, type }) =>
      from !== "review.shell" || to !== "build.shell" || type !== "INSPECTION_REPORT") };
    await configure(split);
    const reviewed = await step("review.shell");
    const beforeRoute = await snapshot();
    const repair = () => step("review.shell", "approve", { verdict: "fail", feedback: "Repair" });
    const routeDenied = await reject(repair());
    const afterRoute = await snapshot();
    const reconnected = await configure(graph);
    const routed = await repair();
    return { beforeCandidate, candidateDenied, afterCandidate, reviewed, beforeRoute, routeDenied, afterRoute, reconnected, routed };
  });
  assert.match(result.candidateDenied, /gate|candidate|review/i);
  assert.deepEqual(result.afterCandidate, result.beforeCandidate);
  assert.match(result.routeDenied, /review.shell.*build.shell|feedback/);
  assert.deepEqual(result.afterRoute, result.beforeRoute);
  assert.equal(result.reviewed.run.nodes["review.shell"].status, "awaiting_review");
  assert.equal(result.reconnected.run.nodes["review.shell"].status, "awaiting_review");
  assert.deepEqual(result.reconnected.run.artifacts["review.shell"].report, result.reviewed.run.artifacts["review.shell"].report);
  assert.equal(result.routed.run.currentInstance, "build.shell");
  assert.equal(result.routed.run.feedback["build.shell"], "Repair");
});

test("an archived semantic shell can be renovated without repeating its exterior stages", async t => {
  const { page } = await sandbox(t);
  const evidence = await page.evaluate(async () => {
    const { archiveWorkflowRun, readArchivedWorkflowRun } = await import("/src/workflowStorage.ts");
    await seed();
    await create(authoredShellGraph({ roles: true, interior: false }), { humanApproval: true });
    await bindHousePalette();
    await step("plan.shell", "execute", { macro: starterMacro(read().size) });
    await approve("plan.shell");
    await buildHouse("build.shell");
    await step("review.shell");
    await approve("review.shell");
    const before = { run: await persisted(), scene: scene(), project: read() };
    const graph = createTemplateGraph("imported_fitout");
    const denied = await step("review.shell", "configure", { graph }, "user").then(() => "", error => error.message);
    const afterDenied = { run: await persisted(), scene: scene(), project: read() };
    const archived = await archiveWorkflowRun(before.run.projectId, before.run.runVersion);
    const archiveRecord = await readArchivedWorkflowRun(archived.projectId, archived.runId);
    const fresh = await create({ template: "imported_fitout" }, { humanApproval: true });
    await step("base.shell");
    const { starterInterior } = await import("/src/workflowStarter.ts");
    const draft = { ...starterInterior(scene(), "standard"), permits: [] };
    const planned = await step("plan.rooms", "execute", { interior: draft });
    assertDraft(planned);
    const { interior } = (await persisted()).artifacts["plan.rooms"];
    await step("plan.rooms", "approve", { interior }, "user");
    function assertDraft(planned) {
      if (planned.run?.nodes["plan.rooms"].status !== "awaiting_review") {
        throw Error(JSON.stringify(planned.error ?? planned.run?.nodes["plan.rooms"]));
      }
    }
    const room = interior.guides.find(({ kind }) => kind === "room"), { min } = room.boxes[0];
    const code = 'voxel.scope(' + JSON.stringify(room.guideId) + ', {}, () => voxel.block(1,0,1,"minecraft:crafting_table"))';
    await step("build.interior", "execute", { jobs: [{ partId: "bench", guideId: room.guideId, code }] });
    await step("review.interior");
    const final = await approve("review.interior");
    return { before, denied, afterDenied, archived, archiveRecord, fresh, final, shell: scene().shellLock, interior,
      cell: read().blocks.find(block => block.x === min.x + 1 && block.y === min.y && block.z === min.z + 1) };
  });
  assert.ok(evidence.before.scene.shellLock.partIds.length);
  assert.match(evidence.denied, /roll back the applied workflow output/i);
  assert.deepEqual(evidence.afterDenied, evidence.before);
  assert.equal(evidence.archived.runId, evidence.before.run.runId);
  assert.equal(evidence.archived.runVersion, evidence.before.run.runVersion + 1);
  assert.deepEqual(evidence.archiveRecord, evidence.archived);
  assert.notEqual(evidence.fresh.run.runId, evidence.archived.runId);
  assert.equal(evidence.fresh.run.currentInstance, "base.shell");
  assert.equal(evidence.final.status, "succeeded");
  assert.equal(evidence.final.run.nodes["review.shell"], undefined);
  assert.equal(evidence.final.run.artifacts["review.shell"], undefined);
  assert.deepEqual(evidence.shell, evidence.before.scene.shellLock);
  assert.equal(evidence.interior.baseMarker, evidence.shell.baseMarker);
  assert.equal(evidence.cell.state, "minecraft:crafting_table");
});

test("public create and rewire refuse invalid explicit basis and preserve the row", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    await seed(undefined, false, [], [{ x: 0, y: 0, z: 0, state: "minecraft:stone" }]);
    await create({ template: "imported_fitout" });
    const readRow = () => libraryStorage().get("workflowRuns", read().projectId);
    const before = await readRow();
    const rejected = promise => promise.then(result => result.error?.message, error => error.message);
    const errors = [];
    for (const [template, nodeId, basis] of [
      ["imported_fitout", "plan.rooms", undefined],
      ["shell_then_interior", "plan.shell", "macro"],
      ["imported_fitout", "plan.rooms", "shell"],
      ["shell_then_interior", "plan.rooms", "imported"],
    ]) {
      const graph = structuredClone(createTemplateGraph(template));
      const { config } = graph.instances.find(node => node.id === nodeId);
      if (basis === undefined) delete config.basis;
      else config.basis = basis;
      errors.push([
        await rejected(invoke("workflow.create", { ...versionGuards(), graph })),
        await rejected(step("plan.rooms", "configure", { graph }, "user")),
      ]);
    }
    return { errors, before, after: await readRow() };
  });
  const expected = [/layout\.config\.basis/, /requires an interior layout/,
    /base\.shell → plan\.rooms.*declared shell/, /review\.shell → plan\.rooms.*declared imported/];
  for (const [index, errors] of result.errors.entries()) {
    for (const error of errors) assert.match(error, expected[index]);
  }
  assert.deepEqual(result.after, result.before);
});
