import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import { validateMacroSpatialSpec } from "../../packages/core/src/workflowPlanning.ts";
import { validateWorkflowSceneState } from "../../packages/core/src/workflowScene.ts";
import { compileWorkflowCandidate } from "../../packages/workflow-kernel/src/agentProgramsV2Compiler.ts";
import { inspectWorkflowCandidate } from "../../packages/workflow-kernel/src/workflowInspection.ts";
import { bindWorkflowPalette } from "../../packages/workflow-kernel/src/workflowPalette.ts";
import { inspectBuild } from "../../apps/cli/pipeline.mjs";
import { readProgramCapabilities, readProgramExample } from "../../apps/studio/src/agentProgramsExamples.ts";
import { decodeProgramUpload, ProgramUploads, uploadLimits } from "../../apps/studio/src/agentProgramsUpload.ts";

const point = (x, y, z) => ({ x, y, z });
const range = (min, max) => ({ min, max });
const scope = { size: { width: 48, height: 40, length: 48 }, projectBounds: range(point(0, 0, 0), point(47, 39, 47)),
  blocks: [], writeRange: null };
const run = (code, context = scope, options = {}) => compileWorkflowCandidate({
  code, scope: context, seed: 42, phase: "whole", engine: "scoped_v2", projectId: "fixture", baseMarker: "base",
  baseGeneration: 0, nodeId: "build.whole", partId: "build", guideId: "plot", ...options,
  scene: { guides: [{ guideId: "plot", name: "Plot", kind: "mass", boxes: [context.projectBounds] }], ownership: [] },
});
const baseId = "masonry:polished_slate";
const stepId = "masonry:slate_step";
const lightId = "secondpack:polished_slate";
const blockCatalog = {
  [baseId]: { nameEn: "Polished slate", states: { finish: ["smooth", "rough"] }, defaults: { finish: "smooth" },
    family: baseId, form: "block", tone: "#172333", tags: ["full"], materialClass: "stone" },
  [stepId]: { nameEn: "Slate step", states: { facing: ["east", "north", "south", "west"], half: ["bottom", "top"],
    shape: ["straight", "inner_left", "inner_right", "outer_left", "outer_right"] },
    defaults: { facing: "north", half: "bottom", shape: "straight" }, family: baseId, form: "stairs", tone: "#172333" },
  [lightId]: { nameEn: "Light slate", states: {}, family: lightId, form: "block", tone: "#e4e8eb", tags: ["full"], materialClass: "stone" },
};

test("scoped_v2 examples compile with their validated macro, guide and materials", async t => {
  for (const id of ["lantern_pavilion", "canton_tower_loft", "switchback_stair", "staggered_tower_windows",
    "mirrored_arcade_ring", "masonry_glyph", "hip_roof_skylight"]) {
    const { fixture, code, engine, seed } = readProgramExample(id);
    assert.equal(engine, "scoped_v2");
    const { size, materials, nodeId, partId, guideId } = fixture;
    const macro = validateMacroSpatialSpec(fixture.macro, size);
    const scene = validateWorkflowSceneState({ macro, guides: macro.guides, ownership: [] }, size);
    const palette = await bindWorkflowPalette({ roles: Object.keys(materials) }, materials);
    const context = { size, projectBounds: range(point(0, 0, 0), point(size.width - 1, size.height - 1, size.length - 1)),
      blocks: [], writeRange: null };
    const request = { code, engine, seed, scope: context, scene, palette, nodeId, partId, guideId,
      phase: "whole", projectId: id, baseMarker: "base", baseGeneration: 0 };
    const candidate = await compileWorkflowCandidate(request);
    assert.ok(candidate.changes.length > 0);
    assert.deepEqual(candidate.affectedPartIds, [partId]);
    assert.equal(candidate.ownership[0].guideId, guideId);
    if (id === "lantern_pavilion") {
      assert.deepEqual(new Set(candidate.changes.map(({ state }) => state)), new Set([
        "minecraft:stone_bricks", "minecraft:dark_oak_planks", "minecraft:lantern[hanging=false,waterlogged=false]",
      ]));
      const report = inspectWorkflowCandidate({ candidate, size, macro, palette, blocks: candidate.changes,
        nodeId: "review.structure", phase: "whole", repair: { build: nodeId } });
      assert.equal(report.assessment.rules.floating_clusters.status, "checked");
      assert.equal(report.counts.floating_clusters, 0);
    }
    if (id === "switchback_stair") {
      const { delivery } = fixture;
      assert.equal(delivery.kind, "walkable");
      const report = inspectBuild({ size }, candidate.changes, { ...scene, ownership: candidate.ownership }, candidate, { delivery, palette });
      const targets = report.assessment.targets.map(({ id, status }) => [id, status]);
      assert.deepEqual(targets, [["first_turn", "reached"], ["return_landing", "reached"], ["top_exit", "reached"]]);
      assert.deepEqual(report.verdict, { eligible: true, reasons: [], walkStatus: "passed" });
      assert.equal(report.coverage.complete, true);
      assert.equal(report.assessment.rules.stair_headroom.status, "checked");
      assert.ok(report.assessment.rules.stair_headroom.tested > 0);
      assert.equal(report.assessment.rules.floating_clusters.status, "checked");
      assert.equal(report.counts.stair_headroom, 0);
      assert.equal(report.counts.floating_clusters, 0);
      t.diagnostic(JSON.stringify({ id, candidateId: candidate.candidateId, blockCount: report.blockCount,
        targets, walkStatus: report.verdict.walkStatus, stairHeadroom: report.assessment.rules.stair_headroom,
        floatingClusters: report.counts.floating_clusters }));
    }
  }
});

