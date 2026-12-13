import assert from "node:assert/strict";
import { test } from "node:test";
import { SceneHistory, type SceneHistorySnapshot } from "../../core/src/index.ts";
import { workflowFixture, size } from "../../core/test/workflow-fixture.ts";
import { entryLimits, readArchive } from "../src/archive.ts";
import { maxHistoryBlockRows, maxHistorySteps } from "../src/historyExport.ts";
import { decodeProjectFile, encodeProjectFile, measureProjectHistory, preflightProjectedProject, ProjectHistoryBudgetError, type PortableProject } from "../src/index.ts";

const point = (x = 0, y = 0, z = 0) => ({ x, y, z });
const stone = { ...point(), state: "minecraft:stone" };
const brass = { ...point(), state: "minecraft:gold_block" };
const air = { ...point(), state: "minecraft:air" };
const empty = (): SceneHistorySnapshot => ({ formatVersion: 1, cursor: 0, revision: 0, base: [], edits: [] });
const portable = (snapshot: SceneHistorySnapshot): PortableProject => ({
  sourceProjectId: "local-project", sourceRevision: 12, title: "建筑", size, snapshot, assets: [],
});

test("retained history counts base and all edit block rows at and above the exact budget", () => {
  const rowCount = 1500;
  const stoneRows = Array.from({ length: rowCount }, (_, x) => ({ ...stone, x }));
  const brassRows = Array.from({ length: rowCount }, (_, x) => ({ ...brass, x }));
  const snapshot = { ...empty(), base: stoneRows, revision: 1000,
    edits: Array.from({ length: 999 }, (_, ix) => ix % 2 === 0 ? brassRows : stoneRows) };
  assert.deepEqual(measureProjectHistory(snapshot).exceeded, []);
  snapshot.edits.push([stone]);
  const exceeded = [{ kind: "blockRows", value: maxHistoryBlockRows + 1, limit: maxHistoryBlockRows }];
  assert.throws(() => encodeProjectFile({ ...portable(snapshot), size: { ...size, width: rowCount } }), (error: unknown) => {
    assert.ok(error instanceof ProjectHistoryBudgetError);
    assert.deepEqual(error.exceeded, exceeded);
    return true;
  });
});

test("32,768 real edits export and round trip, while the 32,769th requires consent", () => {
  const history = new SceneHistory([stone]);
  for (let at = 0; at < maxHistorySteps; at++) assert.ok(history.apply([at % 2 ? stone : brass]));
  assert.equal(decodeProjectFile(encodeProjectFile(portable(history.exportSnapshot()))).snapshot.edits.length, maxHistorySteps);
  assert.ok(history.apply([brass]));
  assert.ok(history.undo());
  const project = portable(history.exportSnapshot());
  assert.throws(() => encodeProjectFile(project), (error: unknown) => {
    assert.ok(error instanceof ProjectHistoryBudgetError);
    assert.deepEqual(error.exceeded, [{ kind: "steps", value: 32_769, limit: 32_768 }]);
    return true;
  });
  assert.deepEqual(decodeProjectFile(encodeProjectFile(project, "current")).snapshot, { ...empty(), base: [stone] });
  assert.equal(history.canRedo, true);
});

test("96 MiB UTF-8 history.json is allowed and a single extra UTF-8 byte is reported for full and current", () => {
  const limit = entryLimits["history.json"];
  const stateOf = (value: string) => `test:block[value=${value}]`;
  const snapshot = empty();
  let length = Buffer.byteLength(JSON.stringify(snapshot));
  const state = stateOf("界".repeat(1800));
  while (true) {
    const block = { ...stone, x: snapshot.base.length, state };
    const bytes = Buffer.byteLength(JSON.stringify(block)) + Number(snapshot.base.length > 0);
    if (length + bytes > limit - 100) break;
    length += bytes;
    snapshot.base.push(block);
  }
  const last = { ...stone, x: snapshot.base.length, state: stateOf("") };
  const fill = limit - length - Buffer.byteLength(JSON.stringify(last)) - 1;
  last.state = stateOf("界".repeat(Math.floor(fill / 3)) + "a".repeat(fill % 3));
  snapshot.base.push(last);
  const project = { ...portable(snapshot), size: { ...size, width: snapshot.base.length } };

  assert.deepEqual(measureProjectHistory(snapshot), { historyBytes: limit, exceeded: [] });
  const bytes = encodeProjectFile(project);
  assert.equal(readArchive(bytes).get("history.json")!().byteLength, limit);
  const proof = preflightProjectedProject(project, "current");
  assert.equal(proof.entryBytes["history.json"], limit);
  assert.equal(proof.archiveBytes, bytes.length);
  assert.equal(decodeProjectFile(bytes).snapshot.base.at(-1)?.state, last.state);

  last.state = last.state.replace(/]$/, "a]");
  assert.throws(() => preflightProjectedProject(project, "current"), ProjectHistoryBudgetError);
  for (const mode of ["full", "current"] as const) assert.throws(() => encodeProjectFile(project, mode), (error: unknown) => {
    assert.ok(error instanceof ProjectHistoryBudgetError);
    assert.equal(error.mode, mode);
    assert.deepEqual(error.exceeded, [{ kind: "historyBytes", value: limit + 1, limit }]);
    if (mode === "current") assert.match(error.message, /当前建筑本身超过/);
    return true;
  });
});

