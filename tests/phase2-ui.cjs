const assert = require("node:assert/strict");
const { mkdir, readFile, writeFile } = require("node:fs/promises");
const { dirname } = require("node:path");

const playwrightPath = process.env.PLAYWRIGHT_PATH ?? "playwright";
const { chromium } = require(playwrightPath);
const { expect } = require(`${playwrightPath}/test`);

const url = process.env.STUDIO_URL ?? "http://127.0.0.1:4188/";
const output = process.env.VOXEL_PROJECT_OUTPUT;
const projectTitle = "云杉小屋";
const starterTitle = "初始示例";
const targetTitle = "素材验证工程 B";
const assetTitle = "墙角模块";
const partTitle = "小屋西北角";
const upper = { x: 5, y: 1, z: 4 };
const destination = { x: 1, y: 6, z: 1 };
const placedUpper = { ...destination, y: 7 };
const original = "minecraft:stripped_spruce_log[axis=y]";
const replacement = "minecraft:bricks";
const air = "minecraft:air";

const button = (page, name) => page.getByRole("button", { name, exact: true });
const dialog = (page, name) => page.getByRole("dialog", { name, exact: true });
const part = (page, name) => button(page.locator(".named-parts"), name);

async function saved(page) {
  await expect(page.locator(".save-status")).toHaveText("已存于本机");
}

async function opened(page, name) {
  await expect(button(page.getByRole("heading", { level: 1 }), name)).toBeVisible();
  await saved(page);
}

async function settings(page) {
  await button(page, "工程库").click();
  await expect(dialog(page, "本机工程")).toBeVisible();
  return dialog(page, "本机工程");
}

function projectRow(library, title) {
  return library.locator(".project-row").filter({ has: library.page().getByText(title, { exact: true }) });
}

async function switchTo(page, title) {
  const library = await settings(page);
  await projectRow(library, title).getByRole("button").first().click();
  await opened(page, title);
}

async function rename(page, current, next) {
  await opened(page, current);
  await button(page.getByRole("heading", { level: 1 }), current).click();
  const window = dialog(page, "重命名工程");
  await window.getByLabel("名称", { exact: true }).fill(next);
  await button(window, "保存").click();
  await expect(window).toBeHidden();
  await opened(page, next);
}

async function download(page, trigger) {
  const [file] = await Promise.all([page.waitForEvent("download"), trigger()]);
  return { name: file.suggestedFilename(), bytes: await readFile(await file.path()) };
}

async function importFile(page, name, bytes, kind) {
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"), button(page, "导入蓝图或工程包").click(),
  ]);
  await chooser.setFiles({ name, mimeType: "application/octet-stream", buffer: bytes });
  const preview = dialog(page, kind === "schem" ? "导入 Sponge v3 蓝图" : "导入便携工程包");
  await expect(preview).toBeVisible();
  if (kind === "voxelproj") {
    await expect(preview.locator("dd").nth(1)).toHaveText("2 / 3");
    await expect(preview.locator("dd").nth(2)).toHaveText("2");
  }
  await button(preview, kind === "schem" ? "作为新工程打开" : "作为独立副本打开").click();
  await expect(preview).toBeHidden();
  await opened(page, projectTitle);
}

async function inspect(page, { x, y, z }) {
  await button(page, "结构").click();
  const form = page.locator(".coordinate-form");
  const disclosure = page.locator("details").filter({ has: form });
  if (await disclosure.getAttribute("open") === null) await disclosure.locator("summary").click();
  await expect(disclosure).toHaveAttribute("open", "");
  await form.locator("[name=x]").fill(String(x));
  await form.locator("[name=y]").fill(String(y));
  await form.locator("[name=z]").fill(String(z));
  await form.locator("[name=z]").press("Enter");
  await expect(page.locator(".inspect-section .section-heading")).toContainText(`X ${x} · Y ${y} · Z ${z}`);
  return page.locator(".inspect-section .block-detail code");
}

async function blockAt(page, point, state) {
  await expect(await inspect(page, point)).toHaveText(state);
}

function cellCenter(rect, x, z) {
  const width = 19;
  const length = 17;
  const tile = Math.max(4, Math.min(38, (rect.width - 56) / width, (rect.height - 56) / length));
  return {
    x: rect.x + (rect.width - width * tile) / 2 + (x + 0.5) * tile,
    y: rect.y + (rect.height - length * tile) / 2 + (z + 0.5) * tile,
  };
}

async function selectWall(page) {
  await button(page, "分层视图").click();
  await button(page, "框选").click();
  const canvas = page.locator(".plan-canvas");
  await expect(canvas).toBeVisible();
  const bounds = await canvas.boundingBox();
  assert.ok(bounds);
  const start = cellCenter(bounds, 5, 4);
  const end = cellCenter(bounds, 6, 5);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 6 });
  await page.mouse.up();
  await expect(page.locator(".area-section")).toContainText("X 5–6 · Z 4–5");
  await page.getByRole("spinbutton", { name: "选区结束层", exact: true }).fill("2");
}

