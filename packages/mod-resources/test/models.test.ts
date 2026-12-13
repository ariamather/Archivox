import assert from "node:assert/strict";
import test from "node:test";
import { strToU8, zipSync } from "fflate";
import { readBlockResources } from "../src/index.ts";
import { blockPreviewGeometry, blockPreviewStatus } from "../src/models.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB2kAAAAASUVORK5CYII=", "base64");

function resourceArchive(blockstate: unknown, models: Record<string, unknown>) {
  const entries: Record<string, Uint8Array> = {
    "assets/example/blockstates/block.json": strToU8(JSON.stringify(blockstate)),
    "assets/example/textures/block/top.png": png,
    "assets/example/textures/block/side.png": png,
  };
  for (const [name, value] of Object.entries(models)) entries[`assets/example/models/block/${name}.json`] = strToU8(JSON.stringify(value));
  return readBlockResources(zipSync(entries))[0].preview;
}

function boxBounds(model: ReturnType<typeof blockPreviewGeometry>) {
  return model?.boxes.map(({ min, max }) => [min, max]);
}

function model(parent: string) {
  return { parent, textures: { top: "example:block/top", bottom: "#top", end: "#top", side: "example:block/side" } };
}

const axisVariants = (names = ["column", "column", "column"]) => ({ variants: {
  "axis=x": { model: `example:block/${names[0]}`, x: 90, y: 90 },
  "axis=y": { model: `example:block/${names[1]}` },
  "axis=z": { model: `example:block/${names[2]}`, x: 90 },
} });

test("rotates inherited column textures and retains exact authored property values", () => {
  const preview = resourceArchive(axisVariants(["horizontal", "column", "horizontal"]), {
    column: model("minecraft:block/cube_column"),
    horizontal: model("minecraft:block/cube_column_horizontal"),
  });
  const vertical = blockPreviewGeometry(preview, "example:block[axis=y]")!;
  const cap = vertical.boxes[0].faces[2]?.texture;
  assert.ok(cap);
  for (const [axis, expected] of [
    ["x", [true, true, false, false, false, false]],
    ["y", [false, false, true, true, false, false]],
    ["z", [false, false, false, false, true, true]],
  ] as const) {
    const state = `example:block[axis=${axis},unknown=a+b%26]`;
    assert.equal(blockPreviewStatus(preview, state), "model");
    const resolved = blockPreviewGeometry(preview, state)!;
    assert.deepEqual(resolved.boxes[0].faces.map((face) => face?.texture === cap), expected);
  }
  assert.equal(blockPreviewStatus(preview, "example:block[axis=%79]"), "placeholder");
  assert.equal(blockPreviewStatus(preview, "example:block[axis=x,axis=y]"), "placeholder");
});

test("rotates a cuboid with imported dimensions around the block center", () => {
  const preview = resourceArchive(axisVariants(), { column: {
    ...model("block/block"),
    elements: [{ from: [6, 0, 6], to: [10, 16, 10], faces: { east: { texture: "#side", uv: [6, 0, 10, 16] } } }],
  } });
  for (const [axis, min, max] of [
    ["x", [0, 0.375, 0.375], [1, 0.625, 0.625]],
    ["y", [0.375, 0, 0.375], [0.625, 1, 0.625]],
    ["z", [0.375, 0.375, 0], [0.625, 0.625, 1]],
  ] as const) {
    const state = `example:block[axis=${axis}]`;
    assert.equal(blockPreviewStatus(preview, state), "model");
    assert.deepEqual(boxBounds(blockPreviewGeometry(preview, state)), [[min, max]]);
  }
});

