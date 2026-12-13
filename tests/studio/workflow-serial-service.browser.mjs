import assert from "node:assert/strict";
import { test } from "node:test";
import { strictPhotoGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import { openPage, sandbox } from "./workflow-service-harness.mjs";

const stages = ["plan.hall", "build.shell", "review.shell", "build.roof", "review.roof"];
const [layout, shell, shellReview, roof, roofReview] = stages;
const graph = {
  instances: [
    { id: layout, typeId: "layout", config: { scope: "exterior", guides: "authored", gate: "human" } },
    ...[[shell, "walls", "hall."], [roof, "roof", "roof."]].map(([id, guideId, partPrefix]) => ({
      id, typeId: "build", config: { phase: "exterior", materials: "catalog", guideSelector: [guideId], partPrefix },
    })),
    ...[shellReview, roofReview].map(id => ({ id, typeId: "review", config: { lock: "shell", shellDiff: "off", inspection: {} } })),
  ],
  edges: [
    { from: layout, to: shell, type: "MACRO_GUIDES" },
    { from: layout, to: roof, type: "MACRO_GUIDES" },
    { from: shell, to: shellReview, type: "CANDIDATE_SCENE" },
    { from: shellReview, to: roof, type: "SHELL_LOCK" },
    { from: roof, to: roofReview, type: "CANDIDATE_SCENE" },
    { from: roofReview, to: roof, type: "INSPECTION_REPORT" },
  ],
};

test("guard-only creation uses the current scene and resumes an active run", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const start = input => invoke("workflow.create", { ...versionGuards(), ...input });
    const size = { width: 6, height: 6, length: 6 };
    await seed(size, false, [], [{ x: 1, y: 0, z: 1, state: "minecraft:stone", entity: Uint8Array.of(10, 0, 0, 0) }]);
    const { run } = await start();
    const origin = (await persisted()).originTemplate;
    const captured = await fullStep("base.shell");
    const { run: updated, protocol } = await readRun();
    const { archiveWorkflowRun } = await import("/src/workflowStorage.ts");
    await archiveWorkflowRun(read().projectId, updated.runVersion);
    const authored = await start({ graph: authoredShellGraph({ interior: false }) });
    const reopened = await start();
    await archiveWorkflowRun(read().projectId, authored.run.runVersion);
    const photo = await start({ graph: strictPhotoGraph() });
    const resumed = await start();
    return { entry: run.currentInstance, origin, base: captured.run.artifacts["base.shell"].base,
      layout: updated.currentInstance, protocol, authored: reopened.run.runId === authored.run.runId,
      photo: photo.run.currentInstance, resumed: resumed.run.runId === photo.run.runId };
  });
  assert.equal(result.entry, "base.shell");
  assert.equal(result.origin, "imported_fitout");
  assert.equal(result.layout, "build.interior");
  assert.equal(result.base.blockCount, 1);
  assert.equal(result.base.entityCount, 1);
  assert.deepEqual(result.protocol.base.importedBase, result.base);
  assert.ok(result.authored);
  assert.equal(result.photo, "ref.photo");
  assert.ok(result.resumed);
});

test("guard-only creation selects empty and strict defaults and rejects retired fields on active runs", async t => {
  const { page } = await sandbox(t);
  const empty = await page.evaluate(async () => {
    await seed(undefined, false, []);
    const initial = await create();
    const same = await create({ template: "whole_build" });
    const origin = (await persisted()).originTemplate;
    const request = versionGuards();
    const retired = [
      { preset: "standard" }, { graph: { template: "baseline" } },
      { graph: { nodes: [], edges: [] } }, { graph: { rootEnabled: false, edges: [] } },
      { graph: { edges: [] } }, { graph: { template: "whole_build", edges: [] } },
    ];
    const rejected = await Promise.all(retired.map(args => invoke("workflow.create", { ...request, ...args })
      .then(() => "", error => error.message)));
    return { initial, same, origin, rejected };
  });
  assert.equal(empty.initial.run.currentInstance, "build.whole");
  assert.equal(empty.origin, "whole_build");
  assert.deepEqual(empty.same, empty.initial);
  for (const [error, path] of empty.rejected.map((error, i) => [error, [
    "arguments.preset", "graph.template", "graph.nodes", "graph.rootEnabled", "graph.instances", "graph.edges",
  ][i]])) assert.ok(error.startsWith(path + ":"), error);

  const { page: strictPage } = await sandbox(t);
  const strict = await strictPage.evaluate(async () => {
    await seed(undefined, false, [], [], undefined, "strict_replication");
    const denial = await create({ template: "whole_build" }).then(() => "", error => error.message);
    const initial = await create();
    return { denial, current: initial.run.currentInstance, origin: (await persisted()).originTemplate };
  });
  assert.match(strict.denial, /Switch the project to free mode/);
  assert.equal(strict.current, "ref.photo");
  assert.equal(strict.origin, "photo_replica");
});

