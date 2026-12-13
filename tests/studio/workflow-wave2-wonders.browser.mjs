import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compileNodeJob } from "../../apps/cli/compiler.mjs";
import { programLimits } from "../../packages/workflow-kernel/src/agentProgramsModel.ts";
import { startTestVite, viteFsUrl } from "../support/test-host.mjs";
import { bounds, fixtures, frames, isIsland, origin, point, toLocal, withLowCeiling } from "./wave2-wonders/fixtures.mjs";
import { candidateInfo, checkCoverage, compareBackedEnvelope, inspectHimeji, sha, verifyArchive } from "./wave2-wonders/checks.mjs";
import { cancelNode, diagnosticsNode, measureChrome, measureNode, openWonderPage, timing } from "./wave2-wonders/benchmark.mjs";
import { containsXZ, islandPhysical, roofFeatures, roofMetrics, roofPhysical, worldBoxes } from "./wave2-wonders/oracles.mjs";
import { makeJob } from "./wave2-wonders/request.mjs";

const require = createRequire(import.meta.url);
const studioRequire = createRequire(new URL("../../apps/studio/package.json", import.meta.url));
const root = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
const moduleUrl = viteFsUrl(new URL("./wave2-wonders/browser.mjs", import.meta.url));
const workerUrl = viteFsUrl(new URL("./wave2-wonders/diagnostic-worker.mjs", import.meta.url));
const wasmLocation = "/wave2-wonders-quickjs.wasm";
const jobFilter = new RegExp(process.env.WONDER_CASE ?? ".*", "u");
const evidence = resolve(process.env.WONDER_EVIDENCE_DIR ?? "/tmp/wave2-wonders-evidence");
const writeJson = (name, value) => writeFile(join(evidence, name + ".json"), JSON.stringify(value, null, 2) + "\n");
const sampleCount = (name, fallback, min) => {
  const count = Number(process.env[name] ?? fallback);
  assert.ok(Number.isInteger(count) && count >= min && count <= 100, name + " must be a bounded integer");
  return count;
};

function compareObserved(reply, unchanged) {
  assert.equal(reply.error, undefined, reply.error);
  assert.deepEqual(reply.candidate, unchanged);
  assert.equal(reply.summaries.length, 1, "Observer called once on success");
  const [summary] = reply.summaries;
  for (const name of ["visits", "writes", "plannedCells", "candidateTests", "peakScratchBytes"]) {
    assert.ok(Number.isSafeInteger(summary[name]) && summary[name] >= 0, "Invalid observed " + name);
  }
  assert.ok(summary.visits > 0 && summary.visits <= programLimits.maxWrites * 4);
  assert.ok(summary.writes > 0 && summary.writes <= programLimits.maxWrites);
  assert.ok(summary.plannedCells > 0 && summary.peakScratchBytes > 0);
  assert.deepEqual(Object.keys(summary.fallbackReasons).sort(), ["backing", "domain", "no_improvement", "ownership", "unapproved", "unavailable"]);
  assert.deepEqual(Object.keys(summary.materialReasons).sort(), ["catalog_mismatch", "missing_form", "property_domain"]);
  for (const count of [...Object.values(summary.fallbackReasons), ...Object.values(summary.materialReasons)]) {
    assert.ok(Number.isSafeInteger(count) && count >= 0);
  }
  return summary;
}

async function captureViews(page, fixture, frame, title, blocks, id) {
  const scene = blocks.filter(block => {
    const { x, z } = toLocal(frame, block);
    return containsXZ(fixture.rect, x, z);
  });
  const { images, ...scale } = await page.evaluate(input => window.wonders.renderViews(input), {
    title, section: fixture.section, underside: isIsland(fixture),
    localBoxes: worldBoxes(scene, p => toLocal(frame, p)),
    worldBoxes: worldBoxes(scene, ({ x, y, z }) => point(x - origin.x, y, z - origin.z)),
  });
  return Object.fromEntries(await Promise.all(Object.entries(images).map(async ([name, data]) => {
    const path = `${id}-${name}.png`;
    const bytes = Buffer.from(data, "base64");
    assert.equal(bytes.subarray(1, 4).toString(), "PNG");
    await writeFile(join(evidence, path), bytes);
    return [name, { path, sha256: sha(bytes), ...scale }];
  })));
}

