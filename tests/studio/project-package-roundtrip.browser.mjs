import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { plannedWholeGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import { createTemplateGraph } from "../../packages/core/src/workflowTemplates.ts";
import { decodeProjectFile, encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { decodeBlueprint } from "../../packages/schematic/src/exchange.ts";
import { projectSnapshot } from "../../apps/studio/src/projectPersistenceProtocol.ts";
import { authorizeWorkspace, button, expect, saved, withStudioBrowser } from "../agent/browser-harness.mjs";
import { writeVerifyMarker } from "../verify-marker.mjs";
import { archiveEvidence, digest, jsonBytes, replay, roundtripOutput, sceneAtCursor, sha,
  timelineEvidence } from "./project-package-evidence.mjs";

const suiteId = "project-package-roundtrip-browser";
const output = await roundtripOutput(suiteId);
async function project(browser, base, title, strict = false) {
  const context = await browser.newContext({ viewport: { width: 1680, height: 1000 } });
  const page = await context.newPage();
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await page.goto(base);
  await saved(page);
  if (strict) {
    const bytes = encodeProjectFile({ sourceProjectId: randomUUID(), sourceRevision: 0, title,
      size: { width: 16, height: 12, length: 16 }, snapshot: new SceneHistory().exportSnapshot(),
      assets: [], workflowMode: "strict_replication" });
    await page.locator('input[type=file][accept*=".voxelproj"]').setInputFiles({ name: "strict.voxelproj",
      mimeType: "application/octet-stream", buffer: Buffer.from(bytes) });
    await button(page, "作为独立副本打开").click();
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  } else {
    await button(page, "新建建筑").click();
    await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill(title);
    await button(page, "创建工程").click();
  }
  await saved(page);
  const client = await authorizeWorkspace(page, base, title);
  return { page, context, client };
}
async function guards(client) {
  return (await client.read("scene_state")).guards;
}
async function create(client, graph, expectedError = false, options = {}) {
  return client.read("domain_call", { domain: "workflow", action: "create", args: { opId: crypto.randomUUID(), guards: await guards(client), graph: typeof graph === "string" ? { template: graph } : graph, ...options } }, expectedError);
}
async function step(client, nodeId, action = "execute", input = {}) {
  const { run } = await client.read("domain_call", { domain: "workflow", action: "get", args: {  } });
  return client.read("domain_call", { domain: "workflow", action: "step", args: { guards: await guards(client), runId: run.runId, expectedRunVersion: run.runVersion, nodeId, action, input, compact: false, opId: randomUUID() } });
}

// Independent source for the scene expectation: read the saved head/base/edit
// chain before pressing Export, and replay it through the normal persistence reader.
async function storedHistory(page, id) {
  const rows = await page.evaluate(async id => {
    const read = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await read(indexedDB.open("archivox-2-projects"));
    try {
      const tx = db.transaction(["projects", "projectBases", "projectEdits"], "readonly");
      const head = await read(tx.objectStore("projects").get(id));
      const [base, edits] = await Promise.all([read(tx.objectStore("projectBases").get(head.baseId)),
        read(tx.objectStore("projectEdits").index("baseId").getAll(head.baseId))]);
      return { head, base, edits };
    } finally { db.close(); }
  }, id);
  return projectSnapshot(rows);
}

async function upload(page, file, confirmation) {
  await saved(page);
  const choosing = page.waitForEvent("filechooser");
  await button(page, "导入蓝图或工程包").click();
  await (await choosing).setFiles(file);
  await button(page, confirmation).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await saved(page);
}

async function download(page, name, kind = "voxelproj") {
  await saved(page);
  await button(page, "更多导出选项").click();
  const downloading = page.waitForEvent("download");
  await page.getByRole("dialog").getByRole("button", { name: new RegExp("\\(\\." + kind + "\\)") }).click();
  const path = join(output, name + "." + kind);
  await (await downloading).saveAs(path);
  const bytes = await readFile(path);
  return { path, bytes };
}

async function reopenWorkflow(browser, base, archive, expected) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(base);
    await upload(page, archive, "作为独立副本打开");
    const reopened = decodeProjectFile((await download(page, "workflow-reopened")).bytes);
    assert.notEqual(reopened.sourceProjectId, expected.sourceProjectId);
    assert.deepEqual(reopened, { ...expected, sourceProjectId: reopened.sourceProjectId, sourceRevision: 1 });
    const history = SceneHistory.fromSnapshot(expected.snapshot);
    assert.ok(history.undo());
    await button(page, "撤销").click();
    const undo = decodeProjectFile((await download(page, "workflow-undo")).bytes);
    assert.deepEqual(undo, { ...reopened, sourceRevision: 2, snapshot: history.exportSnapshot() });

    await page.reload();
    await saved(page);
    await button(page, "重做").click();
    const redo = decodeProjectFile((await download(page, "workflow-redo")).bytes);
    assert.ok(history.redo());
    assert.deepEqual(redo, { ...reopened, sourceRevision: 3, snapshot: history.exportSnapshot() });
    return { reopenedProjectId: reopened.sourceProjectId, reopenedSnapshotSha256: digest(reopened.snapshot),
      undoCursor: undo.snapshot.cursor, undoSnapshotSha256: digest(undo.snapshot),
      redoCursor: redo.snapshot.cursor, redoSnapshotSha256: digest(redo.snapshot) };
  } finally {
    await context.close();
  }
}

