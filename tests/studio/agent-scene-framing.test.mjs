import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";

const { outputFiles: [bundle] } = await build({
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "ts", contents: `
    export { captureDeadline } from "./apps/studio/src/agentCapture.ts";
    export { fitSceneCamera, prepareSceneFraming } from "./apps/studio/src/agentSceneFraming.ts";
    export { captureAgentScene } from "./apps/studio/src/agentView.ts";
    export { BuildRenderer, buildBoxCorners } from "./apps/studio/src/buildRenderer.ts";
    export { arrayPageScene } from "./apps/studio/src/projectSceneProjection.ts";
    export { clipBoundsFromBox, normalizeFilterSpec } from "./packages/core/src/renderProtocol.ts";
    export { wholeBuild } from "./packages/workflow-kernel/src/buildInspection.ts";
  ` },
  bundle: true, format: "esm", platform: "node", write: false, target: "es2022",
});
const { arrayPageScene, BuildRenderer, buildBoxCorners, captureAgentScene, captureDeadline,
  clipBoundsFromBox, fitSceneCamera, normalizeFilterSpec, prepareSceneFraming, wholeBuild } =
  await import("data:text/javascript;base64," + Buffer.from(`${bundle.text}\n//# sourceURL=agent-scene-framing.bundle.mjs`).toString("base64"));

const axes = ["x", "y", "z"];
const positiveCamera = { x: "right", y: "top", z: "front" };
const size = { width: 140, height: 71, length: 113 };
const plot = wholeBuild(size);
const point = (x, y, z) => ({ x, y, z });
const block = (x, y, z) => ({ x, y, z, state: "minecraft:stone" });
const noBounds = () => assert.fail("Unexpected mesh bounds access");
const noScan = { forEachInBounds: () => assert.fail("Unexpected retained bounds scan") };
const empty = arrayPageScene([]);
const fit = (framing, query = noScan, options = {}) =>
  fitSceneCamera(framing, { query, visibleBounds: noBounds, aspect: 4 / 3, ...options });
