import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startTestVite, viteFsUrl } from "../support/test-host.mjs";
import { writeVerifyMarker } from "../verify-marker.mjs";

const fixtures = process.env.MOD_FURNITURE_JAR_DIR;
assert.ok(fixtures, "Set MOD_FURNITURE_JAR_DIR to the directory with the release JARs");
const jars = ["vanilla.jar", "create.jar", "decorative_blocks-forge-1.20.1-4.1.3.jar", "another_furniture-forge-1.20.1-3.0.4.jar"];
const studio = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
const packages = viteFsUrl(new URL("../../packages/", import.meta.url));
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
const server = await startTestVite({ root: studio });
let browser;
try {
  const base = "http://127.0.0.1:" + server.httpServer.address().port;
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
  const page = await browser.newPage();
  await page.route(base + "/furniture-fixture.html", route => route.fulfill({ contentType: "text/html", body: "<title>Furniture mesh fixture</title>" }));
  await page.route(base + "/jar/*", async route => {
    const jar = route.request().url().split("/").at(-1);
    assert.ok(jars.includes(jar));
    await route.fulfill({ contentType: "application/java-archive", body: await readFile(join(fixtures, jar)) });
  });
  await page.goto(base + "/furniture-fixture.html");
  const result = await page.evaluate(async ({ packages, jars }) => {
    const { readResourceLayer, resolveResourceLayers } = await import(packages + "mod-resources/src/index.ts");
    const { blockPreviewGeometry, blockPreviewStatus, readBlockPreview } = await import(packages + "mod-resources/src/models.ts");
    const { normalizeFilterSpec } = await import(packages + "core/src/index.ts");
    const { renderStateToken } = await import(packages + "workflow-kernel/src/buildInspection.ts");
    const { arrayPageScene } = await import("/src/projectSceneProjection.ts");
    const { ChunkMeshBuilder } = await import("/src/chunkMeshBuilder.ts");
    const { BuildTextures } = await import("/src/buildTextures.ts");
    const { BuildRenderer } = await import("/src/buildRenderer.ts");
    const { renderWorkflowView } = await import("/src/workflowRender.ts");
    const layers = await Promise.all(jars.map(async jar => readResourceLayer(new Uint8Array(await (await fetch("/jar/" + jar)).arrayBuffer()))));
    const catalog = resolveResourceLayers(layers);
    const previews = new Map(catalog.map(block => [block.id, block.preview]));
    const filter = normalizeFilterSpec({ display: { showGround: false, showShadow: false, showGrid: false } });
    const size = { width: 12, height: 4, length: 5 };
    const states = [
      "another_furniture:service_bell",
      "decorative_blocks:oak_support[facing=east,horizontal=big,up=true,vertical=big,waterlogged=false]",
      "decorative_blocks:brazier[lit=true]",
      "decorative_blocks:brazier[lit=false]",
      "another_furniture:red_lamp[base=true,facing=up,lit=true]",
      "decorative_blocks:chandelier",
      "another_furniture:oak_chair[facing=south,tucked=false,variant=1]",
      "another_furniture:oak_chair[facing=east,tucked=true,variant=2]",
      "another_furniture:red_tall_stool",
      "decorative_blocks:lattice[facing=south,half=top,open=true]",
    ];
    const texturePixels = new Map();
    const textures = new BuildTextures();
    const pixelCanvas = document.createElement("canvas");
    pixelCanvas.width = pixelCanvas.height = 32;
    const pixels = pixelCanvas.getContext("2d", { willReadFrequently: true });
    const mesh = (blocks, models) => {
      const { query } = arrayPageScene(blocks);
      const builder = new ChunkMeshBuilder({ previews: models, resolveTileId: spec => textures.resolveLogicalTile(spec) });
      return builder.build({ handle: query, chunk: { px: 0, py: 0, pz: 0 }, filter, token: renderStateToken(query, filter), jobId: "furniture" });
    };
    const measurements = [];
    for (const state of states) {
      const id = state.split("[", 1)[0];
      const block = { x: 1, y: 1, z: 1, state };
      const { opaque, transparent } = mesh([block], previews);
      // Each fixture uses one transparency class, preserving its authored face order.
      const { positions, uvs, colors, indices, tileIds, vertexCount } = opaque.vertexCount ? opaque : transparent;
      if (opaque.vertexCount && transparent.vertexCount) throw new Error("Expected one transparency class for " + state);
      const { slots, slotSize, padding } = textures.atlasLayout;
      const spriteSize = slotSize - 2 * padding;
      await textures.logicalReady();
      const atlas = textures.atlasCanvas.getContext("2d");
      const model = blockPreviewGeometry(previews.get(id), state);
      const faces = model?.boxes.flatMap(box => box.faces.filter(Boolean)) ?? [];
      const tiles = new Set();
      let atlasMatches = true, verticesMatch = true, uvMatches = true, angledQuads = 0, unshadedQuads = 0;
      for (const [index, face] of faces.entries()) {
        const first = 4 * index;
        const points = Array.from({ length: 4 }, (_, i) => Array.from(positions.subarray(3 * (first + i), 3 * (first + i + 1))));
        const u = points[1].map((value, axis) => value - points[0][axis]);
        const v = points[3].map((value, axis) => value - points[0][axis]);
        const normal = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        angledQuads += Number(normal.filter(value => Math.abs(value) > 1e-8).length > 1);
        unshadedQuads += Number(face.shade === false && colors[3 * first] === 255);
        const tileId = tileIds[first];
        const { x: tileX, y: tileY } = slots[tileId];
        const pairs = face.vertices.map(vertex => face.uv(vertex));
        for (let corner = 0; corner < 4; corner++) {
          verticesMatch &&= points[corner].every((value, axis) => Math.abs(value - 1 - face.vertices[corner][axis]) < 1e-6);
          const [sourceU, sourceV] = uvs.subarray(2 * (first + corner), 2 * (first + corner + 1));
          uvMatches &&= Math.abs(sourceU - pairs[corner][0]) < 1e-5 && Math.abs(sourceV - pairs[corner][1]) < 1e-5;
        }
        if (tiles.has(tileId)) continue;
        tiles.add(tileId);
        if (!texturePixels.has(face.texture)) {
          const bitmap = await createImageBitmap(new Blob([face.texture], { type: "image/png" }));
          pixels.clearRect(0, 0, 32, 32);
          pixels.imageSmoothingEnabled = false;
          pixels.drawImage(bitmap, 0, 0, bitmap.width, bitmap.width, 0, 0, spriteSize, spriteSize);
          texturePixels.set(face.texture, pixels.getImageData(0, 0, spriteSize, spriteSize).data);
          bitmap.close();
        }
        const expected = texturePixels.get(face.texture);
        const actual = atlas.getImageData(tileX, tileY, spriteSize, spriteSize).data;
        atlasMatches &&= actual.every((value, i) => value === expected[i]);
      }
      measurements.push({ state, status: blockPreviewStatus(previews.get(id), state), elements: model?.boxes.length, vertices: vertexCount,
        triangles: indices.length / 3, angledQuads, unshadedQuads, textures: tiles.size, spriteSize, atlasMatches, verticesMatch, uvMatches });
    }
    const unknown = "create:blaze_burner";
    const runtime = blockPreviewStatus(previews.get(unknown), unknown);
    const testTexture = blockPreviewGeometry(previews.get("another_furniture:service_bell"), "another_furniture:service_bell").boxes[0].faces[0].texture;
    const culling = readBlockPreview({ variants: { "": { model: "fixture:block/cull", y: 90 } } }, {
      "assets/fixture/models/block/cull.json": new TextEncoder().encode(JSON.stringify({ elements: [{ from: [2, 2, 2], to: [14, 14, 14],
        rotation: { origin: [8, 8, 8], axis: "z", angle: 22.5 }, faces: { up: { texture: "fixture:block/metal", cullface: "east" } } }] })),
      "assets/fixture/textures/block/metal.png": testTexture,
    }, new Map());
    const fixture = { x: 1, y: 1, z: 1, state: "fixture:cull" };
    const cullCount = (x, y, z) => {
      const { opaque, transparent } = mesh([fixture, { x, y, z, state: "minecraft:stone" }], new Map([["fixture:cull", culling]]));
      return opaque.vertexCount + transparent.vertexCount;
    };
    const cull = [cullCount(1, 1, 2), cullCount(1, 2, 1), cullCount(2, 1, 1)];
    textures.dispose();

    pixels.fillStyle = "#fc21cd";
    pixels.fillRect(0, 0, 32, 32);
    const magenta = new Uint8Array(await (await new Promise(resolve => pixelCanvas.toBlob(resolve, "image/png"))).arrayBuffer());
    const overhang = readBlockPreview({ variants: { "": { model: "fixture:block/overhang" } } }, {
      "assets/fixture/models/block/overhang.json": new TextEncoder().encode(JSON.stringify({ elements: [{ from: [8, 4, 10], to: [24, 12, 12],
        rotation: { origin: [16, 8, 8], axis: "z", angle: 22.5 }, shade: false,
        faces: { south: { texture: "fixture:block/magenta", uv: [0, 0, 0, 0] } } }] })),
      "assets/fixture/textures/block/magenta.png": magenta,
    }, new Map());
    previews.set("fixture:overhang", overhang);
    const blocks = [...states, "fixture:overhang"].map((state, x) => ({ x, y: 1, z: 2, state }));
    const eye = { x: 6, y: 4, z: 17 }, target = { x: 6, y: 1.5, z: 2.5 };
    const view = { viewId: "furniture", kind: "interior", label: "Furniture", projection: "orthographic", eye, target, scale: 6, fov: 35 };
    const imageStats = async blob => {
      const bitmap = await createImageBitmap(blob);
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
      const colors = new Set();
      let foreground = 0, constantUV = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] === 239 && data[i + 1] === 241 && data[i + 2] === 244) continue;
        foreground++;
        constantUV += Number(data[i] === 252 && data[i + 1] === 33 && data[i + 2] === 205);
        colors.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
      }
      const image = { width: bitmap.width, height: bitmap.height, colors: colors.size, foreground, constantUV };
      bitmap.close();
      return image;
    };
    const original = HTMLCanvasElement.prototype.getContext;
    const images = [];
    for (const fallback of [false, true]) {
      if (fallback) HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        return type === "webgl2" ? null : original.call(this, type, ...args);
      };
      try {
        let mode;
        const surface = document.createElement("canvas"), backup = document.createElement("canvas");
        surface.style.width = surface.style.height = "768px";
        document.body.append(surface, backup);
        const viewport = new BuildRenderer(surface, backup, value => { mode = value; }, () => {});
        const scene = { size, dataVersion: 3465, previews };
        try {
          const present = async (blocks, pose) => {
            const { query } = arrayPageScene(blocks);
            viewport.setSceneQuery(query, renderStateToken(query, filter), { filter, size, previews });
            viewport.showPose(pose);
            await viewport.awaitReady(undefined, AbortSignal.timeout(10000));
          };
          await present(blocks, view);
          const main = await imageStats(await viewport.snapshot());
          const candidate = await renderWorkflowView(view, blocks, scene);
          const offscreen = await imageStats(await (await fetch("data:image/png;base64," + candidate.data)).blob());
          await present([{ x: 1, y: 1, z: 1, state: "fixture:overhang" }], { ...view, eye: { x: 2.285, y: 1.62, z: 6 }, target: { x: 2.285, y: 1.62, z: 1.75 } });
          const pick = viewport.pick(384, 384);
          images.push({ mode, main, offscreen, pick });
        } finally {
          viewport.dispose();
          surface.remove();
          backup.remove();
        }
      } finally { HTMLCanvasElement.prototype.getContext = original; }
    }
    return { measurements, runtime, cull, images };
  }, { packages, jars });

  console.log(JSON.stringify(result, null, 2));
  assert.deepEqual(result.measurements.map(row => row.vertices), [84, 64, 56, 40, 112, 256, 184, 184, 136, 192]);
  assert.ok(result.measurements.every(row => row.status === "model" && row.atlasMatches && row.verticesMatch && row.uvMatches && row.textures > 0));
  assert.deepEqual(result.measurements.map(row => row.angledQuads), [0, 2, 4, 0, 0, 0, 0, 0, 0, 32]);
  assert.equal(result.measurements[0].spriteSize, 32);
  assert.ok(result.measurements[2].unshadedQuads > 0 && result.measurements[5].unshadedQuads > 0);
  assert.equal(result.runtime, "placeholder");
  assert.deepEqual(result.cull, [24, 28, 28]);
  assert.deepEqual(result.images.map(image => image.mode), ["webgl", "canvas"]);
  for (const { main, offscreen, pick } of result.images) {
    assert.deepEqual(main, offscreen);
    assert.ok(main.foreground > 5000 && main.foreground < 30000 && main.colors > 100);
    assert.ok(main.constantUV > 1500);
    assert.deepEqual([pick.x, pick.y, pick.z], [1, 1, 1]);
  }
  await writeVerifyMarker(import.meta.url, { models: result.measurements.length, renderers: result.images.map(image => image.mode) });
} finally {
  try { await browser?.close(); }
  finally { await server.close(); }
}
