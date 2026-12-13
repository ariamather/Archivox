import assert from "node:assert/strict";
import test from "node:test";
import { readProjectOverview, readSelectedBlocks } from "../../apps/studio/src/agentInspection.ts";
import { inspectBuildScene } from "../../apps/studio/src/agentSceneReport.ts";
import { SceneHistory, ScenePageRoot, createCandidatePageRoot } from "../../packages/core/src/index.ts";
import { inspectWorkflowCandidate } from "../../packages/workflow-kernel/src/workflowInspection.ts";

const size = { width: 5, height: 3, length: 4 };
const modded = { x: 0, y: 1, z: 1 };
const gap = { x: 1, y: 1, z: 1 };
const empty = { x: 2, y: 1, z: 1 };
const outside = { x: 4, y: 1, z: 1 };
const positionRange = { min: modded, max: empty };
const state = "copycats:copycat_byte[facing=south,waterlogged=false]";

function fixture() {
  const scene = new SceneHistory([
    { ...modded, state, entity: new Uint8Array([15, 42, 82]) },
    { ...gap, state: "minecraft:stone" },
    { ...outside, state: "minecraft:diamond_block" },
  ], [{ id: "trim", name: "Corner trim", ...positionRange }]);
  return { projectId: "paired", windowSessionId: "private-session", generation: 9, selectionRevision: 5,
    selection: positionRange, selectionMask: new Set(["0,1,1", "2,1,1"]), scene };
}

test("reads exact modded states and selected air without exposing entity data or changing the scene", () => {
  const context = fixture();
  const original = context.scene.exportSnapshot();
  assert.deepEqual(readSelectedBlocks(context, size, [empty, modded]), {
    projectId: "paired", generation: 9, selectionRevision: 5,
    blocks: [
      { position: empty, state: "minecraft:air", blockId: "minecraft:air", properties: {}, hasBlockEntity: false },
      { position: modded, state, blockId: "copycats:copycat_byte", properties: { facing: "south", waterlogged: "false" }, hasBlockEntity: true },
    ],
  });
  assert.deepEqual(context.scene.exportSnapshot(), original);
});

test("rejects an entire batch for an arbitrary outside block, a selection-mask hole, or a position outside the project", () => {
  const context = fixture();
  for (const [position, code] of [[outside, "position_outside_selection"], [gap, "position_outside_selection"],
    [{ x: -1, y: 1, z: 1 }, "position_outside_project"]]) {
    const result = readSelectedBlocks(context, size, [modded, position]);
    assert.deepEqual(Object.keys(result), ["error"]);
    assert.equal(result.error.code, code);
  }
  assert.equal(readSelectedBlocks({ ...context, selection: null }, size, [modded]).error.code, "no_selection");
});

test("reports block totals and scan coverage in a bounded project overview without a selection", () => {
  const context = { ...fixture(), selection: null };
  const [part] = context.scene.parts();
  const parts = Array.from({ length: 20 }, (_, index) => ({ ...part, id: `part-${index}` }));
  const blocks = Array(50_001).fill({ state });
  blocks[50_000] = { state: "minecraft:diamond_block" };
  const result = readProjectOverview(context, "Cabin", { size, generation: context.generation, blocks, parts });
  assert.deepEqual(result, {
    projectId: "paired", projectTitle: "Cabin", generation: 9, selectionRevision: 5, size,
    bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 2, z: 3 } },
    selection: null, blockCount: 50_001, parts: parts.slice(0, 16), partCount: 20,
    materials: [{ blockId: "copycats:copycat_byte", count: 50_000 }], materialBlocksScanned: 50_000, materialTypesInSample: 1,
  });
});

