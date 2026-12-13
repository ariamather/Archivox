import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseBlockState } from "../../packages/mod-resources/src/blockstates.ts";

export async function verifyCreateArchive(path) {
  const digest = createHash("sha512").update(await readFile(path)).digest("hex");
  assert.equal(digest, "5b51f5d31437d9bfbf221b67459abd87260d284874e1e23b7ed1d522b23a48059a3b1d2c1c541428da35dc6be15561b4f3c7f36aac6df3a0e8db6a278f6b0316");
}

const point = (x, y = 1, z = 1) => ({ x, y, z });
export const box = (from, to = from) => ({ from, to });
export const guards = ({ projectId, revision, contextRevision }) => ({
  projectId, revision, contextRevision,
});
export const writeBox = box(point(0), point(10));
export const marker = point(0);
export const modelSuccess = point(7);
export const staleModelEdit = point(8);
const requested = (x, id, overrides, defaults = {}) => ({ at: point(x), id, properties: { ...defaults, ...overrides },
  state: `${id}[${Object.entries(overrides).map(([key, value]) => `${key}=${value}`).join(",")}]`,
});

export const examples = [
  { id: "create:andesite_pillar", en: "Andesite Pillar", zh: "安山岩柱", legal: { axis: ["x", "y", "z"] },
    defaults: { axis: "y", east: "false", north: "false", south: "false", west: "false" } },
  { id: "create:shaft", en: "Shaft", zh: "传动杆", legal: { axis: ["x", "y", "z"] },
    defaults: { axis: "y", waterlogged: "false" } },
  { id: "create:cut_andesite_stairs", en: "Cut Andesite Stairs", zh: "切制安山岩楼梯",
    legal: { facing: ["east", "north", "south", "west"], half: ["bottom", "top"] },
    defaults: { facing: "north", half: "bottom", shape: "straight", waterlogged: "false" } },
];

const item = (x, index, states) => requested(x, examples[index].id, states, examples[index].defaults);
export const operationBlocks = [
  item(1, 0, { axis: "x" }),
  item(2, 1, { axis: "z", waterlogged: "true" }),
  item(3, 2, { facing: "east", half: "top" }),
];

export const programBlocks = [
  item(4, 0, { axis: "z" }),
  item(5, 1, { axis: "x" }),
  item(6, 2, { facing: "west", half: "bottom", shape: "inner_left", waterlogged: "true" }),
];

export function programFor(blocks) {
  return blocks.map(({ at, state }) => `voxel.block(${at.x},${at.y},${at.z},${JSON.stringify(state)});`).join("\n");
}
export const modelBlock = item(modelSuccess.x, 1, { axis: "z" });
export const staleModelBlock = item(staleModelEdit.x, 0, { axis: "y" });
export const operationsFor = blocks => blocks.map(({ at, state }) => ({ type: "set", from: at, block: state }));

function normalize(state) {
  return parseBlockState(state.includes(":") ? state : "minecraft:" + state);
}

export function assertState(state, expected) {
  const parsed = normalize(state);
  assert.equal(parsed?.id, expected.id);
  for (const [key, value] of Object.entries(expected.properties)) assert.equal(parsed?.properties[key], value, state);
}

export function assertCatalogResult(result, example) {
  const block = result.blocks.find(row => row.id === example.id);
  assert.ok(block, `Missing ${example.id}`);
  assert.equal(block.status, "registry");
  assert.equal(block.writable, true);
  assert.equal(block.version, "1.20.1");
  assert.equal(block.nameEn, example.en);
  assert.equal(block.nameZh, example.zh);
  assert.equal(block.since, undefined, "a mod version must not be presented as vanilla release provenance");
  assert.deepEqual(block.defaults, example.defaults);
  for (const [key, values] of Object.entries(example.legal)) {
    assert.deepEqual([...block.states[key]].sort(), [...values].sort(), example.id + " " + key);
    assert.ok(values.includes(block.defaults[key]), example.id + " default " + key);
  }
  return block;
}

export async function findExamples(api) {
  for (const example of examples) {
    for (const query of [example.id, example.en, example.zh]) {
      const result = await api.read("domain_call", { domain: "materials", action: "search", args: { query, until: "1.20.1" } });
      assertCatalogResult(result, example);
    }
  }
  const stairs = await api.read("domain_call", { domain: "materials", action: "family", args: { id: examples[2].id } });
  assert.equal(stairs.form, "stairs");
  assert.equal(stairs.forms.stairs, examples[2].id);
  assert.match(stairs.block, /^create:cut_andesite(?:_bricks)?$/u);
  assert.deepEqual(stairs.borrowed, []);
  const vanilla = await api.read("domain_call", { domain: "materials", action: "family", args: { id: "oak_stairs" } });
  assert.equal(vanilla.form, "stairs");
  assert.equal(vanilla.forms.door, "oak_door");
}

