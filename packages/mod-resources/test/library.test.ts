import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { strToU8, zipSync, zlibSync } from "fflate";
import { readResourceLayer, resolveResourceLayers } from "../src/index.ts";
import { blockPreviewGeometry, blockPreviewStatus } from "../src/models.ts";
import { crc32, openResourceArchive } from "../src/archive.ts";

function solidPng(red: number, green: number, blue: number) {
  function chunk(type: string, payload: Uint8Array) {
    const bytes = Buffer.alloc(12 + payload.length);
    bytes.writeUInt32BE(payload.length, 0);
    bytes.write(type, 4, 4, "ascii");
    bytes.set(payload, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", Uint8Array.of(0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0)),
    chunk("IDAT", zlibSync(Uint8Array.of(0, red, green, blue, 255))), chunk("IEND", new Uint8Array())]);
}

const image = solidPng(85, 102, 119);
const json = (value: unknown) => strToU8(JSON.stringify(value));
const state = (model: string) => json({ variants: { "": { model } } });

test("a PNG-only source overrides a shared parent texture across namespaces and can be removed", async () => {
  const pngPath = "assets/minecraft/textures/block/white_concrete.png";
  const base = await readResourceLayer(zipSync({
    [pngPath]: image,
    "assets/minecraft/blockstates/white_concrete.json": state("minecraft:block/white_concrete"),
    "assets/minecraft/models/block/white_concrete.json": json({ parent: "block/cube_all", textures: { all: "block/white_concrete" } }),
  }));
  const mod = await readResourceLayer(zipSync({
    "assets/example/blockstates/panel.json": state("example:block/panel"),
    "assets/example/models/block/panel.json": json({ parent: "minecraft:block/white_concrete" }),
  }));
  const replacement = await readResourceLayer(zipSync({ [pngPath]: solidPng(51, 34, 17) }));
  for (const [layers, expected, tone] of [
    [[base, mod], base, "#556677"], [[base, mod, replacement], replacement, "#332211"], [[base, mod], base, "#556677"],
  ] as const) {
    const blocks = resolveResourceLayers(layers);
    assert.equal(blocks.length, 2);
    for (const block of blocks) {
      const faces = blockPreviewGeometry(block.preview, block.id)?.boxes[0].faces;
      assert.equal(faces?.length, 6);
      for (const face of faces!) assert.equal(face?.texture, expected.entries[pngPath]);
      if (block.id.startsWith("minecraft:")) assert.equal(block.agent, undefined);
      else {
        assert.equal(block.agent?.writable, true);
        assert.equal(block.agent?.tone, tone);
        assert.equal(block.agent?.topTone, tone);
        assert.ok(block.agent?.tags?.includes("full"));
      }
    }
  }
});

test("cached v2 layers revalidate states from retained JSON", async () => {
  const path = "assets/example/blockstates/old.json";
  const layer = await readResourceLayer(zipSync({ [path]: state("example:block/old") }));
  const cached = layer.blocks.get("example:old")!;
  delete cached.stateParserVersion;
  cached.blockstate = { variants: { "": { model: "../malformed" } } };
  const [block] = resolveResourceLayers([structuredClone(layer)]);
  assert.equal(block.states?.status, "unavailable");
  assert.equal(block.agent, undefined);
});

test("inherited particle textures measure particle-only models without supplying static geometry", async () => {
  const base = await readResourceLayer(zipSync({
    "assets/shared/models/block/particle.json": json({ textures: { particle: "#paint" } }),
    "assets/shared/textures/block/blue.png": solidPng(12, 34, 56),
    "assets/shared/textures/block/red.png": solidPng(120, 32, 11),
  }));
  const mod = await readResourceLayer(zipSync({
    "assets/example/blockstates/fluid.json": json({ variants: {
      "facing=north": { model: "example:block/blue" }, "facing=east": { model: "example:block/red" },
    } }),
    "assets/example/models/block/blue.json": json({ parent: "shared:block/particle", textures: { paint: "shared:block/blue" } }),
    "assets/example/models/block/red.json": json({ parent: "shared:block/particle", textures: { paint: "shared:block/red" } }),
    "assets/example/blockstates/panel.json": state("example:block/panel"),
    "assets/example/models/block/panel.json": json({ parent: "shared:block/particle", textures: { paint: "shared:block/red" },
      elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: { west: { texture: "shared:block/blue" } } }] }),
  }));
  const [fluid, panel] = resolveResourceLayers([base, mod]);
  assert.equal(blockPreviewStatus(fluid.preview, fluid.id), "placeholder");
  assert.equal(blockPreviewGeometry(fluid.preview, fluid.id), undefined);
  assert.deepEqual(fluid.agent?.defaults, { facing: "north" });
  for (const block of [fluid, panel]) {
    assert.equal(block.agent?.tone, "#0c2238");
    assert.equal(block.agent?.topTone, "#0c2238");
    assert.ok(!block.agent?.tags?.includes("full"));
  }
  assert.equal(blockPreviewStatus(panel.preview, panel.id), "model");
});

test("official default white concrete resolves to the exact six game texture faces", { skip: !process.env.VANILLA_JAR }, async () => {
  const bytes = await readFile(process.env.VANILLA_JAR!);
  const archive = openResourceArchive(bytes);
  const entry = [...archive.entries()].find(item => item.path === "assets/minecraft/textures/block/white_concrete.png")!;
  const png = archive.extract(entry)!;
  const base = await readResourceLayer(bytes);
  const blocks = resolveResourceLayers([base]);
  assert.equal(blocks.length, 1005);
  const white = blocks.find(b => b.id === "minecraft:white_concrete")!;
  for (const face of blockPreviewGeometry(white.preview, white.id)!.boxes[0].faces) assert.deepEqual(face?.texture, png);
  for (const id of ["stone", "oak_leaves", "stripped_bamboo_block", "gray_stained_glass_pane"]) {
    const block = blocks.find(b => b.id === "minecraft:" + id)!;
    const geometry = blockPreviewGeometry(block.preview, block.id);
    assert.ok(geometry?.boxes.some(box => box.faces.some(face => face?.texture)));
  }
  const pane = blocks.find(b => b.id === "minecraft:gray_stained_glass_pane")!;
  const disconnected = blockPreviewGeometry(pane.preview, pane.id + "[north=false,east=false,south=false,west=false]")!;
  const connected = blockPreviewGeometry(pane.preview, pane.id + "[north=true,east=false,south=false,west=false]")!;
  assert.notDeepEqual(connected.boxes.map(b => [b.min, b.max]), disconnected.boxes.map(b => [b.min, b.max]));
});