function recording(raw, label) {
  let representative;
  const record = (temperature, { candidate, ...run }) => {
    raw[label][temperature].push({ ...run, worker: "fresh", ...(candidate && { candidate: candidateInfo(candidate) }) });
    if (candidate) {
      if (representative) assert.deepEqual(candidate, representative, label + " run changed ordered candidate");
      else representative = candidate;
    }
  };
  return { record, candidate: () => representative };
}

async function verifyBuild({ browser, cdp, url, page, cold, warm, fixture, frame, mode, job, metrics }) {
  const input = await page.evaluate(job => window.wonders.reopenInput(job), job);
  const { request } = input;
  assert.equal(request.baseMarker, job.request.baseMarker);
  assert.equal(request.baseGeneration, job.request.baseGeneration);
  assert.deepEqual(request.scope.projectBounds, bounds);
  metrics.identity = Object.fromEntries(["projectId", "baseMarker", "baseGeneration", "nodeId", "seed", "partId", "guideId",
    "autoConnect"].map(key => [key, request[key]]));
  const raw = { chrome: { cold: [], warm: [] }, cli: { cold: [], warm: [] } };
  const chrome = recording(raw, "chrome"), cli = recording(raw, "cli");
  try {
    await measureChrome(browser, cdp, url, moduleUrl, request, cold, warm, chrome.record);
    await measureNode(request, cold, warm, cli.record);
  } finally {
    metrics.production = Object.fromEntries(Object.entries(raw).map(([adapter, runs]) =>
      [adapter, { cold: timing(runs.cold), warm: timing(runs.warm) }]));
    await writeJson(job.id + "-measurements", metrics);
  }
  for (const [adapter, runs] of Object.entries(metrics.production)) for (const [phase, stats] of Object.entries(runs)) {
    assert.equal(stats.runs.length, phase === "cold" ? cold : warm, adapter + " " + phase);
    assert.equal(stats.failures, 0, `${adapter} ${phase}: ${stats.runs.filter(run => run.error).map(run => run.error).join("; ")}`);
    assert.equal(stats.timeouts, 0, `${adapter} ${phase} exceeded the job timeout`);
    for (const run of stats.runs) assert.ok(run.memory.baselineRssBytes > 0 && run.memory.peakRssBytes >= run.memory.baselineRssBytes);
  }
  const candidate = cli.candidate();
  assert.deepEqual(chrome.candidate(), candidate, "Production parity includes order, ownership stacks, entity bytes and candidateId");
  metrics.candidate = candidateInfo(candidate);
  const { blocks, ...coverage } = checkCoverage(fixture, frame, request, candidate);
  metrics.coverage = coverage;

  const restored = await page.evaluate(args => window.wonders.restoreBuild(...args), [job, input.archive, candidate]);
  metrics.history = verifyArchive(job, input, candidate, restored, blocks);
  await Promise.all([
    writeFile(join(evidence, job.id + "-baseline.voxelproj"), input.archive),
    writeFile(join(evidence, job.id + "-built.voxelproj"), restored.archive),
    writeJson(job.id + "-candidate", candidate),
  ]);
  metrics.views = await captureViews(page, fixture, frame, job.title, blocks, job.id);
  const requests = [[request]];
  const observedChrome = await page.evaluate(args => window.wonders.diagnostics(args), { requests, workerUrl, wasmLocation });
  const observedNode = await diagnosticsNode(requests);
  const observed = { chrome: compareObserved(observedChrome[0][0], candidate), cli: compareObserved(observedNode[0][0], candidate) };
  metrics.instrumented = observed;
  assert.deepEqual(observed.chrome, observed.cli, "Both workers must charge identical deterministic work");
  if (mode === "forms") assert.ok(observed.chrome.candidateTests > 0);
  else assert.equal(observed.chrome.candidateTests, 0);
  if (isIsland(fixture)) {
    const materials = Object.fromEntries(request.palette.roles.map(({ roleId, state }) => [roleId, state]));
    metrics.physical = islandPhysical(fixture, frame, blocks, materials);
  } else {
    metrics.physical = roofPhysical(fixture, frame, blocks);
  }
  if (fixture.stair) {
    metrics.physical.features = roofFeatures(fixture, frame, blocks);
    metrics.traffic = inspectHimeji(fixture, frame, request, candidate, blocks);
    if (mode === "forms") {
      const blockedRequest = withLowCeiling(request, frame, fixture.stair);
      const blockedBrowser = await page.evaluate(request => window.wonders.production(request), blockedRequest);
      assert.match(blockedBrowser.error, /Himeji inner flight.*less than 2\.0 blocks of swept headroom/u);
      let blockedCli;
      await assert.rejects(compileNodeJob(blockedRequest), error => {
        blockedCli = error.message;
        return /Himeji inner flight.*less than 2\.0 blocks of swept headroom/u.test(error.message);
      });
      metrics.traffic.negative = { chrome: blockedBrowser.error, cli: blockedCli };
    }
  }
  return { blocks, candidate, request };
}