test("published topics describe the complete guest API", async () => {
  const { topicIndex } = readProgramCapabilities();
  const documented = Object.keys(topicIndex).flatMap(topic => {
    const { api } = readProgramCapabilities({ topic }).topics[topic];
    return Object.keys(api).map(signature => signature.split("(")[0].slice("voxel.".length));
  }).sort();
  assert.equal(new Set(documented).size, documented.length);
  const template = readProgramCapabilities({ topic: "core" }).topics.core.api["voxel.template(x,y,z,{state,cells})"];
  assert.match(template, /one owned sub-voxel component within a Java 1\.20\.1 block/);
  assert.match(template, /Create \(create:copycat_panel or create:copycat_step\) or Copycats\+ \(copycats:copycat_byte\)/);
  assert.match(template, /material:\{material:'minecraft:oak_log\[axis=x\]'\}/);
  assert.match(template, /bottom_northwest:\{enabled:true,material:'minecraft:stone'\}.*at least one occupied byte slot/);
  const named = readProgramExample("standalone_plot");
  assert.equal(named.engine, "scoped_v2");
  assert.deepEqual((await run(named.code)).changes, [{ ...point(0, 0, 0), state: "minecraft:stone" }]);
  await run(`
    if (JSON.stringify(Object.keys(voxel).sort()) !== ${JSON.stringify(JSON.stringify(documented))}) {
      throw Error("Capability docs differ from the Guest API: " + Object.keys(voxel).sort().join(", "));
    }
  `);
});

test("guest noise preserves seeded 3D samples and interpolation independently of random", async () => {
  const code = `
    if (!Object.isFrozen(voxel.noise)) throw Error("Noise must be frozen");
    const near = (a,b) => Math.abs(a-b) < 1e-6;
    const a = voxel.noise(-2.5,0.125,3.5), b = voxel.noise(1.75,2.75,-0.5);
    if (voxel.noise(0.25) < 0 || voxel.noise(0.25) > 1) throw Error("Noise left the unit interval");
    if (a !== voxel.noise(-2.5,0.125,3.5) || voxel.noise(0.25) !== voxel.noise(0.25,0,0)) throw Error("Unstable defaults");
    if (!near(voxel.noise(-6-1e-5,2.5,3.5),voxel.noise(-6+1e-5,2.5,3.5))) throw Error("Noise has a grid seam");
    for (const coords of [[undefined],["1"],[NaN],[0,Infinity],[0,0,-Infinity]]) {
      let rejected = false;
      try { voxel.noise(...coords); } catch (error) { rejected = error instanceof RangeError; }
      if (!rejected) throw Error("Noise accepted invalid coordinates");
    }
    voxel.random();
    if (b !== voxel.noise(1.75,2.75,-0.5) || a !== voxel.noise(-2.5,0.125,3.5)) throw Error("Sample order changed noise");
    for (let i=0;i<8;i++) voxel.block(i,0,0,voxel.noise(i/2,-2.5,0.75)>0.5?"minecraft:stone":"minecraft:glass");
  `;
  const built = await run(code);
  assert.deepEqual(await run(code), built);
  assert.notDeepEqual((await run(code, scope, { seed: 101 })).changes, built.changes);
  assert.deepEqual((await run("voxel.block(0,0,0,voxel.random()<0.5?'minecraft:stone':'minecraft:glass')")).changes,
    (await run("voxel.noise(0); voxel.block(0,0,0,voxel.random()<0.5?'minecraft:stone':'minecraft:glass')")).changes);
  await run(`if (voxel.noise(-2.5,0.125,3.5) !== 0.4871033804695344 || voxel.noise(1.75,2.75,-0.5) !== 0.3575944736819565) {
    throw Error("The reference seed and samples changed");
  }`);
});

