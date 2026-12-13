import assert from "node:assert/strict";
import test from "node:test";
import { cabin } from "../../../apps/studio/src/scene.ts";
import { SceneHistory, type SceneBlock } from "../../core/src/index.ts";
import type { BuildBlockCatalog } from "../src/build-operations.ts";
import {
  parseMaterialReplacementRequest, planMaterialReplacement, previewMaterialReplacement, ScopedEditError,
  type BlockRange, type MaterialReplacementRequest, type MaterialReplacementSkipReason, type ScopedEditContext,
} from "../src/index.ts";

const spruce = "minecraft:spruce_stairs";
const darkOak = "minecraft:dark_oak_stairs";
const roof = { min: { x: 4, y: 4, z: 3 }, max: { x: 14, y: 9, z: 13 } };
const testRange = { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } };
const binding = { windowSessionId: "window-a", projectId: "starter", generation: 4, selectionRevision: 2 };

function contextFor(scene: SceneHistory, selection: BlockRange = roof): ScopedEditContext {
  return { ...binding, selection, scene };
}

function replacement(range: BlockRange = roof): MaterialReplacementRequest {
  return { ...binding, operationId: "change-roof", range, fromBlockId: spruce, toBlockId: darkOak };
}

test("one selected stone becomes bricks in a reversible material replacement", () => {
  const position = { x: 0, y: 0, z: 0 };
  const stone = { ...position, state: "minecraft:stone" };
  const bricks = { ...stone, state: "minecraft:bricks" };
  const range = { min: position, max: position };
  const scene = new SceneHistory([stone]);
  const context = contextFor(scene, range);
  const request = { ...replacement(range), fromBlockId: stone.state, toBlockId: bricks.state };
  const preview = previewMaterialReplacement(context, request);
  const { diff, changes } = planMaterialReplacement(context, request);

  assert.deepEqual(diff, preview);
  assert.equal(diff.inRange, 1);
  assert.equal(diff.matched, 1);
  assert.deepEqual({ changed: diff.changed, skipped: diff.skipped }, {
    changed: 1,
    skipped: { total: 0, blockEntity: 0, unsupportedMaterial: 0, unsupportedState: 0, sameMaterial: 0 },
  });
  assert.equal(diff.changed, changes.length);
  assert.equal(diff.matched, diff.changed + diff.skipped.total);
  assert.deepEqual(changes, [bricks]);
  assert.deepEqual(diff.examples.changed, [{ position, before: stone.state, after: bricks.state }]);
  assert.deepEqual(scene.blocks(), [stone]);
  assert.equal(scene.revision, 0);
  assert.equal(scene.apply(changes), true);
  assert.deepEqual(scene.blocks(), [bricks]);
  assert.equal(scene.undo(), true);
  assert.deepEqual(scene.blocks(), [stone]);
  assert.equal(scene.redo(), true);
  assert.deepEqual(scene.blocks(), [bricks]);
});

test("the full starter roof is previewed and committed as one reversible change", () => {
  const scene = new SceneHistory(cabin());
  const before = scene.blocks();
  const context = contextFor(scene);
  const request = replacement();

  const preview = previewMaterialReplacement(context, request);
  assert.equal(preview.operationId, request.operationId);
  assert.deepEqual(preview.range, roof);
  assert.equal(preview.inRange, 125);
  assert.equal(preview.matched, 109);
  assert.equal(preview.changed, 109);
  assert.equal(preview.skipped.total, 0);
  assert.equal(preview.examples.changed.length, 8);
  assert.deepEqual(preview.examples.changed[0], {
    position: { x: 4, y: 4, z: 3 },
    before: `${spruce}[facing=east,half=bottom,shape=straight,waterlogged=false]`,
    after: `${darkOak}[facing=east,half=bottom,shape=straight,waterlogged=false]`,
  });
  assert.deepEqual(scene.blocks(), before);
  assert.equal(scene.revision, 0);

  const plan = planMaterialReplacement(context, request);
  assert.deepEqual(plan.diff, preview);
  assert.equal(plan.changes.filter(({ state }) => state.includes("facing=east")).length, 55);
  assert.equal(plan.changes.filter(({ state }) => state.includes("facing=west")).length, 54);
  assert.ok(plan.changes.some(({ x, y, z }) => x === 14 && y === 4 && z === 13));
  assert.deepEqual(scene.blocks(), before);
  assert.equal(scene.apply(plan.changes), true);
  const after = before.map((block) => block.state.startsWith(`${spruce}[`)
    ? { ...block, state: block.state.replace(spruce, darkOak) }
    : block);
  assert.deepEqual(scene.blocks(), after);
  assert.equal(scene.version, 1);
  assert.equal(scene.undo(), true);
  assert.deepEqual(scene.blocks(), before);
  assert.equal(scene.canUndo, false);
  assert.equal(scene.redo(), true);
  assert.deepEqual(scene.blocks(), after);
});

