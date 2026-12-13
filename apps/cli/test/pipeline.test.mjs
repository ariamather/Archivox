import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createWorkflowPlot } from "../../../packages/core/src/workflowPlanning.ts";
import { decodeBlueprint } from "../../../packages/schematic/src/index.ts";
import { compileNodeJob } from "../compiler.mjs";
import { openBuild } from "../exports.mjs";
import { loadRecipe, readSeeds } from "../recipe.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../voxel.mjs", import.meta.url));
const run = (...args) => exec(process.execPath, [cli, ...args]);
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), "voxel-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("free draw layers stages, queues seeds, reopens ownership and exports all interchange formats", async t => {
  const dir = await temp(t);
  const a = join(dir, "base.js"), b = join(dir, "change.js"), out = join(dir, "draw");
  await writeFile(a, 'voxel.box(0,0,0,3,0,1,"stone");');
  await writeFile(b, 'if(voxel.get(1,0,0)!=="minecraft:stone") throw Error("prior stage missing"); voxel.block(1,0,0,"glass");');
  await run("draw", a, b, "--size", "8x4x8", "--seeds", "0..1", "--out", out, "--jobs", "2");
  const batch = JSON.parse(await readFile(join(out, "batch.json")));
  assert.deepEqual(batch.map(r => [r.seed, r.status, r.blockCount]), [[0, "passed", 8], [1, "passed", 8]]);
  const seed = join(out, "seed-0");
  const { project, previous, scene, blocks } = await openBuild(seed);
  assert.equal(project.sourceRevision, 2);
  assert.deepEqual(previous.stage, { version: 1, template: "whole_build", buildId: "build.whole",
    phase: "whole", reviewId: "review.finish", repair: { build: "build.whole" } });
  assert.equal(scene.ownership.length, 1);
  assert.equal(blocks.find(b => b.x === 1 && b.z === 0).state, "minecraft:glass");
  assert.deepEqual(JSON.parse((await run("inspect", seed)).stdout), { ...previous, source: "scene",
    assessment: { ...previous.assessment, source: "scene" } });
  for (const format of ["schem", "nbt", "litematic", "voxelproj"]) {
    const path = join(dir, "output." + format);
    await run("export", format, seed, "--out", path);
    const decoded = format === "voxelproj" ? await openBuild(path) : await decodeBlueprint(format, await readFile(path));
    assert.deepEqual([...decoded.blocks].sort((a, b) => a.x - b.x || a.z - b.z), blocks.sort((a, b) => a.x - b.x || a.z - b.z));
  }
  const world = join(dir, "Flat");
  await run("export", "flat-world", seed, join(out, "seed-1"), "--out", world);
  assert.ok((await readFile(join(world, "level.dat"))).length > 0);
  const entries = JSON.parse(await readFile(join(world, "index.json"))).stamps;
  assert.deepEqual(entries.map(entry => entry.id), ["1. Voxel draw 0", "2. Voxel draw 1"]);
  assert.deepEqual(entries.map(entry => entry.bounds.min.y), [64, 64]);
  const zip = join(dir, "gallery.zip");
  await run("export", "flat-world", seed, "--preset", "raised63", "--out", zip);
  assert.equal((await readFile(zip)).readUInt32LE(0), 0x04034b50);
  await assert.rejects(run("export", "flat-world", seed, "--out", zip), /EEXIST/);
});

