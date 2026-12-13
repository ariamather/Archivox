import assert from "node:assert/strict";
import test from "node:test";
import { readBlockEntity } from "../../schematic/src/block-entity.ts";
import vanillaCatalog from "../../schematic/src/data/java-1.20.1.json" with { type: "json" };
import { stateParts } from "../../schematic/src/exchange-common.ts";
import { javaBlockState } from "../../schematic/src/java-catalog.ts";
import { editTemplateBlock, readTemplateBlock, reflectedTemplateCellsX, reflectedTemplatePropertiesX } from "../src/block-templates.ts";
import { reflectCopiedPropertiesX } from "../src/state-rotation.ts";
import { templateProfile } from "../src/template-profiles.ts";

test("descriptor reflection shares the byte shell permutation and leaves the authored input intact", async () => {
  const id = "copycats:copycat_byte";
  const profile = templateProfile(id)!;
  const properties = { bottom_northwest: "true", top_northeast: "true", top_southwest: "false", waterlogged: "false" };
  const cells = {
    bottom_northwest: { enabled: true, material: "minecraft:oak_door[facing=east,half=upper,hinge=left,open=false,powered=false]", itemId: "minecraft:stick" },
    top_northeast: { material: "minecraft:oak_log[axis=x]", itemId: "minecraft:birch_log" },
    top_southwest: { enabled: false },
  };
  const reflected = reflectedTemplatePropertiesX(profile, properties);
  const edit = reflectedTemplateCellsX(profile, cells);
  assert.deepEqual(reflected, { bottom_northeast: "true", top_northwest: "true", top_southeast: "false", waterlogged: "false" });
  assert.deepEqual(edit, {
    bottom_northeast: { enabled: true, material: "minecraft:oak_door[facing=west,half=upper,hinge=right,open=false,powered=false]", itemId: "minecraft:stick" },
    top_northwest: cells.top_northeast,
    top_southeast: cells.top_southwest,
  });
  assert.deepEqual(reflectedTemplatePropertiesX(profile, reflected), properties);
  assert.deepEqual(reflectedTemplateCellsX(profile, edit), cells);

  const state = id + "[bottom_northeast=true,top_northwest=true,top_southeast=false,waterlogged=false]";
  const block = await editTemplateBlock({ x: 0, y: 0, z: 0, state }, { cells: edit, turns: 1 });
  const described = (await readTemplateBlock(block))!.cells.filter(({ enabled }) => enabled);
  assert.deepEqual(described.map(({ key, material, itemId }) => [key, material, itemId]), [
    ["top_northeast", "minecraft:oak_log[axis=z]", "minecraft:birch_log"],
    ["bottom_southeast", "minecraft:oak_door[facing=north,half=upper,hinge=right,open=false,powered=false]", "minecraft:stick"],
  ]);
  const { Data } = await readBlockEntity(block.entity!);
  const slots = (Data as { material_data: Record<string, unknown> }).material_data;
  assert.deepEqual(Object.keys(slots).sort(), ["bottom_southeast", "top_northeast"]);
});

test("copied reflection maps only supported directional properties before the existing turn codec", async () => {
  const profile = templateProfile("create:copycat_panel")!;
  for (const [source, reflected, turned] of [
    ["minecraft:rail[shape=south_east]", "minecraft:rail[shape=south_west,waterlogged=false]", "minecraft:rail[shape=north_west,waterlogged=false]"],
    ["minecraft:powered_rail[shape=ascending_west]", "minecraft:powered_rail[powered=false,shape=ascending_east,waterlogged=false]",
      "minecraft:powered_rail[powered=false,shape=ascending_south,waterlogged=false]"],
    ["create:fluid_tank[bottom=true,shape=window_ne,top=false]",
      "create:fluid_tank[bottom=true,shape=window_nw,top=false]", "create:fluid_tank[bottom=true,shape=window_ne,top=false]"],
    ["create:creative_fluid_tank[bottom=false,shape=window_se,top=true]",
      "create:creative_fluid_tank[bottom=false,shape=window_sw,top=true]", "create:creative_fluid_tank[bottom=false,shape=window_nw,top=true]"],
    ["minecraft:cobblestone_wall[east=low,west=tall,north=none,up=true]",
      "minecraft:cobblestone_wall[west=low,north=none,south=none,up=true,waterlogged=false,east=tall]",
      "minecraft:cobblestone_wall[north=low,east=none,west=none,up=true,waterlogged=false,south=tall]"],
    ["minecraft:oak_stairs[shape=outer_right,facing=south]", "minecraft:oak_stairs[facing=south,half=bottom,shape=outer_left,waterlogged=false]",
      "minecraft:oak_stairs[facing=west,half=bottom,shape=outer_left,waterlogged=false]"],
    ["minecraft:oak_sign[rotation=3]", "minecraft:oak_sign[rotation=13,waterlogged=false]", "minecraft:oak_sign[rotation=1,waterlogged=false]"],
    ["minecraft:jigsaw[orientation=down_east]", "minecraft:jigsaw[orientation=down_west]", "minecraft:jigsaw[orientation=down_north]"],
    ["create:copycat_base", "create:copycat_base", "create:copycat_base"],
  ]) {
    const cells = reflectedTemplateCellsX(profile, { material: { material: source } });
    assert.equal(cells.material.material, reflected);
    const block = await editTemplateBlock({ x: 0, y: 0, z: 0, state: "create:copycat_panel[facing=up]" }, { cells, turns: 1 });
    assert.equal((await readTemplateBlock(block))!.cells[0].material, turned);
    assert.equal(block.state, "create:copycat_panel[facing=up]");
  }
  for (const material of [
    "example:track[shape=diagonal_ne]", "example:track[track_shape=diagonal_ne]", "example:device[attachment=3]",
    "example:block[facing=north_clockwise]", "example:block[axis=diagonal]", "example:block[rotation=16]",
    "example:block[top=true]", "create:fluid_tank[top=invalid]",
  ]) {
    assert.throws(() => reflectedTemplateCellsX(profile, { material: { material } }), /unsupported_transform/);
  }
});

test("declared clockwise cardinal cycles agree with curated side reflection", () => {
  assert.deepEqual(reflectCopiedPropertiesX("example:post", { east: "true" }, {
    defaults: { north: "false", east: "false", south: "false", west: "false" },
    rotationCycles: [["north", "east", "south", "west"]],
  }), { north: "false", east: "false", south: "false", west: "true" });
});

test("all Java catalog defaults have a legal reflection and match their explicit spelling", () => {
  const profile = templateProfile("create:copycat_panel")!;
  const reflect = (material: string) => reflectedTemplateCellsX(profile, { material: { material } }).material.material!;
  for (const id of Object.keys(vanillaCatalog)) {
    const name = "minecraft:" + id;
    const authored = javaBlockState({ name, properties: {} })!.state;
    const reflected = reflect(name);
    assert.equal(reflected, reflect(authored), name);
    assert.ok(javaBlockState(stateParts(reflected)), reflected);
    assert.equal(javaBlockState(stateParts(reflect(reflected)))?.state, authored, name);
  }
});
