import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { candidatePageScene, confirmedPageScene } from "../../apps/studio/src/projectSceneProjection.ts";
import { workflowFixture } from "../../packages/core/test/workflow-fixture.ts";
import { isMeshResultCurrent, scenePageLocalIndex } from "../../packages/core/src/index.ts";
import { newWorkflowRun } from "../../apps/studio/src/workflowRunState.ts";
import { authoredShellGraph } from "./workflow-semantic-fixtures.mjs";

// Exercise the session and real edit queue with a barrier at the storage adapter.
const { outputFiles: [bundle] } = await build({
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), contents: `
    export { createSession } from "./apps/studio/src/project/useProjectSession.ts";
    export { pinnedBuildSnapshot } from "./apps/studio/src/agent/buildSnapshot.ts";
    export { SceneHistory } from "./packages/core/src/index.ts";
    export { projectRowsFromSnapshot, decodeProjectCommit, planProjectCommit, projectCommitDigest }
      from "./apps/studio/src/projectPersistenceProtocol.ts";
  ` }, bundle: true, format: "esm", platform: "node", write: false, target: "es2022",
  define: { "process.env.NODE_ENV": '"production"' },
});
const { createSession, pinnedBuildSnapshot, SceneHistory, projectRowsFromSnapshot, decodeProjectCommit,
  planProjectCommit, projectCommitDigest } = await import("data:text/javascript;base64," + Buffer.from(bundle.contents).toString("base64"));

const block = (x, state = "minecraft:stone") => ({ x, y: 0, z: 0, state });
const noop = () => {};

function openProject(id, history = new SceneHistory([block(0)])) {
  const summary = { title: id, updated: 1, size: { width: 64, height: 16, length: 16 } };
  const { head } = projectRowsFromSnapshot(history.exportSnapshot(), { id, summary, generation: 1, baseId: "base" }, String);
  return { ...summary, id, history, generation: head.generation, head };
}

function sessionFixture(t, invoke, onView = noop) {
  const prior = globalThis.window;
  globalThis.window = Object.assign(new EventTarget(), { __TAURI__: { core: { invoke } } });
  let view;
  const session = createSession(next => { view = next; onView(next); }, noop, noop, noop, noop, noop);
  const close = session.subscribeWindow();
  t.after(() => { close(); globalThis.window = prior; });
  const present = workflow => session.actions.publishReadable(view.handle, view.project, workflow);
  return { actions: session.actions, present, project: () => view.project, close };
}

test("receipts advance a private confirmed model while drafts and React commits are outstanding", async t => {
  const opened = openProject("parcel");
  let head = opened.head, writes = 0;
  const sent = [Promise.withResolvers(), Promise.withResolvers()];
  const resume = [Promise.withResolvers(), Promise.withResolvers()];
  const session = sessionFixture(t, async (command, args) => {
    assert.equal(command, "library_commit");
    const i = writes++;
    sent[i].resolve();
    await resume[i].promise;
    const plan = planProjectCommit(decodeProjectCommit(args.projectCommit), await projectCommitDigest(args.projectCommit), { current: head });
    assert.equal(plan.result.status, "committed");
    head = plan.projects[0].value;
    return plan.result;
  });
  const handle = session.actions.activate(opened);
  session.present();
  const held = handle.acquireConfirmedRead();
  const edit = (x, marker) => session.actions.edit(handle, "paint", overlay => overlay.stageEdit({ blocks: [block(x)], meta: { marker } }));
  const drain = edit(16, "first");
  await sent[0].promise;
  await edit(32, "second");
  const draft = session.project();
  assert.equal(draft.history.query.blockCount, 3);
  assert.equal(session.present(), undefined);
  assert.equal(handle.acquireConfirmedRead().snapshot.saveState, "saving");
  resume[0].resolve();
  await sent[1].promise;
  assert.equal(opened.history.blockCount, 2);
  assert.equal(session.project().history.query.blockCount, 3);
  assert.equal(session.present(), undefined);
  assert.equal(handle.acquireConfirmedRead().snapshot.pageRoot, held.snapshot.pageRoot);
  resume[1].resolve();
  await drain;
  // Receipt is already durable. A delayed layout effect for the draft cannot promote it.
  session.actions.publishReadable(handle, draft);
  assert.equal(handle.acquireConfirmedRead().snapshot.pageRoot, held.snapshot.pageRoot);
  session.present();
  const { snapshot } = handle.acquireConfirmedRead();
  assert.equal(snapshot.saveState, "idle");
  assert.deepEqual([snapshot.cursor, snapshot.marker, snapshot.blockRevision, snapshot.historyRevision], [2, "second", 2, 2]);
  assert.equal(snapshot.head.storageRevision, 3);
  assert.equal(snapshot.head.headEditId, head.headEditId);
  assert.equal(snapshot.pageRoot.blockCount, 3);
  assert.equal(snapshot.pageRoot.pageAt(0, 0, 0), held.snapshot.pageRoot.pageAt(0, 0, 0));
  assert.equal(held.isCurrentSession(), true);
  assert.equal(held.snapshot.pageRoot.blockAt(16, 0, 0), undefined);
  assert.equal(held.snapshot.pageRoot.blockAt(32, 0, 0), undefined);
});

