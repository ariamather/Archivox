import assert from "node:assert/strict";
import { test } from "node:test";
import { projectSizeFits, projectViewportKey, readProjectSize, sameProjectSize } from "../../apps/studio/src/projectSize.ts";
import { ProjectResizeError, validateProjectResizeEligibility, validateProjectResizeScope,
  validateProjectShrink } from "../../apps/studio/src/projectResize.ts";
import { filterKey, normalizeFilterSpec } from "../../packages/core/src/renderProtocol.ts";
import { createTestSsr } from "../support/test-host.mjs";

const size = (width = 1, height = 1, length = 1) => ({ width, height, length });
const point = (x = 0, y = 0, z = 0) => ({ x, y, z });
const workflow = { guides: [], ownership: [] };
const block = (x, y, z) => ({ ...point(x, y, z), state: "minecraft:stone" });

function shrink(target, input = {}) {
  validateProjectShrink({ target, previous: size(20, 20, 20), base: { baseId: "base", blocks: [], parts: [], workflow },
    path: [], query: { forEachBlock() {} }, ...input });
}

test("size parser enforces exact axis and product limits without coercion", () => {
  for (const dimension of ["width", "height", "length"]) {
    assert.deepEqual(readProjectSize({ ...size(), [dimension]: 768 }), { ...size(), [dimension]: 768 });
    for (const bad of [0, -1, 769, 1.5, "1", NaN, Infinity, undefined]) {
      assert.throws(() => readProjectSize({ ...size(), [dimension]: bad }), new RegExp(`size\\.${dimension}: integer`));
    }
  }
  assert.deepEqual(readProjectSize(size(512, 512, 256)), size(512, 512, 256));
  assert.throws(() => readProjectSize(size(512, 512, 257)), {
    code: "invalid_project_size", message: "Plot 512×512×257 exceeds the 67108864 cell limit.",
  });
  for (const bad of [null, [], 3, "19×12×17", Object.create(size()), { ...size(), origin: point() }, { ...size(), [Symbol()]: 1 }]) {
    assert.throws(() => readProjectSize(bad), /^TypeError: size:/);
  }
  assert.throws(() => readProjectSize({ width: 1, height: 1 }), /size.length: integer/);
});

test("containment compares individual axes, including larger-volume mixed changes", () => {
  assert.ok(projectSizeFits(size(8, 2, 3), size(8, 3, 3)));
  assert.ok(sameProjectSize(size(8, 2, 3), size(8, 2, 3)));
  assert.ok(!sameProjectSize(size(8, 2, 3), size(8, 3, 3)));
  assert.ok(!projectSizeFits(size(8, 2, 3), size(7, 12, 3)));
  assert.doesNotThrow(() => shrink(size()));
});

test("pinned live viewport capture accepts the resized viewport and rejects the old size", async t => {
  const vite = await createTestSsr({ configFile: false });
  t.after(() => vite.close());
  const { bindViewportCapture } = await vite.ssrLoadModule("/src/viewportFrame.ts");
  const dims = size(14, 8, 6);
  const sessionEpoch = "session";
  const reset = { current: projectViewportKey(sessionEpoch, dims) };
  const filter = normalizeFilterSpec();
  const token = { projectId: "project", confirmedGeneration: 2, confirmedRevision: 1, draftRevision: 1, blockRevision: 1, cursor: 1 };
  const query = { token };
  const previews = new Map();
  const pin = {
    project: { history: { query } }, snapshot: { sessionEpoch, size: dims, pageScene: { query } },
    resources: { previews }, scope: {}, view: { filter }, verify: t.mock.fn(),
  };
  const png = new Blob(["png"], { type: "image/png" });
  const frame = { width: 640, height: 480 };
  const readback = t.mock.fn(read => read({ toBlob: deliver => deliver(png) }, {
    ...token, filterKey: filterKey(filter), materialVersion: 1,
  }));
  const capture = { current: null };
  const lifetime = new AbortController();
  bindViewportCapture(capture, {
    reset, renderer: { current: { captureFrame: () => frame, captureReadback: readback } },
    sceneLifetime: { current: lifetime }, viewportFilter: value => value,
    previousSubmission: { current: { scene: { query }, options: { previews }, materialVersion: 1 } },
  });

  assert.deepEqual(await capture.current(undefined, pin), { frame, blob: png, signal: lifetime.signal });
  assert.equal(pin.verify.mock.callCount(), 1);
  reset.current = projectViewportKey(sessionEpoch, size(13, 8, 6));
  assert.equal(await capture.current(undefined, pin), undefined);
  assert.equal(readback.mock.callCount(), 1);
});

