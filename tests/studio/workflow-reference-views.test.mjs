import assert from "node:assert/strict";
import test from "node:test";
import { freezeWorkflowReferenceCamera, prepareWorkflowReferenceView } from "../../apps/studio/src/workflowReferenceCamera.ts";
import { checkWorkflowPanelSize, workflowPixelBox, workflowReferencePlacement } from "../../apps/studio/src/workflowViewImages.ts";
import { isolateWorkflowSubtree, workflowSubtreeGuideIds } from "../../apps/studio/src/workflowViewIsolation.ts";
import { buildWorkflowLowModel } from "../../apps/studio/src/workflowLowModel.ts";
import { maxLoftRings, maxModelLines, maxModelTriangles, planWorkflowLowModelLofts } from "../../apps/studio/src/workflowLowModelLofts.ts";

const p = (x, y, z) => ({ x, y, z });

test("low-model loft budgets cover 256 profiles and share endpoint-preserving geometry with the mask", () => {
  const boxes = [{ min: p(4, 0, 4), max: p(24, 62, 24) }];
  const guides = Array.from({ length: 256 }, (_, index) => ({
    guideId: `tower-${index}`, kind: "shell", boxes,
    loftProfile: { kind: "ellipse", slices: Array.from({ length: 64 }, (_, y) =>
      ({ y, cx: 14, cz: 14, rx: y === 17 ? 3 : 10, rz: 2, yaw: y % 2 ? 1430 : -1430 })) },
  }));
  const lofts = planWorkflowLowModelLofts(guides);
  assert.equal(lofts.samples.size, 256);
  assert.ok([...lofts.samples.values()].reduce((count, rings) => count + rings.length, 0) <= maxLoftRings);
  for (const rings of lofts.samples.values()) {
    assert.equal(rings[0].y, 0);
    assert.equal(rings.at(-1).y, 63);
  }
  const selectedId = guides[127].guideId;
  const mask = new Set([selectedId]);
  const model = buildWorkflowLowModel({ guides, front: "-z" }, mask);
  const meshes = model.object.children.filter(child => child.isMesh && child.name);
  const wires = model.object.children.filter(child => child.isLineSegments && child.name);
  assert.equal(meshes.length, 256);
  assert.equal(wires.length, 256);
  const triangles = meshes.reduce((count, mesh) => count + mesh.geometry.index.count / 3, 0);
  const segments = wires.reduce((count, wire) => count + wire.geometry.getAttribute("position").count / 2, 0);
  assert.equal(triangles, lofts.triangles);
  assert.equal(segments, lofts.lines);
  assert.ok(triangles <= maxModelTriangles);
  assert.ok(segments <= maxModelLines);
  const surface = meshes[127].geometry;
  const wire = wires[127].geometry;
  const position = surface.getAttribute("position");
  const wirePosition = wire.getAttribute("position");
  assert.deepEqual(Array.from(wirePosition.array.slice(0, 3)), Array.from(position.array.slice(0, 3)));
  const resources = model.object.children.flatMap(object => [object.geometry, object.material]);
  let disposed = 0;
  resources.forEach(resource => resource.addEventListener("dispose", () => disposed++));
  model.markMeasuredGuides();
  assert.equal(meshes[127].geometry, surface);
  assert.equal(wires[127].geometry, wire);
  assert.equal(meshes[127].material.color.getHex(), 0xffffff);
  assert.equal(wires[127].material.color.getHex(), 0xffffff);
  assert.equal(meshes[128].material.color.getHex(), 0);
  model.dispose();
  assert.equal(disposed, resources.length);

  const single = guides[0];
  const multiple = { ...single, boxes: Array.from({ length: 63 }, (_, y) =>
    ({ min: p(4, y, 4), max: p(24, y, 24) })) };
  const a = buildWorkflowLowModel({ guides: [single], front: "-z" });
  const b = buildWorkflowLowModel({ guides: [multiple], front: "-z" });
  assert.equal(a.object.children.filter(object => object.isMesh && object.name).length, 1);
  assert.equal(b.object.children.filter(object => object.isMesh && object.name).length, 1);
  assert.deepEqual(a.object.getObjectByName(single.guideId).geometry.getAttribute("position").array,
    b.object.getObjectByName(single.guideId).geometry.getAttribute("position").array);
  a.dispose();
  b.dispose();
});

