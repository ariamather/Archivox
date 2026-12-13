import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { extname } from "node:path";
import test from "node:test";
import ts from "typescript";
import { acceptsMovementKey, freeCameraKeys, moveFreeCamera, moveThroughBuild } from "../../apps/studio/src/buildNavigation.ts";

async function loadRenderer() {
  // Match the app's Vite resolution and transform its TypeScript parameter properties.
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const path = specifier.startsWith(".") && !extname(specifier) ? specifier + ".ts" : specifier;
      return nextResolve(path, context);
    },
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (!url.endsWith(".ts")) return result;
      const { outputText } = ts.transpileModule(Buffer.from(result.source).toString(), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }, fileName: url,
      });
      return { ...result, format: "module", source: outputText };
    },
  });
  try { return (await import("../../apps/studio/src/buildRenderer.ts")).BuildRenderer; }
  finally { hooks.deregister(); }
}

test("free movement crosses a solid wall and the floor while collision-aware flight stops", () => {
  const start = { x: 0.5, y: 0.5, z: 0 };
  const collides = (min, max) => min.y < 0 || min.z < 2 && max.z > 1;
  const flight = moveThroughBuild(start, { x: 0, y: 0, z: 3 }, false, collides);
  assert.ok(flight.feet.z > 0 && flight.feet.z < 1);
  const inside = moveFreeCamera(start, 0, 0, { forward: 1.5 });
  assert.equal(inside.z, 1.5);
  assert.deepEqual(moveFreeCamera(inside, 0, 0, { forward: 1.5, lift: -1 }), { x: 0.5, y: -0.5, z: 3 });
});

test("free view pans in the screen plane, dollies along the gaze and lifts along world Y", () => {
  const start = { x: 1, y: 2, z: 3 };
  const moved = moveFreeCamera(start, Math.PI / 2, Math.PI / 4, { right: 2, up: 1, forward: 1, lift: 3 });
  assert.ok(Math.abs(moved.x - 1) < 1e-8);
  assert.ok(Math.abs(moved.y - (5 + Math.SQRT2)) < 1e-8);
  assert.equal(moved.z, 5);
  assert.deepEqual(start, { x: 1, y: 2, z: 3 });
});

test("free movement accepts independent physical aliases, cancels opposites and caps diagonal speed", () => {
  const step = (...codes) => freeCameraKeys(new Set(codes), 1);
  for (const [key, alias] of [["KeyW", "ArrowUp"], ["KeyA", "ArrowLeft"], ["KeyS", "ArrowDown"],
    ["KeyD", "ArrowRight"], ["Space", "KeyE"], ["ShiftRight", "KeyQ"]]) {
    assert.ok(acceptsMovementKey("free", alias));
    assert.equal(acceptsMovementKey("walk", alias), false);
    assert.equal(acceptsMovementKey("fly", alias), false);
    assert.deepEqual(step(key, alias), step(key));
    assert.deepEqual(step(alias), step(key));
  }
  assert.deepEqual(step("KeyW", "ArrowDown", "KeyE", "KeyQ"), step());
  const diagonal = step("KeyW", "KeyA", "KeyE");
  assert.ok(Math.abs(Math.hypot(diagonal.forward, diagonal.right, diagonal.lift) - 8) < 1e-8);
});

test("restoring a camera frame preserves projection, fitted zoom limits and subsequent orbit", async () => {
  const BuildRenderer = await loadRenderer();
  const canvas = () => ({ getContext: () => null, addEventListener() {}, removeEventListener() {} });
  Object.assign(globalThis, {
    document: { createElement: canvas }, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
  });
  let view;
  try {
    view = new BuildRenderer(canvas(), canvas(), () => {}, () => {}, { width: 820, height: 600 });
    const focus = { min: { x: 3, y: 1, z: 4 }, max: { x: 8, y: 7, z: 12 } };
    const moved = { eye: { x: -90, y: 100, z: -200 }, target: { x: -91, y: 98, z: -200 }, projection: "perspective", scale: 1 };
    for (const preset of ["perspective", "top", "pose"]) {
      view.setViewFov(49);
      view.fit(preset === "top" ? "top" : undefined, focus);
      if (preset !== "top") view.orbit(61, -16);
      view.pan(54, -22);
      view.zoom(0.54, 490, 380);
      if (preset === "pose") view.showPose({ ...moved, fov: 28 });
      const before = view.captureFrame();
      view.zoom(1e4, 278, 255);
      const zoomed = view.captureFrame();
      view.orbit(49, 17);
      const orbited = view.captureFrame();

      view.setViewFov(31);
      view.fit();
      view.showPose({ ...moved, fov: 67 });
      view.restoreFrame(before);
      assert.deepEqual(view.captureFrame(), before, preset);
      view.zoom(1e4, 278, 255);
      assert.deepEqual(view.captureFrame(), zoomed, `${preset} zoom`);
      view.orbit(49, 17);
      assert.deepEqual(view.captureFrame(), orbited, `${preset} orbit`);
    }
  } finally {
    view?.dispose();
    delete globalThis.document;
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  }
});
