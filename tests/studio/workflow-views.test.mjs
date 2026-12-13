import assert from "node:assert/strict";
import test from "node:test";
import { fits } from "../../apps/studio/src/buildNavigation.ts";
import { WorkflowGeometry, WorkflowGeometryBudget } from "../../packages/workflow-kernel/src/workflowGeometry.ts";
import { inspectWorkflowCandidate } from "../../packages/workflow-kernel/src/workflowInspection.ts";
import { workflowElevationViews } from "../../packages/workflow-kernel/src/workflowViews.ts";

const p = (x, y, z) => ({ x, y, z });
const box = (x, y, z, X = x, Y = y, Z = z) => ({ min: p(x, y, z), max: p(X, Y, Z) });
const voxel = (x, y, z, state = "stone") => ({ ...p(x, y, z), state: state.includes(":") ? state : `minecraft:${state}` });
const guide = (guideId, kind, bounds, storeyId) => ({ guideId, name: guideId, kind, boxes: [bounds], storeyId });
const size = { width: 16, height: 12, length: 14 };
const input = (blocks, { candidate = { candidateId: "view:1", nodeId: "build.interior", ownership: [] }, ...properties } = {}) => {
  const exterior = candidate.nodeId === "build.shell";
  return { candidate, nodeId: exterior ? "review.shell" : "review.interior", phase: exterior ? "exterior" : "interior",
    repair: { build: candidate.nodeId, exterior: "build.shell", layout: "plan.rooms" }, size, blocks, ...properties };
};
const interior = (guides, portals = [], mechanicalAxes = []) => ({ baseMarker: "base", guides, entry: p(2, 1, 5),
  portals, permits: [], clearances: [], mechanicalAxes });
const macro = (storeys = [], front = "-z") => ({ guides: [], storeys, front, eaveY: 5, bays: [] });
const geometryFor = blocks => new WorkflowGeometry(size, blocks, undefined, [], new WorkflowGeometryBudget(100_000));

test("exterior group keeps four fixed opposite corners and four exact orthographic elevations", () => {
  const fixture = input([voxel(2, 0, 3), voxel(10, 4, 8)], {
    candidate: { candidateId: "view:1", nodeId: "build.shell", ownership: [] }, macro: macro([], "+x"),
  });
  const { views } = inspectWorkflowCandidate(fixture);
  assert.equal(views.length, 8);
  const exterior = views.filter(view => view.kind === "exterior");
  const elevations = views.filter(view => view.kind === "elevation");
  assert.equal(exterior.length, 4);
  assert.equal(elevations.length, 4);
  assert.ok(views.every(view => view.projection === "orthographic" && view.viewId.startsWith("view%3A1:review.shell:")));
  assert.deepEqual(exterior.map(({ eye, target }) => [Math.sign(eye.x - target.x), Math.sign(eye.z - target.z)]), [[1, 1], [1, -1], [-1, -1], [-1, 1]]);
  assert.equal(new Set(exterior.map(view => view.scale)).size, 1);
  assert.equal(elevations[0].eye.y, elevations[0].target.y);
  assert.equal(elevations[0].eye.z, elevations[0].target.z);
  assert.ok(elevations[0].eye.x > elevations[0].target.x);
  assert.equal(elevations[3].eye.x, elevations[3].target.x);
  assert.equal(elevations[3].eye.y, elevations[3].target.y);
  assert.deepEqual(inspectWorkflowCandidate({ ...fixture, blocks: [...fixture.blocks].reverse() }).views, views);
});

test("elevations rotate with all four arbitrary front directions", () => {
  const vector = ({ eye, target }) => [Math.sign(eye.x - target.x), Math.sign(eye.z - target.z)];
  for (const [front, forward, right] of [["-z", [0, -1], [1, 0]], ["+z", [0, 1], [-1, 0]],
    ["-x", [-1, 0], [0, -1]], ["+x", [1, 0], [0, 1]]]) {
    const views = workflowElevationViews(box(2, 1, 4, 12, 6, 14), front, "fixture");
    assert.deepEqual(views.map(({ viewId }) => viewId), ["front", "back", "left", "right"].map(side => "fixture:elevation:" + side));
    const opposite = direction => direction.map(component => component ? -component : 0);
    assert.deepEqual(views.map(vector), [forward, opposite(forward), opposite(right), right]);
    assert.ok(views.every(view => view.projection === "orthographic" && view.eye.y === view.target.y));
  }
});

