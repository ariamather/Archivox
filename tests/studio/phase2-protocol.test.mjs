import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { SceneHistory, SceneOverlay } from "../../packages/core/src/index.ts";
import { workflowFixture } from "../../packages/core/test/workflow-fixture.ts";
import {
  assertProjectHead, decodeProjectCommit, encodeProjectBlock, encodeProjectCommit, planProjectCommit, projectCommitDigest,
  projectCommitEarlyResult, projectCommitReadSet, projectHeadToken, projectMutationFromPatch, projectPath, projectReceiptId,
  projectRowsFromSnapshot, projectSideKey, projectSnapshot, projectSummary, replayProjectHistory, toProjectJson,
} from "../../apps/studio/src/projectPersistenceProtocol.ts";

const air = "minecraft:air";
const stone = "minecraft:stone";
const point = (x = 0) => ({ x, y: 0, z: 0 });
const block = (x, state = stone) => ({ ...point(x), state });
const summary = { title: "Workshop", size: { width: 9, height: 9, length: 9 }, updated: 1 };
const refs = { sourceId: null, assetsId: null, programStateId: null, inspectionId: null };
const head = { formatVersion: 2, id: "project", baseId: "base", headEditId: null, latestEditId: null, cursor: 0,
  revision: 0, blockRevision: 0, generation: 1, summary, ...refs };
const base = { baseId: "base", blocks: [], parts: [], workflow: { guides: [], ownership: [] } };
const request = (opId, mutation, current = head, extra = {}) => ({
  formatVersion: 2, projectId: current?.id ?? head.id, opId, expected: current ? projectHeadToken(current) : null, mutation, ...extra,
});
const creation = (overrides = {}, edits = []) => ({ kind: "create", head: { ...head, ...overrides }, base, edits });
const edit = (nodeId, parent, position, blocks = [block(position)], extra = {}) => ({
  nodeId, parent, baseId: base.baseId, position, blocks, partChanges: [], ...extra,
});
const append = (entry, extra = {}) => ({ kind: "append", edit: entry, updated: 2, ...extra });
const move = (cursor, blocksChanged) => ({ kind: "move", cursor, blocksChanged, updated: 3 });

async function plan(input, current, context = {}) {
  const encoded = encodeProjectCommit(input);
  const decoded = decodeProjectCommit(encoded);
  assert.deepEqual(decoded, input);
  return planProjectCommit(decoded, await projectCommitDigest(encoded), { current, ...context });
}

function committed(plan) {
  assert.equal(plan.result.status, "committed", JSON.stringify(plan.result));
  return plan;
}

function rejected(plan, status) {
  assert.equal(plan.result.status, status, JSON.stringify(plan.result));
  assert.deepEqual(Object.keys(plan), ["result"]);
  return plan.result;
}

test("fixed UTF-8 create request and digest can be consumed directly by either backend", async () => {
  const encoded = '{"formatVersion":2,"projectId":"project","opId":"create","expected":null,"mutation":{"kind":"create","head":{"formatVersion":2,"id":"project","baseId":"base","headEditId":null,"latestEditId":null,"cursor":0,"revision":0,"blockRevision":0,"generation":1,"summary":{"title":"Workshop","size":{"width":9,"height":9,"length":9},"updated":1},"sourceId":null,"assetsId":null,"programStateId":null,"inspectionId":null},"base":{"baseId":"base","blocks":[],"parts":[],"workflow":{"guides":[],"ownership":[]}},"edits":[]}}';
  const expected = request("create", creation(), null);
  assert.equal(encodeProjectCommit(expected), encoded);
  const decoded = decodeProjectCommit(encoded);
  const digest = await projectCommitDigest(encoded);
  assert.equal(digest, "34fea82aa036e67cd28f666ba465e1f21f270985fb02472827d5d5a385ca0e83");
  assert.equal(digest, createHash("sha256").update(encoded, "utf8").digest("hex"));
  assert.deepEqual(committed(planProjectCommit(decoded, digest, { current: null })), {
    result: { status: "committed", receipt: { id: '["project","create"]', projectId: "project", opId: "create",
      requestDigest: digest, before: null, after: projectHeadToken(head) } },
    projects: [{ id: head.id, value: head }], bases: [base], edits: [], payloads: [], writes: [],
  });
  assert.deepEqual(projectSummary(head), { id: "project", generation: 1, ...summary });
  for (const sourceFormat of ["schem", "litematic", "nbt", "schematic"]) {
    assert.doesNotThrow(() => assertProjectHead({ ...head, summary: { ...summary, sourceFormat } }));
  }
  const jsonHead = { ...head, summary: { ...summary, sourceFormat: "json" } };
  assert.throws(() => assertProjectHead(jsonHead), /project persistence summary/);
  assert.throws(() => decodeProjectCommit(JSON.stringify(request("create", creation(jsonHead), null))), /project persistence summary/);
});

