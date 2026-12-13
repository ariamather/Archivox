// Run with Node 24, PLAYWRIGHT_PATH and optionally CHROME_PATH. The harness
// builds Studio and starts a fresh loopback relay and Chromium browser.
// The complementary full architectural replay is packages/core/test/workflow-replication.test.ts.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { SceneHistory } from "../../packages/core/src/index.ts";
import {
  box, correctedHall, guide, hallLayout, hallPack, hallProgram, panel, pavilionLayout, pavilionPack, pavilionProgram,
  referenceBytes, size,
} from "../../packages/core/test/fixtures/workflow-replication/replay.ts";
import { decodeProjectFile, encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { authorizeWorkspace, button, openWorkflow, expect, saved, withStudioBrowser } from "./browser-harness.mjs";

const hallRoof = "hall-arcade-roof";
const hallPosts = "hall-posts";
const hallStairs = "hall-stairs";
const hallFacade = "hall-facade";
const fullPanel = panel(0, 0, 1, 1);
const smallCrop = panel(0.25, 0.25, 0.5, 0.5);
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const guards = ({ projectId, revision, contextRevision }) => ({
  projectId, revision, contextRevision,
});
const byCheck = review => new Map(review.items.map(row => [row.item.checkId, row]));
const partId = id => `part-${id}`;

const supportState = "minecraft:polished_andesite";
function support(id, boxes, occupied) {
  const keys = new Set(occupied.map(({ x, y, z }) => `${x},${y},${z}`));
  const cells = [];
  for (const { min, max } of boxes) for (let y = min.y; y <= max.y; y++) {
    for (let z = min.z; z <= max.z; z++) for (let x = min.x; x <= max.x; x++) {
      const key = `${x},${y},${z}`;
      if (keys.has(key)) continue;
      keys.add(key);
      cells.push({ x, y, z, state: supportState, group: id });
    }
  }
  return { guide: guide(id, "foundation", boxes), cells };
}

function hallFixture() {
  const original = hallProgram();
  // Keep the original deck, all four shafts, every wide stair tread and the
  // 57-cell z=123 facade row from hall.js at their saved coordinates and states.
  // The full 26,535-cell replay remains in the core fixture. Separate unmeasured
  // support joins the reduced roof alternatives without taking their ownership.
  const measured = new Set([hallRoof, hallPosts, hallStairs]);
  const facade = original.filter(({ group, z }) => group === hallFacade && z === 123);
  const wrongCells = [...facade, ...original.filter(cell => measured.has(cell.group))];
  const correctCells = [...facade, ...correctedHall(original).filter(cell => measured.has(cell.group))];
  const bracing = support("hall-replay-support", [box(31, 0, 120, 31, 30, 130)], [...wrongCells, ...correctCells]);
  const guideIds = new Set(["hall-mass", hallFacade, ...measured]);
  const layout = wrong => {
    const draft = hallLayout(wrong);
    draft.macro.guides = draft.macro.guides.filter(entry => guideIds.has(entry.guideId));
    const guideFor = id => draft.macro.guides.find(entry => entry.guideId === id);
    guideFor(hallFacade).boxes = [box(19, 6, 123, 75, 6, 123)];
    if (!wrong) {
      // These envelopes allow the full historical cells as scoped inputs. The
      // two short outer regions do not span the layout's shared shaft band.
      guideFor(hallPosts).boxes = [32, 42, 52, 62].map(x =>
        box(x - 1, 7, 121, x + 1, x === 42 || x === 52 ? 34 : 19, 124));
      // The engine confines jobs to their measured guide. Give the stair and
      // front facade room to vary while the planned width ratio stays at 30/115.
      // Check-2 then measures the occupied 29/57 and routes both changed operands.
      guideFor(hallStairs).boxes = [box(32, 3, 117, 61, 6, 122)];
      guideFor(hallFacade).boxes = [box(0, 6, 123, 114, 6, 123)];
    }
    draft.macro.guides.push(bracing.guide);
    return draft;
  };
  return {
    title: "Swasey Hall · synthetic architectural reference", filename: "ref-front.png", size: { ...size, width: 115 },
    pack: { ...hallPack, checklist: hallPack.checklist.slice(0, 3) },
    layout: layout(false), wrongLayout: layout(true), wrongCells: [...wrongCells, ...bracing.cells],
    correctCells: [...correctCells, ...bracing.cells],
  };
}

function pavilionFixture() {
  const layout = pavilionLayout();
  // Preserve the original roof tiers, eight shafts, stair treads and platform
  // widths from landmarks.js. Add connections in a separate, unmeasured part to
  // support the isolated roof and shafts after removing the rest of the case.
  const guideIds = new Set(layout.macro.guides.map(entry => entry.guideId));
  const historic = pavilionProgram().filter(cell => guideIds.has(cell.group));
  const bracing = support("pavilion-replay-support", [box(41, 19, 15, 53, 20, 27), box(47, 0, 21, 47, 24, 21),
    ...layout.macro.guides.find(entry => entry.guideId === "pavilion-posts").boxes.map(({ min, max }) =>
      box(min.x, 5, min.z, max.x, 6, max.z))], historic);
  layout.macro.guides.push(bracing.guide);
  return {
    title: "Xingting · synthetic architectural reference", filename: "ref-114.png", size: { width: 65, height: 32, length: 42 },
    // The reference drawing shows one eave. Require an independent human count of
    // the explicit two-eave adaptation on this smaller, second-scale fixture.
    pack: { ...pavilionPack, checklist: pavilionPack.checklist.map(item => item.checkId === "eave-count" ? { ...item, priority: "P0" } : item) },
    layout, correctCells: [...historic, ...bracing.cells],
  };
}

function scopedJobs(macro, cells) {
  const groups = Map.groupBy(cells, cell => cell.group);
  return Array.from(groups, ([guideId, blocks]) => {
    const region = macro.guides.find(entry => entry.guideId === guideId).boxes;
    const origin = Object.fromEntries(["x", "y", "z"].map(axis => [axis, Math.min(...region.map(({ min }) => min[axis]))]));
    const code = blocks.map(({ x, y, z, state }) => {
      assert.ok(region.some(({ min, max }) => x >= min.x && x <= max.x && y >= min.y && y <= max.y && z >= min.z && z <= max.z),
        `fixture cell ${x},${y},${z} is outside ${guideId}`);
      return `voxel.block(${x - origin.x},${y - origin.y},${z - origin.z},${JSON.stringify(state)});`;
    });
    return { partId: partId(guideId), guideId, code: [`voxel.scope(${JSON.stringify(guideId)}, {}, () => {`, ...code, "});"].join("\n") };
  });
}

async function readRaster(page, base64, split = false) {
  return page.evaluate(async ({ base64, split }) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    const width = split ? canvas.width / 2 : canvas.width;
    const panels = [];
    for (let x = 0; x < canvas.width; x += width) {
      const pixels = context.getImageData(x, 0, width, canvas.height).data;
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", pixels)), byte => byte.toString(16).padStart(2, "0")).join("");
      const colors = new Set();
      for (let i = 0; i < pixels.length && colors.size < 32; i += 4) {
        if (pixels[i + 3]) colors.add(pixels[i] * 65536 + pixels[i + 1] * 256 + pixels[i + 2]);
      }
      panels.push({ digest, colors: colors.size });
    }
    return { width: canvas.width, height: canvas.height, panels };
  }, { base64, split });
}

