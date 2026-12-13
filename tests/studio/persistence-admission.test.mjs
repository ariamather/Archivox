import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Exercise real session DTOs and the Node codec fallback, without opening a browser.
const { outputFiles: [bundle] } = await build({
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), contents: `
    export { SceneHistory, SceneOverlay } from "./packages/core/src/index.ts";
    export { ProjectEditQueue } from "./apps/studio/src/projectEditQueue.ts";
    export { PortabilityAdmissionError, admitProjectEdit } from "./apps/studio/src/projectPersistenceAdmission.ts";
    export { readWorkflowReadStamp } from "./apps/studio/src/libraryStorage.ts";
    export { prepareProjectSave, saveProjectPatch, createProjectBundle, createProject } from "./apps/studio/src/storage.ts";
    export { commitWorkflowExecution } from "./apps/studio/src/workflowExecutionStorage.ts";
    export { projectRowsFromSnapshot, projectCommitDigest, projectHeadToken, projectReceiptId } from "./apps/studio/src/projectPersistenceProtocol.ts";
  ` }, bundle: true, platform: "node", format: "esm", target: "es2022", write: false,
});
const api = await import("data:text/javascript;base64," + Buffer.from(bundle.contents).toString("base64"));
const size = { width: 16, height: 16, length: 16 };
const block = (x, state = "minecraft:stone") => ({ x, y: 0, z: 0, state });
const bad = block(3, "test:" + "a".repeat(2048));
function scene(blocks = []) {
  const history = new api.SceneHistory(blocks);
  const summary = { size, title: "Test", updated: 0 };
  const { head } = api.projectRowsFromSnapshot(history.exportSnapshot(), { id: "p", baseId: "base", generation: 1, summary }, String);
  return { head, history };
}
const events = { current: () => true, confirmed() {}, sending() {}, changed() {} };
const unportable = error => error instanceof api.PortabilityAdmissionError && error.admission.decision === "block_unportable";

test("a rejected chained edit leaves the earlier FIFO draft and the confirmed history intact", () => {
  const { head, history } = scene();
  const queue = new api.ProjectEditQueue(head, history, events);
  const first = queue.stage(draft => draft.stageEdit({ blocks: [block(1)] }), "Test");
  assert.throws(() => queue.stage(draft => draft.stageEdit({ blocks: [bad] }), "Test"), unportable);
  assert.equal(queue.overlay.nextPending, first);
  assert.equal(queue.pending, 1);
  assert.equal(queue.overlay.blockAt(bad), undefined);
  assert.equal(queue.state.problem, undefined);
  assert.equal(history.blockCount, 0);
  assert.ok(queue.stage(draft => draft.stageMove(0), "Test"));
});

test("durable save and workflow approval reject the pending scene before any backend write", async () => {
  const projectScene = scene(), { head, history } = projectScene;
  const patch = new api.SceneOverlay(history).stageEdit({ blocks: [bad] });
  await assert.rejects(api.saveProjectPatch({ head, projectScene, patch, opId: "edit" }), unportable);
  const context = { projectId: head.id, projectScene, revision: 1, projectBounds: { min: block(0), max: { x: 15, y: 15, z: 15 } } };
  await assert.rejects(api.commitWorkflowExecution({}, context, head, undefined, {}, {}, patch), unportable);
  assert.equal(history.version, 0);
});

test("a recovery edit restores current-only export for a legacy unportable scene", async () => {
  const { head, history } = scene([bad]);
  const patch = new api.SceneOverlay(history).stageEdit({ blocks: [block(bad.x, "minecraft:air")] });
  assert.equal((await api.admitProjectEdit(head, history, patch)).decision, "allow_recovery");
});

test("unportable raw imports fail before a project is created", async () => {
  const { history } = scene([bad]), snapshot = history.exportSnapshot();
  await assert.rejects(api.createProject({ id: "p", snapshot, size, title: "Import", source: Uint8Array.of(1), updated: 0 }), unportable);
  await assert.rejects(api.createProjectBundle({ sourceProjectId: "p", sourceRevision: 1, title: "Import", size, snapshot, assets: [] }), unportable);
});

test("native stamp request preserves absent projects and missing run versions", async t => {
  const saved = globalThis.window;
  const { head } = scene();
  globalThis.window = { __TAURI__: { core: { async invoke(command, args) {
    assert.equal(command, "library_get");
    assert.deepEqual(Object.keys(args), ["workflowReadStamp"]);
    return ({ p: { head, runVersion: 9 }, empty: { head } })[args.workflowReadStamp] ?? null;
  } } } };
  t.after(() => { globalThis.window = saved; });
  assert.deepEqual(await api.readWorkflowReadStamp("p"), { head, runVersion: 9 });
  assert.deepEqual(await api.readWorkflowReadStamp("empty"), { head });
  assert.equal(await api.readWorkflowReadStamp("missing"), undefined);
});

