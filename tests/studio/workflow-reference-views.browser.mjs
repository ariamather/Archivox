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
  await page.route(base + "/reference-review-fixture.html", route => route.fulfill({
    contentType: "text/html", body: "<title>Reference review</title>",
  }));
  await page.goto(base + "/reference-review-fixture.html");
  const result = await page.evaluate(async () => {
    const { renderWorkflowReview } = await import("/src/workflowReviewRender.ts");
    const { renderWorkflowView } = await import("/src/workflowRender.ts");
    const { composeWorkflowPair, cropWorkflowPair, cropWorkflowImage } = await import("/src/workflowViewImages.ts");
    const p = (x, y, z) => ({ x, y, z });
    const box = (min, max) => ({ min, max });
    const guide = (guideId, kind, bounds, parentId) => ({ guideId, kind, name: guideId, boxes: [bounds], parentId });
    const cell = (x, y, z, state) => ({ x, y, z, state: "minecraft:" + state });
    const snapshot = canvas => ({ mimeType: "image/png", data: canvas.toDataURL("image/png").split(",")[1],
      width: canvas.width, height: canvas.height });
    const canvas = (width, height) => Object.assign(document.createElement("canvas"), { width, height });
    const source = canvas(240, 160);
    const ctx = source.getContext("2d");
    ctx.fillStyle = "#d8dddf";
    ctx.fillRect(0, 0, 240, 160);
    for (const [color, x, y, w, h] of [["#22ff22", 0, 0, 3, 3], ["#ff00e0", 237, 157, 3, 3], ["#ce1720", 20, 95, 25, 1]]) {
      ctx.fillStyle = color;
      ctx.fillRect(x, y, w, h);
    }
    const reference = snapshot(source);
    const camera = { eye: p(6, 4, -12), target: p(6, 4, 5), fov: 40, aspect: 1.5,
      groundAnchor: { world: p(6, 0, 4), reference: { x: 20 / 240, y: 95 / 160 } },
      anchors: [{ world: p(6, 4, 5), label: "Facade center", reference: { x: 0.5, y: 0.5 } }] };
    const envelope = guide("house", "mass", box(p(2, 0, 2), p(9, 7, 9)));
    const shell = guide("facade", "shell", box(p(2, 1, 4), p(9, 4, 9)), "house");
    const roof = { ...guide("roof", "roof", box(p(2, 5, 3), p(9, 7, 9)), "house"),
      roofProfile: { ridgeAxis: "z", style: "gable", eaveY: 5 } };
    const steps = guide("steps", "foundation", box(p(2, 0, 2), p(9, 0, 3)), "house");
    const tree = guide("tree", "shell", box(p(2, 0, 1), p(9, 6, 4)));
    const guides = [envelope, shell, roof, steps, tree];
    const layout = { guides: guides.slice(0, 4), front: "-z",
      roofRidges: [{ guideId: "roof", from: p(6, 7.5, 3), to: p(6, 7.5, 10) }],
      columnAxes: [{ guideId: "facade", from: p(3.5, 1, 3), to: p(3.5, 5, 3) },
        { guideId: "facade", from: p(8.5, 1, 3), to: p(8.5, 5, 3) }],
      stepEdges: [{ guideId: "steps", from: p(2, 1, 2), to: p(10, 1, 2) }] };
    const expected = [], occluders = [], spans = [];
    for (let y = 0; y < 5; y++) {
      spans.push({ start: p(3, y, 1), length: 6, state: "minecraft:gold_block", priority: 0, under: [] },
        { start: p(3, y, 4), length: 6, state: "minecraft:gold_block", priority: 0,
          under: [{ state: "minecraft:red_wool", partId: "wall", priority: 0 }] });
      for (let x = 3; x < 9; x++) {
        expected.push(cell(x, y, 4, "red_wool"));
        occluders.push(cell(x, y, 1, "gold_block"), cell(x, y, 4, "gold_block"));
      }
    }
    const resources = { size: { width: 12, height: 10, length: 14 }, previews: new Map() };
    const G1 = { kind: "G1", layout };
    const G2 = { kind: "G2", resources, subtreeGuideId: "house", scene: { guides, ownership: [] }, candidate: {
      ownership: [{ partId: "tree-part", guideId: "tree", spans }, { partId: "wall", guideId: "facade", spans: [] }],
    } };
    const calls = await Promise.all([
      renderWorkflowReview({ reference, camera, stage: G1 }),
      renderWorkflowReview({ reference, camera, stage: G2 }),
    ]);
    const [layoutReview, buildReview] = calls;
    const direct = await renderWorkflowView(buildReview.view, expected, resources, undefined, { dimensions: buildReview.frame, showGround: false });
    const full = await renderWorkflowView(buildReview.view, occluders, resources, undefined, { dimensions: buildReview.frame, showGround: false });

    async function raster(image) {
      const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64," + image.data)).blob());
      const surface = canvas(bitmap.width, bitmap.height), context = surface.getContext("2d");
      context.drawImage(bitmap, 0, 0);
      bitmap.close();
      return { width: surface.width, height: surface.height,
        point: (x, y) => [...context.getImageData(x, y, 1, 1).data],
        box: (x, y, width, height) => context.getImageData(x, y, width, height).data };
    }
    const pair = buildReview.pair;
    const pixels = await raster(pair.image);
    const model = await raster(layoutReview.candidate);
    const before = await raster(buildReview.candidate);
    const panelRight = pixels.box(pair.panel.width, pair.contentTop.candidate, before.width, before.height);
    const panelLeft = pixels.box(0, pair.contentTop.reference, reference.width, reference.height);
    const rawCandidate = before.box(0, 0, before.width, before.height);
    const rawPhoto = ctx.getImageData(0, 0, reference.width, reference.height).data;
    const sampleColors = new Set();
    const rawModel = model.box(0, 0, model.width, model.height);
    for (let index = 0; index < rawModel.length; index += 4) sampleColors.add(rawModel.slice(index, index + 3).join(","));
    const colors = [...sampleColors].map(rgb => rgb.split(",").map(Number));
    const featureColors = [[35, 85, 120], [114, 76, 34], [135, 47, 88]];
    const featureDistances = featureColors.map(([r, g, b]) => Math.min(...colors.map(([R, G, B]) => Math.hypot(r - R, g - G, b - B))));

    const one = { x: 21 / pair.panel.width, y: pair.baseline / pair.panel.height, width: 1 / pair.panel.width, height: 1 / pair.panel.height };
    const cuts = await cropWorkflowPair(pair, { refBox: one, candBox: { x: 0, y: 0, width: 1, height: 1 } });
    const refCut = await raster(cuts.reference);
    const altCamera = { ...camera, groundAnchor: undefined, fov: 52 };
    const cropBox = { x: 0.5, y: 0.5, width: 0.5, height: 0.5 };
    const [altered, cropped, topLeft] = await Promise.all([
      renderWorkflowReview({ reference, camera: altCamera, stage: G1 }),
      renderWorkflowReview({ reference, camera: altCamera, referenceCrop: cropBox, stage: G1 }),
      renderWorkflowReview({ reference, camera: altCamera, referenceCrop: { ...cropBox, x: 0, y: 0 }, stage: G1 }),
    ]);
    const altPhoto = canvas(240, 160);
    altPhoto.getContext("2d").fillRect(0, 0, 240, 160);
    const changedPhoto = await composeWorkflowPair({ reference: snapshot(altPhoto), candidate: buildReview.candidate });
    const originalPhoto = await composeWorkflowPair({ reference, candidate: buildReview.candidate });
    const swappedGround = await composeWorkflowPair({ reference, candidate: buildReview.candidate, ground: { reference: 0.8, candidate: 0.2 } });

    const rejected = fn => fn().then(() => "unexpected success", error => error.message);
    const noisy = canvas(1200, 1200);
    const noisyCtx = noisy.getContext("2d");
    const noise = noisyCtx.createImageData(noisy.width, noisy.height);
    let rng = 27;
    for (let index = 0; index < noise.data.length; index += 4) {
      rng = (Math.imul(1664525, rng) + 1013904223) >>> 0;
      noise.data.set([rng >>> 24, (rng >>> 16) & 255, (rng >>> 8) & 255, 255], index);
    }
    noisyCtx.putImageData(noise, 0, 0);
    return {
      frame: buildReview.frame, width: pixels.width, height: pixels.height, pairPanel: pair.panel, tops: pair.contentTop,
      baseline: pair.baseline, leftGround: pixels.point(20, pair.baseline), bottomRight: pixels.point(239, pair.contentTop.reference + 159),
      aboveGround: pixels.point(360, pair.baseline - 1), belowGround: pixels.point(360, pair.baseline),
      leftExact: panelLeft.every((value, index) => value === rawPhoto[index]),
      rightExact: panelRight.every((value, index) => value === rawCandidate[index]),
      actualSubtree: direct.data === buildReview.candidate.data && full.data !== buildReview.candidate.data,
      cameraShared: JSON.stringify(layoutReview.view) === JSON.stringify(buildReview.view),
      featureDistances, modelColors: sampleColors.size,
      anchors: buildReview.anchors, cutSize: [refCut.width, refCut.height], cutPixel: refCut.point(0, 0),
      cropCandidateMatchesPanel: cuts.candidate.width === pair.panel.width && cuts.candidate.height === pair.panel.height,
      freshCamera: altered.candidate.data !== layoutReview.candidate.data, freshCrop: cropped.pair.image.data !== topLeft.pair.image.data,
      smallerFrame: cropped.frame, freshReference: changedPhoto.image.data !== originalPhoto.image.data,
      swappedGround: swappedGround.contentTop,
      rejectedBox: await rejected(() => cropWorkflowPair(pair, { refBox: { ...one, x: 1 }, candBox: one })),
      rejectedSize: await rejected(() => composeWorkflowPair({ reference, candidate: { ...buildReview.candidate, width: 2049 } })),
      rejectedBytes: await rejected(() => cropWorkflowImage(snapshot(noisy), { x: 0, y: 0, width: 1, height: 1 })),
    };
  });
  assert.deepEqual(result.frame, { width: 240, height: 160 });
  assert.equal(result.width, 480);
  assert.equal(result.height, result.pairPanel.height);
  assert.equal(result.tops.candidate, 0);
  assert.ok(result.tops.reference > 0 && result.height === 160 + result.tops.reference);
  assert.deepEqual(result.leftGround, [206, 23, 32, 255]);
  assert.ok(result.aboveGround[0] > 1.5 * result.aboveGround[1]);
  assert.deepEqual(result.belowGround, [239, 241, 244, 255]);
  assert.deepEqual(result.bottomRight, [255, 0, 224, 255]);
  assert.ok(result.leftExact && result.rightExact, "Both source rasters retain every pixel at the common scale.");
  assert.ok(result.actualSubtree && result.cameraShared);
  assert.ok(result.featureDistances.every(distance => distance < 95), JSON.stringify(result));
  assert.ok(result.modelColors > 12);
  assert.equal(result.anchors[0].candidate.y, 80 / result.height);
  assert.deepEqual(result.cutSize, [1, 1]);
  assert.deepEqual(result.cutPixel, result.leftGround);
  assert.ok(result.cropCandidateMatchesPanel);
  assert.ok(result.freshCamera && result.freshReference && result.freshCrop);
  assert.deepEqual(result.smallerFrame, { width: 120, height: 80 });
  assert.deepEqual(result.swappedGround, { reference: 0, candidate: 96 });
  assert.match(result.rejectedBox, /positive area/);
  assert.match(result.rejectedSize, /dimensions exceed/);
  assert.match(result.rejectedBytes, /exceeds 3 MiB/);
  console.log("Reference views passed for genuine G1 guide geometry, buried-layer G2 voxels, frozen camera, exact panel pixels, baseline padding, crop and output limits.", result);
} finally {
  try { await browser?.close(); }
  finally { await server.close(); }
}