for (const [title, winnerGraph, losingGraph, conflict] of [
  ["identical graph", { template: "whole_build" }, { template: "whole_build" }, false],
  ["different explicit graph", { template: "whole_build" }, graph, true],
  ["different strict graph", strictPhotoGraph(), { template: "whole_build" }, true],
  ["guard-only retry during strict activation", strictPhotoGraph(), undefined, false],
]) test("two tabs creating at the same project head resolve " + title, async t => {
  const { page, context } = await sandbox(t);
  await page.evaluate(() => seed(undefined, false, []));
  const other = await openPage(context);
  await other.evaluate(() => reload());
  const attempted = Promise.withResolvers(), released = Promise.withResolvers();
  await other.exposeFunction("beforeCreationCommit", async () => {
    attempted.resolve();
    await released.promise;
  });
  const later = other.evaluate(async proposal => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const storage = libraryStorage(), commit = storage.commitProject;
    storage.commitProject = async (...args) => {
      await beforeCreationCommit();
      return commit.apply(storage, args);
    };
    return create(proposal).then(result => ({ result }), error => ({ error: error.message }));
  }, losingGraph);
  await Promise.race([attempted.promise, later.then(({ error }) => { throw Error(error ?? "Expected concurrent commit."); })]);
  const first = await page.evaluate(proposal => create(proposal), winnerGraph).finally(released.resolve);
  const second = await later;
  if (conflict) assert.match(second.error, /active workflow with a different graph/);
  else assert.deepEqual(second.result, first);
  const stored = await page.evaluate(() => persisted());
  assert.equal(stored.runId, first.run.runId);
  assert.equal(stored.runVersion, 1);
  assert.equal(stored.originTemplate, winnerGraph.template);
});