test("authored shell and interior stages bind the accepted shell, palette and interior ownership", async t => {
  const dir = await temp(t), path = join(dir, "recipe.json"), out = join(dir, "build");
  const entry = { x: 2, y: 1, z: 4 };
  const room = { guideId: "room", kind: "room", name: "Room", boxes: [
    { min: { x: 0, y: 1, z: 0 }, max: { x: 4, y: 3, z: 4 } },
  ] };
  const interior = { guides: [room], entry, clearances: [], mechanicalAxes: [], permits: [],
    portals: [{ portalId: "door", from: "room", to: "outside", position: entry, facing: "+z" }] };
  const recipe = { template: "shell_then_interior", size: [5, 4, 5], materials: { "@masonry": "stone_bricks" }, interior, stages: [
    { nodeId: "build.shell", jobs: [{ partId: "floor", code: 'voxel.box(0,0,0,4,0,4,"@masonry")' }] },
    { nodeId: "build.interior", jobs: [{ partId: "table", guideId: "room", code: 'voxel.block(1,1,1,"oak_planks")' }] },
  ] };
  await writeFile(path, JSON.stringify(recipe));
  await run("build", path, "--out", out, "--seed", "42");
  const { blocks, scene, previous } = await openBuild(join(out, "seed-42"));
  assert.deepEqual(scene.shellLock.partIds, ["floor"]);
  assert.equal(scene.shellLock.baseMarker, scene.interior.baseMarker);
  assert.deepEqual(scene.ownership.map(p => p.partId).sort(), ["floor", "table"]);
  assert.equal(previous.nodeId, "review.interior");
  assert.deepEqual(previous.stage.repair, { build: "build.interior", exterior: "build.shell" });
  assert.equal(blocks.find(block => block.y === 0).state, "minecraft:stone_bricks");
  const standalone = JSON.parse((await run("inspect", join(out, "seed-42", "candidate.voxelproj"))).stdout);
  assert.equal(standalone.verdict.eligible, true);
  assert.equal(standalone.verdict.walkStatus, "unassessed");
  assert.deepEqual(standalone.assessment.targets, []);

  const implicitShell = join(dir, "implicit-shell");
  await writeFile(path, JSON.stringify({ ...recipe, stages: [
    { jobs: recipe.stages[0].jobs }, { nodeId: "build.interior", jobs: recipe.stages[1].jobs },
  ] }));
  await run("build", path, "--out", implicitShell, "--seed", "42");
  const expected = { blocks, scene, previous };
  const actual = await openBuild(join(implicitShell, "seed-42"));
  assert.deepEqual(actual.blocks, expected.blocks);
  const ownedSpans = scene => scene.ownership.map(({ partId, guideId, spans }) => ({ partId, guideId, spans }));
  assert.deepEqual(ownedSpans(actual.scene), ownedSpans(expected.scene));
  assert.equal(actual.scene.shellLock.baseMarker, expected.scene.shellLock.baseMarker);
  assert.equal(actual.scene.interior.baseMarker, actual.scene.shellLock.baseMarker);
  assert.deepEqual(actual.previous.verdict, expected.previous.verdict);
  assert.equal(actual.previous.nodeId, "review.interior");
  const rechecked = JSON.parse((await run("inspect", join(implicitShell, "seed-42"))).stdout);
  assert.equal(rechecked.nodeId, "review.interior");
  assert.deepEqual(rechecked.verdict, expected.previous.verdict);
});

test("recipe plot shorthand matches the semantic plot and authored guides keep their origin", async t => {
  const dir = await temp(t), path = join(dir, "recipe.json");
  const size = { width: 8, height: 5, length: 7 };
  const storeys = [{ storeyId: "ground", floor: { min: { x: 2, y: 0, z: 2 }, max: { x: 5, y: 0, z: 5 } },
    surfaceY: 1, nextFloorBottomY: 4 }];
  const stage = { jobs: [{ partId: "floor", code: 'voxel.block(0,0,0,"stone")' }] };
  for (const macro of [undefined, { front: "-x", storeys }]) {
    await writeFile(path, JSON.stringify({ size, macro, stages: [stage] }));
    const recipe = await loadRecipe([path], {});
    assert.deepEqual(recipe.macro, createWorkflowPlot(size, macro));
    assert.equal(recipe.stages[0].jobs[0].guideId, "plot");
  }
  const macro = { front: "-x", storeys: [], guides: [{ guideId: "annex", kind: "mass", name: "East annex",
    boxes: [{ min: { x: 3, y: 0, z: 2 }, max: { x: 7, y: 4, z: 6 } }] }] };
  const annex = { partId: "floor", guideId: "annex", code: 'voxel.scope("annex",{},()=>voxel.block(0,0,0,"stone"))' };
  await writeFile(path, JSON.stringify({ size, macro, stages: [{ jobs: [annex] }] }));
  const out = join(dir, "annex");
  await run("build", path, "--out", out);
  const { scene, blocks } = await openBuild(join(out, "seed-0"));
  assert.equal(scene.macro.guides[0].guideId, "annex");
  assert.deepEqual(blocks, [{ x: 3, y: 0, z: 2, state: "minecraft:stone" }]);
});