async function checkRecovery(page, request, candidate, summary) {
  const broken = { ...request, code: request.code + '\nthrow Error("acceptance deliberate failure");' };
  const requests = [[request, broken], [request]];
  const [chrome, cli] = await Promise.all([
    page.evaluate(args => window.wonders.diagnostics(args), { requests, workerUrl, wasmLocation }),
    diagnosticsNode(requests),
  ]);
  for (const [[parallel, failed], [recovered]] of [chrome, cli]) {
    assert.deepEqual(compareObserved(parallel, candidate), summary);
    assert.match(failed.error, /acceptance deliberate failure/u);
    assert.deepEqual(failed.summaries, []);
    assert.deepEqual(compareObserved(recovered, candidate), summary);
  }
  const cancelledChrome = await page.evaluate(request => window.wonders.cancelProduction(request), request);
  const recoveredChrome = await page.evaluate(request => window.wonders.production(request), request);
  const { cancelled: cancelledCli, recovered: recoveredCli } = await cancelNode(request);
  assert.match(cancelledChrome, /acceptance cancellation/u);
  assert.match(cancelledCli.error, /acceptance cancellation/u);
  assert.deepEqual(recoveredChrome.candidate, candidate);
  assert.deepEqual(recoveredCli.candidate, candidate);
  return { successfulId: candidate.candidateId, failureSummaries: 0, cancelledChrome, cancelledCli };
}