test("exact IDs and all six range limits protect other blocks, entities and unsupported states", () => {
  const known = { x: 0, y: 0, z: 0, state: `${spruce}[shape=inner_left,waterlogged=true,facing=west,half=top]` };
  const withEntity = { ...known, x: 1, entity: Uint8Array.of(10, 0, 0, 0) };
  const duplicate = { ...known, x: 1, y: 1, state: `${spruce}[facing=west,facing=east]` };
  const foreignState = { ...known, x: 1, z: 1, state: `${spruce}[facing=up]` };
  const defaults = { ...known, x: 1, y: 1, z: 1, state: spruce };
  const unrelated: SceneBlock[] = [
    { ...known, x: -1 }, { ...known, x: 2 }, { ...known, y: -1 }, { ...known, y: 2 },
    { ...known, z: -1 }, { ...known, z: 2 },
    { ...known, y: 1, state: "mod:spruce_stairs[custom=anything]", entity: Uint8Array.of(10, 0, 0, 0) },
    { ...known, z: 1, state: "minecraft:spruce_stairs_extra" },
  ];
  const scene = new SceneHistory([known, withEntity, duplicate, foreignState, defaults, ...unrelated]);
  const { diff, changes } = planMaterialReplacement(contextFor(scene, testRange), replacement(testRange));

  assert.equal(diff.inRange, 7);
  assert.equal(diff.matched, 5);
  assert.equal(diff.changed, 2);
  assert.deepEqual(diff.skipped, { total: 3, blockEntity: 1, unsupportedMaterial: 0, unsupportedState: 2, sameMaterial: 0 });
  assert.deepEqual(diff.examples.skipped.map(({ position, reason }) => ({ position, reason })), [
    { position: { x: 1, y: 0, z: 0 }, reason: "blockEntity" },
    { position: { x: 1, y: 0, z: 1 }, reason: "unsupportedState" },
    { position: { x: 1, y: 1, z: 0 }, reason: "unsupportedState" },
  ]);
  const expected = [
    { ...known, state: `${darkOak}[shape=inner_left,waterlogged=true,facing=west,half=top]` },
    { ...defaults, state: darkOak },
  ];
  assert.deepEqual(changes, expected);
  assert.equal(scene.apply(changes), true);
  const afterByPosition = new Map(scene.blocks().map((block) => [`${block.x},${block.y},${block.z}`, block]));
  for (const block of [withEntity, duplicate, foreignState, ...unrelated, ...expected]) {
    assert.deepEqual(afterByPosition.get(`${block.x},${block.y},${block.z}`), block);
  }
});

test("source and destination IDs missing from the authorized catalogs are skipped", () => {
  const unknown = { x: 0, y: 0, z: 0, state: "minecraft:unknown_stairs[facing=north]" };
  const scene = new SceneHistory([unknown, { ...unknown, x: 1, state: spruce }]);
  const context = contextFor(scene, testRange);
  const request = replacement(testRange);
  for (const materials of [
    { fromBlockId: "minecraft:unknown_stairs" },
    { toBlockId: "mod:unknown_stairs" },
    { toBlockId: "minecraft:pale_oak_stairs" },
    { toBlockId: "minecraft:iron_chain" },
  ]) {
    const plan = planMaterialReplacement(context, { ...request, ...materials });
    assert.equal(plan.diff.matched, 1);
    assert.equal(plan.diff.skipped.unsupportedMaterial, 1);
    assert.equal(plan.diff.changed, 0);
    assert.deepEqual(plan.changes, []);
  }
  assert.equal(scene.revision, 0);
});

function planBoth(context: ScopedEditContext, request: MaterialReplacementRequest) {
  const plan = planMaterialReplacement(context, request);
  assert.deepEqual(plan.diff, previewMaterialReplacement(context, request));
  assert.equal(plan.diff.changed, plan.changes.length);
  assert.equal(plan.diff.matched, plan.diff.changed + plan.diff.skipped.total);
  return plan;
}

