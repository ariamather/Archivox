// Exercise actual Studio Workers and WebGL without writing project data.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { rows } from "../../packages/mod-resources/src/create-registry-data.ts";
import { startTestVite, viteFsUrl } from "../support/test-host.mjs";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
let browser, server;
try {
  if (!process.env.STUDIO_URL) {
    server = await startTestVite({ root: fileURLToPath(new URL("../../apps/studio/", import.meta.url)) });
  }
  const base = process.env.STUDIO_URL ?? "http://127.0.0.1:" + server.httpServer.address().port;
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
  const page = await browser.newPage();
  const url = new URL("/__workflow-workshop__.html", base).href;
  await page.route(url, route => route.fulfill({ contentType: "text/html", body: "<title>Create workshop validation</title>" }));
  await page.goto(url);
  const workflowPalette = viteFsUrl(new URL("../../packages/workflow-kernel/src/workflowPalette.ts", import.meta.url));
  const workflowGeometry = viteFsUrl(new URL("../../packages/workflow-kernel/src/workflowGeometry.ts", import.meta.url));
  const packages = viteFsUrl(new URL("../../packages/", import.meta.url));
  const result = await page.evaluate(async ({ shaft, workflowPalette, workflowGeometry, packages }) => {
    const { clipBoundsFromBox, normalizeFilterSpec } = await import(packages + "core/src/index.ts");
    const { renderStateToken } = await import(packages + "workflow-kernel/src/buildInspection.ts");
    const { arrayPageScene } = await import("/src/projectSceneProjection.ts");
    const { compileWorkflowBatch, materializeWorkflowBlocks } = await import("/src/workflowCandidateBatch.ts");
    const { starterMaterials, starterSemanticPlan, starterMacro, starterInterior } = await import("/src/workflowStarter.ts");
    const { starterJobs, starterJobSource } = await import("/src/workflowStarterProgram.ts");
    const { bindWorkflowPalette } = await import(workflowPalette);
    const { inspectWorkflowCandidateInWorker } = await import("/src/workflowInspectionWorker.ts");
    const { WorkflowGeometry, WorkflowGeometryBudget } = await import(workflowGeometry);
    const { fits } = await import("/src/buildNavigation.ts");
    const { renderWorkflowView } = await import("/src/workflowRender.ts");
    const { BuildRenderer } = await import("/src/buildRenderer.ts");
    const size = { width: 22, height: 16, length: 20 };
    const p = (x, y, z) => ({ x, y, z });
    const key = ({ x, y, z }) => [x, y, z].join(",");
    const cell = (x, y, z, state) => ({ x, y, z, state: "minecraft:" + state });
    const blockCatalog = { "create:shaft": shaft };
    const palette = await bindWorkflowPalette(starterSemanticPlan("create_workshop"), starterMaterials, blockCatalog);
    const macro = starterMacro(size);
    let blocks = [], scene = { macro, guides: macro.guides, ownership: [] };
    const compile = (nodeId, jobs) => compileWorkflowBatch({
      nodeId, jobs, engine: "scoped_v2", phase: nodeId === "build.interior" ? "interior" : "exterior", projectId: "workshop", baseMarker: "shell",
      baseGeneration: 3, seed: 81, scope: { blocks, blockCatalog, size, projectBounds: { min: p(0, 0, 0), max: p(21, 15, 19) }, writeRange: null }, scene, palette
    });
    const starter = phase => starterJobs(phase, scene, palette).map(job => ({
      partId: job.partId, guideId: job.guideId, ...starterJobSource(job, scene)
    }));
    const apply = candidate => {
      blocks = materializeWorkflowBlocks(blocks, candidate.changes);
      scene = { ...scene, ownership: candidate.ownership };
    };
    const exterior = await compile("build.shell", starter("exterior"));
    apply(exterior);
    scene.shellLock = { baseMarker: "shell", partIds: exterior.ownership.map(record => record.partId) };
    const interior = starterInterior(scene, "create_workshop");
    scene = { ...scene, interior, guides: [...scene.guides, ...interior.guides] };
    const tested = await compile("build.interior", starter("interior"));
    const permit = interior.permits[0];
    const opening = permit.boxes[0].min;
    let rejected;
    try {
      const a = [opening.x, opening.y, opening.z].join(",");
      const b = [opening.x, opening.y + 1, opening.z].join(",");
      await compile("build.interior", [{ partId: "illegal", guideId: "stair", code: 'voxel.carve("attic-stairwell",' + a + ');voxel.carve("attic-stairwell",' + b + ')' }]);
    } catch (error) { rejected = error.message; }
    const room = interior.guides.find(guide => guide.guideId === "ground-room");
    const rotate = await compile("build.interior", [{
      partId: "rotated-drive", guideId: "drive",
      code: 'voxel.scope("drive",{rotate:1},()=>{ if(voxel.size.x!==1||voxel.size.z<=1)throw Error("rectangle");voxel.block(0,0,0,"@shaft"); })'
    }]);
    apply(tested);
    const { min, max } = room.boxes[0], roof = macro.guides.find(guide => guide.guideId === "roof").boxes[0];
    const chest = { ...cell(min.x + 1, min.y, max.z - 2, "chest"), entity: new Uint8Array([10, 0, 0, 0]) };
    const control = { ch: key(chest), wall: key(p(min.x - 1, min.y, min.z)), neighbor: key(p(min.x + 1, 5, max.z - 2)) };
    blocks = materializeWorkflowBlocks(blocks, [chest]);
    const before = new Map(blocks.map(block => [key(block), block]));
    const rerun = await compile("build.interior", [{
      partId: "ground-room", guideId: "ground-room", replacePart: true,
      code: 'voxel.scope("ground-room",()=>voxel.block(1,0,' + (max.z - 2 - min.z) + ',"oak_planks"))'
    }]);
    const after = new Map(materializeWorkflowBlocks(blocks, rerun.changes).map(block => [key(block), block]));
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const protectedCells = Object.values(control).map(k => !!before.get(k) && same(before.get(k), after.get(k)));
    const stair = interior.guides.find(guide => guide.kind === "stair").boxes[0].min;
    const ent = interior.entry;
    const cx = Math.floor((min.x + max.x) / 2), cz = Math.floor((min.z + max.z) / 2);
    const faults = [cell(0, 10, 0, "stone"), cell(ent.x, ent.y, ent.z - 1, "stone"), cell(ent.x, ent.y + 1, ent.z - 1, "stone"),
    cell(stair.x, stair.y + 2, stair.z + 1, "stone"), cell(cx, roof.min.y, cz, "air"), cell(min.x, 2, roof.max.z, "gold_block"),
    cell(cx, 1, cz, "red_bed[facing=east,part=foot]"), cell(cx + 1, 1, cz, "red_bed[facing=east,part=head]")];
    const faultBlocks = materializeWorkflowBlocks(blocks, faults);
    const inspectionMacro = { ...macro, bays: macro.bays?.map(bay => ({ ...bay, symmetryIntent: true })) };
    const inspect = () => inspectWorkflowCandidateInWorker({ candidate: tested, nodeId: "review.interior", phase: "interior", repair: { build: "build.interior", layout: "plan.rooms", exterior: "build.shell" }, size, blocks: faultBlocks, macro: inspectionMacro, interior, palette,
      inspection: { rules: { enclosure_seal: "error", facade_symmetry: "warning" }, doorSweep: "warning" } });
    const report = await inspect();
    const views = report.views.filter(view => view.kind === "interior" && view.guideId === room.guideId);
    const geometry = new WorkflowGeometry(size, faultBlocks, undefined, tested.ownership, new WorkflowGeometryBudget(100000));
    const cameras = views.map(view => {
      const feet = { ...view.eye, y: view.eye.y - 1.62 };
      const dir = p(view.target.x - view.eye.x, view.target.y - view.eye.y, view.target.z - view.eye.z);
      const ray = geometry.ray(view.eye, dir, Math.hypot(dir.x, dir.y, dir.z));
      return { eye: view.eye, fov: view.fov, clear: fits(feet, geometry.collision()), distance: ray.hit?.distance ?? null };
    });
    const makeCanvas = () => document.createElement("canvas");
    const live = new BuildRenderer(makeCanvas(), makeCanvas(), () => { }, () => { }, { width: 480, height: 360 });
    const images = [];
    let stable;
    try {
      const { query } = arrayPageScene(faultBlocks);
      const filter = normalizeFilterSpec({ cut: clipBoundsFromBox(room.boxes[0]) });
      live.setSceneQuery(query, renderStateToken(query, filter), { filter, size, refit: true });
      live.setSelected(chest);
      await live.texturesReady();
      const liveFrame = live.captureFrame();
      const signature = async () => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await (await live.snapshot()).arrayBuffer()))).join(",");
      const reference = await signature();
      for (const view of views) {
        const image = await renderWorkflowView(view, faultBlocks, { size, previews: new Map() });
        const response = await fetch("data:image/png;base64," + image.data);
        const bitmap = await createImageBitmap(await response.blob());
        const canvas = makeCanvas();
        canvas.width = canvas.height = 64;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(bitmap, 0, 0, 64, 64);
        const pixels = new Uint32Array(ctx.getImageData(0, 0, 64, 64).data.buffer);
        images.push({ width: bitmap.width, height: bitmap.height, colors: new Set(pixels).size, bytes: atob(image.data).length });
        bitmap.close();
      }
      stable = same(liveFrame, live.captureFrame()) && reference === await signature();
    } finally { live.dispose(); }
    return {
      shell: exterior.changes.length, interior: tested.changes.length, cuts: tested.changes.filter(block => block.state === "minecraft:air").length,
      rejected, rotated: rotate.changes[0]?.state, protectedCells, cameras, images, stable, coverage: report.coverage,
      faults: report.issues.map(({ rule, bounds, positions, severity }) => ({ rule, bounds, position: positions?.[0], severity }))
    };
  }, { shaft: rows["create:shaft"], workflowPalette, workflowGeometry, packages });
  assert.ok(result.shell > 600 && result.interior >= 20 && result.cuts >= 1);
  assert.match(result.rejected, /outside aperture attic-stairwell/);
  assert.equal(result.rotated, "create:shaft[axis=z,waterlogged=false]");
  assert.deepEqual(result.protectedCells, [true, true, true]);
  assert.equal(result.coverage.complete, true);
  for (const rule of ["floating_clusters", "door_clearance", "stair_headroom", "enclosure_seal", "facade_symmetry", "circulation_reachability"]) {
    assert.ok(result.faults.some(issue => issue.rule === rule && issue.bounds && issue.position), rule);
  }
  assert.ok(result.cameras.length > 0 && result.cameras.every(c => c.eye.y === 2.62 && c.fov === 75 && c.clear && (c.distance === null || c.distance > 1.5)));
  assert.ok(result.stable);
  assert.ok(result.images.length === result.cameras.length && result.images.every(image => image.width === 768 && image.height === 768 && image.colors > 10 && image.bytes > 1000));
  console.log(JSON.stringify(result));
} finally {
  try { await browser?.close(); }
  finally { await server?.close(); }
}