async function exportProject(page) {
  await saved(page);
  await button(page, "更多导出选项").click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: /便携工程包 \(\.voxelproj\)/ }).click();
  return decodeProjectFile(await readFile(await (await download).path()));
}

async function openFixture(browser, base, fixture) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // Keep the acceptance offline apart from the local Studio/relay and OAuth callback.
  await context.route(/^https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(base);
  await saved(page);
  const projectBytes = encodeProjectFile({ sourceProjectId: randomUUID(), sourceRevision: 0, title: fixture.title,
    size: fixture.size, snapshot: new SceneHistory().exportSnapshot(), assets: [], workflowMode: "strict_replication" });
  await page.locator('input[type=file][accept*=".voxelproj"]').setInputFiles({ name: "acceptance.voxelproj",
    mimeType: "application/octet-stream", buffer: Buffer.from(projectBytes) });
  await button(page, "作为独立副本打开").click();
  await expect(page.getByRole("heading", { name: fixture.title, exact: true })).toBeVisible();
  await saved(page);
  let client = await authorizeWorkspace(page, base, fixture.title);
  const tools = (await client.rpc("tools/list", {})).tools.map(tool => tool.name);
  assert.ok(tools.includes("domain_call"));
  assert.ok((await client.read("domain_describe", { domain: "workflow" })).items.some(item => item.action === "attach_reference"));
  assert.ok((await client.read("domain_describe", { domain: "construction" })).items.some(item => item.action === "preview_operations"));

  const state = () => client.read("scene_state");
  const run = async () => (await client.read("domain_call", { domain: "workflow", action: "get", args: {  } })).run;
  const review = (query = {}) => client.read("domain_call", { domain: "workflow", action: "get", args: { review: { scopeId: "root", ...query } } });
  async function runArgs() {
    const { runId, runVersion } = await run();
    return { guards: guards(await state()), runId, expectedRunVersion: runVersion, opId: randomUUID() };
  }
  async function step(nodeId, action = "execute", input = {}, rejection) {
    const result = await client.read("domain_call", { domain: "workflow", action: "step", args: { opId: crypto.randomUUID(), ...await runArgs(), nodeId, action, input, compact: false } }, Boolean(rejection));
    if (rejection) assert.match(result.error?.message ?? "", rejection);
    return result;
  }
  const waitNode = (id, status) => expect.poll(async () => {
    const result = await client.rpc("tools/call", { name: "domain_call", arguments: { domain: "workflow", action: "get", args: {  } } });
    if (result.structuredContent?.error?.message === "工程正在保存，请稍后重试。") return "saving";
    assert.ok(!result.isError, JSON.stringify(result.structuredContent));
    return result.structuredContent.run.nodes[id].status;
  }, { timeout: 15_000 }).toBe(status);
  const workbench = page.getByRole("region", { name: "建筑复刻审图" });
  const gate = id => workbench.getByRole("article", { name: ({ G0: "参考证据", G1: "布局与机位审核", G2: "外观终验与提交" })[id] });
  async function openBoard() {
    if (!await workbench.isVisible()) await button(page.getByRole("navigation", { name: "工作室导航" }), "工作流画板").click();
    await expect(workbench).toBeVisible();
  }
  async function image(request) {
    const { runId } = await run();
    const result = await client.call("domain_call", { domain: "workflow", action: "view", args: { runId, ...request } });
    const [png, metadata] = result.content;
    assert.equal(result.content.length, 2);
    assert.equal(png.type, "image");
    assert.equal(png.mimeType, "image/png");
    assert.equal(metadata.type, "text");
    assert.deepEqual(JSON.parse(metadata.text), result.structuredContent);
    assert.ok(!metadata.text.includes(png.data));
    const details = result.structuredContent;
    assert.equal(details.stage, request.stage);
    assert.equal(details.kind, request.kind);
    assert.equal(details.refId, request.refId);
    assert.equal(details.runId, runId);
    if (request.checkId) assert.equal(details.checkId, request.checkId);
    if (request.guideId) assert.equal(details.guideId, request.guideId);
    const raster = await readRaster(page, png.data, true);
    assert.equal(raster.width, details.panel.width * 2);
    assert.equal(raster.height, details.panel.height);
    assert.ok(raster.panels[0].colors > 4, "reference panel contains actual photographic pixels");
    assert.ok(raster.panels[1].colors > 1, "candidate panel contains rendered geometry");
    assert.notEqual(raster.panels[0].digest, raster.panels[1].digest);
    return raster;
  }

  const source = referenceBytes(fixture.filename);
  assert.equal(sha256(source), fixture.pack.references[0].sha256);
  const initial = await state();
  assert.equal(initial.blockCount, 0);
  const created = await openWorkflow(client, { template: "photo_replica" }, { humanApproval: true });
  assert.equal((await run()).preset, "replication");
  assert.equal(created.run.currentInstance, "ref.photo");
  const beforePreview = await state();
  const preview = await client.read("domain_call", { domain: "program", action: "preview", args: { opId: crypto.randomUUID(), guards: guards(beforePreview), label: "Strict overlay probe", code: "voxel.scope('plot', () => voxel.block(0, 0, 0, 'minecraft:stone'));" } });
  assert.equal(preview.previewOnly, true);
  assert.equal(preview.applied, false);
  assert.equal(preview.changes.added, 1);
  const deniedCommit = await client.read("edit_commit", { opId: crypto.randomUUID(), previewId: preview.previewId }, true);
  assert.match(deniedCommit.error.message, /strict replication/i);
  const afterPreview = await state();
  assert.equal(afterPreview.revision, beforePreview.revision);
  assert.equal(afterPreview.blockCount, beforePreview.blockCount);
  console.log("Strict program overlay staged through MCP and could not be committed outside the workflow.");
  const attachment = { image: { base64: source.toString("base64"), facing: "front" } };
  const { asset } = await client.read("domain_call", { domain: "workflow", action: "attach_reference", args: { opId: crypto.randomUUID(), ...await runArgs(), ...attachment } });
  const refId = asset.refId;
  assert.deepEqual([asset.width, asset.height], [fixture.pack.references[0].width, fixture.pack.references[0].height]);
  assert.equal(asset.nodeId, "reference");
  const pack = { ...fixture.pack,
    references: [{ ...fixture.pack.references[0], refId, sha256: asset.sha256 }],
    checklist: fixture.pack.checklist.map(item => ({ ...item, refId })),
  };
  await step("ref.photo", "configure", { operation: "reference", budgets: [], pack: { ...pack,
    references: [{ ...pack.references[0], sha256: "0".repeat(64) }] } }, /metadata does not match/i);
  await step("ref.photo", "configure", { operation: "reference", pack, budgets: [] });
  assert.equal((await review()).gate, "G0");
  await step("ref.photo", "approve", { operation: "G0" }, /trusted human/i);

  await openBoard();
  const photo = gate("G0").getByRole("img", { name: /参考照片/ });
  await expect(photo).toBeVisible();
  const presentedPhoto = (await photo.getAttribute("src")).split(",", 2)[1];
  assert.equal(sha256(Buffer.from(presentedPhoto, "base64")), asset.sha256);
  // Studio canonicalizes uploaded PNGs. Compare decoded source pixels in
  // addition to binding the bytes that the relay and project storage report.
  assert.deepEqual(await readRaster(page, presentedPhoto), await readRaster(page, attachment.image.base64));
  await button(gate("G0"), "批准并锁定参考").click();
  await expect(page.locator('[data-workflow-node="ref.photo"]')).toContainText("已批准");
  const lateAttach = await client.read("domain_call", { domain: "workflow", action: "attach_reference", args: { opId: crypto.randomUUID(), ...await runArgs(), ...attachment } }, true);
  assert.match(lateAttach.error?.message ?? "", /frozen by G0/i);
  assert.deepEqual((await review()).pack, pack);
  await step("plan.brief", "execute", { useExample: true });
  await step("palette.roles", "execute", { useExample: true });
  await waitNode("palette.roles", "succeeded");

  return { context, page, errors, state, run, review, step, waitNode, gate, workbench, image, refId, asset, pack, presentedPhoto,
    async readRegion(from, to) {
      return client.read("scene_read_blocks", { revision: (await state()).revision, box: { from, to } });
    },
    async strictWriteDenied() {
      const before = await state();
      const result = await client.read("domain_call", { domain: "construction", action: "preview_operations", args: { opId: crypto.randomUUID(), guards: guards(before), label: "Outside the approved workflow", operations: [{ type: "set", from: { x: 0, y: 0, z: 0 }, block: "gold_block" }] } }, true);
      assert.match(result.error?.message ?? "", /strict replication/i);
      const after = await state();
      assert.equal(after.revision, before.revision);
      assert.equal(after.blockCount, before.blockCount);
    },
    async reopenBoard() {
      const toast = button(page, "关闭消息");
      if (await toast.isVisible()) await toast.click();
      await button(page, "收起工作流画板").click();
      await openBoard();
    },
    async reload() {
      await page.reload();
      await saved(page);
      client = await authorizeWorkspace(page, base, fixture.title);
      await openBoard();
    },
  };
}

