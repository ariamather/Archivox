import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { workflowReview, workflowViewKey, workflowViewKeys, workflowViewLimit } from "../../apps/studio/src/workflowSavedViews.ts";

const fixture = path => readFileSync(new URL(`./fixtures/${path}`, import.meta.url));
const { vectors, invalid } = JSON.parse(fixture("workflow-view-keys.json"));
const modular = vectors[0].row;

for (const { name, row, keys } of vectors) {
  test(`view-key vector: ${name}`, () => {
    assert.deepEqual(workflowViewKeys(row), new Set(keys));
  });
}

for (const { name, path, value } of invalid) {
  test(`view-key vector rejects ${name}`, () => {
    const row = structuredClone(modular);
    const fields = path.slice(1).split("/");
    const key = fields.pop();
    const parent = fields.reduce((object, field) => object[field], row);
    if (value === undefined) delete parent[key];
    else parent[key] = value;
    assert.throws(() => workflowViewKeys(row), /Workflow view references/);
  });
}

test("view retention rejects non-record IndexedDB values and mismatched write keys", () => {
  const row = structuredClone(modular);
  assert.throws(() => workflowViewKeys(row, "other-project"), /Workflow view references/);
  row.run.artifacts = new Map();
  assert.throws(() => workflowViewKeys(row), /Workflow view references/);
});

test("review lookup and per-report view limit work with semantic IDs", () => {
  const row = structuredClone(modular);
  const report = row.run.artifacts["review.roof"].report;
  report.views = Array.from({ length: workflowViewLimit + 1 }, (_, index) => ({ viewId: `view-${index}` }));
  assert.equal(workflowReview(row, "review.roof").report, report);
  assert.equal(workflowReview(row, "review.shell").approval.generation, 5);
  assert.equal(workflowReview(row, "review.old"), undefined);
  const retained = workflowViewKeys(row);
  assert.equal(retained.size, workflowViewLimit + 1);
  const key = index => workflowViewKey(row.id, row.run.runId, report.candidateId, `view-${index}`);
  assert.ok(retained.has(key(workflowViewLimit - 1)));
  assert.ok(!retained.has(key(workflowViewLimit)));
  assert.deepEqual(workflowViewKeys({ ...row, archived: true }), new Set());
});

test("view retention rejects explicit rows with a damaged member index", () => {
  const row = structuredClone(modular);
  row.run.graph = { instances: Object.keys(row.run.nodes).map(id => ({ id })), edges: [] };
  assert.deepEqual(workflowViewKeys(row), workflowViewKeys(modular));
  row.run.graph.instances[0].id = row.run.graph.instances[1].id;
  assert.throws(() => workflowViewKeys(row), /Workflow view references/);
});
