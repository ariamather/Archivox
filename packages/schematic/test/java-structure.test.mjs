import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Float32, Int8, Int16, Int32, read, TAG, TAG_TYPE, write } from "nbtify";
import { createSchematic, decodeBlueprint, encodeBlueprint } from "../src/index.ts";

const javaNbt = { endian: "big", rootName: "" };
const values = (list) => list.map((tag) => tag.valueOf());

async function structureTag(bytes) {
  assert.deepEqual([...bytes.subarray(0, 2)], [0x1f, 0x8b]);
  return (await read(bytes, { ...javaNbt, compression: "gzip" })).data;
}

test("Java structure exports the current local snapshot with typed Create and Copycats+ data", async () => {
  const emptyIntList = Object.assign([], { [TAG_TYPE]: TAG.INT });
  const document = {
    ...createSchematic({ width: 6, height: 3, length: 4 }),
    offset: [-9, 16, 42],
    blocks: [{ x: 1, y: 1, z: 1, state: "minecraft:stone" }],
    original: { Schematic: { Biomes: {}, Entities: [{ Id: "minecraft:armor_stand" }] } },
  };
  const panelNbt = {
    Material: { Name: "minecraft:spruce_log", Properties: { axis: "z" } },
    ConsumedItem: { id: "minecraft:spruce_log", Count: new Int8(1) },
    Short: new Int16(-103),
    Float: new Float32(0.3),
    LargeSeed: 9007199254740993n,
    ByteArray: new Int8Array([-128, 0, 127]),
    IntArray: new Int32Array([-2147483648, 12, 2147483647]),
    LongArray: new BigInt64Array([-9007199254740993n, 9223372036854775807n]),
    Empty: emptyIntList,
    Label: "伪装板雪\0😀",
  };
  const panel = {
    x: 5, y: 2, z: 0, state: "create:copycat_panel[waterlogged=false,facing=east]",
    entity: await write({ Id: "create:copycat", Pos: new Int32Array([1, 1, 1]), Data: panelNbt }, javaNbt),
  };
  const { data: { Data: savedPanelNbt } } = await read(panel.entity, javaNbt);
  const copycat = {
    x: 2, y: 0, z: 3, state: "copycats:copycat_byte[bottom_northwest=true,top_southeast=true,waterlogged=false]",
    entity: await write({
      Id: "copycats:copycat", Pos: new Int32Array([2, 0, 3]), Data: {
        Materials: {
          bottom_northwest: { Material: { Name: "minecraft:oak_log", Properties: { axis: "x" } } },
          top_southeast: { Material: { Name: "minecraft:birch_log", Properties: { axis: "z" } } },
        },
      },
    }, javaNbt),
  };
  const samePanelState = { x: 4, y: 2, z: 0, state: "create:copycat_panel[facing=east,waterlogged=false]" };
  const { bytes, warnings } = await encodeBlueprint("nbt", document, [panel, copycat, samePanelState]);
  const tag = await structureTag(bytes);

  assert.ok(tag.DataVersion instanceof Int32);
  assert.equal(tag.DataVersion.valueOf(), 3465);
  assert.equal(tag.size[TAG_TYPE], TAG.INT);
  assert.deepEqual(values(tag.size), [6, 3, 4]);
  assert.equal(tag.palette[TAG_TYPE], TAG.COMPOUND);
  assert.equal(tag.blocks[TAG_TYPE], TAG.COMPOUND);
  assert.equal(tag.entities[TAG_TYPE], TAG.COMPOUND);
  assert.equal(tag.entities.length, 0);
  assert.deepEqual(tag.blocks.map(({ pos }) => values(pos)), [[2, 0, 3], [4, 2, 0], [5, 2, 0]]);
  assert.equal(tag.blocks[2].pos[TAG_TYPE], TAG.INT);
  assert.deepEqual(values(tag.blocks.map(({ state }) => state)), [0, 1, 1]);
  assert.deepEqual(tag.palette[1], { Name: "create:copycat_panel", Properties: { facing: "east", waterlogged: "false" } });
  assert.deepEqual(tag.blocks[2].nbt, { ...savedPanelNbt, id: "create:copycat" });
  assert.equal(tag.blocks[2].nbt.Empty[TAG_TYPE], TAG.INT);
  assert.equal(tag.blocks[2].nbt.Float.valueOf(), Math.fround(0.3));
  assert.equal(tag.blocks[0].nbt.Materials.top_southeast.Material.Properties.axis, "z");
  assert.ok(warnings.some((warning) => warning.includes("copycats") && warning.includes("create")));
  assert.ok(warnings.some((warning) => warning.includes("源偏移")));
  assert.ok(warnings.some((warning) => warning.includes("1 个普通实体")));
  assert.ok(warnings.some((warning) => warning.includes("群系")));

  const reopened = await decodeBlueprint("nbt", bytes);
  assert.deepEqual(reopened.offset, [0, 0, 0]);
  assert.deepEqual(reopened.size, document.size);
  assert.deepEqual(reopened.blocks.map(({ state }) => state), [copycat.state, samePanelState.state, samePanelState.state]);
  const { data } = await read(reopened.blocks[2].entity, javaNbt);
  assert.deepEqual(data.Pos, new Int32Array([5, 2, 0]));
  assert.deepEqual(data.Data, savedPanelNbt);
  assert.equal(data.Data.Empty[TAG_TYPE], TAG.INT);
});

