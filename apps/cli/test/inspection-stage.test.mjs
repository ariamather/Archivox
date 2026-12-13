import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createTemplateGraph } from "../../../packages/core/src/workflowTemplates.ts";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../voxel.mjs", import.meta.url));
const run = (...args) => exec(process.execPath, [cli, ...args]);
const read = async path => JSON.parse(await readFile(path, "utf8"));
const write = (path, value) => writeFile(path, JSON.stringify(value));
const findings = report => report.issues.map(({ rule, severity, repairNode }) => [rule, severity, repairNode]);

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "voxel-inspection-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "recipe.json");
  async function build(name, recipe) {
    const out = join(dir, name);
    await write(file, recipe);
    await run("build", file, "--out", out);
    return join(out, "seed-0");
  }
  return { dir, file, build };
}

const entry = { x: 2, y: 1, z: 4 };
const shell = { guideId: "hall", name: "Hall", kind: "shell", symmetryIntent: true,
  boxes: [{ min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 3, z: 4 } }] };
const room = { guideId: "room", kind: "room", name: "Room",
  boxes: [{ min: { x: 0, y: 1, z: 0 }, max: { x: 4, y: 3, z: 4 } }] };
const shellRecipe = { size: [5, 4, 5], macro: { front: "+z", storeys: [], guides: [shell] },
  inspection: { rules: { facade_symmetry: "warning" } },
  stages: [{ nodeId: "build.shell", jobs: [{ partId: "shell", guideId: "hall",
    code: 'voxel.scope("hall", {}, () => { voxel.box(0,0,0,4,0,4,"stone"); voxel.block(0,1,4,"andesite"); })' }] }] };

function assertGraphMembership(report, template) {
  const ids = new Set(createTemplateGraph(template).instances.map(({ id }) => id));
  for (const id of [report.stage.buildId, report.stage.reviewId, ...Object.values(report.stage.repair),
    ...report.issues.map(issue => issue.repairNode)]) {
    assert.ok(ids.has(id), `${id} belongs to ${template}`);
  }
}