function checkMaterialCase(
  fromBlockId: string, toBlockId: string, suffix: string,
  reason?: MaterialReplacementSkipReason, blockCatalog?: BuildBlockCatalog,
) {
  const position = { x: 0, y: 0, z: 0 };
  const block = { ...position, state: fromBlockId + suffix };
  const scene = new SceneHistory([block]);
  const context = { ...contextFor(scene, testRange), blockCatalog };
  const { diff, changes } = planBoth(context, { ...replacement(testRange), fromBlockId, toBlockId });
  assert.equal(diff.inRange, 1);
  assert.equal(diff.matched, 1);
  assert.deepEqual(scene.blocks(), [block]);
  assert.equal(scene.revision, 0);

  if (reason) {
    assert.deepEqual(changes, []);
    assert.equal(diff.skipped[reason], 1);
    const before = block.state.length > 160 ? `${block.state.slice(0, 159)}…` : block.state;
    assert.deepEqual(diff.examples.skipped, [{ position, before, reason }]);
    return;
  }
  const after = toBlockId + suffix;
  assert.deepEqual(changes, [{ ...position, state: after }]);
  assert.deepEqual(diff.examples.changed, [{ position, before: block.state, after }]);
}

for (const [from, to, suffix = ""] of [
  ["oak_stairs", "stone_stairs", "[facing=north,half=bottom,shape=straight,waterlogged=false]"],
  ["spruce_stairs", "dark_oak_stairs"],
  ["oak_stairs", "spruce_stairs", "[facing=south]"],
  ["oak_slab", "stone_slab", "[type=top,waterlogged=true]"],
  ["cobblestone_wall", "brick_wall", "[west=tall,north=low,east=none,south=tall,up=false,waterlogged=true]"],
  ["oak_fence", "spruce_fence", "[north=true,west=false,south=true,east=false,waterlogged=true]"],
  ["oak_log", "birch_log", "[axis=x]"],
]) {
  test(`Java 1.20.1 preserves ${from}${suffix} when replacing it with ${to}`, () => {
    checkMaterialCase(`minecraft:${from}`, `minecraft:${to}`, suffix);
  });
}

for (const [from, to, suffix = ""] of [
  ["oak_stairs", "stone"],
  ["oak_stairs", "stone", "[facing=north,half=bottom,shape=straight,waterlogged=false]"],
  ["stone", "oak_stairs"],
  ["oak_slab", "stone_stairs", "[waterlogged=true]"],
  ["stone_stairs", "oak_slab", "[waterlogged=true]"],
  ["brick_wall", "oak_fence"],
  ["oak_fence", "brick_wall"],
  ["stone", "bricks", "[axis=x]"],
  ["stone", "bricks", "[constructor=x]"],
]) {
  test(`Java 1.20.1 skips incompatible ${from}${suffix} to ${to}`, () => {
    checkMaterialCase(`minecraft:${from}`, `minecraft:${to}`, suffix, "unsupportedState");
  });
}

test("a malformed stored suffix skips its cell and the scan still changes other matches", () => {
  const position = { x: 0, y: 0, z: 0 };
  const malformed = { ...position, state: `${spruce}[facing=east` };
  const valid = { ...position, x: 1, state: `${spruce}[facing=east]` };
  const context = { ...binding, selection: testRange, scene: { blocks: () => [malformed, valid] } };
  const { diff, changes } = planBoth(context, replacement(testRange));
  assert.equal(diff.matched, 2);
  assert.deepEqual(diff.examples.skipped, [{ position, before: malformed.state, reason: "unsupportedState" }]);
  assert.deepEqual(changes, [{ ...valid, state: `${darkOak}[facing=east]` }]);
});

