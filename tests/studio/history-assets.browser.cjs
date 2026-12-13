const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const playwright = process.env.PLAYWRIGHT_PATH || "playwright";
const { chromium } = require(playwright);
const { expect } = require(`${playwright}/test`);

const url = process.env.STUDIO_URL || "http://127.0.0.1:5173/";
const button = (root, name) => root.getByRole("button", { name, exact: true });
const dialog = (page, name) => page.getByRole("dialog", { name, exact: true });
const saved = (page) => expect(page.locator(".save-status")).toHaveText("已存于本机");
const photo = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

async function blockAt(page, x, state) {
  const form = page.locator(".coordinate-form");
  const details = page.locator("details").filter({ has: form });
  if (await details.getAttribute("open") === null) await details.locator("summary").click();
  for (const [axis, value] of Object.entries({ x, y: 2, z: 0 })) {
    await form.locator(`[name=${axis}]`).fill(String(value));
  }
  await button(form, "查看").click();
  await expect(page.locator(".inspect-section .block-detail code")).toHaveText(state);
}

async function editBlock(page, x, color) {
  await blockAt(page, x, "minecraft:air");
  await button(page, "材料").click();
  await button(page, color).click();
  await button(page, "结构").click();
  await button(page.locator(".block-actions"), "放置").click();
  await saved(page);
}

async function history(page, current) {
  await button(page, "工程历史").click();
  const panel = dialog(page, "工程历史");
  await expect(panel).toContainText(`当前编辑位置：${current}`);
  return panel;
}

async function assets(page, category) {
  await button(page, "素材库").click();
  const panel = dialog(page, "本机素材");
  await button(panel, category).click();
  return panel;
}

async function download(page, trigger) {
  const [file] = await Promise.all([page.waitForEvent("download"), trigger()]);
  return { name: file.suggestedFilename(), bytes: await readFile(await file.path()) };
}

async function checkImportedSource(page, exported, format) {
  const [blueprint] = await Promise.all([page.waitForEvent("filechooser"), button(page, "导入蓝图或工程包").click()]);
  await blueprint.setFiles({ name: exported.name, mimeType: "application/octet-stream", buffer: exported.bytes });
  const preview = dialog(page, format === "schem" ? "导入 Sponge v3 蓝图" : "导入建筑蓝图");
  await button(preview, "作为新工程打开").click();
  await saved(page);
  await page.reload();
  await saved(page);
  const panel = await assets(page, "导入源");
  const source = await download(page, () => button(panel, "下载源蓝图").click());
  assert.ok(source.name.endsWith(`-源蓝图.${format}`));
  assert.deepEqual(source.bytes, exported.bytes);
  await button(panel, "关闭").click();
}

