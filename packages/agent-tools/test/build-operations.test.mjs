import assert from "node:assert/strict";
import { test } from "node:test";
import { SceneHistory } from "../../core/src/index.ts";
import {
  buildOperationsId, maxPlacedBuildBlocks, maxVisitedBuildCells, parseBuildOperationsRequest, planBuildOperations,
} from "../src/build-operations.ts";

const point = (x, y, z) => ({ x, y, z });
const range = (min, max) => ({ min, max });
const scope = { windowSessionId: "window", projectId: "project", generation: 3, selectionRevision: 2 };
const binding = { windowSessionId: "window", operationId: "batch" };
const bounds = range(point(0, 0, 0), point(7, 4, 4));
const argumentsFor = (operations, extra = {}) => ({
  operations, label: "Copy window", expectedProjectId: "project", expectedRevision: 3, expectedContextRevision: 2, ...extra,
});
const requestFor = (operations, extra) => parseBuildOperationsRequest(argumentsFor(operations, extra), binding);
const set = (from, block) => ({ type: "set", from, block });
const contextFor = (scene, extra = {}) => ({ ...scope, scene, selection: bounds, projectBounds: bounds, ...extra });

test("inclusive boxes, shell boundaries and ordered exact replacements become one reversible edit", () => {
  const center = point(5, 2, 2);
  const border = point(4, 2, 2);
  const reference = { ...point(0, 0, 0), state: "minecraft:glass", entity: Uint8Array.of(4) };
  const scene = new SceneHistory([reference, { ...center, state: "minecraft:stone" }]);
  const before = scene.blocks();
  const min = point(4, 1, 1);
  const max = point(6, 3, 3);
  const b = range(min, max);
  const request = requestFor([
    { type: "shell", from: min, to: max, block: "stone_bricks" },
    { type: "fill", from: point(4, 1, 1), to: point(4, 1, 3), block: "glass" },
    { type: "replace", from: point(4, 1, 1), to: point(4, 2, 3), match: "minecraft:glass", block: "air" },
    set(point(4, 1, 1), "minecraft:glass_pane[west=false,east=true]"),
    set(center, "stone"),
  ]);
  const { changes, diff } = planBuildOperations(contextFor(scene, { writeRange: b }), request);
  assert.deepEqual(scene.blocks(), before);
  assert.equal(diff.changed, 24);
  assert.equal(diff.placed, 24);
  assert.equal(diff.unchanged, 3);
  assert.deepEqual(diff.range, b);
  assert.equal(scene.apply(changes), true);
  assert.equal(scene.version, 1);
  assert.equal(scene.blockAt(point(4, 1, 1)).state, "minecraft:glass_pane[east=true,west=false]");
  assert.equal(scene.blockAt(point(4, 1, 2)), undefined);
  assert.equal(scene.blockAt(point(4, 1, 3)), undefined);
  assert.equal(scene.blockAt(border).state, "minecraft:stone_bricks");
  assert.equal(scene.blockAt(center).state, "minecraft:stone");
  assert.deepEqual(scene.blockAt(reference), reference);
  assert.equal(scene.undo(), true);
  assert.deepEqual(scene.blocks(), before);
  assert.equal(scene.redo(), true);
  assert.equal(scene.blockAt(border).state, "minecraft:stone_bricks");
});