test("subtree isolation picks the highest selected layer and uses a full candidate ledger", () => {
  const guides = [
    { guideId: "scene" }, { guideId: "house", parentId: "scene" }, { guideId: "wing", parentId: "house" },
    { guideId: "wall", parentId: "wing" }, { guideId: "tree", parentId: "scene" },
  ];
  const at = (x, length, state, under = []) => ({ start: p(x, 2, 3), length, state: "minecraft:" + state, priority: 0, under });
  const layer = (state, partId) => ({ state: "minecraft:" + state, partId });
  const part = (partId, guideId, spans) => ({ partId, guideId, spans });
  const scene = { guides, ownership: [part("old", "wall", [at(9, 1, "stone")])], blocks: [
    { ...p(9, 2, 3), state: "minecraft:stone", entity: Uint8Array.of(7) },
    { ...p(1, 2, 3), state: "minecraft:oak_leaves", entity: Uint8Array.of(9) },
  ] };
  const candidate = { changes: [{ ...p(5, 2, 3), state: "minecraft:sandstone", entity: Uint8Array.of(4) }], ownership: [
    part("foliage", "tree", [
      at(0, 2, "oak_leaves", [layer("grass_block"), layer("sandstone", "main"), layer("stone", "buried")]),
      at(2, 1, "oak_leaves", [layer("sandstone", "main"), layer("air", "buried")]),
      at(3, 1, "oak_leaves", [layer("grass_block")]),
    ]),
    part("buried", "wall", []),
    part("main", "house", [at(5, 1, "sandstone", [layer("stone", "buried")]), at(6, 1, "cave_air", [layer("stone", "buried")])]),
  ] };

  const selected = isolateWorkflowSubtree(scene, "house", candidate);
  assert.deepEqual([...workflowSubtreeGuideIds(guides, "house")], ["house", "wing", "wall"]);
  assert.deepEqual(selected.map(({ x, state }) => [x, state]), [[0, "minecraft:stone"], [1, "minecraft:stone"], [5, "minecraft:sandstone"]]);
  assert.deepEqual(selected.map(block => block.entity), [undefined, undefined, Uint8Array.of(4)]);
  assert.notEqual(selected[2].entity, candidate.changes[0].entity);
  assert.deepEqual(isolateWorkflowSubtree(scene, "wall", candidate).map(({ x }) => x), [0, 1, 5, 6]);
  assert.deepEqual(isolateWorkflowSubtree(scene, "house"), scene.blocks.slice(0, 1));
  assert.throws(() => isolateWorkflowSubtree(scene, "missing", candidate), /Unknown workflow subtree/);
});

test("reference camera is independently frozen and the cropped frame determines its aspect", () => {
  const photo = { width: 360, height: 240 };
  const crop = { x: 1 / 6, y: 1 / 6, width: 2 / 3, height: 2 / 3 };
  const original = { eye: p(6, 4, -12), target: p(6, 4, 5), fov: 40, aspect: 1.5,
    anchors: [{ world: p(6, 4, 5), reference: { x: 0.5, y: 0.5 } }],
    groundAnchor: { world: p(6, 0, 3), reference: { x: 0.5, y: 0.75 } } };
  const camera = freezeWorkflowReferenceCamera(original);
  original.eye.z = -10;
  original.anchors[0].reference.y = 0;
  original.groundAnchor.world.y = 1;
  const prepared = prepareWorkflowReferenceView(camera, photo, crop);
  assert.deepEqual(prepared.view.eye, p(6, 4, -12));
  assert.deepEqual(prepared.view.target, p(6, 4, 5));
  assert.equal(prepared.view.fov, 40);
  assert.deepEqual(prepared.frame, { width: 240, height: 160 });
  assert.deepEqual(prepared.crop, { x: 60, y: 40, width: 240, height: 160 });
  assert.deepEqual(prepared.anchors[0].reference, { x: 0.5, y: 0.5 });
  assert.deepEqual(prepared.anchors[0].candidate, { x: 0.5, y: 0.5 });
  assert.equal(prepared.ground.reference.y, 0.875);
  assert.ok(prepared.ground.candidate.y > 0.85 && prepared.ground.candidate.y < 0.88);
  assert.ok(Object.isFrozen(camera) && Object.isFrozen(camera.anchors[0].world));
  assert.throws(() => prepareWorkflowReferenceView({ ...camera, aspect: 1 }, photo, crop), /aspect/);
  assert.throws(() => prepareWorkflowReferenceView(camera, photo, crop, { width: 300, height: 2000 }), /aspect/);
  assert.throws(() => prepareWorkflowReferenceView({ ...camera, groundAnchor: { ...camera.groundAnchor, world: p(6, 5, -15) } }, photo, crop), /behind/);
  assert.throws(() => freezeWorkflowReferenceCamera({ ...camera, eye: camera.target }), /Invalid frozen/);
  assert.throws(() => freezeWorkflowReferenceCamera({ ...camera, fov: Infinity }), /Invalid frozen/);
  assert.throws(() => freezeWorkflowReferenceCamera({ ...camera, projection: "orthographic" }), /Invalid frozen/);
  const rounded = prepareWorkflowReferenceView({ ...camera, aspect: 403 / 276, groundAnchor: undefined },
    { width: 403, height: 276 }, undefined, { width: 100, height: 69 });
  assert.ok(rounded.perspectiveZoom < 1);
  assert.equal(rounded.perspectiveZoom * rounded.frame.height, rounded.placement.height);
  assert.equal(rounded.placement.width / rounded.placement.height, 403 / 276);
});

