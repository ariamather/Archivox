import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Int8, Int16, Int32, read, TAG, TAG_TYPE, write } from "nbtify";
import { unzipSync } from "fflate";
import { createSchematic, decodeBlueprint, encodeBlueprint } from "../src/index.ts";

const fixture = (name) => readFile(new URL(`./fixtures/${name}`, import.meta.url));
const listOf = (type, values) => Object.assign(values, { [TAG_TYPE]: type });
const ints = (...values) => listOf(TAG.INT, values.map((v) => new Int32(v)));
const compounds = (...values) => listOf(TAG.COMPOUND, values);
const title = "Interoperability example";

test("Vanilla Java templates use the first alternate palette and keep typed block entities", async () => {
  const bytes = await write({
    DataVersion: new Int32(3465),
    size: ints(4, 2, 3),
    palettes: listOf(TAG.LIST, [
      compounds({ Name: "minecraft:chest", Properties: { facing: "west" } }),
      compounds({ Name: "minecraft:trapped_chest" }),
    ]),
    blocks: compounds({
      state: new Int32(0),
      pos: ints(1, 1, 2),
      nbt: { id: "minecraft:chest", TestShort: new Int16(256), TestLong: 9007199254740993n },
    }),
    entities: compounds({ pos: ints(0, 0, 0) }),
  }, { endian: "big", compression: "gzip", rootName: "" });
  const document = await decodeBlueprint("nbt", bytes);
  const [block] = document.blocks;
  assert.equal(block.state, "minecraft:chest[facing=west]");
  assert.deepEqual([block.x, block.y, block.z], [1, 1, 2]);
  const { data } = await read(block.entity, { endian: "big", rootName: true });
  assert.equal(data.Id, "minecraft:chest");
  assert.equal(data.Data.TestShort.valueOf(), 256);
  assert.equal(data.Data.TestLong, 9007199254740993n);
  assert.ok(document.warnings.some((m) => m.includes("其他 1 组")));
  assert.ok(document.warnings.some((m) => m.includes("普通实体")));
});

test("Litematica packed states, signed region geometry and typed NBT survive an edit", async () => {
  const document = await decodeBlueprint("litematic", await fixture("litemapy-multi-region.litematic"));
  assert.deepEqual(document.offset, [-33, -2, -13]);
  assert.deepEqual(document.size, { width: 45, height: 9, length: 24 });
  assert.deepEqual(document.regions.map(({ name, size }) => [name, size]), [["North", [3, 2, 5]], ["South", [-24, 2, 2]]]);
  const blocks = document.blocks.map((block) => block.state === "minecraft:stone" ? { ...block, state: "minecraft:bricks" } : block);
  const { bytes } = await encodeBlueprint("litematic", document, blocks);
  const decoded = await decodeBlueprint("litematic", bytes);
  assert.deepEqual(decoded.regions, document.regions);
  assert.deepEqual(decoded.blocks, blocks);
  const chest = decoded.blocks.find((block) => block.entity);
  const { data } = await read(chest.entity, { endian: "big", rootName: true });
  assert.deepEqual([...data.Pos], [21, 7, 22]);
  assert.equal(data.Data.Example, 9007199254740993n);
  assert.deepEqual([...data.Data.ExampleArray], [1, -128]);
});

test("MCEdit Alpha keeps offsets, reports both AddBlocks nibbles and uses version-aware Java states", async () => {
  const document = await decodeBlueprint("schematic", await fixture("mcedit-alpha-reference.schematic"));
  assert.equal(document.dataVersion, 3465);
  assert.deepEqual(document.offset, [-3, 5, -7]);
  assert.equal(document.blocks[0].state, "minecraft:oak_stairs[facing=east,half=top,shape=straight,waterlogged=false]");
  assert.equal(document.blocks[1].state, "minecraft:smooth_stone_slab[type=top]");
  assert.equal(document.blocks[5].state, "minecraft:oak_wood");
  assert.ok(document.warnings.some((m) => m.includes("513:0") && m.includes("769:0")));
  assert.ok(document.warnings.some((m) => m.includes("旧版方块实体")));

  const { data } = await read(await fixture("mcedit-alpha-reference.schematic"), { endian: "big", compression: "gzip", rootName: true });
  data.SchematicaMapping = { "minecraft:stone": new Int16(769), "mod:not_installed": new Int16(513) };
  const remapped = await decodeBlueprint("schematic", await write(data, { endian: "big", compression: "gzip", rootName: "Schematic" }));
  assert.equal(remapped.blocks.find((block) => block.x === 4)?.state, "minecraft:stone");
  assert.equal(remapped.blocks.find((block) => block.x === 5), undefined);
  assert.ok(remapped.warnings.some((m) => m.includes("mod:not_installed")));
});