async function proposeLayout(studio, layout) {
  const camera = { ...layout.camera, refId: studio.refId };
  const proposed = await studio.step("plan.macro", "execute", { macro: layout.macro });
  assert.equal(proposed.run.nodes["plan.macro"].status, "awaiting_review", proposed.run.nodes["plan.macro"].error);
  await studio.step("plan.macro", "configure", { operation: "camera", camera });
  const review = await studio.review();
  assert.equal(review.gate, "G1");
  assert.deepEqual(review.camera, camera);
  await studio.reopenBoard();
  return review;
}

async function previewLayout(studio) {
  const stage = studio.gate("G1");
  await button(stage, "预览低模对照").click();
  await expect(stage.getByRole("img", { name: "候选渲染" })).toBeVisible({ timeout: 30_000 });
  return button(stage, "冻结机位并批准布局");
}

async function build(studio, jobs) {
  const before = await studio.state();
  const built = await studio.step("build.shell", "execute", { jobs, autoConnect: false });
  assert.equal(built.run.nodes["build.shell"].status, "awaiting_review", built.run.nodes["build.shell"].error);
  assert.equal(built.run.currentInstance, "review.g2");
  assert.equal(built.run.artifacts["build.shell"].candidate.engine, "scoped_v2");
  assert.equal(built.run.artifacts["build.shell"].candidate.accepted, false);
  assert.equal((await studio.state()).revision, before.revision, "construction stays in the candidate");
  const inspected = await studio.step("review.g2");
  assert.equal(inspected.run.nodes["review.g2"].status, "awaiting_review", inspected.run.nodes["review.g2"].error);
  assert.equal(inspected.run.artifacts["review.g2"].report.coverage.complete, true);
  return studio.review();
}

