import assert from "node:assert/strict";
import { test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { Float32, Int8, Int16, Int32, read, TAG, TAG_TYPE, write } from "nbtify";
import { SceneHistory } from "../../core/src/index.ts";
import { createSchematic, decodeSchematic, encodeSchematic, MAX_SCHEMATIC_FILE_BYTES } from "../src/index.ts";

const stairs = "minecraft:oak_stairs[shape=inner_left,half=top,waterlogged=true,facing=east]";
const copycat = "copycats:copycat_step[facing=east,half=top,waterlogged=false]";

function schematicFixture() {
  const emptyIntList = [];
  emptyIntList[TAG_TYPE] = TAG.INT;
  const copycatEntity = {
    Id: "copycats:copycat_step",
    Pos: new Int32Array([1, 0, 1]),
    Data: {
      components: [{
        Material: { Name: stairs, Payload: "😀\u0000雪" },
        Seed: 9223372036854775777n,
        Short: new Int16(-103),
        Float: new Float32(0.3),
        Byte: new Int8(-74),
        Bits: new Int8Array([-128, 0, 127]),
        Coordinates: new Int32Array([-2147483648, 0, 2147483647]),
        Seeds: new BigInt64Array([9223372036854775807n, -9007199254740993n]),
        Empty: emptyIntList,
      }],
    },
  };
  const size = { width: 3, height: 2, length: 2 };
  const schematic = {
    Version: new Int32(3),
    DataVersion: new Int32(3700),
    Width: new Int16(size.width),
    Height: new Int16(size.height),
    Length: new Int16(size.length),
    Offset: new Int32Array([-9, 16, -40]),
    Metadata: { Name: "Copycat fixture", Date: 1710000000000n, RequiredMods: ["copycats"] },
    Extension: { ModData: new Float32(1.25) },
    Blocks: {
      Palette: { air: new Int32(0), [stairs]: new Int32(1), [copycat]: new Int32(128) },
      Data: new Uint8Array([1, 0, 0, 0, 0x80, 0x01, 0, 0, 0, 1, 0, 0, 0]),
      BlockEntities: [copycatEntity],
      BlockExtension: "retained",
    },
    Biomes: { Palette: { "minecraft:plains": new Int32(0) }, Data: new Int8Array(12) },
    Entities: [{ Id: "minecraft:armor_stand", Pos: [0.5, 0.5, 0.5], Data: { Invisible: new Int8(1) } }],
  };
  return { size, schematic };
}

async function fixtureBytes(schematic) {
  return gzipSync(await write({ Schematic: schematic }, { rootName: "", endian: "big" }));
}

async function parseExport(bytes) {
  assert.deepEqual([...bytes.subarray(0, 2)], [0x1f, 0x8b]);
  return (await read(gunzipSync(bytes), { rootName: "", endian: "big", compression: null })).data.Schematic;
}

test("opens a v3 schematic using local XZY coordinates and sparse air", async () => {
  const { size, schematic } = schematicFixture();
  const doc = await decodeSchematic(await fixtureBytes(schematic));
  assert.deepEqual(doc.size, size);
  assert.deepEqual(doc.offset, [-9, 16, -40]);
  assert.equal(doc.dataVersion, 3700);
  assert.deepEqual(doc.blocks.map(({ entity, ...block }) => block), [
    { x: 0, y: 0, z: 0, state: stairs },
    { x: 1, y: 0, z: 1, state: copycat },
    { x: 2, y: 1, z: 0, state: stairs },
  ]);
  assert.match(doc.warnings.join(" "), /copycats.*Biome.*Non-block/);
});

test("a neighboring edit and history reload preserve the untouched block entity's NBT tags", async () => {
  const { schematic } = schematicFixture();
  const bytes = await fixtureBytes(schematic);
  const doc = await decodeSchematic(bytes);
  const scene = new SceneHistory(doc.blocks);
  scene.apply([{ x: 2, y: 0, z: 1, state: "minecraft:deepslate" }]);
  const reopenedScene = SceneHistory.fromSnapshot(JSON.parse(JSON.stringify(scene.exportSnapshot())));
  const output = await encodeSchematic(doc, reopenedScene.blocks());
  const exported = await parseExport(output);
  const original = await parseExport(bytes);
  const entity = exported.Blocks.BlockEntities[0];

  assert.deepEqual(exported.Blocks.BlockEntities, original.Blocks.BlockEntities);
  assert.equal(entity.Data.components[0].Seed, 9223372036854775777n);
  assert.ok(entity.Data.components[0].Short instanceof Int16);
  assert.ok(entity.Data.components[0].Float instanceof Float32);
  assert.ok(entity.Data.components[0].Byte instanceof Int8);
  assert.ok(entity.Data.components[0].Bits instanceof Int8Array);
  assert.ok(entity.Data.components[0].Coordinates instanceof Int32Array);
  assert.ok(entity.Data.components[0].Seeds instanceof BigInt64Array);
  assert.equal(entity.Data.components[0].Empty[TAG_TYPE], TAG.INT);

  for (const key of ["DataVersion", "Width", "Height", "Length", "Offset", "Metadata", "Biomes", "Entities", "Extension"]) {
    assert.deepEqual(exported[key], original[key], key);
  }
  assert.equal(exported.Blocks.BlockExtension, original.Blocks.BlockExtension);
  assert.deepEqual((await decodeSchematic(output)).blocks, [
    { x: 0, y: 0, z: 0, state: stairs },
    { x: 1, y: 0, z: 1, state: copycat, entity: doc.blocks[1].entity },
    { x: 2, y: 0, z: 1, state: "minecraft:deepslate" },
    { x: 2, y: 1, z: 0, state: stairs },
  ]);
});

test("block entity location follows its block and removed entities are dropped", async () => {
  const { schematic } = schematicFixture();
  const doc = await decodeSchematic(await fixtureBytes(schematic));
  const moved = doc.blocks.map((block) => block.entity ? { ...block, y: 1 } : block);
  const output = await encodeSchematic(doc, moved);
  const { Blocks } = await parseExport(output);
  assert.deepEqual([...Blocks.BlockEntities[0].Pos], [1, 1, 1]);

  const removed = await encodeSchematic(doc, moved.filter((block) => !block.entity));
  const exported = await parseExport(removed);
  assert.deepEqual(exported.Blocks.BlockEntities, []);
  assert.equal(exported.Blocks.BlockEntities[TAG_TYPE], TAG.COMPOUND);
});

test("creates a standard v3 file and encodes multi-byte palette IDs", async () => {
  const doc = createSchematic({ width: 256, height: 1, length: 1 });
  const blocks = Array.from({ length: 140 }, (_, x) => ({ x, y: 0, z: 0, state: `mod:block_${x}` }));
  const bytes = await encodeSchematic(doc, blocks);
  const { Blocks, DataVersion, Offset, Version } = await parseExport(bytes);
  assert.equal(Version.valueOf(), 3);
  assert.equal(DataVersion.valueOf(), 3465);
  assert.deepEqual([...Offset], [0, 0, 0]);
  assert.deepEqual([...Blocks.Data.subarray(126, 131)], [127, -128, 1, -127, 1]);
  assert.equal(Blocks.Data.length, 269);
  assert.deepEqual((await decodeSchematic(bytes)).blocks, blocks);
});

test("handles unsigned dimensions and distinguishes cave air from omitted air", async () => {
  const size = { width: 65535, height: 1, length: 1 };
  const doc = createSchematic(size, 3953);
  const blocks = [{ x: 65534, y: 0, z: 0, state: "minecraft:cave_air" }];
  const bytes = await encodeSchematic(doc, blocks);
  assert.equal((await parseExport(bytes)).Width.valueOf(), -1);
  assert.deepEqual((await decodeSchematic(bytes)).size, size);
  assert.deepEqual((await decodeSchematic(bytes)).blocks, blocks);
});

test("carries valid biome-only schematics through and allows adding block data", async () => {
  const { schematic } = schematicFixture();
  delete schematic.Blocks;
  delete schematic.Offset;
  const doc = await decodeSchematic(await fixtureBytes(schematic));
  assert.deepEqual(doc.offset, [0, 0, 0]);
  assert.deepEqual(doc.blocks, []);
  const output = await parseExport(await encodeSchematic(doc, []));
  assert.equal(output.Blocks, undefined);
  assert.equal(output.Offset, undefined);

  const blocks = [{ x: 1, y: 0, z: 0, state: "minecraft:stone" }];
  assert.deepEqual((await decodeSchematic(await encodeSchematic(doc, blocks))).blocks, blocks);
});

test("Sponge growth preserves biome coordinates and fills each new axis with the source origin biome", async () => {
  const { schematic, size } = schematicFixture();
  const rows = [[128, 9, 9], [9, 128, 9], [9, 9, 128], [128, 128, 9]];
  const encodeCells = cells => Int8Array.from(cells.flatMap(id => id === 128 ? [-128, 1] : [id]));
  schematic.Biomes = { Palette: { "minecraft:forest": new Int32(128), "minecraft:plains": new Int32(9) },
    Data: encodeCells(rows.flat()), Extension: new Int8(4) };
  const doc = await decodeSchematic(await fixtureBytes(schematic));
  for (const target of [
    { ...size, width: 5 }, { ...size, length: 3 }, { ...size, height: 4 }, { width: 5, length: 3, height: 4 },
  ]) {
    const expected = Array.from({ length: target.width * target.length * target.height }, (_, index) => {
      const x = index % target.width, y = Math.floor(index / (target.width * target.length));
      const z = Math.floor(index / target.width) % target.length;
      return x < size.width && y < size.height && z < size.length ? rows[y * size.length + z][x] : 128;
    });
    const output = await parseExport(await encodeSchematic({ ...doc, size: target }, doc.blocks));
    assert.deepEqual(output.Biomes, { ...schematic.Biomes, Data: encodeCells(expected) });
  }
  assert.deepEqual(doc.original.Schematic.Biomes, schematic.Biomes);
});

test("Sponge growth rejects malformed biome data instead of writing an invalid expanded grid", async () => {
  const { schematic, size } = schematicFixture();
  const data = schematic.Biomes.Data;
  for (const [patch, error] of [
    [{ Data: data.slice(1) }, /length is inconsistent/],
    [{ Data: Int8Array.of(...data, 0) }, /more entries/],
    [{ Data: Int8Array.of(...data.slice(1), -128) }, /ends before/],
    [{ Data: Int8Array.of(7, ...data.slice(1)) }, /missing palette index 7/],
    [{ Data: Int8Array.of(-128, -128, -128, -128, 8, ...data) }, /invalid palette VarInt/],
    [{ Palette: { ...schematic.Biomes.Palette, "minecraft:forest": new Int32(0) } }, /duplicate biome palette index/],
  ]) {
    const doc = await decodeSchematic(await fixtureBytes({ ...schematic, Biomes: { ...schematic.Biomes, ...patch } }));
    await assert.rejects(encodeSchematic({ ...doc, size: { ...size, width: 4 } }, doc.blocks), error);
  }
});

test("preserves an unknown Minecraft data version and reports it", async () => {
  const { schematic } = schematicFixture();
  const doc = await decodeSchematic(await fixtureBytes({ ...schematic, DataVersion: new Int32(-1) }));
  assert.equal(doc.dataVersion, -1);
  assert.match(doc.warnings.join(" "), /unknown Minecraft data version/);
  const exported = await parseExport(await encodeSchematic(doc, doc.blocks));
  assert.equal(exported.DataVersion.valueOf(), -1);
});

test("rejects unsupported, truncated and inconsistent input", async () => {
  const { schematic } = schematicFixture();
  const bytes = await fixtureBytes(schematic);
  await assert.rejects(decodeSchematic(Uint8Array.of(0x0a, 0, 0, 0)), /gzip/);
  await assert.rejects(decodeSchematic(bytes.subarray(0, -3)), /Unable to read/);
  await assert.rejects(decodeSchematic(await fixtureBytes({ ...schematic, Version: new Int32(2) })), /version 2/);
  await assert.rejects(decodeSchematic(await fixtureBytes({ ...schematic, Width: new Int32(3) })), /NBT Short/);
  await assert.rejects(decodeSchematic(await fixtureBytes({ ...schematic, Offset: new Int32Array(2) })), /Offset/);
  const blocksWith = (tags) => ({ ...schematic, Blocks: { ...schematic.Blocks, ...tags } });
  const data = schematic.Blocks.Data;
  await assert.rejects(decodeSchematic(await fixtureBytes(blocksWith({ Data: data.subarray(0, -2) }))), /fewer entries/);
  await assert.rejects(decodeSchematic(await fixtureBytes(blocksWith({ Data: Uint8Array.of(...data, 0) }))), /more entries/);
  await assert.rejects(decodeSchematic(await fixtureBytes(blocksWith({ Data: Uint8Array.of(7, ...data) }))), /missing palette index 7/);
  const invalidVarInt = Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x08, ...data);
  await assert.rejects(decodeSchematic(await fixtureBytes(blocksWith({ Data: invalidVarInt }))), /invalid palette VarInt/);
  const duplicateEntities = [...schematic.Blocks.BlockEntities, ...schematic.Blocks.BlockEntities];
  await assert.rejects(decodeSchematic(await fixtureBytes(blocksWith({ BlockEntities: duplicateEntities }))), /Duplicate block entity/);
});

