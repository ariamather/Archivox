import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bindWorkflowPalette, workflowCatalogFingerprint } from "../../packages/workflow-kernel/src/workflowPalette.ts";
import { compileWorkflowCandidate } from "../../packages/workflow-kernel/src/agentProgramsV2Compiler.ts";
import { SceneHistory } from "../../packages/core/src/index.ts";

import { compileWorkflowBatch } from "../../apps/studio/src/workflowCandidateBatch.ts";
import { workflowNodeContract } from "../../apps/studio/src/workflowNodeContract.ts";
import { plannedWholeGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import { authoredShellGraph } from "./workflow-semantic-fixtures.mjs";
import { newWorkflowRun } from "../../apps/studio/src/workflowRunState.ts";
import { createTestSsr } from "../support/test-host.mjs";

test("free plot jobs use the full plot and the same exact local states as headless batches", async t => {
  const vite = await createTestSsr({ root: fileURLToPath(new URL("../../apps/studio/", import.meta.url)),
    configFile: false });
  t.after(() => vite.close());
  const { activePalette, executeConstruction, executeWorkflowNode, validateAuthoredInput } = await vite.ssrLoadModule("/src/workflowExecution.ts");
  const size = { width: 5, height: 4, length: 3 };
  const projectBounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 4, y: 3, z: 2 } };
  const blockCatalog = { "workshop:beam": { states: { axis: ["x", "z"] }, defaults: { axis: "x" } } };
  const context = { size, projectBounds, blockCatalog, projectId: "parcel", revision: 0, writeRange: null };
  const run = newWorkflowRun("parcel", "base", "standard", 1, { graph: plannedWholeGraph() }).run;
  const history = new SceneHistory();
  const step = (node, input, scope = context) => executeWorkflowNode({}, scope, history, run, node, input);
  const contract = node => workflowNodeContract(node, run, () => history.workflowState());
  const ground = { storeyId: "ground", floor: { min: projectBounds.min, max: { x: 3, y: 0, z: 1 } }, surfaceY: 1, nextFloorBottomY: 3 };
  const firstDraft = await step("plan.plot", { macro: { front: "-x", storeys: [ground] } });
  run.artifacts["plan.plot"] = firstDraft.artifact;
  const rerun = await step("plan.plot", {});
  assert.deepEqual(rerun.artifact.macro, firstDraft.artifact.macro);
  assert.equal(Object.hasOwn(rerun.artifact, "delivery"), false);
  const delivery = { kind: "walkable", entry: [0,1,0], targets: [{ id: "desk", name: "Desk", feet: [1,1,0] }] };
  const { artifact } = await step("plan.plot", { ...contract("plan.plot").exampleInput, delivery });
  assert.deepEqual(artifact.delivery, delivery);
  assert.deepEqual(artifact.macro.guides[0].boxes, [projectBounds]);
  assert.deepEqual(artifact.requiredBounds, size);
  await assert.rejects(step("plan.plot", {}, { ...context, writeMask: new Set(["0,0,0"]) }), /write mask/);
  await assert.rejects(step("plan.plot", { macro: { ...artifact.macro, guides: [{ ...artifact.macro.guides[0], guideId: "roof" }] } }), /macro.guides/);
  run.artifacts["plan.plot"] = artifact;
  run.nodes["plan.plot"].status = "succeeded";
  const scene = { guides: artifact.macro.guides, macro: artifact.macro, ownership: [] };
  const palette = await activePalette(run, context, "build.whole");
  assert.deepEqual(palette, { roles: [], catalogHash: await workflowCatalogFingerprint(blockCatalog) });
  assert.equal(run.artifacts["palette.roles"], undefined);
  await assert.rejects(activePalette(newWorkflowRun("parcel", "base", "standard", 1, { graph: authoredShellGraph({ roles: true }) }).run, context, "build.shell"), /palette first/);
  const plannedHistory = new SceneHistory([], [], scene);
  for (const [input, error] of [[{}, /Supply the module input/], [{ seed: 1 }, /Supply the module input/],
    [{ jobs: [{ partId: "roof" }] }, /input.jobs/]]) {
    await assert.rejects(validateAuthoredInput("build.whole", input, run, context, plannedHistory), error);
  }
  let calls = 0;
  const original = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  Object.defineProperty(globalThis, "Worker", { configurable: true, value: class {
    postMessage({ kind, request }) {
      calls++;
      assert.equal(kind, "compile");
      let diagnostics;
      void compileWorkflowCandidate(request, { onDiagnostics: value => { diagnostics = value; } })
        .then(candidate => this.onmessage?.({ data: { kind, candidate, diagnostics } }),
          error => this.onmessage?.({ data: { kind, error: error.message } }));
    }
    terminate() {}
  } });
  t.after(() => original ? Object.defineProperty(globalThis, "Worker", original) : delete globalThis.Worker);
  const build = jobs => executeConstruction("build.whole", { jobs }, run, context, scene, []);
  const [floor] = contract("build.whole").exampleInput.jobs;
  const roof = { partId: "roof", code: 'voxel.block(4,3,2,"workshop:beam[axis=z]")' };
  await assert.rejects(build([floor, { ...roof, guideId: "foreign" }]), /本阶段.*foreign/);
  await assert.rejects(build([floor, floor]), /重复/);
  assert.equal(calls, 0);
  await assert.rejects(build([roof, { ...roof, partId: "other", code: 'voxel.block(4,3,2,"glass")' }]), /Equal-priority/);
  await assert.rejects(executeConstruction("build.whole", { jobs: [roof] }, run, context, scene,
    [{ x: 4, y: 3, z: 2, state: "minecraft:stone" }]), /unowned block/);
  const candidate = await build([floor, roof]);
  const headless = await compileWorkflowBatch({ nodeId: "build.whole", phase: "whole", engine: "scoped_v2", seed: 0, projectId: run.projectId,
    baseMarker: run.baseMarker, baseGeneration: 0, scope: { ...context, blocks: [] }, scene, palette,
    jobs: [floor, roof].map(job => ({ ...job, guideId: "plot" })) }, undefined, compileWorkflowCandidate);
  assert.deepEqual(candidate.changes, headless.changes);
  assert.deepEqual(candidate.ownership, headless.ownership);
  assert.equal(candidate.changes[1].state, "workshop:beam[axis=z]");
  assert.equal(candidate.catalogHash, palette.catalogHash);
  const authored = { jobs: [roof] };
  const hostContext = Object.defineProperty({ ...context }, "projectScene", {
    enumerable: true, get() { throw new Error("A runner must not receive the writable host binding."); },
  });
  const prepared = await validateAuthoredInput("build.whole", authored, run, hostContext, plannedHistory);
  authored.jobs.length = 0;
  const draft = await executeWorkflowNode({}, context, plannedHistory, run, "build.whole", authored, undefined, prepared);
  assert.deepEqual(draft.artifact.candidate.affectedPartIds, ["roof"]);
  assert.deepEqual(plannedHistory.blocks(), []);
  assert.equal(run.artifacts["build.whole"], undefined);
  plannedHistory.apply([{ x: 0, y: 0, z: 0, state: "minecraft:stone" }]);
  await assert.rejects(executeWorkflowNode({}, context, plannedHistory, run, "build.whole", authored, undefined, prepared), /scene changed/);

  for (const [state, error] of [["workshop:beam[axis=y]", /axis/], ["workshop:missing", /Unknown Minecraft block/],
    ["@wall", /Material role @wall has no writable binding/]]) {
    await assert.rejects(build([{ partId: "roof", code: `voxel.block(4,3,2,"${state}")` }]), error);
  }
  run.artifacts["build.whole"] = { nodeId: "build.whole", candidate };
  run.nodes["build.whole"].stalePartIds = ["roof"];
  context.blockCatalog = {};
  const previousCalls = calls;
  await assert.rejects(build([roof]), /draft material catalog/);
  assert.equal(calls, previousCalls);
  delete run.nodes["build.whole"].stalePartIds;
  const rebuilt = await build([floor]);
  assert.equal(rebuilt.catalogHash, await workflowCatalogFingerprint(context.blockCatalog));
  assert.deepEqual(rebuilt.affectedPartIds, [floor.partId]);
});

