import assert from "node:assert/strict";
import test from "node:test";
import { assembleWorkflowReview, assetReference, readFullWorkflowReview, wholePanel } from "../../apps/studio/src/workflowBoardReview.ts";

const run = { runId: "active", runVersion: 7 };
const expected = { kind: "count", value: 4 };
const measured = { kind: "count", value: 2 };
const hashes = { candidateHash: "candidate", packHash: "pack", cameraHash: "camera", checklistHash: "list" };
const row = checkId => ({
  item: { checkId, label: checkId, layer: "layout", priority: "P0", guideIds: ["columns"], refId: "photo",
    geometry: { kind: "columnCount", columns: "columns" }, expected, refBox: wholePanel },
  evidence: { expected, observed: measured, candBox: wholePanel, verdict: "pass", route: { kind: "Build", partIds: ["part"] } },
});

test("review pages are read in order and reject a version change or repeated item", async () => {
  const items = Array.from({ length: 10 }, (_, index) => row(String(index)));
  const offsets = [];
  const call = async (name, { review }, caller) => {
    assert.equal(name, "workflow.get");
    assert.equal(caller, "user");
    assert.equal(review.critic, true);
    offsets.push(review.offset);
    return { revision: 3, runVersion: 7, runId: "active",
      review: { scopeId: "root", gate: "G2", mode: "strict_replication", packetId: "packet", hashes,
        total: items.length, items: items.slice(review.offset, review.offset + review.limit) } };
  };
  const all = await readFullWorkflowReview(call, run, 3, new AbortController().signal, true);
  assert.deepEqual(offsets, [0, 8]);
  assert.deepEqual(all.items, items);
  assert.equal(all.packetId, "packet");
  await assert.rejects(() => readFullWorkflowReview(async (...args) => {
    const answer = await call(...args);
    return args[1].review.offset ? { ...answer, runVersion: 8 } : answer;
  }, run, 3, new AbortController().signal, true), /已更新/);
  await assert.rejects(() => readFullWorkflowReview(async (...args) => {
    const answer = await call(...args);
    return args[1].review.offset ? { ...answer, review: { ...answer.review, items: [items[0]] } } : answer;
  }, run, 3, new AbortController().signal, true), /重复/);
});

test("complete Board receipts require human selections and use the locked expectation and measured result", () => {
  const data = { scopeId: "root", hashes, items: [row("first"), row("second")], total: 2 };
  const selections = new Map([["first", { candBox: wholePanel, observed: measured }]]);
  assert.equal(assembleWorkflowReview(data, selections), undefined);
  selections.set("second", { candBox: wholePanel, observed: expected });
  assert.equal(assembleWorkflowReview(data, selections), undefined);
  selections.set("second", { candBox: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 }, observed: measured });
  const receipt = assembleWorkflowReview(data, selections);
  assert.deepEqual(receipt.hashes, hashes);
  assert.deepEqual(receipt.items.map(item => item.verdict), ["fail", "fail"]);
  assert.deepEqual(receipt.items[1].candBox, selections.get("second").candBox);
  assert.deepEqual(receipt.items[1].route, { kind: "Build", partIds: ["part"] });
});

test("photo directions are rotated relative to the approved Datum", () => {
  const asset = { refId: "photo", width: 64, height: 48, sha256: "hash", sourceUrl: "https://example.test/facade" };
  assert.equal(assetReference({ ...asset, facing: "left" }, "+z").facing, "+x");
  assert.equal(assetReference({ ...asset, facing: "right" }, "-x").facing, "-z");
  assert.equal(assetReference({ ...asset, facing: "back" }, "-z").facing, "+z");
  assert.equal(assetReference({ ...asset, facing: "front" }, "+x").source, asset.sourceUrl);
});