test("shrink reports the complete coordinate floor and the current occupied box", () => {
  const base = { blocks: [block(9, 1, 0), block(2, 12, 3), block(1, 0, 14)], parts: [], workflow };
  const path = [{ position: 1, blocks: [{ ...point(9, 1, 0), state: "minecraft:air" }], partChanges: [] },
    { position: 2, blocks: [block(0, 0, 17)], partChanges: [] }];
  const query = { forEachBlock(visit) { base.blocks.slice(1).forEach(visit); } };
  assert.throws(() => shrink(size(9, 10, 16), { base, path, query }), error => {
    assert.ok(error instanceof ProjectResizeError);
    assert.equal(error.code, "project_resize_would_clip");
    assert.match(error.message, /X=9.*history position 0/);
    assert.deepEqual(error.details, { requestedSize: size(9, 10, 16), minimumSize: size(10, 13, 18),
      occupiedBounds: { from: point(1, 0, 3), to: point(2, 12, 14) }, blockedBy: ["history"] });
    return true;
  });
  assert.doesNotThrow(() => shrink(size(10, 13, 18), { base, path, query }));
});

test("corrupt negative coordinates and invalid nested geometry fail closed", () => {
  const invalidBlock = { blocks: [block(-1, 0, 0)], parts: [], workflow };
  assert.throws(() => shrink(size(), { base: invalidBlock }), { code: "project_resize_invalid_data" });
  for (const shape of [{ cells: [point(2)] }, { boxes: [{ min: point(1), max: point(0) }] }]) {
    const base = { blocks: [], parts: [{ id: "part", name: "part", min: point(), max: point(1), ...shape }], workflow };
    assert.throws(() => shrink(size(), { base }), { code: "project_resize_invalid_data" });
  }
});

test("scope keeps exact sparse masks and requires a contained authorization box", () => {
  const writeMask = new Set(["0,0,0", "4,0,0"]);
  const scope = { writeRange: { min: point(), max: point(4) }, writeMask };
  validateProjectResizeScope(size(5), scope);
  assert.equal(scope.writeMask, writeMask);
  assert.deepEqual([...writeMask], ["0,0,0", "4,0,0"]);
  assert.throws(() => validateProjectResizeScope(size(4), scope), { code: "project_resize_scope" });
  assert.throws(() => validateProjectResizeScope(size(10), { writeRange: null, writeMask }), { code: "project_resize_scope" });
});

test("fresh resize rejects each current workflow restriction independently", () => {
  validateProjectResizeEligibility({}, workflow, false);
  for (const [summary, scene, run, reason] of [
    [{ workflowMode: "strict_replication" }, {}, false, /strict replication/],
    [{}, {}, true, /unarchived workflow/],
    [{}, { shellLock: { partIds: [] } }, false, /protected shell/],
    [{}, { scopeLock: { partIds: [] } }, false, /scope lock/],
    [{}, { ownership: [{}] }, false, /managed ownership/],
    [{}, { importedShellMarker: "import" }, false, /imported shell/],
    [{}, { interior: { permits: [{}] } }, false, /interior permits/],
  ]) {
    assert.throws(() => validateProjectResizeEligibility(summary, { ...workflow, ...scene }, run),
      { code: "project_resize_workflow", message: reason });
  }
});
