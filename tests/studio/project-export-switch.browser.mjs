import assert from "node:assert/strict";
import { test } from "node:test";
import { button, expect, saved, withStudioBrowser } from "../agent/browser-harness.mjs";

const destination = "导出切换目标";

async function switchProject(page, title) {
  await button(page, "工程库").click();
  await page.getByRole("dialog", { name: "本机工程" }).getByRole("button", { name: new RegExp("^" + title) }).click();
  await expect(page.locator(".project-title")).toHaveText(title);
  await saved(page);
}

async function setup(browser, base) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await page.addInitScript(() => {
    const FileWorker = window.Worker;
    window.Worker = class extends FileWorker {
      postMessage(task, ...args) {
        if (window.holdExportKind !== undefined && task.kind === window.holdExportKind) {
          window.heldExport = { terminated: false, release: () => super.postMessage(task, ...args) };
          this.heldExport = window.heldExport;
          window.holdExportKind = undefined;
        } else super.postMessage(task, ...args);
      }

      terminate() {
        if (this.heldExport) this.heldExport.terminated = true;
        super.terminate();
      }
    };
  });
  await page.goto(base);
  await saved(page);
  const source = await page.locator(".project-title").innerText();
  await button(page, "新建建筑").click();
  await page.getByRole("dialog").getByLabel("名称").fill(destination);
  await button(page, "创建工程").click();
  await expect(page.locator(".project-title")).toHaveText(destination);
  await saved(page);
  await switchProject(page, source);
  return { page, source };
}

test("project activation cancels file exports and isolates pending completion", async t => {
  await withStudioBrowser(async (browser, base) => {
    for (const [kind, format] of [
      ["encode-blueprint", "schem"],
      ["encode-world", "zip"],
      ["prepare-project-export", "voxelproj"],
      ["encode-blueprint", "nbt"],
    ]) {
      await t.test(format, async () => {
        const { page } = await setup(browser, base);
        try {
          await page.evaluate(kind => { window.holdExportKind = kind; }, kind);
          if (format === "schem") await button(page, "导出").click();
          else {
            await button(page, "更多导出选项").click();
            await page.getByRole("button", { name: new RegExp("\\(\\." + format + "\\)") }).click();
          }
          await page.waitForFunction(() => window.heldExport);
          await switchProject(page, destination);
          assert.equal(await page.evaluate(() => window.heldExport.terminated), true, "old encoder should terminate on activation");
          await expect(button(page, "取消导出")).toHaveCount(0);

          const downloaded = page.waitForEvent("download");
          await button(page, "导出").click();
          assert.equal((await downloaded).suggestedFilename(), destination + ".schem");
        } finally {
          await page.context().close();
        }
      });
    }

    await t.test("late journal completion", async () => {
      const { page, source } = await setup(browser, base);
      try {
        await page.evaluate(() => {
          const transaction = IDBDatabase.prototype.transaction;
          const completion = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, "oncomplete");
          IDBDatabase.prototype.transaction = function(stores, mode, options) {
            const tx = transaction.call(this, stores, mode, options);
            if (this.name === "archivox-2-exports" && mode === "readwrite") {
              IDBDatabase.prototype.transaction = transaction;
              Object.defineProperty(tx, "oncomplete", {
                set(callback) {
                  completion.set.call(this, event => {
                    window.releaseExportJournal = () => callback.call(this, event);
                  });
                },
              });
            }
            return tx;
          };
        });
        const originalDownload = page.waitForEvent("download");
        await button(page, "导出").click();
        assert.equal((await originalDownload).suggestedFilename(), source + ".schem");
        await page.waitForFunction(() => window.releaseExportJournal);
        await switchProject(page, destination);

        await page.evaluate(() => { window.holdExportKind = "encode-blueprint"; });
        await expect(button(page, "导出")).toBeEnabled();
        await button(page, "导出").click();
        await page.waitForFunction(() => window.heldExport);
        await page.evaluate(() => window.releaseExportJournal());
        await expect(button(page, "取消导出")).toBeVisible();
        await expect(button(page, "导出")).toBeDisabled();
        await expect(page.getByText("已导出 " + source + ".schem。", { exact: true })).toHaveCount(0);

        const nextDownload = page.waitForEvent("download");
        await page.evaluate(() => window.heldExport.release());
        assert.equal((await nextDownload).suggestedFilename(), destination + ".schem");
        await expect(button(page, "取消导出")).toHaveCount(0);
      } finally {
        await page.context().close();
      }
    });
  });
});
