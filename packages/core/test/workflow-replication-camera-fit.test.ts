import assert from "node:assert/strict";
import test from "node:test";
import { fitReplicationCamera } from "../src/workflowReplicationCameraFit.ts";
import { ReplicationReprojectionError, replicationCalibrationCorners, replicationCropPixels, replicationProjection } from "../src/workflowReplicationProjection.ts";
import { validateReplicationReferencePack } from "../src/workflowReplicationValidation.ts";
import { validateReplicationCameras } from "../src/workflowReplicationEvidence.ts";
import type { ReplicationCamera, ReplicationReference } from "../src/workflowReplicationTypes.ts";

const datum = { front: "+z" as const, origin: { x: 2, y: 1, z: 4 }, blocksPerMeter: 2 };
const modelMeters = { x: 4, y: 3, z: 2 };
const reference: ReplicationReference = { refId: "front", facing: "+z", width: 1280, height: 800, source: "front.png",
  sha256: "0".repeat(64), crop: { x: 0.13, y: 0.079, width: 0.72, height: 0.801 } };
const truth: ReplicationCamera = { refId: reference.refId, eye: { x: 16, y: 12, z: 32 },
  target: { x: 6, y: 4, z: 6 }, fov: 35, anchors: [], referenceBaseline: 0.8 };
const frame = replicationCropPixels(reference);
const corners = replicationCalibrationCorners(datum, modelMeters);
const anchors = corners.map((world, i) => ({ anchorId: "corner-" + i, world, reference: replicationProjection(truth, frame)(world)! }));
const seed = { ...truth, eye: { x: 14, y: 13, z: 31 }, target: { x: 7, y: 3, z: 6 }, fov: 39 };
const request = { camera: seed, reference, anchors, datum };
const checklist = [{ checkId: "size", refId: "front", label: "facade", priority: "P0", layer: "build",
  expected: { kind: "enum", value: "stone" }, refBox: { x: 0.2, y: 0.2, width: 0.4, height: 0.5 }, guideIds: [] }];

test("bounded camera fit recovers an oblique pinhole and measures source-crop pixels", () => {
  assert.deepEqual(frame, { x: 166, y: 63, width: 922, height: 641 });
  const fitted = fitReplicationCamera(request);
  assert.deepEqual(fitted, fitReplicationCamera(request));
  assert.deepEqual(fitted.crop, reference.crop);
  assert.deepEqual(fitted.raster, frame);
  assert.equal(fitted.blocksPerMeter, datum.blocksPerMeter);
  assert.ok(fitted.error.maxPixels < 0.001);
  assert.ok(Math.abs(fitted.camera.fov - truth.fov) < 0.001);
  for (const axis of ["x", "y", "z"] as const) assert.ok(Math.abs(fitted.camera.eye[axis] - truth.eye[axis]) < 0.001);
  const noisy = anchors.map((a, i) => ({ ...a, reference: { ...a.reference, x: a.reference.x + (i % 3 - 1) / frame.width } }));
  const result = fitReplicationCamera({ ...request, anchors: noisy });
  const project = replicationProjection(result.camera, frame);
  const pixels = noisy.map(a => Math.hypot((project(a.world)!.x - a.reference.x) * frame.width,
    (project(a.world)!.y - a.reference.y) * frame.height));
  assert.ok(result.error.meanPixels > 0.1);
  assert.ok(Math.abs(result.error.meanPixels - pixels.reduce((a, b) => a + b, 0) / 8) < 1e-6);
  assert.ok(Math.abs(result.error.maxPixels - Math.max(...pixels)) < 1e-6);
  assert.deepEqual(result.error.points.map(p => p.anchorId), noisy.map(a => a.anchorId));
});

test("three distinct noncollinear measurements keep the manually selected FOV", () => {
  const result = fitReplicationCamera({ ...request, camera: { ...seed, fov: truth.fov }, anchors: [anchors[1], anchors[2], anchors[7]] });
  assert.ok(result.error.maxPixels < 0.001);
  assert.equal(result.camera.fov, truth.fov);
});

test("coplanar facade corners preserve the selected FOV when distance and zoom are ambiguous", () => {
  const result = fitReplicationCamera({ ...request, camera: { ...seed, fov: truth.fov }, anchors: anchors.slice(4) });
  assert.equal(result.camera.fov, truth.fov);
  assert.ok(result.error.maxPixels < 0.001);
});

test("rejects ill-conditioned, out-of-bounds, outlier and reversed fits", () => {
  for (const bad of [anchors.slice(0, 2), [...anchors, ...anchors], [anchors[0], anchors[0], anchors[1]],
    anchors.map((a, i) => ({ ...a, reference: { x: i / 10, y: 0.1 + i / 10 } })),
    anchors.map((a, i) => ({ ...a, world: { x: i, y: 2 * i, z: 0 } })),
    anchors.map((a, i) => i ? a : { ...a, reference: { x: NaN, y: 0.5 } })]) {
    assert.throws(() => fitReplicationCamera({ ...request, anchors: bad }));
  }
  assert.throws(() => fitReplicationCamera({ ...request, datum: { ...datum, blocksPerMeter: 0 } }), /blocksPerMeter/);
  const outlier = anchors.map((a, i) => i ? a : { ...a, reference: { x: 0.08, y: 0.97 } });
  assert.throws(() => fitReplicationCamera({ ...request, anchors: outlier }), (error: unknown) =>
    error instanceof ReplicationReprojectionError && error.evidence.maxPixels > 6 && error.evidence.points.length === 8);
  assert.throws(() => fitReplicationCamera({ ...request, camera: { ...seed, target: { ...seed.eye, z: 50 } } }), /前方/);
  assert.throws(() => fitReplicationCamera({ ...request, reference: { ...reference, facing: "-z" } }), /reference side/);
});

test("G0 remeasures claimed evidence against the declared box and G1 requires the approved pose", () => {
  const { camera, error } = fitReplicationCamera(request);
  const calibration = { modelMeters, camera, error };
  const draft = { mode: "strict", datum, references: [reference], checklist, overrides: [], calibrations: [calibration] };
  const pack = validateReplicationReferencePack(draft);
  assert.equal(pack.mode, "strict");
  if (pack.mode !== "strict") throw new Error();
  assert.deepEqual(pack.calibrations, [calibration]);
  assert.deepEqual(validateReplicationCameras(calibration.camera, undefined, pack).camera, calibration.camera);
  assert.throws(() => validateReplicationCameras({ ...calibration.camera, fov: 40 }, undefined, pack), /G0 pose/);
  assert.throws(() => validateReplicationReferencePack({ ...draft, datum: { ...datum, blocksPerMeter: 1 } }), /declared calibration model/);
  assert.throws(() => validateReplicationReferencePack({ ...draft, calibrations: [{ ...calibration, error: { ...calibration.error, maxPixels: 4 } }] }), /measured pixels/);
  assert.throws(() => validateReplicationReferencePack({ ...draft, mode: "style" }), /strict replication/);
});
