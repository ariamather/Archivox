import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { validArguments } from "../../apps/relay/tools.mjs";
import { newWorkflowRun } from "../../apps/studio/src/workflowRunState.ts";
import { authoredShellGraph } from "./workflow-semantic-fixtures.mjs";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { box, size, workflowFixture } from "../../packages/core/test/workflow-fixture.ts";
import { createTestSsr } from "../support/test-host.mjs";

const studio = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
let vite, layoutMetadata, planGuideState, summarizeWorkflow, workflowLayoutPage;
before(async () => {
  vite = await createTestSsr({ root: studio, configFile: false });
  ({ layoutMetadata, planGuideState, summarizeWorkflow, workflowLayoutPage } = await vite.ssrLoadModule("/src/workflowArtifacts.ts"));
});
after(() => vite?.close());

test("plan projections compact long loft guides before applying UTF-8 byte limits", () => {
  const boxes = [box(10, 0, 10, 20, 63, 30), box(21, 0, 10, 30, 63, 30)];
  const slices = Array.from({ length: 64 }, (_, y) => ({ y, cx: 20, cz: 20, rx: 10, rz: 5, yaw: y * 10 }));
  const guides = Array.from({ length: 128 }, (_, index) => ({ guideId: `塔-${index}`, name: "塔".repeat(1024), kind: "shell",
    boxes, loftProfile: { kind: "ellipse", interpolation: "linear", slices } }));
  const macro = { front: "-z", storeys: [], guides };
  const metadata = layoutMetadata(macro);
  assert.equal(metadata.guideCount, 128);
  assert.equal(metadata.truncated, true);
  assert.ok(metadata.guides.length > 1);
  assert.deepEqual(metadata.guides[0], { guideId: "塔-0", kind: "shell", envelope: box(10, 0, 10, 30, 63, 30),
    loftProfile: { kind: "ellipse", sliceCount: 64 } });
  assert.equal(metadata.guides[1].guideId, "塔-1");
  assert.ok(Buffer.byteLength(JSON.stringify(metadata.guides)) <= 5_000);
  assert.equal(macro.guides[0].loftProfile.slices.length, 64);
});

test("carries plan.shell intents and the full approved plan.rooms plan into the build.interior tool response", () => {
  const { macro: { eaveY, bays, ...macro }, interior, shellLock, floor } = workflowFixture();
  Object.assign(macro.guides[0], { zoneIntent: "Public concourse", openingIntent: "Clerestory",
    symmetryIntent: false, surfaceTreatment: "Ribbed concrete", roofProfile: { style: "shed", pitch: 0.25, ridgeAxis: "z", eaveY: 6 } });
  Object.assign(interior.guides[0], { zoneIntent: "Ticketing and arrivals", surfaceTreatment: "Terrazzo" });
  interior.guides[0].boxes = Array.from({ length: 5 }, (_, index) => box(2 + index, 1, 2, 2 + index, 3, 8));
  // Keep the connected hall inside the room's union of boxes.
  interior.guides[0].boxes.push(box(7, 1, 2, 8, 3, 8));
  const context = { size, projectBounds: box(0, 0, 0, size.width - 1, size.height - 1, size.length - 1) };
  const n3 = planGuideState("plan.shell", macro, context, { guides: [], ownership: [] });
  const accepted = { ...n3.state, shellLock, ownership: [floor] };
  const n6 = planGuideState("plan.rooms", interior, context, accepted, [], undefined, "interior");
  const history = new SceneHistory([], [], accepted);
  history.applyWorkflow([], n6.state, { marker: "approved-layout" });
  const reopened = SceneHistory.fromSnapshot(JSON.parse(JSON.stringify(history.exportSnapshot())));
  assert.deepEqual(reopened.workflowState().interior, interior);

  // Store the approved macro in its producer and retain each guide through the run projection.
  const row = newWorkflowRun("project", "approved-layout", "standard", 7, { graph: authoredShellGraph() });
  row.run.currentInstance = "build.interior";
  for (const id of ["plan.shell", "build.shell", "review.shell", "plan.rooms"]) row.run.nodes[id].status = "succeeded";
  row.run.artifacts["plan.shell"] = n3.artifact;
  row.run.artifacts["plan.rooms"] = n6.artifact;
  const { run } = summarizeWorkflow(row, 3, reopened, 0);
  assert.deepEqual(run.artifacts["plan.shell"].macro, { ...macro, eaveY: 6, bays: [], guideCount: macro.guides.length });
  assert.deepEqual(run.artifacts["plan.rooms"].interior, { ...interior, guideCount: interior.guides.length });
  assert.deepEqual(run.shellLock, { baseMarker: shellLock.baseMarker, partCount: 1,
    parts: [{ partId: floor.partId, guideId: floor.guideId }] });
  assert.deepEqual(workflowLayoutPage(row, { nodeId: "plan.shell", collection: "guides" }).items, macro.guides);
});

test("pages oversized plans without dropping guide semantics or cropping approved boxes", () => {
  const { interior } = workflowFixture();
  const guides = Array.from({ length: 69 }, (_, index) => ({ ...interior.guides[0], guideId: `zone-${index}`,
    name: `Zone ${index}`, zoneIntent: "受付、案内、待合室と展示のスペース。".repeat(35), symmetryIntent: false,
    boxes: Array.from({ length: 6 }, (_, index) => box(2 + index, 1, 2, 2 + index, 3, 8)) }));
  const row = newWorkflowRun("project", "checkpoint:0:0", "standard", 7, { graph: authoredShellGraph() });
  row.run.artifacts["plan.rooms"] = { nodeId: "plan.rooms", interior: { ...interior, guides } };
  const history = new SceneHistory();
  const { run } = summarizeWorkflow(row, 0, history, 0);
  assert.equal(run.artifacts["plan.rooms"].interior.truncated, true);
  const restored = [];
  let offset = 0;
  do {
    const query = { nodeId: "plan.rooms", collection: "guides", offset };
    assert.equal(validArguments("domain_call", { domain: "workflow", action: "get", args: { layout: query } }), true);
    const page = workflowLayoutPage(row, query);
    assert.equal(page.runVersion, run.runVersion);
    assert.equal(page.total, guides.length);
    assert.ok(page.items.length > 0);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 98_304);
    restored.push(...page.items);
    offset = page.nextOffset;
  } while (offset !== null);
  assert.deepEqual(restored, guides);
  assert.deepEqual(workflowLayoutPage(row, { nodeId: "plan.rooms", collection: "permits" }).items, interior.permits);
  assert.throws(() => workflowLayoutPage(row, { nodeId: "plan.rooms", collection: "storeys" }), /Unknown workflow layout collection/);
});