test("stateless replacements use only the pinned vanilla and own writable mod rows", () => {
  const stone = "minecraft:stone";
  const bricks = "minecraft:bricks";
  const create = "create:cut_andesite";
  const tfc = "tfc:rock/bricks/granite";
  const modAir = "example:types/air";
  const catalog: BuildBlockCatalog = {
    [create]: { states: {}, status: "registry" },
    [tfc]: { states: {}, status: "asset" },
    [modAir]: { states: {} },
    [stone]: { states: { axis: ["x"] } },
    "minecraft:pale_oak_stairs": { states: {} },
    "minecraft:chain": { states: {} },
    "minecraft:iron_chain": { states: {} },
    "example:chain": { states: { waterlogged: ["false"], axis: ["x", "y"] }, defaults: { waterlogged: "false", axis: "y" } },
  };
  for (const [from, to] of [[stone, bricks], [create, tfc], [stone, tfc], [create, bricks], [modAir, stone], [stone, modAir]]) {
    checkMaterialCase(from, to, "", undefined, catalog);
  }
  checkMaterialCase(stone, bricks, "", undefined, {});
  checkMaterialCase("minecraft:chain", "example:chain", "[axis=x]", undefined, catalog);
  checkMaterialCase(stone, "minecraft:pale_oak_stairs", "", "unsupportedMaterial", catalog);
  checkMaterialCase("minecraft:iron_chain", "example:chain", "[axis=x]", "unsupportedMaterial", catalog);

  const inheritedCatalog: BuildBlockCatalog = Object.create({ [create]: catalog[create] });
  const inheritedStates: BuildBlockCatalog[string] = Object.create({ states: {} });
  const missingStates = { [create]: { status: "asset" } } as unknown as BuildBlockCatalog;
  for (const unavailable of [undefined, {}, inheritedCatalog, { [create]: inheritedStates }, missingStates]) {
    checkMaterialCase(create, stone, "", "unsupportedMaterial", unavailable);
    checkMaterialCase(stone, create, "", "unsupportedMaterial", unavailable);
  }
});

test("cataloged mod stairs use the same suffix rules as vanilla stairs", () => {
  const modStairs = "example:stone/cut_stairs";
  const catalog: BuildBlockCatalog = {
    [modStairs]: {
      states: { shape: ["straight"], waterlogged: ["false"], half: ["bottom"], facing: ["north", "south"] },
      defaults: { shape: "straight", waterlogged: "false", half: "bottom", facing: "north" },
    },
  };
  checkMaterialCase("minecraft:oak_stairs", modStairs, "[facing=south]", undefined, catalog);
  checkMaterialCase(modStairs, "minecraft:stone_stairs", "[shape=straight,half=bottom,facing=south,waterlogged=false]", undefined, catalog);
});

test("mod states require shared explicit values and valid equal own defaults for omissions", () => {
  const from = "example:original";
  const to = "example:replacement";
  const source = { states: { facing: ["north", "south"], tone: ["light", "dark"] }, defaults: { facing: "north", tone: "light" } };
  const target = { states: { tone: ["dark", "light"], facing: ["east", "north"] }, defaults: { facing: "north", tone: "light" } };
  const catalog = { [from]: source, [to]: target };
  checkMaterialCase(from, to, "", undefined, catalog);
  checkMaterialCase(from, to, "[tone=dark]", undefined, catalog);
  for (const suffix of ["[facing=east]", "[facing=south]", "[unknown=light]", "[facing=north,facing=north]"]) {
    checkMaterialCase(from, to, suffix, "unsupportedState", catalog);
  }

  const extraField = { ...target, states: { ...target.states, shape: ["cube"] } };
  checkMaterialCase(from, to, "[tone=dark,facing=north]", "unsupportedState", { [from]: source, [to]: extraField });
  const differentKeys = { states: { facing: target.states.facing, shape: ["cube"] } };
  checkMaterialCase(from, to, "[facing=north]", "unsupportedState", { [from]: source, [to]: differentKeys });
  const inheritedDomain = Object.create({ facing: target.states.facing });
  const inheritedStates = { [from]: { states: {} }, [to]: { states: inheritedDomain } };
  checkMaterialCase(from, to, "", undefined, inheritedStates);
  checkMaterialCase(from, to, "[facing=north]", "unsupportedState", inheritedStates);

  const inheritedDefaults = Object.create(target.defaults);
  const inheritedDefaultMap: BuildBlockCatalog[string] = Object.assign(Object.create({ defaults: target.defaults }), { states: target.states });
  for (const [fromRow, toRow] of [
    [source, { ...target, defaults: { ...target.defaults, facing: "east" } }],
    [source, { ...target, defaults: { tone: "light" } }],
    [{ states: source.states }, { states: target.states }],
    [{ ...source, defaults: { ...source.defaults, facing: "south" } }, { ...target, defaults: { ...target.defaults, facing: "south" } }],
    [source, { ...target, defaults: inheritedDefaults }],
    [source, inheritedDefaultMap],
  ]) {
    const catalog: BuildBlockCatalog = { [from]: fromRow, [to]: toRow };
    checkMaterialCase(from, to, "[tone=dark]", "unsupportedState", catalog);
    checkMaterialCase(from, to, "[tone=dark,facing=north]", undefined, catalog);
  }
});

