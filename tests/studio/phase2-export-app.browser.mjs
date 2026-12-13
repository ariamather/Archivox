import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { projectRowsFromSnapshot, projectSnapshot } from "../../apps/studio/src/projectPersistenceProtocol.ts";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { decodeProjectFile } from "../../packages/project-file/src/index.ts";
import { projectHistoryBudgetDescription } from "../../packages/project-file/src/historyExport.ts";
import { authorizeWorkspace, button, expect, saved, withStudioBrowser } from "../agent/browser-harness.mjs";

const dialogTitle = "完整历史超过工程包容量";
const cancelLabel = "取消并继续编辑";
const confirmLabel = "仅导出当前最终建筑（不含旧历史）";
const size = { width: 4, height: 4, length: 4 };
const stone = { x: 0, y: 0, z: 0, state: "minecraft:stone" };
const glass = { ...stone, state: "minecraft:glass" };
const gold = { ...stone, state: "minecraft:gold_block" };
const stepLimit = 32_768;
const byteLimit = 96 * 1024 ** 2;
const longLabel = "测".repeat(1024);

function fixture(id, title, generation, history) {
  return projectRowsFromSnapshot(history.exportSnapshot(),
    { id, baseId: id + "-base", generation, summary: { title, size, updated: 1 } }, position => id + "-" + position);
}

const small = new SceneHistory([stone]);
small.apply([gold]);
small.undo();
const full = fixture("full-export", "完整工程导出", 2, small);

// Stored by the original confirmed-copy fixture, before portable admission on creation.
const program = { marker: "program-copy-fixture", recipe: { code: "return 0;", seed: 1, parts: [] },
  owner: "source-owner", receipt: { projectId: "copy-source" } };
const inspection = { waypoints: [], supplies: {}, blocksPerMinute: 37 };
const legacyHistory = new SceneHistory();
legacyHistory.apply([{ ...stone, x: 1 }], [], { marker: program.marker });
legacyHistory.apply([{ ...glass, x: 2 }]);
legacyHistory.undo();
const legacy = projectRowsFromSnapshot(legacyHistory.exportSnapshot(), {
  id: "copy-source", baseId: "copy-base", generation: 1, blockRevision: legacyHistory.blockRevision,
  programStateId: "legacy-program-state", inspectionId: "legacy-inspection",
  summary: { title: "确认工程", updated: 1, size: { width: 8, height: 6, length: 4 }, expandable: true,
    origin: { projectId: "original", revision: 7 } },
}, position => "copy-" + position);

const large = new SceneHistory([stone]);
large.apply([glass]);
for (let index = 0; index < stepLimit; index++) large.apply([index % 2 ? glass : gold], [], { label: "x" });
large.restoreVersion(1);
const over = fixture("over-export", "超预算工程导出", 7, large);
assert.equal(over.edits.length, stepLimit + 1);
const heavyBytes = Buffer.byteLength(JSON.stringify(projectSnapshot(over))) + stepLimit * (Buffer.byteLength(longLabel) - 1);
assert.ok(heavyBytes > byteLimit);
const exceeded = [
  { kind: "steps", value: stepLimit + 1, limit: stepLimit },
  { kind: "historyBytes", value: heavyBytes, limit: byteLimit },
].map(projectHistoryBudgetDescription);

