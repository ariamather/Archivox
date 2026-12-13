const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { mkdir, writeFile } = require("node:fs/promises");
const { join, resolve } = require("node:path");
const { authorizeInBrowser, jsonPost } = require("../agent/mcp-browser.cjs");
const playwrightPath = process.env.PLAYWRIGHT_PATH ?? "playwright";
const { chromium } = require(playwrightPath);
const { expect } = require(playwrightPath + "/test");
const modern = "2026-07-28";
const projectTitle = "伪装方块 · 材质与旋转";
const button = (page, name) => page.getByRole("button", { name, exact: true });
async function run(browser, studioUrl, relay, fixture, vanillaJar, out) {
  await mkdir(out, { recursive: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  try {
    const studio = await context.newPage();
    const errors = [];
    studio.on("pageerror", e => errors.push(e.message));
    await studio.goto(studioUrl);
    const saved = () => expect(studio.locator(".save-status")).toHaveText("已存于本机");
    await saved();
    await studio.locator('input[type=file][accept*=".voxelproj"]').setInputFiles(resolve(fixture));
    await button(studio, "作为独立副本打开").click();
    await expect(studio.getByRole("heading", { name: projectTitle })).toBeVisible();
    await button(studio,"材料").click();
    await studio.locator(".mod-resources > summary").click();
    await studio.locator('.mod-resources input[aria-label="选择模组 JAR"]').setInputFiles(resolve(vanillaJar));
    await expect(studio.locator(".mod-catalog-file")).toContainText("1,005");
    const editor = studio.locator(".template-editor");
    const slot = (name) => editor.locator('[data-template-cell="' + name + '"]');
    const material = editor.locator('input[name=material]');
    const canvas = studio.locator(".build-viewport canvas:visible").first();
    const capture = async () => {
      await studio.evaluate(() => new Promise(requestAnimationFrame).then(() => new Promise(requestAnimationFrame)));
      return canvas.screenshot({animations: "disabled"});
    };
    async function redPixels(bytes) {
      return studio.evaluate(async (base64) => {
        const blob = await (await fetch("data:image/png;base64," + base64)).blob();
        const image = await createImageBitmap(blob);
        const surface = new OffscreenCanvas(image.width, image.height);
        const context = surface.getContext("2d");
        context.drawImage(image,0,0);
        const { data } = context.getImageData(0,0,image.width,image.height);
        let count=0;
        for (let i=0;i<data.length;i+=4) if (data[i] > 55 && data[i] > 1.95*data[i+1] && data[i] > 1.6*data[i+2]) count++;
        return count;
      }, bytes.toString("base64"));
    }
    async function inspect(x, y, z) {
      await button(studio, "结构").click();
      const form = studio.locator(".coordinate-form");
      if (!await form.isVisible()) await studio.getByText("按坐标查看", { exact: true }).click();
      for (const [axis, value] of Object.entries({ x,y,z })) await form.locator('[name=' + axis + ']').fill(String(value));
      await form.getByRole("button", { name: "查看", exact: true }).click();
      await expect(studio.locator(".inspect-section .section-heading")).toContainText("X " + x + " · Y " + y + " · Z " + z);
      await expect(editor).toBeVisible();
    }
    await inspect(0, 1, 0);
    await expect(material).toHaveValue("minecraft:spruce_log[axis=z]");
    await button(studio, "绕 Y 轴顺时针旋转 90 度").click();
    await saved();
    await expect(editor.locator("[name=facing]")).toHaveValue("south");
    await expect(material).toHaveValue("minecraft:spruce_log[axis=x]");
    await button(studio, "撤销").click();
    await saved();
    await expect(material).toHaveValue("minecraft:spruce_log[axis=z]");
    await inspect(2, 1, 0);
    await expect(editor.locator("[name=half]")).toHaveValue("top");
    await editor.locator("[name=half]").selectOption("bottom");
    await button(studio, "应用部件改动").click();
    await saved();
    await expect(studio.locator(".inspect-section .block-detail > code")).toContainText("half=bottom");
    await button(studio, "撤销").click();
    await saved();
    await expect(editor.locator("[name=half]")).toHaveValue("top");

    await inspect(4, 1, 0);
    await expect(editor.locator('[data-enabled="true"]')).toHaveCount(2);
    await expect(slot("bottom_northwest")).toHaveAttribute("data-enabled","true");
    await expect(slot("top_southeast")).toHaveAttribute("data-enabled","true");
    await slot("bottom_northwest").click();
    await expect(material).toHaveValue("minecraft:oak_log[axis=x]");
    const initial = await capture();
    await writeFile(join(out, "browser-before.png"), initial);
    await material.fill("minecraft:red_wool");
    await button(studio, "应用部件改动").click();
    await saved();
    await expect(material).toHaveValue("minecraft:red_wool");
    const change = await capture();
    const [initialRed, changeRed] = await Promise.all([redPixels(initial),redPixels(change)]);
    assert(changeRed > initialRed + 30, "Changing only the NBT material must create red pixels: " + initialRed + " → " + changeRed);
    await writeFile(join(out, "browser-red-wool.png"), change);
    await button(studio, "撤销").click();
    await saved();
    await expect(material).toHaveValue("minecraft:oak_log[axis=x]");
    const reverted = await capture();
    const revertedRed = await redPixels(reverted);
    assert(revertedRed < changeRed - 30 && Math.abs(revertedRed-initialRed)<20, "Undo should restore the original material pixels: " + initialRed + " → " + changeRed + " → " + revertedRed);
    console.log({initialRed,changeRed,revertedRed});
    await button(studio, "绕 Y 轴顺时针旋转 90 度").click();
    await saved();
    await expect(slot("bottom_northeast")).toHaveAttribute("data-enabled","true");
    await expect(slot("top_southwest")).toHaveAttribute("data-enabled","true");
    await slot("bottom_northeast").click();
    await expect(material).toHaveValue("minecraft:oak_log[axis=z]");
    const rotated = await capture();
    assert.notDeepEqual(rotated, initial);
    await writeFile(join(out, "browser-clockwise.png"), rotated);
    await button(studio, "撤销").click();
    await saved();
    await expect(slot("bottom_northwest")).toHaveAttribute("data-enabled","true");
    console.log("Chrome manual panel, step and two-octant material pixels/rotation/undo passed.");

    await button(studio, "改用 OAuth 配对码").click();
    const pairing = studio.getByLabel("配对码", { exact: true });
    await expect(pairing).toHaveText(/^[0-9A-F]{5}-[0-9A-F]{5}$/);
    const token = await authorizeInBrowser(context, await pairing.textContent(), projectTitle, relay);
    await expect(studio.getByText("已连接此工程")).toBeVisible();
    async function call(name, args = {}, expectedError = false) {
      const method = "tools/call";
      const response = await jsonPost("/mcp", {
        jsonrpc: "2.0", id: randomUUID(), method,
        params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": modern } },
      }, { Authorization: `Bearer ${token}`, "Mcp-Protocol-Version": modern, "Mcp-Method": method, "Mcp-Name": name }, relay);
      assert.equal(response.status, 200);
      const rpc = await response.json();
      assert.ok(rpc.result, JSON.stringify(rpc.error));
      assert.equal(Boolean(rpc.result.isError), expectedError, JSON.stringify(rpc.result.structuredContent));
      return rpc.result.structuredContent;
    }
    const position = { x: 4, y: 1, z: 0 };
    const original = await call("domain_call", { domain: "template", action: "read", args: { position } });
    assert.deepEqual(original.cells.filter(c => c.enabled).map(c=>[c.key,c.material]), [
      ["bottom_northwest","minecraft:oak_log[axis=x]"],["top_southeast","minecraft:birch_log[axis=z]"],
    ]);
    const missed = await call("domain_call", { domain: "template", action: "read", args: { position:{x:2,y:1,z:0} } }, true);
    assert.match(missed.error.message, /outside the active selection/);
    const preview = await call("domain_call", { domain: "template", action: "preview", args: { opId: "stage-rotated-template", guards: original.guards, position, edit: { turns: 1, cells: { bottom_northwest: { material: "minecraft:stripped_oak_log[axis=x]" } } } } });
    assert.deepEqual(preview.diff.after.cells.filter(c => c.enabled).map(c=>[c.key,c.material]), [
      ["bottom_northeast","minecraft:stripped_oak_log[axis=z]"],["top_southwest","minecraft:birch_log[axis=x]"],
    ]);
    await expect(studio.getByRole("article", {name:"模板改动预览"})).toContainText("minecraft:stripped_oak_log[axis=z]");
    const commit = { opId: "commit-rotated-template", previewId: preview.previewId };
    const applied = await call("edit_commit", commit);
    assert.deepEqual(Object.keys(applied).sort(), ["receipt"]);
    assert.equal(applied.receipt.changed, 1);
    assert.equal(applied.receipt.after, applied.receipt.before + 1);
    assert.equal(applied.receipt.replayed, false);
    assert.deepEqual(await call("edit_commit", commit), { receipt: { ...applied.receipt, replayed: true } });
    await expect(studio.locator(".agent-receipt")).toContainText("已应用 1 格");
    await expect(slot("top_southwest")).toHaveAttribute("data-enabled","true");
    await slot("bottom_northeast").click();
    await expect(material).toHaveValue("minecraft:stripped_oak_log[axis=z]");
    const output = studio.waitForEvent("download");
    await button(studio,"导出").click();
    await (await output).saveAs(join(out, "browser-agent-export.schem"));
    await button(studio, "撤销").click();
    await saved();
    const undone = await call("domain_call",{ domain: "template", action: "read", args: { position } });
    assert.deepEqual(undone.cells,original.cells);
    assert.deepEqual(await call("edit_receipt", { opId: commit.opId }), applied.receipt);
    assert.deepEqual(errors,[]);
    console.log("Chrome local MCP read, outside-selection rejection, compound edit/rotation preview, receipt replay, export and one-step undo passed.");
  } finally { await context.close(); }
}

async function main() {
  let [fixture, vanillaJar, out] = process.argv.slice(2);
  if (process.env.VOXEL_STUDIO_BUILD) {
    const { withStudioBrowser } = await import("../agent/browser-harness.mjs");
    const { writeVerifyMarker } = await import("../verify-marker.mjs");
    const evidence = process.env.VOXEL_VERIFY_RUN_DIR;
    assert.ok(evidence && process.env.VANILLA_JAR, "Configure the verification output and VANILLA_JAR.");
    out ??= join(evidence, "mod-templates");
    vanillaJar ??= process.env.VANILLA_JAR;
    if (!fixture) {
      const { readFile } = await import("node:fs/promises");
      const { decodeProjectFile } = await import("../../packages/project-file/src/index.ts");
      await mkdir(out, { recursive: true });
      const project = join(out, "roof.voxelproj");
      const schematic = join(out, "roof.schem");
      execFileSync(process.execPath, [resolve(__dirname, "../agent/make-roof-fixture.mjs"), project]);
      await writeFile(schematic, decodeProjectFile(await readFile(project)).source);
      execFileSync(process.execPath, [resolve(__dirname, "../interop/forge-fixtures.mjs"), "--out", out, "--cabin", schematic]);
      fixture = join(out, "copycat-sample.voxelproj");
    }
    await withStudioBrowser((browser, base) => run(browser, base, base, fixture, vanillaJar, out));
    await writeVerifyMarker(undefined, undefined, "mod-templates");
    return;
  }
  if (!fixture || !vanillaJar || !out) throw new Error("Supply the copycat .voxelproj fixture, the Minecraft Java 1.20.1 client JAR, and an artifact folder.");
  const studio = process.env.STUDIO_URL ?? "http://127.0.0.1:5173/";
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
  try { await run(browser, studio, process.env.VOXEL_MCP_BASE ?? "http://127.0.0.1:4189", fixture, vanillaJar, out); }
  finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