test("simultaneous overages include exact values and the byte count includes JSON escapes", () => {
  const base = Array.from({ length: 50 }, (_, x) => ({ ...stone, x, state: 'test:block[value=\\"建造😀反斜\\"]' }));
  const snapshot = { ...empty(), base, cursor: 0, revision: 32_770, edits: Array.from({ length: 32_769 }, () => base) };
  const group = JSON.stringify(base);
  const header = JSON.stringify({ ...snapshot, edits: [] });
  const byteLength = Buffer.byteLength(header) + snapshot.edits.length * Buffer.byteLength(group) + snapshot.edits.length - 1;
  assert.deepEqual(measureProjectHistory(snapshot), { historyBytes: byteLength, exceeded: [
    { kind: "blockRows", value: 1_638_500, limit: maxHistoryBlockRows },
    { kind: "steps", value: 32_769, limit: maxHistorySteps },
    { kind: "historyBytes", value: byteLength, limit: entryLimits["history.json"] },
  ] });
});

test("empty current cursors and cursors with entities, parts, workflow and the last active recipe round trip", () => {
  const oldMarker = `program-${"a".repeat(64)}`;
  const futureMarker = `program-${"b".repeat(64)}`;
  const { accepted } = workflowFixture();
  const { state, start } = accepted.ownership[0].spans[0];
  const entity = Uint8Array.of(10, 0, 155, 255);
  const chest = { ...point(3), state: "minecraft:chest", entity };
  const part = { id: "entry", name: "门厅", min: point(), max: point(3), note: "现在的部件" };
  const history = new SceneHistory([stone]);
  assert.ok(history.apply([air, chest], [part], { marker: oldMarker, label: "旧步骤" }));
  assert.ok(history.applyWorkflow([{ ...start, state }], accepted, { marker: "approval" }));
  assert.ok(history.apply([{ ...chest, entity: Uint8Array.of(9) }], [{ id: part.id, removed: true }], { marker: futureMarker }));
  assert.ok(history.applyWorkflow([], { guides: [], ownership: [] }, { marker: "future-workflow" }));
  history.restoreVersion(2);
  const snapshot = history.exportSnapshot();
  const recipe = { code: "// recipe", seed: 9, parts: [] };
  const project = { ...portable(snapshot), recipes: [{ marker: oldMarker, recipe }, { marker: futureMarker, recipe }],
    sourceFormat: "nbt" as const, source: Uint8Array.of(255, 0, 93), assets: [{ id: "asset", title: "宝箱", ...size, blocks: [chest] }],
    inspection: { waypoints: [{ id: "front", name: "正面", eye: point(1, 1, 10), target: point(), projection: "perspective" as const, scale: 1 }],
      blocksPerMinute: 10, supplies: { "minecraft:stone": 3 } } };
  const decoded = decodeProjectFile(encodeProjectFile(project, "current"));
  const flattened = SceneHistory.fromSnapshot(decoded.snapshot);
  assert.deepEqual(flattened.blocks(), history.blocks());
  assert.deepEqual(flattened.parts(), history.parts());
  assert.deepEqual(flattened.workflowState(), history.workflowState());
  assert.deepEqual(decoded, { ...project, recipes: [{ marker: oldMarker, recipe }], snapshot: decoded.snapshot });
  assert.deepEqual(decoded.snapshot.entryMeta, [{ at: 0, meta: { marker: oldMarker } }]);
  assert.deepEqual(decoded.snapshot.edits, [[]]);
  assert.equal(flattened.canRedo, false);
  assert.deepEqual(project.snapshot, history.exportSnapshot());
  assert.equal(history.canRedo, true);

  const cleared = new SceneHistory([stone]);
  assert.ok(cleared.apply([air]));
  assert.ok(cleared.apply([brass]));
  assert.ok(cleared.undo());
  assert.deepEqual(decodeProjectFile(encodeProjectFile(portable(cleared.exportSnapshot()), "current")).snapshot, empty());
});