test("Java structures omit blank cells by default and keep structure-void cells skipped when clearing", async () => {
  const document = createSchematic({ width: 6, height: 1, length: 1 });
  const blocks = [
    { x: 0, y: 0, z: 0, state: "minecraft:air" },
    { x: 2, y: 0, z: 0, state: "minecraft:structure_void" },
    { x: 3, y: 0, z: 0, state: "minecraft:cave_air" },
    { x: 4, y: 0, z: 0, state: "minecraft:void_air" },
    { x: 5, y: 0, z: 0, state: "minecraft:stone" },
  ];
  const statesByPosition = ({ blocks, palette }) => blocks.map(({ pos, state }) => [pos[0].valueOf(), palette[state.valueOf()].Name]);
  const sparse = await encodeBlueprint("nbt", document, blocks);
  const placed = [[3, "minecraft:cave_air"], [4, "minecraft:void_air"], [5, "minecraft:stone"]];
  assert.deepEqual(statesByPosition(await structureTag(sparse.bytes)), placed);
  const clear = await encodeBlueprint("nbt", document, blocks, { clearBeforePlace: true });
  assert.deepEqual(statesByPosition(await structureTag(clear.bytes)), [[0, "minecraft:air"], [1, "minecraft:air"], ...placed]);
  assert.ok(clear.warnings.some((warning) => warning.includes("1 个结构空位")));
  assert.ok(clear.warnings.some((warning) => warning.includes("Create 创造模式")));

  const empty = await encodeBlueprint("nbt", document, []);
  const { palette, blocks: emptyBlocks } = await structureTag(empty.bytes);
  assert.equal(palette.length, 0);
  assert.equal(emptyBlocks.length, 0);
  assert.ok(empty.warnings.some((warning) => warning.includes("没有可放置的方块")));
});

test("Java structure reports version and vanilla size constraints without dropping source states", async () => {
  const size = { width: 60, height: 3, length: 2 };
  const blocks = [{ x: 59, y: 2, z: 1, state: "minecraft:pale_oak_planks" }];
  const later = await encodeBlueprint("nbt", createSchematic(size, 4189), blocks);
  const tag = await structureTag(later.bytes);
  assert.equal(tag.DataVersion.valueOf(), 4189);
  assert.deepEqual(values(tag.size), [60, 3, 2]);
  assert.deepEqual(values(tag.blocks[0].pos), [59, 2, 1]);
  assert.equal(tag.palette[0].Name, "minecraft:pale_oak_planks");
  assert.ok(later.warnings.some((warning) => warning.includes("48 格")));
  assert.ok(later.warnings.some((warning) => warning.includes("4189") && warning.includes("1.20.1")));
  assert.ok(later.warnings.some((warning) => warning.includes("pale_oak_planks")));

  const older = await encodeBlueprint("nbt", createSchematic(size, 3105), blocks);
  assert.equal((await structureTag(older.bytes)).DataVersion.valueOf(), 3105);
  assert.ok(older.warnings.some((warning) => warning.includes("3105") && warning.includes("Create")));
  const unknown = await encodeBlueprint("nbt", createSchematic(size, -1), blocks);
  assert.equal((await structureTag(unknown.bytes)).DataVersion.valueOf(), 3465);
  assert.ok(unknown.warnings.some((warning) => warning.includes("版本未知")));
});

test("Java structure validates bounds and warns when crossing Create's adjustable upload limit", async () => {
  const size = { width: 56, height: 56, length: 56 };
  const document = createSchematic(size);
  const stone = { x: 1, y: 1, z: 1, state: "minecraft:stone" };
  await assert.rejects(encodeBlueprint("nbt", document, [], { clearBeforePlace: true }), /NBT 条目/);
  await assert.rejects(encodeBlueprint("nbt", document, [stone, stone]), /重复/);
  await assert.rejects(encodeBlueprint("nbt", document, [{ ...stone, x: size.width }]), /超出建筑范围/);
  await assert.rejects(encodeBlueprint("nbt", document, [{ ...stone, state: "minecraft:structure_void", entity: new Uint8Array() }]), /不能包含方块实体/);

  const payload = createHash("shake256", { outputLength: 260_000 }).update("Create upload limit").digest();
  const entity = await write({ Id: "create:copycat", Pos: new Int32Array([1, 1, 1]), Data: { payload } }, javaNbt);
  const large = await encodeBlueprint("nbt", document, [{ ...stone, state: "create:copycat_panel", entity }]);
  assert.ok(large.bytes.byteLength > 256_000);
  assert.ok(large.warnings.some((warning) => warning.includes("256 KB")));
  assert.equal((await structureTag(large.bytes)).blocks[0].nbt.payload.length, payload.length);
});

test("Java structure budgets the aggregate uncompressed block entity data", async () => {
  const document = createSchematic({ width: 2, height: 1, length: 1 });
  const entity = await write({
    Id: "test:block", Pos: new Int32Array(3), Data: { Payload: new Int8Array(17 * 1024 * 1024) },
  }, { ...javaNbt, compression: "gzip" });
  const block = { x: 0, y: 0, z: 0, state: "test:block", entity };
  await assert.rejects(encodeBlueprint("nbt", document, [block, { ...block, x: 1 }]), /Uncompressed schematic NBT exceeds the 32 MiB/);
});
