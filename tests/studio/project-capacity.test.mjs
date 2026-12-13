import assert from "node:assert/strict";
import { test } from "node:test";
import { SceneHistory, SceneOverlay } from "../../packages/core/src/index.ts";
import { entryLimits, encodeProjectFile, measureProjectHistory, normalizedRowBytes, projectAtCurrentCursor,
  maxArchiveBytes, maxInflatedBytes, maxHistoryBytes, maxHistorySteps, maxHistoryBlockRows, maxContainers, maxJsonDepth,
  preflightProjectedProject } from "../../packages/project-file/src/index.ts";
import { readProgramCapabilities } from "../../packages/workflow-kernel/src/programCapabilities.ts";
import { projectCapacity, projectSceneCapacity, evaluatePortabilityAdmission, measureProjectedPortability,
  candidateCapacity, selectedLineageUsage, programPreviewCapacity, verifyProjectedPortability } from "../../apps/studio/src/project/capacity.ts";
import { registerHooks } from "node:module";

const size = { width: 256, height: 64, length: 256 };
const row = (x, state = "minecraft:stone", entity) => ({ x, y: 0, z: 0, state, ...(entity && { entity }) });
const empty = { base: [], edits: [], cursor: 0, revision: 0, formatVersion: 1 };
const project = snapshot => ({ sourceProjectId: "building", sourceRevision: 20, title: "建筑", size, snapshot, assets: [] });
const identity = { head: "base+redo@20", history: "draft", entries: { "assets.json": "empty", "manifest.json": "manifest" } };
const payload = { identity, entryBytes: { "assets.json": 2, "manifest.json": 200 } };
const historyUsage = { rows: 1, steps: 0, bytes: 120, containersUpper: 4, payload };
const input = { size, expandable: true, live: 1, baseRows: 1, changes: 0, spans: 0, occupiedVolume: 1, entities: 0,
  full: historyUsage, current: historyUsage };
const report = options => projectCapacity({ ...input, ...options });
const check = (group, name) => group.checks.find(c => c.metric === name);
const decision = (...args) => evaluatePortabilityAdmission(...args).decision;

test("Q-01 reports the live v5 overage independently from the inspection and construction limits", () => {
  const live = 1_692_586;
  const projected = report({ live, baseRows: live, full: { rows: live }, occupiedVolume: live });
  assert.equal(projected.construction.status, "ok");
  assert.equal(projected.inspection.status, "exceeded");
  assert.match(projected.inspection.reason, /1,000,000/);
  for (const group of [projected.portableCurrent, projected.portableFull]) {
    assert.equal(group.status, "exceeded");
    assert.match(group.reason, /1,692,586.*192,586 over/);
  }
  assert.equal(decision(projected), "block_unportable");
});

test("row, step, span, stamp volume and entity budgets have independent inclusive boundaries", () => {
  for (const n of [999_999, 1_000_000, 1_000_001]) {
    const expected = n > 1_000_000 ? "exceeded" : "ok";
    assert.equal(report({ baseRows: n - 1, changes: 1 }).inspection.status, expected);
    assert.equal(report({ spans: n }).inspection.status, expected);
    assert.equal(report({ occupiedVolume: n }).stamp.status, expected);
    assert.equal(report({ live: n }).stamp.status, expected);
  }
  for (const n of [1_499_999, 1_500_000, 1_500_001]) {
    const expected = n > maxHistoryBlockRows ? "exceeded" : "ok";
    assert.equal(report({ live: n }).portableCurrent.status, expected);
    assert.equal(report({ full: { ...historyUsage, rows: n } }).portableFull.status, expected);
  }
  const bySteps = steps => report({ full: { ...historyUsage, steps } });
  assert.equal(decision(bySteps(32_768)), "allow");
  assert.equal(decision(bySteps(32_769)), "warn_current_only");
  assert.match(evaluatePortabilityAdmission(bySteps(32_769)).reason, /Choose current-only/);
  assert.equal(report({ entities: 1 }).stamp.status, "exceeded");
  assert.equal(report({ live: 0 }).stamp.status, "exceeded");
  assert.equal(report({ size: { ...size, width: 769 } }).construction.status, "exceeded");
  assert.equal(report({ size: { width: 512, height: 512, length: 512 } }).construction.status, "exceeded");
});

