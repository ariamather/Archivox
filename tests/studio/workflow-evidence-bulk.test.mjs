import assert from "node:assert/strict";
import test from "node:test";
import { verifiedEvidenceSelections } from "../../apps/studio/src/workflowEvidenceBulk.ts";

const hashes = { candidateHash: "1".repeat(64), packHash: "2".repeat(64), cameraHash: "3".repeat(64), checklistHash: "4".repeat(64) };
const candBox = { x: 0.2, y: 0.2, width: 0.5, height: 0.5 };
const refBox = { x: 0, y: 0, width: 1, height: 1 };
const measured = { kind: "count", value: 5 };
const expected = { kind: "count", value: 4 };
const override = { expected: measured, checkId: "columns" };
const geometry = {
  item: { checkId: "columns", priority: "P0", geometry: { kind: "columnCount", columns: "entrance" }, expected, refBox },
  evidence: { checkId: "columns", refBox, expected: measured, observed: measured, verdict: "pass", disposition: "checked", candBox },
};
const semantic = {
  item: { checkId: "material", priority: "P0", expected: { kind: "enum", value: "brick" }, refBox },
  critic: { checkId: "material", observed: { kind: "enum", value: "brick" }, candBox },
};
const snapshot = (...items) => ({ scopeId: "root", gate: "G2", hashes, items, total: items.length,
  pack: { mode: "strict", overrides: [override] } });

test("bulk adoption requires a complete G2 snapshot and normalized hashes", () => {
  const current = snapshot(geometry, semantic);
  assert.deepEqual([...verifiedEvidenceSelections(current)], [
    ["columns", { candBox, observed: measured }], ["material", { candBox, observed: semantic.critic.observed }],
  ]);
  for (const patch of [{ hashes: undefined }, { hashes: { ...hashes, candidateHash: "x".repeat(64) } },
    { hashes: { ...hashes, checklistHash: undefined } }, { gate: "G1" }, { total: 3 }]) {
    assert.equal(verifiedEvidenceSelections({ ...current, ...patch }).size, 0);
  }
});

test("geometry requires a passing server result bound to the current expectation and a valid stored crop", () => {
  for (const patch of [{ checkId: "other" }, { expected }, { refBox: candBox }, { verdict: "fail" }, { verdict: "unknown" },
    { disposition: "omitted" }, { observed: expected }, { candBox: undefined }, { candBox: { ...candBox, height: 0 } },
    { candBox: { ...candBox, x: "0.2" } }, { candBox: { ...candBox, y: Number.NaN } }]) {
    assert.equal(verifiedEvidenceSelections(snapshot({ ...geometry, evidence: { ...geometry.evidence, ...patch } })).size, 0);
  }
});

test("semantic adoption uses the independent observation and crop even when builder evidence claims a pass", () => {
  const observed = semantic.critic.observed;
  const evidence = { ...semantic.critic, expected: semantic.item.expected, refBox, verdict: "pass", disposition: "checked" };
  assert.deepEqual(verifiedEvidenceSelections(snapshot({ ...semantic, evidence })).get("material"), { candBox, observed });
  for (const patch of [{ critic: undefined }, { critic: { ...semantic.critic, checkId: "other" } },
    { critic: { ...semantic.critic, candBox: undefined } }, { critic: { ...semantic.critic, observed: { kind: "unknown" } } },
    { critic: { ...semantic.critic, observed: { kind: "enum", value: "stone" } } },
    { evidence: { ...evidence, verdict: "fail" } }, { evidence: { ...evidence, candBox: refBox } }]) {
    assert.equal(verifiedEvidenceSelections(snapshot({ ...semantic, evidence, ...patch })).size, 0);
  }
});
