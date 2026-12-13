import assert from "node:assert/strict";
import { test } from "node:test";
import { Int8, Int16, Int32, read } from "nbtify";
import { writeBlockEntity } from "../src/block-entity.ts";
import { createSchematic } from "../src/index.ts";
import { encodeStructurize } from "../src/structurize.ts";

test("Structurize v1 uses its published packed block order and preserves typed mod tile data", async () => {
  const document = { ...createSchematic({ width: 3, height: 3, length: 3 }), offset: [-3, 8, -5] };
  const entity = await writeBlockEntity({
    Id: "create:copycat", Pos: new Int32Array([8, 70, -17]),
    Data: {
      Material: { Name: "minecraft:spruce_log", Properties: { axis: "z" } },
      ExampleShort: new Int16(-123), ExampleLong: 9007199254740993n,
      ExampleArray: new Int32Array([-1, 2]),
    },
  });
  const { bytes, warnings } = await encodeStructurize(document, [
    { x: 2, y: 2, z: 2, state: "create:copycat_panel[waterlogged=false,facing=west]", entity },
    { x: 1, y: 0, z: 0, state: "minecraft:bricks" },
    { x: 0, y: 0, z: 1, state: "minecraft:stone" },
    { x: 0, y: 1, z: 0, state: "minecraft:stone" },
    { x: 0, y: 0, z: 0, state: "bricks" },
  ], { title: "Decorative panel" });

  assert.deepEqual([...bytes.subarray(0, 2)], [0x1f, 0x8b]);
  const { data } = await read(bytes, { endian: "big", compression: "gzip", rootName: "" });
  assert.deepEqual(data.version, new Int8(1));
  assert.deepEqual([data.size_x, data.size_y, data.size_z], [new Int16(3), new Int16(3), new Int16(3)]);
  assert.equal(data.name, "Decorative panel");
  assert.deepEqual(data.mcversion, new Int32(3465));
  assert.deepEqual(data.optional_data.structurize.primary_offset, { x: new Int32(0), y: new Int32(0), z: new Int32(0) });
  assert.deepEqual([...data.required_mods], ["create"]);
  assert.equal(data.entities.length, 0);
  assert.deepEqual([...data.palette], [
    { Name: "minecraft:air" },
    { Name: "create:copycat_panel", Properties: { facing: "west", waterlogged: "false" } },
    { Name: "minecraft:bricks" },
    { Name: "minecraft:stone" },
  ]);
  assert.deepEqual([...data.blocks], [0x00020002, 3, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0x00010000]);

  const [tile] = data.tile_entities;
  assert.equal(data.tile_entities.length, 1);
  assert.deepEqual(tile, {
    id: "create:copycat", x: new Int16(2), y: new Int16(2), z: new Int16(2),
    Material: { Name: "minecraft:spruce_log", Properties: { axis: "z" } },
    ExampleShort: new Int16(-123), ExampleLong: 9007199254740993n, ExampleArray: new Int32Array([-1, 2]),
  });
  assert.ok(warnings.some((warning) => warning.includes("22 个空格")));
  assert.ok(warnings.some((warning) => warning.includes("源蓝图偏移")));
  assert.ok(warnings.some((warning) => warning.includes("create")));
});

test("Structurize exports a large sparse box with bounded dense storage", async () => {
  const document = createSchematic({ width: 100, height: 100, length: 100 });
  const { bytes } = await encodeStructurize(document, [{ x: 99, y: 99, z: 99, state: "minecraft:stone" }], {});
  const { data } = await read(bytes, { endian: "big", compression: "gzip", rootName: "" });
  assert.equal(data.blocks.length, 500_000);
  assert.equal(data.blocks[499_998], 0);
  assert.equal(data.blocks[499_999], 1);
});

test("Structurize rejects signed-short overflow and newer game data", async () => {
  await assert.rejects(encodeStructurize(createSchematic({ width: 32768, height: 1, length: 1 }), [], {}), /各轴尺寸/);
  const document = createSchematic({ width: 1, height: 1, length: 1 });
  await assert.rejects(encodeStructurize({ ...document, dataVersion: 3953 }, [], {}), /3465/);

  const wide = createSchematic({ width: 16384, height: 1, length: 2 });
  const manyStates = Array.from({ length: 32767 }, (_, index) => ({
    x: index % 16384, y: 0, z: Math.floor(index / 16384), state: `example:block_${index}`,
  }));
  await assert.rejects(encodeStructurize(wide, manyStates, {}), /调色板/);
  const manyTiles = Array.from({ length: 32768 }, (_, index) => ({
    x: index % 16384, y: 0, z: Math.floor(index / 16384), state: "example:block",
    entity: new Uint8Array(),
  }));
  await assert.rejects(encodeStructurize(wide, manyTiles, {}), /方块实体/);
});

test("Structurize reports and preserves modded additions to the vanilla state catalog", async () => {
  const document = createSchematic({ width: 2, height: 1, length: 1 });
  const { bytes, warnings } = await encodeStructurize(document, [
    { x: 0, y: 0, z: 0, state: "minecraft:stone[mod_property=custom]" },
    { x: 1, y: 0, z: 0, state: "structurize:blocksubstitution" },
  ], {});
  const { data } = await read(bytes, { endian: "big", compression: "gzip", rootName: "" });
  assert.deepEqual(data.palette[1], { Name: "minecraft:stone", Properties: { mod_property: "custom" } });
  assert.equal(data.required_mods.length, 0);
  assert.ok(warnings.some((warning) => warning.includes("无法验证") && warning.includes("mod_property=custom")));
});

test("Structurize validates the aggregate typed block entity entry budget", async () => {
  const document = createSchematic({ width: 2, height: 1, length: 1 });
  const entity = await writeBlockEntity({
    Id: "example:example", Pos: new Int32Array(3), Data: { Entries: new Int32Array(125_000) },
  });
  await assert.rejects(encodeStructurize(document, [
    { x: 0, y: 0, z: 0, state: "example:example", entity },
    { x: 1, y: 0, z: 0, state: "example:example", entity },
  ], {}), /NBT 条目总数/);
});
