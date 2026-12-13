import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startTestVite, viteFsUrl } from "../support/test-host.mjs";

const require = createRequire(import.meta.url);
const studio = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
const server = await startTestVite({ root: studio }, { startPort: 18640 });
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
  const page = await browser.newPage();
  const url = `http://127.0.0.1:${server.httpServer.address().port}/loft-profile.html`;
  await page.route(url, route => route.fulfill({ contentType: "text/html", body: "<title>G1 loft comparison</title>" }));
  await page.goto(url);
  const result = await page.evaluate(async modules => {
    const { renderReplicationToolView } = await import("/src/workflowReplicationView.ts");
    const { validateMacroSpatialSpec } = await import(modules.planning);
    const { prepareReplicationLayout, inspectReplicationLayout, replicationWaiverLayoutDigest } = await import(modules.evidence);
    const { evaluateLoftSlice, loftHalfWidth } = await import(modules.profiles);
    const { SceneHistory } = await import(modules.history);
    const { decodeProjectFile, encodeProjectFile } = await import(modules.projectFile);
    const p = (x, y, z) => ({ x, y, z });
    const canvas = (width, height) => Object.assign(document.createElement("canvas"), { width, height });
    const reference = canvas(320, 380);
    const ctx = reference.getContext("2d");
    ctx.fillStyle = "#edf0f6";
    ctx.fillRect(0, 0, reference.width, reference.height);
    ctx.fillStyle = "#e1e7ef";
    ctx.fillRect(0, 322, reference.width, 58);
    ctx.beginPath();
    ctx.moveTo(101, 321);
    ctx.bezierCurveTo(148, 229, 143, 141, 118, 54);
    ctx.bezierCurveTo(134, 41, 186, 41, 202, 54);
    ctx.bezierCurveTo(177, 141, 172, 229, 219, 321);
    ctx.closePath();
    ctx.fillStyle = "#a4b1c5";
    ctx.fill();
    ctx.strokeStyle = "#526f93";
    ctx.lineWidth = 2;
    ctx.stroke();
    const base64 = reference.toDataURL().split(",")[1];
    const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(atob(base64), c => c.charCodeAt(0)))),
      byte => byte.toString(16).padStart(2, "0")).join("");
    const refId = "illustrated-tower";
    const asset = { refId, sha256, mimeType: "image/png", facing: "front", width: 320, height: 380, base64 };
    const size = { width: 60, height: 72, length: 60 };
    const camera = { refId, eye: p(39, 38, -103), target: p(30.5, 35, 30.5), fov: 39, referenceBaseline: 322 / 380,
      anchors: [{ anchorId: "ground", reference: { x: .5, y: 322 / 380 }, world: p(30.5, 0, 30.5) }] };
    const boxes = [{ min: p(12, 0, 12), max: p(30, 71, 48) }, { min: p(31, 0, 12), max: p(48, 71, 48) }];
    const macroFor = (waist, yaw) => validateMacroSpatialSpec({ front: "-z", storeys: [], guides: [{
      guideId: "tower", name: "Tower", kind: "mass", boxes, loftProfile: { kind: "ellipse", slices: [
        { y: 0, rx: 16, rz: 9 }, { y: 18, rx: 10 + waist / 2, rz: 7, yaw: yaw / 2 },
        { y: 37, rx: waist, rz: 4.5, yaw }, { y: 54, rx: 10 + waist / 3, rz: 6, yaw: yaw * 1.5 },
        { y: 72, rx: 15, rz: 8, yaw: yaw * 2 },
      ] },
    }] }, size);
    const evidence = { checkId: "tower-contour", refId, guideIds: ["tower"], refBox: { x: .3, y: .11, width: .4, height: .74 } };
    const args = { stage: "G1", kind: "pair", runId: "loft-test", refId };
    const envelope = { ...evidence, checkId: "tower-envelope", label: "Tower envelope ratio", layer: "layout", priority: "P0",
      expected: { kind: "ratio", value: 72 / 37, tolerance: .01 }, geometry: { kind: "towerRatio", tower: "tower" } };
    const contour = { ...evidence, label: "Twisted waist", layer: "layout", priority: "P0", expected: { kind: "enum", value: "matches" } };
    const pack = { mode: "strict", datum: { origin: p(0, 0, 0), front: "-z", blocksPerMeter: 1 }, overrides: [],
      references: [{ refId, source: "synthetic study", sha256, width: asset.width, height: asset.height, facing: "-z" }],
      checklist: [envelope, contour] };
    const capture = async macro => {
      const context = { runId: args.runId, asset, draftCamera: camera, macro, evidence, resources: { size, previews: new Map() } };
      const pair = await renderReplicationToolView(args, context);
      const crop = await renderReplicationToolView({ ...args, kind: "crop", checkId: evidence.checkId }, context);
      const prepared = await prepareReplicationLayout({ scopeId: "root", pack, layout: { macro, camera }, size });
      const { results } = await inspectReplicationLayout(prepared);
      const binding = await replicationWaiverLayoutDigest(macro, contour);
      const waistSpan = 2 * loftHalfWidth(evaluateLoftSlice(macro.guides[0].loftProfile, 37), 0);
      return { pair, crop, waistSpan, binding, layoutHash: prepared.layoutHash,
        envelope: { observed: results[0].observed, basis: results[0].measurementBasis }, contour: results[1].observed };
    };
    const before = macroFor(5, 80);
    const after = macroFor(11, 30);
    const state = macro => ({ macro, guides: macro.guides, ownership: [] });
    const history = new SceneHistory([], [], state(before));
    history.applyWorkflow([], state(after), { marker: "wider-waist" });
    history.undo();
    const archive = encodeProjectFile({ sourceProjectId: "loft", sourceRevision: history.revision, title: "Loft comparison",
      size, assets: [], snapshot: history.exportSnapshot() });
    const reopened = SceneHistory.fromSnapshot(decodeProjectFile(archive).snapshot);
    const a = await capture(reopened.workflowState().macro);
    if (!reopened.redo()) throw new Error("The profile-only redo was missing from the portable project.");
    const b = await capture(reopened.workflowState().macro);
    async function pixels(image) {
      const bmp = await createImageBitmap(await (await fetch("data:image/png;base64," + image.data)).blob());
      const surface = canvas(bmp.width, bmp.height);
      const draw = surface.getContext("2d");
      draw.drawImage(bmp, 0, 0);
      bmp.close();
      return draw.getImageData(0, 0, surface.width, surface.height).data;
    }
    const [first, second] = await Promise.all([pixels(a.pair.image), pixels(b.pair.image)]);
    const { width, height } = a.pair.panel;
    let referenceDifferences = 0, candidateDifferences = 0;
    for (let y = 0; y < height; y++) for (let x = 0; x < width * 2; x++) {
      const pixel = (y * width * 2 + x) * 4;
      if ([0, 1, 2, 3].every(channel => first[pixel + channel] === second[pixel + channel])) continue;
      if (x < width) referenceDifferences++;
      else candidateDifferences++;
    }
    return { a, b, referenceDifferences, candidateDifferences, boxes, archiveBytes: archive.byteLength };
  }, Object.fromEntries(Object.entries({ planning: "core/src/workflowPlanning", evidence: "core/src/workflowReplicationEvidence",
    profiles: "core/src/workflowGuideProfiles", history: "core/src/index", projectFile: "project-file/src/index" })
    .map(([key, name]) => [key, viteFsUrl(new URL(`../../packages/${name}.ts`, import.meta.url))])));
  assert.deepEqual(result.a.pair.panel, result.b.pair.panel);
  assert.equal(result.a.pair.baseline, result.b.pair.baseline);
  assert.equal(result.referenceDifferences, 0);
  assert.ok(result.candidateDifferences > 1000, JSON.stringify({ candidateDifferences: result.candidateDifferences }));
  assert.ok(result.a.crop.panel.width < result.a.pair.panel.width);
  assert.ok(result.b.crop.panel.width < result.b.pair.panel.width);
  assert.notEqual(result.a.crop.image.data, result.b.crop.image.data);
  assert.deepEqual(result.a.envelope, { observed: { kind: "ratio", value: 72 / 37 }, basis: "guide-envelope" });
  assert.deepEqual(result.a.envelope, result.b.envelope);
  assert.deepEqual(result.a.contour, { kind: "unknown" });
  assert.deepEqual(result.a.contour, result.b.contour);
  assert.ok(result.a.waistSpan < result.b.waistSpan);
  assert.notEqual(result.a.binding, result.b.binding);
  assert.notEqual(result.a.layoutHash, result.b.layoutHash);
  if (process.env.LOFT_EVIDENCE_DIR) {
    const path = process.env.LOFT_EVIDENCE_DIR;
    await mkdir(path, { recursive: true });
    await Promise.all([
      writeFile(resolve(path, "g1-narrow-waist.png"), Buffer.from(result.a.pair.image.data, "base64")),
      writeFile(resolve(path, "g1-wide-waist.png"), Buffer.from(result.b.pair.image.data, "base64")),
    ]);
  }
  console.log(JSON.stringify({ panel: result.a.pair.panel, baseline: result.a.pair.baseline, port: server.httpServer.address().port,
    referenceDifferences: result.referenceDifferences, candidateDifferences: result.candidateDifferences,
    cropA: result.a.crop.panel, cropB: result.b.crop.panel, boxes: result.boxes, envelope: result.a.envelope,
    contour: result.a.contour, waistSpans: [result.a.waistSpan, result.b.waistSpan], bindings: [result.a.binding, result.b.binding],
    layoutHashes: [result.a.layoutHash, result.b.layoutHash], archiveBytes: result.archiveBytes }));
} finally {
  await browser?.close();
  await server.close();
}