test("workflow-only versions share pages and old deliveries are revoked on switch, delete and close", t => {
  const session = sessionFixture(t, assert.fail);
  const opened = openProject("parcel");
  const handle = session.actions.activate(opened);
  session.present();
  const original = handle.acquireConfirmedRead();
  const row = newWorkflowRun("parcel", original.snapshot.marker, "standard", 7, { graph: authoredShellGraph() });
  const producer = "build.shell", gate = "review.shell";
  row.run.currentInstance = gate;
  for (const node of Object.values(row.run.nodes)) {
    if (node.nodeId === gate) break;
    node.status = "succeeded";
  }
  row.run.artifacts[producer] = { nodeId: producer, candidate: { projectId: "parcel", nodeId: producer, engine: "scoped_v2",
    candidateId: "candidate", baseMarker: original.snapshot.marker, baseGeneration: 1 } };
  session.present({ status: "ready", project: opened.head, row });
  const pending = handle.acquireConfirmedRead().snapshot;
  assert.deepEqual(pending.workflow, { runId: row.run.runId, runVersion: 7, baseMarker: original.snapshot.marker,
    scopeId: "root", producerId: producer, producerAttempt: row.run.nodes[producer].attempt,
    candidateId: "candidate", candidateBaseMarker: original.snapshot.marker, candidateBaseGeneration: 1 });
  row.run.runVersion++;
  row.run.nodes[producer].status = "ready";
  session.present({ status: "ready", project: opened.head, row });
  const repaired = handle.acquireConfirmedRead().snapshot;
  assert.equal(repaired.workflow.runVersion, 8);
  assert.equal(repaired.workflow.candidateId, undefined);
  assert.equal(pending.workflow.runVersion, 7);
  assert.equal(repaired.pageScene, original.snapshot.pageScene);

  const reopened = session.actions.activate(opened);
  assert.equal(original.isCurrentSession(), false);
  assert.throws(() => handle.acquireConfirmedRead());
  const again = reopened.acquireConfirmedRead();
  session.actions.announceDeletion("parcel");
  assert.equal(again.isCurrentSession(), false);
  assert.throws(() => reopened.acquireConfirmedRead());
  const other = session.actions.activate(openProject("different")).acquireConfirmedRead();
  assert.equal(other.isCurrentSession(), true);
  session.close();
  assert.equal(other.isCurrentSession(), false);
});

