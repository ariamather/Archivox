import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { availableParallelism, cpus, release, totalmem, version } from "node:os";
import { basename, dirname, extname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { air, cases, paint } from "./perf-cases.mjs";
import { coldTiming, editSummary, editTiming, geometryMemory, listenForEdit, openTiming, snapshot, timeout } from "./perf-events.mjs";
import { memoryProbe } from "./perf-memory.mjs";

const round = value => Math.round(value * 10) / 10;
const elapsed = start => round(performance.now() - start);
const repo = fileURLToPath(new URL("../../", import.meta.url));
const settings = { viewport: { width: 1440, height: 920 }, deviceScaleFactor: 1 };
const launchArgs = ["--enable-unsafe-swiftshader"];
const fileTitle = (page, title) => page.locator(".project-title").and(page.getByRole("button", { name: title, exact: true }));

function localCommand(program, args) {
  try { return execFileSync(program, args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 4000 }).trim(); }
  catch { return null; }
}

async function environment(browser, page, platform, run = {}) {
  let info;
  let gpuError;
  let cdp;
  try {
    cdp = await browser.newBrowserCDPSession();
    info = await cdp.send("SystemInfo.getInfo");
  } catch (error) { gpuError = String(error); }
  finally { await cdp?.detach().catch(() => {}); }
  const gpu = info?.gpu?.auxAttributes?.glRenderer ?? null;
  return { platform: platform ?? process.platform, browser: browser.version(), gpu,
    environment: { cpu: cpus()[0]?.model ?? null, logicalCores: cpus().length, availableParallelism: availableParallelism(),
      totalRamBytes: totalmem(), platform: process.platform, arch: process.arch, osVersion: version(), osRelease: release(),
      macOSVersion: process.platform === "darwin" ? localCommand("sw_vers", ["-productVersion"]) : null,
      node: process.version, pnpm: process.env.VS_PERF_PNPM ?? null, browser: browser.version(), studioVersion: process.env.VS_PERF_STUDIO_VERSION ?? null,
      executablePath: process.env.CHROME_PATH ?? null, gpu: info?.gpu ?? null,
      ...(info?.gpu ? {} : { gpuReason: gpuError ?? "CDP did not return GPU details" }),
      viewport: page.viewportSize(), hostTimeOriginMs: performance.timeOrigin,
      harnessRevision: process.env.VS_PERF_HARNESS_REVISION ?? localCommand("git", ["rev-parse", "HEAD"]),
      harnessDigest: process.env.VS_PERF_HARNESS_DIGEST ?? null,
      buildRevision: process.env.VS_PERF_REVISION ?? null, buildDigest: process.env.VS_PERF_BUILD_DIGEST ?? null,
      buildLabel: process.env.VS_PERF_BUILD ?? null, capturedAt: new Date().toISOString(), ...run,
    } };
}

async function fixtureInfo(fixture) {
  const { name, ext } = parse(fixture);
  const test = cases.find(test => test.name === name && ext === `.${test.extension}`);
  assert(test, `Unrecognized benchmark fixture ${basename(fixture)}`);
  const contents = await readFile(fixture);
  return { test, file: { fixture: basename(fixture), bytes: contents.length, blocks: test.count, size: test.size,
    sha256: createHash("sha256").update(contents).digest("hex") } };
}