test("W2b wonder surfaces, worker parity, v5 history, physical acceptance and complete-job budgets", { timeout: 1_200_000 }, async t => {
  const cold = sampleCount("WONDER_COLD_RUNS", 5, 1);
  const warm = sampleCount("WONDER_WARM_RUNS", 10, 1);
  const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
  await mkdir(evidence, { recursive: true });
  const wasm = await readFile(studioRequire.resolve("@jitl/quickjs-wasmfile-release-sync/wasm"));
  const server = await startTestVite({ root, plugins: [{
    name: "wonders-test-wasm",
    configureServer(server) {
      server.middlewares.use(wasmLocation, (_request, response) => {
        response.setHeader("Content-Type", "application/wasm");
        response.end(wasm);
      });
    },
  }] }, { startPort: 19661 });
  t.after(() => server.close());
  const browser = await chromium.launch({ channel: process.env.CHROME_PATH ? undefined : "chrome",
    executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
  t.after(() => browser.close());
  const url = `http://127.0.0.1:${server.httpServer.address().port}/wave2-wonders.html`;
  const cdp = await browser.newBrowserCDPSession();
  const { page, context } = await openWonderPage(browser, url, moduleUrl);
  t.after(() => context.close());
  const metrics = { commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    started: new Date().toISOString(), platform: { node: process.version, os: process.platform, arch: process.arch,
    browser: browser.version() }, filter: jobFilter.source, cold, warm,
    limits: { timeoutMs: programLimits.timeoutMs, writes: programLimits.maxWrites, visits: programLimits.maxWrites * 4,
      quickJsHeapBytes: 48 * 1024 * 1024, quickJsStackBytes: 512 * 1024 },
    coldDefinition: "First worker call in a fresh browser context or fresh Node host process. Host bootstrap excluded.",
    warmDefinition: "Subsequent calls in the last cold host/context. The production adapter still creates a fresh worker.",
    memoryDefinition: "Sampled RSS includes worker and host, can miss transient peaks, and includes renderer/cache overhead.",
    fixtures: {}, recovery: null, errors: [] };
  let recovery;
  for (const fixture of fixtures) for (const frame of frames) {
    const modes = isIsland(fixture) ? ["full"] : ["full", "forms"];
    const variants = {};
    for (const mode of modes) {
      const job = await makeJob(fixture, frame, mode);
      if (!jobFilter.test(job.id)) continue;
      const entry = { source: fixture, frame, mode };
      metrics.fixtures[job.id] = entry;
      try {
        variants[mode] = await verifyBuild({ browser, cdp, url, page, cold, warm, fixture, frame, mode, job, metrics: entry });
        if (!recovery && mode === "forms") recovery = { ...variants[mode], summary: entry.instrumented.cli };
        console.log("E_W2B_WONDER", job.id, entry.candidate.candidateId, entry.candidate.changes);
      } catch (error) {
        entry.error = error.stack;
        metrics.errors.push(job.id + ": " + error.message);
      }
      await writeJson(job.id + "-measurements", entry);
    }
    if (variants.full && variants.forms) {
      const id = fixture.id + "-" + frame.id;
      try {
        const comparison = roofMetrics(fixture, frame, variants.full.blocks, variants.forms.blocks);
        const { samples, ...scored } = comparison;
        const envelope = compareBackedEnvelope(fixture, frame, variants.full.blocks, variants.forms.blocks);
        const formEvidence = metrics.fixtures[id + "-forms"];
        const fallback = formEvidence.instrumented.cli.fallbackReasons;
        const ridgeCells = scored.allRoof.cells - scored.allSlopes.cells;
        const fallbackCells = Object.values(fallback).reduce((total, count) => total + count, 0);
        formEvidence.comparison = { ...scored, envelope, ridgeCells, fallbackCells };
        await writeJson(id + "-quarterpoints", comparison);
        await writeJson(id + "-forms-measurements", formEvidence);
        assert.ok(scored.mainSlope.improved >= 0.25, `Main-slope improvement below 25%: ${scored.mainSlope.improved}`);
        assert.ok(scored.changedSkinCells > 0 && scored.changedSkinCells === envelope.changed);
        assert.equal(scored.retainedFullSkinCells, ridgeCells + fallbackCells, "Fallback reasons reconcile to the final skin");
        console.log("E_W2B_SLOPE", id, JSON.stringify({ mainSlope: scored.mainSlope, allSlopes: scored.allSlopes }));
      } catch (error) {
        metrics.errors.push(id + ": " + error.message);
      }
    }
  }
  if (recovery) {
    try { metrics.recovery = await checkRecovery(page, recovery.request, recovery.candidate, recovery.summary); }
    catch (error) { metrics.errors.push("worker recovery: " + error.stack); }
  }
  await writeJson("report", metrics);
  assert.ok(Object.keys(metrics.fixtures).length > 0, "Fixture filter matched nothing");
  assert.deepEqual(metrics.errors, [], "See report.json and per-fixture raw measurements in " + evidence);
});
