import assert from "node:assert/strict";
import test from "node:test";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { authorizeWorkspace, button, expect, exportSnapshot, saved, withStudioBrowser } from "./browser-harness.mjs";
import { closeTestRelay, createTestSsr, startTestRelay } from "../support/test-host.mjs";

const title = "结构视图提交验收";
const p = (x, y = 1, z = 1) => ({ x, y, z });
const box = (from, to = from) => ({ from, to });
const guards = state => ({ projectId: state.projectId, revision: state.revision, contextRevision: state.contextRevision });
const primitive = { id: "imported", name: "导入部件", min: p(10), max: p(10) };
const leaf = { id: "garden-fragments", name: "分段绿植", parent: "garden", group: "园艺",
  note: "建筑外墙旁", boxes: [box(p(1), p(2)), box(p(5))], cells: [p(8)], blocks: ["oak_leaves"] };
const root = { id: "garden", name: "庭院", boxes: [box(p(0))] };
const sparse = { id: "garden-markers", name: "离散枝叶", parent: root.id, cells: [p(1), p(8)], blocks: ["oak_leaves"] };
const blocks = [
  { ...p(1), state: "minecraft:oak_leaves" }, { ...p(2), state: "minecraft:glass" },
  { ...p(4), state: "minecraft:oak_leaves" }, { ...p(8), state: "minecraft:oak_leaves" },
  { ...p(10), state: "minecraft:stone_bricks" },
];

async function importFixture(page, base) {
  await page.goto(base);
  await saved(page);
  const data = encodeProjectFile({ sourceProjectId: "structures-fixture", sourceRevision: 1, title,
    size: { width: 12, height: 8, length: 12 }, snapshot: new SceneHistory(blocks, [primitive]).exportSnapshot(), assets: [] });
  await page.locator('input[type="file"][accept*=".voxelproj"]').setInputFiles({
    name: "structures.voxelproj", mimeType: "application/octet-stream", buffer: Buffer.from(data),
  });
  await button(page, "作为独立副本打开").click();
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  await saved(page);
}

function editorProbe() {
  return {
    name: "structure-selection-probe",
    enforce: "pre",
    transformIndexHtml: { handler: () => [{ tag: "meta", attrs: { name: "voxel-relay", content: "same-origin" } }] },
    transform(code, id) {
      if (!id.endsWith("/src/editor/useEditorState.ts")) return;
      const marker = "  return {\n    query, circuit, perfToken,";
      assert.equal(code.split(marker).length, 2, "Locate the production editor state");
      return code.replace(marker, `
        useLayoutEffect(() => {
          window.structureEditor = { parts, partId, isolated, selectPart, isolatePart };
        });
        ${marker}`);
    },
  };
}

async function holdCommitReceipt(page) {
  await page.evaluate(async () => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const storage = libraryStorage();
    const commitProject = storage.commitProject;
    const gate = Promise.withResolvers();
    window.structureCommit = { release: gate.resolve };
    storage.commitProject = async (...args) => {
      storage.commitProject = commitProject;
      const result = await commitProject.apply(storage, args);
      window.structureCommit.result = result;
      await gate.promise;
      return result;
    };
  });
}

async function selectionState(page) {
  return page.evaluate(() => {
    const { partId, isolated } = window.structureEditor;
    return { selected: partId ?? null, isolated: isolated ?? null };
  });
}

