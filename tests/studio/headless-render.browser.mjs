// Set VOXEL_STUDIO_BUILD, PLAYWRIGHT_PATH and CHROME_PATH as for the packaged browser tests.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRenderSession } from "../../apps/cli/render.mjs";
import { writeBlockEntity } from "../../packages/schematic/src/block-entity.ts";

const { zipSync } = createRequire(new URL("../../packages/mod-resources/package.json", import.meta.url))("fflate");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH ?? "playwright");
const json = obj => Buffer.from(JSON.stringify(obj));
const state = model => json({ variants: { "": { model } } });
const png = text => Buffer.from(text, "base64");

test("production render views share meshes and capture clipped layers, template materials and bottom faces", async t => {
  const distDir = process.env.VOXEL_STUDIO_BUILD;
  assert.ok(distDir, "Set VOXEL_STUDIO_BUILD to the Studio build directory");
  const dir = await mkdtemp(join(tmpdir(), "voxel-render-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clientJar = join(dir, "base.jar"), mod = join(dir, "mod.jar");
  await writeFile(clientJar, zipSync({
    "assets/minecraft/blockstates/green_wool.json": state("block/green_wool"),
    "assets/minecraft/models/block/green_wool.json": json({ parent: "block/cube_all", textures: { all: "block/green_wool" } }),
    "assets/minecraft/textures/block/green_wool.png": png("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAE0lEQVR4nGNk+M/AwMDABCIYGAAMHgEDrNiLpwAAAABJRU5ErkJggg=="),
  }));
  const textures = Object.fromEntries(["east", "west", "south", "north", "up", "down"].map(side => [side, side === "down" ? "probe:block/blue" : "probe:block/red"]));
  await writeFile(mod, zipSync({
    "assets/probe/blockstates/cube.json": state("probe:block/cube"),
    "assets/probe/models/block/cube.json": json({ parent: "block/cube", textures }),
    "assets/probe/textures/block/red.png": png("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg=="),
    "assets/probe/textures/block/blue.png": png("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGNkYPjPwMDAxAAGAAsfAQMU4wsAAAAAAElFTkSuQmCC"),
  }));

  // Use the renderer's existing performance events without adding a test API to the production page.
  let page;
  const launch = chromium.launch.bind(chromium);
  t.mock.method(chromium, "launch", async opts => {
    const browser = await launch(opts);
    const newPage = browser.newPage.bind(browser);
    t.mock.method(browser, "newPage", async (...args) => {
      page = await newPage(...args);
      await page.addInitScript(() => { globalThis.__VS_PERF__ = true; });
      return page;
    });
    return browser;
  });
  const mods = join(dir, "mods");
  await mkdir(mods);
  await symlink(mod, join(mods, "linked.jar"));
  await writeFile(join(mods, "library.jar"), zipSync({ "lib/Helper.class": Uint8Array.of(0xca, 0xfe, 0xba, 0xbe) }));
  const options = {
    clientJar, mods, distDir,
    playwrightPath: process.env.PLAYWRIGHT_PATH ?? "playwright",
  };
  const bad = join(dir, "corrupt.jar");
  await writeFile(bad, "truncated zip");
  await assert.rejects(createRenderSession({ ...options, mods: [bad] }), /Could not read resource archive corrupt.jar/);
  const session = await createRenderSession(options);
  t.after(() => session.close());
  const entity = await writeBlockEntity({ Id: "create:copycat", Pos: new Int32Array([4, 2, 5]), Data: { Material: { Name: "minecraft:green_wool" } } });
  const scene = { size: { width: 100, height: 20, length: 100 }, dataVersion: 3465, blocks: [
    { x: 4, y: 2, z: 5, state: "create:copycat_panel[facing=east]", entity },
    { x: 7, y: 3, z: 6, state: "probe:cube" },
  ] };
  const images = await session.render(scene, { width: 192, height: 224, clipY: [1, 2, 3] });
  assert.deepEqual(images.map(i => i.name), ["iso-ne.png", "iso-se.png", "iso-sw.png", "iso-nw.png", "clip_y_1.png", "clip_y_2.png", "clip_y_3.png", "underside.png"]);
  for (const { name, png } of images) {
    assert.deepEqual(png.subarray(0, 8), Buffer.from("89504e470d0a1a0a", "hex"), name);
    assert.equal(png.readUInt32BE(8), 13, name);
    assert.equal(png.toString("ascii", 12, 16), "IHDR", name);
    assert.equal(png.readUInt32BE(16), 192, name);
    assert.equal(png.readUInt32BE(20), 224, name);
  }
  assert.equal(new Set(images.slice(0, 4).map(i => i.png.toString("base64"))).size, 4);
  assert.deepEqual(images[1].png, images[6].png);
  const stats = await page.evaluate(async encoded => {
    const counts = [];
    for (const input of encoded) {
      const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64," + input)).blob());
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      const pixels = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
      const result = { red: 0, green: 0, blue: 0, other: 0 };
      for (let i = 0; i < pixels.length; i += 4) {
        const [r, g, b] = pixels.subarray(i, i + 3);
        if (Math.max(r, g, b) - Math.min(r, g, b) < 15 && r > 230) continue;
        if (r > 2 * Math.max(g, b)) result.red++;
        else if (g > 2 * Math.max(r, b)) result.green++;
        else if (b > 2 * Math.max(r, g)) result.blue++;
        else result.other++;
      }
      counts.push(result);
    }
    return { counts, ...window.__VS_PERF_DATA__.snapshot() };
  }, images.map(i => i.png.toString("base64")));
  assert.equal(stats.counters.geometryBuild, 1);
  assert.equal(stats.counters.chunkMeshBuild, 1);
  assert.equal(new Set(stats.events.filter(e => e.rendererId).map(e => e.rendererId)).size, 1);
  assert.deepEqual(stats.counts[4], { red: 0, green: 0, blue: 0, other: 0 });
  assert.ok(stats.counts[5].green > 100 && stats.counts[5].red === 0);
  assert.ok(stats.counts[1].red > 100 && stats.counts[1].green > 100 && stats.counts[1].blue === 0);
  assert.ok(stats.counts[7].blue > 100 && stats.counts[7].other < 800);

  await assert.rejects(session.render(scene, { views: ["underside"], onImage() { throw new Error("capture write failed"); } }), /capture write failed/);
  const repeat = await session.render(scene, { width: 192, height: 224, views: ["underside"] });
  assert.deepEqual(repeat[0].png, images[7].png);
  t.diagnostic("PNG outputs " + JSON.stringify(images.map(({ name, png }) => ({
    name, width: png.readUInt32BE(16), height: png.readUInt32BE(20), bytes: png.length,
  }))));
});