test("floor plan is truly overhead, oblique is 60 degrees and cut bounds run from finished surface to just below next floor", () => {
  const storeys = [
    { storeyId: "bottom", floor: box(2, 0, 2, 9, 0, 7), surfaceY: 1, nextFloorBottomY: 4 },
    { storeyId: "top", floor: box(3, 4, 3, 8, 4, 6), surfaceY: 5, nextFloorBottomY: 8 },
  ];
  const stair = guide("stairs", "stair", box(2, 1, 4, 8, 5, 4));
  const mechanical = { guideId: "mechanical", from: p(5, 3, 1), to: p(5, 3, 9) };
  const fixture = input([voxel(2, 0, 2), voxel(9, 6, 7)], { macro: macro(storeys), interior: interior([stair], [], [mechanical]) });
  const { views } = inspectWorkflowCandidate(fixture);
  const plans = views.filter(view => view.kind === "floor_plan");
  const obliques = views.filter(view => view.kind === "floor_oblique");
  assert.deepEqual(plans.map(view => view.section), [box(2, 1, 2, 9, 3, 7), box(3, 5, 3, 8, 7, 6)]);
  assert.deepEqual(obliques.map(view => view.section), plans.map(view => view.section));
  for (const view of plans) {
    assert.equal(view.eye.x, view.target.x);
    assert.equal(view.eye.z, view.target.z);
    assert.ok(view.eye.y > view.target.y);
    assert.equal(view.projection, "orthographic");
  }
  for (const { eye, target } of obliques) {
    const elevation = Math.atan2(eye.y - target.y, Math.hypot(eye.x - target.x, eye.z - target.z));
    assert.ok(Math.abs(elevation - Math.PI / 3) < 1e-10);
  }
  const sections = views.filter(view => view.kind === "vertical_section");
  assert.deepEqual(sections.map(view => view.retainedHalfSpace), [{ axis: "z", coordinate: 4, keep: "max" }, { axis: "x", coordinate: 5, keep: "min" }]);
  assert.ok(sections[0].eye.z < sections[0].target.z && sections[1].eye.x > sections[1].target.x);
});

test("full room geometry avoids a column at the entry, a bed at center, and the intact ceiling", () => {
  const blocks = [];
  for (let x = 1; x <= 11; x++) for (let z = 1; z <= 9; z++) {
    blocks.push(voxel(x, 0, z), voxel(x, 4, z));
    if (x !== 1 && x !== 11 && z !== 1 && z !== 9) continue;
    for (let y = 1; y <= 3; y++) if (!(x === 1 && z === 5 && y < 3)) blocks.push(voxel(x, y, z));
  }
  for (let y = 1; y <= 3; y++) blocks.push(voxel(2, y, 5));
  blocks.push(voxel(6, 1, 5, "red_bed[facing=east,part=foot]"), voxel(7, 1, 5, "red_bed[facing=east,part=head]"),
    voxel(9, 1, 7, "crafting_table"), voxel(4, 1, 3, "chest[facing=east]"));
  const room = guide("workshop", "room", box(2, 1, 2, 10, 3, 8), "floor");
  const floor = { storeyId: "floor", floor: box(1, 0, 1, 11, 0, 9), surfaceY: 1, nextFloorBottomY: 4 };
  const fixture = input(blocks, { macro: macro([floor]), interior: interior([room], [
    { portalId: "entry", from: "outside", to: "workshop", position: p(1, 1, 5), facing: "+x" },
  ]) });
  const report = inspectWorkflowCandidate(fixture);
  assert.equal(report.coverage.complete, true);
  const views = report.views.filter(view => view.kind === "interior");
  assert.ok(views.length >= 1 && views.length <= 2);
  assert.equal(report.views.some(view => view.kind === "fallback"), false);
  const geometry = geometryFor(blocks);
  for (const view of views) {
    assert.equal(view.fov, 75);
    assert.equal(view.eye.y, 2.62);
    assert.equal(view.projection, "perspective");
    assert.equal(view.section, undefined);
    assert.notDeepEqual(p(Math.floor(view.eye.x), 1, Math.floor(view.eye.z)), p(2, 1, 5));
    assert.ok(fits({ ...view.eye, y: view.eye.y - 1.62 }, geometry.collision()));
    const delta = p(view.target.x - view.eye.x, view.target.y - view.eye.y, view.target.z - view.eye.z);
    const ray = geometry.ray(view.eye, delta, Math.hypot(delta.x, delta.y, delta.z));
    assert.ok(!ray.hit || ray.hit.distance > 1.5);
  }
  assert.deepEqual(inspectWorkflowCandidate({ ...fixture, blocks: [...blocks].reverse() }).views, report.views);
});

test("blocked narrow room uses a door-facing no_valid_eye cutaway and legal tiny room diagnoses visibility", () => {
  const room = guide("tiny", "room", box(4, 1, 4, 4, 2, 4));
  const portals = [{ portalId: "door", from: "corridor", to: "tiny", position: p(3, 1, 4), facing: "+x" }];
  const blocks = [voxel(4, 0, 4), voxel(4, 1, 4, "chest[facing=east]"), voxel(4, 3, 4)];
  const fixture = input(blocks, { interior: interior([room], portals) });
  const [view] = inspectWorkflowCandidate(fixture).views;
  assert.equal(view.kind, "fallback");
  assert.equal(view.diagnostic, "no_valid_eye");
  assert.deepEqual(view.diagnosticPosition, p(4, 1, 4));
  assert.equal(view.guideId, "tiny");
  assert.equal(view.projection, "orthographic");
  assert.deepEqual(view.section, room.boxes[0]);
  assert.deepEqual(view.retainedHalfSpace, { axis: "x", coordinate: 4, keep: "max" });
  assert.ok(view.eye.x < 3 && view.target.x > 4);
  const [other] = inspectWorkflowCandidate({ ...fixture, changes: [voxel(4, 1, 4, "air")] }).views;
  assert.equal(other.diagnostic, "no_visible_target");
});