test("six-cell opening, late mixed-scope rejection and all three stale guards", () => {
  const a = point(0, 1, 1);
  const b = range(point(4, 1, 1), point(6, 2, 1));
  const positions = [point(4, 1, 1), point(5, 1, 1), point(6, 1, 1), point(4, 2, 1), point(5, 2, 1), point(6, 2, 1)];
  const scene = new SceneHistory([a, ...positions].map(position => ({ ...position, state: "minecraft:stone_bricks" })));
  const before = scene.exportSnapshot();
  const writeMask = new Set(positions.map(({ x, y, z }) => `${x},${y},${z}`));
  const context = contextFor(scene, { writeRange: b, writeMask });
  const open = { type: "fill", from: b.min, to: b.max, block: "air" };

  assert.throws(() => planBuildOperations(context, requestFor([open, set(a, "air")])), { code: "position_outside_selection" });
  const withHole = new Set(writeMask);
  withHole.delete("5,2,1");
  assert.throws(() => planBuildOperations({ ...context, writeMask: withHole }, requestFor([open])), { code: "position_outside_selection" });
  assert.throws(() => planBuildOperations(context, requestFor([open, set(point(8, 0, 0), "stone")])), { code: "position_outside_project" });
  assert.throws(() => planBuildOperations(context, requestFor([open], { expectedProjectId: "another" })), { code: "stale-project" });
  assert.throws(() => planBuildOperations(context, requestFor([open], { expectedRevision: 2 })), { code: "stale-generation" });
  assert.throws(() => planBuildOperations(context, requestFor([open], { expectedContextRevision: 1 })), { code: "stale-selection" });
  assert.deepEqual(scene.exportSnapshot(), before);
  const { changes, diff } = planBuildOperations(context, requestFor([open]));
  assert.equal(diff.erased, 6);
  assert.equal(scene.apply(changes), true);
  assert.deepEqual(scene.blocks(), [{ ...a, state: "minecraft:stone_bricks" }]);
});

test("only matched replace cells and shell surfaces require write permission, with block entities protected", () => {
  const a = point(0, 0, 0);
  const b = point(1, 0, 0);
  const scene = new SceneHistory([
    { ...a, state: "minecraft:stone_bricks" },
    { ...b, state: "minecraft:chest[facing=north,type=single,waterlogged=false]", entity: Uint8Array.of(5) },
  ]);
  const box = range(a, point(2, 2, 2));
  const surfaces = new Set();
  for (let x = 0; x < 3; x++) for (let y = 0; y < 3; y++) for (let z = 0; z < 3; z++) {
    if (x !== 1 || y !== 1 || z !== 1) surfaces.add(`${x},${y},${z}`);
  }
  const shell = { type: "shell", from: box.min, to: box.max, block: "air" };
  assert.throws(() => planBuildOperations(contextFor(scene, { writeRange: box, writeMask: surfaces }), requestFor([shell])), {
    code: "block_entity_protected",
  });
  const empty = new SceneHistory();
  assert.equal(planBuildOperations(contextFor(empty, { writeRange: box, writeMask: surfaces }), requestFor([shell])).diff.unchanged, 26);
  const replace = { type: "replace", from: a, to: b, block: "stone", match: "stone_bricks" };
  const { changes } = planBuildOperations(contextFor(scene, { writeRange: range(a, a) }), requestFor([replace]));
  assert.deepEqual(changes, [{ ...a, state: "minecraft:stone" }]);
  assert.equal(scene.version, 0);
});

test("the request ID is stable across equivalent wire forms and changes with scope, request or operation order", async () => {
  const a = point(0, 0, 0);
  const b = point(1, 0, 0);
  const original = argumentsFor([set(a, "glass_pane[east=true,west=false]"), set(b, "air")]);
  const same = argumentsFor([
    { from: { z: 0, x: 0, y: 0 }, block: "minecraft:glass_pane[west=false,east=true]", type: "set" },
    set(b, "minecraft:air"),
  ]);
  const id = await buildOperationsId(original, "owner");
  assert.match(id, /^build-[0-9a-f]{64}$/);
  assert.equal(await buildOperationsId(same, "owner"), id);
  assert.notEqual(await buildOperationsId(same, "another-owner"), id);
  assert.notEqual(await buildOperationsId({ ...same, expectedContextRevision: 3 }, "owner"), id);
  assert.notEqual(await buildOperationsId({ ...same, operations: [...same.operations].reverse() }, "owner"), id);
});

