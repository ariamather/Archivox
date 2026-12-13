import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { viteFsUrl } from "../support/test-host.mjs";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH ?? "playwright");
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
try {
  const page = await browser.newPage();
  await page.goto(process.env.STUDIO_URL ?? "http://127.0.0.1:4186/");
  const packages = viteFsUrl(new URL("../../packages/", import.meta.url));
  const result = await page.evaluate(async packages => {
    const { arrayPageScene } = await import("/src/projectSceneProjection.ts");
    const { normalizeFilterSpec } = await import(packages + "core/src/index.ts");
    const { renderStateToken } = await import(packages + "workflow-kernel/src/buildInspection.ts");
    const { BuildRenderer } = await import("/src/buildRenderer.ts");
    const { RedstoneTrial } = await import("/src/redstone.ts");
    const size = { width: 3, height: 2, length: 1 };
    const blocks = [
      ...Array.from({ length: 3 }, (_, x) => ({ x, y: 0, z: 0, state: "minecraft:stone_bricks" })),
      { x: 0, y: 1, z: 0, state: "minecraft:lever[face=floor,facing=east,powered=false]" },
      { x: 1, y: 1, z: 0, state: "minecraft:redstone_wire[east=side,north=none,power=0,south=none,west=side]" },
      { x: 2, y: 1, z: 0, state: "minecraft:redstone_lamp[lit=false]" },
    ];
    const circuit = new RedstoneTrial(blocks);
    const extent = { width: 450, height: 250 };
    const renderer = new BuildRenderer(document.createElement("canvas"), document.createElement("canvas"), () => {}, () => {}, extent);
    async function capture() {
      const { query } = arrayPageScene(blocks.map(block => circuit.preview(block)));
      const filter = normalizeFilterSpec();
      renderer.setSceneQuery(query, renderStateToken(query, filter), { filter, size, refit: true });
      renderer.fit("top");
      const image = await createImageBitmap(await renderer.snapshot());
      const canvas = document.createElement("canvas");
      Object.assign(canvas, extent);
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      image.close();
      const unit = 0.81 * Math.min(extent.width / size.width, extent.height / size.length);
      const x = index => Math.round(extent.width / 2 + (index - 1) * unit);
      const y = extent.height / 2;
      const pixel = (x, y) => [...context.getImageData(x, y, 1, 1).data.slice(0, 3)];
      return { wire: pixel(x(1), y), wireEdge: pixel(x(1), y + 40), lamp: pixel(x(2), y) };
    }
    try {
      const off = await capture();
      circuit.trigger("0,1,0");
      const on = await capture();
      circuit.trigger("0,1,0");
      circuit.step();
      circuit.step();
      const reset = await capture();
      return { off, on, reset };
    } finally {
      renderer.dispose();
    }
  }, packages);
  assert(result.on.lamp[0] > result.off.lamp[0] + 50, "Powered lamp should brighten");
  assert(result.on.wire[0] > result.off.wire[0] + 70, "Powered dust should brighten");
  assert.deepEqual(result.on.wireEdge, result.off.wireEdge, "Thin wire must leave the supporting block visible");
  assert.deepEqual(result.reset, result.off);
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
