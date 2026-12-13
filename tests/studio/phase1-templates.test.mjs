import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveTemplateAppearances } from "../../apps/studio/src/templateAppearances.ts";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { editTemplateBlock } from "../../packages/mod-resources/src/block-templates.ts";
import { writeBlockEntity } from "../../packages/schematic/src/block-entity.ts";

const version = 3465;
const panel = { x: 0, y: 0, z: 0, state: "create:copycat_panel[facing=east]" };

async function panelEntity(material, padding = []) {
  return writeBlockEntity({
    Id: "create:copycat",
    Pos: new Int32Array([0, 0, 0]),
    Data: { Material: { Name: material }, Padding: new Int8Array(padding) },
  });
}

test("coalesces template reads across scene copies and keys results by current identity", async () => {
  const entity = await panelEntity("minecraft:red_wool");
  const left = { ...panel, entity };
  const right = { ...panel, x: 3, entity: Uint8Array.from(entity) };
  const ordinary = {
    ...panel, x: 4, state: "minecraft:oak_log[axis=y]",
    get entity() { throw new Error("Ordinary blocks must not supply bytes to the template cache"); },
  };
  const [first, second] = await Promise.all([
    resolveTemplateAppearances([left, right, ordinary], version),
    resolveTemplateAppearances([right], version),
  ]);
  assert.deepEqual([...first.keys()], [left, right]);
  assert.deepEqual([...second.keys()], [right]);
  assert.equal(second.has(left), false);
  assert.equal(first.get(left), first.get(right));
  assert.equal(first.get(left), second.get(right));
  assert.equal(first.get(left).boxes[0].material, "minecraft:red_wool");
});

test("distinguishes complete state and entity bytes even when entity digests collide", async () => {
  const pink = { ...panel, entity: await panelEntity("minecraft:pink_wool", [83, 17, 168, 83]) };
  const lime = { ...panel, entity: await panelEntity("minecraft:lime_wool", [22, 162, 151, 29]) };
  const hash = (bytes) => bytes.reduce((value, byte) => Math.imul(value ^ byte, 0x01000193), 0x811c9dc5);
  assert.equal(pink.entity.length, lime.entity.length);
  assert.equal(hash(pink.entity), hash(lime.entity));
  const turned = { ...pink, state: "create:copycat_panel[facing=south]" };
  const results = await resolveTemplateAppearances([pink, lime, turned], version);
  assert.equal(results.get(pink).boxes[0].material, "minecraft:pink_wool");
  assert.equal(results.get(lime).boxes[0].material, "minecraft:lime_wool");
  assert.notDeepEqual(results.get(turned), results.get(pink));
  const copies = [pink, lime].map(block => ({ ...block, entity: Uint8Array.from(block.entity) }));
  const reused = await resolveTemplateAppearances(copies, version);
  assert.equal(reused.get(copies[0]), results.get(pink));
  assert.equal(reused.get(copies[1]), results.get(lime));
  pink.entity.set(lime.entity);
  assert.equal((await resolveTemplateAppearances([pink], version)).get(pink), results.get(lime));
  assert.equal((await resolveTemplateAppearances([copies[0]], version)).get(copies[0]), results.get(pink));
});

test("scopes template results to the data version and rejects malformed entities", async () => {
  const invalid = { ...panel, entity: new Uint8Array() };
  const valid = { ...panel };
  const first = await resolveTemplateAppearances([invalid, valid], version);
  assert.deepEqual([...first.keys()], [valid]);
  assert.equal(first.get(valid).boxes[0].material, "create:copycat_base");
  assert.equal((await resolveTemplateAppearances([{ ...invalid, entity: new Uint8Array() }], version)).size, 0);
  assert.equal((await resolveTemplateAppearances([valid], 3700)).size, 0);
  const copy = { ...valid };
  assert.equal((await resolveTemplateAppearances([copy], version)).get(copy), first.get(valid));
});

test("edits and undo use the right appearance with freshly copied scene blocks", async () => {
  const scene = new SceneHistory([{ ...panel, entity: await panelEntity("minecraft:red_wool") }]);
  async function appearance() {
    const blocks = scene.blocks();
    return (await resolveTemplateAppearances(blocks, version)).get(blocks[0]);
  }
  const before = await appearance();
  const edited = await editTemplateBlock(scene.blocks()[0], { cells: { material: { material: "minecraft:blue_wool" } } }, version);
  assert.ok(scene.apply([edited]));
  const after = await appearance();
  assert.equal(after.boxes[0].material, "minecraft:blue_wool");
  assert.notEqual(before, after);
  assert.ok(scene.undo());
  assert.equal(await appearance(), before);
  assert.ok(scene.redo());
  assert.equal(await appearance(), after);
});

test("a canceled request cannot publish a partial map or cancel a concurrent reader", async () => {
  const controller = new AbortController();
  const a = { ...panel, entity: await panelEntity("minecraft:cyan_wool") };
  const b = { ...a, entity: Uint8Array.from(a.entity) };
  const canceled = resolveTemplateAppearances([a], version, controller.signal);
  const active = resolveTemplateAppearances([b], version);
  controller.abort();
  assert.equal((await canceled).size, 0);
  assert.equal((await active).get(b).boxes[0].material, "minecraft:cyan_wool");
  const unscanned = { get state() { throw new Error("An aborted request must not scan blocks"); } };
  assert.equal((await resolveTemplateAppearances([unscanned], version, controller.signal)).size, 0);
});

test("evicts older appearances after enough distinct template states", async () => {
  const original = { ...panel, state: "create:copycat_panel[facing=east,cache_test=old]" };
  const before = (await resolveTemplateAppearances([original], version)).get(original);
  const others = Array.from({ length: 2_049 }, (_, index) => ({
    ...panel, x: index, state: `create:copycat_panel[facing=east,cache_test=${index}]`,
  }));
  assert.equal((await resolveTemplateAppearances(others, version)).size, others.length);
  const after = (await resolveTemplateAppearances([original], version)).get(original);
  assert.notEqual(after, before);
  assert.deepEqual(after, before);
});

test("cache pressure keeps an unresolved read available to concurrent requests", async () => {
  const template = { ...panel, state: "create:copycat_panel[facing=east,cache_test=shared]" };
  const first = resolveTemplateAppearances([template], version);
  const pressure = Array.from({ length: 17 }, (_, group) => resolveTemplateAppearances(
    Array.from({ length: 128 }, (_, index) => ({
      ...panel, state: `create:copycat_panel[facing=east,cache_pressure=${group}_${index}]`,
    })), version,
  ));
  const copy = { ...template };
  const second = resolveTemplateAppearances([copy], version);
  const [a, b] = await Promise.all([first, second, ...pressure]);
  assert.ok(a.get(template));
  assert.equal(a.get(template), b.get(copy));
});