test("air erases explicitly stored cave air while undo restores the imported state", () => {
  const a = point(0, 0, 0);
  const original = { ...a, state: "minecraft:cave_air" };
  const scene = new SceneHistory([original]);
  const { changes, diff } = planBuildOperations(contextFor(scene), requestFor([set(a, "air")]));
  assert.equal(diff.erased, 1);
  assert.equal(scene.apply(changes), true);
  assert.equal(scene.blockAt(a), undefined);
  assert.equal(scene.undo(), true);
  assert.deepEqual(scene.blockAt(a), original);
});

test("invalid operands and both traversal caps fail before application", () => {
  const a = point(0, 0, 0);
  const b = point(3, 3, 3);
  assert.throws(() => requestFor([{ type: "fill", from: a, block: "air" }]), /\.to/);
  assert.throws(() => requestFor([{ type: "replace", from: a, to: b, block: "air" }]), /\.match/);
  assert.throws(() => requestFor([{ type: "shell", from: b, to: a, block: "air" }]), /from <= to/);
  assert.throws(() => requestFor([set(a, "minecraft:nonexistent_block")]), /Unknown Minecraft block/);
  assert.throws(() => requestFor([set(a, "oak_stairs[facing=up]")]), /Invalid block state/);
  assert.throws(() => requestFor([{ type: "fill", from: a, to: point(maxVisitedBuildCells, 0, 0), block: "air" }]), /Batch visits/);
  const scene = new SceneHistory();
  const full = { blockCount: maxPlacedBuildBlocks, blockAt: p => scene.blockAt(p), blocks: () => scene.blocks() };
  assert.throws(() => planBuildOperations(contextFor(full), requestFor([set(a,"stone")])), /10,000,000/);
  const large = range(a, point(100_000,0,0));
  assert.equal(planBuildOperations(contextFor(scene,{selection:large,projectBounds:large}),
    requestFor([{type:"fill",from:a,to:large.max,block:"stone"}])).diff.placed, 100_001);
  assert.equal(scene.version, 0);
});

test("unlocked operations respect the plot volume and keep air outside the build from growing it", () => {
  const scene = new SceneHistory();
  const context = contextFor(scene, { expandable: true, selection: null });
  const corner = point(767, 767, 767);
  assert.equal(planBuildOperations(context, requestFor([set(point(511, 255, 511), "glass")])).diff.placed, 1);
  assert.throws(() => planBuildOperations(context, requestFor([set(corner, "glass")])), /expanded plot/u);
  assert.equal(planBuildOperations(context, requestFor([set(corner, "air")])).diff.changed, 0);
  assert.throws(() => planBuildOperations(context, requestFor([set(point(768, 0, 0), "glass")])), /bounds/u);
  assert.equal(scene.version, 0);
});

test("active mod states use registry defaults for writes, matching and retry identity", async () => {
  const blockCatalog = { "create:shaft": { states: { axis: ["x", "y", "z"] }, defaults: { axis: "y" } } };
  const first = point(2, 1, 3);
  const second = point(3, 1, 3);
  const scene = new SceneHistory([{ ...first, state: "create:shaft" }]);
  const args = argumentsFor([
    { type: "replace", from: first, to: first, match: "create:shaft[axis=y]", block: "create:shaft[axis=x]" },
    set(second, "create:shaft"),
  ]);
  const request = parseBuildOperationsRequest(args, binding, blockCatalog);
  const { changes } = planBuildOperations(contextFor(scene, { blockCatalog }), request);
  assert.deepEqual(changes, [
    { ...first, state: "create:shaft[axis=x]" },
    { ...second, state: "create:shaft[axis=y]" },
  ]);
  const explicit = { ...args, operations: [args.operations[0], set(second, "create:shaft[axis=y]")] };
  assert.equal(await buildOperationsId(explicit, "owner", blockCatalog), await buildOperationsId(args, "owner", blockCatalog));
  assert.throws(() => planBuildOperations(contextFor(scene), request), /Unknown Minecraft block/u);
  assert.throws(() => parseBuildOperationsRequest(argumentsFor([set(first, "stone"), set(second, "create:shaft[axis=north]")]),
    binding, blockCatalog), /axis=north/u);
  assert.deepEqual(scene.blocks(), [{ ...first, state: "create:shaft" }]);
});