test("repainting 500K cells leaves occupancy fixed but grows snapshot and retained history", () => {
  const projected = report({ live: 650_000, baseRows: 650_000, changes: 500_000, full: { ...historyUsage, rows: 1_150_000 } });
  assert.equal(projected.inspection.projected, 1_150_000);
  assert.equal(projected.inspection.status, "exceeded");
  assert.equal(projected.portableFull.projected, 1_150_000);
  assert.equal(projected.portableCurrent.projected, 650_000);
});

test("prefixes, normalized bytes and occupied bounds agree with v5 across previews, moves and a branch", () => {
  const marker = "program-" + "a".repeat(64);
  const recipe = { marker, recipe: { code: "build()", seed: 1, parts: [] } };
  const options = { size, recipes: new Set([marker]), payload: { full: payload, current: payload } };
  const base = row(0, 'test:block[value=界😀"]', Uint8Array.of(0, 9, 10, 100, 255));
  const { entity, ...plain } = base;
  assert.equal(normalizedRowBytes(base), Buffer.byteLength(JSON.stringify({ ...plain, entity: Array.from(entity) })));
  const history = new SceneHistory([base]);
  const part = { id: "arch", name: "拱", min: { x: 0, y: 0, z: 0 }, max: { x: 7, y: 0, z: 0 } };
  const overlay = new SceneOverlay(history);
  function compare(patch, snapshot) {
    const proposed = { ...project(snapshot), recipes: snapshot.entryMeta?.some(e => e.meta.marker === marker) ? [recipe] : undefined };
    const current = projectAtCurrentCursor(proposed).snapshot;
    const result = projectSceneCapacity(history, patch, options);
    for (const [mode, expected] of [["full", snapshot], ["current", current]]) {
      assert.equal(result.input[mode].steps, expected.edits.length);
      assert.equal(result.input[mode].rows, expected.edits.reduce((n, edit) => n + edit.length, expected.base.length));
      assert.equal(result.input[mode].bytes, measureProjectHistory(expected).historyBytes);
      const checked = preflightProjectedProject(proposed, mode);
      assert.equal(checked.entryBytes["history.json"], result.input[mode].bytes);
      assert.equal(checked.entryBytes["workflow.json"] ?? 0, result.workflowBytes[mode]);
    }
    assert.equal(result.input.entities, current.base.filter(b => b.entity !== undefined).length);
    const xs = current.base.map(b => b.x);
    assert.equal(result.input.occupiedVolume, xs.length ? Math.max(...xs) - Math.min(...xs) + 1 : 0);
    return result;
  }
  function apply(patch) {
    const projected = compare(patch, overlay.exportSnapshot());
    overlay.confirm(patch);
    compare(undefined, history.exportSnapshot());
    return projected;
  }
  apply(overlay.stageEdit({ blocks: [row(7)], partChanges: [part], meta: { label: 'quote "界"', marker } }));
  apply(overlay.stageEdit({ blocks: [row(0, "minecraft:air"), row(7, "minecraft:gold_block")],
    partChanges: [{ id: part.id, removed: true }], meta: { label: "删除" }, workflow: { guides: [{ guideId: "plot", name: "Plot",
      kind: "mass", boxes: [{ min: part.min, max: part.max }] }], ownership: [] } }));
  const moved = apply(overlay.stageMove(1));
  assert.equal(moved.input.current.rows, 2);
  assert.equal(moved.input.full.rows, 4);
  apply(overlay.stageMove(2));
  apply(overlay.stageMove(0));
  const branched = apply(overlay.stageEdit({ blocks: [row(0, "minecraft:air")] }));
  assert.equal(branched.input.current.rows, 0);
  assert.equal(branched.input.full.rows, 2);
  assert.equal(branched.input.full.steps, 1);
});

