import assert from "node:assert/strict";
import test from "node:test";
import { inspectWorkflowCandidate } from "../../packages/workflow-kernel/src/workflowInspection.ts";
import { evaluateInspection } from "../../packages/core/src/workflowAssessment.ts";
import { inspectWorkflowCandidateInWorker, workflowInspectionResourceFingerprint } from "../../apps/studio/src/workflowInspectionWorker.ts";

test("the Worker reuses local evidence only within the same snapshot, targets, policy and collision resources", async t => {
  const reads = [];
  class Worker {
    postMessage({ input, previous }) {
      reads.push(previous);
      queueMicrotask(() => this.onmessage({ data: { report: { nodeId: input.nodeId, issues: [] }, cache: { layout: "layout", regions: [] } } }));
    }
    terminate() {}
  }
  const original = globalThis.Worker;
  globalThis.Worker = Worker;
  t.after(() => original ? globalThis.Worker = original : delete globalThis.Worker);
  const resource = { variants: [{ conditions: [], modelId: "test:ramp", choice: {
    x: 0, y: 0, model: { elements: [{ min: [0, 0, 0], max: [16, 8, 16] }] },
  } }] };
  const previews = new Map([["test:ramp", resource]]);
  const fingerprint = () => workflowInspectionResourceFingerprint(previews, 3465, "catalog");
  const snapshot = { source: "scene", projectId: "project", revision: 8, marker: "saved" };
  const delivery = { kind: "walkable", entry: [0, 1, 0], targets: [{ id: "A", name: "Study", feet: [1, 1, 0] }] };
  const input = { source: "scene", nodeId: "review.finish", phase: "whole", repair: { build: "build.whole" }, snapshot, delivery, candidate: { projectId: "project", nodeId: "build.whole",
    candidateId: "saved", ownership: [] }, blocks: [], size: { width: 3, height: 3, length: 3 }, previews,
    resourceFingerprint: await fingerprint() };
  const sceneOnly = inspectWorkflowCandidate({ ...input, source: undefined });
  assert.equal(sceneOnly.assessment.source, "scene");
  assert.ok(evaluateInspection(sceneOnly).reasons.includes("scene_report"));
  assert.throws(() => inspectWorkflowCandidate({ ...input, source: "candidate" }), /source differs/);
  async function compare(change) {
    await inspectWorkflowCandidateInWorker(input);
    await inspectWorkflowCandidateInWorker({ ...input, ...change });
    return !!reads.at(-1);
  }
  assert.equal(await compare({}), true);
  assert.equal(await compare({ snapshot: { ...snapshot, revision: 9 } }), false);
  assert.equal(await compare({ delivery: { ...delivery, entry: [2, 1, 0] } }), false);
  assert.equal(await compare({ inspection: { rules: { circulation_reachability: "off" } } }), false);
  resource.variants[0].choice.model.elements[0].max[1] = 16;
  const changed = await fingerprint();
  assert.notEqual(changed, input.resourceFingerprint);
  assert.equal(await compare({ resourceFingerprint: changed }), false);
  assert.equal(await compare({ source: "candidate", snapshot: { source: "candidate", candidateId: "saved",
    baseGeneration: 8, baseMarker: "saved" } }), false);
});
