import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { compileNodeJob } from "../../apps/cli/compiler.mjs";
import { plotBounds } from "../../apps/cli/recipe.mjs";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { sortedBlocks } from "../../packages/core/src/sceneOverlay.ts";
import { validateMacroSpatialSpec } from "../../packages/core/src/workflowPlanning.ts";
import { programLimits } from "../../packages/workflow-kernel/src/agentProgramsModel.ts";
import { bindWorkflowPalette } from "../../packages/workflow-kernel/src/workflowPalette.ts";
import { readProgramExample } from "../../packages/workflow-kernel/src/programExamples.ts";
import { withStudioBrowser } from "../agent/browser-harness.mjs";
import { faceLoftRecipe, fontaineShell, fontaineSource, laputaShell, laputaSource } from "./workflow-face-loft-fixtures.mjs";
import { faceLoftHistoryRoundTrip } from "./workflow-face-loft-v5.mjs";

const exec = promisify(execFile);
const evidence = process.env.FACE_LOFT_PARITY_EVIDENCE_DIR;
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const json = value => Buffer.from(JSON.stringify(value));
const footing = { x: 18, y: 2, z: 16 };
const sagrada = readProgramExample("staggered_tower_windows");
const wonders = [
  { id: "sagrada", title: "Sagrada staggered windows", code: sagrada.code, ...sagrada.fixture, seed: sagrada.seed, count: 1348 },
  { id: "fontaine", title: "Fontaine r5 to r2", guideId: "fontaine", count: 178,
    code: `voxel.scope("fontaine",{priority:4},()=>${faceLoftRecipe(fontaineSource, fontaineShell)})` },
  { id: "laputa", title: "Laputa lower shell", guideId: "laputa", count: 686,
    code: faceLoftRecipe(laputaSource, laputaShell, 1, "glass") },
];

async function prepare(wonder) {
  const { id, title, size = { width: 36, height: 16, length: 36 }, guideId, partId = id, code,
    nodeId = "build.whole", seed = 42, materials, macro: fixtureMacro } = wonder;
  const bounds = plotBounds(size);
  const macro = validateMacroSpatialSpec(fixtureMacro ?? {
    front: "-z", storeys: [], guides: [{ guideId, name: title, kind: "mass", boxes: [bounds] }],
  }, size);
  const scene = { macro, guides: macro.guides, ownership: [] };
  const scope = { size, projectBounds: bounds, blocks: [], writeRange: null };
  const request = { engine: "scoped_v2", phase: "whole", projectId: `wave2a-${id}`, baseMarker: "layout", baseGeneration: 0,
    nodeId, partId, guideId, seed, scope, scene, autoConnect: true, code };
  if (materials) request.palette = await bindWorkflowPalette({ roles: Object.keys(materials) }, materials);
  const history = new SceneHistory([], [], scene);
  if (id === "fontaine") {
    const base = await compileNodeJob({ ...request, partId: "footing", code: 'voxel.block(18,2,16,"polished_andesite")' });
    assert.ok(history.applyWorkflow(base.changes, { ...scene, ownership: base.ownership }, { marker: base.candidateId }));
    request.baseMarker = base.candidateId;
    request.baseGeneration = history.version;
    request.scene = history.workflowState();
    request.scope.blocks = history.blocks();
  }
  return { request, snapshot: history.exportSnapshot() };
}

function verifyRoundTrip(roundTrip, request, candidate) {
  assert.equal(roundTrip.formatVersion, 5);
  assert.deepEqual(roundTrip.before.blocks, request.scope.blocks);
  assert.deepEqual(roundTrip.before.scene.ownership, request.scene.ownership);
  assert.equal(roundTrip.applied.marker, candidate.candidateId);
  assert.deepEqual(roundTrip.applied.scene.ownership, candidate.ownership);
  assert.deepEqual(roundTrip.applied.blocks, sortedBlocks(candidate.changes));
  assert.deepEqual(roundTrip.saved, roundTrip.applied);
  assert.deepEqual(roundTrip.undone, roundTrip.before);
  assert.deepEqual(roundTrip.redone, roundTrip.applied);
}