test("rejects invalid dimensions, out-of-region edits, duplicated blocks and bad entity data", async () => {
  assert.throws(() => createSchematic({ width: 0, height: 2, length: 2 }), /dimensions/);
  assert.throws(() => createSchematic({ width: 65535, height: 65535, length: 2 }), /cell limit/);
  const doc = createSchematic({ width: 2, height: 2, length: 2 });
  const block = { x: 1, y: 1, z: 1, state: "minecraft:stone" };
  await assert.rejects(encodeSchematic(doc, [{ ...block, x: 2 }]), /outside the schematic region/);
  await assert.rejects(encodeSchematic(doc, [{ ...block, y: -1 }]), /outside the schematic region/);
  await assert.rejects(encodeSchematic(doc, [block, block]), /Duplicate block/);
  await assert.rejects(encodeSchematic(doc, [{ ...block, state: "bad!state" }]), /Invalid block state/);
  const malformed = await write({ Id: "minecraft:chest" }, { rootName: "", endian: "big" });
  await assert.rejects(encodeSchematic(doc, [{ ...block, entity: malformed }]), /Block entity Pos/);
});

test("rejects the compound field that nbtify would lose while allowing the text in a value", async () => {
  const { schematic } = schematicFixture();
  const { Data } = schematic.Blocks.BlockEntities[0];
  Data.Label = "__proto__";
  const clean = await decodeSchematic(await fixtureBytes(schematic));
  const exported = await parseExport(await encodeSchematic(clean, clean.blocks));
  assert.equal(exported.Blocks.BlockEntities[0].Data.Label, "__proto__");

  Object.defineProperty(Data, "__proto__", { value: { Marker: "unknown mod field" }, enumerable: true });
  const bytes = await fixtureBytes(schematic);
  const libraryResult = await parseExport(bytes);
  assert.equal(Object.hasOwn(libraryResult.Blocks.BlockEntities[0].Data, "__proto__"), false);
  await assert.rejects(decodeSchematic(bytes), /field "__proto__" is unsupported/);

  const entity = await write(schematic.Blocks.BlockEntities[0], { rootName: "", endian: "big" });
  const blocks = clean.blocks.map((block) => block.entity ? { ...block, entity } : block);
  await assert.rejects(encodeSchematic(clean, blocks), /field "__proto__" is unsupported/);
});

