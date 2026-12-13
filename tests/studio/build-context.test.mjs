import assert from "node:assert/strict";
import test from "node:test";
import { emptyBuildScope, readBuildContextTool, updateBuildScope } from "../../apps/studio/src/buildContext.ts";
import { captureBuildRequest } from "../../apps/studio/src/buildRequests.ts";
import { readSelectedBlocks } from "../../apps/studio/src/agentInspection.ts";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { planBuildEdit } from "../../packages/agent-tools/src/build-edit.ts";
import { planMaterialReplacement } from "../../packages/agent-tools/src/index.ts";
import { planTemplateEdit } from "../../packages/agent-tools/src/template-edit.ts";

const point = (x, y = 0, z = 0) => ({ x, y, z });
const a = point(1);
const b = [point(8), point(10)];
const hole = point(9);
const projectBounds = { min: point(0), max: point(11, 1, 1) };
const size = { width: 12, height: 2, length: 2 };
const addReference = (scope, selection) => updateBuildScope(scope, { target: "reference", selection });
const lock = (scope, selection) => updateBuildScope(scope, { target: "write", selection });
const box = (min, max = min) => ({ kind: "box", min, max });
const state = "minecraft:oak_stairs[facing=south]";
const scene = new SceneHistory([a, ...b, hole].map(position => ({ ...position, state })));

function buildContext(scope = emptyBuildScope, blocks = scene.blocks()) {
  return { ...scope, projectId: "test-project", title: "A and B", revision: 7, projectBounds, size, blocks,
    view: { mode: "plan", maxLayer: 0 }, timeline: { position: 0, latestPosition: 0 } };
}

test("pins an exact reference while an independent write lock is created and released", () => {
  const positions = [point(2), { ...a }, { ...a }];
  const reference = addReference(emptyBuildScope, { kind: "blocks", positions });
  const scoped = lock(reference, { kind: "blocks", positions: b });
  positions[1].x = 99;
  const context = buildContext(scoped);
  const summary = readBuildContextTool("scene_context", {}, context);
  assert.equal(summary.contextRevision, 2);
  assert.deepEqual(summary.maskBounds, { from: a, to: point(2) });
  assert.deepEqual(summary.maskBoxes, [a, point(2)].map(cell => ({ from: cell, to: cell })));
  assert.equal(summary.maskCells, 2);
  assert.equal(summary.voxelStudio.restrictionCells, 2);
  assert.deepEqual(summary.selection, { from: b[0], to: b[1] });
  assert.equal(summary.restricted, true);
  assert.deepEqual([...scoped.writeMask], ["8,0,0", "10,0,0"]);
  const marks = readBuildContextTool("inbox.marks", { format: "cells", limit: 1 }, context);
  assert.deepEqual(marks, { requestId: null, format: "cells", cells: 2, total: 2, offset: 0, items: [a], nextOffset: 1 });
  const last = readBuildContextTool("inbox.marks", { format: "cells", offset: marks.nextOffset }, context);
  assert.deepEqual(last, { requestId: null, format: "cells", cells: 2, total: 2, offset: 1, items: [point(2)], nextOffset: null });
  assert.equal(readBuildContextTool("inbox.marks", { requestId: "untracked" }, context).error.code, "request_not_found");
  assert.equal(readBuildContextTool("scene_context", { marks: "summary" }, context).maskBoxes, undefined);
  assert.deepEqual(readBuildContextTool("scene_context", { marks: "cells" }, context).mask, [a, point(2)]);

  const cleared = lock(scoped, null);
  assert.equal(cleared.writeRange, null);
  assert.equal(cleared.writeMask, undefined);
  assert.strictEqual(cleared.reference, scoped.reference);
  assert.equal(cleared.contextRevision, 3);
  assert.deepEqual(readBuildContextTool("inbox.marks", {}, buildContext()).boxes, []);
});