test("dirty-room inspection reuses clear sight probes, detects a new obstruction and reissues current candidate IDs", () => {
  const room = guide("workshop", "room", box(2, 1, 2, 9, 3, 8), "floor");
  const floor = { storeyId: "floor", floor: box(1, 0, 1, 10, 0, 9), surfaceY: 1, nextFloorBottomY: 4 };
  const blocks = [];
  for (let x = 1; x <= 10; x++) for (let z = 1; z <= 9; z++) blocks.push(voxel(x, 0, z));
  const fixture = input(blocks, { macro: macro([floor]), interior: interior([room]) });
  let cache;
  const saveCache = value => { cache = value; };
  const first = inspectWorkflowCandidate(fixture, { saveCache });
  const eye = first.views.find(view => view.kind === "interior").eye;
  const updated = { ...fixture, candidate: { ...fixture.candidate, candidateId: "next" }, changes: [voxel(15, 11, 13, "glass")] };
  const full = inspectWorkflowCandidate(updated);
  const reused = inspectWorkflowCandidate(updated, { previous: cache, saveCache });
  assert.deepEqual(reused.views, full.views);
  assert.deepEqual(reused.issues, full.issues);
  assert.ok(reused.coverage.visited < full.coverage.visited);
  const occupied = { ...updated, changes: [voxel(Math.floor(eye.x), 1, Math.floor(eye.z))] };
  const dirty = inspectWorkflowCandidate(occupied, { previous: cache, saveCache });
  assert.deepEqual(dirty.views, inspectWorkflowCandidate(occupied).views);
  assert.ok(dirty.views.filter(view => view.kind === "interior").every(view => view.eye.x !== eye.x || view.eye.z !== eye.z));
});

test("finite sight rays miss empty slab volumes, transmit glass, and collide with solid shape sub-boxes", () => {
  const blocks = [voxel(2, 1, 4, "oak_slab[type=bottom]"), voxel(3, 1, 4, "glass"),
    voxel(4, 1, 4, "glass_pane[west=true,east=true]"), voxel(5, 1, 4, "tinted_glass"), voxel(6, 1, 4)];
  const geometry = geometryFor(blocks);
  const direction = p(1, 0, 0);
  const lower = geometry.ray(p(1.5, 1.25, 4.5), direction, 10);
  assert.deepEqual(lower, { glass: 0, hit: { position: p(2, 1, 4), distance: 0.5 } });
  assert.deepEqual(geometry.ray(p(1.5, 1.75, 4.5), direction, 3), { glass: 2 });
  const upper = geometry.ray(p(1.5, 1.75, 4.5), direction, 10);
  assert.deepEqual(upper, { glass: 3, hit: { position: p(6, 1, 4), distance: 4.5 } });
  assert.equal(geometry.collision()(p(3.1, 1.1, 4.1), p(3.9, 1.9, 4.9)), true);
  assert.equal(geometry.collision()(p(4.1, 1.1, 4.1), p(4.9, 1.9, 4.3)), false);
});

test("loaded mod shape sub-boxes survive structured clone and determine both rays and collisions", () => {
  const state = "create:inspection_fixture";
  const previews = structuredClone(new Map([[state, { variants: [{ conditions: [], modelId: "create:block/inspection_fixture", choice: {
    model: { elements: [{ min: [7, 0, 7], max: [9, 16, 9], faces: new Array(6) }], complete: false, cutout: true },
    x: 0, y: 0, uvlock: false,
  } }] }]]));
  const block = voxel(3, 1, 4, state);
  const geometry = new WorkflowGeometry(size, [block], undefined, [], new WorkflowGeometryBudget(100), previews);
  assert.deepEqual(geometry.ray(p(2.5, 1.5, 4.2), p(1, 0, 0), 3), { glass: 0 });
  assert.deepEqual(geometry.ray(p(2.5, 1.5, 4.5), p(1, 0, 0), 3), { glass: 0, hit: { position: p(3, 1, 4), distance: 0.9375 } });
  assert.equal(geometry.collision()(p(3.1, 1.1, 4.1), p(3.4, 1.9, 4.4)), false);
});

test("interior eye height follows actual slab surfaces independently of the storey datum", () => {
  const blocks = [];
  for (let x = 2; x <= 9; x++) for (let z = 2; z <= 8; z++) blocks.push(voxel(x, 1, z, "oak_slab[type=bottom]"));
  const floor = { storeyId: "floor", floor: box(2, 1, 2, 9, 1, 8), surfaceY: 2, nextFloorBottomY: 8 };
  const room = guide("slabs", "room", box(2, 1, 2, 9, 4, 8), "floor");
  const views = inspectWorkflowCandidate(input(blocks, { macro: macro([floor]), interior: interior([room]) })).views;
  const viewsInside = views.filter(view => view.kind === "interior");
  assert.ok(viewsInside.length);
  for (const view of viewsInside) assert.equal(view.eye.y, 1.5 + 1.62);
});