test("serial semantic reviews commit separately, retain views and roll back only the roof", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async ({ graph, stages }) => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { workflowViewKey } = await import("/src/workflowSavedViews.ts");
    const [layout, shell, shellReview, roof, roofReview] = stages;
    const entityAt = { x: 2, y: 3, z: 2 }, bytes = [10, 0, 0, 1, 2, 3, 0];
    await seed({ width: 6, height: 7, length: 6 }, false, [], [
      { ...entityAt, state: "minecraft:stone", entity: Uint8Array.from(bytes) },
    ]);
    const created = await invoke("workflow.create", { ...versionGuards(), graph, humanApproval: true });
    const initial = await readRun();
    if (created.run.runId !== initial.run.runId) throw Error("Create returned a different run.");
    if (Object.hasOwn(await persisted(), "originTemplate")) throw Error("An unnamed graph acquired a template origin.");
    async function execute(id, input) {
      const response = await fullStep(id, "execute", input);
      const error = response.error?.message ?? response.run?.nodes[id]?.error;
      if (error) throw Error(id + " " + error);
      return response.run;
    }
    async function inspectAndApprove(id) {
      const draft = await execute(id);
      const report = draft.artifacts[id].report;
      const request = { ...await args(id, "approve", { candidateId: report.candidateId }), compact: false };
      const receipt = await invoke("workflow.step", request, "user");
      return { report, receipt, request };
    }
    await execute(layout, { macro: { front: "+z", storeys: [], guides: [
      { guideId: "walls", name: "Hall", kind: "mass", boxes: [{ min: { x: 0, y: 0, z: 0 }, max: { x: 5, y: 3, z: 5 } }] },
      { guideId: "roof", name: "Roof", kind: "roof", parentId: "walls",
        boxes: [{ min: { x: 0, y: 3, z: 0 }, max: { x: 5, y: 3, z: 5 } }] },
    ] } });
    await approve(layout);
    await execute(shell, { jobs: [{ partId: "wall", guideId: "walls", code: 'voxel.box(0,0,0,5,0,5,"stone");voxel.box(0,1,0,5,2,5,"stone")' }] });
    const denied = await step(roof, "execute", { jobs: [{ partId: "tiles", guideId: "roof", code: 'voxel.block(0,3,0,"stone")' }] })
      .catch(error => error.message);
    const beforeShell = read().timeline.position;
    const first = await inspectAndApprove(shellReview);
    const shellState = scene();
    const shellPosition = read().timeline.position;
    const buildContract = (await readRun()).run.nodes[roof].contract;
    const deniedEntity = await fullStep(roof, "execute", { jobs: [{ partId: "tiles", guideId: "roof",
      code: 'voxel.block(2,3,2,"oak_planks")' }] });
    const entityError = deniedEntity.run.nodes[roof].error;
    const entityProtected = /protected block entity/.test(entityError ?? "") ||
      deniedEntity.run.artifacts[roof]?.candidate.mutationCount === 0;
    if (read().timeline.position !== shellPosition) throw Error("Rejected roof changed the scene.");
    await step(roof, "rerun", undefined, "user");
    await execute(roof, { jobs: [{ partId: "tiles", guideId: "roof", code: 'voxel.block(0,3,0,"oak_planks")' }] });
    const beforeRoof = read().timeline.position;
    const second = await inspectAndApprove(roofReview);
    const union = scene().shellLock;
    const roofPosition = read().timeline.position;
    await reload();
    const savedRoof = await persisted();
    host.render = async () => ({ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGxkAAAAASUVORK5CYII=" });
    const readView = (report, runId = initial.run.runId) => invoke("workflow.view", { runId,
      candidateId: report.candidateId, viewId: report.views[0].viewId });
    const savedView = report => libraryStorage().get("workflowViews", workflowViewKey(initial.run.projectId,
      initial.run.runId, report.candidateId, report.views[0].viewId));
    const priorView = await readView(first.report);
    await readView(second.report);
    if (!await savedView(second.report)) throw Error("Roof PNG was never persisted.");
    const replay = await invoke("workflow.step", second.request, "user");
    const refused = await step(roofReview, "rollback", undefined, "mcp");
    const rollback = await step(roofReview, "rollback", undefined, "user");
    const after = scene();
    const lostView = await readView(second.report).catch(error => error.message);
    const keptView = await readView(first.report);
    const retained = [Boolean(await savedView(first.report)), Boolean(await savedView(second.report))];
    const unchangedEntity = () => [...read().blocks.find(block =>
      block.x === entityAt.x && block.y === entityAt.y && block.z === entityAt.z).entity];
    const afterRollback = unchangedEntity();
    await execute(roof, { jobs: [{ partId: "tiles", guideId: "roof", code: 'voxel.block(0,3,0,"spruce_planks")' }] });
    await inspectAndApprove(roofReview);
    await reload();
    return { initial: initial.run.instances.map(instance => instance.id), denied, refused, entityProtected,
      layout: savedRoof.graph.instances.find(instance => instance.typeId === "layout").id, buildContract,
      actualMarkers: [shellState.shellLock.baseMarker, union.baseMarker], generations: [beforeShell, shellPosition, beforeRoof, roofPosition],
      shellParts: shellState.shellLock.partIds, unionParts: union.partIds, keptLock: after.shellLock,
      originalLock: shellState.shellLock, keptOwnership: after.ownership, originalOwnership: shellState.ownership,
      priorView: priorView.candidateId, keptView: keptView.candidateId, lostView, retained,
      finalReplay: JSON.stringify(replay) === JSON.stringify(second.receipt),
      rolledBack: rollback.run.currentInstance, roofStatus: rollback.run.nodes[roofReview].status,
      finalState: (await readRun()).status, roofBlock: read().blocks.find(block => block.x === 0 && block.y === 3 && block.z === 0).state,
      bytes, afterRollback, afterRebuild: unchangedEntity(),
    };
  }, { graph, stages });
  assert.deepEqual(result.initial, stages);
  assert.match(result.denied, /requires.*review\.shell/);
  assert.match(result.refused.error.message, /Studio user/);
  assert.equal(result.refused.error.details.reason, "human_gate");
  assert.ok(result.entityProtected);
  assert.equal(result.layout, layout);
  assert.equal(result.buildContract.nodeId, roof);
  assert.match(result.buildContract.hint, /guideSelector/);
  assert.deepEqual(result.generations, [1, 2, 2, 3]);
  assert.notEqual(...result.actualMarkers);
  assert.deepEqual(result.shellParts, ["hall.wall"]);
  assert.deepEqual(result.unionParts, ["hall.wall", "roof.tiles"]);
  assert.deepEqual(result.keptLock, result.originalLock);
  assert.deepEqual(result.keptOwnership, result.originalOwnership);
  assert.equal(result.priorView, result.keptView);
  assert.match(result.lostView, /unavailable|stale/);
  assert.deepEqual(result.retained, [true, false]);
  assert.ok(result.finalReplay);
  assert.equal(result.rolledBack, roof);
  assert.equal(result.roofStatus, "stale");
  assert.equal(result.finalState, "succeeded");
  assert.equal(result.roofBlock, "minecraft:spruce_planks");
  assert.deepEqual(result.afterRollback, result.bytes);
  assert.deepEqual(result.afterRebuild, result.bytes);
});

