import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { documentMetadataOnly, readBlueprintFile, writeBlueprint } from "../../apps/studio/src/projectFiles.ts";
import { Int8, Int32, writeBlockEntity } from "../../packages/schematic/src/block-entity.ts";
import { decodeBlueprint } from "../../packages/schematic/src/exchange.ts";
import { createSchematic, decodeSchematic, encodeSchematic } from "../../packages/schematic/src/index.ts";

const workerGlobal = {};
globalThis.self = workerGlobal;
await import("../../apps/studio/src/projectFileWorker.ts");
delete globalThis.self;

function useFileWorker(t) {
  const requests = [];
  globalThis.self = workerGlobal;
  globalThis.Worker = class {
    postMessage(message, transfer) {
      const data = structuredClone(message, { transfer });
      requests.push(data);
      workerGlobal.postMessage = (reply, options) => this.onmessage({ data: structuredClone(reply, options) });
      void workerGlobal.onmessage({ data });
    }

    terminate() {}
  };
  t.after(() => {
    delete globalThis.Worker;
    delete globalThis.self;
    delete workerGlobal.postMessage;
  });
  return requests;
}

test("document metadata retains all fields and references except its block array", () => {
  const document = {
    ...createSchematic({ width: 1, height: 1, length: 1 }),
    title: "Regions",
    offset: [-5, 4, 0],
    warnings: ["source warning"],
    sourceSpongeVersion: 3,
    blocks: [{ x: 0, y: 0, z: 0, state: "minecraft:stone" }],
    regions: [{ name: "West", position: [-5, 4, 0], size: [1, 1, 1] }],
    parts: [],
    original: { Schematic: { Metadata: { Title: "source title" } } },
  };
  const metadata = documentMetadataOnly(document);
  assert.equal(document.blocks.length, 1);
  assert.deepEqual(metadata, { ...document, blocks: [] });
  for (const [key, value] of Object.entries(document)) {
    if (key !== "blocks") assert.equal(metadata[key], value);
  }
  assert.equal(documentMetadataOnly(metadata), metadata);
});

test("transports the edited blocks once and restores typed Sponge metadata from source bytes", async t => {
  const requests = useFileWorker(t);
  const entity = await writeBlockEntity({
    Id: "minecraft:chest", Pos: new Int32Array([0, 0, 0]),
    Data: { Lock: "保留", CustomByte: new Int8(-3) },
  });
  const chest = { x: 0, y: 0, z: 0, state: "minecraft:chest[facing=north,type=single,waterlogged=false]", entity };
  const stone = { x: 1, y: 0, z: 0, state: "minecraft:stone" };
  const original = {
    OuterExtension: new Int8(-7),
    Schematic: {
      Metadata: { Author: "Fixture", Typed: new Int8(2), Date: 1710000000000n },
      Biomes: { Palette: { "minecraft:plains": new Int32(0) }, Data: new Int8Array(2) },
      Entities: [{ Id: "minecraft:armor_stand", Pos: [0.5, 0.5, 0.5], Data: { Invisible: new Int8(1) } }],
      Blocks: { BlockExtension: "Fixture" },
    },
  };
  const bytes = await encodeSchematic({
    ...createSchematic({ width: 2, height: 1, length: 1 }),
    offset: [-9, 16, 4], original,
  }, [chest, stone]);
  const initial = await decodeSchematic(bytes);
  const { document, canonicalSource } = await readBlueprintFile("schem", bytes);
  assert.deepEqual(document.blocks, initial.blocks);
  assert.deepEqual(canonicalSource, bytes);
  assert.ok(bytes.byteLength);
  const blocks = [chest, { ...stone, state: "minecraft:bricks" }];
  const source = { format: "schem", bytes: canonicalSource };
  const { bytes: exported } = await writeBlueprint("schem", initial, blocks, {}, source);
  const task = requests.at(-1);
  assert.equal(Object.hasOwn(task.document, "blocks"), false);
  assert.equal(Object.hasOwn(task.document, "original"), false);
  assert.deepEqual(task.blocks, blocks);
  assert.deepEqual(source.bytes, bytes);
  const reopened = await decodeSchematic(exported);
  assert.deepEqual(reopened.blocks, blocks);
  assert.deepEqual(reopened.size, initial.size);
  assert.deepEqual(reopened.offset, initial.offset);
  assert.equal(reopened.dataVersion, initial.dataVersion);
  assert.deepEqual(reopened.original.OuterExtension, initial.original.OuterExtension);
  const expected = initial.original.Schematic;
  const actual = reopened.original.Schematic;
  for (const key of ["Metadata", "Biomes", "Entities"]) assert.deepEqual(actual[key], expected[key], key);
  assert.equal(actual.Blocks.BlockExtension, expected.Blocks.BlockExtension);
  assert.ok(actual.Metadata.Typed instanceof Int8);
  const crossFormat = await writeBlueprint("nbt", documentMetadataOnly(document), blocks, {}, source);
  assert.match(crossFormat.warnings.join("\n"), /普通实体/);
  assert.match(crossFormat.warnings.join("\n"), /群系数据/);
});

test("restores Litematica regions from source and exports edits in their signed regions", async t => {
  const requests = useFileWorker(t);
  const bytes = new Uint8Array(await readFile(new URL(
    "../../packages/schematic/test/fixtures/litemapy-multi-region.litematic", import.meta.url,
  )));
  const document = await decodeBlueprint("litematic", bytes);
  const blocks = document.blocks.map(block =>
    block.state === "minecraft:stone" ? { ...block, state: "minecraft:bricks" } : block);
  const restored = await writeBlueprint("litematic", { ...document, regions: undefined }, blocks, { title: "Edited regions" },
    { format: "litematic", bytes });
  const reopened = await decodeBlueprint("litematic", restored.bytes);
  assert.equal(reopened.title, "Edited regions");
  assert.deepEqual(reopened.regions, document.regions);
  assert.deepEqual(reopened.offset, document.offset);
  assert.deepEqual(reopened.blocks, blocks);
  const withoutSource = await writeBlueprint("litematic", documentMetadataOnly(document), blocks, {});
  assert.deepEqual((await decodeBlueprint("litematic", withoutSource.bytes)).regions, document.regions);
  assert.deepEqual(requests.at(-1).document.regions, document.regions);
});

test("expanded Litematica exports merge signed source regions with a warning and preserve occupied cells", async t => {
  useFileWorker(t);
  const bytes = new Uint8Array(await readFile(new URL(
    "../../packages/schematic/test/fixtures/litemapy-multi-region.litematic", import.meta.url,
  )));
  const document = await decodeBlueprint("litematic", bytes);
  const size = { ...document.size, width: document.size.width + 4 };
  const blocks = [...document.blocks, { x: size.width - 1, y: 1, z: 1, state: "minecraft:bricks" }];
  const { bytes: exported, warnings } = await writeBlueprint("litematic", { ...documentMetadataOnly(document), size },
    blocks, { title: "Expanded regions" }, { format: "litematic", bytes });
  const result = await decodeBlueprint("litematic", exported);
  assert.deepEqual(result.size, size);
  assert.deepEqual(result.offset, document.offset);
  assert.deepEqual(result.regions, [{ name: "Expanded regions", position: document.offset, size: [size.width, size.height, size.length] }]);
  const cells = rows => new Map(rows.map(block => [`${block.x},${block.y},${block.z}`, block]));
  assert.deepEqual(cells(result.blocks), cells(blocks));
  assert.match(warnings.join("\n"), /合并区域.*包围盒已变化/);
});
