import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { decodeProjectFile, encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { Int8, Int32, writeBlockEntity } from "../../packages/schematic/src/block-entity.ts";
import { readJavaNbt } from "../../packages/schematic/src/exchange-common.ts";
import { createSchematic, encodeSchematic } from "../../packages/schematic/src/index.ts";
import { button, expect, saved } from "../agent/browser-harness.mjs";
import { openPage, sandbox } from "./workflow-service-harness.mjs";

const sourceSize = { width: 8, height: 8, length: 8 };
const expandedSize = { ...sourceSize, width: 12 };
const fillBiome = [0x80, 1];
const biomeRows = Array.from({ length: 64 }, (_, row) =>
  Array.from({ length: 8 }, (_, x) => (row + x) % 3 === 0 ? fillBiome : [3]).flat());

async function sourceFixture() {
  const chest = { x: 2, y: 1, z: 3, state: "minecraft:chest[facing=north,type=single,waterlogged=false]",
    entity: await writeBlockEntity({ Id: "minecraft:chest", Pos: new Int32Array([2, 1, 3]),
      Data: { CustomName: '{"text":"Annex supplies"}', Flag: new Int8(-3) } }) };
  const blocks = [{ x: 0, y: 0, z: 0, state: "minecraft:stone" }, chest];
  const original = { OuterExtension: new Int8(-5), Schematic: {
    Metadata: { Author: "Annex fixture", Date: 1710000000000n, Flag: new Int8(7) },
    Biomes: { Palette: { "minecraft:forest": new Int32(128), "minecraft:plains": new Int32(3) },
      Data: Uint8Array.from(biomeRows.flat()), OriginMarker: "kept" },
    Entities: [{ Id: "minecraft:armor_stand", Pos: [1.25, 1.5, 2.75], Data: { Invisible: new Int8(1) } }],
  } };
  const bytes = await encodeSchematic({ ...createSchematic(sourceSize), offset: [-9, 16, 4], original }, blocks);
  return { bytes, blocks };
}

async function openImport(page, name, bytes) {
  const choosing = page.waitForEvent("filechooser");
  await button(page, "导入蓝图或工程包").click();
  await (await choosing).setFiles({ name, mimeType: "application/octet-stream", buffer: Buffer.from(bytes) });
  return page.getByRole("dialog");
}

async function projectState(page) {
  return page.evaluate(async () => {
    const { loadProjectScene } = await import("/src/storage.ts");
    const { record, history } = await loadProjectScene(localStorage.getItem("voxel:last-project"));
    const { id, generation, origin, size, source } = record;
    return { id, generation, origin, size, source, snapshot: history.exportSnapshot(),
      blocks: history.blocks(), workflow: history.workflowState() };
  });
}

test("Studio imports, expands, copies and exports a source-backed Sponge project", async t => {
  const { context, page: service } = await sandbox(t);
  await context.route("https://piston-data.mojang.com/**", route => route.abort());
  const page = await context.newPage();
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto(new URL("/", service.url()).href);
  await saved(page);

  const { bytes, blocks } = await sourceFixture();
  const imported = await openImport(page, "Annex.schem", bytes);
  await expect(imported).toContainText("8 × 8 × 8");
  await button(imported, "作为新工程打开").click();
  await expect(page.locator(".project-title")).toHaveText("Annex");
  const initial = await projectState(page);
  assert.deepEqual(initial.size, sourceSize);
  assert.deepEqual(initial.blocks, blocks);
  const prepared = await service.evaluate(async id => {
    await reload(id);
    await create(authoredShellGraph({ interior: false }), { humanApproval: true });
    const macro = { front: "+z", storeys: [], guides: [{ guideId: "extension", kind: "mass", name: "Annex",
      boxes: [{ min: { x: 2, y: 0, z: 2 }, max: { x: 11, y: 3, z: 4 } }] }] };
    const draft = await fullStep("plan.shell", "execute", { macro });
    const refused = await step("plan.shell", "approve", { confirmExpansion: true })
      .then(reply => reply.error?.message, error => error.message);
    return { required: draft.run.artifacts["plan.shell"].requiredBounds, refused, size: read().size };
  }, initial.id);
  assert.deepEqual(prepared.required, expandedSize);
  assert.deepEqual(prepared.size, sourceSize);
  assert.match(prepared.refused, /Only the Studio user/);

  const navigation = page.getByRole("navigation", { name: "工作室导航" });
  await button(navigation, "工作流画板").click();
  const layout = page.locator('[data-workflow-node="plan.shell"]');
  await expect(layout).toHaveAttribute("data-workflow-status", "awaiting_review");
  await button(layout, "继续").click();
  await expect(layout).toContainText("从 8 × 8 × 8 扩展到 12 × 8 × 8");
  assert.deepEqual((await projectState(page)).size, sourceSize);
  await button(layout, "确认扩展并批准布局").click();
  await expect(layout).toHaveAttribute("data-workflow-status", "succeeded");
  await button(navigation, "建筑").click();
  await saved(page);
  const grown = await projectState(page);
  assert.deepEqual(grown.size, expandedSize);
  assert.deepEqual(grown.blocks, blocks);
  assert.equal(grown.snapshot.edits.length, initial.snapshot.edits.length + 1);

  await button(page, "更多导出选项").click();
  const downloadingBundle = page.waitForEvent("download");
  await page.getByRole("dialog").getByRole("button", { name: /便携工程包/ }).click();
  const archiveBytes = await readFile(await (await downloadingBundle).path());
  const archive = decodeProjectFile(archiveBytes);
  assert.deepEqual(archive.size, expandedSize);
  assert.deepEqual(archive.snapshot, grown.snapshot);
  assert.deepEqual(archive.source, bytes);

  const restoring = await openImport(page, "Annex.voxelproj", archiveBytes);
  await expect(restoring).toContainText("12 × 8 × 8");
  await button(restoring, "作为独立副本打开").click();
  await expect(restoring).toBeHidden();
  await saved(page);
  const restored = await projectState(page);
  assert.notEqual(restored.id, grown.id);
  assert.deepEqual(restored, { ...grown, id: restored.id, generation: 1, origin: { projectId: grown.id, revision: grown.generation } });

  await button(page, "分层视图").click();
  const form = page.locator(".coordinate-form");
  if (!await form.isVisible()) await page.getByText("按坐标查看", { exact: true }).click();
  await form.getByLabel("X").fill("11");
  await form.getByLabel("Y").fill("1");
  await form.getByLabel("Z").fill("1");
  await button(form, "查看").click();
  await expect(page.locator(".inspect-section .section-heading")).toContainText("X 11 · Y 1 · Z 1");
  await button(page.locator(".block-actions"), "放置").click();
  await saved(page);

  const downloadingSchematic = page.waitForEvent("download");
  await button(page, "导出").click();
  const file = await downloadingSchematic;
  assert.equal(file.suggestedFilename(), "Annex.schem");
  const exported = await readFile(await file.path());
  const sourceNbt = await readJavaNbt(bytes);
  const exportNbt = await readJavaNbt(exported);
  assert.deepEqual(exportNbt.OuterExtension, sourceNbt.OuterExtension);
  const source = sourceNbt.Schematic, output = exportNbt.Schematic;
  assert.deepEqual([output.Width, output.Height, output.Length].map(Number), [12, 8, 8]);
  // The fixture has fewer than 128 palette entries, so each XZY cell is one byte.
  assert.equal(output.Blocks.Data.length, 12 * 8 * 8);
  const palette = new Map(Object.entries(output.Blocks.Palette).map(([state, id]) => [Number(id), state]));
  const occupied = Array.from(output.Blocks.Data, (id, index) => [index, palette.get(id)]);
  assert.ok(occupied.every(([, state]) => state !== undefined));
  assert.deepEqual(occupied.filter(([, state]) => state !== "minecraft:air"),
    [[0, blocks[0].state], [119, "minecraft:stone_bricks"], [134, blocks[1].state]]);
  for (const field of ["DataVersion", "Offset", "Metadata", "Entities"]) assert.deepEqual(output[field], source[field], field);
  assert.deepEqual(output.Blocks.BlockEntities, source.Blocks.BlockEntities);
  assert.ok(output.Blocks.BlockEntities[0].Data.Flag instanceof Int8);
  const expectedBiomes = biomeRows.flatMap(row => [...row, ...fillBiome, ...fillBiome, ...fillBiome, ...fillBiome]);
  assert.deepEqual({ ...output.Biomes, Data: Uint8Array.from(output.Biomes.Data) },
    { ...source.Biomes, Data: Uint8Array.from(expectedBiomes) });
  assert.deepEqual((await projectState(page)).source, restored.source);
});

test("Studio rejects source shrink on any axis and corrupt source bytes before creating a copy", async t => {
  const { context, page: service } = await sandbox(t);
  await context.route("https://piston-data.mojang.com/**", route => route.abort());
  const page = await context.newPage();
  await page.goto(new URL("/", service.url()).href);
  await saved(page);
  const { bytes, blocks } = await sourceFixture();
  const packageFields = { sourceProjectId: "annex-source", sourceRevision: 1, title: "Invalid copy",
    snapshot: new SceneHistory(blocks).exportSnapshot(), assets: [], source: bytes };
  const list = () => page.evaluate(async () => (await (await import("/src/storage.ts")).listProjects()).map(row => row.id).sort());
  const before = await list();
  for (const [size, source, error] of [
    [{ ...expandedSize, width: 7 }, bytes, /无法容纳.*原始蓝图/],
    [{ ...expandedSize, height: 7 }, bytes, /无法容纳.*原始蓝图/],
    [{ ...expandedSize, length: 7 }, bytes, /无法容纳.*原始蓝图/],
    [expandedSize, Uint8Array.of(1, 2, 3), /gzip-compressed Sponge/],
  ]) {
    const zip = encodeProjectFile({ ...packageFields, size, source });
    const dialog = await openImport(page, "Invalid.voxelproj", zip);
    await button(dialog, "作为独立副本打开").click();
    await expect(dialog.getByRole("alert")).toContainText(error);
    assert.deepEqual(await list(), before);
    await button(dialog, "取消").click();
    await expect(dialog).toBeHidden();
  }

  const corruptZip = Buffer.from(encodeProjectFile({ ...packageFields, size: expandedSize }));
  const sourceOffset = corruptZip.indexOf(bytes);
  assert.ok(sourceOffset >= 0, "the source entry is stored verbatim");
  corruptZip[sourceOffset] ^= 1;
  const preview = await openImport(page, "Bad CRC.voxelproj", corruptZip);
  await expect(page.getByRole("alert")).toContainText(/source\.schem.*CRC/);
  await expect(preview).toBeHidden();
  assert.deepEqual(await list(), before);
});

test("automatic imported-source expansion commits the frozen layout, delivery and receipt together", async t => {
  const { context, page } = await sandbox(t);
  const { bytes, blocks } = await sourceFixture();
  const snapshot = new SceneHistory(blocks).exportSnapshot();
  const staged = await page.evaluate(async ({ size, bytes, snapshot }) => {
    const { createProjectBundle, readProjectHead } = await import("/src/storage.ts");
    const project = await createProjectBundle({ size, title: "Automatic annex", snapshot, source: Uint8Array.from(bytes),
      assets: [], sourceProjectId: "annex-source", sourceRevision: 1 });
    const id = project.id;
    await reload(id);
    await create(authoredShellGraph({ interior: false }));
    const macro = { front: "+z", storeys: [], guides: [{ guideId: "extension", kind: "mass", name: "Annex",
      boxes: [{ min: { x: 2, y: 0, z: 2 }, max: { x: 11, y: 3, z: 4 } }] }] };
    const delivery = { kind: "walkable", entry: [2, 1, 2], targets: [{ id: "annex", name: "Annex", feet: [11, 1, 4] }] };
    const before = await readProjectHead(id);
    await step("plan.shell", "execute", { macro, delivery });
    const draft = (await persisted()).artifacts["plan.shell"];
    const layout = await args("plan.shell", "approve", {});
    const deny = promise => promise.then(() => "", error => error.message);
    const changed = await Promise.all([ { macro }, { delivery: { kind: "structure" } }, { confirmExpansion: true }, { approvedBy: "workflow-auto" }]
      .map(input => deny(invoke("workflow.step", { ...layout, opId: crypto.randomUUID(), input }, "provider"))));
    scope.contextRevision++;
    scope.writeRange = { min: { x: 0, y: 0, z: 0 }, max: { x: 7, y: 7, z: 7 } };
    const scoped = await deny(step("plan.shell", "approve", {}, "provider"));
    return { id, before, pending: await readProjectHead(id), draft, delivery, changed, scoped };
  }, { size: sourceSize, bytes: Array.from(bytes), snapshot });
  assert.deepEqual(staged.pending, staged.before);
  assert.deepEqual(staged.draft.requiredBounds, expandedSize);
  assert.deepEqual(staged.draft.delivery, staged.delivery);
  for (const denial of staged.changed) assert.match(denial, /Unexpected workflow field/);
  assert.match(staged.scoped, /active write range/);

  const cold = await openPage(context);
  const committed = await cold.evaluate(async id => {
    await reload(id);
    const { loadProject, readProjectHead } = await import("/src/storage.ts");
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { workflowDigest } = await import("/src/workflowRunState.ts");
    const request = await args("plan.shell", "approve", {});
    const accepted = await invoke("workflow.step", request, "provider");
    const project = await loadProject(id), head = await readProjectHead(id);
    const row = await libraryStorage().get("workflowRuns", id);
    const saved = await libraryStorage().get("workflowReceipts", JSON.stringify([id, "workflow-final:" + await workflowDigest(request.opId)]));
    const archiveBytes = project.source && Array.from(project.source);
    return { request, accepted, head, archiveBytes, snapshot: project.snapshot, draft: row.run.artifacts["plan.shell"],
      audit: row.execution.history.at(-1), saved };
  }, staged.id);
  assert.equal(committed.head.generation, staged.before.generation + 1);
  assert.equal(committed.head.sourceId, staged.before.sourceId);
  assert.deepEqual(committed.head.summary.size, expandedSize);
  assert.deepEqual(committed.archiveBytes, Array.from(bytes));
  assert.deepEqual(committed.draft, staged.draft);
  assert.equal(committed.snapshot.edits.length, snapshot.edits.length + 1);
  assert.equal(committed.snapshot.entryMeta.at(-1).meta.author, "agent");
  assert.deepEqual(committed.snapshot.workflowEdits.at(-1).state.macro, staged.draft.macro);
  assert.deepEqual(committed.audit.approval, { actor: { kind: "system", actorId: "workflow-auto" }, caller: "provider", basis: "layout" });
  assert.deepEqual(committed.accepted.run.artifacts["plan.shell"].approval, committed.audit.approval);
  assert.deepEqual(committed.saved.result, committed.accepted);
  assert.equal(committed.saved.run.runVersion, committed.request.expectedRunVersion + 1);
  assert.deepEqual(new SceneHistory(blocks).blocks(), SceneHistory.fromSnapshot(committed.snapshot).blocks());
  const reopened = await openPage(context);
  const result = await reopened.evaluate(async ({ id, request }) => {
    await reload(id);
    const replay = await invoke("workflow.step", request, "provider");
    await step("plan.shell", "rollback", {}, "user");
    return { replay, size: read().size, blocks: read().blocks.length, macro: scene().macro };
  }, { id: staged.id, request: committed.request });
  assert.deepEqual(result.replay, committed.accepted);
  assert.deepEqual(result.size, expandedSize);
  assert.equal(result.blocks, blocks.length);
  assert.equal(result.macro, undefined);
});