async function switchPartsDuringCommit(page, base, initial, next) {
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await importFixture(page, base);
  const mcp = await authorizeWorkspace(page, base, title);
  const original = await mcp.read("scene_state");
  await mcp.read("domain_call", { domain: "construction", action: "set_components", args: { opId: crypto.randomUUID(), guards: guards(original), components: [root, leaf, sparse] } });
  await saved(page);
  const choose = async part => {
    await button(page, part.name).click();
    await button(page, "只看 " + part.name).click();
  };
  await choose(initial);
  const previous = await mcp.read("scene_state");
  assert.deepEqual(await selectionState(page), { selected: initial.id, isolated: initial.id });
  await page.evaluate(id => {
    window.partBeforeRemoval = window.structureEditor.parts.find(part => part.id === id);
  }, leaf.id);

  await holdCommitReceipt(page);
  const command = mcp.read("domain_call", { domain: "construction", action: "set_components", args: { opId: crypto.randomUUID(), guards: guards(previous), components: [root, sparse] } });
  void command.catch(() => {});
  try {
    await page.waitForFunction(() => window.structureCommit.result, null, { timeout: 12000 });
    const persisted = await page.evaluate(() => window.structureCommit.result);
    assert.equal(persisted.status, "committed");
    assert.equal(persisted.receipt.projectId, previous.projectId);
    assert.equal(persisted.receipt.before.generation, previous.revision);
    assert.equal(persisted.receipt.after.generation, previous.revision + 1);
    await expect(page.locator(".save-status")).toHaveText("正在保存结构部件");
    await expect(button(page, leaf.name)).toHaveCount(1);
    await page.evaluate(id => {
      const { parts, selectPart, isolatePart } = window.structureEditor;
      selectPart(parts.find(part => part.id === id));
      isolatePart(id);
    }, next.id);
    await expect.poll(() => selectionState(page)).toEqual({ selected: next.id, isolated: next.id });
  } finally {
    await page.evaluate(() => window.structureCommit.release());
  }
  const committed = await command;
  assert.equal(committed.revision, previous.revision + 1);
  await saved(page);
  const after = await mcp.read("scene_parts");
  assert.equal(after.revision, committed.revision);
  assert.deepEqual(after.components.map(part => part.id).sort(), [primitive.id, root.id, sparse.id].sort());
}

async function testSelectionCleanup(browser) {
  const vite = await createTestSsr({ plugins: [editorProbe()], logLevel: "error" });
  let relay;
  try {
    relay = await startTestRelay({ serveUi(req, res, path) {
      if (path !== "/" && !/^\/(src|packages|@|node_modules|archivox\.svg|favicon\.ico)/u.test(path)) return false;
      vite.middlewares(req, res, () => res.writeHead(404).end());
      return true;
    } });
    for (const { name, initial, next, expected } of [
      { name: "structure commit preserves a newer surviving selection and isolation", initial: leaf, next: sparse, expected: sparse.id },
      { name: "structure commit clears a newer deleted selection and isolation", initial: sparse, next: leaf, expected: null },
    ]) {
      await test(name, async () => {
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        try {
          const page = await context.newPage();
          page.setDefaultTimeout(12000);
          await switchPartsDuringCommit(page, relay.base, initial, next);
          assert.deepEqual(await selectionState(page), { selected: expected, isolated: expected });
        } finally {
          await context.close();
        }
      });
    }
  } finally {
    try { if (relay) await closeTestRelay(relay); }
    finally { await vite.close(); }
  }
}