test("unwired imported room uses local coordinates and only its guide is committed with a user-approved cut", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const [{ executeWorkflowNode }, { workflowBuildScopeAt, verifyWorkflowBuildShell }, reducer, serviceScene, contracts] = await Promise.all([
      import("/src/workflowExecution.ts"), import("/src/workflowExecutionInterior.ts"), import("/src/workflowRunState.ts"),
      import("/src/workflowServiceScene.ts"), import("/src/workflowNodeContract.ts"),
    ]);
    const graph = structuredClone(createTemplateGraph("imported_fitout"));
    graph.instances.find(node => node.typeId === "build").config.partPrefix = "fit.";
    const size = { width: 14, height: 10, length: 14 };
    const stone = (x, y, z) => ({ x, y, z, state: "minecraft:stone" });
    const blocks = [stone(5, 0, 6), stone(9, 0, 10), stone(5, 1, 6), stone(6, 0, 7)];
    const history = new SceneHistory(blocks);
    const ctx = { size, projectId: "import", revision: 1, writeRange: null,
      projectBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 13, y: 9, z: 13 } }, blocks };
    const host = {};
    let row = reducer.newWorkflowRun("import", "import-base", "standard", 1, { graph, humanApproval: true });
    row.run.shellSource = "imported_shell";
    const step = (nodeId, action, fields = {}, context = {}) => reducer.reduceWorkflowRun(row,
      { opId: crypto.randomUUID(), expectedRunVersion: row.run.runVersion, nodeId, action, ...fields },
      { projectGeneration: ctx.revision, projectSize: size, ...context });
    let marker;
    async function execute(node, input) {
      const draft = await executeWorkflowNode(host, ctx, history, row.run, node, input);
      row = await step(node, "start", {}, { approvedShellMarker: marker });
      row = await step(node, "submit", { artifact: draft.artifact }, { approvedShellMarker: marker });
      return draft.artifact;
    }
    const base = await execute("base.shell", {});
    const build = "build.interior", gate = "review.interior";
    const verified = await verifyWorkflowBuildShell(row.run, build, history.workflowState(), history);
    marker = verified.marker;
    const scope = await workflowBuildScopeAt(row.run, build, history.workflowState(), ctx, history, marker);
    const contract = contracts.workflowNodeContract(build, row.run, () => history.workflowState(), { buildScope: scope, buildShell: verified });
    const jobs = code => ({ jobs: [{ partId: "opening", code }] });
    const off = structuredClone(row.run);
    off.graph.instances.find(node => node.id === gate).config.shellDiff = "off";
    const denied = await executeWorkflowNode(host, ctx, history, off, build, jobs("voxel.carve(0,1,0)"))
      .then(() => "", error => error.message);
    const outside = await executeWorkflowNode(host, ctx, history, row.run, build, jobs('voxel.block(5,0,0,"gold_block")'))
      .then(() => "", error => error.message);
    const wrongMarker = await workflowBuildScopeAt(row.run, build, history.workflowState(), ctx, history, "expired")
      .then(() => "", error => error.message);
    const { candidate } = await execute(build, jobs('voxel.carve(0,1,0);voxel.block(1,1,1,"gold_block")'));
    const afterDraft = history.workflowState();
    const { report } = await execute(gate, { candidateId: candidate.candidateId });
    const stepInput = { nodeId: gate, input: { candidateId: candidate.candidateId }, caller: "user" };
    const command = { nodeId: gate, action: "approve", opId: "commit", expectedRunVersion: row.run.runVersion };
    const overlay = new SceneOverlay(history);
    const unapproved = await serviceScene.prepareApproval(host, ctx, overlay, row, stepInput, command, "fitout")
      .then(() => "", error => error.message);
    const { diffDigest, baseMarker, baseGeneration } = candidate.shellConflictDiff;
    const shellDecision = { opId: "shell-vote", candidateId: candidate.candidateId, diffDigest, baseMarker, baseGeneration };
    row = await step(gate, "update", { operation: "approveShellDiff", opId: shellDecision.opId }, { caller: "user", shellDecision });
    command.expectedRunVersion = row.run.runVersion;
    const { patch } = await serviceScene.prepareApproval(host, ctx, overlay, row, stepInput, command, "fitout");
    overlay.confirm(patch);
    const final = SceneHistory.fromSnapshot(history.exportSnapshot());
    const finalScene = final.workflowState();
    const finished = await step(gate, "approve", { opId: command.opId }, { caller: "user", approvedShellMarker: marker, sceneMarker: "fitout" });
    const aperture = { x: 5, y: 1, z: 6 }, lamp = { x: 6, y: 1, z: 7 };
    const committed = { shell: final.blockAt(aperture), lamp: final.blockAt(lamp), state: finalScene };
    final.undo();
    const undone = { shell: final.blockAt(aperture), lamp: final.blockAt(lamp), state: final.workflowState() };
    return { capture: base.base.blockCount, marker, recorded: row.shellMarker, contract, denied, outside, wrongMarker, unapproved,
      changes: candidate.changes, affected: candidate.affectedPartIds, diff: candidate.shellConflictDiff.cells,
      afterDraft, report, committed, undone, finished: finished.run.currentInstance };
  });
  assert.equal(result.capture, 4);
  assert.equal(result.recorded, result.marker);
  assert.equal(result.contract.buildScope.defaultGuideId, "room");
  assert.deepEqual(result.contract.buildScope.guides[0].origin, { x: 5, y: 0, z: 6 });
  assert.doesNotMatch(result.contract.hint, /workflow.get\(\{layout/);
  assert.equal(result.contract.required.some(field => field.startsWith("jobs[].guideId")), false);
  assert.match(result.denied, /voxel\.carve needs an aperture ID/);
  assert.match(result.outside, /Position \(10,0,6\) is outside the active voxel scope/);
  assert.match(result.wrongMarker, /室内改造需要/);
  assert.match(result.unapproved, /Approve the current shell difference/);
  assert.deepEqual(result.affected, ["fit.opening"]);
  assert.deepEqual(result.diff.map(cell => cell.position), [{ x: 5, y: 1, z: 6 }]);
  assert.deepEqual(result.afterDraft, { guides: [], ownership: [] });
  assert.equal(result.report.coverage.complete, true);
  assert.equal(result.committed.shell, undefined);
  assert.equal(result.committed.lamp.state, "minecraft:gold_block");
  assert.deepEqual(Object.keys(result.committed.state).sort(), ["guides", "ownership"]);
  assert.deepEqual(result.committed.state.guides.map(guide => guide.guideId), ["room"]);
  assert.equal(result.undone.shell.state, "minecraft:stone");
  assert.equal(result.undone.lamp, undefined);
  assert.deepEqual(result.undone.state, result.afterDraft);
  assert.equal(result.finished, null);
});

