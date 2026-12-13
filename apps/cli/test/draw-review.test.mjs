import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { SceneHistory } from "../../../packages/core/src/index.ts";
import { readResourceLayer, resolveResourceLayers } from "../../../packages/mod-resources/src/index.ts";
import { encodeProjectFile } from "../../../packages/project-file/src/index.ts";
import { listAgentMaterialBlocks, writableAgentCatalog } from "@voxel/workflow-kernel/agentMaterialsCatalog";
import { openBuild } from "../exports.mjs";
import { loadRecipe } from "../recipe.mjs";

const exec = promisify(execFile);
const { zipSync } = createRequire(new URL("../../../packages/mod-resources/package.json", import.meta.url))("fflate");
const cli = fileURLToPath(new URL("../voxel.mjs", import.meta.url));
const run = (...args) => exec(process.execPath, [cli, ...args]);
const room = { guideId: "room", name: "Room", kind: "room",
  boxes: [{ min: { x: 0, y: 1, z: 0 }, max: { x: 4, y: 3, z: 4 } }] };
const entry = { x: 2, y: 1, z: 4 };
const interior = { guides: [room], entry, clearances: [], mechanicalAxes: [], permits: [],
  portals: [{ portalId: "door", from: "room", to: "outside", position: entry, facing: "+z" }] };
const exteriorStage = code => ({ nodeId: "build.shell", jobs: [{ partId: "shell", code }] });
const roomStage = { nodeId: "build.interior", jobs: [{ partId: "table", guideId: "room", code: 'voxel.block(1,1,1,"oak_planks")' }] };