async function seedAncillaryAssets(page) {
  const setup = new URL("/__asset-test-bootstrap", url).href;
  await page.route(setup, (route) => route.fulfill({ contentType: "text/html", body: "<title>Test fixture</title>" }));
  await page.goto(setup);
  await page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open("archivox-2-exports", 1);
    request.onupgradeneeded = () => {
      const exports = request.result.createObjectStore("exports", { keyPath: "id" });
      exports.createIndex("project", "projectId");
      exports.createIndex("cached-file", "file.created");
      request.result.createObjectStore("deleted-projects");
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const tx = request.result.transaction("exports", "readwrite");
      tx.objectStore("exports").add({ id: "metadata-only", projectId: "starter", created: 1, revision: 1, name: "metadata-only.schem" });
      tx.oncomplete = () => { request.result.close(); resolve(); };
      tx.onabort = () => reject(tx.error);
    };
  }));
  await page.evaluate(bytes => new Promise((resolve, reject) => {
    const open = indexedDB.open("archivox-2-agent", 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore("notes", { keyPath: "id" }).createIndex("project", "projectId");
      open.result.createObjectStore("deleted-projects");
      const requests = open.result.createObjectStore("build-requests", { keyPath: "id" });
      requests.createIndex("project-created", ["projectId", "created", "id"]);
      requests.createIndex("project-pending", ["projectId", "pending", "created", "id"]);
      open.result.createObjectStore("build-request-scopes", { keyPath: "id" });
      open.result.createObjectStore("build-request-media", { keyPath: "id" });
      open.result.createObjectStore("build-inboxes", { keyPath: "projectId" });
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("notes", "readwrite");
      tx.objectStore("notes").add({ id: "saved-reference", projectId: "starter", created: 1, text: "正面屋檐参考",
        photo: new File([new Uint8Array(bytes)], "facade.gif", { type: "image/gif" }) });
      tx.onabort = () => { db.close(); reject(tx.error); };
      tx.oncomplete = () => { db.close(); resolve(); };
    };
  }), [...photo]);
}

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
    await seedAncillaryAssets(page);
    await page.goto(url);
    await saved(page);

    await editBlock(page, 0, "石砖");
    await editBlock(page, 1, "圆石");
    await editBlock(page, 2, "玻璃");
    let panel = await history(page, "第 3 版");
    await button(panel, "第 2 版").click();
    await expect(panel.getByRole("list", { name: "本次改动" })).toContainText("minecraft:cobblestone");
    const canvas = panel.locator('canvas[aria-label="第 2 版 · Y=2 只读预览"]');
    await expect(canvas).toBeVisible();
    assert.ok((await canvas.boundingBox()).height > 100);
    await button(panel, "关闭").click();
    await blockAt(page, 2, "minecraft:glass");
    await page.reload();
    await saved(page);
    await blockAt(page, 2, "minecraft:glass");

    panel = await history(page, "第 3 版");
    await button(panel, "第 2 版").click();
    await button(panel, "转到此版本").click();
    await saved(page);
    await blockAt(page, 2, "minecraft:air");
    await button(page, "撤销").click();
    await saved(page);
    await blockAt(page, 1, "minecraft:air");
    await button(page, "重做").click();
    await saved(page);
    await button(page, "重做").click();
    await saved(page);
    await blockAt(page, 2, "minecraft:glass");

    panel = await history(page, "第 3 版");
    await button(panel, "第 1 版").click();
    await button(panel, "转到此版本").click();
    await saved(page);
    await page.reload();
    await saved(page);
    panel = await history(page, "第 1 版");
    await expect(button(panel, "第 3 版")).toBeVisible();
    await button(panel, "关闭").click();
    await editBlock(page, 2, "红砖");
    await expect(button(page, "重做")).toBeDisabled();
    panel = await history(page, "第 2 版");
    await expect(button(panel, "第 3 版")).toHaveCount(0);
    await expect(panel.getByRole("list", { name: "本次改动" })).toContainText("minecraft:bricks");
    await button(panel, "关闭").click();
    await page.reload();
    await saved(page);
    await blockAt(page, 1, "minecraft:air");
    await blockAt(page, 2, "minecraft:bricks");

    const exported = await download(page, () => button(page, "导出").click());
    await expect(page.getByText(`已导出 ${exported.name}。`, { exact: false })).toBeVisible();
    await button(page, "更多导出选项").click();
    const javaStructure = await download(page, () => button(dialog(page, "导出建筑"), "Java 结构 / Create 蓝图 (.nbt)").click());
    await expect(page.getByText(`已导出 ${javaStructure.name}。`, { exact: false })).toBeVisible();
    await page.reload();
    await saved(page);

    panel = await assets(page, "参考图");
    await panel.getByRole("searchbox", { name: "搜索素材" }).fill("屋檐");
    const preview = panel.getByRole("img", { name: "facade.gif" });
    await expect(preview).toBeVisible();
    await expect.poll(() => preview.evaluate((img) => img.naturalWidth)).toBe(1);
    assert.deepEqual((await download(page, () => panel.getByRole("link", { name: "下载参考图" }).click())).bytes, photo);
    await button(panel, "导出成果").click();
    await panel.getByRole("searchbox", { name: "搜索素材" }).fill("metadata-only");
    await expect(panel.getByText(/本机只保留了导出记录/)).toBeVisible();
    await expect(panel.getByRole("link", { name: "下载导出文件" })).toHaveCount(0);
    await panel.getByRole("searchbox", { name: "搜索素材" }).fill(exported.name);
    assert.deepEqual(await download(page, () => panel.getByRole("link", { name: "下载导出文件" }).click()), exported);
    await button(panel, "关闭").click();

    await button(page, "新建建筑").click();
    panel = dialog(page, "新建工程");
    await panel.getByRole("textbox", { name: "名称" }).fill("隔离工程 B");
    await button(panel, "创建工程").click();
    await saved(page);
    panel = await assets(page, "参考图");
    await expect(panel.getByText(/此工程还没有参考图/)).toBeVisible();
    await button(panel, "导出成果").click();
    await expect(panel.getByText("此工程还没有导出记录。")).toBeVisible();
    await panel.getByRole("combobox", { name: "素材来源" }).selectOption({ label: "云杉小屋" });
    await expect(panel.getByRole("link", { name: "下载导出文件" })).toBeVisible();
    await button(panel, "参考图").click();
    await expect(panel.getByRole("img", { name: "facade.gif" })).toBeVisible();
    await button(panel, "导入源").click();
    await expect(panel.getByText("此工程没有保存源蓝图。")).toBeVisible();
    await button(panel, "关闭").click();

    await button(page, "工程库").click();
    await button(page, "归档 云杉小屋").click();
    await page.getByRole("checkbox", { name: "查看已归档工程" }).check();
    page.once("dialog", (confirmation) => confirmation.accept());
    await button(page, "永久删除 云杉小屋").click();
    await expect(button(page, "永久删除 云杉小屋")).toHaveCount(0);
    assert.deepEqual(await page.evaluate(async () => {
      async function projectCount(database, store) {
        return new Promise((resolve, reject) => {
          const open = indexedDB.open(database);
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const count = open.result.transaction(store).objectStore(store).index("project").count("starter");
            count.onsuccess = () => { open.result.close(); resolve(count.result); };
            count.onerror = () => reject(count.error);
          };
        });
      }
      return Promise.all([projectCount("archivox-2-agent", "notes"), projectCount("archivox-2-exports", "exports")]);
    }), [0, 0]);

    await button(dialog(page, "本机工程"), "关闭").click();
    await checkImportedSource(page, exported, "schem");
    await checkImportedSource(page, javaStructure, "nbt");
    console.log("History preview, cursor restore, undo/redo and branch replacement persisted. Reference and export downloads survived reload, projects stayed independent, deleted data was removed, and imported source bytes matched exactly.");
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