test("agent binding precedes the single envelope encode and carries the append receipt identity", async t => {
  const saved = globalThis.window, stringify = JSON.stringify;
  const order = [];
  globalThis.window = { __TAURI__: { core: { async invoke(command, args) {
    assert.deepEqual([command, args], ["library_get", { keys: [{ store: "workflowRuns", id: "p" }] }]);
    order.push("guard");
    return [null];
  } } } };
  t.after(() => { globalThis.window = saved; JSON.stringify = stringify; });
  JSON.stringify = function (value, ...args) {
    if (value?.formatVersion === 2 && value?.opId === "agent") order.push("encode");
    return stringify.call(JSON, value, ...args);
  };
  const projectScene = scene([block(0)]), { head, history } = projectScene;
  const patch = new api.SceneOverlay(history).stageEdit({ blocks: [block(0, "minecraft:gold_block")], meta: { author: "agent" } });
  const write = await api.prepareProjectSave({ projectScene, head, patch, opId: "agent" });
  assert.deepEqual(order, ["guard", "encode"]);
  const envelope = JSON.parse(write.encoded);
  assert.equal(envelope.expectedWorkflow, null);
  assert.equal(write.expectedEdit, envelope.mutation.edit.nodeId);
});

test("queue accepts exact append, cursor and metadata receipts and rejects mismatched head edits", async t => {
  const prior = globalThis.window, parse = JSON.parse;
  t.after(() => { globalThis.window = prior; JSON.parse = parse; });
  const { head, history } = scene();
  const accepted = [], sent = [];
  let forged = false;
  JSON.parse = function (input, ...args) {
    if (typeof input === "string" && input.includes('"formatVersion":2,"projectId":"p"')) {
      assert.fail("queue reparsed its encoded commit");
    }
    return parse.call(JSON, input, ...args);
  };
  globalThis.window = { __TAURI__: { core: { async invoke(command, args) {
    assert.equal(command, "library_commit");
    const request = parse(args.projectCommit), before = request.expected, mutation = request.mutation;
    sent.push(mutation.kind);
    const headEditId = forged ? "unexpected" : mutation.kind === "append" ? mutation.edit.nodeId :
      mutation.kind === "move" ? null : before.headEditId;
    const after = { ...before, headEditId, generation: before.generation + 1, revision: before.revision + Number(mutation.kind !== "update") };
    return { status: "committed", receipt: { before, after, projectId: "p", opId: request.opId,
      id: api.projectReceiptId("p", request.opId), requestDigest: await api.projectCommitDigest(args.projectCommit) } };
  } } } };
  const queue = new api.ProjectEditQueue(head, history, { ...events, confirmed(step) { accepted.push(step); } });
  queue.stage(draft => draft.stageEdit({ blocks: [block(1)] }), "Test");
  queue.stage(draft => draft.stageMove(0), "Test");
  const inspection = { waypoints: [], supplies: {}, blocksPerMinute: 20 };
  queue.stageInspection(inspection);
  await queue.drain();
  assert.deepEqual(sent, ["append", "move", "update"]);
  assert.equal(queue.state.problem, undefined);
  assert.equal(accepted.length, 3);
  assert.equal(queue.pending, 0);
  assert.equal(queue.head.headEditId, null);
  forged = true;
  queue.stageInspection(inspection);
  await queue.drain();
  assert.equal(accepted.length, 3);
  assert.equal(queue.pending, 1);
  assert.match(queue.state.problem, /回执/);
});

test("wire-invalid changed strings never enter the visible overlay or queue", () => {
  const { head, history } = scene(), queue = new api.ProjectEditQueue(head, history, events);
  const invalid = "broken" + String.fromCharCode(0xd800);
  const point = { x: 1, y: 0, z: 0 };
  for (const stage of [
    () => queue.stage(draft => draft.stageRetitle("Test", invalid), invalid),
    () => queue.stage(draft => draft.stageEdit({ partChanges: [{ id: "p", name: invalid, min: point, max: point }] }), "Test"),
    () => queue.stageInspection({ supplies: {}, blocksPerMinute: 30, waypoints: [
      { id: "camera", name: invalid, eye: point, target: point, scale: 1, projection: "perspective" },
    ] }),
  ]) {
    assert.throws(stage, /JSON text/);
    assert.equal(queue.pending, 0);
    assert.equal(queue.overlay.pendingCount, 0);
    assert.equal(queue.state.problem, undefined);
  }
});

test("a single nested manual part takes the asynchronous encoder path", async () => {
  const { head, history } = scene(), point = { x: 0, y: 0, z: 0 };
  const patch = new api.SceneOverlay(history).stageEdit({ partChanges: [{ id: "large", name: "manual", min: point, max: point,
    manual: true, cells: Array.from({ length: 9500 }, () => point) }] });
  const write = api.prepareProjectSave({ head, patch, opId: "large-part" });
  assert.ok(write instanceof Promise);
  assert.ok((await write).encoded.length > 190000);
});