test("a default exterior commit creates a shell lock that an imported workflow can inherit", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const { archiveWorkflowRun } = await import("/src/workflowStorage.ts");
    await seed({ width: 12, height: 8, length: 12 }, false, []);
    await create({ template: "shell_then_interior" }, { humanApproval: true });
    const jobs = (partId, code) => ({ jobs: [{ partId, code }] });
    await step("build.shell", "execute", jobs("outer", 'voxel.box(4,0,5,8,0,9,"stone");voxel.box(4,1,5,4,3,9,"stone")'));
    const before = scene();
    await step("review.shell");
    await approve("review.shell");
    const exterior = scene();
    const committed = await persisted();
    await archiveWorkflowRun(read().projectId, committed.runVersion);
    await create({ template: "imported_fitout" }, { humanApproval: true });
    const fitout = await readRun();
    await step("base.shell");
    const room = await fullStep("build.interior", "execute", jobs("shelf", 'voxel.block(1,1,1,"gold_block")'));
    await step("review.interior");
    const accepted = await approve("review.interior");
    await reload();
    const final = scene();
    return { before, exterior, final, fitout: fitout.run.instances.map(node => node.id), accepted: accepted.status,
      candidate: room.run.artifacts["build.interior"].candidate,
      shelf: read().blocks.find(block => block.x === 5 && block.y === 1 && block.z === 6) };
  });
  assert.deepEqual(result.before, { guides: [], ownership: [] });
  assert.deepEqual(result.exterior.macro.guides.map(guide => guide.guideId), ["plot"]);
  assert.deepEqual(result.exterior.shellLock.partIds, ["outer"]);
  assert.deepEqual(result.fitout, ["base.shell", "build.interior", "review.interior"]);
  assert.equal(result.candidate.guideId, "room");
  assert.equal(result.shelf.state, "minecraft:gold_block");
  assert.equal(result.accepted, "succeeded");
  assert.deepEqual(result.final.shellLock, result.exterior.shellLock);
  assert.equal(result.final.interior, undefined);
  assert.equal(result.final.interiorPlan, undefined);
});

test("a real style attachment with a crop and cue reaches both construction and inspection", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const { prepareReplicationReferenceInput } = await import("/src/workflowReplicationInputs.ts");
    await seed(undefined, false, []);
    await create({ template: "photo_replica" }, { humanApproval: true });
    const initial = await readRun();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 32;
    canvas.getContext("2d").fillRect(5, 9, 18, 15);
    const crop = { x: 0.125, y: 0.125, width: 0.625, height: 0.625 };
    const image = { base64: canvas.toDataURL("image/png").split(",")[1], facing: "back", crop };
    const { nodeId, action, ...attachment } = await args("ref.photo");
    const { asset } = await invoke("workflow.attach_reference", { ...attachment, image });
    const checklist = [{ checkId: "face", label: "Dark rear masonry", priority: "P1", layer: "build",
      refId: asset.refId, refBox: crop, expected: { kind: "enum", value: "brick" }, guideIds: [] }];
    const input = prepareReplicationReferenceInput([asset], { strict: false, checklist });
    const configured = await step("ref.photo", "configure", input, "user");
    const { run: build } = await readRun();
    const wrongGate = await step("ref.photo", "approve", { operation: "G0" }, "user").then(() => "", error => error.message);
    await step("build.shell", "execute", { jobs: [{ partId: "rear", code: 'voxel.box(0,0,0,2,0,2,"bricks")' }] });
    const { run: review } = await readRun();
    await step("review.shell");
    const accepted = await approve("review.shell");
    const durable = await persisted();
    return { nodes: initial.run.instances.map(node => node.id), configured: configured.run.nodes["ref.photo"].status,
      build: build.nodes["build.shell"].contract.styleReference, review: review.nodes["review.shell"].contract.styleReference,
      refId: asset.refId, reference: durable.artifacts["ref.photo"], replication: durable.replication,
      wrongGate, accepted: accepted.status };
  });
  assert.deepEqual(result.nodes, ["ref.photo", "build.shell", "review.shell"]);
  assert.equal(result.configured, "succeeded");
  assert.equal(result.reference.approved, false);
  assert.deepEqual(result.build, { references: [{ refId: result.refId, facing: "-z", crop: { x: 0.125, y: 0.125, width: 0.625, height: 0.625 } }],
    cues: ["Dark rear masonry"] });
  assert.deepEqual(result.review, result.build);
  assert.equal(result.replication, undefined);
  assert.match(result.wrongGate, /Unknown workflow operation for this node and action/i);
  assert.equal(result.accepted, "succeeded");
});

