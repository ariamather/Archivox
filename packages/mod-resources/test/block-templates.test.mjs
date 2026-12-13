import assert from "node:assert/strict";
import test from "node:test";
import { SceneHistory } from "../../core/src/index.ts";
import { readBlockEntity, writeBlockEntity, Int8 } from "../../schematic/src/block-entity.ts";
import { createSchematic, decodeSchematic, encodeSchematic } from "../../schematic/src/index.ts";
import { editTemplateBlock, readTemplateAppearance, readTemplateBlock, templateBrushState } from "../src/block-templates.ts";

const byte = { x: 3, y: 1, z: 2, state: templateBrushState("copycats:copycat_byte") };
const occupied = (view) => view.cells.filter(({ enabled }) => enabled).map(({ key, material }) => [key, material]);

test("Copycat Byte crop, opposite materials, game-state rotation, Sponge export and one-step undo", async () => {
  const authored = await editTemplateBlock(byte, { cells: {
    bottom_northwest: { material: "minecraft:oak_log[axis=x]" },
    top_southeast: { enabled: true, material: "minecraft:birch_log[axis=z]" },
  } });
  const source = await readBlockEntity(authored.entity);
  source.Data.ownerNote = 7n;
  source.Data.material_data.bottom_northwest.addonValue = new Int8(65);
  source.Data.material_data.bottom_northwest.consumedItem.tag = { sample: "retain me" };
  const original = { ...authored, entity: await writeBlockEntity(source) };
  const initial = await readTemplateBlock(original);
  assert.equal(await editTemplateBlock(original, { properties: { waterlogged: "false" } }), original);
  assert.equal(initial.cells.length, 8);
  assert.deepEqual(occupied(initial), [["bottom_northwest", "minecraft:oak_log[axis=x]"], ["top_southeast", "minecraft:birch_log[axis=z]"]]);
  const appearance = await readTemplateAppearance(original);
  assert.equal(appearance.octants, 0b10000001);
  assert.equal(appearance.boxes.length, 16);
  assert.deepEqual(appearance.boxes.at(0), {
    min: [0,0,0], max: [.25,.25,.25], uvOffset: [0,0,0], faceMask: 0b101010,
    material: "minecraft:oak_log[axis=x]", key: "bottom_northwest",
  });
  assert.deepEqual(appearance.boxes.at(-1), {
    min: [.75,.75,.75], max: [1,1,1], uvOffset: [0,0,0], faceMask: 0b010101,
    material: "minecraft:birch_log[axis=z]", key: "top_southeast",
  });
  assert.deepEqual(appearance.boxes[1].uvOffset, [.5,0,0]);

  const rotated = await editTemplateBlock(original, { turns: 1 });
  const restored = await editTemplateBlock(rotated, { turns: -1 });
  assert.deepEqual(occupied(await readTemplateBlock(restored)), occupied(initial));
  const opposite = await editTemplateBlock(original, { turns: 2 });
  assert.deepEqual(occupied(await readTemplateBlock(opposite)), [
    ["top_northwest", "minecraft:birch_log[axis=z]"], ["bottom_southeast", "minecraft:oak_log[axis=x]"],
  ]);
  const open = (await decodeSchematic(await encodeSchematic(createSchematic({ width: 4, height: 2, length: 3 }), [rotated]))).blocks[0];
  assert.deepEqual(occupied(await readTemplateBlock(open)), [["bottom_northeast", "minecraft:oak_log[axis=z]"], ["top_southwest", "minecraft:birch_log[axis=x]"]]);
  assert.equal((await readTemplateAppearance(open)).octants, 0b01000010);
  const nbt = await readBlockEntity(open.entity);
  assert.equal(nbt.Id, "copycats:multistate_copycat");
  assert.deepEqual(new Int32Array([3,1,2]), nbt.Pos);
  assert.equal(nbt.Data.ownerNote, 7n);
  assert.equal(Number(nbt.Data.material_data.bottom_northeast.addonValue), 65);
  assert.equal(nbt.Data.material_data.bottom_northeast.consumedItem.tag.sample, "retain me");
  assert.equal(nbt.Data.material_data.bottom_northeast.consumedItem.id, "minecraft:oak_log");
  assert.equal(Number(nbt.Data.material_data.bottom_northeast.enableCT), 1);

  const history = new SceneHistory([original]);
  assert(history.apply([rotated]));
  assert(history.undo());
  assert.deepEqual(history.blocks(), [original]);
  assert(history.redo());
  assert.deepEqual(history.blocks(), [rotated]);
  await assert.rejects(() => editTemplateBlock(byte, { cells: { bottom_northwest: { enabled: false } } }), /请至少保留一个部件/);
});

test("Create panel and upper step crop into oriented pieces with each material state retained", async () => {
  const panel = await editTemplateBlock({ ...byte, state: "create:copycat_panel[facing=east]" },
    { cells: { material: { material: "minecraft:oak_log[axis=z]" } } });
  const appearance = await readTemplateAppearance(panel);
  assert.deepEqual(appearance.boxes.map(({ min, max, uvOffset }) => [min, max, uvOffset]), [
    [[0,0,0], [.0625,1,1], [0,0,0]],
    [[.0625,0,0], [.1875,1,1], [.8125,0,0]],
  ]);
  const turned = await editTemplateBlock(panel, { turns: 1 });
  assert.match(turned.state, /facing=south/);
  assert.equal((await readBlockEntity(turned.entity)).Data.Material.Properties.axis, "x");
  assert.deepEqual((await readTemplateAppearance(turned)).boxes.at(-1).max, [1,1,.1875]);

  const step = await editTemplateBlock({ ...byte, state: "create:copycat_step[facing=north,half=top]" },
    { cells: { material: { material: "minecraft:quartz_pillar[axis=x]" } }, turns: 1 });
  assert.match(step.state, /facing=east,half=top/);
  const boxes = (await readTemplateAppearance(step)).boxes;
  assert.equal(boxes.length, 4);
  assert.equal(Math.min(...boxes.map(({min}) => min[0])), .5);
  assert.equal(Math.min(...boxes.map(({min}) => min[1])), .5);
  assert(boxes.every(({material}) => material === "minecraft:quartz_pillar[axis=z]"));
  assert.equal((await readBlockEntity(step.entity)).Id, "create:copycat");
  const wrongEntity = { ...step, entity: await writeBlockEntity({ Id: "test:unknown_entity", Pos: new Int32Array([0,0,0]), Data: { reserved: "opaque" } }) };
  await assert.rejects(() => editTemplateBlock(wrongEntity, { turns: 1 }), /已保留原始数据/);
  assert.equal(await readTemplateAppearance(step, 3953), undefined);
  await assert.rejects(() => editTemplateBlock(step, { turns: 1 }, 3953), /没有可用的模板/);
});