test("a changed multipart orientation invalidates bound workflow materials", async () => {
  const id = "workshop:corner_table";
  const states = Object.fromEntries(["a", "b", "c", "d"].map(key => [key, ["false", "true"]]));
  const hash = rotationCycles => workflowCatalogFingerprint({ [id]: { states, status: "asset", rotationCycles } });
  assert.notEqual(await hash([["a", "b", "c", "d"]]), await hash([["a", "d", "c", "b"]]));
  assert.equal(await hash([]), await hash(undefined));
});

test("the bundled vanilla catalog keeps its persisted fingerprint", async () => {
  assert.equal(await workflowCatalogFingerprint(), "a997c5300f12ec3f46c4c5822412f25eec14778911ae67c3bc1b76bf4292d4bb");
});

test("effective full-block support changes QuickJS geometry and invalidates persisted palettes", async () => {
  const id = "workshop:beam";
  const beam = { states: { axis: ["x", "z"], waterlogged: ["false", "true"] },
    defaults: { axis: "x", waterlogged: "false" }, tags: ["full", "decorative"] };
  const peg = { states: {} };
  const full = { [id]: beam, "workshop:peg": peg };
  const reordered = { "workshop:peg": peg, [id]: { states: { waterlogged: beam.states.waterlogged, axis: beam.states.axis },
    defaults: { waterlogged: "false", axis: "x" }, tags: ["wood", "decorative", "full", "full"] } };
  const partial = { ...full, [id]: { ...beam, tags: [] } };
  const bind = catalog => bindWorkflowPalette({ roles: ["@beam"] }, { "@beam": id }, catalog);
  const persisted = JSON.parse(JSON.stringify(await bind(full)));
  const rebound = await bind(partial);
  assert.equal(persisted.catalogHash, await workflowCatalogFingerprint(reordered));
  assert.notEqual(persisted.catalogHash, rebound.catalogHash);
  assert.equal(rebound.catalogHash, await workflowCatalogFingerprint({ ...full, [id]: { ...beam, tags: undefined } }));
  assert.equal(rebound.catalogHash, await workflowCatalogFingerprint({ ...full, [id]: { ...beam, tags: ["decorative"] } }));

  const projectBounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } };
  const run = (blockCatalog, palette) => compileWorkflowCandidate({
    code: `voxel.block(0,0,0,"@beam");
      voxel.scatterOnSurfaces({min:{x:0,y:1,z:0},max:{x:0,y:1,z:0}},["torch"]);`,
    palette, seed: 1, engine: "scoped_v2", nodeId: "build.whole", phase: "whole", projectId: "beam", baseMarker: "base",
    baseGeneration: 0, partId: "beam", guideId: "plot",
    scene: { guides: [{ guideId: "plot", name: "Plot", kind: "mass", boxes: [projectBounds] }], ownership: [] },
    scope: { blockCatalog, blocks: [], writeRange: null, size: { width: 2, height: 2, length: 2 }, projectBounds },
  });
  const supported = await run(full, persisted);
  assert.deepEqual(supported.changes.map(({ y, state }) => [y, state]), [
    [0, "workshop:beam[axis=x,waterlogged=false]"], [1, "minecraft:torch"],
  ]);
  assert.deepEqual(await run(reordered, persisted), supported);
  assert.deepEqual((await run(partial, rebound)).changes, supported.changes.slice(0, 1));

  const mismatch = /workflow palette no longer matches the active block catalog/;
  await assert.rejects(run(partial, persisted), mismatch);
  // The old format gave full and partial versions of these same rows an identical hash.
  const legacy = { ...persisted, catalogHash: "a20367101c1bf778554cd105eff8d7ef033081becdd856da7b54454cecb90418" };
  await assert.rejects(run(full, legacy), mismatch);
  await assert.rejects(run(partial, legacy), mismatch);
});