test("resolves the variant's straight, inner and outer geometry using its quarter turns", () => {
  const preview = resourceArchive({ variants: {
    "facing=east,half=bottom,shape=straight": { model: "example:block/stairs" },
    "facing=north,half=bottom,shape=inner_left": { model: "example:block/inner", y: 180, uvlock: true },
    "facing=west,half=top,shape=outer_right": { model: "example:block/outer", x: 180, y: 270, uvlock: true },
  } }, {
    stairs: model("minecraft:block/stairs"),
    inner: model("minecraft:block/inner_stairs"),
    outer: model("minecraft:block/outer_stairs"),
  });
  const straight = blockPreviewGeometry(preview, "example:block[shape=straight,half=bottom,facing=east]");
  const inner = blockPreviewGeometry(preview, "example:block[facing=north,shape=inner_left,half=bottom]");
  const outer = blockPreviewGeometry(preview, "example:block[half=top,facing=west,shape=outer_right]");
  assert.deepEqual(boxBounds(straight), [[[0, 0, 0], [1, 0.5, 1]], [[0.5, 0.5, 0], [1, 1, 1]]]);
  assert.deepEqual(boxBounds(inner), [[[0, 0, 0], [1, 0.5, 1]], [[0, 0.5, 0], [0.5, 1, 1]], [[0.5, 0.5, 0], [1, 1, 0.5]]]);
  assert.deepEqual(boxBounds(outer), [[[0, 0.5, 0], [1, 1, 1]], [[0, 0, 0], [0.5, 0.5, 0.5]]]);
});

test("reports missing textures separately and preserves unsupported model references", () => {
  const preview = resourceArchive(axisVariants(["loader", "missing", "geometry"]), {
    loader: { loader: "forge:obj" },
    geometry: { parent: "block/cube_all", textures: { all: "missing:block/unknown" } },
  });
  assert.deepEqual(preview?.variants.map(({ modelId }) => modelId), ["example:block/loader", "example:block/missing", "example:block/geometry"]);
  assert.equal(blockPreviewStatus(preview, "example:block[axis=x]"), "placeholder");
  assert.equal(blockPreviewStatus(preview, "example:block[axis=y]"), "placeholder");
  assert.equal(blockPreviewStatus(preview, "example:block[axis=z]"), "geometry");
  assert.equal(blockPreviewGeometry(preview, "example:block[axis=x]"), undefined);
  assert.equal(blockPreviewGeometry(preview, "example:block[axis=z]")?.boxes.length, 1);
});

test("bakes an element about its own origin before the blockstate rotation", () => {
  const preview = resourceArchive({ variants: { "": { model: "example:block/tilted", x: 90, y: 90 } } }, {
    tilted: { ...model("block/block"), elements: [{
      from: [3, 4, 5], to: [7, 8, 9],
      rotation: { axis: "z", origin: [3, 4, 5], angle: 45, rescale: true }, shade: false,
      faces: { north: { uv: [18, 14, -2, 14], rotation: 90, texture: "#side", cullface: "east", tintindex: 4 } },
    }] },
  });
  assert.equal(blockPreviewStatus(preview, "example:block"), "model");
  const box = blockPreviewGeometry(preview, "example:block")!.boxes[0];
  assert.deepEqual(box.min.map(n => Math.round(n * 16)), [4, 5, -1]);
  assert.deepEqual(box.max.map(n => Math.round(n * 16)), [12, 9, 7]);
  const face = box.faces[3]!;
  assert.deepEqual(face.vertices.map(vertex => vertex.map(n => Math.round(n * 16))), [[4, 5, 3], [8, 5, -1], [12, 5, 3], [8, 5, 7]]);
  assert.deepEqual(face.vertices.map(vertex => face.uv(vertex).map(n => Math.round(n * 16))), [[0,14], [16,14], [16,14], [0,14]]);
  assert.equal(face.direction, 3);
  assert.equal(face.cullDirection, 4);
  assert.equal(face.shade, false);
  assert.equal(face.tinted, undefined);
  assert.deepEqual(face.texture, new Uint8Array(png));
});

test("retains inward faces, two-sided planes, and flipped or collapsed UVs", () => {
  const preview = resourceArchive({ variants: { "": { model: "example:block/shade" } } }, {
    shade: { ...model("block/block"), elements: [
      { from: [12, 2, 4], to: [4, 7, 10], faces: { north: { texture: "#side", uv: [12, 6, 4, 6] } } },
      { from: [4, 2, 10], to: [12, 7, 10], faces: { east: { texture: "#side" }, north: { texture: "#side" }, south: { texture: "#side" } } },
    ] },
  });
  assert.equal(blockPreviewStatus(preview, "example:block"), "model");
  const [shade, plane] = blockPreviewGeometry(preview, "example:block")!.boxes;
  const inside = shade.faces[5]!;
  assert.equal(inside.direction, 4);
  assert.deepEqual(inside.vertices.map(vertex => inside.uv(vertex)), [[0.25, 0.375], [0.25, 0.375], [0.75, 0.375], [0.75, 0.375]]);
  assert.equal(plane.min[2], plane.max[2]);
  assert.deepEqual(plane.faces.flatMap(face => face ? [face.direction] : []), [4, 5]);
});