test("reads A outside B, uses sparse inclusive coordinates and refuses stale pages", () => {
  const context = buildContext(lock(addReference(emptyBuildScope, box(a)), box(b[0], b[1])));
  const overview = readBuildContextTool("scene_state", {}, context);
  assert.equal(overview.name, "A and B");
  assert.deepEqual(overview.size, { x: 12, y: 2, z: 2 });
  assert.deepEqual(overview.bounds, { from: a, to: b[1] });
  assert.deepEqual(overview.history, { cursor: 0, length: 0 });
  assert.equal(overview.contextRevision, 2);
  assert.equal(overview.revision, 7);
  assert.equal(overview.blockCount, 4);
  assert.deepEqual(overview.materials, [{ id: state, count: 4 }]);
  assert.equal(readBuildContextTool("scene_state", {}, { ...context, blocks: [] }).bounds, null);

  const region = { from: a, to: point(2) };
  const first = readBuildContextTool("scene_box", { box: region, expectedRevision: 7, limit: 1 }, context);
  assert.deepEqual(first, { revision: 7, box: region, total: 1, offset: 0, blocks: [[1, 0, 0, "oak_stairs[facing=south]"]], nextOffset: null });
  assert.equal(readBuildContextTool("scene_box", { box: { from: point(2), to: a }, expectedRevision: 7 }, context).error.code,
    "invalid_read");
  assert.equal(readBuildContextTool("scene_box", { box: region, expectedRevision: 6 }, context).error.code, "stale_revision");
  assert.equal(readBuildContextTool("scene_box", { box: { from: point(-1), to: a }, expectedRevision: 7 }, context).error.code,
    "region_outside_project");

  const target = { box: { from: b[0], to: b[1] }, expectedRevision: 7, limit: 1 };
  const page = readBuildContextTool("scene_box", target, context);
  assert.deepEqual(page.blocks, [[8, 0, 0, "oak_stairs[facing=south]"]]);
  assert.equal(page.total, 3);
  assert.equal(page.nextOffset, 1);
  assert.deepEqual(readBuildContextTool("scene_box", { ...target, offset: page.nextOffset }, context),
    { revision: 7, box: target.box, total: 3, offset: 1, blocks: [[9, 0, 0, "oak_stairs[facing=south]"]], nextOffset: 2 });
  assert.equal(readBuildContextTool("scene_box", { ...target, offset: page.nextOffset }, { ...context, revision: 8 }).error.code,
    "stale_revision");
});

test("bounds page bytes without dropping a voxel or returning part of its state", () => {
  const large = "mod:block[data=" + "v".repeat(34_000) + "]";
  // Another caller may give the scene snapshot a different order.
  const context = buildContext(emptyBuildScope, [{ ...point(11), state }, ...b.map(position => ({ ...position, state: large }))]);
  const params = { expectedRevision: 7, box: { from: b[0], to: b[1] }, limit: 1024 };
  const first = readBuildContextTool("scene_box", params, context);
  assert.deepEqual(first.blocks, [[8, 0, 0, large]]);
  assert.equal(first.total, 2);
  assert.equal(first.nextOffset, 1);
  const second = readBuildContextTool("scene_box", { ...params, offset: first.nextOffset }, context);
  assert.deepEqual(second.blocks, [[10, 0, 0, large]]);
  assert.equal(second.total, 2);
  assert.equal(second.nextOffset, null);
});

test("legacy write planners obey the lock and its holes while legacy reads follow the current selection", async () => {
  const { writeRange, writeMask } = lock(emptyBuildScope, { kind: "blocks", positions: b });
  const binding = { projectId: "test-project", windowSessionId: "session", generation: 7, selectionRevision: 4, operationId: "old-tool" };
  const context = { ...binding, scene, projectBounds, selection: projectBounds, writeRange, writeMask };
  assert.equal(readSelectedBlocks(context, size, [a]).blocks[0].state, state);

  const inRange = { position: b[0], state: null };
  const immutableHistory = scene.exportSnapshot();
  assert.throws(() => planBuildEdit(context, { ...binding, edits: [inRange, { position: a, state: null }] }),
    { code: "range-outside-write-scope" });
  assert.throws(() => planBuildEdit(context, { ...binding, edits: [inRange, { position: hole, state: null }] }),
    { code: "range-outside-write-scope" });
  assert.throws(() => planBuildEdit(context, { ...binding, selectionRevision: 3, edits: [inRange] }), { code: "stale-selection" });
  assert.equal(planBuildEdit(context, { ...binding, edits: [inRange] }).diff.changed, 1);

  const plan = planMaterialReplacement(context, { ...binding, range: writeRange, fromBlockId: "minecraft:oak_stairs",
    toBlockId: "minecraft:spruce_stairs" });
  assert.deepEqual(plan.changes, b.map(position => ({ ...position, state: "minecraft:spruce_stairs[facing=south]" })));
  await assert.rejects(planTemplateEdit(context, { ...binding, kind: "template", position: hole, edit: { turns: 1 } }),
    { code: "range-outside-write-scope" });
  assert.deepEqual(scene.exportSnapshot(), immutableHistory);
});

