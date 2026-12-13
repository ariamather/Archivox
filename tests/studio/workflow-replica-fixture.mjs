import assert from "node:assert/strict";
import { replicaFitoutGraph } from "./workflow-semantic-fixtures.mjs";

export async function attachPhoto(page, mode) {
  return page.evaluate(async mode => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 64, height: 48 });
    const paint = canvas.getContext("2d");
    paint.fillStyle = "#8b5144";
    paint.fillRect(10, 9, 44, 31);
    const { nodeId, action, ...guards } = await args(mode === "style" ? "ref.style" : "ref.photo");
    const { asset } = await invoke("workflow.attach_reference", {
      ...guards, image: { base64: canvas.toDataURL().split(",")[1], facing: "front" },
    });
    const { refId, sha256, width, height } = asset;
    return { mode, references: [{ refId, sha256, width, height, facing: "+z", source: "Brick facade study" }],
      checklist: [], overrides: [] };
  }, mode);
}

export async function acceptedShell(page, early = false) {
  const initial = await page.evaluate(async () => {
    await seed();
    return (await create(strictPhotoGraph(), { humanApproval: true })).run;
  });
  const graph = replicaFitoutGraph({ preplan: early });
  if (early) {
    const composed = await page.evaluate(graph => step("review.g2", "configure", { graph }, "user"), graph);
    assert.equal(composed.run.currentInstance, "ref.photo");
  }
  const pack = await attachPhoto(page, "strict");
  const gate = await page.evaluate(async ({ pack, early }) => {
    const point = (x, y, z) => ({ x, y, z });
    const { refId } = pack.references[0];
    const refBox = { x: 0.15, y: 0.15, width: 0.7, height: 0.7 };
    pack.datum = { origin: point(0, 0, 0), front: "+z", blocksPerMeter: 1 };
    pack.checklist = [{ checkId: "facade-ratio", label: "Facade height and width", priority: "P0", layer: "layout",
      refId, refBox, expected: { kind: "ratio", value: 7 / 13, tolerance: 0.01 }, guideIds: ["shell"],
      geometry: { kind: "towerRatio", tower: "shell" } }];
    const camera = { refId, eye: point(15, 7, 33), target: point(15, 4, 15), fov: 50, anchors: [], referenceBaseline: 0.7 };
    await step("ref.photo", "configure", { operation: "reference", pack, budgets: [] });
    await step("ref.photo", "approve", { operation: "G0" }, "user");
    await bindHousePalette({ ...starterMaterials, "@furniture": "minecraft:bookshelf" });
    const layout = await fullStep("plan.macro", "execute", { macro: starterMacro(read().size) });
    if (layout.run.nodes["plan.macro"].error) throw new Error(layout.run.nodes["plan.macro"].error);
    await step("plan.macro", "approve", { operation: "G1", camera, budgets: [], confirmExpansion: false }, "user");
    if (early) {
      await draftRooms({ preplan: true });
      const planned = await readRun();
      if (planned.run.nodes["plan.rooms"].error) throw new Error(planned.run.nodes["plan.rooms"].error);
      if (planned.run.nodes["plan.rooms"].status !== "awaiting_review" || scene().shellLock) throw new Error("Unexpected planning boundary");
      await step("plan.rooms", "approve", {}, "user");
    }
    const built = await fullStep("build.shell", "execute", await houseJobs("build.shell"));
    if (built.run.nodes["build.shell"].error) throw new Error(built.run.nodes["build.shell"].error);
    const inspected = await fullStep("review.g2");
    const report = inspected.run.artifacts["review.g2"]?.report;
    const { gate, hashes, items } = await invoke("workflow.get", { review: { scopeId: "root" } });
    const receipt = { version: 1, scopeId: "root", hashes, items: items.map(({ item, evidence }) => ({
      checkId: item.checkId, expected: item.expected, observed: evidence.observed,
      refBox: item.refBox, candBox: refBox, verdict: evidence.verdict, route: { kind: "none" },
    })) };
    const committed = await step("review.g2", "approve", { operation: "G2", receipt }, "user");
    const { readWorkflowExecutionState } = await import("/src/workflowExecutionStorage.ts");
    return { gate, report, receipt, committed, scene: scene(), project: read(),
      row: (await readWorkflowExecutionState(read().projectId)).run };
  }, { pack, early });
  assert.equal(gate.gate, "G2");
  assert.equal(gate.report.hardErrors, 0);
  assert.deepEqual(gate.receipt.items.map(({ checkId, observed, verdict }) => ({ checkId, observed, verdict })), [
    { checkId: "facade-ratio", observed: { kind: "ratio", value: 7 / 13 }, verdict: "pass" },
  ]);
  assert.equal(Object.values(gate.receipt.hashes).length, 4);
  for (const hash of Object.values(gate.receipt.hashes)) assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(gate.committed.run.runId, initial.runId);
  assert.equal(gate.committed.run.nodes["review.g2"].status, "succeeded");
  assert.equal(gate.committed.run.currentInstance, early ? "build.interior" : null);
  assert.deepEqual(gate.scene.shellLock.partIds, ["ground-floor", "roof", "shell", "upper-floor"]);
  assert.deepEqual(gate.scene.scopeLock, { scopeId: "root", ...gate.scene.shellLock });
  assert.equal(gate.row.execution.accepted["review.g2"].marker, gate.scene.shellLock.baseMarker);
  assert.deepEqual(gate.row.run.replication.evidence.receipt, gate.receipt);
  return { gate, graph };
}
