import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { vanillaUrl } from "../../apps/studio/src/resourceLibrary.ts";
import { authorizeWorkspace, button, expect, saved, withStudioBrowser } from "./browser-harness.mjs";
import { writeVerifyMarker } from "../verify-marker.mjs";

const vanilla = process.env.VANILLA_JAR;
assert.ok(vanilla, "Set VANILLA_JAR to the official Java 1.20.1 client.");
const { zipSync, strToU8 } = createRequire(new URL("../../packages/mod-resources/package.json", import.meta.url))("fflate");
const pack = name => ({ name: "blocks.jar", mimeType: "application/zip", buffer: Buffer.from(zipSync({
  [`assets/${name}/blockstates/trim.json`]: strToU8(JSON.stringify({ variants: { "facing=east": { model: "minecraft:block/white_concrete" } } })),
})) });

await withStudioBrowser(async (browser, base) => {
  const context = await browser.newContext();
  let fetches = 0;
  const bytes = await readFile(vanilla);
  await context.route(vanillaUrl, route => {
    fetches++;
    return route.fulfill({ body: bytes, headers: { "Access-Control-Allow-Origin": "*" } });
  });
  const first = await context.newPage();
  // A separate developer cache already exists when the current library first opens.
  await context.route(base + "/old-cache-fixture", route => route.fulfill({ contentType: "text/html", body: "" }));
  await first.goto(base + "/old-cache-fixture");
  await first.evaluate(async () => {
    await new Promise((resolve, reject) => {
      const old = indexedDB.open("voxel-studio-mod-catalog", 1);
      old.onupgradeneeded = () => old.result.createObjectStore("catalogs").put(
        { file: "old.jar", blocks: [{ id: "earlier:chair", name: "Chair", states: {
          path: "assets/earlier/blockstates/chair.json", source: "variants", status: "parsed",
          properties: [{ name: "facing", values: ["east"] }], variants: [{ facing: ["east"] }],
        } }] }, "active-v1");
      old.onsuccess = () => { old.result.close(); resolve(); };
      old.onerror = () => reject(old.error);
    });
  });

  async function library(page) {
    await page.goto(base);
    await saved(page);
    const materials = button(page, "材料");
    if (await materials.getAttribute("aria-pressed") === "false") await materials.click();
    const lib = page.locator(".mod-resources");
    if (await lib.getAttribute("open") === null) await lib.locator("summary").click();
    await expect(lib.locator(".mod-catalog-file")).toContainText("Minecraft Java 1.20.1", { timeout: 45000 });
    return lib;
  }
  const a = await library(first);
  await expect(a.locator(".mod-catalog-file li")).toHaveCount(1);
  const databases = await first.evaluate(() => indexedDB.databases());
  assert(databases.some(({ name, version }) => name === "voxel-studio-mod-catalog" && version === 1));
  assert(databases.some(({ name, version }) => name === "archivox-2-mod-catalog" && version === 1));
  const next = await context.newPage();
  const b = await library(next);
  const input = page => page.getByLabel("选择模组 JAR");
  const original = pack("one");
  await Promise.all([input(first).setInputFiles(original), input(next).setInputFiles(pack("two"))]);
  for (const panel of [a, b]) {
    await expect(panel.locator(".mod-catalog-file li").filter({ hasText: "blocks.jar" })).toHaveCount(2);
    for (const id of ["one:trim", "two:trim"]) {
      await panel.getByRole("searchbox").fill(id);
      await expect(panel.locator("[data-block-id]").first()).toHaveAttribute("data-block-id", id);
    }
  }
  const api = await authorizeWorkspace(first, base, await first.locator("h1").textContent());
  assert.deepEqual((await api.read("domain_call", { domain: "materials", action: "search", args: { query: "earlier:chair" } })).blocks, []);
  const [authored] = (await api.read("domain_call", { domain: "materials", action: "search", args: { query: "one:trim" } })).blocks;
  assert.equal(authored.writable, true);
  assert.deepEqual(authored.defaults, { facing: "east" });

  await input(first).setInputFiles({ name: "vanilla.jar", mimeType: "application/zip", buffer: bytes });
  await expect(a.locator(".mod-catalog-file li").last()).toContainText("Minecraft Java 1.20.1");
  await expect(b.locator(".mod-catalog-file li").last()).toContainText("Minecraft Java 1.20.1");
  await input(first).setInputFiles([pack("three"), { name: "corrupt.jar", mimeType: "application/zip", buffer: Buffer.from("invalid") }]);
  await expect(a.getByText(/ZIP 目录/)).toBeVisible();
  await a.getByRole("searchbox").fill("three:trim");
  await expect(a.getByText("没有匹配的方块。")).toBeVisible();

  await input(first).setInputFiles({ ...original, name: "renamed.jar" });
  await expect(b.locator(".mod-catalog-file")).toContainText("renamed.jar");
  await expect(b.locator(".mod-catalog-file li").filter({ hasText: "blocks.jar" })).toHaveCount(1);
  await button(first, "移除 renamed.jar").click();
  await expect(b.locator(".mod-catalog-file")).not.toContainText("renamed.jar");
  await b.getByRole("searchbox").fill("one:trim");
  await expect(b.getByText("没有匹配的方块。")).toBeVisible();
  assert.equal(fetches, 1);
  await context.close();
  console.log("Initialized the current cache beside the old database, retained concurrent imports with matching filenames, rolled back a bad batch and synchronized removal.");
});
await writeVerifyMarker(import.meta.url);