test("imported_fitout CLI generation and directory inspection retain in-graph targets and policy", async t => {
  const { dir, build } = await fixture(t);
  const base = await build("base", { ...shellRecipe, template: "shell_then_interior" });
  const delivery = { kind: "walkable", entry: [2, 1, 4], targets: [{ id: "study", name: "Study", feet: [3, 1, 1] }] };
  const seed = await build("imported", { template: "imported_fitout", baseProject: "base/seed-0/candidate.voxelproj",
    interior: { guides: [room], entry, clearances: [], mechanicalAxes: [], permits: [],
      portals: [{ portalId: "door", from: "room", to: "outside", position: entry, facing: "+z" }] },
    delivery, inspection: shellRecipe.inspection,
    stages: [{ jobs: [{ guideId: "room", partId: "table", code: 'voxel.block(1,1,1,"oak_planks")' }] }] });
  const path = join(seed, "report.json");
  const generated = await read(path);
  const saved = join(dir, "rechecked.json");
  assert.equal((await run("inspect", seed, "--out", saved)).stdout, "");
  const rechecked = await read(saved);
  assert.deepEqual(generated.stage, { version: 1, template: "imported_fitout", buildId: "build.interior",
    phase: "interior", reviewId: "review.interior", repair: { build: "build.interior" } });
  assert.deepEqual(findings(generated), [["facade_symmetry", "warning", "build.interior"]]);
  assert.deepEqual(generated.assessment.targets.map(({ id, status }) => [id, status]), [["study", "reached"]]);
  assertGraphMembership(generated, "imported_fitout");
  assertGraphMembership(rechecked, "imported_fitout");
  assert.equal(generated.source, "candidate");
  assert.deepEqual(rechecked, { ...generated, source: "scene", assessment: { ...generated.assessment, source: "scene" } });
  await copyFile(saved, path);
  assert.deepEqual(JSON.parse((await run("inspect", seed)).stdout), rechecked);

  const { stage, ...withoutStage } = generated;
  await write(path, withoutStage);
  await assert.rejects(run("inspect", seed), /Ambiguous review stage review.interior.*recipe.template/);
  for (const corrupt of [null, { ...stage, version: 2 }, { ...stage, buildId: "build.shell" },
    { ...stage, reviewId: "review.shell" }, { ...stage, phase: "exterior" },
    { ...stage, repair: { ...stage.repair, exterior: "build.shell" } }]) {
    await write(path, { ...withoutStage, stage: corrupt });
    await assert.rejects(run("inspect", seed), /Invalid inspection stage context/);
  }
  await write(path, { ...withoutStage, stage: { ...stage, template: "shell_then_interior",
    repair: { ...stage.repair, exterior: "build.shell" } } });
  await assert.rejects(run("inspect", seed), /does not match the project's interior baseline/);
  await write(path, { ...withoutStage, nodeId: "review.shell", stage: { version: 1, template: "shell_then_interior",
    buildId: "build.shell", phase: "exterior", reviewId: "review.shell", repair: { build: "build.shell" } } });
  await assert.rejects(run("inspect", seed), /does not match the project's interior baseline/);

  const bare = JSON.parse((await run("inspect", join(base, "candidate.voxelproj"))).stdout);
  assert.equal(bare.stage.template, null);
  assert.equal(bare.stage.buildId, null);
  assert.equal(bare.stage.repair, null);
  assert.equal(bare.nodeId, "review.scene");
  assert.equal(bare.assessment.source, "scene");
  assert.equal(bare.verdict.walkStatus, "unassessed");
  assert.equal(bare.assessment.rules.facade_symmetry.status, "off");
});

test("bare project findings use default severity and omit workflow targets", async t => {
  const { build } = await fixture(t);
  const seed = await build("floating", { size: [5, 4, 5], inspection: { rules: { floating_clusters: "warning" } },
    stages: [{ jobs: [{ code: 'voxel.block(0,2,0,"stone")' }] }] });
  assert.deepEqual(findings(await read(join(seed, "report.json"))), [["floating_clusters", "warning", "build.whole"]]);
  await assert.rejects(run("inspect", join(seed, "candidate.voxelproj")), error => {
    assert.equal(error.code, 1);
    assert.deepEqual(findings(JSON.parse(error.stdout)), [["floating_clusters", "error", undefined]]);
    return true;
  });
});

test("shell inspection uses the stored template to distinguish identical stage IDs", async t => {
  const { dir, file, build } = await fixture(t);
  await write(file, shellRecipe);
  await assert.rejects(run("build", file, "--out", join(dir, "ambiguous")),
    /Unknown build stage build\.shell for template whole_build.*recipe\.template/);
  for (const template of ["shell_then_interior", "photo_replica"]) {
    const seed = await build(template, { ...shellRecipe, template });
    const path = join(seed, "report.json");
    const { stage, ...withoutStage } = await read(path);
    assert.deepEqual(stage, { version: 1, template, buildId: "build.shell", phase: "exterior",
      reviewId: "review.shell", repair: { build: "build.shell" } });
    const current = JSON.parse((await run("inspect", seed)).stdout);
    assert.deepEqual(findings(current), [["facade_symmetry", "warning", "build.shell"]]);
    assertGraphMembership(current, template);

    await write(path, { ...withoutStage, stage, issues: [{ rule: "facade_symmetry", repairNode: "unregistered" }] });
    assert.deepEqual(JSON.parse((await run("inspect", seed)).stdout), current);
    await write(path, withoutStage);
    await assert.rejects(run("inspect", seed), /Ambiguous review stage review\.shell.*recipe\.template/);
    await write(path, { ...withoutStage, nodeId: "review.unknown" });
    await assert.rejects(run("inspect", seed), /Unknown review stage/);
  }
});