test("genMC JSON accepts a live-format export and writes only block and part data", async () => {
  const source = JSON.parse(await fixture("genmc-official.json"));
  source.chat = { apiKey: "private-assistant-token" };
  source.build.recipe = {
    code: "private-program",
    seed: 0,
    parts: [{ name: "A/B", bounds: { from: { x: 0, y: 0, z: 0 }, to: { x: 3, y: 1, z: 1 } }, writes: 2 }],
  };
  const document = await decodeBlueprint("json", new TextEncoder().encode(JSON.stringify(source)));
  assert.equal(document.blocks[1].state, "minecraft:oak_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]");
  assert.equal(document.parts[0].name, "A/B");
  const { bytes, warnings } = await encodeBlueprint("json", document, [
    ...document.blocks, { x: 4, y: 0, z: 0, state: "minecraft:chain[axis=x,waterlogged=false]" },
    { x: 5, y: 0, z: 0, state: "create:copycat_panel" },
  ]);
  const text = new TextDecoder().decode(bytes);
  const encoded = JSON.parse(text);
  assert.equal(encoded.format, "genmcp-build");
  assert.equal(encoded.version, 1);
  assert.equal(encoded.build.blocks[2][3], "iron_chain[axis=x,waterlogged=false]");
  assert.equal(encoded.build.recipe.parts[0].writes, 2);
  assert.equal(encoded.build.recipe.code, "");
  assert.doesNotMatch(text, /private-/);
  assert.ok(warnings.some((m) => m.includes("create:copycat_panel")));
});

test("Java mcfunction export uses relative 1.20.1 states, bounded fill and optional clear", async () => {
  const document = createSchematic({ width: 512, height: 25, length: 78 });
  const blocks = [
    { x: 0, y: 0, z: 0, state: "minecraft:spruce_slab[type=top]" },
    { x: 1, y: 0, z: 0, state: "minecraft:spruce_slab[type=top]" },
    { x: 2, y: 0, z: 0, state: "minecraft:spruce_slab[type=bottom]" },
    { x: 3, y: 0, z: 0, state: "minecraft:pale_oak_planks" },
  ];
  const clear = await encodeBlueprint("mcfunction", document, blocks, { clearBeforePlace: true });
  const text = new TextDecoder().decode(clear.bytes);
  assert.match(text, /fill ~ ~ ~ ~1 ~ ~ minecraft:spruce_slab\[type=top,waterlogged=false\]/);
  assert.match(text, /setblock ~2 ~ ~ minecraft:spruce_slab\[type=bottom,waterlogged=false\]/);
  assert.ok(clear.warnings.some((message) => message.includes("pale_oak_planks")));
  assert.doesNotMatch(text, /pale_oak_planks/);
  let total = 0;
  for (const command of text.split("\n").filter((line) => / minecraft:air$/.test(line))) {
    const [x, y, z, endX, endY, endZ] = command.split(" ").slice(1, 7).map((coord) => Number(coord.slice(1)));
    const volume = (endX - x + 1) * (endY - y + 1) * (endZ - z + 1);
    assert.ok(volume <= 32768);
    total += volume;
  }
  assert.equal(total, 512 * 25 * 78);
  const sparse = await encodeBlueprint("mcfunction", document, blocks);
  assert.doesNotMatch(new TextDecoder().decode(sparse.bytes), / minecraft:air/);
});