test("a palette without a brief binds only the declared roles and drives catalog-checked construction", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed(undefined, false, []);
    const graph = structuredClone(createTemplateGraph("whole_build"));
    graph.instances[0].config.materials = "roles";
    graph.instances.unshift({ id: "local.palette", typeId: "palette", config: {} });
    graph.edges.unshift({ from: "local.palette", to: "build.whole", type: "ROLE_PALETTE" });
    await create(graph, { humanApproval: true });
    const contract = (await readRun()).run.nodeContract;
    async function reject(bindings) {
      return step("local.palette", "execute", { bindings }).then(value => value.error?.message ?? value.inputError?.message, error => error.message);
    }
    const empty = await reject({});
    const invalidRole = await reject({ wood: "minecraft:oak_planks" });
    const bound = await fullStep("local.palette", "execute", { bindings: { "@wood": "minecraft:oak_planks" } });
    const build = (await readRun()).run.nodeContract;
    await step("build.whole", "execute", { jobs: [{ partId: "deck", code: 'voxel.box(0,0,0,1,0,1,"@wood")' }] });
    const { candidate } = (await persisted()).artifacts["build.whole"];
    return { contract, empty, invalidRole, build, palette: bound.run.artifacts["local.palette"].palette, changes: candidate.changes };
  });
  assert.match(result.contract.required[0], /@role keys/);
  assert.match(result.empty, /explicit roles/);
  assert.match(result.invalidRole, /@role|material role/i);
  assert.equal(result.build.exampleInput.jobs[0].code.includes("@wood"), true);
  assert.deepEqual(result.palette.roles.map(({ roleId, state, writable }) => ({ roleId, state, writable })),
    [{ roleId: "@wood", state: "minecraft:oak_planks", writable: true }]);
  assert.equal(result.changes.length, 4);
  assert.ok(result.changes.every(block => block.state === "minecraft:oak_planks"));
});

test("the service starts an unwired imported room directly from its captured .schem baseline", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const shell = [
      { x: 3, y: 0, z: 4, state: "minecraft:stone" },
      { x: 4, y: 0, z: 5, state: "minecraft:stone" },
      ...Array.from({ length: 3 }, (_, y) => ({ x: 5, y, z: 6, state: "minecraft:stone" })),
    ];
    await seed({ width: 10, height: 8, length: 10 }, false, [], shell);
    await create({ template: "imported_fitout" }, { humanApproval: true });
    const base = await step("base.shell");
    const { run } = await readRun();
    await step("build.interior", "execute", { jobs: [{ partId: "desk", code: 'voxel.block(1,1,1,"bricks")' }] });
    await step("review.interior");
    const approved = await approve("review.interior");
    await reload();
    return { started: base.run.currentInstance, contract: run.nodeContract, approved: approved.status, scene: scene(),
      desk: read().blocks.find(block => block.x === 4 && block.y === 1 && block.z === 5) };
  });
  assert.equal(result.started, "build.interior");
  assert.equal(result.contract.buildScope.defaultGuideId, "room");
  assert.deepEqual(result.contract.buildScope.guides[0].origin, { x: 3, y: 0, z: 4 });
  assert.equal(result.approved, "succeeded");
  assert.equal(result.desk.state, "minecraft:bricks");
  assert.deepEqual(Object.keys(result.scene).sort(), ["guides", "ownership"]);
});

test("external edits cannot rebind an imported shell through a downstream rerun, rewire or approval", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const shell = [
      { x: 3, y: 0, z: 4, state: "minecraft:stone" },
      { x: 4, y: 0, z: 5, state: "minecraft:stone" },
      { x: 5, y: 0, z: 6, state: "minecraft:stone" },
      { x: 5, y: 1, z: 6, state: "minecraft:stone" },
    ];
    await seed({ width: 10, height: 8, length: 10 }, false, [], shell);
    const graph = createTemplateGraph("imported_fitout");
    await create(graph, { humanApproval: true });
    const baseline = await step("base.shell");
    await edit([{ x: 2, y: 0, z: 4, state: "minecraft:bricks" }]);
    const jobs = { jobs: [{ partId: "desk", code: 'voxel.block(2,1,1,"bricks")' }] };
    const reject = promise => promise.then(reply => reply.error?.message ?? "unexpected success", error => error.message);
    const staleStart = await reject(step("build.interior", "execute", jobs));
    const staleRerun = await reject(step("build.interior", "rerun", {}, "user"));
    const staleGraph = await reject(step("build.interior", "configure", { graph }, "user"));
    const unchanged = (await persisted()).runVersion;
    const { archiveWorkflowRun } = await import("/src/workflowStorage.ts");
    await archiveWorkflowRun(read().projectId, unchanged);
    await create(graph, { humanApproval: true });
    await step("base.shell");
    const built = await step("build.interior", "execute", jobs);
    const reviewed = await step("review.interior");
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const storage = libraryStorage(), load = storage.workflowProjectState;
    storage.workflowProjectState = async (...args) => {
      const current = await load.apply(storage, args);
      return { ...current, run: { ...current.run, shellMarker: "wrong-captured-marker" } };
    };
    const markerMismatch = await reject(approve("review.interior"));
    storage.workflowProjectState = load;
    await edit();
    const rejectedApproval = await reject(approve("review.interior"));
    const stale = await readRun();
    return { before: baseline.run.runVersion, unchanged, staleStart, staleRerun, staleGraph,
      candidate: built.run.candidateId, reviewed: reviewed.run.runVersion, markerMismatch, rejectedApproval,
      staleCandidate: stale.run.candidateId, finalVersion: stale.run.runVersion, scene: scene() };
  });
  assert.equal(result.unchanged, result.before);
  assert.match(result.staleStart, /stale/i);
  assert.match(result.staleRerun, /archive this run/i);
  assert.match(result.staleGraph, /stale/i);
  assert.ok(result.candidate);
  assert.match(result.markerMismatch, /外壳/);
  assert.match(result.rejectedApproval, /stale/i);
  assert.equal(result.staleCandidate, undefined);
  assert.equal(result.finalVersion, result.reviewed);
  assert.deepEqual(result.scene, { guides: [], ownership: [] });
});

