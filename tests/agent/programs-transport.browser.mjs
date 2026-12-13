import { writeVerifyMarker } from "../verify-marker.mjs";
import assert from "node:assert/strict";
import { authorizeWorkspace, button, expect, saved, withStudioBrowser } from "./browser-harness.mjs";

await withStudioBrowser(async (browser, base) => {
  const page = await (await browser.newContext()).newPage();
  await page.goto(base);
  await saved(page);
  const title = await page.locator("h1").first().textContent();
  const { call, read } = await authorizeWorkspace(page, base, title);
  const guards = ({ projectId, revision, contextRevision }) => ({
    projectId, revision, contextRevision,
  });
  const discover = args => call("domain_call", { domain: "program", action: "capabilities", args });
  const index = await discover({});
  const capabilities = index.structuredContent;
  assert.equal(capabilities.limits.maxSourceCharacters, 160_000);
  assert.equal(capabilities.limits.maxBlocks, 10_000_000);
  assert.equal(capabilities.limits.maxPlotCells, 67_108_864);
  assert.equal(capabilities.engine, "scoped_v2");
  assert.deepEqual(capabilities.topicIndex.curves.methods,
    ["voxel.line", "voxel.bezier", "voxel.catenary", "voxel.arch", "voxel.helix"]);
  assert.deepEqual(capabilities.topicIndex.circulation.methods, ["voxel.stairRun"]);
  const one = await discover({ topic: "curves" });
  assert.deepEqual(Object.keys(one.structuredContent.topics), ["curves"]);
  const { curves, ...remaining } = capabilities.topicIndex;
  assert.deepEqual(one.structuredContent.topicIndex, remaining);
  assert.ok(one.structuredContent.topics.curves.api["voxel.bezier(points,state,options?)"]);
  const four = await discover({ topics: ["surface", "shells", "curves", "core"] });
  assert.deepEqual(Object.keys(four.structuredContent.topics), ["core", "curves", "shells", "surface"]);
  assert.deepEqual(four.structuredContent.topicIndex, { circulation: capabilities.topicIndex.circulation });
  assert.equal(four.structuredContent.topics.shells.faceLoft.recipe, "staggered_tower_windows");
  assert.equal(four.structuredContent.topics.shells.fieldShell.recipe, "hip_roof_skylight");
  assert.ok(four.structuredContent.topics.shells.api["voxel.fieldShell(source,options)"]);
  assert.ok(four.structuredContent.topics.core.recipes.includes("mirrored_arcade_ring"));
  assert.deepEqual(four.structuredContent.topics.surface.recipes, ["masonry_glyph"]);
  const circulation = await discover({ topic: "circulation" });
  assert.deepEqual(Object.keys(circulation.structuredContent.topics), ["circulation"]);
  assert.ok(circulation.structuredContent.topics.circulation.api["voxel.stairRun(path,options)"]);
  const fourWithCirculation = await discover({ topics: ["circulation", "shells", "curves", "core"] });
  assert.deepEqual(Object.keys(fourWithCirculation.structuredContent.topics), ["circulation", "core", "curves", "shells"]);
  assert.deepEqual(fourWithCirculation.structuredContent.topicIndex, { surface: capabilities.topicIndex.surface });
  const measured = [[index, 0], [one, 1], [four, 4], [circulation, 1], [fourWithCirculation, 4]];
  console.log("E_MCP_CAPABILITY_BYTES " + JSON.stringify(measured.map(([result, requestedTopics]) => ({
    requestedTopics,
    structuredContentBytes: Buffer.byteLength(JSON.stringify(result.structuredContent)),
    resultBytes: Buffer.byteLength(JSON.stringify(result)),
  }))));
  const examples = await read("domain_call", { domain: "program", action: "example", args: {  } });
  const describeExamples = await read("domain_describe", { domain: "program", action: "example" });
  assert.deepEqual(describeExamples.inputSchema.properties.id.enum, examples.examples.map(({ id }) => id));
  assert.ok(examples.examples.every(entry => entry.engine === "scoped_v2"));
  assert.ok(examples.examples.some(entry => entry.id === "standalone_plot"));
  assert.ok(examples.examples.some(entry => entry.engine === "scoped_v2" && entry.id === "lantern_pavilion"));
  assert.ok(examples.examples.some(entry => entry.engine === "scoped_v2" && entry.id === "switchback_stair" && entry.fixture.delivery.kind === "walkable"));
  for (const { id, engine, sourceCharacters } of examples.examples) {
    const example = await read("domain_call", { domain: "program", action: "example", args: { id } });
    assert.equal(example.engine, engine);
    assert.equal(example.code.length, sourceCharacters);
  }

  const { recipe: loftRecipe } = four.structuredContent.topics.shells.faceLoft;
  const example = await read("domain_call", { domain: "program", action: "example", args: { id: loftRecipe } });
  assert.equal(example.engine, "scoped_v2");
  assert.match(example.code, /join:"face"/);
  const { recipe: roofRecipe } = four.structuredContent.topics.shells.fieldShell;
  const roof = await read("domain_call", { domain: "program", action: "example", args: { id: roofRecipe } });
  assert.equal(roof.engine, "scoped_v2");
  assert.match(roof.code, /voxel\.fieldShell\(/);
  assert.match(roof.code, /mode:"forms"/);

  const state = await read("scene_state");
  const prefix = "voxel.box(0,0,0,2,0,1,'minecraft:quartz_block');";
  const code = prefix + "/*" + "x".repeat(160_000 - prefix.length - 4) + "*/";
  const preview = await read("domain_call", { domain: "program", action: "preview", args: { opId: crypto.randomUUID(), guards: guards(state), code, seed: 42, label: "Max source" } });
  assert.equal(preview.applied, false);
  assert.equal(preview.revision, state.revision);
  assert.equal((await read("scene_state")).revision, state.revision);
  assert.equal(preview.changes.added, 6);
  const inspected = await read("scene_inspect", { revision: preview.revision, previewId: preview.previewId });
  assert.equal(inspected.blockCount, state.blockCount + 6);
  const commitInput = { opId: "max-source-commit", previewId: preview.previewId };
  const committed = await read("edit_commit", commitInput);
  assert.equal(committed.applied, true);
  assert.equal(committed.revision, state.revision + 1);
  assert.equal(committed.receipt.changed, 7);
  assert.equal(committed.changes.added, 6);
  const replay = await read("edit_commit", commitInput);
  assert.deepEqual(replay, { ...committed, receipt: { ...committed.receipt, replayed: true } });
  assert.deepEqual(await read("edit_receipt", { opId: commitInput.opId }), committed.receipt);
  const recipe = await read("domain_call", { domain: "program", action: "recipe", args: {} });
  assert.equal(recipe.recipe.code.length, 160_000);
  assert.equal(recipe.recipe.code, code);
  assert.deepEqual(recipe.recipe.parts.map(part => part.name), ["build"]);

  const upload = JSON.stringify({ format: "gmv1", palette: ["glass"], parts: ["Transport Sill"], runs: [[0,1,0,2,0,0]] });
  const firstChunk = upload + " ".repeat(600_000 - upload.length);
  const tail = await read("domain_call", { domain: "project", action: "upload_chunk", args: { opId: crypto.randomUUID(), uploadId: "max-chunk", index: 1, total: 2, data: " " } });
  assert.deepEqual(tail.missing, [0]);
  const head = await read("domain_call", { domain: "project", action: "upload_chunk", args: { opId: crypto.randomUUID(), uploadId: "max-chunk", index: 0, total: 2, data: firstChunk } });
  assert.deepEqual(head.missing, []);
  assert.equal((await read("scene_state")).revision, committed.revision);
  const imported = await read("domain_call", { domain: "project", action: "preview_import", args: {
    opId: "max-chunk-preview", guards: guards(committed), uploadId: "max-chunk", label: "Max chunk",
  } });
  assert.equal(imported.applied, false);
  assert.equal(imported.imported, 2);
  assert.equal(imported.revision, committed.revision);
  assert.equal((await read("scene_state")).revision, committed.revision);
  const old = await read("edit_commit", { opId: "expired-candidate", previewId: preview.previewId }, true);
  assert.equal(old.error.code, "preview_expired");
  const proposal = page.getByRole("article", { name: "建造改动预览" });
  await expect(proposal).toContainText("改动 2 格 · 放置 2");
  await button(proposal, "应用改动").click();
  const receipt = page.locator(".agent-receipt");
  await expect(receipt).toHaveText(`已应用 2 格 · 工程修订 ${committed.revision} → ${committed.revision + 1}`);
  const opId = await receipt.getAttribute("data-op-id");
  const applied = await read("edit_commit", { opId, previewId: imported.previewId });
  assert.equal(applied.receipt.replayed, true);
  assert.equal(applied.receipt.changed, 3, "two cells and one part in the stored operation");
  assert.equal(applied.revision, committed.revision + 1);
  assert.equal(applied.imported, 2);
  assert.equal((await read("scene_state")).blockCount, committed.blockCount + 2);
  assert.equal((await read("edit_discard", { opId: "discard-committed", previewId: imported.previewId }, true)).error.code, "preview_expired");
  await read("domain_call", { domain: "history", action: "checkout", args: {
    opId: "undo-max-chunk", guards: guards(applied), position: committed.history.cursor,
  } });
  const reverted = await read("scene_state");
  assert.equal(reverted.history.cursor, committed.history.cursor);
  assert.equal(reverted.history.length, applied.history.length);
  assert.equal((await read("domain_call", { domain: "program", action: "recipe", args: {} })).recipe.code, code);
  await expect(page.locator(".save-status")).toHaveText("已存于本机");
  console.log("MCP construction compatibility: 160,000-character program and recipe, 600,000-character out-of-order upload, and a GMV1 UI receipt of two cells for an operation changing two cells and one part.");
});

await writeVerifyMarker(import.meta.url);