async function workflowRoundtrip(browser, base) {
  const title = "Workflow package round trip";
  const { page, context, client } = await project(browser, base, title);
  const initial = await create(client, plannedWholeGraph(), false, { humanApproval: true });
  await page.reload();
  await saved(page);
  const resumed = await authorizeWorkspace(page, base, title);
  const { run } = await resumed.read("domain_call", { domain: "workflow", action: "get", args: {  } });
  assert.equal(run.runId, initial.run.runId);
  assert.equal(run.currentInstance, "plan.plot");
  const delivery = { kind: "walkable", entry: [1, 1, 2], targets: [{ id: "study", name: "书房", feet: [3, 1, 2] }] };
  const plan = await step(resumed, "plan.plot", "execute", { delivery });
  assert.equal(plan.run.nodes["plan.plot"].status, "awaiting_review");
  const nav = page.getByRole("navigation", { name: "工作室导航" });
  await button(nav, "工作流画板").click();
  const card = page.locator('[data-workflow-node="plan.plot"]');
  await button(card, "确认地块规划").click();
  await expect(card).toHaveAttribute("data-workflow-status", "succeeded");
  const jobs = [
    { partId: "wall", code: 'voxel.box(0,0,0,5,0,5,"stone"); voxel.box(1,1,4,4,5,4,"oak_log[axis=y]");' },
    { partId: "roof", code: 'voxel.box(0,6,3,6,6,5,"oak_planks");' },
  ];
  const built = await step(resumed, "build.whole", "execute", { jobs });
  assert.equal(built.run.nodes["build.whole"].status, "awaiting_review");
  assert.ok(built.run.artifacts["build.whole"].candidate.candidateId);
  const { run: inspected } = await step(resumed, "review.finish");
  const { report } = inspected.artifacts["review.finish"];
  assert.equal(report.verdict.eligible, true);
  assert.equal(report.assessment.reached, 1);
  const accepted = await step(resumed, "review.finish", "approve", { candidateId: report.candidateId, verdict: "pass" });
  assert.equal(accepted.status, "succeeded");
  const approvedDelivery = accepted.run.artifacts["plan.plot"].delivery;
  assert.deepEqual(approvedDelivery, delivery);
  const state = await guards(resumed);
  const expected = await storedHistory(page, state.projectId);
  await button(nav, "建筑").click();
  const { path: archive, bytes } = await download(page, "workflow");
  const releaseProject = decodeProjectFile(bytes);
  const evidence = archiveEvidence(bytes);
  assert.equal(evidence.version, 5);
  assert.equal(releaseProject.sourceProjectId, state.projectId);
  assert.equal(releaseProject.sourceRevision, state.revision);
  assert.deepEqual(releaseProject.snapshot, expected);
  const timeline = replay(expected);
  assert.deepEqual(replay(releaseProject.snapshot), timeline);
  const scene = sceneAtCursor(SceneHistory.fromSnapshot(expected));
  assert.deepEqual(scene.workflow.ownership.map(owner => owner.partId).sort(), ["roof", "wall"]);
  const targets = join(output, "targets.json"), reportPath = join(output, "report.json");
  await writeFile(targets, JSON.stringify(approvedDelivery, null, 2) + "\n");
  const cli = fileURLToPath(new URL("../../apps/cli/voxel.mjs", import.meta.url));
  execFileSync(process.execPath, [cli, "inspect", archive, "--targets", targets, "--out", reportPath], { stdio: "inherit" });
  const reportBytes = await readFile(reportPath), inspectedFile = JSON.parse(reportBytes);
  assert.equal(inspectedFile.projectFileHash, evidence.archiveSha256);
  assert.equal(inspectedFile.projectId, releaseProject.sourceProjectId);
  assert.equal(inspectedFile.revision, releaseProject.sourceRevision);
  assert.equal(inspectedFile.verdict.walkStatus, "passed");
  assert.equal(inspectedFile.verdict.eligible, true);
  assert.equal(inspectedFile.assessment.reached, approvedDelivery.targets.length);
  assert.deepEqual(inspectedFile.assessment.targets.map(target => target.id), approvedDelivery.targets.map(target => target.id));
  await context.close();
  const reopened = await reopenWorkflow(browser, base, archive, releaseProject);
  return { ...evidence, ...reopened, runId: run.runId, projectId: releaseProject.sourceProjectId, revision: releaseProject.sourceRevision,
    snapshotSha256: digest(expected), cursor: expected.cursor, timeline: timelineEvidence(timeline),
    ownershipSha256: digest(scene.workflow.ownership), ownership: scene.workflow.ownership.map(owner =>
      ({ partId: owner.partId, spans: owner.spans.length, sha256: digest(owner) })),
    targetsSha256: sha(await readFile(targets)), reportSha256: sha(reportBytes), reportArchiveSha256: inspectedFile.projectFileHash,
    verdict: inspectedFile.verdict.walkStatus, reached: inspectedFile.assessment.reached,
    targetIds: inspectedFile.assessment.targets.map(target => target.id) };
}