test("material replacements cap the full stored and proposed states at 512 characters", () => {
  const short = "example:a";
  const equal = "example:b";
  const long = "example:longer";
  for (const [from, to, length, reason] of [
    [short, equal, 512, undefined],
    [short, equal, 513, "unsupportedState"],
    [short, long, 512 - (long.length - short.length), undefined],
    [short, long, 513 - (long.length - short.length), "unsupportedState"],
    [long, short, 513, "unsupportedState"],
  ] as const) {
    const value = "x".repeat(length - from.length - "[label=]".length);
    const row = { states: { label: [value] } };
    checkMaterialCase(from, to, `[label=${value}]`, reason, { [from]: row, [to]: row });
  }
});

test("entity bytes win over invalid states, unknown materials and same-material requests", () => {
  for (const [id, expectedReasons] of [
    [spruce, ["sameMaterial", "unsupportedState", "blockEntity"]],
    ["example:unknown", ["unsupportedMaterial", "unsupportedMaterial", "blockEntity"]],
  ] as const) {
    const blocks = [
      { x: 0, y: 0, z: 0, state: id },
      { x: 0, y: 0, z: 1, state: `${id}[facing=up]` },
      { x: 1, y: 0, z: 0, state: `${id}[facing=north,facing=north]`, entity: new Uint8Array() },
    ];
    const scene = new SceneHistory(blocks);
    const context = contextFor(scene, testRange);
    const { diff, changes } = planBoth(context, { ...replacement(testRange), fromBlockId: id, toBlockId: id });
    assert.equal(diff.matched, 3);
    assert.deepEqual(changes, []);
    assert.deepEqual(diff.examples.skipped.map(({ position, reason }) => ({ position, reason })),
      blocks.map(({ x, y, z }, index) => ({ position: { x, y, z }, reason: expectedReasons[index] })));
    assert.deepEqual(scene.blocks(), blocks);
    assert.equal(scene.revision, 0);
  }
});

test("all vanilla air operands fail after scope checks and before reading the scene", () => {
  const context = { ...contextFor(new SceneHistory()), scene: { blocks: () => assert.fail("Read the scene for an air request") } };
  for (const id of ["minecraft:air", "minecraft:cave_air", "minecraft:void_air"]) {
    for (const operand of [{ fromBlockId: id }, { toBlockId: id }]) {
      const request = { ...replacement(), ...operand };
      assert.deepEqual(parseMaterialReplacementRequest(request), request);
      for (const scan of [previewMaterialReplacement, planMaterialReplacement]) {
        assert.throws(() => scan({ ...context, selection: null }, request), { code: "no-selection" });
        assert.throws(() => scan(context, request), { name: "TypeError", message: /edit_preview.*kind.*cells.*construction\.preview_operations/ });
      }
    }
  }
});

test("empty and same-material requests do not advance history or discard redo", () => {
  const stair = { x: 0, y: 0, z: 0, state: spruce };
  const scene = new SceneHistory([stair]);
  scene.apply([{ ...stair, state: darkOak }]);
  scene.undo();
  const before = scene.exportSnapshot();
  const request = replacement(testRange);
  const context = contextFor(scene, testRange);
  const emptyRange = { min: testRange.max, max: testRange.max };
  const empty = planMaterialReplacement(context, { ...request, range: emptyRange });
  assert.equal(empty.diff.inRange, 0);
  assert.equal(empty.diff.matched, 0);
  assert.equal(empty.diff.changed, 0);
  assert.equal(empty.diff.skipped.total, 0);
  assert.equal(scene.apply(empty.changes), false);

  const noMatch = planBoth(context, { ...request, fromBlockId: "example:unknown" });
  assert.equal(noMatch.diff.inRange, 1);
  assert.equal(noMatch.diff.matched, 0);
  assert.equal(noMatch.diff.skipped.total, 0);

  const same = planMaterialReplacement(context, { ...request, toBlockId: spruce });
  assert.equal(same.diff.matched, 1);
  assert.equal(same.diff.changed, 0);
  assert.equal(same.diff.skipped.sameMaterial, 1);
  assert.equal(scene.apply(same.changes), false);
  assert.deepEqual(scene.exportSnapshot(), before);
  assert.equal(scene.canRedo, true);
});