async function prepare(page, base) {
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  // Let the production App create the real schema, then seed its object stores before reopening it.
  await page.goto(base);
  await saved(page);
  const fixtureUrl = base + "/export-app-fixture";
  await page.route(fixtureUrl, route => route.fulfill({ contentType: "text/html", body: "<title>Export fixture</title>" }));
  await page.goto(fixtureUrl);
  await page.evaluate(async ({ full, over, legacy, program, inspection, longLabel }) => {
    const request = indexedDB.open("archivox-2-projects");
    const db = await new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const tx = db.transaction(["projects", "projectBases", "projectEdits", "projectPayloads"], "readwrite");
      const committed = new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
      tx.objectStore("projectPayloads").add({ id: legacy.head.programStateId, kind: "programState", value: [program] });
      tx.objectStore("projectPayloads").add({ id: legacy.head.inspectionId, kind: "inspection", value: inspection });
      for (const { head, base, edits } of [full, over, legacy]) {
        tx.objectStore("projects").add(head);
        tx.objectStore("projectBases").add(base);
        for (const edit of edits) {
          if (edit.meta?.label === "x") edit.meta.label = longLabel;
          tx.objectStore("projectEdits").add(edit);
        }
      }
      await committed;
      localStorage.setItem("voxel:last-project", full.head.id);
    } finally { db.close(); }
  }, { full, over, legacy, program, inspection, longLabel });
  await page.addInitScript(title => {
    window.exportObservations = { publications: [], budgetDialogs: 0 };
    document.addEventListener("click", event => {
      if (event.target instanceof HTMLAnchorElement && event.target.download.endsWith(".voxelproj")) {
        window.exportObservations.publications.push(event.target.download);
      }
    }, true);
    new MutationObserver(records => {
      for (const { addedNodes } of records) for (const node of addedNodes) {
        if (node instanceof HTMLDialogElement && node.querySelector("h2")?.textContent === title) window.exportObservations.budgetDialogs++;
      }
    }).observe(document, { childList: true, subtree: true });
  }, dialogTitle);
  await page.goto(base);
  await saved(page);
  await page.evaluate(() => {
    window.readExportFixture = async (database, store, lookup, index) => {
      const request = indexedDB.open(database);
      const db = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const target = db.transaction(store).objectStore(store);
        const result = index ? target.index(index).getAll(lookup) : target.get(lookup);
        return await new Promise((resolve, reject) => {
          result.onsuccess = () => resolve(result.result);
          result.onerror = () => reject(result.error);
        });
      } finally { db.close(); }
    };
  });
}

const readHead = (page, id) => page.evaluate(id => window.readExportFixture("archivox-2-projects", "projects", id), id);
const journal = (page, id) => page.evaluate(async id => {
  const rows = await window.readExportFixture("archivox-2-exports", "exports", id, "project");
  return rows.map(({ name, revision, file }) => ({ name, revision, kind: file?.kind, bytes: file?.blob.size }));
}, id);

async function readRetainedHistory(page, { head, base, edits }) {
  const retained = await page.evaluate(async ({ baseId, longLabel }) => {
    const base = await window.readExportFixture("archivox-2-projects", "projectBases", baseId);
    const edits = await window.readExportFixture("archivox-2-projects", "projectEdits", baseId, "baseId");
    // Verify the full-sized labels in Chrome before sending the remaining rows over the test connection.
    for (const edit of edits) {
      if (edit.position === 1) continue;
      if (edit.meta?.label !== longLabel) throw new Error("Retained redo label changed at " + edit.position);
      edit.meta.label = "x";
    }
    return { base, edits: edits.sort((a, b) => a.position - b.position) };
  }, { baseId: head.baseId, longLabel });
  assert.deepEqual(retained, { base, edits });
}