test("rejects duplicate compound fields and strings that would lose a leading U+FEFF", async () => {
  const { schematic } = schematicFixture();
  const ordinaryBytes = await fixtureBytes({ ...schematic, Metadata: { aaa: "one", bbb: "two" } });
  const raw = gunzipSync(ordinaryBytes);
  const keyOffset = raw.indexOf(Buffer.from([0x08, 0x00, 0x03, 0x62, 0x62, 0x62]));
  assert.ok(keyOffset > 0);
  raw.write("aaa", keyOffset + 3, "ascii");
  await assert.rejects(decodeSchematic(gzipSync(raw)), /Duplicate NBT compound field "aaa"/);

  const leadingBom = await fixtureBytes({ ...schematic, Metadata: { Name: "\uFEFFTest" } });
  assert.equal((await parseExport(leadingBom)).Metadata.Name, "Test");
  await assert.rejects(decodeSchematic(leadingBom), /starting with U\+FEFF/);
});

test("rejects oversized compressed files and stops highly expanding gzip input", async () => {
  await assert.rejects(decodeSchematic(new Uint8Array(MAX_SCHEMATIC_FILE_BYTES + 1)), /file exceeds the 32 MiB/);
  const excessiveInflation = gzipSync(Buffer.alloc(MAX_SCHEMATIC_FILE_BYTES + 1));
  assert.ok(excessiveInflation.byteLength < 100_000);
  await assert.rejects(decodeSchematic(excessiveInflation), /Uncompressed schematic NBT exceeds the 32 MiB/);
});