async function saveAssetVersion(page, version) {
  await button(page, "保存为素材").click();
  const window = dialog(page, "保存选区为素材");
  await expect(window).toContainText("2 × 3 × 2");
  const saveTo = window.getByRole("combobox", { name: "保存到", exact: true });
  await expect(saveTo).toBeEnabled();
  if (version === 1) {
    await window.getByLabel("素材名称", { exact: true }).fill(assetTitle);
  } else {
    await saveTo.selectOption({ label: `${assetTitle}（新增版本）` });
  }
  await button(window, version === 1 ? "保存素材" : "保存新版本").click();
  await expect(window).toBeHidden();
  await saved(page);
}

async function openAssetLibrary(page) {
  await button(page, "素材库").click();
  return dialog(page, "本机素材");
}

async function placeAssetVersion(page, version) {
  await blockAt(page, destination, air);
  const library = await openAssetLibrary(page);
  const versions = library.getByRole("combobox", { name: "版本", exact: true });
  await expect(versions.locator(`option[value='${version}']`)).toHaveCount(1);
  await versions.selectOption(String(version));
  await button(library, "放置此版本").click();
  await expect(library).toBeHidden();
  await saved(page);
  await expect(part(page, assetTitle)).toBeVisible();
  await part(page, assetTitle).click();
  await expect(page.getByRole("spinbutton", { name: "建筑层坐标", exact: true })).toHaveValue("6");
  await expect(page.getByRole("spinbutton", { name: "选区结束层", exact: true })).toHaveValue("8");
  await blockAt(page, destination, "minecraft:stone_bricks");
  await blockAt(page, placedUpper, version === 2 ? replacement : original);
}

async function verifyCopies(page, bundle) {
  await page.goto(url);
  await opened(page, projectTitle);
  await importFile(page, bundle.name, bundle.bytes, "voxelproj");
  await expect(part(page, partTitle)).toBeVisible();
  await blockAt(page, upper, replacement);
  await blockAt(page, placedUpper, air);
  await button(page, "撤销").click();
  await saved(page);
  await blockAt(page, upper, original);
  await button(page, "重做").click();
  await saved(page);
  await blockAt(page, upper, replacement);
  await button(page, "重做").click();
  await saved(page);
  await expect(part(page, assetTitle)).toBeVisible();
  await blockAt(page, placedUpper, replacement);

  const firstCopy = `${projectTitle} · 导入副本一`;
  await rename(page, projectTitle, firstCopy);
  await switchTo(page, projectTitle);
  await expect(part(page, partTitle)).toHaveCount(0);
  await blockAt(page, upper, original);

  await importFile(page, bundle.name, bundle.bytes, "voxelproj");
  await expect(part(page, partTitle)).toBeVisible();
  await expect(part(page, assetTitle)).toHaveCount(0);
  await blockAt(page, placedUpper, air);
  const assets = await openAssetLibrary(page);
  await expect(assets.getByText("2 个版本", { exact: true })).toBeVisible();
  await button(assets, "关闭").click();
  const secondCopy = `${projectTitle} · 导入副本二`;
  await rename(page, projectTitle, secondCopy);

  const library = await settings(page);
  for (const title of [projectTitle, firstCopy, secondCopy]) await expect(projectRow(library, title)).toHaveCount(1);
  await button(library, "关闭").click();
  await switchTo(page, firstCopy);
  await expect(part(page, assetTitle)).toBeVisible();
  await blockAt(page, placedUpper, replacement);

  await switchTo(page, secondCopy);
  await page.reload();
  await opened(page, secondCopy);
  await expect(part(page, partTitle)).toBeVisible();
  await expect(part(page, assetTitle)).toHaveCount(0);
  await blockAt(page, placedUpper, air);
}