test("commit planning uses the current stair state again while the bound context remains current", () => {
  const original = { x: 0, y: 0, z: 0, state: `${spruce}[facing=east,half=bottom,shape=straight,waterlogged=false]` };
  const latest = { ...original, state: `${spruce}[facing=south,half=top,shape=outer_right,waterlogged=true]` };
  const scene = new SceneHistory([original]);
  const context = contextFor(scene, testRange);
  const request = replacement(testRange);
  const preview = previewMaterialReplacement(context, request);
  assert.equal(preview.examples.changed[0].before, original.state);

  assert.equal(scene.apply([latest]), true);
  const plan = planMaterialReplacement(context, request);
  const expected = { ...latest, state: `${darkOak}[facing=south,half=top,shape=outer_right,waterlogged=true]` };
  assert.deepEqual(plan.changes, [expected]);
  assert.equal(plan.diff.examples.changed[0].before, latest.state);
  assert.equal(scene.apply(plan.changes), true);
  assert.deepEqual(scene.blocks(), [expected]);
  assert.equal(scene.undo(), true);
  assert.deepEqual(scene.blocks(), [latest]);
});

test("stale bindings, missing selection and escaped bounds fail before reading scene blocks", () => {
  const context = { ...contextFor(new SceneHistory()), scene: { blocks: () => assert.fail("Read from an unauthorized scene") } };
  const request = replacement();
  const check = (error: unknown, code: string) => error instanceof ScopedEditError && error.code === code;
  const stale = [
    [{ windowSessionId: "other-window" }, "stale-window"],
    [{ projectId: "other-project" }, "stale-project"],
    [{ generation: 3 }, "stale-generation"],
    [{ selectionRevision: 1 }, "stale-selection"],
  ] as const;
  for (const [bindingChange, code] of stale) {
    assert.throws(() => previewMaterialReplacement(context, { ...request, ...bindingChange }), (error) => check(error, code));
    assert.throws(() => planMaterialReplacement({ ...context, ...bindingChange }, request), (error) => check(error, code));
  }
  assert.throws(() => planMaterialReplacement({ ...context, selection: null }, request), (error) => check(error, "no-selection"));
  for (const range of [
    { min: { ...roof.min, x: 3 }, max: roof.max },
    { min: roof.min, max: { ...roof.max, y: 10 } },
    { min: { ...roof.min, z: 2 }, max: roof.max },
  ]) {
    assert.throws(() => planMaterialReplacement(context, { ...request, range }), (error) => check(error, "range-outside-selection"));
  }
  assert.throws(() => planMaterialReplacement({ ...context, writeRange: testRange }, request),
    (error) => check(error, "range-outside-write-scope"));
});

test("the request requires explicit safe 3D bounds, bindings, operation ID and namespaced IDs", () => {
  const request = replacement();
  const parsed = parseMaterialReplacementRequest(request);
  assert.deepEqual(parsed, request);
  assert.notEqual(parsed.range.min, request.range.min);
  const longId = `example:path/${"x".repeat(243)}`;
  assert.equal(longId.length, 256);
  assert.equal(parseMaterialReplacementRequest({ ...request, toBlockId: longId }).toBlockId, longId);

  for (const invalid of [null, [], {}, { ...request, operationId: " " }, { ...request, projectId: "" },
    { ...request, windowSessionId: 0 }, { ...request, range: undefined }, { ...request, range: { min: roof.min } },
    { ...request, fromBlockId: "spruce_stairs" }, { ...request, toBlockId: `${darkOak}[half=top]` },
    { ...request, toBlockId: `${darkOak}\n` }, { ...request, operationId: "a".repeat(257) },
    { ...request, toBlockId: `${longId}x` },
  ]) assert.throws(() => parseMaterialReplacementRequest(invalid), TypeError);

  for (const invalid of [
    { ...request, generation: -1 }, { ...request, selectionRevision: 1.5 },
    { ...request, selectionRevision: Number.MAX_SAFE_INTEGER + 1 },
    { ...request, range: { min: { x: 4, z: 3 }, max: roof.max } },
    { ...request, range: { min: roof.min, max: { ...roof.max, x: Infinity } } },
    { ...request, range: { min: { ...roof.min, y: 10 }, max: roof.max } },
  ]) assert.throws(() => parseMaterialReplacementRequest(invalid), RangeError);
});