async function genMcRoundtrip(browser, base) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const fixture = JSON.parse(await readFile(new URL("../../packages/schematic/test/fixtures/genmc-official.json", import.meta.url)));
    fixture.privateConversation = "external-file-metadata";
    fixture.build.recipe = { parts: [{ name: "Stairs", bounds: { from: { x: 3, y: 1, z: 1 } } }] };
    const raw = jsonBytes(fixture);
    await writeFile(join(output, "genmc-input.json"), raw);
    const external = await decodeBlueprint("json", raw);
    await page.goto(base);
    await upload(page, { name: "genmc-official.json", mimeType: "application/json", buffer: Buffer.from(raw) }, "作为新工程打开");
    const { bytes } = await download(page, "genmc");
    const project = decodeProjectFile(bytes);
    const evidence = archiveEvidence(bytes);
    assert.equal(evidence.version, 5);
    assert.equal(project.title, external.title);
    assert.deepEqual(project.size, external.size);
    assert.equal(project.sourceFormat ?? "schem", "schem");
    const expectedBlocks = new SceneHistory(external.blocks).blocks();
    const history = SceneHistory.fromSnapshot(project.snapshot);
    assert.deepEqual(history.blocks(), expectedBlocks);
    assert.deepEqual(history.parts(), external.parts);
    const source = await decodeBlueprint("schem", project.source);
    assert.equal(source.sourceSpongeVersion, 3);
    assert.deepEqual(source.size, external.size);
    assert.deepEqual(source.blocks, expectedBlocks);
    assert.ok(!gunzipSync(project.source).includes(fixture.privateConversation));
    const stored = await page.evaluate(async id => {
      const read = request => new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const db = await read(indexedDB.open("archivox-2-projects"));
      try {
        const tx = db.transaction(["projects", "projectPayloads"], "readonly");
        const head = await read(tx.objectStore("projects").get(id));
        const source = await read(tx.objectStore("projectPayloads").get(head.sourceId));
        return { format: head.summary.sourceFormat ?? "schem", bytes: source.value };
      } finally { db.close(); }
    }, project.sourceProjectId);
    assert.equal(stored.format, "schem");
    assert.deepEqual(new Uint8Array(Buffer.from(stored.bytes, "base64")), project.source);
    await page.reload();
    const reopened = await download(page, "genmc-reopened");
    assert.deepEqual(reopened.bytes, bytes);
    const exported = await download(page, "genmc-exported", "json");
    const reexported = await decodeBlueprint("json", exported.bytes);
    assert.deepEqual(new SceneHistory(reexported.blocks).blocks(), expectedBlocks);
    assert.deepEqual(reexported.parts, external.parts);
    return { ...evidence, sourceFormat: stored.format, spongeVersion: source.sourceSpongeVersion,
      rawSha256: sha(raw), persistedSourceSha256: sha(Buffer.from(stored.bytes, "base64")), reopenedSha256: sha(reopened.bytes),
      genMcExportSha256: sha(exported.bytes), snapshotSha256: digest(project.snapshot), blocksSha256: digest(expectedBlocks),
      partsSha256: digest(external.parts) };
  } finally {
    await context.close();
  }
}

