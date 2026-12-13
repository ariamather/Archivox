import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { startTestVite } from "../support/test-host.mjs";

const require = createRequire(import.meta.url);
const studio = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
const server = await startTestVite({ root: studio });
let browser;
try {
  const base = "http://127.0.0.1:" + server.httpServer.address().port;
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
  const page = await browser.newPage();
  await page.route(base + "/replication-views.html", route => route.fulfill({ contentType: "text/html", body: "<title>Replication views</title>" }));
  await page.goto(base + "/replication-views.html");
  const result = await page.evaluate(async () => {
    const { renderReplicationToolView } = await import("/src/workflowReplicationView.ts");
    const p = (x, y, z) => ({ x, y, z });
    const rectangle = (x, y, width, height) => ({ x, y, width, height });
    const canvas = (width, height) => Object.assign(document.createElement("canvas"), { width, height });
    const reference = canvas(320, 200);
    const draw = reference.getContext("2d");
    draw.fillStyle = "#eeeecc";
    draw.fillRect(0, 0, 320, 200);
    draw.fillStyle = "#36bb29";
    draw.fillRect(30, 20, 3, 3);
    draw.fillStyle = "#ff00dd";
    draw.fillRect(172, 114, 10, 4);

    const asset = { refId: "photo", sha256: "0".repeat(64), mimeType: "image/png", facing: "front",
      width: 320, height: 200, crop: rectangle(30 / 320, .1, 240 / 320, .8), base64: reference.toDataURL().split(",")[1] };
    const lockedReference = { refId: asset.refId, sha256: asset.sha256, width: asset.width, height: asset.height, crop: asset.crop, facing: "-z" };
    const guide = (guideId, kind, min, max, extras) => ({ guideId, name: guideId, kind, boxes: [{ min, max }], ...extras });
    const macro = { front: "-z", storeys: [], guides: [
      guide("east", "mass", p(7, 0, 4), p(9, 4, 5)),
      guide("west", "mass", p(3, 0, 4), p(5, 4, 5)),
      guide("post", "shell", p(3, 1, 4), p(3, 4, 4), { parentId: "west", layoutFeature: "column_axis" }),
      guide("grade", "foundation", p(3, 0, 3), p(5, 0, 3)),
      guide("step", "stair", p(3, 0, 2), p(5, 0, 2), { layoutFeature: "stair_edge" }),
      guide("roof", "roof", p(3, 5, 3), p(5, 7, 6), { roofProfile: { style: "hip", ridgeAxis: "z", pitch: 1, eaveY: 5 } }),
    ] };
    const camera = { refId: "photo", eye: p(6, 4, -12), target: p(6, 4, 5), fov: 40, referenceBaseline: 95 / 160,
      anchors: [{ anchorId: "ground", reference: { x: 0.5, y: 95 / 160 }, world: p(6, 0, 4) }] };
    const span = (x, y, z, length, state, under = []) => ({ start: p(x, y, z), length, state: "minecraft:" + state, under, priority: 0 });
    const row = (partId, guideId, spans) => ({ partId, guideId, spans });
    const foliage = [], east = [];
    for (let y = 0; y < 5; y++) {
      foliage.push(span(3, y, 1, 3, "gold_block"),
        span(3, y, 4, 3, "gold_block", [{ state: "minecraft:red_wool", partId: "west-wall", priority: 0 }]));
      east.push(span(7, y, 4, 3, "blue_wool"));
    }
    const ownership = [row("tree", "outside-guide", foliage), row("east-wall", "east", east), row("west-wall", "west", [])];
    const context = { runId: "run", asset, lockedReference, lockedCamera: camera, draftCamera: { ...camera, fov: 56 }, macro,
      candidate: { ownership }, resources: { size: { width: 12, height: 11, length: 14 }, previews: new Map() } };
    const args = { stage: "Check-2", kind: "pair", runId: "run", refId: "photo" };
    const render = (fields = {}, change = {}) => renderReplicationToolView({ ...args, ...fields }, { ...context, ...change });
    async function raster(image) {
      const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64," + image.data)).blob());
      const surface = canvas(bitmap.width, bitmap.height);
      const ctx = surface.getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      return { sample: (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data), pixels: ctx.getImageData(0, 0, surface.width, surface.height).data };
    }

    const pair = await render();
    const [afterHistory, isolated] = await Promise.all([
      render({}, { candidate: undefined, scene: { ownership } }),
      render({ guideId: "west" }),
    ]);
    const beforeCrop = await raster(pair.image);
    const onlyWest = await raster(isolated.image);
    const evidence = { checkId: "west-foot", refId: "photo", refBox: rectangle(172 / 320, 112 / 200, 11 / 320, 6 / 200),
      candBox: rectangle(147 / 240, 131 / 200, 9 / 240, 6 / 200) };
    const crop = await render({ kind: "crop", checkId: evidence.checkId }, { evidence });
    const cut = await raster(crop.image);
    const higherGround = { ...camera, referenceBaseline: 150 / 160,
      anchors: [{ ...camera.anchors[0], reference: { x: 0.5, y: 150 / 160 } }] };
    const rightPadding = await render({ kind: "crop", checkId: evidence.checkId }, { lockedCamera: higherGround,
      evidence: { ...evidence, candBox: rectangle(147 / 240, 146 / 175, 9 / 240, 6 / 175) } });
    const paddedCut = await raster(rightPadding.image);
    const measured = { checkId: "layout-width", refId: "photo", refBox: rectangle(130 / 320, 0.5, 6 / 320, 5 / 200), guideIds: ["east"] };
    const layoutCrop = { kind: "crop", stage: "G1", checkId: measured.checkId };
    const larger = canvas(reference.width * 9, reference.height * 9);
    larger.getContext("2d").drawImage(reference, 0, 0, larger.width, larger.height);
    const largerAsset = { ...asset, width: larger.width, height: larger.height, base64: larger.toDataURL().split(",")[1] };
    const movedGround = { ...higherGround, fov: 54, target: p(7, 4, 5) };
    const extraGuides = [
      guide("clipped", "shell", p(14, 0, 4), p(17, 4, 5)),
      guide("offscreen", "shell", p(40, 0, 4), p(43, 4, 5)),
      guide("occluded", "shell", p(8, 1, 9), p(8, 2, 9)),
    ];
    const extended = { ...macro, guides: [...macro.guides, ...extraGuides] };
    async function checkProjectedCrop(state, evidence, guideId, camera) {
      const cameraArgs = camera ? { camera } : {};
      const isolated = await render({ stage: "G1", guideId, ...cameraArgs }, state);
      const { pixels } = await raster(isolated.image);
      const { width, height } = isolated.panel;
      let left = width, top = height, right = -1, bottom = -1;
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const index = (y * width * 2 + width + x) * 4;
        if (pixels[index] === 239 && pixels[index + 1] === 241 && pixels[index + 2] === 244) continue;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = y;
      }
      if (right < left) throw new Error("Expected rendered pixels for " + guideId);
      const candBox = rectangle(left / width, top / height, (right - left + 1) / width, (bottom - top + 1) / height);
      const [automatic, explicit] = await Promise.all([
        render({ ...layoutCrop, ...cameraArgs }, { ...state, evidence }),
        render({ ...layoutCrop, ...cameraArgs }, { ...state, evidence: { ...evidence, candBox } }),
      ]);
      return { width, height, left, top, matches: automatic.image.data === explicit.image.data, crop: automatic.panel };
    }
    const projected = await checkProjectedCrop({ draftCamera: undefined }, measured, "east");
    const resized = await checkProjectedCrop({ asset: largerAsset, draftCamera: movedGround }, measured, "east");
    const clipped = await checkProjectedCrop({ macro: extended }, { ...measured, guideIds: ["clipped"] }, "clipped", camera);
    const manual = camera;
    const noGround = { ...camera, anchors: [{ anchorId: "threshold", reference: { x: .1, y: .3 }, world: p(9, 3, 4) }] };
    const [derived, reordered, layout, moved, unmarked] = await Promise.all([
      render({}, { lockedCamera: noGround }),
      render({}, { lockedCamera: noGround, macro: { ...macro, guides: [...macro.guides].reverse() } }),
      render({ stage: "G1" }),
      render({ stage: "G1", camera: manual }),
      render({ stage: "G1" }, { macro: { ...macro, guides: macro.guides.map(({ layoutFeature, ...guide }) => guide) } }),
    ]);
    const layoutPixels = await raster(layout.image);
    let columnPixels = 0;
    for (let index = 0; index < layoutPixels.pixels.length; index += 4) {
      const data = layoutPixels.pixels;
      if (data[index] > data[index + 1] * 1.25 && data[index + 1] > data[index + 2] * 1.15) columnPixels++;
    }
    const rejected = (fields, change) => render(fields, change).then(() => "unexpected success", error => error.message);
    return { panel: pair.panel, dimensions: [pair.image.width, pair.image.height], baseline: pair.baseline,
      photoTop: beforeCrop.sample(0, 40), photoMark: beforeCrop.sample(145, 135),
      blue: beforeCrop.sample(240 + 90, 120), red: beforeCrop.sample(240 + 150, 134),
      rightBelow: beforeCrop.sample(240 + 150, 135), excluded: onlyWest.sample(240 + 90, 120),
      historySame: pair.image.data === afterHistory.image.data, isolatedBaseline: isolated.baseline,
      cropPanel: crop.panel, cropBaseline: crop.baseline, bounds: [crop.image.width, crop.image.height],
      cropPhoto: cut.sample(3, 4), cropCandidate: cut.sample(14 + 8, 3), cropPadding: cut.sample(14 + 1, 3),
      paddedCrop: rightPadding.panel, paddedBaseline: rightPadding.baseline, paddedCandidate: paddedCut.sample(14 + 8, 57),
      groundFallback: derived.image.data === reordered.image.data && derived.baseline !== pair.baseline,
      draftVsPreview: moved.image.data !== layout.image.data, hadLayoutLines: layout.image.data !== unmarked.image.data && columnPixels > 0,
      projected, resized, clipped,
      rejected: await Promise.all([
        rejected({ camera: manual }),
        rejected({}, { lockedCamera: undefined }),
        rejected({ refId: "another-photo" }),
        rejected({}, { lockedReference: { ...lockedReference, sha256: "1".repeat(64) } }),
        rejected({}, { lockedReference: { ...lockedReference, crop: undefined } }),
        rejected({ stage: "G1", camera: { ...manual, aspect: 1 } }),
        rejected({ stage: "G1", camera: { ...manual, anchors: [manual.anchors[0], manual.anchors[0]] } }),
        rejected({ kind: "crop", checkId: "unknown" }, { evidence }),
        rejected({ kind: "crop", checkId: evidence.checkId }, { evidence: { ...evidence, candBox: { ...evidence.candBox, x: 1 } } }),
        rejected({ kind: "crop", checkId: evidence.checkId }, { evidence: { ...evidence, refBox: rectangle(0, 0, .01, .01) } }),
        rejected({ checkId: evidence.checkId }),
        rejected({ guideId: "outside-guide" }),
        rejected(layoutCrop, { evidence: { ...measured, guideIds: [] } }),
        rejected(layoutCrop, { evidence: { ...measured, guideIds: ["missing"] } }),
        rejected({ ...layoutCrop, guideId: "west" }, { evidence: measured }),
        rejected(layoutCrop, { macro: extended, evidence: { ...measured, guideIds: ["offscreen"] } }),
        rejected(layoutCrop, { macro: extended, evidence: { ...measured, guideIds: ["occluded"] } }),
        rejected({ ...layoutCrop, stage: "Check-2" }, { evidence: measured }),
        rejected({ stage: "G1", camera: { ...manual, fov: 53 } }, { calibratedCamera: manual }),
      ]),
    };
  });

  assert.deepEqual(result.panel, { width: 240, height: 200 });
  assert.deepEqual(result.dimensions, [480, 200]);
  assert.equal(result.baseline, 135);
  assert.equal(result.isolatedBaseline, result.baseline);
  assert.deepEqual(result.photoTop, [54, 187, 41, 255]);
  assert.deepEqual(result.photoMark, [255, 0, 221, 255]);
  assert.ok(result.blue[2] > result.blue[0] * 1.5 && result.red[0] > result.red[1] * 1.5, JSON.stringify(result));
  const empty = [239, 241, 244, 255];
  assert.deepEqual(result.rightBelow, empty);
  assert.deepEqual(result.excluded, empty);
  assert.ok(result.historySame && result.groundFallback && result.draftVsPreview && result.hadLayoutLines, JSON.stringify(result));
  assert.deepEqual(result.cropPanel, { width: 14, height: 7 });
  assert.deepEqual(result.bounds, [28, 7]);
  assert.equal(result.cropBaseline, 4);
  assert.deepEqual(result.cropPhoto, result.photoMark);
  assert.deepEqual(result.cropCandidate, result.red);
  assert.deepEqual(result.cropPadding, empty);
  assert.deepEqual(result.paddedCrop, { width: 14, height: 60 });
  assert.equal(result.paddedBaseline, 58);
  assert.deepEqual(result.paddedCandidate, result.red);
  assert.equal(result.projected.width, 240);
  assert.equal(result.resized.width, 2048);
  assert.ok(result.resized.height > Math.round(2048 * 160 / 240));
  assert.ok(result.projected.matches && result.resized.matches && result.clipped.matches, JSON.stringify(result));
  assert.ok(result.projected.crop.width < result.projected.width / 2);
  assert.notEqual(result.projected.left / result.projected.width, result.resized.left / result.resized.width);
  assert.equal(result.clipped.left, 0);
  const errors = [/locked camera/, /locked reference and camera/, /different reference/, /locked reference and camera/,
    /locked reference and camera/, /unknown field/, /duplicate identifier/, /requires paired evidence/, /positive area/,
    /outside the reference crop/, /only supported for a crop/, /Unknown workflow subtree/,
    /measured guide in the requested layout subtree/, /measured guide in the requested layout subtree/,
    /measured guide in the requested layout subtree/, /No measured G1 guides are visible/, /No measured G1 guides are visible/,
    /requires paired evidence/, /calibrated G0 pose/];
  result.rejected.forEach((message, index) => assert.match(message, errors[index]));
  console.log("Replication views passed for locked Check-2, G1 measured-guide projection, viewport clipping, and native-scale padded crop pixels.", result);
} finally {
  try { await browser?.close(); }
  finally { await server.close(); }
}