function receiptFor(review, pack) {
  return { version: 1, scopeId: "root", hashes: review.hashes, items: review.items.map(({ item }) => ({
    checkId: item.checkId, refBox: item.refBox, candBox: smallCrop,
    expected: pack.overrides.find(override => override.checkId === item.checkId)?.expected ?? item.expected,
    observed: { kind: item.expected.kind, value: item.expected.value }, verdict: "pass", route: { kind: "none" },
  })) };
}

async function reviewOnBoard(studio, review) {
  const gate = studio.gate("G2");
  for (const { item, critic } of review.items) {
    await gate.getByRole("button", { name: new RegExp(`^${item.label}(?: |$)`) }).click();
    const editor = gate.getByRole("group", { name: `${item.priority} · ${item.label}`, exact: true });
    await button(editor, "读取对照图").click();
    await expect(editor.getByRole("img", { name: "候选渲染" })).toBeVisible({ timeout: 30_000 });
    await button(editor, critic ? "使用独立审图证据框" : "选取整个候选面板").click();
    await button(editor, "确认本项审阅").click();
  }
  await expect(gate.getByRole("status").filter({ hasText: "已审阅" })).toHaveText(`已审阅 ${review.total}/${review.total} 项`);
  return button(gate, "批准并提交外壳");
}