async function verifyCopiedAsset(page) {
  await expect(part(page, assetTitle)).toHaveCount(0);
  await blockAt(page, upper, replacement);
  await button(page, "新建建筑").click();
  const creation = dialog(page, "新建工程");
  await creation.getByLabel("名称", { exact: true }).fill(targetTitle);
  await button(creation, "创建工程").click();
  await opened(page, targetTitle);

  const assets = await openAssetLibrary(page);
  await assets.getByRole("combobox", { name: "素材来源", exact: true }).selectOption({ label: projectTitle });
  const versions = assets.getByRole("combobox", { name: "版本", exact: true });
  await expect(versions).toHaveValue("2");
  await versions.selectOption("1");
  await button(assets, "复制到当前工程").click();
  await expect(assets.getByRole("status").filter({ hasText: "已复制到当前工程。" })).toBeVisible();
  await expect(assets.getByText(`来源 ${projectTitle} · 第 1 版`, { exact: true })).toBeVisible();
  await expect(versions.locator("option")).toHaveCount(1);
  await button(assets, "关闭").click();

  const library = await settings(page);
  await button(library, `归档 ${projectTitle}`).click();
  await expect(projectRow(library, projectTitle)).toHaveCount(0);
  await library.getByRole("checkbox", { name: "查看已归档工程" }).check();
  await expect(projectRow(library, projectTitle)).toHaveCount(1);
  page.once("dialog", (confirm) => confirm.accept());
  await button(library, `永久删除 ${projectTitle}`).click();
  await expect(projectRow(library, projectTitle)).toHaveCount(0);
  await button(library, "关闭").click();

  await page.reload();
  await opened(page, targetTitle);
  await placeAssetVersion(page, 1);
  await page.reload();
  await opened(page, targetTitle);
  await expect(part(page, assetTitle)).toBeVisible();
  await part(page, assetTitle).click();
  await blockAt(page, placedUpper, original);
  await button(page.locator(".block-actions"), "擦除").click();
  await saved(page);
  await blockAt(page, placedUpper, air);
  await button(page, "撤销").click();
  await saved(page);
  await blockAt(page, placedUpper, original);
}

async function main() {
  assert.ok(output, "Set VOXEL_PROJECT_OUTPUT to the destination .voxelproj path.");
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH,
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
  let activePage;
  try {
    const contextOptions = { viewport: { width: 1500, height: 950 }, acceptDownloads: true };
    const sourceContext = await browser.newContext(contextOptions);
    sourceContext.setDefaultTimeout(12000);
    const source = activePage = await sourceContext.newPage();
    source.on("pageerror", (error) => console.error(error));
    await source.goto(url);
    await opened(source, projectTitle);
    const schematic = await download(source, () => button(source, "导出").click());
    assert.equal(schematic.name, `${projectTitle}.schem`);
    await rename(source, projectTitle, starterTitle);
    await importFile(source, schematic.name, schematic.bytes, "schem");

    await selectWall(source);
    await button(source, "命名部件").click();
    const naming = dialog(source, "命名部件");
    await naming.getByLabel("名称", { exact: true }).fill(partTitle);
    await button(naming, "保存").click();
    await expect(part(source, partTitle)).toBeVisible();
    await saveAssetVersion(source, 1);

    await blockAt(source, upper, original);
    await button(source, "材料").click();
    await button(source, "红砖").click();
    await button(source, "结构").click();
    await button(source.locator(".block-actions"), "放置").click();
    await saved(source);
    await blockAt(source, upper, replacement);
    await part(source, partTitle).click();
    await saveAssetVersion(source, 2);

    await placeAssetVersion(source, 2);
    await button(source, "撤销").click();
    await saved(source);
    await expect(part(source, assetTitle)).toHaveCount(0);
    await expect(part(source, partTitle)).toBeVisible();
    await blockAt(source, destination, air);
    await blockAt(source, placedUpper, air);
    console.log("Cross-layer selection, both asset versions, elevated placement, and atomic undo passed.");

    await button(source, "更多导出选项").click();
    const bundle = await download(source, () => dialog(source, "导出建筑").getByRole("button", { name: /便携工程包/ }).click());
    await saved(source);
    assert.equal(bundle.name, `${projectTitle}.voxelproj`);
    const { decodeProjectFile } = await import("../packages/project-file/src/index.ts");
    const decoded = decodeProjectFile(bundle.bytes);
    assert.deepEqual(Buffer.from(decoded.source), schematic.bytes);
    assert.deepEqual(decoded.assets.map(({ version }) => version), [1, 2]);
    assert.equal(decoded.sourceRevision, 7);
    assert.equal(decoded.snapshot.revision, 4);

    const copyContext = await browser.newContext(contextOptions);
    copyContext.setDefaultTimeout(12000);
    const copy = activePage = await copyContext.newPage();
    copy.on("pageerror", (error) => console.error(error));
    await verifyCopies(copy, bundle);
    console.log("Two imports in a clean browser context, retained undo and redo, and copy isolation passed.");

    activePage = source;
    await copyContext.close();
    await verifyCopiedAsset(source);
    console.log("Copy of version one remains editable and placeable after deleting its source project.");

    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, bundle.bytes);
    console.log(`Saved the tested portable project to ${output}`);
  } catch (error) {
    if (activePage && process.env.VOXEL_QA_SCREENSHOT) {
      await activePage.screenshot({ path: process.env.VOXEL_QA_SCREENSHOT }).catch(console.error);
    }
    throw error;
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