test("a single-cell append only needs a bounded root and its new node key", async () => {
  const entity = new Uint8Array([0, 1, 255]);
  const entry = edit("n1", null, 1, [encodeProjectBlock({ ...block(1), entity })], { meta: { id: "portable-id" } });
  entity[1] = 9;
  assert.deepEqual(entry.blocks[0].entity, [0, 1, 255]);
  const input = request("single", append(entry));
  const encoded = encodeProjectCommit(input);
  const decoded = decodeProjectCommit(encoded);
  assert.deepEqual(projectCommitReadSet(decoded, head), { projectIds: [], baseIds: [], nodeIds: ["n1"], payloadIds: [], checks: [] });
  const context = { current: head, get history() { throw new Error("ordinary append must not read history"); } };
  const p = committed(planProjectCommit(decoded, await projectCommitDigest(encoded), context));
  assert.deepEqual(p.bases, []);
  assert.deepEqual(p.payloads, []);
  assert.deepEqual(p.edits, [entry]);
  assert.deepEqual(p.projects[0].value, { ...head, cursor: 1, revision: 1, blockRevision: 1, generation: 2,
    headEditId: "n1", latestEditId: "n1", summary: { ...summary, updated: 2 } });
  const large = { ...head, cursor: 70_000, revision: 70_005, blockRevision: 70_000, generation: 70_010,
    headEditId: "previous", latestEditId: "previous" };
  const largeRequest = request("single", append(edit("n1", "previous", 70_001, entry.blocks)), large);
  assert.deepEqual(projectCommitReadSet(largeRequest, large), projectCommitReadSet(decoded, head));
  assert.ok(Math.abs(encodeProjectCommit(largeRequest).length - encoded.length) < 30);
  assert.ok(encodeProjectCommit(largeRequest).length < 600);
  assert.deepEqual(encodeProjectBlock({ ...block(-1, air), entity }), block(-1, air));
});