await withStudioBrowser(async (browser, base) => {
  const result = { templates: [], workflow: await workflowRoundtrip(browser, base), genMc: await genMcRoundtrip(browser, base) };
  for (const [template, preset, first] of [
    ["whole_build", "standard", "build.whole"],
    ["shell_then_interior", "standard", "build.shell"],
    ["imported_fitout", "standard", "base.shell"],
    ["photo_replica", "replication", "ref.photo"],
  ]) {
    const { client, context } = await project(browser, base, template, preset === "replication");
    if (template === "imported_fitout") {
      const point = { x: 0, y: 0, z: 0 };
      const seeded = await client.read("domain_call", { domain: "construction", action: "preview_operations", args: { opId: crypto.randomUUID(), guards: await guards(client), label: "Seed occupied shell", operations: [{ type: "set", from: point, to: point, block: "minecraft:stone" }] } });
      await client.read("edit_commit", { opId: crypto.randomUUID(), previewId: seeded.previewId });
      const before = await guards(client);
      result.refusal = (await create(client, "whole_build", true)).error.message;
      assert.match(result.refusal, /空地块/);
      assert.deepEqual(await guards(client), before);
    }
    const opening = await create(client, template);
    const { run } = await client.read("domain_call", { domain: "workflow", action: "get", args: {} });
    assert.equal(run.runId, opening.run.runId);
    assert.equal(run.preset, preset);
    assert.equal(run.originTemplate, template);
    assert.equal(run.currentInstance, first);
    assert.deepEqual(run.graph, createTemplateGraph(template, { strict: preset === "replication" }));
    const savedRun = (await client.read("domain_call", { domain: "workflow", action: "get", args: {  } })).run;
    assert.equal(savedRun.runId, run.runId);
    result.templates.push({ template, preset, currentInstance: run.currentInstance, runId: run.runId });
    await context.close();
  }
  await writeFile(join(output, "roundtrip.json"), JSON.stringify(result, null, 2) + "\n");
  await writeVerifyMarker(import.meta.url, result, suiteId);
  console.log("Verified workflow package reopen, undo, redo, CLI inspection, four templates and genMC source persistence.");
});