test("mod family bindings resolve duplicate forms consistently across catalog reorder", async () => {
  const family = "workshop:stone";
  const stairs = { states: {}, family, form: "stairs" };
  const catalog = { [family]: { states: {}, family }, "workshop:old_stairs": stairs, "workshop:wide_stairs": stairs };
  const bind = local => bindWorkflowPalette({ roles: ["@body"] }, { "@body": family }, local);
  const palette = await bind(catalog);
  assert.equal(palette.roles[0].forms.stairs, "workshop:wide_stairs");
  assert.deepEqual(await bind(Object.fromEntries(Object.entries(catalog).reverse())), palette);
});

test("copycat byte bindings and writes require an occupied slot while legacy states remain readable", async () => {
  const id = "copycats:copycat_byte";
  const slots = ["top", "bottom"].flatMap(level => ["northwest", "northeast", "southwest", "southeast"].map(corner => level + "_" + corner));
  const defaults = Object.fromEntries(slots.map(slot => [slot, "false"]));
  defaults.waterlogged = "true";
  const catalog = { [id]: { defaults, tags: ["full"], states: Object.fromEntries(Object.keys(defaults).map(key => [key, ["false", "true"]])) } };
  catalog["fixture:octants"] = catalog[id];
  const plan = { roles: ["@detail"] };
  const bind = state => bindWorkflowPalette(plan, { "@detail": state }, catalog);
  const error = /copycats:copycat_byte needs at least one occupied slot/;
  const explicit = id + "[" + Object.entries(defaults).map(([key, value]) => key + "=" + value).join(",") + "]";
  for (const empty of [id, explicit]) await assert.rejects(bind(empty), error);
  const valid = await bind(id + "[top_southeast=true]");
  const legacy = { ...valid, roles: [{ ...valid.roles[0], state: id }] };
  const projectBounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 3, y: 3, z: 3 } };
  const run = (code, palette = legacy) => compileWorkflowCandidate({
    code, palette, seed: 1, engine: "scoped_v2", nodeId: "build.whole", phase: "exterior", projectId: "byte", baseMarker: "base",
    baseGeneration: 0, partId: "part", guideId: "part", allowOverwriteUnowned: true,
    scene: { guides: [{ guideId: "part", name: "Part", kind: "mass", boxes: [projectBounds] }], ownership: [] },
    scope: { blockCatalog: catalog, blocks: [{ x: 0, y: 0, z: 0, state: explicit }], writeRange: null,
      size: { width: 4, height: 4, length: 4 }, projectBounds },
  });
  for (const empty of [id, explicit, "@detail"]) {
    await assert.rejects(run(`voxel.block(1,0,0,"${empty}")`), error);
  }
  const candidate = await run(`
    const id = "${id}";
    const at = (x,y) => ({min:{x,y,z:0},max:{x,y,z:0}});
    const occupied = voxel.state(id, {top_southeast:true});
    voxel.block(1,0,0,occupied);
    const old = voxel.state(voxel.get(0,0,0), {});
    voxel.block(2,0,0,voxel.state(old,{top_southeast:true}));
    voxel.replaceWhere(at(0,0), [{from:id,to:id}]);
    voxel.scatterOnSurfaces(at(0,1), ["stone"], {onBlocks:[id]});
    voxel.replaceWhere(at(0,0), [{from:id,to:"bricks"}]);
  `);
  assert.deepEqual(candidate.changes.map(({ x, y, state }) => [x, y, state]), [
    [0, 0, "minecraft:bricks"], [1, 0, valid.roles[0].state], [2, 0, valid.roles[0].state], [0, 1, "minecraft:stone"],
  ]);
  const bound = await run('voxel.block(1,0,0,"@detail")', valid);
  assert.equal(bound.changes[0].state, valid.roles[0].state);
  await assert.rejects(run(`
    voxel.block(3,0,0,"fixture:octants");
    voxel.replaceWhere({min:{x:3,y:0,z:0},max:{x:3,y:0,z:0}}, [{from:"fixture:octants",to:"${id}[top_southeast=true]"}]);
  `), error);
});