test("applies the scene capacity before allocating blocks and accepts an in-limit sparse scene", async () => {
  const { schematic } = schematicFixture();
  const oversized = { ...schematic, Width: new Int16(101), Height: new Int16(100), Length: new Int16(100) };
  await assert.rejects(decodeSchematic(await fixtureBytes(oversized)), /1,000,000 cell limit/);

  const size = { width: 100, height: 100, length: 100 };
  const document = createSchematic(size);
  const blocks = [{ x: 99, y: 99, z: 99, state: "minecraft:stone" }];
  const imported = await decodeSchematic(await encodeSchematic(document, blocks));
  assert.deepEqual(imported.size, size);
  assert.deepEqual(imported.blocks, blocks);
});

test("rejects untrusted collection sizes and deeply nested compounds before library parsing", async () => {
  // Root compound, then an Int Array named x declaring 2,147,483,647 elements.
  const hugeArray = Uint8Array.of(0x0a, 0, 0, 0x0b, 0, 1, 0x78, 0x7f, 0xff, 0xff, 0xff, 0);
  await assert.rejects(decodeSchematic(gzipSync(hugeArray)), /250,000 entry limit/);

  const nested = Array.from({ length: 129 }).reduce((child) => ({ child }), {});
  const deep = await fixtureBytes(nested);
  await assert.rejects(decodeSchematic(deep), /nesting limit of 128/);
});