test("scoped_v2 validates qualified mod states and bound material forms", async () => {
  const materials = { "@wall": baseId, "@trim": lightId };
  const palette = await bindWorkflowPalette({ roles: Object.keys(materials) }, materials, blockCatalog);
  const context = { ...scope, blockCatalog };
  const candidate = await run(`
    if (voxel.palette["@wall"] !== "${baseId}[finish=smooth]") throw Error("Unexpected material binding");
    voxel.set(0,0,0,"@wall");
    if (voxel.get(0,0,0) !== "${baseId}[finish=smooth]") throw Error("Candidate lost the state default");
    voxel.set(1,0,0,voxel.state("${baseId}",{finish:"rough"}));
    voxel.set(2,0,0,"@trim");
    voxel.set(4,0,0,voxel.state("@wall.stairs",{facing:"east"}));
  `, context, { palette });
  assert.deepEqual(candidate.changes.map(({ state }) => state),
    [`${baseId}[finish=smooth]`, `${baseId}[finish=rough]`, lightId, `${stepId}[facing=east,half=bottom,shape=straight]`]);
  await assert.rejects(run(`voxel.set(0,0,0,"${baseId}")`), /active catalog/);
  await assert.rejects(run(`voxel.set(0,0,0,"polished_slate")`, context), /active catalog/);
  await assert.rejects(run(`voxel.set(0,0,0,"${baseId}[finish=unknown]")`, context), /Invalid block state property/);
  await assert.rejects(run(`voxel.state("${baseId}",{finish:"unknown"})`, context), /Invalid block state property finish=unknown/);
  await assert.rejects(run(`voxel.block(0,0,0,"@wall")`, context), /no writable binding/);
});

function gmv1Binary({ palette, parts, runs }) {
  const u16 = number => { const bytes = Buffer.alloc(2); bytes.writeUInt16LE(number); return bytes; };
  const table = items => [u16(items.length), ...items.flatMap(item => {
    const bytes = Buffer.from(item, "utf8");
    return [u16(bytes.length), bytes];
  })];
  const count = Buffer.alloc(4);
  count.writeUInt32LE(runs.length);
  return Buffer.concat([Buffer.from("GMV1"), ...table(palette), ...table(parts), count, ...runs.flat().map(u16)]);
}

test("GMV1 binary, JSON and gzip decode the same cells with later runs winning", async () => {
  const payload = { format: "gmv1", palette: ["stone_bricks", "glass"], parts: ["House/Wall", "House/窗"], runs: [[3,1,1,3,0,0], [4,1,1,1,1,1]] };
  const binary = gmv1Binary(payload);
  const merged = await decodeProgramUpload(gzipSync(binary).toString("base64"), scope, "merge");
  assert.deepEqual(await decodeProgramUpload(binary.toString("base64"), scope, "merge"), merged);
  assert.deepEqual(await decodeProgramUpload(Buffer.from(JSON.stringify(payload)).toString("base64"), scope, "merge"), merged);
  assert.deepEqual(await decodeProgramUpload(JSON.stringify(payload), scope, "merge"), merged);
  assert.deepEqual(merged.changes.map(({ state }) => state), ["minecraft:stone_bricks", "minecraft:glass", "minecraft:stone_bricks"]);
  assert.equal(merged.parts.find(part => part.name === "House/Wall").writes, 2);
  assert.equal(merged.parts.find(part => part.name === "House/窗").writes, 1);
  assert.equal(merged.cells, 3);
  await assert.rejects(decodeProgramUpload(Buffer.concat([binary, Buffer.of(0)]).toString("base64"), scope, "merge"), /trailing data/);
  await assert.rejects(decodeProgramUpload(JSON.stringify({ ...payload, palette: ["air","glass"] }), scope, "merge"), /Leave air out/);
  const locked = { ...scope, writeRange: range(point(3,1,1),point(5,1,1)), blocks: [{ ...point(2,1,1), state: "minecraft:stone" }] };
  await assert.rejects(decodeProgramUpload(JSON.stringify(payload), locked, "replace"), /outside the active write selection/);
  const replaced = await decodeProgramUpload(JSON.stringify(payload), { ...locked, writeRange: null }, "replace");
  assert.equal(replaced.cleared, true);
  assert.equal(replaced.changes.at(-1).state, "minecraft:air");
  const sparse = { ...scope, writeMask: new Set(["3,1,1", "5,1,1"]) };
  await assert.rejects(decodeProgramUpload(JSON.stringify(payload), sparse, "merge"), /\(4,1,1\).*active write selection/);
  const firstCell = JSON.stringify({ ...payload, runs: [[3,1,1,1,0,0]] });
  assert.equal((await decodeProgramUpload(firstCell, sparse, "merge")).cells, 1);
  await assert.rejects(decodeProgramUpload(firstCell, { ...sparse, blocks: locked.blocks }, "replace"), /\(2,1,1\).*active write selection/);
  await assert.rejects(decodeProgramUpload(firstCell, { ...scope, writeMask: new Set() }, "merge"), /active write selection/);
});