test("workflow roles freeze writable full states, material forms and an order-independent local catalog hash", async () => {
  const shaft = { states: { axis: ["x", "y", "z"], waterlogged: ["false", "true"] }, defaults: { waterlogged: "false", axis: "y" } };
  const plan = { roles: ["@wall", "@shaft"] };
  const choices = { "@wall": "minecraft:oak_planks", "@shaft": "create:shaft[axis=x]" };
  const catalog = { "create:shaft": shaft };
  const palette = await bindWorkflowPalette(plan, choices, catalog);
  assert.match(palette.catalogHash, /^[a-f0-9]{64}$/);
  assert.equal(palette.roles[0].forms.stairs, "minecraft:oak_stairs");
  assert.equal(palette.roles[1].state, "create:shaft[axis=x,waterlogged=false]");
  assert.equal(palette.catalogHash, (await bindWorkflowPalette(plan, choices, { "create:shaft": { ...shaft,
    states: { waterlogged: ["false", "true"], axis: ["x", "y", "z"] } } })).catalogHash);
  await assert.rejects(bindWorkflowPalette(plan, choices, {}), /Unknown Minecraft block/);
  await assert.rejects(bindWorkflowPalette(plan, { "@shaft": "create:shaft" }, catalog), /@wall/);
  const changed = { "create:shaft": { ...shaft, defaults: { axis: "z", waterlogged: "false" } } };
  assert.notEqual(palette.catalogHash, (await bindWorkflowPalette(plan, choices, changed)).catalogHash);
});