function verifyUnderStack(candidate) {
  const { spans } = candidate.ownership.find(({ partId }) => partId === "fontaine");
  const span = spans.find(({ start, length }) => start.y === footing.y && start.z === footing.z &&
    start.x <= footing.x && footing.x < start.x + length);
  assert.equal(span.state, "minecraft:stone");
  assert.equal(span.priority, 4);
  assert.deepEqual(span.under, [{ state: "minecraft:air" }, { state: "minecraft:polished_andesite", partId: "footing", priority: 0 }]);
  assert.equal(candidate.summary.replaced, 1);
  return span;
}

async function rendererRss(cdp) {
  const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
  const pids = processInfo.filter(({ type }) => type === "renderer").map(({ id }) => id);
  assert.ok(pids.length, "Chrome reported no renderer process.");
  const { stdout } = await exec("ps", ["-o", "rss=", "-p", pids.join(",")]);
  const kib = stdout.trim().split(/\s+/).map(Number);
  assert.ok(kib.every(kb => kb > 0), "Chrome renderer RSS is unavailable.");
  return kib.reduce((sum, kb) => sum + kb, 0) * 1024;
}

async function sampleJob(run, rss, intervalMs) {
  const initial = await rss();
  const readings = [{ ms: 0, bytes: initial }];
  const start = performance.now();
  let finished = false;
  const sampling = (async () => {
    while (!finished) {
      await delay(intervalMs);
      if (finished) break;
      const bytes = await rss();
      if (!finished) readings.push({ ms: performance.now() - start, bytes });
    }
  })();
  let result, ms;
  try {
    result = await run();
    ms = performance.now() - start;
  } finally {
    finished = true;
    await sampling;
  }
  const peak = Math.max(...readings.map(row => row.bytes));
  return { result, sample: { ms, intervalMs, baselineBytes: initial, sampledPeakBytes: peak, deltaBytes: peak - initial, readings } };
}

function browserJob(page, workerUrl, request) {
  return page.evaluate(async ({ workerUrl, request, timeoutMs }) => {
    const start = performance.now();
    const worker = new Worker(workerUrl, { type: "module" });
    let timer;
    try {
      const candidate = await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Production loft Worker timed out.")), timeoutMs);
        worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data.candidate);
        worker.onerror = event => reject(new Error(event.message || "Production loft Worker failed."));
        worker.onmessageerror = () => reject(new Error("Production loft Worker returned an unreadable candidate."));
        worker.postMessage({ kind: "compile", request });
      });
      return { candidate, browserMs: performance.now() - start };
    } finally {
      clearTimeout(timer);
      worker.terminate();
    }
  }, { workerUrl, request, timeoutMs: programLimits.timeoutMs });
}