await withStudioBrowser(async (browser, base) => {
  const workspace = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await workspace.newPage();
  page.on("pageerror", error => console.error(error));
  page.setDefaultTimeout(12000);
  await importFixture(page, base);
  const mcp = await authorizeWorkspace(page, base, title);
  const original = await mcp.read("scene_state");
  const manual = await mcp.read("domain_call", { domain: "construction", action: "set_components", args: { opId: crypto.randomUUID(), guards: guards(original), components: [root, leaf, sparse] } });
  assert.equal(manual.components, 3);
  const structure = await mcp.read("scene_parts");
  const actual = structure.components.find(part => part.id === leaf.id);
  assert.equal(actual.parent, root.id);
  assert.equal(actual.path, "庭院/分段绿植");
  assert.equal(actual.group, leaf.group);
  assert.deepEqual(actual.boxes, leaf.boxes);
  assert.deepEqual(actual.cells, leaf.cells);
  assert.equal(actual.blockCount, 2);
  assert(structure.components.some(part => part.id === primitive.id));
  const loose = structure.components.find(part => part.id === sparse.id);
  assert.deepEqual(loose.boxes, []);
  assert.equal(loose.blockCount, 2);
  const currentCells = { componentId: sparse.id, revision: structure.revision, cellLimit: 1 };
  const firstPage = (await mcp.read("scene_parts", currentCells)).components[0];
  assert.equal(firstPage.cellsNextOffset, 1);
  const lastPage = (await mcp.read("scene_parts", { ...currentCells, cellOffset: firstPage.cellsNextOffset })).components[0];
  assert.equal(lastPage.cellsNextOffset, null);
  assert.deepEqual([...firstPage.cells, ...lastPage.cells], sparse.cells);
  await expect(page.getByText(leaf.group, { exact: true })).toBeVisible();
  await expect(button(page, leaf.name)).toBeVisible();

  const beforeSelect = await mcp.read("scene_context");
  const selection = box(p(6), p(7, 2));
  await mcp.call("domain_call", { domain: "construction", action: "set_selection", args: { opId: crypto.randomUUID(), guards: guards(beforeSelect), box: selection } });
  assert.deepEqual((await mcp.read("scene_context")).selection, selection);
  await button(page, "锁定选区为写入范围").click();
  const locked = await mcp.read("scene_context");
  assert.equal(locked.restricted, true);
  assert.equal((await mcp.read("domain_call", { domain: "construction", action: "set_selection", args: { opId: crypto.randomUUID(), guards: guards(locked), clear: true } }, true)).error.code, "restricted_selection");

  const view = await mcp.read("domain_call", { domain: "construction", action: "set_view", args: { opId: crypto.randomUUID(), guards: guards(locked), camera: "top", fov: 63, maxLayer: 3, block: "stone_bricks", tool: "unsmart", brushSpace: true, brushSize: 16, blocksOpen: false, buildOpen: true, grid: true, section: box(p(0, 0, 0), p(9, 3, 9)), focus: box(p(1), p(8)), lighting: "night", fit: true, showPreview: false, hidden: ["onlypart:garden-fragments"], dialog: "help" } });
  assert.equal(view.revision, locked.revision);
  assert.equal(view.view.fit, undefined);
  const help = page.getByRole("dialog", { name: "建筑帮助" });
  await expect(help).toBeVisible();
  await button(help, "关闭").click();
  await expect(button(page, "部件拾取")).toHaveAttribute("aria-pressed", "true");
  const rendered = await mcp.read("scene_state");
  assert.equal(rendered.view.fit, undefined);
  const fitReplayOp = crypto.randomUUID();
  const secondFit = await mcp.read("domain_call", { domain: "construction", action: "set_view", args: { opId: fitReplayOp, guards: guards(locked), fit: true } });
  assert.equal(secondFit.view.fit, undefined);
  assert.deepEqual(await mcp.read("domain_call", { domain: "construction", action: "set_view", args: { opId: fitReplayOp, guards: guards(locked), fit: true } }), secondFit);
  assert.equal((await mcp.read("domain_call", { domain: "construction", action: "set_view", args: { opId: crypto.randomUUID(), guards: guards(locked), fit: false } })).view.fit, undefined);
  assert.equal((await mcp.read("domain_call", { domain: "construction", action: "set_view", args: { opId: crypto.randomUUID(), guards: guards(locked) } })).view.fit, undefined);
  assert.equal(rendered.view.fov, 63);
  assert.equal(rendered.view.maxLayer, 3);
  assert.equal(rendered.view.lighting, "night");
  assert.equal(rendered.view.tool, "unsmart");
  assert.equal(rendered.view.brushSpace, true);
  assert.equal(rendered.view.brushSize, 16);
  assert.equal(rendered.view.grid, true);
  assert.equal(rendered.view.showPreview, false);
  assert.deepEqual(rendered.view.focus, box(p(1), p(8)));
  assert.deepEqual(rendered.view.hidden, ["onlypart:garden-fragments"]);
  assert.equal((await mcp.read("domain_call", { domain: "materials", action: "bill", args: { onlyVisible: true } })).totalItems, 2);
  assert.deepEqual((await mcp.read("scene_context")).selection, selection);

  const snapshot = await exportSnapshot(page);
  assert.deepEqual(SceneHistory.fromSnapshot(snapshot).blocks(), blocks);
  await page.reload();
  await saved(page);
  await expect(button(page, leaf.name)).toBeVisible();
  const reopened = await authorizeWorkspace(page, base, title);
  const restored = await reopened.read("scene_parts");
  assert.deepEqual(restored.components.find(part => part.id === leaf.id).cells, leaf.cells);
  const after = await reopened.read("scene_context");
  await reopened.call("domain_call", { domain: "construction", action: "set_components", args: { opId: crypto.randomUUID(), guards: guards(after), components: [] } });
  assert.equal((await reopened.read("scene_parts", { revision: after.revision, componentId: sparse.id, cellOffset: 1 }, true)).error.code,
    "stale_revision");
  assert.deepEqual((await reopened.read("scene_parts")).components.map(part => part.id), [primitive.id]);
  console.log("Chrome MCP: manual component union, filter, hierarchy and group, shared selection locks, visible layers and component filtering, interactive view controls, portable geometry, reload and clearing.");
  await workspace.close();
  await testSelectionCleanup(browser);
});