async function approveAndVerify(studio, fixture, review) {
  const before = await studio.state();
  const approve = await reviewOnBoard(studio, review);
  await expect(approve).toBeEnabled();
  await approve.click();
  await studio.waitNode("review.g2", "succeeded");
  await expect(studio.page.locator('[data-workflow-node="review.g2"]')).toHaveAttribute("data-workflow-status", "succeeded");
  assert.ok((await studio.state()).revision > before.revision);
  assert.equal((await studio.run()).currentInstance, null);

  await studio.reload();
  const persisted = await studio.review();
  assert.deepEqual(persisted.hashes, review.hashes);
  assert.deepEqual(persisted.pack, studio.pack);
  assert.deepEqual(persisted.camera, { ...fixture.layout.camera, refId: studio.refId });
  assert.equal(persisted.gate, null);
  assert.equal(persisted.mode, "strict_replication");
  assert.ok(persisted.items.every(row => row.evidence?.verdict === "pass"));
  await studio.strictWriteDenied();
  const archive = await exportProject(studio.page);
  assert.equal(archive.workflowMode, "strict_replication");
  assert.equal(archive.referenceAssets.length, 1);
  assert.equal(archive.referenceAssets[0].refId, studio.refId);
  assert.equal(archive.referenceAssets[0].base64, studio.presentedPhoto);
  assert.equal(archive.referenceAssets[0].sha256, studio.asset.sha256);
  const history = SceneHistory.fromSnapshot(archive.snapshot);
  const { scopeLock, shellLock, ownership } = history.workflowState();
  const ids = [...new Set(fixture.correctCells.map(cell => partId(cell.group)))].sort();
  assert.deepEqual(scopeLock, { scopeId: "root", baseMarker: shellLock.baseMarker, partIds: ids });
  assert.ok(scopeLock.baseMarker);
  assert.deepEqual(ownership.map(part => part.partId).sort(), ids);
  assert.ok(ownership.every(part => part.engineVersion === "scoped_v2"));
  assert.equal(history.blocks().length, fixture.correctCells.length);
  assert.equal((await studio.state()).blockCount, fixture.correctCells.length);
  assert.deepEqual(studio.errors, []);
}