test("presentation pins own the selection mask, block values and entity bytes", t => {
  const session = sessionFixture(t, assert.fail);
  const original = { ...block(0), entity: Uint8Array.of(1, 2) };
  const handle = session.actions.activate(openProject("parcel", new SceneHistory([original])));
  const { snapshot } = handle.acquireConfirmedRead();
  const writeRange = { min: { x: 0, y: 0, z: 0 }, max: { x: 2, y: 0, z: 0 } };
  const writeMask = new Set(["0,0,0", "2,0,0"]);
  const scope = { contextRevision: 9, writeRange, writeMask, reference: null };
  const agentRange = { min: { x: 1, y: 0, z: 0 }, max: { x: 3, y: 0, z: 0 } };
  const mask = new Set(["1,0,0"]);
  const live = Object.defineProperty({}, "blocks", { get: assert.fail, enumerable: false });
  const build = pinnedBuildSnapshot(live, snapshot, scope, { agentRange, mask }, 12);
  assert.equal(build.query, snapshot.pageRoot);
  assert.equal(build.pageScene, snapshot.pageScene);
  assert.equal(build.contextRevision, 9);
  assert.equal(build.selectionRevision, 12);
  mask.clear();
  writeMask.add("1,0,0");
  agentRange.max.x = 20;
  writeRange.max.x = 20;
  assert.deepEqual([...build.canvasMask], ["1,0,0"]);
  assert.deepEqual([...build.writeMask], ["0,0,0", "2,0,0"]);
  assert.equal(build.canvasMask.clear, undefined);
  assert.equal(build.writeMask.add, undefined);
  assert.equal(build.canvasRange.max.x, 3);
  assert.equal(build.writeRange.max.x, 2);
  assert.throws(() => { build.canvasRange.max.x = 9; }, TypeError);
  assert.throws(() => { build.writeRange.max.x = 9; }, TypeError);
  build.canvasMask.forEach((_value, _key, owner) => assert.equal(owner, build.canvasMask));
  assert.equal("blocks" in { ...build }, false);
  const cells = build.blocks;
  assert.throws(() => { cells[0].state = "minecraft:dirt"; }, TypeError);
  assert.throws(() => cells.pop(), TypeError);
  cells[0].entity[0] = 99;
  assert.deepEqual(build.blocks, [original]);
  assert.deepEqual(build.query.blockAt(0, 0, 0), original);
});

test("template membership follows ordered candidate writes and borrows untouched base entries", () => {
  const template = "create:copycat_panel[facing=east]";
  const token = { projectId: "parcel", confirmedGeneration: 1, confirmedRevision: 0, draftRevision: 0, blockRevision: 0, cursor: 0 };
  const cells = [block(0, template), block(1), block(16, template)];
  const base = confirmedPageScene({ forEachBlock: visit => cells.forEach(visit) }, token);
  const candidate = candidatePageScene(base, [block(0, "minecraft:air"), block(1, template), block(1), block(2, template)], token);
  assert.deepEqual([...candidate.templateCells.get("0,0,0").keys()], [scenePageLocalIndex(2, 0, 0)]);
  assert.deepEqual([...base.templateCells.get("0,0,0").keys()], [0]);
  assert.equal(candidate.templateCells.get("1,0,0"), base.templateCells.get("1,0,0"));
  assert.equal(candidate.query.pageAt(1, 0, 0), base.query.pageAt(1, 0, 0));
  assert.equal(candidate.query.blockAt(0, 0, 0), undefined);
  const erased = candidatePageScene(candidate, [block(2)], token);
  assert.equal(erased.templateCells.has("0,0,0"), false);
  const identical = candidatePageScene(base, [], token);
  const renderToken = scene => ({ ...scene.query.token, filterVersion: 1, filterKey: "", materialVersion: 1,
    atlasVersion: 1, clipKey: "", shadowVersion: 1 });
  for (const expected of [base, candidate, identical]) {
    for (const incoming of [base, candidate, identical]) {
      assert.equal(isMeshResultCurrent(renderToken(expected), { kind: "chunk-base", token: renderToken(incoming) }),
        expected === incoming);
    }
  }
  assert.equal(identical.templateCells, base.templateCells);
});

test("a conflicting receipt revokes delivery before recovery installs a new session", async t => {
  const opened = openProject("parcel");
  const session = sessionFixture(t, async () => ({ status: "conflict", current: { ...opened.head, generation: 2 } }));
  const handle = session.actions.activate(opened);
  session.present();
  const pin = handle.acquireConfirmedRead();
  await session.actions.edit(handle, "paint", scene => scene.stageEdit({ blocks: [block(2)] }));
  assert.equal(pin.isCurrentSession(), false);
  assert.throws(() => handle.acquireConfirmedRead());
  const recovered = session.actions.activate(opened).acquireConfirmedRead();
  assert.equal(recovered.snapshot.pageRoot.blockCount, 1);
  assert.equal(recovered.isCurrentSession(), true);
  assert.equal(pin.isCurrentSession(), false);
});