test("scope locks survive snapshots, appends, checkout and archive with the legacy alias", async () => {
  const scopeLock = { scopeId: "wing", baseMarker: "standalone-base", partIds: [] };
  const original = new SceneHistory([], [], { guides: [], ownership: [], scopeLock });
  const standalone = original.exportSnapshot();
  assert.deepEqual(standalone.baseWorkflow.scopeLock, scopeLock);
  const rows = projectRowsFromSnapshot(standalone, head, position => "workflow-" + position);
  const imported = committed(await plan(request("seed-scope", { kind: "create", ...rows }, null), null));
  assert.deepEqual(projectSnapshot(rows).baseWorkflow.scopeLock, scopeLock);
  assert.deepEqual(replayProjectHistory(rows).workflowState().scopeLock, scopeLock);
  const baseHead = imported.projects[0].value;
  const shellLock = { baseMarker: "accepted", partIds: [] };
  const root = { guides: [], ownership: [], scopeLock: { ...shellLock, scopeId: "root" }, shellLock };
  const legacy = { guides: [], ownership: [], shellLock };
  const rootEdit = edit("root", null, 1, [], { workflow: root, meta: { marker: "accepted" } });
  const appended = committed(await plan(request("approve", append(rootEdit), baseHead), baseHead));
  const accepted = appended.projects[0].value;
  assert.deepEqual(replayProjectHistory({ head: accepted, base: rows.base, edits: appended.edits }).workflowState(), root);
  const checkout = committed(await plan(request("undo", move(0, false), accepted), accepted, { history: appended.edits }));
  const rolledBack = checkout.projects[0].value;
  assert.deepEqual(replayProjectHistory({ head: rolledBack, base: rows.base, edits: appended.edits }).workflowState().scopeLock, scopeLock);
  const redo = committed(await plan(request("redo", move(1, false), rolledBack), rolledBack, { history: appended.edits }));
  const beforeArchive = redo.projects[0].value;
  const archived = committed(await plan(request("archive", { kind: "update", updated: 4, summary: { archived: true } },
    beforeArchive), beforeArchive));
  assert.deepEqual(replayProjectHistory({ head: archived.projects[0].value, base: rows.base, edits: appended.edits }).workflowState(), root);
  const legacyEdit = edit("legacy", "root", 2, [], { workflow: legacy, meta: { marker: "legacy" } });
  const continued = committed(await plan(request("legacy", append(legacyEdit), accepted), accepted));
  assert.deepEqual(replayProjectHistory({ head: continued.projects[0].value, base: rows.base,
    edits: [...appended.edits, ...continued.edits] }).workflowState(), legacy);
  const mismatched = { ...root, shellLock: { ...shellLock, baseMarker: "other-head" } };
  assert.throws(() => decodeProjectCommit(encodeProjectCommit(request("bad-scope", append({ ...rootEdit, workflow: mismatched }), baseHead))),
    /scope lock disagrees/);
});

test("cold replace checks new immutable identities and preserves the previous head at its exact cursor", async () => {
  const wire = await readFile(new URL("phase2-replace-vector.json", import.meta.url), "utf8");
  const input = decodeProjectCommit(wire);
  const digest = await projectCommitDigest(wire);
  assert.equal(digest, "a86e26ba610d2a68b9009b58fbb366edecee9dda265a8950bc54c7d9fc159fe7");
  const before = { ...head, sourceId: "previous-source" };
  const { mutation } = input;
  assert.deepEqual(projectCommitReadSet(input, before), {
    projectIds: ["old-history"], baseIds: ["replacement-base"], nodeIds: ["replacement-redo"],
    payloadIds: ["replacement-source"], checks: [],
  });
  const p = committed(planProjectCommit(input, digest, { current: before }));
  assert.deepEqual(p.projects, [
    { id: "old-history", value: { ...before, id: "old-history", summary: { ...summary, title: "Workshop · 历史分支",
      updated: 7, archived: false, origin: { projectId: "project", revision: 1 } } } },
    { id: "project", value: mutation.head },
  ]);
  assert.deepEqual(p.bases, [mutation.base]);
  assert.deepEqual(p.edits, mutation.edits);
  assert.deepEqual(p.result.receipt, {
    id: '["project","replace"]', projectId: "project", opId: "replace", requestDigest: digest,
    before: projectHeadToken(before), after: projectHeadToken(mutation.head), createdProjectId: "old-history",
  });
  assert.equal(projectSnapshot(mutation).edits.length, 1);
  const replay = planProjectCommit(input, digest, { current: mutation.head, receipt: p.result.receipt });
  assert.deepEqual(replay, { result: { status: "replayed", receipt: p.result.receipt } });
  const conflict = planProjectCommit(input, digest, { current: mutation.head });
  assert.deepEqual(conflict.result, { status: "conflict", current: projectHeadToken(mutation.head) });
  for (const context of [
    { projectIds: new Set(["old-history"]) },
    { baseIds: new Set(["replacement-base"]) },
    { nodeIds: new Set(["replacement-redo"]) },
  ]) rejected(planProjectCommit(input, digest, { current: before, ...context }), "conflict");
  const archived = { ...before, summary: { ...summary, archived: true } };
  rejected(planProjectCommit(input, digest, { current: archived }), "invalid");
  assert.throws(() => decodeProjectCommit(encodeProjectCommit({ ...input, expected: null })), /request target/);
  assert.throws(() => decodeProjectCommit(encodeProjectCommit({ ...input,
    mutation: { ...mutation, head: { ...mutation.head, generation: 3 } } })), /request target/);
});