const restingSprite = "newmod:block/fixture";
const baseElement = { from: [3, 0, 3], to: [13, 2, 13], faces: { south: { texture: restingSprite } } };
const tiltedElement = { from: [5, 2, 5], to: [11, 6, 11],
  rotation: { axis: "z", origin: [8, 4, 8], angle: 22.5, rescale: true },
  faces: { south: { texture: restingSprite, uv: [1, 2, 8, 6], tintindex: 2, cullface: "south" } }, shade: false };
const restingPart = { from: [7, 6, 7], to: [9, 8, 9], faces: { up: { texture: restingSprite } } };
const restingChoice = { model: "newmod:block/shared_fixture" };

function restingFixtures(items: { name: string; state: unknown; elements: unknown[] }[]) {
  const entries: Record<string, Uint8Array> = {
    "assets/newmod/models/block/shared_fixture.json": strToU8(JSON.stringify({ elements: [baseElement, tiltedElement] })),
    "assets/newmod/textures/block/fixture.png": png,
    "assets/newmod/textures/block/unrelated.png": png,
  };
  for (const { name, state, elements } of items) {
    entries[`assets/newmod/blockstates/${name}.json`] = strToU8(JSON.stringify(state));
    entries[`assets/newmod/models/item/${name}.json`] = strToU8(JSON.stringify({ elements }));
  }
  return new Map(readBlockResources(zipSync(entries)).map(({ id, preview }) => [id, blockPreviewGeometry(preview, id)]));
}

test("adds a matching authored resting pose to an unconditional block model in any namespace", () => {
  const state = { variants: { "": restingChoice } };
  const fixtures = restingFixtures([
    { name: "signal", state, elements: [restingPart, tiltedElement, baseElement] },
    { name: "unadorned_fixture", state, elements: [baseElement, tiltedElement] },
  ]);
  const { boxes } = fixtures.get("newmod:signal")!;
  assert.equal(boxes.length, 3);
  assert.equal(boxes[0].min[1], 0);
  assert.equal(boxes[1].complex, true);
  assert.deepEqual(boxes[2].min, [7 / 16, 6 / 16, 7 / 16]);
  assert.equal(fixtures.get("newmod:unadorned_fixture")!.boxes.length, 2);
});

test("does not extend a block with an unrelated same-named item mesh", () => {
  const state = { variants: { "": restingChoice } };
  const south = tiltedElement.faces.south;
  for (const incompatible of [
    { ...tiltedElement, rotation: { ...tiltedElement.rotation, origin: [8, 5, 8] } },
    { ...tiltedElement, faces: { south: { ...south, uv: [1, 3, 8, 6] } } },
    { ...tiltedElement, faces: { south: { ...south, texture: "newmod:block/unrelated" } } },
    { ...tiltedElement, faces: { south: { ...south, cullface: "up" } } },
    { ...tiltedElement, faces: { south: { ...south, tintindex: 3 } } },
    baseElement,
  ]) {
    const fixtures = restingFixtures([{ name: "fixture", state, elements: [baseElement, incompatible, restingPart] }]);
    assert.equal(fixtures.get("newmod:fixture")!.boxes.length, 2);
  }
});

test("holds item models to the same element limit as block models", () => {
  const fixtures = restingFixtures([{ name: "fixture", state: { variants: { "": restingChoice } },
    elements: [baseElement, tiltedElement, ...Array(31).fill(restingPart)] }]);
  assert.equal(fixtures.get("newmod:fixture")!.boxes.length, 2);
});

test("leaves conditional, weighted, rotated, and multipart models as authored", () => {
  for (const state of [
    { variants: { "facing=north": restingChoice } },
    { variants: { "": [restingChoice, restingChoice] } },
    { variants: { "": { ...restingChoice, y: 90 } } },
    { multipart: [{ apply: restingChoice }] },
  ]) {
    const fixtures = restingFixtures([{ name: "fixture", state, elements: [baseElement, tiltedElement, restingPart] }]);
    assert.equal(fixtures.get("newmod:fixture")!.boxes.length, 2);
  }
});