test("common program preview needs only opened history and recipe state, with no bundle or storage backend", async () => {
  const stubs = {
    "./storage.ts": "export const readProjectProgramState = async () => []; export function loadProjectBundle() { throw Error('unexpected bundle read'); }",
    "./libraryStorage.ts": "export function libraryStorage() { throw Error('unexpected storage read'); }",
    "./projectWriteSet.ts": "export const confirmedProjectHistory = null, requireGeneration = null;",
  };
  const hooks = registerHooks({ resolve(id, context, next) {
    if (context.parentURL?.endsWith("/agentProgramsStorage.ts") && Object.hasOwn(stubs, id)) {
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(stubs[id]) };
    }
    return next(id, context);
  } });
  let prepareProgramScene;
  try { ({ prepareProgramScene } = await import("../../apps/studio/src/agentProgramsStorage.ts")); }
  finally { hooks.deregister(); }
  const history = new SceneHistory([row(1)]);
  history.exportSnapshot = history.blocks = () => assert.fail("unexpected full-scene materialization");
  const head = { id: "building", baseId: "root", generation: 0, revision: 0, cursor: 0, summary: { size, title: "building" } };
  const id = "program-" + "b".repeat(64);
  const context = { size, contextRevision: 0, writeRange: null, projectBounds: { min: row(0), max: { x: 255, y: 63, z: 255 } } };
  const source = { code: "build()", seed: 1, label: "paint", delta: { changes: [row(1, "minecraft:gold_block")], writes: 1, parts: [] } };
  for (let i = 0; i < 2; i++) {
    const { info } = await prepareProgramScene(head, history, context, id, "owner", source);
    assert.equal(info.capacity.inspection.projected, 2);
    assert.equal(info.capacity.portableFull.projected, 2);
    assert.equal(info.capacity.portableCurrent.projected, 1);
    assert.equal(decision(info.capacity), "allow");
  }
  const fixed = { ...head, summary: { ...head.summary, expandable: false, size: { width: 1024, height: 1, length: 1 } } };
  const imported = await prepareProgramScene(fixed, history, context, id, "owner", source);
  assert.equal(imported.info.capacity.construction.status, "ok");
  assert.equal(imported.info.capacity.construction.projected, 1);
  assert.equal(projectSceneCapacity(history, undefined, { size: fixed.summary.size }).report.construction.status, "ok");
  const unknown = await prepareProgramScene({ ...head, assetsId: "unmeasured" }, history, context, id, "owner", source);
  assert.equal(decision(unknown.info.capacity), "verify_required");
});

test("conservative boundaries request verification and a certificate is scoped to head, projection, mode and entry identities", async () => {
  const p = project({ ...empty, base: [row(3)] });
  const usage = { ...historyUsage, bytes: undefined, byteRange: { lower: 40, upper: maxHistoryBytes + 1 }, containersUpper: maxContainers + 1 };
  assert.equal(decision(report({ full: usage })), "verify_required");
  let calls = 0;
  const certificate = await verifyProjectedPortability(p, "full", identity, async (value, mode) => {
    calls++;
    assert.equal(value.snapshot.base[0].x, 3);
    return measureProjectedPortability(value, mode);
  });
  assert.equal(calls, 1);
  assert.equal(certificate.verification.measurement.archiveBytes, encodeProjectFile(p).length);
  const certified = { ...usage, payload: { identity, certificate } };
  assert.equal(decision(report({ full: certified })), "allow");
  assert.equal(report({ current: certified }).portableCurrent.status, "unknown");
  const delta = { ...historyUsage, payload: { identity: { ...identity, history: "next" }, certificate } };
  assert.equal(decision(report({ full: delta })), "allow");
  for (const changed of [{ ...identity, head: "rebased" }, { ...identity, entries: { ...identity.entries, "assets.json": "changed" } }]) {
    assert.equal(decision(report({ full: { ...delta, payload: { identity: changed, certificate } } })), "verify_required");
  }
  const structure = depth => ({ ...historyUsage, payload: { ...payload, structure: { "assets.json": { depth, containers: maxContainers } } } });
  assert.equal(decision(report({ full: structure(maxJsonDepth) })), "allow");
  assert.equal(decision(report({ full: structure(maxJsonDepth + 1) })), "warn_current_only");
});

test("oversized current buildings can recover by reducing their excess while retained history grows", () => {
  const oversized = (n, rows) => report({ live: n, baseRows: n, full: { ...historyUsage, rows } });
  const old = oversized(1_692_586, 2_000_000);
  assert.equal(decision(oversized(1_692_585, 2_000_001), old), "allow_recovery");
  assert.equal(decision(oversized(1_692_587, 2_000_001), old), "block_unportable");
  assert.equal(decision(old, old), "block_unportable");
});

test("headless discovery advertises the same portable budgets as the v5 codec", () => {
  const { capacity } = readProgramCapabilities();
  const fmt = n => n.toLocaleString("en-US");
  for (const description of [capacity.portableFull, capacity.portableCurrent]) {
    for (const limit of [fmt(maxHistoryBlockRows), ...[maxHistoryBytes, maxArchiveBytes, maxInflatedBytes].map(n => n / 2**20 + " MiB")]) {
      assert.ok(description.includes(limit), limit);
    }
  }
  assert.ok(capacity.portableFull.includes(fmt(maxHistorySteps)));
});