async function testHall(browser, base) {
  const fixture = hallFixture();
  const studio = await openFixture(browser, base, fixture);
  await studio.strictWriteDenied();

  const wrong = await proposeLayout(studio, fixture.wrongLayout);
  const wrongRows = byCheck(wrong);
  const discrepancies = [
    { id: "pitched-portico", observed: { kind: "enum", value: "flat" }, repaired: { kind: "enum", value: "gable" },
      guideIds: [hallRoof], targets: [partId(hallRoof)] },
    { id: "independent-posts", observed: { kind: "count", value: 4 }, repaired: { kind: "count", value: 2 },
      guideIds: [hallPosts], targets: [partId(hallPosts)] },
    { id: "narrow-stair", observed: { kind: "ratio", value: 29 / 57 }, repaired: { kind: "ratio", value: 15 / 57 },
      guideIds: [hallStairs, hallFacade], targets: [partId(hallFacade), partId(hallStairs)] },
  ];
  for (const { id, observed, guideIds } of discrepancies) {
    const result = wrongRows.get(id).evidence;
    assert.equal(result.verdict, "fail");
    assert.deepEqual(result.observed, observed);
    assert.deepEqual(result.route, { kind: "Layout", guideIds });
  }
  const refId = studio.refId;
  const g1Pair = await studio.image({ stage: "G1", kind: "pair", refId });
  const g1Crop = await studio.image({ stage: "G1", kind: "crop", refId, checkId: "pitched-portico", guideId: hallRoof });
  assert.ok(g1Crop.width < g1Pair.width || g1Crop.height < g1Pair.height);
  const approveWrong = await previewLayout(studio);
  const beforeWrong = await studio.state();
  await approveWrong.click();
  await expect(studio.page.getByRole("alert").filter({ hasText: /P0 blockers/i })).toBeVisible();
  assert.equal((await studio.run()).nodes["plan.macro"].status, "awaiting_review");
  assert.equal((await studio.state()).revision, beforeWrong.revision);

  await button(studio.gate("G1"), "回退布局").click();
  await button(studio.gate("G1"), "确认回退布局").click();
  await studio.waitNode("plan.macro", "ready");
  const corrected = await proposeLayout(studio, fixture.layout);
  assert.ok(corrected.items.every(row => row.evidence.verdict === "pass"));
  assert.deepEqual(byCheck(corrected).get("narrow-stair").evidence.observed, { kind: "ratio", value: 30 / 115 });
  await studio.step("plan.macro", "approve", { operation: "G1", camera: corrected.camera, budgets: [], confirmExpansion: false }, /trusted human/i);
  await (await previewLayout(studio)).click();
  await studio.waitNode("plan.macro", "succeeded");

  const failed = await build(studio, scopedJobs(fixture.layout.macro, fixture.wrongCells));
  assert.equal(failed.gate, "G2");
  const oldReceipt = receiptFor(failed, studio.pack);
  await studio.step("review.g2", "configure", { operation: "evidence", receipt: oldReceipt });
  const wrongEvidence = await studio.review();
  const measured = byCheck(wrongEvidence);
  for (const { id, observed, targets } of discrepancies) {
    const result = measured.get(id).evidence;
    assert.deepEqual(result.observed, observed, id);
    assert.equal(result.verdict, "fail", `${id}: a builder's claimed pass cannot replace measured geometry`);
    assert.deepEqual(result.route, { kind: "Build", partIds: targets }, id);
  }
  const wrongPair = await studio.image({ stage: "Check-2", kind: "pair", refId });
  const wrongCrop = await studio.image({ stage: "Check-2", kind: "crop", refId, checkId: "pitched-portico" });
  assert.ok(wrongCrop.width < wrongPair.width || wrongCrop.height < wrongPair.height);
  assert.equal((await studio.state()).blockCount, 0);

  await expect(await reviewOnBoard(studio, wrongEvidence)).toBeDisabled();
  await expect(studio.gate("G2").getByRole("status").filter({ hasText: "仍有 3 项 P0" })).toBeVisible();
  let accepted = wrongEvidence;
  for (const [index, { id, targets }] of discrepancies.entries()) {
    const gate = studio.gate("G2");
    await gate.getByRole("button", { name: new RegExp(`^${id}(?: |$)`) }).click();
    await expect(gate.getByText(`返工目标 · 施工部件 · ${targets.join("、")}`, { exact: true })).toBeVisible();
    await button(gate, "按本项证据定向返工").click();
    await studio.waitNode("build.shell", "ready");
    assert.deepEqual((await studio.run()).nodes["build.shell"].stalePartIds, targets);
    const jobs = scopedJobs(fixture.layout.macro, fixture.correctCells.filter(cell => targets.includes(partId(cell.group))));
    const repaired = await build(studio, jobs);
    assert.notEqual(repaired.hashes.candidateHash, accepted.hashes.candidateHash);
    accepted = repaired;
    const rows = byCheck(accepted);
    for (const [checkIndex, check] of discrepancies.entries()) {
      const result = rows.get(check.id).evidence;
      const fixed = checkIndex <= index;
      assert.deepEqual(result.observed, fixed ? check.repaired : check.observed, check.id);
      assert.equal(result.verdict, fixed ? "pass" : "fail", check.id);
      assert.deepEqual(result.route, fixed ? { kind: "none" } : { kind: "Build", partIds: check.targets }, check.id);
    }
  }
  const nextReceipt = receiptFor(accepted, studio.pack);
  const beforeInvalid = (await studio.run()).runVersion;
  await studio.step("review.g2", "configure", { operation: "evidence", receipt: oldReceipt }, /stale replication receipt/i);
  await studio.step("review.g2", "configure", { operation: "evidence", receipt: { ...nextReceipt, items: [] } }, /receipt\.items/i);
  await studio.step("review.g2", "configure", { operation: "evidence", receipt: { ...nextReceipt, items: nextReceipt.items.slice(1) } }, /missing P0 evidence/i);
  await studio.step("review.g2", "approve", { operation: "G2", receipt: nextReceipt }, /trusted human/i);
  assert.equal((await studio.run()).runVersion, beforeInvalid);
  const repairedPair = await studio.image({ stage: "Check-2", kind: "pair", refId });
  assert.notEqual(repairedPair.panels[1].digest, wrongPair.panels[1].digest);
  await approveAndVerify(studio, fixture, accepted);
  const roof = await studio.readRegion({ x: 47, y: 25, z: 125 }, { x: 47, y: 30, z: 125 });
  assert.deepEqual(roof.blocks, [[47, 30, 125, "dark_prismarine"]]);
  await studio.context.close();
  console.log("Swasey Hall measured a flat roof, four posts and a 29/57 stair span at G1 and Check-2, then committed G2 with a gable, two posts and a 15/57 stair span.");
}