function studio(page, openArtifact) {
  const button = name => page.getByRole("button", { name, exact: true });
  const viewport = page.locator(".build-viewport");
  const saved = () => page.locator(".save-status").filter({ hasText: "已存于本机" }).waitFor({ timeout });
  const ready = async () => {
    await saved();
    await viewport.waitFor({ timeout });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  const state = page.locator(".block-detail > code");
  const showState = expected => state.filter({ hasText: new RegExp(`^${RegExp.escape(expected)}$`) }).waitFor({ timeout });
  const inspect = async ({ x, y, z }) => {
    const form = page.locator(".coordinate-form");
    if (!await form.isVisible()) await page.getByText("按坐标查看", { exact: true }).click({ timeout });
    for (const [axis, value] of Object.entries({ x, y, z })) await form.locator(`input[name=${axis}]`).fill(String(value));
    await form.locator("button").click({ timeout });
  };
  const checkCount = async expected => {
    const summary = (await page.locator(".structure-card p").textContent()).trim();
    if (!expected) assert.match(summary, /^建筑为空/);
    else assert.equal(Number(summary.split(" ")[0].replace(/[^0-9]/g, "")), expected);
  };
  const preview = async fixture => {
    if (openArtifact) await openArtifact(fixture, () => button("导入蓝图或工程包").click());
    else await page.locator('input[type="file"][accept*=".schem"]').setInputFiles(fixture, { timeout });
    const confirm = button(extname(fixture) === ".voxelproj" ? "作为独立副本打开" : "作为新工程打开");
    await confirm.waitFor({ timeout });
    return confirm;
  };
  const renderer = async () => {
    const mode = await viewport.getAttribute("data-renderer");
    assert(["webgl", "canvas"].includes(mode), `Unexpected renderer ${mode}`);
    return mode;
  };
  return { button, saved, ready, state, showState, inspect, checkCount, preview, renderer };
}

// Preserve the original Windows adapter API and the original elapsed-time boundaries.
export async function exercisePerformance(browser, page, fixture, { url, openArtifact, saveArtifact, pids, platform, smoke = false, run } = {}) {
  const { test, file } = await fixtureInfo(fixture);
  const { name, count } = test;
  const errors = [];
  const pageError = error => errors.push(error.message);
  page.on("pageerror", pageError);
  const { button, ready, renderer, checkCount, preview } = studio(page, openArtifact);
  if (url) await page.goto(url);
  await ready();
  const hardware = await environment(browser, page, platform, run);
  const memory = await memoryProbe(browser, page, pids);
  await memory.start();
  const report = { mode: "baseline", smoke, ...file, ...hardware };
  try {
    let start = performance.now();
    const confirm = await preview(fixture);
    report.importPreviewMs = elapsed(start);

    start = performance.now();
    await confirm.click({ timeout });
    await page.locator(".project-title").filter({ hasText: name }).waitFor({ timeout });
    await ready();
    report.importAndOpenMs = elapsed(start);
    await checkCount(count);
    report.renderer = await renderer();

    await page.getByText("按坐标查看", { exact: true }).click();
    await page.locator(".coordinate-form input[name=y]").fill("0");
    await page.locator(".coordinate-form button").click();
    const initial = test.cell.y === 0 ? test.initial : "minecraft:oak_planks";
    assert.equal(await page.locator(".block-detail code").textContent(), initial);
    start = performance.now();
    await page.locator(".block-actions").getByRole("button", { name: "放置", exact: true }).click({ timeout });
    await page.locator(".block-detail code").filter({ hasText: paint }).waitFor({ timeout });
    await ready();
    report.singleEditAndSaveMs = elapsed(start);

    async function artifact(kind, action) {
      if (saveArtifact) return saveArtifact(action, kind);
      const pending = page.waitForEvent("download", { timeout });
      await action();
      return readFile(await (await pending).path());
    }
    start = performance.now();
    const output = await artifact("schem", () => button("导出").click({ timeout }));
    assert.equal(output.subarray(0, 2).toString("hex"), "1f8b");
    report.schematic = { elapsedMs: elapsed(start), bytes: output.length };

    const toastClose = button("关闭消息");
    if (await toastClose.isVisible()) await toastClose.click();
    await button("相机与导览").click();
    start = performance.now();
    const png = await artifact("png", () => button("PNG 快照").click({ timeout }));
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    report.png = { elapsedMs: elapsed(start), bytes: png.length, width: png.readUInt32BE(16), height: png.readUInt32BE(20) };

    start = performance.now();
    await page.reload({ timeout });
    await page.locator(".project-title").filter({ hasText: name }).waitFor({ timeout });
    await ready();
    report.reopenMs = elapsed(start);
    assert.deepEqual(errors, []);
  } finally {
    page.off("pageerror", pageError);
    report.memory = await memory.stop();
    Object.assign(report, report.memory.baseline);
  }
  return report;
}

async function selectEdit(page, controls, test) {
  if (test.lever) {
    await controls.inspect(test.lever);
    await controls.showState(test.leverState);
  }
  await controls.inspect(test.cell);
  await controls.showState(test.initial);
  const nextState = current => current === paint ? air : paint;
  if (!test.initialMaterial) {
    return { initial: test.initial, next: nextState,
      async apply(after) {
        const buttons = page.locator(".block-actions");
        const button = buttons.getByRole("button", { name: after === paint ? "放置" : "擦除", exact: true });
        await listenForEdit(page, ".block-actions button");
        await button.click({ timeout });
      },
      verify: controls.showState,
    };
  }
  const editor = page.locator(".template-editor");
  const field = editor.locator("input[name=material]");
  const nextMaterial = current => current === test.initialMaterial ? "minecraft:red_wool" : test.initialMaterial;
  async function verify(expected) {
    await editor.waitFor({ timeout });
    assert.equal(await field.inputValue({ timeout }), expected);
    assert.match(await page.locator(".block-detail > .subtle").first().textContent(), /方块实体/);
  }
  await verify(test.initialMaterial);
  return { initial: test.initialMaterial, next: nextMaterial, verify,
    async apply(after) {
      await field.fill(after, { timeout });
      await listenForEdit(page, ".template-editor .mod-state-commit");
      await editor.getByRole("button", { name: "应用部件改动", exact: true }).click({ timeout });
    },
  };
}

function dropped(before, after, attempts, completed) {
  const count = key => (after[key] ?? 0) - (before[key] ?? 0);
  return { attempted: attempts, completed, appRejected: count("inputRejected"),
    busy: count("inputRejected.busy"), dirty: count("inputRejected.dirty"), disabled: count("inputRejected.disabled") };
}

async function exerciseDisabledClick(page, controls) {
  const redo = controls.button("重做");
  assert(await redo.isDisabled(), "Redo must be disabled at the tip of history");
  await redo.scrollIntoViewIfNeeded({ timeout });
  const box = await redo.boundingBox({ timeout });
  assert(box, "The disabled Redo button must have a visible click target");
  const before = await snapshot(page);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  const after = await snapshot(page);
  assert(!after.events.slice(before.events.length).some(event => event.name === "persisted"));
  const rejected = dropped(before.counters, after.counters, 1, 0);
  assert.equal(rejected.disabled, 1, "The app must count the trusted attempt on a disabled edit control");
  return rejected;
}

export async function exercisePhaseZero(browser, page, fixture, { url, openArtifact, pids, platform, mode = "hot", n = 30, smoke = false, run } = {}) {
  assert(["hot", "gc"].includes(mode));
  assert(Number.isSafeInteger(n) && n >= (smoke ? 1 : 30), "A measured hot round requires at least 30 valid edits (use --smoke for an abbreviated run).");
  const { test, file } = await fixtureInfo(fixture);
  const report = { mode, smoke, ...file };
  const errors = [];
  const pageError = error => errors.push(error.message);
  page.on("pageerror", pageError);
  const controls = studio(page, openArtifact);
  const memory = await memoryProbe(browser, page, pids, { workers: true });
  const raw = {};
  const samples = [];
  let opened;
  try {
    if (mode === "hot") await memory.start();
    if (url) await page.goto(url, { timeout });
    await controls.ready();
    const starter = await openTiming(page, "starter");
    raw.cold = await snapshot(page);
    if (mode === "gc") await memory.checkpoint("coldFirstFrame");
    const confirm = await controls.preview(fixture);
    const openingOffset = (await snapshot(page)).events.length;
    await confirm.click({ timeout });
    await fileTitle(page, test.name).waitFor({ timeout });
    await controls.ready();
    await controls.checkCount(test.count);
    opened = await openTiming(page, "import", openingOffset, undefined, test.entityCount);
    report.renderer = await controls.renderer();
    if (test.history) assert.equal(opened.revision, test.history);
    if (mode === "gc") await memory.checkpoint("importedFirstFrame");

    const edit = await selectEdit(page, controls, test);
    const before = await snapshot(page);
    let scene = opened;
    let current = edit.initial;
    for (let index = 1; index <= (mode === "gc" ? 1 : n); index++) {
      const next = edit.next(current);
      assert.notEqual(next, current);
      await edit.apply(next);
      scene = await editTiming(page, scene, index, { before: current, after: next }, test.entityCount);
      await controls.saved();
      await edit.verify(next);
      if (mode === "hot") samples.push(scene);
      current = next;
    }
    raw.active = await snapshot(page);
    if (mode === "hot") {
      assert.equal(new Set(samples.map(sample => sample.editId)).size, n);
      report.hotEdits = { samples, percentiles: editSummary(samples), percentileMethod: "nearest rank",
        interval: "Trusted click event timestamp to matched application event on the same performance clock.",
        inputDrops: dropped(before.counters, raw.active.counters, n, samples.length),
        counters: Object.fromEntries(Object.entries(raw.active.counters).map(([name, count]) => [name, count - (before.counters[name] ?? 0)])) };
      report.hotEdits.disabledClickProbe = await exerciseDisabledClick(page, controls);
      raw.afterDisabledClick = await snapshot(page);
    } else await memory.checkpoint("editedFirstFrame");

    await page.reload({ timeout });
    await fileTitle(page, test.name).waitFor({ timeout });
    await controls.ready();
    const reopened = await openTiming(page, "startup", 0, scene, test.entityCount);
    await controls.inspect(test.cell);
    await edit.verify(current);
    raw.reopen = await snapshot(page);
    if (mode === "gc") await memory.checkpoint("reopenedFirstFrame");
    else report.startup = { cold: coldTiming(raw.cold, starter), imported: opened,
      reopen: { ...reopened, navigation: coldTiming(raw.reopen, reopened) } };
    assert.deepEqual(errors, []);
  } catch (error) {
    raw.failure = await snapshot(page).catch(() => null);
    report.failure = { message: String(error), samples };
    error.report = report;
    throw error;
  } finally {
    page.off("pageerror", pageError);
    report.memory = await memory.stop();
    const snapshots = Object.values(raw).filter(Boolean);
    report.memory.geometry = geometryMemory(...snapshots);
    if (opened) report.memory.fixtureGeometry = geometryMemory(...snapshots.map(({ events }) => ({
      events: events.filter(event => event.projectId === opened.projectId),
    })));
    report.raw = raw;
    Object.assign(report, await environment(browser, page, platform, run));
  }
  return report;
}

export async function exerciseLibrary(browser, page, directory, { url, pids, platform, smoke = false, run } = {}) {
  const entries = cases.filter(test => test.group === "library");
  const files = entries.map(test => join(directory, `${test.name}.${test.extension}`));
  const inputs = await Promise.all(files.map(async path => (await fixtureInfo(path)).file));
  const errors = [];
  const pageError = error => errors.push(error.message);
  page.on("pageerror", pageError);
  const controls = studio(page);
  if (url) await page.goto(url, { timeout });
  await controls.ready();
  const starter = await page.locator(".project-title").textContent();
  for (const [index, file] of files.entries()) {
    const confirm = await controls.preview(file);
    await confirm.click({ timeout });
    await fileTitle(page, entries[index].name).waitFor({ timeout });
    await controls.ready();
  }
  const rows = page.locator(".project-picker .project-row");
  const waitRows = count => page.waitForFunction(count => document.querySelectorAll(".project-picker .project-row").length === count, count, { timeout });
  await controls.button("工程库").click({ timeout });
  await waitRows(20);
  await rows.locator(".project-open").and(page.getByRole("button", { name: starter, exact: true })).waitFor({ timeout });
  await page.getByRole("dialog").getByRole("button", { name: "关闭", exact: true }).click({ timeout });

  const report = { mode: "library", smoke, fixture: "library-20", projects: files.length + 1, starterProject: starter,
    inputs, ...await environment(browser, page, platform, run) };
  const memory = await memoryProbe(browser, page, pids, { workers: true });
  const raw = {};
  try {
    await memory.start();
    await page.reload({ timeout });
    await fileTitle(page, "library-20").waitFor({ timeout });
    await controls.ready();
    const startup = await openTiming(page, "startup");
    raw.reopen = await snapshot(page);
    report.startup = coldTiming(raw.reopen, startup);
    report.switches = [];
    for (const { name, count } of [entries[0], entries.at(-1)]) {
      const start = performance.now();
      await controls.button("工程库").click({ timeout });
      await waitRows(20);
      const row = rows.locator(`.project-open[title="${name}"]`);
      const listVisibleMs = elapsed(start);
      await row.waitFor({ timeout });
      const eventOffset = (await snapshot(page)).events.length;
      await row.click({ timeout });
      await fileTitle(page, name).waitFor({ timeout });
      await controls.ready();
      await controls.checkCount(count);
      const opened = await openTiming(page, "library", eventOffset);
      report.switches.push({ name, listVisibleMs, ...opened });
    }
    assert.notEqual(report.switches[0].projectId, startup.projectId);
    assert.equal(report.switches[1].projectId, startup.projectId);
    report.renderer = await controls.renderer();
    raw.switched = await snapshot(page);
    assert.deepEqual(errors, []);
  } finally {
    page.off("pageerror", pageError);
    report.memory = await memory.stop();
    report.memory.geometry = geometryMemory(...Object.values(raw));
    report.raw = raw;
  }
  return report;
}

async function saveReport(out, report, suffix = "") {
  if (!out) return;
  const directory = resolve(out);
  await mkdir(directory, { recursive: true });
  const filename = `${parse(report.fixture).name}.${report.mode}${suffix}.json`;
  await writeFile(join(directory, filename), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
}

async function cli() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    mode: { type: "string", default: "baseline" }, n: { type: "string" }, out: { type: "string" },
    smoke: { type: "boolean" }, headed: { type: "boolean" },
  } });
  assert(["baseline", "hot", "gc", "library", "all"].includes(values.mode), "Use --mode baseline|hot|gc|library|all.");
  assert(positionals.length > 0, "Supply fixture paths or a fixture directory for --mode library.");
  assert(values.mode !== "library" || positionals.length === 1, "Supply one fixture directory for --mode library.");
  const n = Number(values.n ?? (values.smoke ? 2 : 30));
  const require = createRequire(import.meta.url);
  const playwright = process.env.PLAYWRIGHT_PATH ?? "playwright";
  const { chromium } = require(playwright);
  const playVersion = require(join(dirname(require.resolve(playwright)), "package.json")).version;
  for (const argument of positionals) {
    for (const mode of values.mode === "all" ? ["baseline", "hot", "gc"] : [values.mode]) {
      const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: !values.headed, args: launchArgs });
      try {
        const page = await browser.newPage(settings);
        const url = new URL(process.env.STUDIO_URL ?? "http://127.0.0.1:4186/");
        if (mode === "baseline") url.searchParams.delete("perf");
        else url.searchParams.set("perf", "1");
        const options = { url: url.href, mode, n, smoke: Boolean(values.smoke),
          run: { playwright: playVersion, launchArgs, headless: !values.headed, studioUrl: url.href } };
        const fixture = resolve(argument);
        const report = await (mode === "baseline" ? exercisePerformance : mode === "library" ? exerciseLibrary : exercisePhaseZero)(browser, page, fixture, options);
        await saveReport(values.out, report);
        console.log(JSON.stringify(report));
      } catch (error) {
        if (error.report) await saveReport(values.out, error.report, ".failed");
        throw error;
      } finally { await browser.close(); }
    }
  }
}

if (import.meta.main) await cli();