test("exact retry takes priority over a newer or deleted root, even for no-op writes", async () => {
  const input = request("retry", { kind: "update", updated: 19, summary: { size: { length: 9, width: 9, height: 9 } } },
    head, { result: { accepted: true } });
  const encoded = encodeProjectCommit(input);
  const digest = await projectCommitDigest(encoded);
  const first = committed(await plan(input, head));
  assert.deepEqual(first.projects, []);
  const { receipt } = first.result;
  assert.deepEqual(receipt.before, receipt.after);
  assert.deepEqual(receipt.result, { accepted: true });
  assert.equal(receipt.id, projectReceiptId("project", "retry"));
  for (const current of [null, { ...head, generation: 10 }]) {
    assert.deepEqual(projectCommitEarlyResult(input, digest, { current, receipt }), { status: "replayed", receipt });
    assert.deepEqual(await plan(input, current, { receipt }), { result: { status: "replayed", receipt } });
  }
  const alternate = request("retry", { kind: "none" });
  rejected(await plan(alternate, head, { receipt }), "opIdReused");
  const reformatted = " " + encoded;
  assert.notEqual(await projectCommitDigest(reformatted), digest);
  assert.deepEqual(projectCommitEarlyResult(decodeProjectCommit(reformatted), await projectCommitDigest(reformatted), { current: head, receipt }),
    { status: "opIdReused" });
  assert.deepEqual(rejected(await plan(input, { ...head, generation: 10 }), "conflict").current,
    { ...projectHeadToken(head), generation: 10 });
  assert.equal(rejected(await plan(input, null), "conflict").current, null);
});

test("undo and redo move the root, while branching retains the old tip and shares references", async () => {
  const refs = { sourceId: "source", assetsId: "manifest", programStateId: "program", inspectionId: "inspection" };
  const n1 = edit("first", null, 1);
  const n2 = edit("old-tip", "first", 2, [], { meta: { id: "title-change", title: { before: "Workshop", after: "Renamed" } } });
  const p1 = committed(await plan(request("step1", append(n1), { ...head, ...refs }), { ...head, ...refs })).projects[0].value;
  const p2 = committed(await plan(request("step2", append(n2), p1), p1)).projects[0].value;
  assert.equal(p2.summary.title, "Renamed");
  assert.equal(p2.blockRevision, p1.blockRevision);
  const history = [n2, n1];
  const undone = committed(await plan(request("undo", move(1, false), p2), p2, { history }));
  const p3 = undone.projects[0].value;
  assert.deepEqual(undone.edits, []);
  assert.equal(p3.summary.title, "Workshop");
  assert.equal(p3.latestEditId, "old-tip");
  assert.equal(p3.headEditId, "first");
  assert.equal(p3.blockRevision, 1);

  const redo = committed(await plan(request("redo", move(2, false), p3), p3, { history }));
  assert.equal(redo.projects[0].value.summary.title, "Renamed");
  assert.equal(redo.projects[0].value.headEditId, "old-tip");

  const n3 = edit("new-tip", "first", 2, [block(1, air)], { meta: { id: "title-change" } });
  rejected(await plan(request("unpreserved", append(n3), p3), p3), "invalid");
  const branch = committed(await plan(request("branch", append(n3, { branchId: "retained" }), p3), p3, { history }));
  const [retained, live] = branch.projects.map(row => row.value);
  assert.equal(retained.summary.title, "Renamed · 历史分支");
  assert.equal(retained.latestEditId, "old-tip");
  assert.equal(retained.headEditId, "old-tip");
  assert.equal(retained.generation, 1);
  assert.equal(retained.baseId, live.baseId);
  assert.equal(live.latestEditId, "new-tip");
  assert.equal(live.blockRevision, 2);
  for (const [key, value] of Object.entries(refs)) {
    assert.equal(retained[key], value);
    assert.equal(live[key], value);
  }
  assert.deepEqual(branch.edits, [n3]);
  assert.deepEqual(branch.bases, []);
  assert.deepEqual(branch.payloads, []);
  assert.equal(branch.result.receipt.createdProjectId, "retained");
  assert.deepEqual(projectPath(retained, [n3, n2, n1]), [n1, n2]);
  assert.deepEqual(projectPath(live, [n3, n2, n1]), [n1, n3]);
});