test("pixel crops retain edge pixels and reject malformed boxes and output dimensions", () => {
  const photo = { width: 100, height: 50 };
  assert.deepEqual(workflowPixelBox(photo, { x: 0.1, y: 0.2, width: 0.2, height: 0.4 }),
    { x: 10, y: 10, width: 20, height: 20 });
  assert.deepEqual(workflowPixelBox(photo, { x: 0.951, y: 0.973, width: 0.049, height: 0.027 }),
    { x: 95, y: 48, width: 5, height: 2 });
  for (const box of [
    { x: 0, y: 0, width: 0, height: 1 },
    { x: 0.5, y: 0.5, width: 0.51, height: 0.25 },
    { x: -0.1, y: 0, width: 1, height: 1 },
    { x: 0.1, y: NaN, width: 0.5, height: 0.5 },
    { x: 1, y: 0, width: Number.EPSILON / 2, height: 1 },
  ]) assert.throws(() => workflowPixelBox(photo, box), RangeError);
  assert.throws(() => checkWorkflowPanelSize({ width: 2049, height: 5 }), RangeError);
  assert.throws(() => checkWorkflowPanelSize({ width: 400.5, height: 10 }), RangeError);
  const resized = workflowReferencePlacement({ x: 30, y: 0, width: 403, height: 276 }, { width: 100, height: 68 });
  assert.ok(Math.abs(resized.width / 403 - resized.height / 276) < Number.EPSILON);
  assert.ok(resized.x >= 0 && resized.y === 0);
});

test("low-model surfaces use a roof's actual pitch and keep manual features in world coordinates", () => {
  const guide = (guideId, kind, min, max, parentId) => ({ guideId, kind, parentId, name: guideId, boxes: [{ min, max }] });
  const body = guide("body", "mass", p(1, 0, 1), p(8, 9, 8));
  const roof = { ...guide("roof", "roof", p(1, 5, 1), p(8, 9, 8), "body"),
    roofProfile: { pitch: 0.5, eaveY: 5, ridgeAxis: "z" } };
  const foundation = guide("steps", "foundation", p(0, 0, 0), p(9, 0, 3));
  const column = { guideId: "body", from: p(2, 1, 0), to: p(2, 5, 0) };
  const edge = { guideId: "steps", from: p(0, 1, 0), to: p(10, 1, 0) };
  const model = buildWorkflowLowModel({ front: "-z", guides: [body, roof, foundation], columnAxes: [column], stepEdges: [edge] });
  try {
    const [solids, overlay] = model.object.children;
    const bodyAndRoof = solids.geometry.getAttribute("position").array;
    const height = [...bodyAndRoof].filter((_, index) => index % 3 === 1);
    assert.equal(Math.max(...height), 7, "The roof rises by half the cross run multiplied by its pitch.");
    assert.deepEqual([...overlay.geometry.getAttribute("position").array], [5, 7, 1, 5, 7, 9, 2, 1, 0, 2, 5, 0, 0, 1, 0, 10, 1, 0]);
  } finally {
    model.dispose();
  }
});

test("guide-derived ridge lines retain the actual hip inset", () => {
  const roof = { guideId: "roof", name: "Roof", kind: "roof", boxes: [{ min: p(1, 5, 1), max: p(8, 9, 12) }],
    roofProfile: { pitch: 0.5, eaveY: 5, ridgeAxis: "z", style: "hip" } };
  const model = buildWorkflowLowModel({ front: "-z", guides: [roof],
    roofRidges: [{ guideId: "roof", fromGuide: true, from: p(5, 10, 1), to: p(5, 10, 13) }] });
  try {
    const overlay = model.object.children[1].geometry.getAttribute("position");
    assert.deepEqual([...overlay.array], [5, 7, 5, 5, 7, 9]);
  } finally {
    model.dispose();
  }
});