export async function readPlaced(api, expected) {
  const state = await api.read("scene_state");
  const region = await api.read("scene_read_blocks", { revision: state.revision, box: writeBox });
  for (const block of expected) {
    const found = region.blocks.find(([x, y, z]) => x === block.at.x && y === block.at.y && z === block.at.z);
    assert.ok(found, JSON.stringify(block.at));
    assertState(found[3], block);
  }
  return { state, cells: region.blocks };
}

export async function verifyNoCreate(api) {
  for (const { id } of examples) assert.equal((await api.read("domain_call", { domain: "materials", action: "search", args: { query: id, until: "1.20.1" } })).blocks.length, 0);
  const family = await api.call("domain_call", { domain: "materials", action: "family", args: { id: examples[2].id } }, true);
  assert.ok(family.structuredContent.error);
  const before = await api.read("scene_state");
  const rejected = await api.call("domain_call", { domain: "construction", action: "preview_operations", args: { opId: crypto.randomUUID(), guards: guards(before), label: "未载入 Create 的施工应拒绝", operations: operationsFor([operationBlocks[1]]) } }, true);
  assert.match(JSON.stringify(rejected.structuredContent.error), /create:shaft|unknown|未知|目录/iu);
  assert.equal((await api.read("scene_state")).revision, before.revision);
}

export async function exerciseConstruction(api) {
  const before = await api.read("scene_state");
  const result = await api.read("domain_call", { domain: "construction", action: "preview_operations", args: { opId: crypto.randomUUID(), guards: guards(before), label: "真实 Create 三种方块", operations: operationsFor(operationBlocks) } });
  assert.equal(result.diff.changed, operationBlocks.length);
  assert.equal((await api.read("scene_state")).revision, before.revision);
  const { receipt } = await api.read("edit_commit", { opId: "apply-create-operations", previewId: result.previewId });
  assert.equal(receipt.changed, operationBlocks.length);
  assert.equal(receipt.before, before.revision);
  const operations = await readPlaced(api, operationBlocks);
  assert.equal(receipt.after, operations.state.revision);
  assert.equal(operations.state.blockCount, before.blockCount + operationBlocks.length);

  const illegal = [
    requested(9, examples[0].id, { axis: "z" }),
    requested(10, examples[1].id, { axis: "north" }),
  ];
  for (const [domain, action, input] of [
    ["construction", "preview_operations", { operations: operationsFor(illegal) }],
    ["program", "preview", { code: programFor(illegal) }],
  ]) {
    const rejected = await api.call("domain_call", { domain, action, args: {
      opId: crypto.randomUUID(), guards: guards(operations.state), label: "整批拒绝错误轴向", ...input,
    } }, true);
    assert.match(JSON.stringify(rejected.structuredContent.error), /axis|north|轴/u);
    const unchanged = await readPlaced(api, operationBlocks);
    assert.equal(unchanged.state.revision, operations.state.revision);
    assert.deepEqual(unchanged.cells, operations.cells);
  }

  const preview = await api.read("domain_call", { domain: "program", action: "preview", args: { opId: crypto.randomUUID(), guards: guards(operations.state), code: programFor(programBlocks), label: "Create 程序放置三种方块" } });
  assert.equal(preview.applied, false);
  assert.ok(preview.previewId);
  assert.deepEqual(preview.changes, { added: programBlocks.length, removed: 0, replaced: 0 });
  assert.deepEqual(preview.parts.map(part => part.name), ["build"]);
  assert.equal((await api.read("scene_state")).revision, preview.revision);
  const committed = await api.read("edit_commit", { opId: "apply-create-program", previewId: preview.previewId });
  const final = await readPlaced(api, [...operationBlocks, ...programBlocks]);
  assert.equal(final.state.revision, committed.revision);
  assert.equal(committed.previewId, preview.previewId);
  assert.deepEqual(committed.changes, preview.changes);
  return { operations, final };
}

export function nbtStates(blocks) {
  return blocks.filter(block => block.state.startsWith("create:")).map(block => block.state).sort();
}

export function returnedStates(cells) {
  return cells.filter(cell => cell[3].startsWith("create:")).map(cell => cell[3]).sort();
}