const p = (x, y, z) => ({ x, y, z });
const cell = (x, y, z, state = "minecraft:stone") => ({ x, y, z, state });
const reportSize = { width: 32, height: 24, length: 32 };
const token = { projectId: "floating", confirmedGeneration: 12, confirmedRevision: 7, draftRevision: 0, blockRevision: 6, cursor: 3 };
const pageRoot = blocks => ScenePageRoot.from({ forEachBlock: visit => blocks.forEach(visit) }, token);
const report = (geometry, size = reportSize, args = {}) => inspectBuildScene(Object.assign(Object.create(geometry), {
  size, projectId: token.projectId, title: "Sparse inspection", revision: token.confirmedGeneration,
}), [], { expectedRevision: token.confirmedGeneration, ...args });
const cluster = (blocks, min, max = min, position = min) => ({ blocks, bounds: { min, max }, position });
const checked = (count, blocks, examples) => ({ status: "checked", complete: true, count, blocks, examples, truncated: count > examples.length });
const unknown = { status: "unknown", complete: false, count: null, blocks: null, examples: [], truncated: true };
const comparePosition = (a, b) => a.y - b.y || a.z - b.z || a.x - b.x;

function borrowedQuery(root) {
  let scans = 0;
  return { get scans() { return scans; }, query: {
    token: root.token,
    forEachBlock(visit) { scans++; root.forEachBlock(visit); },
    pageAt(...coords) {
      const page = root.pageAt(...coords);
      return page && { stateForId: page.stateForId, stateIdAt: page.stateIdAt,
        blockAt: () => assert.fail("copied a page block"), exportSnapshot: () => assert.fail("exported a page snapshot") };
    },
    blockAt: () => assert.fail("copied a query block"),
    exportSnapshot: () => assert.fail("exported a query snapshot"),
  } };
}

test("sparse reports match kernel floating evidence across page faces, diagonals and water states", () => {
  const blocks = [
    cell(15, 3, 5), cell(16, 3, 5), cell(17, 4, 5),
    cell(2, 15, 2, "minecraft:water"), cell(2, 16, 2, "minecraft:lily_pad"),
    cell(3, 15, 2, "minecraft:water[level=0]"), cell(3, 16, 2, "minecraft:frogspawn"),
    cell(6, 1, 2, "minecraft:water"), cell(6, 2, 2, "minecraft:lily_pad"), cell(7, 2, 2),
    cell(9, 1, 2, "minecraft:water[level=1]"), cell(9, 2, 2, "minecraft:frogspawn"),
    cell(11, 1, 2, "minecraft:water"), cell(11, 2, 2, "example:lily_pad"),
    cell(13, 1, 2, "example:water[level=0]"), cell(13, 2, 2, "minecraft:lily_pad"),
    cell(19, 1, 2, "minecraft:lava[level=0]"), cell(19, 2, 2),
    cell(20, 6, 2, "minecraft:lantern[hanging=true]"), cell(22, 6, 2, "minecraft:cave_air"),
    cell(24, 0, 2), cell(24, 1, 2, "minecraft:vine[west=true]"),
  ];
  const rule = "floating_clusters";
  const workflow = inspectWorkflowCandidate({ blocks, size: reportSize, phase: "whole", nodeId: "review.finish",
    repair: { build: "build.whole" }, candidate: { candidateId: "floating", nodeId: "build.whole", ownership: [] } });
  const examples = workflow.issues.filter(issue => issue.rule === rule).map(({ observed, bounds, positions }) =>
    ({ blocks: observed, bounds, position: [...positions].sort(comparePosition)[0] }))
    .sort((a, b) => b.blocks - a.blocks || comparePosition(a.position, b.position));
  const expected = checked(7, 10, examples);
  assert.equal(workflow.counts[rule], expected.count);
  assert.equal(examples.reduce((total, example) => total + example.blocks, 0), expected.blocks);
  assert.deepEqual(examples.slice(0, 3), [cluster(2, p(13, 1, 2), p(13, 2, 2)), cluster(2, p(6, 2, 2), p(7, 2, 2)),
    cluster(2, p(15, 3, 5), p(16, 3, 5))]);
  assert.deepEqual(report({ blocks })[rule], expected);
  for (const order of [blocks, [...blocks].reverse()]) {
    const reader = borrowedQuery(pageRoot(order));
    assert.deepEqual(report({ query: reader.query, get blocks() { assert.fail("read a full block array"); } })[rule], expected);
    assert.equal(reader.scans, 1);
  }
});