test("request marks stay attached to their ID and project after the live reference moves", () => {
  const positions = [{ ...a }, point(3)];
  const first = captureBuildRequest("test-project", "   Reference the two marked cells  ", { kind: "blocks", positions }, { revision: 1, blocks: [a] });
  const second = captureBuildRequest("test-project", "No reference", null);
  positions[0].x = 11;
  const live = addReference(emptyBuildScope, box(b[0], b[1]));
  const other = captureBuildRequest("another-project", "Private to another project", box(a));
  const context = { ...buildContext(live), requests: [first, second, other], requestTotal: 2 };

  const found = readBuildContextTool("scene_context", {}, context);
  assert.equal(found.voxelStudio.requestCount, 2);
  assert.deepEqual(found.requests.map(row => [row.id, row.text, row.context]), [
    [first.id, "Reference the two marked cells", { revision: 1, selection: null, maskCells: 2, maskBounds: { from: a, to: point(3) } }],
    [second.id, "No reference", { selection: null, maskCells: 0 }],
  ]);
  assert.equal(found.requests[0].marked, 1);
  const read = (args, request) => readBuildContextTool("inbox.marks", args, context, request);
  const page = read({ requestId: first.id, format: "cells", limit: 1 }, first);
  assert.deepEqual(page, { requestId: first.id, format: "cells", cells: 2, total: 2, offset: 0, items: [a], nextOffset: 1 });
  assert.deepEqual(read({ requestId: first.id, format: "cells", offset: page.nextOffset }, first).items, [point(3)]);
  assert.deepEqual(read({ requestId: second.id, format: "cells" }, second).items, []);
  assert.deepEqual(read({}, first).boxes, [{ from: b[0], to: b[1] }]);
  assert.equal(read({ requestId: other.id }, other).error.code, "request_not_found");
  assert.equal(read({ requestId: first.id }).error.code, "request_not_found");
  assert.throws(() => captureBuildRequest("test-project", " ", null), RangeError);
});

test("request and live mark summaries share the model budget and large snapshots page without expansion", () => {
  const hugeBox = box(point(0), point(65_534, 65_534, 65_534));
  const request = captureBuildRequest("test-project", "参考".repeat(2000), hugeBox);
  const marks = { kind: "blocks", positions: Array.from({ length: 1000 }, (_, x) => point(10_000 + x, 11_000, 12_000)) };
  const scope = addReference(emptyBuildScope, marks);
  const requests = Array.from({ length: 18 }, (_, i) => ({ ...request, id: `request-${i}` }));
  const context = { ...buildContext(scope), requests, requestTotal: requests.length };
  const result = readBuildContextTool("scene_context", {}, context);
  assert(Buffer.byteLength(JSON.stringify(result)) <= 44 * 1024);
  assert.equal(result.requests.length, 16);
  assert.equal(result.requests[0].id, "request-2");
  assert.equal(result.requests[0].voxelStudio.textTruncated, true);
  assert.equal(result.voxelStudio.requestCount, 18);
  assert.equal(result.maskCells, 1000);
  assert.equal(result.maskBoxesTotal, 1000);
  assert(Buffer.byteLength(JSON.stringify(readBuildContextTool("scene_context", { marks: "cells" }, context))) <= 44 * 1024);

  const offset = request.referenceCells - 2;
  const page = readBuildContextTool("inbox.marks", { requestId: request.id, format: "cells", offset, limit: 64 }, context, request);
  assert.equal(page.total, 65_535 ** 3);
  assert.equal(page.offset, offset);
  assert.deepEqual(page.items, [point(65_534, 65_534, 65_533), point(65_534, 65_534, 65_534)]);
  assert.equal(page.nextOffset, null);
  assert.deepEqual(readBuildContextTool("inbox.marks", { requestId: request.id }, context, request).boxes,
    [{ from: hugeBox.min, to: hugeBox.max }]);
});

test("pinned box pages retain x/y/z order and count when offset crosses sparse page boundaries", async () => {
  const { ScenePageRoot } = await import("../../packages/core/src/index.ts");
  const blocks = [33, 17, 1].flatMap(x => [19, 0].flatMap(y => [17, 0].map(z => ({ x, y, z, state: "minecraft:stone" }))));
  const query = ScenePageRoot.from({ forEachBlock: visit => blocks.forEach(visit) }, {});
  const box = { from: { x: 0, y: 0, z: 0 }, to: { x: 33, y: 19, z: 17 } };
  const context = { revision: 4, projectBounds: { min: box.from, max: box.to } };
  blocks.sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z);
  for (const offset of [0, 2, 5, 11, 12, 99]) {
    const args = { expectedRevision: 4, box, offset, limit: 3 };
    const reference = readBuildContextTool("scene_box", args, { ...context, blocks });
    assert.deepEqual(readBuildContextTool("scene_box", args, { ...context, query, get blocks() { assert.fail("materialized box"); } }), reference);
  }
});
