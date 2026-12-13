import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { startTestVite, viteFsUrl } from "../support/test-host.mjs";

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
  await page.route(base + "/workflow-render-fixture.html", route => route.fulfill({ contentType: "text/html", body: "<title>Workflow render</title>" }));
  await page.goto(base + "/workflow-render-fixture.html");
  const result = await page.evaluate(async packages => {
    const { renderWorkflowView } = await import("/src/workflowRender.ts");
    const { readBlockPreview } = await import(packages + "mod-resources/src/models.ts");
    const { editTemplateBlock } = await import(packages + "mod-resources/src/block-templates.ts");
    const color = document.createElement("canvas");
    color.width = color.height = 16;
    const ctx = color.getContext("2d");
    ctx.fillStyle = "#1946f8";
    ctx.fillRect(0, 0, 16, 16);
    const texture = new Uint8Array(await (await new Promise(resolve => color.toBlob(resolve, "image/png"))).arrayBuffer());
    const preview = readBlockPreview({ variants: { "": { model: "fixture:block/blue_half" } } }, {
      "assets/fixture/models/block/blue_half.json": new TextEncoder().encode(JSON.stringify({
        textures: { blue: "fixture:block/blue" },
        elements: [{ from: [0, 0, 0], to: [16, 8, 16],
          faces: Object.fromEntries(["north", "south", "east", "west", "up", "down"].map(side => [side, { texture: "#blue" }])) }],
      })),
      "assets/fixture/textures/block/blue.png": texture,
    }, new Map());
    const template = await editTemplateBlock({ x: 2, y: 2, z: 4, state: "create:copycat_panel[facing=north]" },
      { cells: { material: { material: "minecraft:red_wool" } } });
    const blocks = [template, { x: 5, y: 2, z: 4, state: "fixture:blue_half" }];
    const scene = { size: { width: 8, height: 8, length: 8 }, dataVersion: 3465, previews: new Map([["fixture:blue_half", preview]]) };
    const p = (x, y, z) => ({ x, y, z });
    const view = { viewId: "fixture", kind: "elevation", label: "Fixture", projection: "orthographic", eye: p(4, 3, 12),
      target: p(4, 3, 4), scale: 3.5, fov: 35, section: { min: p(0, 0, 0), max: p(7, 7, 7) } };
    const makeImage = (spec, signal) => renderWorkflowView(spec, blocks, scene, signal);
    const canceled = new AbortController();
    const all = makeImage(view);
    const aborted = makeImage(view, canceled.signal).then(() => "", error => error.name);
    canceled.abort();
    const images = await Promise.all([
      all,
      makeImage({ ...view, retainedHalfSpace: { axis: "x", coordinate: 3, keep: "min" } }),
      makeImage({ ...view, section: { min: p(3, 0, 0), max: p(7, 7, 7) }, retainedHalfSpace: { axis: "x", coordinate: 3, keep: "max" } }),
      makeImage({ ...view, section: { min: p(0, 0, 0), max: p(7, 1, 7) } }),
      makeImage({ ...view, projection: "perspective", fov: 55, eye: p(3.5, 3, 8) }),
    ]);
    const channels = [];
    for (const { mimeType, data } of images) {
      const bitmap = await createImageBitmap(await (await fetch("data:" + mimeType + ";base64," + data)).blob());
      const surface = new OffscreenCanvas(192, 192);
      const drawing = surface.getContext("2d");
      drawing.drawImage(bitmap, 0, 0, surface.width, surface.height);
      const pixels = drawing.getImageData(0, 0, surface.width, surface.height).data;
      let red = 0, blue = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const [r, g, b] = pixels.subarray(i, i + 3);
        if (r > 70 && r > 1.6 * g && r > 1.6 * b) red++;
        if (b > 120 && b > 2 * r && b > 1.5 * g) blue++;
      }
      channels.push({ red, blue, width: bitmap.width, height: bitmap.height, length: atob(data).length });
      bitmap.close();
    }
    return { channels, abort: await aborted, differentProjection: images[0].data !== images[4].data };
  }, packages);
  const [full, minSide, maxSide, empty, perspective] = result.channels;
  assert.ok(full.red > 100 && full.blue > 100, JSON.stringify(result));
  assert.equal(minSide.red, full.red);
  assert.equal(minSide.blue, 0);
  assert.equal(maxSide.red, 0);
  assert.equal(maxSide.blue, full.blue);
  assert.equal(empty.red + empty.blue, 0);
  assert.ok(perspective.red > 100 && perspective.blue > 100);
  assert.equal(result.differentProjection, true);
  assert.equal(result.abort, "AbortError");
  assert.ok(result.channels.every(({ width, height, length }) => width === 768 && height === 768 && length < 3 * 1024 * 1024));
  console.log("Workflow renderer passed for explicit projection, sections, both half-spaces, imported textures, template NBT, and canceled queued work.", result);
} finally {
  try { await browser?.close(); }
  finally { await server.close(); }
}