test("W2a wonders match in the production Chrome worker and CLI Node worker and survive v5 history", async t => {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL("./workflow-face-loft-v5.mjs", import.meta.url))],
    bundle: true, platform: "browser", format: "esm", write: false });
  await withStudioBrowser(async (browser, base, buildDir) => {
    const files = await readdir(join(buildDir, "assets"));
    const artifacts = files.filter(file => /^agentPrograms\.worker-[\w-]+\.js$/u.test(file));
    assert.equal(artifacts.length, 1, "Expected the production scoped construction worker artifact.");
    const artifact = artifacts[0], workerUrl = `/assets/${artifact}`;
    const metadata = { browser: browser.version(), node: process.version, platform: process.platform, arch: process.arch,
      worker: { path: workerUrl, sha256: sha(await readFile(join(buildDir, "assets", artifact))) } };
    const cdp = await browser.newBrowserCDPSession();
    try {
      for (const wonder of wonders) await t.test(wonder.title, async () => {
        const page = await browser.newPage();
        try {
          const harness = `${base}/face-loft-parity.html`;
          await page.route(harness, route => route.fulfill({ contentType: "text/html", body: "<title>W2a Worker Parity</title>" }));
          await page.route(`${base}/face-loft-history.js`, route => route.fulfill({ contentType: "text/javascript", body: bundle.outputFiles[0].text }));
          await page.goto(harness);
          const { request, snapshot } = await prepare(wonder);
          const nodeSamples = [], browserSamples = [];
          let cli, chrome;
          for (let attempt = 0; attempt < 6; attempt++) {
            const node = await sampleJob(() => compileNodeJob(request), process.memoryUsage.rss, 5);
            const studio = await sampleJob(() => browserJob(page, workerUrl, request), () => rendererRss(cdp), 12);
            cli ??= node.result;
            chrome ??= studio.result.candidate;
            assert.deepEqual(node.result, cli);
            assert.deepEqual(studio.result.candidate, cli);
            assert.deepEqual(json(studio.result.candidate), json(cli), "Ordered candidate serialization differs.");
            nodeSamples.push(node.sample);
            browserSamples.push({ ...studio.sample, workerMs: studio.result.browserMs });
          }
          assert.equal(cli.changes.length, wonder.count);
          const under = wonder.id === "fontaine" ? verifyUnderStack(cli) : undefined;
          const nodeHistory = faceLoftHistoryRoundTrip(snapshot, request, cli, wonder.title);
          const chromeHistory = await page.evaluate(async ({ snapshot, request, candidate, title }) => {
            const { faceLoftHistoryRoundTrip } = await import("/face-loft-history.js");
            return faceLoftHistoryRoundTrip(snapshot, request, candidate, title);
          }, { snapshot, request, candidate: chrome, title: wonder.title });
          verifyRoundTrip(nodeHistory, request, cli);
          verifyRoundTrip(chromeHistory, request, chrome);
          assert.deepEqual(chromeHistory, nodeHistory);
          const candidate = json(cli), archive = Buffer.from(nodeHistory.bytes);
          const metrics = { ...metadata, id: wonder.id, candidateId: cli.candidateId,
            blocks: cli.changes.length, spans: cli.ownership.reduce((n, row) => n + row.spans.length, 0),
            inputHashes: cli.ownership.map(row => row.inputHash), summary: cli.summary, under,
            candidate: { bytes: candidate.length, sha256: sha(candidate) },
            changes: { bytes: json(cli.changes).length, sha256: sha(json(cli.changes)) },
            ownership: { bytes: json(cli.ownership).length, sha256: sha(json(cli.ownership)) },
            archive: { bytes: archive.length, sha256: sha(archive), formatVersion: nodeHistory.formatVersion },
            nodeSamples, browserSamples };
          console.log("E_W2A_PARITY " + JSON.stringify({ ...metrics,
            nodeSamples: nodeSamples.map(({ ms, sampledPeakBytes }) => ({ ms, sampledPeakBytes })),
            browserSamples: browserSamples.map(({ ms, workerMs, sampledPeakBytes }) => ({ ms, workerMs, sampledPeakBytes })) }));
          if (evidence) {
            const dir = join(evidence, wonder.id);
            await mkdir(dir, { recursive: true });
            await Promise.all([
              writeFile(join(dir, "inputs.json"), json({ request, snapshot })),
              writeFile(join(dir, "metrics.json"), JSON.stringify(metrics, null, 2) + "\n"),
              writeFile(join(dir, "node-candidate.json"), candidate),
              writeFile(join(dir, "chrome-candidate.json"), json(chrome)),
              writeFile(join(dir, "node-built.voxelproj"), archive),
              writeFile(join(dir, "chrome-built.voxelproj"), Buffer.from(chromeHistory.bytes)),
            ]);
          }
        } finally {
          await page.close();
        }
      });
    } finally {
      await cdp.detach();
    }
  });
});