test("the core patch bridge preserves the confirmed net block revision after a history jump", async () => {
  const history = new SceneHistory();
  const overlay = new SceneOverlay(history);
  const data = projectRowsFromSnapshot(history.exportSnapshot(), head, pos => "unused-" + pos);
  let current = data.head;
  const edits = [];
  for (const [index, value] of [block(0), block(0, air)].entries()) {
    const patch = overlay.stageEdit({ blocks: [value] });
    const mutation = projectMutationFromPatch(current, patch, { updated: 2, nodeId: "node-" + index });
    const p = committed(await plan(request("append-" + index, mutation, current), current));
    current = p.projects[0].value;
    edits.push(...p.edits);
    overlay.confirm(patch);
  }
  const patch = overlay.stageMove(0);
  const mutation = projectMutationFromPatch(current, patch, { updated: 3 });
  assert.deepEqual(mutation, move(0, false));
  const p = committed(await plan(request("zero-net", mutation, current), current, { history: edits }));
  const moved = p.projects[0].value;
  overlay.confirm(patch);
  assert.equal(moved.blockRevision, history.blockRevision);
  assert.equal(moved.revision, history.revision);
  assert.equal(replayProjectHistory({ head: moved, base, edits }).blockRevision, moved.blockRevision);
  assert.throws(() => projectMutationFromPatch(moved, patch, { updated: 4 }), /patch context/);
});

test("copy and delete leave immutable dependencies and the original receipt identity intact", async () => {
  const payloads = [
    { id: "original", kind: "source", value: "c2NoZW0=" },
    { id: "assets", kind: "assets", value: ["physical"] },
    { id: "physical", kind: "asset", value: { id: "logical", title: "Stone", versions: [] } },
    { id: "program", kind: "programState", value: [{ marker: "recipe" }] },
    { id: "inspection", kind: "inspection", value: { waypoints: [], supplies: {}, blocksPerMinute: 20 } },
  ];
  const attached = { sourceId: "original", assetsId: "assets", programStateId: "program", inspectionId: "inspection" };
  const source = committed(await plan(request("initial", creation(attached), null, { payloads }), null)).projects[0].value;
  const copyInput = request("clone", { kind: "copy", id: "new", updated: 5 }, source);
  const p = committed(await plan(copyInput, source));
  assert.deepEqual(p.projects, [{ id: "new", value: { ...source, id: "new", summary: {
    ...summary, title: "Workshop · 副本", updated: 5, archived: false, origin: { projectId: "project", revision: 1 },
  } } }]);
  assert.deepEqual(p.result.receipt.before, p.result.receipt.after);
  assert.deepEqual(p.bases, []);
  assert.deepEqual(p.edits, []);
  assert.deepEqual(p.payloads, []);
  assert.deepEqual(projectCommitReadSet(copyInput, source).payloadIds, []);
  rejected(await plan(copyInput, source, { projectIds: new Set(["new"]) }), "conflict");
  const removal = committed(await plan(request("remove", { kind: "delete" }), source));
  assert.deepEqual(removal.projects, [{ id: "project", value: null }]);
  assert.deepEqual(removal.payloads, []);
  assert.equal(removal.result.receipt.after, null);
  assert.deepEqual(await plan(copyInput, null, { receipt: p.result.receipt }),
    { result: { status: "replayed", receipt: p.result.receipt } });
});