const prepare = (input = {}, layer, fov = 36) => prepareSceneFraming(input, plot, layer, fov);
const cut = (axis, value) => ({ section: { axis, value } });
const facing = ({ eye, target }) => axes.map(axis => eye[axis] - target[axis]);
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} != ${expected}`);

test("each axis keeps both endpoint cuts literal and spans the other plot dimensions", () => {
  for (const dimensions of [size, { width: 35, height: 10, length: 22 }]) {
    const build = wholeBuild(dimensions);
    for (const axis of axes) {
      const otherAxes = axes.filter(other => other !== axis);
      for (const value of [0, build.max[axis]]) {
        const input = cut(axis, value);
        const framing = prepareSceneFraming(input, build, undefined, 50);
        assert.deepEqual(framing.section, input.section);
        assert.deepEqual(framing.filter.clipBounds, clipBoundsFromBox({ min: build.min, max: { ...build.max, [axis]: value } }));
        assert.equal(framing.camera, positiveCamera[axis]);
        assert.equal(framing.filter.display.showGround, false);
        assert.equal(framing.filter.display.showShadow, false);
        const pose = fit(framing, empty.query);
        assert.equal(pose.projection, "orthographic");
        assert.equal(pose.fov, 50);
        assert.equal(pose.target[axis], (value + 1) / 2);
        assert.ok(pose.eye[axis] > value + 1);
        for (const other of otherAxes) assert.equal(pose.eye[other], pose.target[other]);
        const explicit = prepareSceneFraming({ ...input, camera: positiveCamera[axis] }, build, undefined, 50);
        assert.deepEqual(fit(explicit, empty.query), pose);
      }
    }
  }
});

test("section validation names the field, axis and inclusive bound for the exact plot", () => {
  for (const axis of axes) {
    const max = plot.max[axis];
    for (const value of [max + 1, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, "0", undefined]) {
      assert.throws(() => prepare(cut(axis, value)), new RegExp(`view\\.section\\.value for axis ${axis}.*0–${max}`));
    }
    const resized = wholeBuild({ width: 20, height: 12, length: 28 });
    assert.throws(() => prepareSceneFraming(cut(axis, max), resized, undefined, 36),
      new RegExp(`view\\.section\\.value for axis ${axis}.*0–${resized.max[axis]}`));
  }
  for (const section of [{ axis: "w", value: 0 }, { value: 0 }]) {
    assert.throws(() => prepare({ section }), /view\.section\.axis.*x, y, or z/);
  }
  for (const section of [null, [], {}, { axis: "x", value: 0, side: "min" }, { axis: "x", value: 0, thickness: 1 },
    { axis: "x", value: 0, from: point(0, 0, 0) }, { from: [0, 0, 0], to: [1, 1, 1] },
    { from: point(0, 0, 0), to: { ...point(1, 1, 1), extra: 0 } }]) {
    assert.throws(() => prepare({ section }), /view\.section/);
  }
  assert.throws(() => prepare({ section: { from: point(2, 0, 0), to: point(1, 1, 1) } }), /超出工程边界/);
  assert.throws(() => prepare({ focus: { from: point(0, 0, 0), to: point(size.width, 1, 1) } }), /超出工程边界/);
});

test("the retained scan ignores discarded distant blocks and intersects Y with maxLayer", () => {
  const inside = [block(1, 1, 1), block(3, 2, 7)];
  const scene = arrayPageScene([...inside, block(125, 64, 97), block(88, 6, 90)]);
  const yCut = prepare(cut("y", 8), 3);
  assert.deepEqual(yCut.section, { axis: "y", value: 8 });
  assert.equal(yCut.maxLayer, 3);
  assert.equal(yCut.filter.clipBounds.maxY, 3);
  assert.equal(prepare(cut("y", 0), 3).filter.clipBounds.maxY, 0);
  const pose = fit(yCut, scene.query);
  assert.deepEqual(pose.target, point(2.5, 2, 4.5));
  assert.deepEqual(pose, fit(yCut, arrayPageScene(inside).query));

  const xCut = prepare(cut("x", 95), 3);
  const xPose = fit(xCut, scene.query);
  assert.deepEqual(xPose.target, pose.target);
  assert.ok(xPose.eye.x > 96, "eye must be in front of the cut even when the fitted blocks are far behind it");
  assert.equal(xCut.filter.clipBounds.maxY, 3);
  assert.deepEqual(xPose, fit(prepare({ ...cut("x", 95), camera: "right" }, 3), scene.query));
});

test("default and explicit top cameras clear the requested Y cut above maxLayer", () => {
  const build = wholeBuild({ width: 8, height: 64, length: 8 });
  const scene = arrayPageScene([block(0, 0, 0), block(7, 50, 7)]);
  const request = cut("y", 60);
  const poses = [undefined, "top"].map(camera => {
    const framing = prepareSceneFraming({ ...request, camera }, build, 0, 36);
    assert.deepEqual(framing.section, request.section);
    assert.equal(framing.camera, "top");
    assert.equal(framing.filter.clipBounds.maxY, 0);
    const pose = fit(framing, scene.query);
    assert.equal(pose.projection, "orthographic");
    assert.deepEqual(pose.target, point(0.5, 0.5, 0.5));
    return pose;
  });
  assert.deepEqual(poses[0], poses[1]);
  for (const { eye } of poses) assert.ok(eye.y > request.section.value + 1, `Eye Y ${eye.y} must clear the requested cut face`);
});

test("focus intersects the retained box for framing and leaves the clip volume intact", () => {
  const focus = { from: point(1, 3, 4), to: point(8, 11, 10) };
  const framing = prepare({ ...cut("x", 5), focus }, 5);
  assert.deepEqual(framing.focus, { min: focus.from, max: focus.to });
  assert.deepEqual(framing.filter.clipBounds, clipBoundsFromBox({ min: plot.min, max: point(5, 5, 112) }));
  assert.deepEqual(fit(framing).target, point(3.5, 4.5, 7.5));
  assert.throws(() => prepare({ ...cut("x", 0), focus }), /focus does not intersect the retained section/);
  assert.throws(() => prepare({ ...cut("y", 8), focus }, 2), /focus does not intersect the retained section/);
});

test("an empty retained volume frames the requested extent even with voxels elsewhere", () => {
  const framing = prepare(cut("z", 0), 1);
  const air = { ...block(1, 1, 0), state: "minecraft:cave_air" };
  const pose = fit(framing, arrayPageScene([block(20, 1, 1), air]).query);
  assert.deepEqual(pose, fit(framing, empty.query));
  assert.deepEqual(pose.target, point(70, 1, 0.5));
  assert.ok(pose.scale >= 70 / (4 / 3));
});

test("explicit poses win over section defaults, named cameras and disjoint focus", () => {
  const pose = { position: point(-9, 2, 7), target: point(2, 2, 7) };
  const focus = { from: point(5, 0, 0), to: point(8, 10, 1) };
  for (const camera of [undefined, "isometric", "perspective", "left"]) {
    const framing = prepare({ ...cut("x", 0), pose, focus, camera }, 6, 55);
    assert.equal(framing.camera, camera === "left" ? "left" : "perspective");
    assert.equal(framing.filter.display.showGround, false);
    assert.equal(framing.filter.clipBounds.maxX, 0);
    assert.equal(framing.filter.clipBounds.maxY, 6);
    assert.deepEqual(fit(framing), {
      eye: pose.position, target: pose.target, projection: "perspective", fov: 55, scale: 11 * Math.tan(55 * Math.PI / 360),
    });
  }
  assert.throws(() => prepare({ pose: { position: point(10000, 2, 3), target: pose.target } }), /相机坐标无效/);
  assert.throws(() => prepare({ pose: { position: pose.target, target: pose.target } }), /至少相隔 0\.1/);
});

test("explicit cut faces keep their signed direction and isometric stays distinct from perspective", () => {
  const scene = arrayPageScene([block(3, 2, 4), block(5, 9, 25)]);
  const section = cut("x", 6);
  const signs = { right: [1, 0, 0], left: [-1, 0, 0], top: [0, 1, 0], bottom: [0, -1, 0], front: [0, 0, 1], back: [0, 0, -1] };
  for (const [camera, sign] of Object.entries(signs)) {
    const pose = fit(prepare({ ...section, camera }), scene.query);
    assert.equal(pose.projection, "orthographic");
    assert.deepEqual(facing(pose).map(Math.sign), sign);
  }
  for (const input of [section, {}]) {
    const bounds = () => ({ min: point(3, 2, 4), max: point(5, 9, 25) });
    const iso = fit(prepare({ ...input, camera: "isometric" }, undefined, 62), scene.query, { visibleBounds: bounds });
    const oblique = fit(prepare({ ...input, camera: "perspective" }), scene.query, { visibleBounds: bounds });
    assert.equal(iso.projection, "orthographic");
    assert.equal(iso.fov, 62);
    assert.equal(oblique.projection, "perspective");
    const [ix, iy, iz] = facing(iso);
    assert.ok(ix > 0);
    close(ix, iy);
    close(ix, iz);
    const [px, py, pz] = facing(oblique);
    close(px / pz, 1.2 / 1.5);
    close(py / pz, 0.9 / 1.5);
    assert.deepEqual(iso.target, oblique.target);
  }
});

test("legacy box and uncut requests keep perspective and focus precedence", () => {
  const section = { from: point(0, 0, 0), to: point(3, 4, 5) };
  const focus = { from: point(10, 10, 10), to: point(12, 13, 16) };
  const framing = prepare({ section, focus }, 2);
  assert.deepEqual(framing.section, section);
  assert.equal(framing.camera, "perspective");
  assert.equal(framing.filter.display.showGround, true);
  assert.equal(framing.filter.clipBounds.maxY, 2);
  assert.deepEqual(fit(framing).target, point(11.5, 12, 13.5));
  const top = fit(prepare({ camera: "top", focus }));
  assert.equal(top.projection, "perspective");
  assert.ok(top.eye.z > top.target.z);
  const visibleBounds = () => ({ min: point(1, 2, 3), max: point(6, 7, 8) });
  assert.deepEqual(fit(prepare({ section }), noScan, { visibleBounds }), fit(prepare(), noScan, { visibleBounds }));
  const blank = fit(prepare({}, 1), noScan, { visibleBounds: () => undefined });
  assert.deepEqual(blank.target, point(70, 1, 56.5));
});

function canvas() {
  const context = {
    setTransform() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, fill() {},
    save() {}, restore() {}, stroke() {}, clip() {}, transform() {}, drawImage() {}, clearRect() {},
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData() {},
  };
  return {
    getContext: type => type === "2d" ? context : null, addEventListener() {}, removeEventListener() {},
    toBlob: (callback, mime) => callback(new Blob(["mock image"], { type: mime })),
  };
}

function installCanvas(t) {
  const globals = { document: { createElement: canvas }, window: { setTimeout, clearTimeout },
    requestAnimationFrame: callback => setImmediate(callback), cancelAnimationFrame: clearImmediate };
  const before = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const key of Object.keys(globals)) {
      if (before[key]) Object.defineProperty(globalThis, key, before[key]);
      else delete globalThis[key];
    }
  });
}

test("wide and portrait orthographic frames contain cell-face corners and top screen up is negative Z", t => {
  installCanvas(t);
  const focus = { from: point(4, 3, 2), to: point(22, 6, 41) };
  const bounds = { min: focus.from, max: focus.to };
  for (const [width, height] of [[2400, 360], [640, 2400]]) {
    let screenUp;
    const renderer = new BuildRenderer(canvas(), canvas(), () => {}, (_direction, _right, up) => { screenUp = up; }, { width, height });
    try {
      for (const camera of ["top", "right", "front", "isometric"]) {
        renderer.showPose(fit(prepare({ ...cut("y", 7), focus, camera }), noScan, { aspect: width / height }));
        if (camera === "top") {
          close(screenUp.x, 0);
          close(screenUp.y, 0);
          close(screenUp.z, -1);
        }
        for (const corner of buildBoxCorners(bounds)) {
          const { x, y, z } = corner.project(renderer.camera);
          assert.ok(Math.max(Math.abs(x), Math.abs(y)) <= 1 / 1.1 + 1e-10, `${camera} at ${width}×${height}: ${x}, ${y}`);
          assert.ok(Math.abs(z) < 1, "corner must also be between the near and far planes");
        }
      }
    } finally { renderer.dispose(); }
  }
});

test("capture metadata keeps the requested section and uses the pinned preview dimensions", async t => {
  installCanvas(t);
  const saved = { projectId: "house", generation: 31, scene: empty,
    size: { width: 8, height: 8, length: 8 }, previews: new Map(), filter: normalizeFilterSpec() };
  const preview = { ...saved, scene: arrayPageScene([block(8, 2, 4)]), size: { width: 12, height: 5, length: 8 } };
  const request = { expectedRevision: 31, previewId: "preview", view: { ...cut("x", 9), maxLayer: 2, fov: 47 } };
  await assert.rejects(captureAgentScene(request, saved), /view\.section\.value for axis x.*0–7/);
  const { blob, metadata } = await captureAgentScene(request, preview);
  assert.equal(blob.type, "image/png");
  assert.equal(metadata.revision, 31);
  assert.equal(metadata.previewId, "preview");
  assert.deepEqual(metadata.section, request.view.section);
  assert.deepEqual(metadata.view.section, metadata.section);
  assert.equal(metadata.maxLayer, 2);
  assert.equal(metadata.view.maxLayer, 2);
  assert.equal(metadata.camera, "right");
  assert.equal(metadata.view.camera, "right");
  assert.equal(metadata.cameraPose.projection, "orthographic");
  assert.equal(metadata.cameraPose.fov, 47);
  assert.deepEqual(metadata.cameraPose.target, point(8.5, 2.5, 4.5));
  assert.deepEqual(metadata.view.pose, { position: metadata.cameraPose.eye, target: metadata.cameraPose.target });

  const section = { from: point(0, 0, 0), to: point(5, 5, 5) };
  const pose = { position: point(7, 9, 11), target: point(1, 2, 3) };
  const box = await captureAgentScene({ expectedRevision: 31, view: { section, camera: "isometric", pose } }, saved);
  assert.deepEqual(box.metadata.section, section);
  assert.deepEqual(box.metadata.view.section, section);
  assert.equal(box.metadata.camera, "perspective");
  assert.equal(box.metadata.cameraPose.projection, "perspective");
  assert.deepEqual(box.metadata.view.pose, pose);
});

test("retained scans check cancellation and the capture clock before, during and after iteration", t => {
  const framing = prepare(cut("z", 5));
  const controller = new AbortController();
  const reason = new Error("stop capture");
  controller.abort(reason);
  assert.throws(() => fit(framing, noScan, { signal: controller.signal }), error => error === reason);

  const lateAbort = new AbortController();
  const shortScan = { forEachInBounds(_clip, visit) { visit(block(0, 0, 0)); lateAbort.abort(reason); } };
  assert.throws(() => fit(framing, shortScan, { signal: lateAbort.signal }), error => error === reason);

  let now = 1000, visited = 0;
  t.mock.method(Date, "now", () => now);
  const deadline = captureDeadline(now + 10_000);
  try {
    const largeScan = { forEachInBounds(_clip, visit) {
      for (; visited < 5000; visited++) {
        if (visited === 100) now += 10_001;
        visit(block(visited % size.width, Math.floor(visited / size.width), 0));
      }
    } };
    assert.throws(() => fit(framing, largeScan, { signal: deadline.signal }), { name: "TimeoutError" });
    assert.ok(visited >= 100 && visited < 5000, `deadline checked after ${visited} visits`);
  } finally { deadline.dispose(); }
});