test("materials paginates the same writable and raw resources as Studio", async t => {
  const dir = await mkdtemp(join(tmpdir(), "voxel-materials-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const model = Buffer.from('{"variants":{"axis=x":{"model":"test:block/beam"}}}');
  const client = zipSync({ "assets/minecraft/blockstates/stone.json": model });
  const mod = zipSync({
    "assets/test/blockstates/beam.json": model,
    "assets/test/blockstates/panel.json": model,
    "assets/test/blockstates/display.json": Buffer.from("{}"),
  });
  const clientJar = join(dir, "client.jar"), modJar = join(dir, "test.jar");
  await writeFile(clientJar, client);
  await writeFile(modJar, mod);
  const raw = resolveResourceLayers(await Promise.all([readResourceLayer(client), readResourceLayer(mod)]));
  const studioPage = (view, args, catalog) => JSON.parse(JSON.stringify({ view, ...listAgentMaterialBlocks(args, catalog) }));
  const search = async (...flags) => JSON.parse((await run("materials", "--client-jar", clientJar, "--mods", modJar, ...flags)).stdout);
  for (const [view, catalog, total] of [["writable", writableAgentCatalog(raw), 2], ["resources", raw, 3]]) {
    let offset = 0;
    const blocks = [];
    do {
      const page = await search("--view", view, "--query", "test:", "--limit", "1", "--offset", String(offset));
      assert.deepEqual(page, studioPage(view, { query: "test:", limit: 1, offset }, catalog));
      assert.equal(page.total, total);
      blocks.push(...page.blocks);
      offset = page.nextOffset;
    } while (offset !== null);
    assert.equal(new Set(blocks.map(row => row.id)).size, total);
    assert.deepEqual(blocks.filter(row => row.writable).map(row => [row.id, row.states.axis]), [
      ["test:beam", ["x"]], ["test:panel", ["x"]],
    ]);
    assert.deepEqual(blocks.filter(row => !row.writable).map(row => [row.id, row.status]),
      view === "resources" ? [["test:display", "resource-only"]] : []);
  }
  const first = await search("--query", "minecraft:", "--until", "1.20.1");
  assert.deepEqual(first, studioPage("writable", { query: "minecraft:", until: "1.20.1", limit: 24 }, writableAgentCatalog(raw)));
  assert.equal(first.nextOffset, 24);
  const filtered = { category: "stone", tags: ["stone", "full"], tone: "#707070", since: "1.0", until: "1.20.1", limit: 24 };
  assert.deepEqual(await search("--category", "stone", "--tags", "stone,full", "--tone", filtered.tone, "--since", "1.0", "--until", "1.20.1"),
    studioPage("writable", filtered, writableAgentCatalog(raw)));
  for (const flags of [["--limit", "0"], ["--offset", "-1"], ["--view", "mixed"], ["--tone", "gray"]]) {
    await assert.rejects(search(...flags), { code: 1 });
  }
});

async function fixture(t, stages) {
  const dir = await mkdtemp(join(tmpdir(), "voxel-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "recipe.json");
  await writeFile(path, JSON.stringify({ template: "shell_then_interior", size: [5, 4, 5], interior, stages }));
  return { dir, path, out: join(dir, "draw") };
}

test("empty builds and shells with cleared ownership need review", async t => {
  for (const stages of [[exteriorStage("void 0")], [exteriorStage('voxel.block(1,1,1,"stone")'),
    exteriorStage("voxel.clearOwn(1,1,1)"), roomStage]]) {
    const { path, out } = await fixture(t, stages);
    await assert.rejects(run("build", path, "--render", "--out", out), { code: 1 });
    const [row] = JSON.parse(await readFile(join(out, "batch.json")));
    assert.equal(row.status, "needs_review");
    const directory = join(out, row.path);
    const { project, previous, scene } = await openBuild(directory);
    assert.equal(project.sourceRevision, stages.filter(stage => stage.nodeId === "build.shell").length);
    assert.equal(previous.nodeId, "review.shell");
    assert.match(previous.buildError, /non-air/);
    assert.equal(scene.shellLock, undefined);
    assert.deepEqual((await readdir(directory)).sort(), ["candidate.voxelproj", "report.json"]);
    await assert.rejects(run("inspect", directory), error => {
      assert.deepEqual(JSON.parse(error.stdout), { ...previous, source: "scene",
        assessment: { ...previous.assessment, source: "scene" } });
      return error.code === 1;
    });
  }
});

test("a hard review.shell finding retains the inspected shell and the queue continues through review.interior", async t => {
  const shell = exteriorStage('voxel.box(0,0,0,4,0,4,"stone"); if (voxel.random()<0.5) voxel.block(1,3,1,"glass");');
  shell.jobs.push({ partId: "cladding",
    code: 'voxel.scope("plot",{priority:1},()=>voxel.box(0,0,0,4,0,4,"bricks"));' });
  const { path, out } = await fixture(t, [shell, roomStage]);
  await assert.rejects(run("draw", path, "--seeds", "0,1", "--jobs", "1", "--out", out), { code: 1 });
  const rows = JSON.parse(await readFile(join(out, "batch.json")));
  assert.deepEqual(rows.map(row => [row.seed, row.status]), [[0, "needs_review"], [1, "passed"]]);
  const rejected = join(out, rows[0].path);
  const { project, previous, scene } = await openBuild(rejected);
  assert.equal(project.sourceRevision, 1);
  assert.equal(previous.nodeId, "review.shell");
  assert.ok(previous.issues.some(issue => issue.rule === "floating_clusters" && issue.severity === "error"));
  assert.equal(scene.shellLock, undefined);
  assert.equal(previous.candidateId, project.snapshot.entryMeta.at(-1).meta.marker);
  const bytes = await readFile(join(rejected, "candidate.voxelproj"));
  assert.equal(previous.projectFileHash, createHash("sha256").update(bytes).digest("hex"));
  const accepted = await openBuild(join(out, rows[1].path));
  assert.deepEqual(accepted.scene.shellLock.partIds, ["cladding", "shell"]);
  assert.equal(accepted.previous.nodeId, "review.interior");
});

test("an inspection exception in a seed worker still publishes the compiled candidate and evidence error", async t => {
  const { dir, path } = await fixture(t, [exteriorStage('voxel.block(0,0,0,"stone")'), roomStage]);
  const recipe = await loadRecipe([path], {});
  recipe.delivery = { kind: "walkable", entry: [0, 1, 0], targets: [{ id: "study", name: "Study", feet: [1, 1, 0] }] };
  const worker = new Worker(new URL("../seed-worker.mjs", import.meta.url), { workerData: {
    recipe, seed: 3, resources: { previews: {} }, directory: dir, render: true,
  } });
  const [summary] = await once(worker, "message");
  assert.equal(summary.status, "needs_review");
  assert.equal(summary.scene, undefined);
  const { previous, blocks } = await openBuild(dir);
  assert.equal(previous.nodeId, "review.shell");
  assert.equal(previous.coverage.complete, false);
  assert.match(previous.evidenceError, /get/);
  assert.deepEqual(previous.delivery, recipe.delivery);
  assert.equal(previous.verdict.walkStatus, "unknown");
  assert.ok(previous.verdict.reasons.includes("evidence_error"));
  assert.equal(blocks[0].state, "minecraft:stone");
});

test("a seed and a standalone project recompute targets, preserve their inputs and reject a modified package", async t => {
  const { dir, path, out } = await fixture(t, [exteriorStage('voxel.box(0,0,0,2,0,0,"stone")')]);
  const recipe = JSON.parse(await readFile(path));
  const delivery = { kind: "walkable", entry: [0, 1, 0], targets: [{ id: "study", name: "Study", feet: [1, 1, 0] }] };
  await writeFile(path, JSON.stringify({ ...recipe, delivery }));
  await run("build", path, "--out", out);
  const seed = join(out, "seed-0"), pkg = join(seed, "candidate.voxelproj"), reportPath = join(seed, "report.json");
  const saved = JSON.parse(await readFile(reportPath));
  const altered = { ...saved, assessment: { ...saved.assessment, reached: 0, targets: [] }, verdict: { eligible: false } };
  await writeFile(reportPath, JSON.stringify(altered));
  const recheck = JSON.parse((await run("inspect", seed)).stdout);
  assert.deepEqual(recheck.assessment, { ...saved.assessment, source: "scene" });
  assert.deepEqual(recheck.verdict, saved.verdict);
  assert.deepEqual(JSON.parse(await readFile(reportPath)), altered);

  const standalone = JSON.parse((await run("inspect", pkg)).stdout);
  assert.equal(standalone.projectFileHash, saved.projectFileHash);
  assert.equal(standalone.assessment.delivery, "structure");
  assert.equal(standalone.assessment.entry, undefined);
  assert.equal(standalone.assessment.total, 0);
  assert.equal(standalone.verdict.walkStatus, "unassessed");
  const file = join(dir, "targets.json");
  const targets = [{ id: "attic", name: "Attic", feet: [4, 1, 0] }];
  await writeFile(file, JSON.stringify({ entry: delivery.entry, targets }));
  for (const input of [seed, pkg]) await assert.rejects(run("inspect", input, "--targets", file), error => {
    const report = JSON.parse(error.stdout);
    assert.deepEqual(report.delivery, { kind: "walkable", entry: delivery.entry, targets });
    assert.equal(report.assessment.source, "scene");
    assert.equal(report.assessment.targets[0].status, "blocked");
    return error.code === 1;
  });
  const movedEntry = { ...delivery, entry: [4, 1, 0] };
  await writeFile(file, JSON.stringify(movedEntry));
  await assert.rejects(run("inspect", seed, "--targets", file), error => {
    const report = JSON.parse(error.stdout);
    assert.deepEqual(report.assessment.entry, movedEntry.entry);
    assert.deepEqual(report.delivery, movedEntry);
    assert.equal(report.verdict.walkStatus, "blocked");
    return error.code === 1;
  });
  await writeFile(file, JSON.stringify({ ...delivery, targets: [] }));
  await assert.rejects(run("inspect", seed, "--targets", file), /target/i);
  await writeFile(file, JSON.stringify({ kind: "structure" }));
  const structure = JSON.parse((await run("inspect", seed, "--targets", file)).stdout);
  assert.deepEqual(structure.delivery, { kind: "structure" });
  assert.equal(structure.verdict.walkStatus, "unassessed");
  const tampered = Buffer.from(await readFile(pkg));
  tampered[tampered.length >> 1] ^= 1;
  await writeFile(pkg, tampered);
  await assert.rejects(run("inspect", seed), /does not match.*SHA-256/);
});

test("a project without a workflow marker or seed report uses the saved cursor and current resources", async t => {
  const dir = await mkdtemp(join(tmpdir(), "voxel-import-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = join(dir, "candidate.voxelproj");
  const history = new SceneHistory([{ x: 0, y: 0, z: 0, state: "minecraft:stone" }]);
  history.apply([{ x: 1, y: 0, z: 0, state: "minecraft:stone" }]);
  history.undo();
  const bytes = encodeProjectFile({ sourceProjectId: "manual", sourceRevision: 12, title: "Manual scene",
    size: { width: 2, height: 3, length: 1 }, snapshot: history.exportSnapshot(), assets: [] });
  await writeFile(pkg, bytes);
  const direct = JSON.parse((await run("inspect", pkg)).stdout);
  assert.equal(direct.candidateId, direct.structureHash);
  assert.equal(direct.projectFileHash, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(direct.projectId, "manual");
  assert.equal(direct.revision, 12);
  assert.equal(direct.blockCount, 1);
  assert.equal(direct.assessment.source, "scene");
  assert.equal(direct.assessment.rules.circulation_reachability.status, "missing_input");
  assert.equal(direct.assessment.rules.stair_headroom.tested, 0);
  assert.equal(direct.verdict.walkStatus, "unassessed");
  assert.deepEqual(JSON.parse((await run("inspect", dir)).stdout), direct);
  const archive = join(dir, "resources.jar");
  await writeFile(archive, zipSync({ "assets/test/blockstates/cube.json": Buffer.from('{"variants":{"":{"model":"block/stone"}}}') }));
  const withResources = JSON.parse((await run("inspect", dir, "--mods", archive)).stdout);
  assert.notEqual(withResources.resourceFingerprint, direct.resourceFingerprint);
  assert.deepEqual(withResources.assessment, direct.assessment);
  assert.deepEqual(await readFile(pkg), Buffer.from(bytes));
  await assert.rejects(readFile(join(dir, "report.json")), { code: "ENOENT" });
});