test("sparse reports keep eight examples in size and y/z/x order with coordinate deduplication", () => {
  const singles = [cell(7, 6, 4), cell(12, 4, 9), cell(16, 4, 9), cell(4, 4, 13), cell(7, 7, 0),
    cell(1, 4, 2), cell(4, 4, 2), cell(8, 4, 2), cell(24, 4, 2)];
  const blocks = [cell(27, 10, 4), ...singles, cell(27, 10, 3), cell(26, 10, 4)];
  const expected = checked(10, 12, [cluster(3, p(26, 10, 3), p(27, 10, 4), p(27, 10, 3)),
    ...[p(1, 4, 2), p(4, 4, 2), p(8, 4, 2), p(24, 4, 2), p(12, 4, 9), p(16, 4, 9), p(4, 4, 13)].map(pos => cluster(1, pos))]);
  assert.deepEqual(report({ blocks: [...blocks, singles[0]] }).floating_clusters, expected);
  assert.deepEqual(report({ query: borrowedQuery(pageRoot([...blocks].reverse())).query }).floating_clusters, expected);
  assert.deepEqual(report({ blocks: [] }).floating_clusters, checked(0, 0, []));
});

test("adding preview support and deleting it in a candidate keeps each sparse root read-only", () => {
  const huge = { width: 2 ** 29, height: 2 ** 29, length: 2 ** 29 };
  const base = pageRoot([cell(15, 1, 1), cell(16, 1, 1), cell(2 ** 28, 0, 2 ** 28)]);
  const preview = base.withChanges([cell(15, 0, 1)], { ...token, draftRevision: 1 });
  const candidate = createCandidatePageRoot(preview, [cell(15, 0, 1, "minecraft:air")], token);
  const floating = checked(1, 2, [cluster(2, p(15, 1, 1), p(16, 1, 1))]);
  const untouched = base.pageAt(1, 0, 0);
  for (const [root, expected] of [[base, floating], [preview, checked(0, 0, [])], [candidate, floating], [base, floating]]) {
    const savedToken = root.token;
    const reader = borrowedQuery(root);
    const result = report({ query: reader.query }, huge);
    assert.equal(result.revision, token.confirmedGeneration);
    assert.deepEqual(result.floating_clusters, expected);
    assert.equal(reader.scans, 1);
    assert.equal(root.token, savedToken);
    assert.equal(root.pageAt(1, 0, 0), untouched);
  }
  assert.equal(base.blockAt(15, 0, 1), undefined);
  assert.equal(preview.blockAt(15, 0, 1).state, "minecraft:stone");
  assert.equal(candidate.blockAt(15, 0, 1), undefined);
});

test("above the non-air cell limit the scene census and routes continue without floating probes", () => {
  const blockCount = 250_001;
  const query = {
    forEachBlock(visit) { for (let x = 0; x < blockCount; x++) visit(cell(x, 0, 0)); },
    blockAt: (x, y, z) => y === 0 ? cell(x, y, z) : undefined,
    pageAt: () => assert.fail("traversed a scene above the cell limit"),
    exportSnapshot: () => assert.fail("exported a query snapshot"),
  };
  const result = report({ query }, { width: blockCount, height: 4, length: 1 },
    { routes: [{ name: "floor", from: p(0, 1, 0), to: p(1, 1, 0) }] });
  assert.deepEqual(result.floating_clusters, unknown);
  assert.deepEqual([result.blockCount, result.materials, result.routes[0].reachable],
    [blockCount, [{ id: "minecraft:stone", count: blockCount }], true]);
});

test("floating work exhaustion discards completed examples from either scan order", () => {
  const blockCount = 211_000;
  const blocks = Array.from({ length: blockCount }, (_, index) => cell(2 * index + 2, 1, 1, "minecraft:lily_pad"));
  const dimensions = { width: 2 * blockCount + 3, height: 4, length: 3 };
  assert.deepEqual(report({ blocks: blocks.slice(0, 2) }, dimensions).floating_clusters,
    checked(2, 2, [cluster(1, p(2, 1, 1)), cluster(1, p(4, 1, 1))]));
  for (const order of [blocks, [...blocks].reverse()]) {
    const result = report({ blocks: order }, dimensions);
    assert.deepEqual(result.floating_clusters, unknown);
    assert.equal(result.blockCount, blockCount);
  }
});
