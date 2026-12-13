import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { cases } from "./perf-cases.mjs";

const hotEditsPerGroup = 30;
const baseline = cases.filter(test => ["baseline", "large"].includes(test.group));
const measured = cases.filter(test => ["baseline", "large", "phase0"].includes(test.group));
const library = cases.filter(test => test.group === "library");
const groups = [
  ...baseline.map(test => ({ mode: "baseline", test })),
  ...measured.map(test => ({ mode: "hot", test })),
  ...measured.map(test => ({ mode: "gc", test })),
  { mode: "library", test: { name: "library-20" } },
];
const stages = {
  hot: ["cold", "active", "afterDisabledClick", "reopen"],
  gc: ["cold", "active", "reopen"],
  library: ["reopen", "switched"],
};
const gcCheckpoints = ["coldFirstFrame", "importedFirstFrame", "editedFirstFrame", "reopenedFirstFrame"];
const fixtureName = test => test.name + "." + test.extension;
const reportName = ({ mode, test }) => test.name + "." + mode + ".json";
const eventsNamed = (snapshot, name) => snapshot.events.filter(event => event.name === name);
const versionToken = event => JSON.stringify([event.projectId, event.revision, event.generation, event.editId ?? null]);

function runSuite(fixtures, rawDirectory) {
  mkdirSync(rawDirectory, { recursive: true });
  assert(!readdirSync(rawDirectory).some(name => name.endsWith(".json")), "Use an empty directory for raw reports");

  const harness = fileURLToPath(new URL("./perf-studio.browser.mjs", import.meta.url));
  for (const { mode, test } of groups) {
    const input = mode === "library" ? fixtures : join(fixtures, fixtureName(test));
    const args = [harness, "--mode", mode, "--out", rawDirectory];
    if (mode === "hot") args.push("--n", String(hotEditsPerGroup));
    console.error(`Running ${mode} ${test.name}`);
    // Each CLI invocation launches its own browser and storage profile.
    const run = spawnSync(process.execPath, [...args, input], { stdio: ["ignore", "ignore", "inherit"] });
    if (run.status !== 0) {
      console.error(`${mode} ${test.name} failed: ${run.error ?? run.signal ?? run.status}`);
      process.exitCode = 1;
    }
  }
}

function checkFixture(report, test, fixtures) {
  const name = fixtureName(test);
  const fixture = fixtures.get(name);
  assert(fixture, `Missing fixture manifest entry ${name}`);
  assert.equal(report.fixture, name);
  assert.equal(report.blocks, test.count);
  assert.deepEqual(report.size, test.size);
  assert.equal(report.bytes, fixture.bytes);
  assert.match(report.sha256, /^[a-f0-9]{64}$/);
  assert.equal(report.sha256, fixture.sha256);
}

function checkCounters(report, test) {
  assert.deepEqual(Object.keys(report.raw).sort(), [...stages[report.mode]].sort(), "Missing or unexpected recorder stages");
  for (const [stage, snapshot] of Object.entries(report.raw)) {
    assert(snapshot.events.length > 0, `${stage}: missing recorder events`);
    const expectedTrials = [];
    if (test.lever && stage !== "cold") {
      const source = stage === "reopen" ? "startup" : "import";
      const opening = eventsNamed(snapshot, "openStart").find(event => event.source === source);
      assert(opening, `${stage}: missing one-lever open start`);
      const ready = eventsNamed(snapshot, "openReady").find(event => event.openId === opening.openId);
      assert(ready, `${stage}: missing one-lever opening`);
      expectedTrials.push(ready, ...eventsNamed(snapshot, "input").filter(event => event.projectId === ready.projectId));
    }

    assert.equal(snapshot.counters.redstoneTrial ?? 0, expectedTrials.length, `${stage}: redstone trial count`);
    assert.deepEqual(eventsNamed(snapshot, "redstoneTrial").map(versionToken).sort(),
      expectedTrials.map(versionToken).sort(), `${stage}: redstone trial versions`);
    assert.equal(snapshot.counters.materialCounts ?? 0, 0, `${stage}: hidden material count`);
    assert.equal(eventsNamed(snapshot, "materialCounts").length, 0, `${stage}: hidden material events`);
  }
}

function countHotEdits(report) {
  const { samples, inputDrops } = report.hotEdits;
  assert.equal(samples.length, hotEditsPerGroup, "Hot sample count");
  assert.equal(inputDrops.attempted, hotEditsPerGroup);
  assert.equal(inputDrops.completed, hotEditsPerGroup);
  assert.equal(inputDrops.appRejected, 0, "Rejected input during hot edits");

  // The driver checks each edit's timing and transitions. Pair the complete set with the saved events.
  const tokens = samples.map(versionToken).sort();
  assert.equal(new Set(samples.map(sample => sample.editId)).size, hotEditsPerGroup, "Duplicate hot edit IDs");
  assert.equal(eventsNamed(report.raw.active, "input").length, hotEditsPerGroup, "Raw hot input count");
  for (const name of ["input", "feedback", "geometryFrame", "persisted"]) {
    const matched = eventsNamed(report.raw.active, name).filter(event =>
      event.editId != null && (name !== "geometryFrame" || event.renderTarget === "viewport"));
    assert.deepEqual(matched.map(versionToken).sort(), tokens, `Unpaired hot ${name} records`);
  }
  return samples.length;
}