async function testPavilion(browser, base) {
  const fixture = pavilionFixture();
  const studio = await openFixture(browser, base, fixture);
  const layout = await proposeLayout(studio, fixture.layout);
  const checks = byCheck(layout);
  assert.equal(checks.get("hip-roof").evidence.observed.value, "hip");
  assert.equal(checks.get("octagonal-posts").evidence.observed.value, 8);
  assert.equal(checks.get("narrow-platform-entry").evidence.observed.value, 5 / 23);
  await (await previewLayout(studio)).click();
  await studio.waitNode("plan.macro", "succeeded");
  const pending = await build(studio, scopedJobs(fixture.layout.macro, fixture.correctCells));
  const claim = receiptFor(pending, studio.pack);
  claim.items.find(item => item.checkId === "eave-count").observed.value = 2;
  await studio.step("review.g2", "configure", { operation: "evidence", receipt: claim });
  assert.equal(byCheck(await studio.review()).get("eave-count").evidence.verdict, "unknown");

  const packet = await studio.review({ critic: true });
  assert.equal(packet.total, 1);
  assert.deepEqual(packet.items.map(row => row.item.checkId), ["eave-count"]);
  assert.equal(packet.items[0].item.expected.value, 2);
  for (const key of ["pack", "assets", "run", "candidate", "jobs"]) assert.ok(!(key in packet));
  const view = packet.views[0].request;
  assert.equal(view.packetId, packet.packetId);
  await studio.image(view);
  await studio.step("review.g2", "configure", { operation: "critic", receipt: { packetId: packet.packetId, scopeId: "root", hashes: packet.hashes,
    items: [{ checkId: "eave-count", observed: { kind: "count", value: 2 }, candBox: fullPanel }] } }, /trusted human/i);

  await button(studio.gate("G2"), "进入独立审图").click();
  const critic = studio.gate("G2").getByRole("region", { name: "独立审图" });
  await button(critic, "读取对照图").click();
  await expect(critic.getByRole("img", { name: "候选渲染" })).toBeVisible({ timeout: 30_000 });
  await button(critic, "选取整个候选面板").click();
  await critic.getByRole("checkbox", { name: "记录实测值" }).check();
  await critic.getByRole("spinbutton", { name: "观察数值" }).fill("2");
  await button(critic, "确认本项审阅").click();
  await button(critic, "提交独立审图").click();
  await expect(critic).toBeHidden();
  const checked = await studio.review();
  assert.deepEqual(byCheck(checked).get("eave-count").critic.observed, { kind: "count", value: 2 });
  await approveAndVerify(studio, fixture, checked);
  await studio.context.close();
  console.log("Xingting committed its independently reviewed two-eave adaptation with a persisted root scope lock.");
}

test("synthetic architectural references through Studio and the authenticated workflow relay", { timeout: 180_000 }, async t => {
  await withStudioBrowser(async (browser, base) => {
    await t.test("Swasey Hall blocks the historical discrepancies and commits three targeted repairs", () => testHall(browser, base));
    await t.test("Xingting commits a smaller scene after a separate semantic P0 review", () => testPavilion(browser, base));
  });
});