await withStudioBrowser(async (browser, base) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 940 }, acceptDownloads: true });
  try {
    const page = await context.newPage();
    const downloads = [], errors = [];
    page.on("download", download => downloads.push(download.suggestedFilename()));
    page.on("pageerror", error => errors.push(error.message));
    await prepare(page, base);
    const budgetDialog = page.getByRole("dialog", { name: dialogTitle, exact: true });
    const fullName = full.head.summary.title + ".voxelproj";
    const overName = over.head.summary.title + ".voxelproj";
    const observations = () => page.evaluate(() => window.exportObservations);
    const finished = async () => {
      await expect(budgetDialog).toHaveCount(0);
      await expect(button(page, "取消导出")).toHaveCount(0);
      assert.deepEqual(errors, []);
    };
    const exportOptions = button(page, "更多导出选项");
    const startExport = async () => {
      await exportOptions.click();
      await page.getByRole("button", { name: /便携工程包 \(\.voxelproj\)/ }).click();
    };
    const waitForBudget = async () => {
      await startExport();
      await expect(budgetDialog).toBeVisible({ timeout: 20_000 });
      await expect(budgetDialog.getByRole("listitem")).toHaveText(exceeded);
      await expect(button(budgetDialog, cancelLabel)).toBeFocused();
    };
    const checkNoOverExport = async () => {
      await finished();
      assert.deepEqual((await observations()).publications, [fullName]);
      assert.deepEqual(downloads, [fullName]);
      assert.deepEqual(await journal(page, over.head.id), []);
      assert.deepEqual(await readHead(page, over.head.id), over.head);
    };
    const download = async (trigger, name) => {
      const [file] = await Promise.all([page.waitForEvent("download"), trigger()]);
      await finished();
      assert.equal(file.suggestedFilename(), name);
      return readFile(await file.path());
    };

    const fullBytes = await download(startExport, fullName);
    const fullBundle = decodeProjectFile(fullBytes);
    assert.deepEqual(fullBundle.snapshot, small.exportSnapshot());
    assert.equal(fullBundle.sourceProjectId, full.head.id);
    assert.equal(fullBundle.sourceRevision, full.head.generation);
    assert.deepEqual(await observations(), { publications: [fullName], budgetDialogs: 0 });
    assert.deepEqual(await journal(page, full.head.id), [{ name: fullName, revision: full.head.generation, kind: "voxelproj", bytes: fullBytes.length }]);
    console.log("PASS full project downloads with redo and no confirmation dialog");

    const input = page.getByLabel("选择蓝图或工程包", { exact: true });
    const mountedInput = await input.elementHandle();
    assert.ok(mountedInput);
    const importButton = button(page, "导入蓝图或工程包");
    const importDialog = page.getByRole("dialog", { name: "导入便携工程包" });
    for (let attempt = 0; attempt < 2; attempt++) {
      const [chooser] = await Promise.all([page.waitForEvent("filechooser"), importButton.click()]);
      await chooser.setFiles({ name: fullName, mimeType: "application/octet-stream", buffer: fullBytes });
      await expect(importDialog.getByText(full.head.summary.title)).toBeVisible();
      assert.equal(await input.inputValue(), "");
      await button(importDialog, "取消").click();
      await expect(importDialog).toHaveCount(0);
      await expect(importButton).toBeFocused();
    }
    assert.equal(await input.evaluate((element, original) => element === original, mountedInput), true);
    assert.deepEqual(await readHead(page, full.head.id), full.head);
    console.log("PASS the same file can be chosen twice with the same mounted input and focus returns after cancel");

    const api = await authorizeWorkspace(page, base, full.head.summary.title);
    const guarded = async (domain, action, args) => {
      const { guards } = await api.read("scene_context");
      return api.read("domain_call", { domain, action, args: { ...args, guards, opId: crypto.randomUUID() } });
    };
    const select = async ({ head }) => {
      await guarded("project", "select", { id: head.id });
      await expect(page.getByRole("heading", { name: head.summary.title, exact: true })).toBeVisible();
      await saved(page);
    };
    await select(over);

    for (const [name, cancel] of [
      ["Cancel button", () => button(budgetDialog, cancelLabel).click()],
      ["Escape", () => page.keyboard.press("Escape")],
      ["Close button", () => button(budgetDialog, "关闭").click()],
      ["Abort", () => page.locator(".project-toolbar button").filter({ hasText: "取消导出" }).evaluate(control => control.click())],
    ]) {
      await waitForBudget();
      // The native modal makes the underlying toolbar inert for pointer events. Dispatch its existing abort control directly.
      await cancel();
      await checkNoOverExport();
      await expect(exportOptions).toBeFocused();
      await expect(button(page, "重做")).toBeEnabled();
      console.log(`PASS ${name} clears the dialog, leaves redo available and publishes no export`);
    }

    await waitForBudget();
    await select(full);
    await checkNoOverExport();
    console.log("PASS authorized project switch aborts the pending dialog and publishes no export");
    await select(over);

    const flatBytes = await download(async () => {
      await waitForBudget();
      await button(budgetDialog, confirmLabel).click();
    }, overName);
    const flat = decodeProjectFile(flatBytes);
    assert.equal(flat.sourceProjectId, over.head.id);
    assert.equal(flat.sourceRevision, over.head.generation);
    assert.deepEqual(flat.snapshot.base, [glass]);
    assert.equal(flat.snapshot.cursor, 0);
    assert.deepEqual(flat.snapshot.edits, []);
    assert.deepEqual(await journal(page, over.head.id),
      [{ name: overName, revision: over.head.generation, kind: "voxelproj", bytes: flatBytes.length }]);
    assert.deepEqual(await readHead(page, over.head.id), over.head);
    await readRetainedHistory(page, over);
    console.log("PASS confirmed flat download leaves the original head and every stored history/redo row intact");

    await waitForBudget();
    const advanced = await guarded("history", "checkout", { position: 2 });
    assert.equal(advanced.history.cursor, 2);
    assert.ok(advanced.revision > over.head.generation);
    const afterEdit = await download(() => button(budgetDialog, confirmLabel).click(), overName);
    assert.deepEqual(decodeProjectFile(afterEdit), flat);
    const finalHead = await readHead(page, over.head.id);
    assert.equal(finalHead.generation, advanced.revision);
    assert.equal(finalHead.cursor, 2);
    assert.deepEqual(await observations(), { publications: [fullName, overName, overName], budgetDialogs: 7 });
    assert.deepEqual(downloads, [fullName, overName, overName]);
    console.log("PASS intervening edit preserves the original export generation and current-scene snapshot");

    await select(legacy);
    const legacyDialog = page.getByRole("dialog", { name: "无法导出完整历史", exact: true });
    await startExport();
    await expect(page.locator(".toast[role=alert]")).toContainText("建造程序历史标识");
    await expect(legacyDialog).toHaveCount(0);
    await button(page, "撤销").click();
    await saved(page);
    const recovered = await readHead(page, legacy.head.id);
    assert.equal(recovered.cursor, 0);
    assert.equal(recovered.generation, legacy.head.generation + 1);
    const offerCurrent = async () => {
      await startExport();
      await expect(legacyDialog).toBeVisible();
      await expect(legacyDialog).toContainText("建造程序历史标识");
      await expect(button(legacyDialog, cancelLabel)).toBeFocused();
    };
    await offerCurrent();
    await button(legacyDialog, cancelLabel).click();
    await expect(legacyDialog).toHaveCount(0);
    assert.deepEqual(await journal(page, legacy.head.id), []);
    assert.deepEqual(downloads, [fullName, overName, overName]);
    const legacyBytes = await download(async () => {
      await offerCurrent();
      await button(legacyDialog, confirmLabel).click();
    }, legacy.head.summary.title + ".voxelproj");
    const flattened = decodeProjectFile(legacyBytes);
    assert.equal(flattened.sourceProjectId, recovered.id);
    assert.equal(flattened.sourceRevision, recovered.generation);
    assert.deepEqual(flattened.snapshot, new SceneHistory().exportSnapshot());
    assert.equal(flattened.recipes, undefined);
    assert.deepEqual(flattened.inspection, inspection);
    assert.deepEqual(await readHead(page, legacy.head.id), recovered);
    assert.deepEqual(await page.evaluate(id => window.readExportFixture("archivox-2-projects", "projectPayloads", id),
      recovered.programStateId), { id: recovered.programStateId, kind: "programState", value: [program] });
    await expect(button(page, "重做")).toBeEnabled();
    console.log("PASS a legacy recipe in redo offers a verified current download and preserves the stored history");
    await select(over);

    const recordsBeforeFailure = await journal(page, over.head.id);
    await page.evaluate(() => {
      const transaction = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function(stores, mode, options) {
        if (this.name === "archivox-2-exports" && mode === "readwrite") {
          throw new DOMException("Injected export journal failure", "QuotaExceededError");
        }
        return transaction.call(this, stores, mode, options);
      };
    });
    const schematicName = over.head.summary.title + ".schem";
    const bytes = await download(() => button(page, "导出").click(), schematicName);
    assert.ok(bytes.length > 0);
    await expect(page.locator(".toast[role=alert]"))
      .toHaveText(/文件已保存，但本机导出记录写入失败。/);
    assert.deepEqual(await journal(page, over.head.id), recordsBeforeFailure);
    console.log("PASS the file downloads even when both journal write attempts fail, with a distinct message");
  } finally { await context.close(); }
});