function countGcCollections(report) {
  assert.equal(report.hotEdits, undefined, "GC groups must hold independent measurements");
  assert.equal(report.memory.intervalMs, null, "GC groups must use isolated checkpoints");
  assert.equal(eventsNamed(report.raw.active, "input").length, 1, "GC group edit count");
  const samples = report.memory.samples;
  assert.deepEqual(samples.map(sample => sample.label),
    gcCheckpoints.flatMap(name => [name + ":before", name + ":after"]), "GC checkpoint pairs");
  assert(samples.every(sample => Number.isFinite(sample.pageJsHeapBytes) && sample.pageJsHeapBytes >= 0), "Missing GC heap samples");
  const collections = samples.filter(sample => sample.gc !== undefined);
  assert.deepEqual(collections.map(sample => sample.label), gcCheckpoints.map(name => name + ":after"), "Explicit GC checkpoints");
  assert(collections.every(sample => sample.gc.performed === true && sample.gc.scope === "page V8 isolate"), "Explicit page GC failed");
  return collections.length;
}

function verifySuite(rawDirectory, manifest) {
  assert.equal(baseline.length, 4);
  assert.equal(measured.length, 12);
  assert.equal(library.length, 19);
  const expectedReports = groups.map(reportName);
  assert.deepEqual(readdirSync(rawDirectory).filter(name => name.endsWith(".json")).sort(),
    [...expectedReports].sort(), "Expected exactly 29 successful groups");

  const fixtureRows = readFileSync(manifest, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const fixtures = new Map(fixtureRows.map(row => [row.file, row]));
  assert.equal(fixtureRows.length, 31);
  assert.deepEqual([...fixtures.keys()].sort(), [...measured, ...library].map(fixtureName).sort(), "Fixture manifest coverage");

  let hotSamples = 0;
  let gcCollections = 0;
  const reports = [];
  for (const group of groups) {
    const { mode, test } = group;
    const name = reportName(group);
    console.error(`Validating ${name}`);
    const report = JSON.parse(readFileSync(join(rawDirectory, name), "utf8"));
    assert.equal(report.mode, mode);
    assert.equal(report.smoke, false);
    assert.equal(report.failure, undefined);
    assert.equal(report.renderer, "webgl", "Expected a WebGL performance sample");
    assert(report.memory.samples.length > 0, "Missing memory samples");
    if (mode !== "gc") assert(report.memory.samples.every(sample => sample.gc === undefined), "Unexpected GC measurement");
    if (mode === "library") {
      assert.equal(report.fixture, test.name);
      assert.equal(report.projects, 20);
      assert.equal(report.inputs.length, 19);
      library.forEach((entry, index) => checkFixture(report.inputs[index], entry, fixtures));
    } else checkFixture(report, test, fixtures);
    if (mode !== "baseline") checkCounters(report, test);
    if (mode === "hot") hotSamples += countHotEdits(report);
    if (mode === "gc") gcCollections += countGcCollections(report);
    reports.push(report);
  }
  assert.equal(hotSamples, 360);
  assert.equal(gcCollections, 48);
  return { groups: reports.length, hotSamples, gcCollections, reports };
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  const usage = [
    "node tests/studio/run-perf-suite.mjs run <fixture-dir> <raw-dir>",
    "node tests/studio/run-perf-suite.mjs verify <raw-dir> <fixtures.jsonl> [--out <aggregate.json>]",
    "",
    "Generate fixtures with node tests/studio/perf-fixtures.mjs <fixture-dir> --all > fixtures.jsonl.",
    "For run, start a production preview and set STUDIO_URL and PLAYWRIGHT_PATH as needed.",
  ].join("\n");

  if (values.help) {
    console.log(usage);
    return;
  }
  const [command, first, second] = positionals;
  assert(positionals.length === 3 && (command === "verify" || (command === "run" && !values.out)), usage);
  if (command === "run") {
    runSuite(resolve(first), resolve(second));
  } else {
    const aggregate = verifySuite(resolve(first), resolve(second));
    if (values.out) writeFileSync(values.out, JSON.stringify(aggregate) + "\n", { flag: "wx" });
    console.log(`Validated ${aggregate.groups} groups, ${aggregate.hotSamples} hot edits and ${aggregate.gcCollections} explicit GC collections.`);
  }
}

if (import.meta.main) main();