test("an interrupted durable start resumes with its exact origin and cold replays after a newer head", async t => {
  const { page, context } = await sandbox(t);
  const entered = Promise.withResolvers();
  await page.exposeFunction("attemptCommitted", entered.resolve);
  const request = await page.evaluate(async () => {
    await seed(undefined, false, []);
    const initial = await create({ template: "whole_build" });
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const storage = libraryStorage(), commit = storage.commitProject;
    storage.commitProject = async (...args) => {
      const result = await commit.apply(storage, args);
      if (result.status === "committed") {
        await attemptCommitted();
        await new Promise(() => {});
      }
      return result;
    };
    return { guards: initial.guards, runId: initial.run.runId, expectedRunVersion: initial.run.runVersion,
      nodeId: "build.whole", action: "execute", opId: "recover-build",
      input: { jobs: [{ partId: "floor", code: 'voxel.box(0,0,0,3,0,3,"stone")' }] } };
  });
  const keyedStep = async request => {
    const { runKeyedWorkflow } = await import("/src/agent/router/workflowEdits.ts");
    const { readEditReceipt } = await import("/src/agentOperations.ts");
    const call = { owner: "recover-owner", session: "same-client", local: false, intent: { kind: "mcp" },
      verify: () => ({ model: { buildContext: read() }, runWorkflowTool: invoke }) };
    const response = await runKeyedWorkflow(call, "workflow.step", request);
    const receipt = await readEditReceipt({ projectId: read().projectId, caller: "mcp", owner: call.owner,
      windowId: call.session, verify: () => {} }, { opId: request.opId });
    return { response, receipt };
  };
  const interrupted = page.evaluate(keyedStep, request).catch(() => {});
  const timeout = AbortSignal.timeout(10_000);
  await Promise.race([entered.promise, new Promise((_, reject) => timeout.addEventListener("abort", () => reject(timeout.reason)))]);
  const recovered = await openPage(context);
  await page.close();
  await interrupted;
  const running = await recovered.evaluate(async () => {
    await reload();
    return (await persisted()).nodes["build.whole"];
  });
  const result = await recovered.evaluate(keyedStep, request);
  const advanced = await recovered.evaluate(async () => {
    const checked = await step("review.finish");
    const accepted = await step("review.finish", "approve", { candidateId: checked.run.candidateId }, "user");
    return { candidateId: checked.run.candidateId, status: accepted.status };
  });
  const cold = await openPage(context);
  await cold.evaluate(() => reload());
  const replay = await cold.evaluate(keyedStep, request);
  assert.equal(running.status, "running");
  assert.equal(running.attempt, 1);
  assert.equal(result.response.delta.fromRunVersion, request.expectedRunVersion);
  assert.equal(result.response.delta.toRunVersion, request.expectedRunVersion + 2);
  assert.equal(result.response.run.candidateId, advanced.candidateId);
  assert.equal(advanced.status, "succeeded");
  assert.equal(result.receipt.status, "committed");
  assert.equal(result.receipt.resultRef, request.runId);
  assert.equal(result.receipt.before, request.guards.revision);
  assert.equal(result.receipt.after, result.response.revision);
  assert.deepEqual(replay, result);
});