test("GMV1 accepts active qualified states and rejects missing packs, bad states and protected entities", async () => {
  const payload = { format: "gmv1", palette: [baseId, `${baseId}[finish=rough]`, lightId], parts: ["Slates"],
    runs: [[1,2,3,1,0,0], [2,2,3,1,1,0], [3,2,3,1,2,0]] };
  const data = gzipSync(gmv1Binary(payload)).toString("base64");
  const context = { ...scope, blockCatalog };
  const candidate = await decodeProgramUpload(data, context, "merge");
  assert.deepEqual(candidate.changes.map(({ state }) => state), [`${baseId}[finish=smooth]`, `${baseId}[finish=rough]`, lightId]);
  await assert.rejects(decodeProgramUpload(data, scope, "merge"), /active catalog/);
  await assert.rejects(decodeProgramUpload(JSON.stringify({ ...payload, palette: [`${baseId}[finish=invalid]`, lightId] }),
    context, "merge"), /Invalid block state property/);
  await assert.rejects(decodeProgramUpload(data, { ...context, blocks: [{ ...point(1,2,3), state: "minecraft:chest", entity: Uint8Array.of(5) }] },
    "merge"), /protected block entity/);
});

test("a missing stored mod default compares equal without rewriting or removing a legacy block entity", async () => {
  const context = { ...scope, blockCatalog, blocks: [{ ...point(1,2,3), state: baseId, entity: Uint8Array.of(5) }] };
  const data = JSON.stringify({ format: "gmv1", palette: [baseId], parts: ["Retain a block"], runs: [[1,2,3,1,0,0]] });
  assert.deepEqual((await decodeProgramUpload(data, context, "replace")).changes, []);
});

test("chunk retries, reordering, session isolation, conflict and expiry", () => {
  let now = 0;
  const buffer = new ProgramUploads(() => now);
  const put = (index, data) => buffer.put("owner", "project", { uploadId: "abc1", index, total: 2, data });
  assert.deepEqual(put(1, "BBB").missing, [0]);
  assert.equal(put(1, "BBB").received, 1);
  assert.throws(() => buffer.complete("another", "project", "abc1"), /Unknown/);
  assert.equal(put(0, "AAA").received, 2);
  const complete = buffer.complete("owner", "project", "abc1");
  assert.equal(complete.data, "AAABBB");
  assert.throws(() => put(1, "CCC"), /different content/);
  complete.release();
  assert.throws(() => put(1, "CCC"), /different content/);
  assert.equal(put(1, "BBB").received, 1);
  put(0, "AAA");
  assert.equal(buffer.complete("owner", "project", "abc1").data, "AAABBB");
  now += 31 * 60 * 1000;
  assert.throws(() => buffer.complete("owner", "project", "abc1"), /expired/);
});

test("an out-of-order upload retains a full 600,000-character chunk through decoding", async () => {
  const payload = JSON.stringify({ format: "gmv1", palette: ["minecraft:stone"], parts: ["Full chunk"], runs: [[1,2,3,2,0,0]] });
  const data = payload.padEnd(uploadLimits.chunkCharacters);
  const uploads = new ProgramUploads();
  const put = (index, text) => uploads.put("owner", "fixture", { uploadId: "full-chunk", index, total: 2, data: text });
  assert.equal(data.length, 600_000);
  assert.deepEqual(put(1, " ").missing, [0]);
  assert.deepEqual(put(0, data).missing, []);
  assert.throws(() => put(0, data + " "), /600000/);
  const completed = uploads.complete("owner", "fixture", "full-chunk");
  assert.equal(completed.data, data + " ");
  assert.equal((await decodeProgramUpload(completed.data, scope, "merge")).cells, 2);
});
