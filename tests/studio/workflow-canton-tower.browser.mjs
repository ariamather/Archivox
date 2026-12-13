import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compileNodeJob } from "../../apps/cli/compiler.mjs";
import { structureFingerprint } from "../../apps/cli/pipeline.mjs";
import { plotBounds } from "../../apps/cli/recipe.mjs";
import { readProgramExample } from "../../packages/workflow-kernel/src/programExamples.ts";
import { startTestVite, viteFsUrl } from "../support/test-host.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
const root = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
const modules = Object.fromEntries(Object.entries({
  history: "core/src/index",
  planning: "core/src/workflowPlanning",
  palette: "workflow-kernel/src/workflowPalette",
  projectFile: "project-file/src/index",
}).map(([key, name]) => [key, viteFsUrl(new URL(`../../packages/${name}.ts`, import.meta.url))]));

test("Canton Tower survives portable v5 history, renders G1, and compiles identically in CLI and Studio workers", async t => {
  const server = await startTestVite({ root }, { startPort: 18720 });
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
  t.after(() => browser.close());
  const url = `http://127.0.0.1:${server.httpServer.address().port}/canton-tower.html`;
  const page = await browser.newPage();
  await page.route(url, route => route.fulfill({ contentType: "text/html", body: "<title>Canton Tower G1</title>" }));
  await page.goto(url);
  const example = readProgramExample("canton_tower_loft");
  const result = await page.evaluate(async ({ modules, example, projectBounds }) => {
    const { SceneHistory } = await import(modules.history);
    const { validateMacroSpatialSpec } = await import(modules.planning);
    const { bindWorkflowPalette } = await import(modules.palette);
    const { encodeProjectFile, decodeProjectFile } = await import(modules.projectFile);
    const { renderReplicationToolView } = await import("/src/workflowReplicationView.ts");
    const { runWorkflowCandidateWorker } = await import("/src/agentProgramsV2.ts");
    const { size, materials, nodeId, partId, guideId } = example.fixture;
    const projectId = "canton-tower-parity";
    const baseMarker = "tower-layout";
    const design = validateMacroSpatialSpec(example.fixture.macro, size);
    const variant = structuredClone(design);
    const waist = variant.guides[0].loftProfile.slices[2];
    waist.rx += 2;
    waist.yaw -= 12;
    const state = macro => ({ guides: macro.guides, macro, ownership: [] });
    const history = new SceneHistory([], [], state(variant));
    if (!history.applyWorkflow([], state(design), { marker: baseMarker })) throw Error("Expected a profile-only history edit.");
    const save = history => encodeProjectFile({ sourceProjectId: projectId, sourceRevision: history.version,
      title: example.name, size, assets: [], snapshot: history.exportSnapshot() });
    const bytes = save(history);
    const reopened = SceneHistory.fromSnapshot(decodeProjectFile(bytes).snapshot);
    if (!reopened.undo()) throw Error("Expected a retained profile revision.");
    const before = reopened.workflowState();
    if (!reopened.redo()) throw Error("Expected a retained profile redo.");
    const scene = reopened.workflowState();
    if (before.guides[0].loftProfile.slices[2].rx !== 8 || scene.guides[0].loftProfile.slices[2].rx !== 6) {
      throw Error("Profile history did not restore both waist values.");
    }

    // An illustrated reference keeps this fixture independent of remote images and credentials.
    const reference = Object.assign(document.createElement("canvas"), { width: 320, height: 380 });
    const draw = reference.getContext("2d");
    draw.fillStyle = "#eef1f7";
    draw.fillRect(0, 0, 320, 380);
    draw.fillStyle = "#dde5ef";
    draw.fillRect(0, 327, 320, 53);
    draw.beginPath();
    draw.moveTo(102, 327);
    draw.bezierCurveTo(138, 251, 156, 180, 127, 63);
    draw.quadraticCurveTo(160, 48, 193, 63);
    draw.bezierCurveTo(164, 180, 182, 251, 218, 327);
    draw.closePath();
    draw.fillStyle = "#9bb2c7";
    draw.fill();
    draw.strokeStyle = "#516d88";
    draw.lineWidth = 2;
    draw.stroke();
    const referenceData = reference.toDataURL().split(",")[1];
    const digest = await crypto.subtle.digest("SHA-256", Uint8Array.from(atob(referenceData), c => c.charCodeAt(0)));
    const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    const refId = "tower-illustration";
    const asset = { refId, sha256, mimeType: "image/png", facing: "front", width: 320, height: 380, base64: referenceData };
    const camera = { refId, eye: { x: 33, y: 25, z: -73 }, target: { x: 20.5, y: 25, z: 20.5 }, fov: 36,
      referenceBaseline: 327 / 380,
      anchors: [{ anchorId: "ground", reference: { x: 0.5, y: 327 / 380 }, world: { x: 20.5, y: 0, z: 20.5 } }] };
    const render = macro => renderReplicationToolView({ stage: "G1", kind: "pair", runId: projectId, refId },
      { runId: projectId, asset, draftCamera: camera, macro, resources: { size, previews: new Map() } });
    const [olderG1, g1] = await Promise.all([render(before.macro), render(scene.macro)]);
    if (olderG1.image.data === g1.image.data) throw Error("The profile edit did not alter the G1 image.");

    const palette = await bindWorkflowPalette({ roles: Object.keys(materials) }, materials);
    const request = { engine: example.engine, code: example.code, seed: example.seed, projectId, baseMarker,
      baseGeneration: reopened.version, nodeId, partId, guideId, phase: "whole", palette, scene,
      scope: { size, projectBounds, blocks: reopened.blocks(), writeRange: null } };
    const started = performance.now();
    const studio = await runWorkflowCandidateWorker(request);
    const studioMs = performance.now() - started;
    const halfTie = { ...request, code: `voxel.loft({kind:"ellipse",center:{x:20.5,z:20},slices:[
      {y:0,rx:2.5,rz:1.5,yaw:90.00000000001},{y:2.5,rx:2.5,rz:1.5,yaw:90.00000000001}
    ]},"stone");` };
    const halfTieStudio = await runWorkflowCandidateWorker(halfTie);
    reopened.applyWorkflow(studio.changes, { ...scene, ownership: studio.ownership }, { marker: studio.candidateId });
    const builtBytes = save(reopened);
    const built = SceneHistory.fromSnapshot(decodeProjectFile(builtBytes).snapshot);
    if (!built.undo() || built.blocks().length || built.workflowState().ownership.length ||
        !built.redo() || built.blocks().length !== studio.changes.length) {
      throw Error("Build history failed to restore the tower blocks and ownership.");
    }
    const base64 = bytes => btoa(Array.from(bytes, value => String.fromCharCode(value)).join(""));
    return { request, g1, olderG1, studio, studioMs, halfTie, halfTieStudio,
      reopenedOwnership: built.workflowState().ownership, reopenedBlocks: built.blocks(),
      layoutArchive: base64(bytes), builtArchive: base64(builtBytes) };
  }, { modules, example, projectBounds: plotBounds(example.fixture.size) });

  const started = performance.now();
  const cli = await compileNodeJob(result.request);
  const cliMs = performance.now() - started;
  assert.ok(cli.changes.length > 1_000);
  assert.deepEqual(cli.changes, result.studio.changes);
  assert.deepEqual(cli.ownership, result.studio.ownership);
  assert.equal(cli.candidateId, result.studio.candidateId);
  const halfTieCli = await compileNodeJob(result.halfTie);
  assert.deepEqual(halfTieCli, result.halfTieStudio);
  assert.deepEqual(halfTieCli.changes.filter(({ y, z }) => y === 0 && z === 20).map(({ x }) => x), [19, 20, 21, 22]);
  assert.deepEqual(cli.ownership, result.reopenedOwnership);
  const blocksSha = structureFingerprint(cli.changes);
  assert.equal(structureFingerprint(result.reopenedBlocks), blocksSha);
  assert.equal(result.request.baseGeneration, 1);
  assert.deepEqual(result.request.scene.guides[0].boxes, example.fixture.macro.guides[0].boxes);
  assert.deepEqual(result.g1.panel, result.olderG1.panel);
  const png = Buffer.from(result.g1.image.data, "base64");
  const metrics = { projectId: result.request.projectId, baseMarker: result.request.baseMarker,
    baseGeneration: result.request.baseGeneration, nodeId: result.request.nodeId, seed: result.request.seed,
    candidateId: cli.candidateId, blocks: cli.changes.length, blocksSha, ownershipRecords: cli.ownership.length,
    ownershipSpans: cli.ownership.reduce((total, record) => total + record.spans.length, 0),
    ownershipSha: createHash("sha256").update(JSON.stringify(cli.ownership)).digest("hex"),
    inputHash: cli.ownership[0].inputHash, summary: cli.summary, halfTieCandidateId: halfTieCli.candidateId,
    studioMs: result.studioMs, cliMs, g1: { width: result.g1.image.width, height: result.g1.image.height,
      sha256: createHash("sha256").update(png).digest("hex") } };
  console.log("E_CANTON_TOWER " + JSON.stringify(metrics));
  if (process.env.TOWER_EVIDENCE_DIR) {
    const dir = process.env.TOWER_EVIDENCE_DIR;
    await mkdir(dir, { recursive: true });
    await Promise.all([
      writeFile(join(dir, "canton-tower-g1.png"), png),
      writeFile(join(dir, "canton-tower-wider-g1.png"), Buffer.from(result.olderG1.image.data, "base64")),
      writeFile(join(dir, "canton-tower-layout.voxelproj"), Buffer.from(result.layoutArchive, "base64")),
      writeFile(join(dir, "canton-tower-built.voxelproj"), Buffer.from(result.builtArchive, "base64")),
      writeFile(join(dir, "canton-tower-metrics.json"), JSON.stringify(metrics, null, 2) + "\n"),
    ]);
  }
});