test("examples remain bounded while a sparse range reports full counts", () => {
  const badState = `${spruce}[unexpected=${"x".repeat(300)}]`;
  const blocks = Array.from({ length: 24 }, (_, x) => ({ x, y: 0, z: 0, state: x < 12 ? spruce : badState }));
  const scene = new SceneHistory(blocks);
  const range = {
    min: { x: Number.MIN_SAFE_INTEGER, y: Number.MIN_SAFE_INTEGER, z: Number.MIN_SAFE_INTEGER },
    max: { x: Number.MAX_SAFE_INTEGER, y: Number.MAX_SAFE_INTEGER, z: Number.MAX_SAFE_INTEGER },
  };
  const diff = previewMaterialReplacement(contextFor(scene, range), replacement(range));
  assert.equal(diff.inRange, 24);
  assert.equal(diff.matched, 24);
  assert.equal(diff.changed, 12);
  assert.equal(diff.skipped.unsupportedState, 12);
  assert.equal(diff.examples.changed.length, 8);
  assert.equal(diff.examples.skipped.length, 8);
  assert.equal(diff.examples.skipped[0].before.length, 160);
  assert.ok(diff.examples.skipped[0].before.endsWith("…"));
});

test("a sparse mark only previews and edits its actual occupied coordinates", () => {
  const scene = new SceneHistory(cabin());
  const block = scene.blocks().find(block => block.state.startsWith(spruce) && block.y>=4)!;
  const location = [block.x,block.y,block.z].join(",");
  const context = {...contextFor(scene),selectionMask:new Set([location])};
  const preview = previewMaterialReplacement(context,replacement());
  assert.equal(preview.inRange,1); assert.equal(preview.changed,1);
  const planned=planMaterialReplacement(context,replacement());
  assert.deepEqual(planned.changes.map(p=>[p.x,p.y,p.z].join(",")),[location]);
});

test("the range and both sparse masks protect excluded cells and holes", () => {
  const fromBlockId = "example:from";
  const toBlockId = "example:to";
  const at = (x: number) => ({ x, y: 0, z: 0 });
  const good = { ...at(0), state: fromBlockId };
  const bad = { ...at(1), state: `${fromBlockId}[unknown=value]` };
  const entity = { ...at(2), state: fromBlockId, entity: new Uint8Array() };
  const blocks = [good, bad, entity, ...[3, 4, 7].map((x) => ({ ...at(x), state: fromBlockId }))];
  const scene = new SceneHistory(blocks);
  const bounds = { min: at(0), max: at(7) };
  const range = { min: at(0), max: at(6) };
  const domainReads = { source: 0, target: 0 };
  const catalog: BuildBlockCatalog = {
    get [fromBlockId]() {
      domainReads.source++;
      return { states: {} };
    },
    get [toBlockId]() {
      domainReads.target++;
      return { states: {} };
    },
  };
  const context = {
    ...contextFor(scene, bounds),
    writeRange: bounds,
    selectionMask: new Set([0, 1, 2, 3, 6, 7].map((x) => `${x},0,0`)),
    writeMask: new Set([0, 1, 2, 4, 6, 7].map((x) => `${x},0,0`)),
    blockCatalog: catalog,
  };
  const { diff, changes } = planBoth(context, { ...replacement(range), fromBlockId, toBlockId });
  assert.deepEqual(domainReads, { source: 2, target: 2 });
  assert.equal(diff.inRange, 3);
  assert.equal(diff.matched, 3);
  assert.deepEqual(diff.examples.skipped.map(({ position, reason }) => ({ position, reason })), [
    { position: at(1), reason: "unsupportedState" },
    { position: at(2), reason: "blockEntity" },
  ]);
  const expected = { ...at(0), state: toBlockId };
  assert.deepEqual(changes, [expected]);
  assert.deepEqual(scene.blocks(), blocks);
  assert.equal(scene.apply(changes), true);
  assert.deepEqual(scene.blocks(), [expected, ...blocks.slice(1)]);
  assert.equal(scene.undo(), true);
  assert.deepEqual(scene.blocks(), blocks);
});