test("entity-heavy projected history and stale immutable attachments use the proposed bytes in both modes", async () => {
  const history = new SceneHistory([row(0)]);
  const overlay = new SceneOverlay(history);
  const entity = Uint8Array.from({ length: 256 * 1024 }, (_, i) => i % 256);
  const patch = overlay.stageEdit({ blocks: [row(0, "minecraft:chest", entity)] });
  const p = { ...project(overlay.exportSnapshot()), source: new Uint8Array(2 ** 20), sourceFormat: "nbt" };
  const ids = { ...identity, entries: { ...identity.entries, "source.nbt": "sha-source" } };
  const proposed = projectSceneCapacity(history, patch, { size }).input;
  for (const mode of ["full", "current"]) {
    const proof = await verifyProjectedPortability(p, mode, ids);
    assert.ok(proof.verification.fits);
    const { measurement } = proof.verification;
    assert.equal(proposed[mode].bytes, measurement.entryBytes["history.json"]);
    assert.equal(measurement.archiveBytes, encodeProjectFile(p, mode).length);
    assert.equal(measurement.packedBytes["source.nbt"], p.source.length);
  }
  const over = { ...p, source: new Uint8Array(entryLimits["source.nbt"] + 1) };
  const invalid = await verifyProjectedPortability(over, "current", { ...ids, history: "oversize" });
  assert.equal(invalid.verification.fits, false);
  assert.throws(() => encodeProjectFile(over, "current"), { message: invalid.verification.reason });
  assert.equal(history.blockCount, 1);
  assert.equal(history.blockAt(row(0)).entity, undefined);
});

test("inflated and compression bounds request exact certification independently", () => {
  const bytes = { "manifest.json": 200, "assets.json": 32 * 2 ** 20, "source.schem": 32 * 2 ** 20 };
  const ids = { ...identity, entries: { ...identity.entries, "source.schem": "source" } };
  const full = { ...historyUsage, bytes: undefined, byteRange: { lower: 60 * 2 ** 20, upper: maxHistoryBytes },
    payload: { identity: ids, entryBytes: bytes } };
  const projected = report({ full }).portableFull;
  assert.equal(check(projected, "inflated ZIP bytes").status, "unknown");
  assert.equal(check(projected, "compressed ZIP bytes").status, "unknown");
  assert.equal(decision(report({ full })), "verify_required");
});

test("recovery requires disjoint improving bounds or an exact measurement", () => {
  const mib = 2 ** 20;
  const sized = (lower, upper = lower) => {
    const usage = { ...historyUsage, bytes: undefined, byteRange: { lower: lower * mib, upper: upper * mib } };
    return report({ full: usage, current: usage });
  };
  const previous = sized(110);
  assert.equal(decision(sized(100, 120), previous), "verify_required");
  assert.equal(decision(sized(110), sized(100, 120)), "verify_required");
  assert.equal(decision(sized(100, 110), previous), "verify_required");
  assert.equal(decision(sized(100, 109), previous), "allow_recovery");
  assert.equal(decision(sized(111, 120), previous), "block_unportable");
});

test("exact preflight retains the source entry's measured overage through recovery admission", async () => {
  const limit = entryLimits["source.schem"];
  const source = new Uint8Array(limit + 2);
  async function certified(excess) {
    const ids = { ...identity, entries: { ...identity.entries, "source.schem": "source-" + excess } };
    const proposed = { ...project(empty), source: source.subarray(0, limit + excess) };
    const usage = {};
    for (const mode of ["full", "current"]) {
      const certificate = await verifyProjectedPortability(proposed, mode, ids);
      const [failure] = certificate.verification.exceeded;
      assert.deepEqual([failure.metric, failure.projected, failure.limit], ["source.schem bytes", limit + excess, limit]);
      usage[mode] = { ...historyUsage, payload: { identity: ids, certificate } };
    }
    return report(usage);
  }
  const old = await certified(2), next = await certified(1);
  assert.equal(decision(next, old), "allow_recovery");
  assert.equal(decision(old, next), "block_unportable");
});