test("draw records inspection coordinates and skips requested rendering for a rejected seed", async t => {
  const dir = await temp(t), recipe = join(dir, "recipe.json"), out = join(dir, "rejected");
  await writeFile(recipe, JSON.stringify({ size: [8, 8, 8], stages: [{ jobs: [{ code: 'voxel.block(3,5,3,"glass")' }] }] }));
  await assert.rejects(run("draw", recipe, "--out", out, "--render"), error => error.code === 1);
  const [row] = JSON.parse(await readFile(join(out, "batch.json")));
  assert.equal(row.status, "needs_review");
  const report = JSON.parse(await readFile(join(out, "seed-0", "report.json")));
  assert.ok(report.issues.some(i => i.severity === "error" && i.bounds.min.x === 3));
  await assert.rejects(readFile(join(out, "seed-0", "views")), { code: "ENOENT" });
});

test("seed ranges and hard Node worker deadline are bounded", async () => {
  assert.deepEqual(readSeeds("2..4,3,9"), [2, 3, 4, 9]);
  for (const input of ["", "-1", "9..2", "0..4294967295", "1..2..3"]) assert.throws(() => readSeeds(input));
  await assert.rejects(compileNodeJob({}, undefined, 1), /timed out/);
});

test("recipe flags reject string booleans and unknown inspection levels", async t => {
  const path = join(await temp(t), "recipe.json");
  const job = { code: 'voxel.block(0,0,0,"stone")' };
  for (const options of [{ stages: [{ jobs: [{ ...job, replacePart: "false" }] }] },
    { autoConnect: "false" }, { inspection: { rules: { floating_clusters: "ignore" } } }]) {
    await writeFile(path, JSON.stringify({ size: [4, 4, 4], stages: [{ jobs: [job] }], ...options }));
    await assert.rejects(loadRecipe([path], {}));
  }
});

test("NBT and flat world apply Java 1.20.1 target domains, and reports bind to their project", async t => {
  const dir = await temp(t), source = join(dir, "stage.js"), out = join(dir, "batch");
  await writeFile(source, 'voxel.block(0,0,0,"barrier"); voxel.block(1,0,0,"dragon_head");');
  await run("draw", source, "--size", "4x4x4", "--seeds", "2,3", "--out", out);
  const a = join(out, "seed-2"), b = join(out, "seed-3");
  const file = join(dir, "converted.nbt");
  await run("export", "nbt", a, "--out", file);
  const { blocks } = await decodeBlueprint("nbt", await readFile(file));
  assert.ok(blocks.some(b => b.state === "minecraft:barrier"));
  assert.ok(blocks.some(b => b.state.startsWith("minecraft:dragon_head") && !b.state.includes("powered=")));
  await run("export", "flat-world", a, "--out", join(dir, "world"));
  const report = JSON.parse(await readFile(join(a, "report.json")));
  const standalone = JSON.parse((await run("inspect", join(a, "candidate.voxelproj"))).stdout);
  assert.equal(standalone.candidateId, report.candidateId);
  await writeFile(join(a, "report.json"), JSON.stringify({ ...report, candidateId: "different-marker" }));
  await assert.rejects(run("inspect", a), /does not match/);
  await writeFile(join(a, "report.json"), await readFile(join(b, "report.json")));
  await assert.rejects(run("inspect", a), /does not match/);
});