test("Bedrock palette preserves orientation, slab halves, water and relative pack partitions", async () => {
  const document = createSchematic({ width: 3, height: 2, length: 2 });
  const blocks = [
    { x: 1, y: 1, z: 0, state: "minecraft:oak_stairs[facing=west,half=top,shape=inner_left,waterlogged=true]" },
    { x: 0, y: 1, z: 0, state: "minecraft:oak_slab[type=top]" },
    { x: 0, y: 0, z: 1, state: "minecraft:oak_slab[type=bottom]" },
    { x: 2, y: 0, z: 0, state: "minecraft:structure_void" },
  ];
  const { bytes } = await encodeBlueprint("mcstructure", document, blocks, { clearBeforePlace: true });
  const { data } = await read(bytes, { endian: "little", compression: null, rootName: true });
  const [solid, water] = data.structure.block_indices;
  const palette = data.structure.palette.default.block_palette;
  const stair = palette[solid[6]];
  assert.equal(stair.name, "minecraft:oak_stairs");
  assert.equal(stair.states.weirdo_direction.valueOf(), 1);
  assert.equal(stair.states.upside_down_bit.valueOf(), 1);
  assert.ok(stair.states.upside_down_bit instanceof Int8);
  assert.equal(palette[water[6]].name, "minecraft:water");
  assert.equal(palette[solid[2]].states.top_slot_bit.valueOf(), 1);
  assert.equal(palette[solid[1]].states.top_slot_bit.valueOf(), 0);
  assert.equal(solid[8].valueOf(), -1);
  assert.equal(palette[solid[3]].name, "minecraft:air");

  const big = createSchematic({ width: 65, height: 2, length: 2 });
  const across = [...blocks, { x: 64, y: 0, z: 0, state: "minecraft:stone" }];
  await assert.rejects(() => encodeBlueprint("mcstructure", big, across), /64 × 384 × 64/);
  const pack = await encodeBlueprint("mcpack", big, across, { title });
  const files = unzipSync(pack.bytes);
  const func = new TextDecoder().decode(files[pack.command.replace(/^\/function /, "functions/") + ".mcfunction"]);
  const namespace = pack.command.split("/")[1].slice("function ".length);
  assert.match(func, new RegExp(`structure load ${namespace}:part_1_0_0 ~64 ~ ~`));
  assert.equal(Object.keys(files).filter((name) => name.endsWith(".mcstructure")).length, 2);
});

test("Sponge v1/v2 imports WorldEdit coordinates and upgrades the complete v3 structure", async () => {
  for (const [version, file] of [[1, "sponge-v1-reference.schem"], [2, "worldedit-v2.schem"]]) {
    const document = await decodeBlueprint("schem", await fixture(file));
    assert.equal(document.sourceSpongeVersion, version);
    assert.deepEqual(document.offset, [-3, 2, -4]);
    assert.deepEqual(document.size, { width: 4, height: 3, length: 5 });
    const original = document.original.Schematic;
    assert.deepEqual([...original.Metadata.WorldEdit.Origin], [-12, 50, 20]);
    assert.ok(document.blocks.some((block) => block.state.includes("shape=inner_left,waterlogged=true")));
    const { bytes } = await encodeBlueprint("schem", document, document.blocks);
    const upgraded = await decodeBlueprint("schem", bytes);
    assert.equal(upgraded.sourceSpongeVersion, 3);
    assert.deepEqual(upgraded.blocks, document.blocks);
    assert.deepEqual(upgraded.offset, document.offset);
    const { data } = await read(upgraded.blocks.find((b) => b.entity).entity, { endian: "big", rootName: true });
    assert.equal(data.Data.LongSentinel, 9007199254740993n);
    assert.equal(data.Data.ShortSentinel.valueOf(), -30000);
    assert.deepEqual([...data.Data.ArraySentinel], [1, -128]);
    if (version === 2) {
      const [x, y, z] = upgraded.original.Schematic.Entities[0].Pos;
      assert.equal(x, 1.5);
      assert.ok(Math.abs(y - 1.3) < 1e-10);
      assert.equal(z, 1.5);
      const { Data: biomeColumns } = upgraded.original.Schematic.Biomes;
      assert.equal(biomeColumns.length, 60);
      assert.deepEqual(biomeColumns.subarray(0, 20), biomeColumns.subarray(40));
    }
  }
});