test("queued drafts carry their own prefix through appends, moves, branching and FIFO receipts", () => {
  const history = new SceneHistory([row(1)]);
  const overlay = new SceneOverlay(history);
  function preview(patch, baseRows) {
    const projected = projectSceneCapacity(history, patch, { size, overlay }).input;
    const snapshot = overlay.exportSnapshot();
    const current = projectAtCurrentCursor(project(snapshot)).snapshot;
    assert.equal(projected.baseRows, baseRows);
    assert.equal(projected.full.bytes, measureProjectHistory(snapshot).historyBytes);
    assert.equal(projected.current.bytes, measureProjectHistory(current).historyBytes);
    assert.equal(projected.live, current.base.length);
    const xs = current.base.map(b => b.x);
    assert.equal(projected.occupiedVolume, Math.max(...xs) - Math.min(...xs) + 1);
    return patch;
  }
  const first = preview(overlay.stageEdit({ blocks: [row(8)] }), 1);
  const second = preview(overlay.stageEdit({ blocks: [row(1, "minecraft:air"), row(4)] }), 2);
  // A sibling overlay can project between steps without altering the queued prefix.
  const other = new SceneOverlay(history);
  projectSceneCapacity(history, other.stageEdit({ blocks: [row(20)] }), { size });
  overlay.confirm(first);
  preview(overlay.stageMove(1), 2);
  assert.equal(projectSceneCapacity(history, second, { size, overlay }).input.full.steps, 2);
  preview(overlay.stageMove(2), 2);
  preview(overlay.stageMove(0), 2);
  preview(overlay.stageEdit({ blocks: [row(2)] }), 1);
  assert.equal(history.version, 1);
  assert.equal(overlay.nextPending, second);
});

test("an external commit with the same numeric head as draft one invalidates its cached prefix", () => {
  const history = new SceneHistory();
  const overlay = new SceneOverlay(history);
  const first = overlay.stageEdit({ blocks: [row(1)] });
  projectSceneCapacity(history, first, { size });
  const second = overlay.stageEdit({ blocks: [row(2)] });
  history.apply([row(3)]);
  assert.deepEqual(history.head, second.from);
  const reopened = SceneHistory.fromSnapshot(history.exportSnapshot());
  assert.throws(() => projectSceneCapacity(reopened, second, { size }), /Rebase/);
  assert.throws(() => projectSceneCapacity(history, second, { size }), /Rebase/);
  assert.throws(() => projectSceneCapacity(history, second, { size, overlay }), /changed while drafts were pending/);
});

test("build feedback counts the selected steps and repaint rows and drops their redo suffix", () => {
  const history = new SceneHistory([row(0)]);
  // Repeated edits keep occupancy at one while the retained row count increases.
  for (let i = 0; i < maxHistorySteps; i++) history.apply([row(0, i % 2 ? "minecraft:stone" : "minecraft:dirt")]);
  const feedback = (changes = 1) => candidateCapacity(history.blockCount, size,
    { summary: { added: 0, removed: 0 }, changes: new Array(changes), ownership: [] }, selectedLineageUsage(history));
  assert.match(feedback().portableFull, /32,769 retained steps, 1 over/);
  history.restoreVersion(maxHistorySteps - 1);
  assert.deepEqual(selectedLineageUsage(history), { steps: maxHistorySteps - 1, rows: maxHistorySteps });
  assert.match(feedback(maxHistoryBlockRows - maxHistorySteps + 1).portableFull, /1,500,001 retained v5 rows, 1 over/);
  assert.doesNotMatch(feedback().portableFull, /over the/);
});

test("deleting the sole invalid live row restores current-only validity immediately", () => {
  const history = new SceneHistory();
  history.apply([row(0, "test:" + "a".repeat(2048))]);
  const overlay = new SceneOverlay(history);
  const options = { size, payload: { full: payload, current: payload } };
  assert.equal(projectSceneCapacity(history, undefined, options).report.portableCurrent.status, "unknown");
  const patch = overlay.stageEdit({ blocks: [row(0, "minecraft:air")] });
  const { report } = projectSceneCapacity(history, patch, options);
  assert.equal(report.portableFull.status, "unknown");
  assert.equal(report.portableCurrent.status, "ok");
  assert.equal(measureProjectedPortability(project(overlay.exportSnapshot()), "current").fits, true);
});