test("parts and recipe regions follow the confirmed cursor and own their metadata", async t => {
  const position = { x: 1, y: 0, z: 0 };
  const part = { id: "west", name: "West", min: position, max: position };
  const region = { name: "West", bounds: { from: position, to: position }, writes: 1 };
  const opened = openProject("parcel");
  opened.history.apply([block(1)], [part], { marker: "program-west" });
  opened.head = projectRowsFromSnapshot(opened.history.exportSnapshot(), { ...opened.head, programStateId: "recipes" }, String).head;
  opened.programState = [{ marker: "program-west", recipe: { parts: [region] } }];
  const session = sessionFixture(t, assert.fail);
  const handle = session.actions.activate(opened);
  const pin = handle.acquireConfirmedRead();
  assert.deepEqual(pin.snapshot.regions, [region]);
  assert.deepEqual(pin.snapshot.parts, [part]);
  region.name = "Changed outside the pin";
  assert.equal(pin.snapshot.regions[0].name, "West");
  assert.throws(() => { pin.snapshot.head.summary.size.width = 1; }, TypeError);
  const prior = { ...opened, history: SceneHistory.fromSnapshot(opened.history.exportSnapshot()) };
  prior.history.undo();
  prior.head = projectRowsFromSnapshot(prior.history.exportSnapshot(), prior.head, String).head;
  const before = session.actions.activate(prior).acquireConfirmedRead().snapshot;
  assert.deepEqual(before.parts, []);
  assert.deepEqual(before.regions, []);
});

test("metadata-only cross-window refresh publishes the new head with the same pages", async t => {
  const opened = openProject("parcel", new SceneHistory([block(0), block(16)]));
  const rows = projectRowsFromSnapshot(opened.history.exportSnapshot(), { ...opened.head, generation: 2,
    summary: { ...opened.head.summary, title: "Renamed" } }, String);
  const installed = Promise.withResolvers();
  const session = sessionFixture(t, async (command, args) => {
    assert.equal(command, "library_get");
    if (args.projectHistory === opened.id) return rows;
    assert.deepEqual(args.keys, [{ store: "projects", id: opened.id }]);
    return [rows.head];
  }, view => { if (view.project.generation === 2) installed.resolve(); });
  const handle = session.actions.activate(opened);
  const before = session.present();
  const refreshing = handle.refresh();
  await Promise.race([installed.promise, refreshing]);
  assert.equal(handle.acquireConfirmedRead().snapshot, before);
  const after = session.present();
  await refreshing;
  assert.equal(after.head.summary.title, "Renamed");
  assert.equal(after.pageRoot.token.confirmedGeneration, 2);
  assert.equal(before.pageRoot.token.confirmedGeneration, 1);
  for (const key of before.pageRoot.pageKeys()) assert.equal(after.pageRoot.page(key), before.pageRoot.page(key));
  assert.equal(after.pageScene.templateCells, before.pageScene.templateCells);
  assert.equal(after.workflowState, before.workflowState);
});

test("a lease retains the confirmed cursor's workflow state across edits and undo without a run", async t => {
  const { planned, accepted } = workflowFixture();
  const opened = openProject("parcel", new SceneHistory([block(0)], [], planned));
  const initial = opened.history.workflowState();
  let head = opened.head;
  const edits = [];
  const session = sessionFixture(t, async (command, args) => {
    assert.equal(command, "library_commit");
    const plan = planProjectCommit(decodeProjectCommit(args.projectCommit), await projectCommitDigest(args.projectCommit),
      { current: head, history: edits });
    assert.equal(plan.result.status, "committed");
    head = plan.projects[0].value;
    edits.push(...plan.edits);
    return plan.result;
  });
  const handle = session.actions.activate(opened);
  const pin = handle.acquireConfirmedRead();
  assert.equal(pin.snapshot.workflow, undefined);
  assert.deepEqual(pin.snapshot.workflowState, initial);
  assert.throws(() => { pin.snapshot.workflowState.ownership[0].spans.length = 0; }, TypeError);
  await session.actions.edit(handle, "paint", scene => scene.stageEdit({ blocks: [block(16)] }));
  assert.equal(session.present().workflowState, pin.snapshot.workflowState);
  await session.actions.edit(handle, "workflow", scene => scene.stageEdit({ workflow: accepted, meta: { marker: "shell" } }));
  const changed = session.present();
  assert.deepEqual(changed.workflowState, opened.history.workflowState());
  assert.equal(changed.workflowState.interior, undefined);
  assert.deepEqual(pin.snapshot.workflowState, initial);
  await session.actions.edit(handle, "undo", scene => scene.stageMove(1));
  assert.deepEqual(session.present().workflowState, initial);
  assert.equal(changed.workflowState.interior, undefined);
});