test("asset updates reference immutable records, and reject dangling or unreferenced rows", async () => {
  const asset = { id: "physical", kind: "asset", value: { id: "logical", versions: [] } };
  const manifest = { id: "manifest", kind: "assets", value: ["physical"] };
  const input = request("assets", { kind: "update", updated: 6, refs: { assetsId: "manifest" } }, head, { payloads: [manifest] });
  assert.deepEqual(projectCommitReadSet(input, head).payloadIds, ["manifest", "physical"]);
  rejected(await plan(input, head), "invalid");
  rejected(await plan(input, head, { payloadKinds: new Map([["physical", "source"]]) }), "invalid");
  const updated = committed(await plan(input, head, { payloadKinds: new Map([["physical", "asset"]]) }));
  assert.equal(updated.projects[0].value.assetsId, "manifest");
  assert.equal(updated.projects[0].value.revision, head.revision);
  assert.equal(updated.projects[0].value.generation, head.generation + 1);
  rejected(await plan({ ...input, payloads: [manifest, asset] }, head, { payloadKinds: new Map([["physical", "asset"]]) }), "conflict");
  rejected(await plan({ ...input, mutation: { kind: "none" }, payloads: [asset] }, head), "invalid");
  const p = committed(await plan({ ...input, payloads: [manifest, asset] }, head));
  assert.deepEqual(p.payloads, [manifest, asset]);
});

test("side write CAS and existing Agent/Workflow receipt invariants are part of one write set", async () => {
  const run = { projectId: "project", runId: "run", runVersion: 5, artifacts: {} };
  const workflowReceiptId = '["project","approve"]';
  const workflowRunCheck = { store: "workflowRuns", id: "project", runVersion: 4 };
  const checks = [workflowRunCheck, { store: "workflowReceipts", id: workflowReceiptId, generation: null }];
  const writes = [
    { store: "workflowRuns", id: "project", value: { id: "project", run } },
    { store: "workflowReceipts", id: workflowReceiptId, value: { id: workflowReceiptId, run, digest: "a".repeat(64) } },
  ];
  const context = { sideVersions: new Map([[projectSideKey(workflowRunCheck), 4]]) };
  const input = request("workflow", append(edit("workflow-node", null, 1)), head, { checks, writes });
  const p = committed(await plan(input, head, context));
  assert.equal(p.projects.length, 1);
  assert.equal(p.edits.length, 1);
  assert.deepEqual(p.writes, writes);
  assert.equal(p.result.receipt.after.generation, 2);
  assert.deepEqual(rejected(await plan(input, head), "conflict").current, projectHeadToken(head));
  const workflowOnly = committed(await plan({ ...input, mutation: { kind: "none" } }, head, context));
  assert.deepEqual(workflowOnly.projects, []);
  assert.deepEqual(workflowOnly.writes, writes);
  assert.equal(workflowOnly.result.receipt.after.generation, 1);
  rejected(await plan({ ...input, writes: [writes[0], { ...writes[1], value: { ...writes[1].value, run: { ...run, runVersion: 6 } } }] },
    head, context), "invalid");

  const agentId = '["project","session","operation"]';
  const agentRequest = { projectId: "project", windowSessionId: "session", operationId: "operation", generation: 1 };
  const receipt = { ...agentRequest, generationBefore: 1, generationAfter: 1, changed: 0 };
  const agent = request("agent", { kind: "none" }, head, {
    checks: [{ store: "agentReceipts", id: agentId, generation: null }],
    writes: [{ store: "agentReceipts", id: agentId, value: { id: agentId, request: agentRequest, receipt } }],
  });
  const noAgentChange = committed(await plan(agent, head));
  assert.deepEqual(noAgentChange.projects, []);
  assert.equal(noAgentChange.writes[0].value.receipt.changed, 0);
  rejected(await plan({ ...agent, mutation: input.mutation }, head), "invalid");
});