test("fresh program attachments reuse validated retained recipes and measure the added record", () => {
  const history = new SceneHistory();
  const record = i => ({ marker: "program-" + String(i).padStart(64, "0"), recipe: { code: "build(" + i + ")", parts: [], seed: 0 } });
  const records = [record(1), record(2)];
  const head = { id: "project", baseId: "base", summary: { title: "test", size }, generation: 0 };
  function preview(id, records, sizeOverride = size) {
    return programPreviewCapacity({ ...head, programStateId: id }, history, undefined, sizeOverride, id,
      new Map(records.map(rec => [rec.marker, rec])));
  }
  function commit(rec, x) {
    history.apply([row(x)], [], { marker: rec.marker });
    head.generation++;
  }
  records.forEach(commit);
  const old = preview("first", records);
  assert.equal(old.portableFull.status, "ok");
  const next = record(3);
  commit(next, 2);
  let rescans = 0;
  const retained = structuredClone(records).map(rec => ({
    marker: rec.marker, get recipe() { rescans++; return rec.recipe; },
  }));
  const updated = preview("second", [...retained, next]);
  assert.equal(rescans, 0);
  const expected = preflightProjectedProject({ ...project(history.exportSnapshot()), recipes: [...records, next] }, "full");
  assert.equal(check(updated.portableFull, "recipes.json bytes").projected, expected.entryBytes["recipes.json"]);
  const changed = { ...next, recipe: { ...next.recipe, code: "build(changed)" } };
  const replaced = preview("independent-replacement", [...records, changed]);
  assert.ok(check(replaced.portableFull, "recipes.json bytes").projected > expected.entryBytes["recipes.json"]);
});

test("recovery requests verification when an unknown history range may improve alongside an unchanged overage", () => {
  const mib = 2 ** 20;
  const sourceOver = { identity: { history: "h", head: "p", entries: { "manifest.json": "m", "assets.json": "a", "source.schem": "s" } },
    entryBytes: { "manifest.json": 200, "assets.json": 2, "source.schem": 32 * mib + 10 } };
  const make = (lower, upper) => {
    const usage = { ...historyUsage, bytes: undefined, byteRange: { lower: lower * mib, upper: upper * mib }, payload: sourceOver };
    return report({ full: usage, current: usage });
  };
  assert.equal(decision(make(90, 100), make(95, 110)), "verify_required");
});

test("exact asset entry budget reduction allows recovery and invalid history is never masked by oversized source", async () => {
  const mib = 1024 * 1024;
  const entity = new Uint8Array(32 * mib);
  async function assetReport(length) {
    const p = { ...project({ formatVersion: 1, cursor: 0, revision: 0, base: [], edits: [] }),
      assets: [{ id: "a", title: "a", width: 1, length: 1, blocks: [{ x: 0, y: 0, z: 0, state: "minecraft:stone", entity: entity.subarray(0, length) }] }] };
    const identity = { history: "h", head: "p", entries: { "manifest.json": "m", "assets.json": "a" + length } };
    const full = await verifyProjectedPortability(p, "full", identity);
    const current = await verifyProjectedPortability(p, "current", identity);
    return projectCapacity({ size, live: 0, baseRows: 0, changes: 0,
      full: { rows: 0, steps: 0, payload: { identity, certificate: full } },
      current: { rows: 0, steps: 0, payload: { identity, certificate: current } } });
  }
  const older = await assetReport(entity.length);
  const smaller = await assetReport(entity.length - 1);
  assert.equal(decision(smaller, older), "allow_recovery");

  const source = new Uint8Array(32 * mib + 2);
  async function sourceReport(extra, state) {
    const snap = { formatVersion: 1, cursor: 0, revision: 0, base: state ? [{ x: 0, y: 0, z: 0, state }] : [], edits: [] };
    const p = { ...project(snap), source: source.subarray(0, 32 * mib + extra) };
    const identity = { history: "h" + (state ?? ""), head: "p", entries: { "manifest.json": "m", "assets.json": "a", "source.schem": "s" + extra } };
    const full = await verifyProjectedPortability(p, "full", identity);
    const current = await verifyProjectedPortability(p, "current", identity);
    return projectCapacity({ size, live: state ? 1 : 0, baseRows: state ? 1 : 0, changes: 0,
      full: { rows: state ? 1 : 0, steps: 0, payload: { identity, certificate: full } },
      current: { rows: state ? 1 : 0, steps: 0, payload: { identity, certificate: current } } });
  }
  const beforeInvalid = await sourceReport(2, undefined);
  const withInvalid = await sourceReport(1, "test:" + "a".repeat(2048));
  assert.equal(decision(withInvalid, beforeInvalid), "block_unportable");
});
