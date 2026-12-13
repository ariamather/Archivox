import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { decodeProjectFile } from "../../packages/project-file/src/index.ts";
import { decodeSchematic } from "../../packages/schematic/src/index.ts";
import { exerciseCreate, verifyReopenedCatalog } from "./mod-workflow.mjs";

const [jar, fixture] = process.argv.slice(2);
if (!jar || !fixture) throw new Error("Supply the Create 6.0.8 JAR and the project from make-create-example.mjs.");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH ?? "playwright");
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const button = name => page.getByRole("button", { name, exact: true });
  const channel = await page.context().newCDPSession(page);
  const cdp = { command: (method, args) => channel.send(method, args), evaluate: expr => page.evaluate(expr) };
  await page.goto(process.env.STUDIO_URL ?? "http://127.0.0.1:4175/");
  await page.locator(".save-status").filter({hasText: "已存于本机"}).waitFor();
  await page.locator('input[type="file"][accept*=".voxelproj"]').setInputFiles(resolve(fixture));
  await button("作为独立副本打开").click();
  await page.getByRole("heading", { name: "机械动力 · 方块属性样板" }).waitFor();
  const capture = async () => {
    await page.evaluate(() => new Promise(requestAnimationFrame).then(() => new Promise(requestAnimationFrame)));
    const canvas = page.locator(".build-viewport canvas:visible").first();
    return canvas.screenshot({ animations: "disabled" });
  };
  await exerciseCreate(cdp, resolve(jar), capture);
  await page.reload();
  await verifyReopenedCatalog(cdp);
  await page.locator(".save-status").filter({ hasText: "已存于本机" }).waitFor();
  const source = SceneHistory.fromSnapshot(decodeProjectFile(await readFile(fixture)).snapshot);
  const before = source.blocks();
  const expected = before.map(block => block.x === 2 && block.y === 1 && block.z === 7
    ? { ...block, state: block.state.replace("half=bottom", "half=top") } : block);
  const history = new SceneHistory([...expected, { x: 1, y: 2, z: 1, state: "create:shaft[axis=z,waterlogged=false]" }]);
  async function download(action) {
    const result = page.waitForEvent("download");
    await action();
    return new Uint8Array(await readFile(await (await result).path()));
  }
  const schematic = await decodeSchematic(await download(() => button("导出").click()));
  assert.deepEqual(new SceneHistory(schematic.blocks).blocks(), history.blocks());
  await button("更多导出选项").click();
  const portable = decodeProjectFile(await download(() => page.getByRole("button", { name: /便携工程包 \(\.voxelproj\)/ }).click()));
  assert.deepEqual(SceneHistory.fromSnapshot(portable.snapshot).blocks(), history.blocks());
  assert.deepEqual(errors, []);
  console.log("Chrome + Create 6.0.8 JAR: 643 blocks, shaft brush/axis/visible rendering, stair half and waterlogged, undo/redo, dynamic fallback, catalog reload, .schem and .voxelproj verified.");
} finally { await browser.close(); }