test("v1 round trip keeps initial parts/workflow, entity bytes, deletions, metadata and redo", () => {
  const { macro: { guides: [guide] } } = workflowFixture();
  const point0 = point();
  const part = { id: "part", name: "Wall", min: point0, max: point0 };
  const history = new SceneHistory([{ ...block(0), entity: new Uint8Array([0, 255]) }], [part], { guides: [guide], ownership: [] });
  assert.ok(history.apply([{ ...block(0, air) }], [{ id: part.id, removed: true }], { id: "shared-meta", marker: "removed" }));
  assert.ok(history.applyWorkflow([], { guides: [], ownership: [] }, { id: "shared-meta", marker: "workflow" }));
  history.undo();
  const before = history.exportSnapshot();
  const rows = projectRowsFromSnapshot(before, { id: "project", baseId: "old-base", generation: 19, summary },
    position => `n-${position}`);
  assert.equal(rows.head.headEditId, "n-1");
  assert.equal(rows.head.latestEditId, "n-2");
  assert.equal(rows.head.generation, 19);
  assert.equal(rows.head.blockRevision, before.revision);
  assert.deepEqual(rows.base.parts, [part]);
  assert.deepEqual(rows.base.workflow.guides, [guide]);
  assert.deepEqual(rows.base.blocks[0].entity, [0, 255]);
  assert.deepEqual(rows.edits.map(row => row.meta.id), ["shared-meta", "shared-meta"]);
  assert.deepEqual(rows.edits[0].blocks, [block(0, air)]);
  assert.deepEqual(projectSnapshot(rows), before);
  const loaded = replayProjectHistory(rows);
  assert.deepEqual(loaded.exportSnapshot(), before);
  assert.ok(loaded.canRedo);
  assert.ok(loaded.undo());
  assert.deepEqual(loaded.blockAt(point0).entity, Uint8Array.from([0, 255]));
  assert.deepEqual(loaded.parts(), [part]);
  const wire = projectSnapshot(rows);
  wire.base[0].entity[0] = 100;
  assert.equal(rows.base.blocks[0].entity[0], 0);
});

test("reopens a 5,000-step path from one indexed batch, ignoring sibling edit IDs", () => {
  const steps = 5000;
  const edits = Array.from({ length: steps }, (_, at) =>
    edit(`node-${at + 1}`, at ? `node-${at}` : null, at + 1, [block(0, at % 2 ? air : stone)]));
  const headForBatch = { ...head, headEditId: "node-4999", latestEditId: "node-5000", cursor: 4999, revision: 5001, blockRevision: 5001 };
  const sibling = edit("sibling", "node-4999", 5000);
  const rows = { head: headForBatch, base, edits: [sibling, ...edits.toReversed()] };
  assert.deepEqual(projectPath(headForBatch, rows.edits), edits);
  const loaded = replayProjectHistory(rows);
  assert.equal(loaded.version, 4999);
  assert.equal(loaded.latestVersion, steps);
  assert.equal(loaded.blockAt(point()).state, stone);
  assert.ok(loaded.redo());
  assert.equal(loaded.blockAt(point()), undefined);
  assert.throws(() => projectPath(headForBatch, rows.edits.filter(row => row.nodeId !== "node-4100")), /edit path/);
  assert.throws(() => projectPath(headForBatch, [...rows.edits, sibling]), /indexed edit set/);
});