test("a late implicit plot requires the whole canvas and ordinary review preserves caller permissions", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed({ width: 10, height: 8, length: 10 }, false, []);
    const brief = { id: "plan.note", typeId: "brief", config: {} };
    await create({ instances: [brief], edges: [] }, { humanApproval: true });
    const graph = createTemplateGraph("whole_build");
    graph.instances.unshift(brief);
    const selection = { min: { x: 0, y: 0, z: 0 }, max: { x: 3, y: 2, z: 3 } };
    scope.canvasRange = selection;
    const original = (await persisted()).runVersion;
    const rejection = promise => promise.then(reply => reply.error?.message ?? "unexpected success", error => error.message);
    const restrictedEdit = await rejection(step(brief.id, "configure", { graph }, "user"));
    const editVersion = (await persisted()).runVersion;
    scope.canvasRange = null;
    await step(brief.id, "configure", { graph }, "user");
    await step(brief.id, "execute", { useExample: true });
    const built = await step("build.whole", "execute", { jobs: [{ partId: "floor", code: 'voxel.box(0,0,0,3,0,3,"stone")' }] });
    const review = await step("review.finish");
    const deniedMcp = await rejection(step("review.finish", "approve", { candidateId: built.run.candidateId }, "mcp"));
    const rich = await invoke("workflow.get", {}, "user");
    scope.canvasRange = selection;
    const deniedCanvas = await rejection(approve("review.finish"));
    const deniedVersion = (await persisted()).runVersion;
    scope.canvasRange = null;
    const approved = await approve("review.finish");
    return { restrictedEdit, original, editVersion, deniedMcp, deniedCanvas, deniedVersion, approved,
      compact: review, rich, published: built.run.candidateId };
  });
  assert.match(result.restrictedEdit, /plot/);
  assert.equal(result.editVersion, result.original);
  assert.match(result.deniedMcp, /input\.verdict/);
  assert.match(result.deniedCanvas, /plot/);
  assert.equal(result.deniedVersion, result.compact.run.runVersion);
  assert.equal(result.compact.run.candidateId, result.published);
  assert.equal(result.rich.run.candidateId, result.published);
  assert.deepEqual(result.rich.guards, result.compact.guards);
  assert.equal(result.rich.run.runVersion, result.compact.run.runVersion);
  assert.equal(result.rich.run.graphFingerprint, result.compact.run.graphFingerprint);
  assert.ok(result.rich.run.nodes["review.finish"]);
  assert.ok(result.rich.run.availableCommands.some(command => command.action === "approve"));
  assert.ok(result.compact.run.availableCommands.some(command => command.action === "approve"));
  assert.ok(result.rich.run.availableCommands.some(command => command.action === "configure"));
  assert.ok(!result.compact.run.availableCommands.some(command => command.action === "configure"));
  assert.ok(result.compact.run.nodeContract.approve.required.some(rule => rule.startsWith("verdict:")));
  assert.equal(result.approved.status, "succeeded");
});

test("the contended MCP opening stores the winner's exact payload under the losing opId", async t => {
  const { page, context } = await sandbox(t);
  await page.evaluate(() => seed(undefined, false, []));
  const other = await openPage(context);
  await other.evaluate(() => reload());
  const entered = Promise.withResolvers(), released = Promise.withResolvers();
  await other.exposeFunction("beforeOpenCAS", async () => {
    entered.resolve();
    await released.promise;
  });
  const open = async ({ opId, hold }) => {
    const { runKeyedWorkflow } = await import("/src/agent/router/workflowEdits.ts");
    const call = { owner: "shared-owner", session: opId, local: false, intent: { kind: "mcp" },
      verify: () => ({ model: { buildContext: read() }, runWorkflowTool: invoke }) };
    const { projectId, revision, contextRevision } = read();
    const input = { opId, guards: { projectId, revision, contextRevision }, graph: { template: "whole_build" } };
    if (hold) {
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const storage = libraryStorage(), commit = storage.commitProject;
      storage.commitProject = async (...args) => {
        storage.commitProject = commit;
        await beforeOpenCAS();
        return commit.apply(storage, args);
      };
    }
    return { input, result: await runKeyedWorkflow(call, "workflow.create", input) };
  };
  const contention = other.evaluate(open, { opId: "loser", hold: true });
  await Promise.race([entered.promise, contention.then(() => { throw Error("Expected a contended write."); })]);
  const winner = await page.evaluate(open, { opId: "winner" }).finally(released.resolve);
  const loser = await contention;
  assert.deepEqual(loser.result, winner.result);
  await page.evaluate(() => step("build.whole", "execute", { jobs: [{ partId: "floor", code: 'voxel.block(0,0,0,"stone")' }] }));
  const cold = await openPage(context);
  const saved = await cold.evaluate(async ({ input }) => {
    await reload();
    const { runKeyedWorkflow } = await import("/src/agent/router/workflowEdits.ts");
    const { readEditReceipt } = await import("/src/agentOperations.ts");
    const call = { owner: "shared-owner", session: "cold", local: false, intent: { kind: "mcp" },
      verify: () => ({ model: { buildContext: read() }, runWorkflowTool: invoke }) };
    const result = await runKeyedWorkflow(call, "workflow.create", input);
    const receipt = await readEditReceipt({ projectId: read().projectId, caller: "mcp", owner: call.owner,
      windowId: call.session, verify: () => {} }, { opId: input.opId });
    return { result, receipt, version: (await persisted()).runVersion };
  }, loser);
  assert.deepEqual(saved.result, winner.result);
  assert.equal(saved.receipt.status, "committed");
  assert.equal(saved.receipt.resultRef, winner.result.run.runId);
  assert.ok(saved.version > winner.result.run.runVersion);
});