test("malformed shapes, wrong linkage, collisions, and overflow do not produce a write plan", async () => {
  const invalid = (input, expression) => assert.throws(() => decodeProjectCommit(encodeProjectCommit(input)), expression);
  assert.throws(() => assertProjectHead({ ...head, snapshot: {} }), /head/);
  assert.throws(() => toProjectJson({ binary: new Uint8Array([0]) }), /JSON value/);
  assert.throws(() => toProjectJson({ finite: Infinity }), /JSON value/);
  invalid(request("empty", append(edit("empty", null, 1, []))), /empty edit/);
  invalid(request("bad-entity", append(edit("entity", null, 1, [{ ...block(1), entity: [256] }]))), /block/);
  invalid(request("air-entity", append(edit("entity", null, 1, [{ ...block(1, air), entity: [] }]))), /block/);
  invalid(request("orphan-create", creation({}, [edit("stray", null, 1)]), null), /create history/);
  rejected(await plan(request("base", append({ ...edit("n1", null, 1), baseId: "foreign" })), head), "invalid");
  rejected(await plan(request("parent", append(edit("n1", "other", 2))), head), "invalid");
  rejected(await plan(request("collision", append(edit("n1", null, 1))), head, { nodeIds: new Set(["n1"]) }), "conflict");
  rejected(await plan(request("bad-undo", move(0, true)), head), "invalid");
  const old = { ...head, generation: Number.MAX_SAFE_INTEGER };
  rejected(await plan(request("overflow", append(edit("n1", null, 1)), old), old), "invalid");
  assert.deepEqual(committed(await plan(request("no-overflow", { kind: "none" }, old), old)).projects, []);
});


test("guarded size updates advance only generation or persist only a no-op receipt", async () => {
  const current = { ...head, latestEditId: "redo", generation: 12, revision: 8, blockRevision: 3,
    sourceId: "source", assetsId: "assets", inspectionId: "inspection", programStateId: "program", referenceAssetsId: "references",
    summary: { ...summary, expandable: false, origin: { projectId: "parent", revision: 3 } } };
  for (const [writeOrigin, size, delta] of [
    ["user", { width: 12, height: 5, length: 9 }, 1], ["agent", current.summary.size, 0],
  ]) {
    const result = { changed: Boolean(delta), revision: current.generation + delta };
    const input = request("guarded-resize", { kind: "update", summary: { size }, updated: 20 }, current,
      { expectedWorkflow: null, writeOrigin, result });
    assert.deepEqual(projectCommitReadSet(input, current), {
      projectIds: [], baseIds: [], nodeIds: [], payloadIds: [], checks: [],
    });
    const token = projectHeadToken(current);
    const after = { ...token, generation: current.generation + delta };
    const encoded = encodeProjectCommit(input);
    const planWithoutRun = committed(planProjectCommit(decodeProjectCommit(encoded), await projectCommitDigest(encoded),
      { current, get history() { assert.fail("resize read history"); } }));
    assert.deepEqual(planWithoutRun.projects, delta ? [{ id: current.id, value: {
      ...current, ...after, summary: { ...current.summary, size, updated: 20 },
    } }] : []);
    for (const key of ["edits", "bases", "payloads", "writes"]) assert.deepEqual(planWithoutRun[key], []);
    assert.deepEqual(planWithoutRun.result.receipt.before, token);
    assert.deepEqual(planWithoutRun.result.receipt.after, after);
    assert.deepEqual(planWithoutRun.result.receipt.result, result);
    const activeWorkflow = { runId: "race", runVersion: 1 };
    rejected(await plan(input, current, { activeWorkflow }), "conflict");
    committed(await plan(input, current, { activeWorkflow: { ...activeWorkflow, archived: true } }));
    rejected(await plan(input, { ...current, generation: current.generation + 1 }), "conflict");
  }
});
