import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import test from "node:test";
import { SceneHistory, validateWorkflowSceneState } from "../../packages/core/src/index.ts";
import { indexReplicationCandidate } from "../../packages/core/src/workflowReplicationGeometry.ts";
import { readVerifiedBlockResources } from "../../packages/mod-resources/src/index.ts";
import { rows as createRegistry } from "../../packages/mod-resources/src/create-registry-data.ts";
import { writableAgentCatalog } from "../../packages/workflow-kernel/src/agentMaterialsCatalog.ts";
import { workflowShape } from "../../packages/workflow-kernel/src/workflowGeometryShapes.ts";
import { readTemplateBlock } from "../../packages/mod-resources/src/block-templates.ts";
import { templateProfile } from "../../packages/mod-resources/src/template-profiles.ts";
import { createSchematic } from "../../packages/schematic/src/index.ts";
import { readBlockEntity } from "../../packages/schematic/src/block-entity.ts";
import { decodeBlueprint, encodeBlueprint } from "../../packages/schematic/src/exchange.ts";
import { compileWorkflowCandidate } from "../../packages/workflow-kernel/src/agentProgramsV2Compiler.ts";
import { compileWorkflowBatch, foldDraft, materializeWorkflowBlocks } from "../../apps/studio/src/workflowCandidateBatch.ts";
import { verifyTemplateEntityChanges } from "../../packages/workflow-kernel/src/workflowTemplateEntities.ts";

const panel = "create:copycat_panel", step = "create:copycat_step", byte = "copycats:copycat_byte";
const blockCatalog = Object.fromEntries([panel, step, byte].map(id => {
  const profile = templateProfile(id);
  const states = { ...profile.properties };
  for (const { key, position } of profile.slots) if (position) states[key] = ["false", "true"];
  return [id, { states, defaults: Object.fromEntries(Object.entries(states).map(([key, domain]) => [key, domain[0]])) }];
}));
const size = { width: 6, height: 4, length: 6 };
const bounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 5, y: 3, z: 5 } };
const guide = { guideId: "facade", kind: "mass", name: "Facade", boxes: [bounds] };
const request = { projectId: "test", nodeId: "build.shell", phase: "exterior", engine: "scoped_v2", baseGeneration: 1, baseMarker: "base", seed: 1,
  partId: "trim", guideId: guide.guideId, scope: { blocks: [], size, projectBounds: bounds, writeRange: null, blockCatalog },
  scene: { ownership: [], guides: [guide], macro: { guides: [guide] } } };
const run = (code, input = request) => compileWorkflowCandidate({ ...input, code });
const evolve = (input, candidate) => ({ ...input,
  scope: { ...input.scope, blocks: materializeWorkflowBlocks(input.scope.blocks, candidate.changes) },
  scene: { ...input.scene, ownership: candidate.ownership } });
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const single = (id, material) => ({ state: id, cells: { material: { material } } });
const octants = material => ({ state: byte, cells: { bottom_northwest: { enabled: true, material },
  top_southeast: { enabled: true, material: "minecraft:oak_log[axis=x]" } } });
const place = (x, spec) => 'voxel.template(' + x + ',0,0,' + JSON.stringify(spec) + ');';
const view = async block => (await readTemplateBlock(block)).cells.filter(c => c.enabled).map(c => [c.key, c.material]);
const transformed = (origin, options, body) => `voxel.transformed(${JSON.stringify(origin)},${JSON.stringify(options)},()=>{${body}});`;
const zero = { x: 0, y: 0, z: 0 };
const mirrored = body => transformed(zero, { mirrorX: true }, body);

const symmetryFixtures = [
  { state: panel + "[facing=east]", cells: { material: {
    material: "minecraft:oak_stairs[facing=east,half=bottom,shape=inner_left,waterlogged=false]", itemId: "minecraft:stick",
  } } },
  { state: step + "[facing=north,half=top]", cells: { material: { itemId: "minecraft:air" } } },
  { state: byte + "[top_northeast=true,top_southwest=true]", cells: {
    bottom_northwest: { enabled: true, material: "minecraft:oak_sign[rotation=1,waterlogged=false]", itemId: "minecraft:oak_sign" },
    top_northeast: { material: "minecraft:birch_log[axis=x]", itemId: "minecraft:oak_log" },
    top_southwest: { enabled: false },
  } },
];
const symmetryRecipe = symmetryFixtures.map((spec, y) => `voxel.template(0,${y},0,${JSON.stringify(spec)});`).join("");

function expectGuestShell(x, y, z, expected) {
  return `if (${JSON.stringify(expected)}.some(part=>!voxel.get(${x},${y},${z}).includes(part))) throw Error("template shell mismatch");`;
}

test("all eight composed cardinal symmetries agree in local reads, world reads and final NBT", async () => {
  const origin = { x: 2.25, y: .25, z: 2.25 };
  const localReads = expectGuestShell(0, 0, 0, ["facing=east"]) + expectGuestShell(0, 1, 0, ["facing=north", "half=top"]) +
    expectGuestShell(0, 2, 0, ["bottom_northwest=true", "top_northeast=true", "top_southwest=false"]);
  const north = ["north", "east", "south", "west"];
  const northwest = ["northwest", "northeast", "southeast", "southwest"];
  for (const mirrorX of [false, true]) {
    for (let turn = 0; turn < 4; turn++) {
      const panelFacing = north[(turn + (mirrorX ? 3 : 1)) % 4];
      const bottom = "bottom_" + northwest[(turn + Number(mirrorX)) % 4];
      const top = "top_" + northwest[(turn + Number(!mirrorX)) % 4];
      const disabled = "top_" + northwest[(turn + (mirrorX ? 2 : 3)) % 4];
      const worldReads = expectGuestShell(2, 0, 2, [`facing=${panelFacing}`]) +
        expectGuestShell(2, 1, 2, [`facing=${north[turn]}`, "half=top"]) +
        expectGuestShell(2, 2, 2, [`${bottom}=true`, `${top}=true`, `${disabled}=false`]);
      const code = transformed(origin, { yaw: 90 * turn, mirrorX }, symmetryRecipe + localReads) + worldReads;
      const candidate = await run(code);
      const changes = candidate.changes.toSorted((a, b) => a.y - b.y);
      assert.deepEqual(changes.map(({ x, y, z }) => [x, y, z]), [[2, 0, 2], [2, 1, 2], [2, 2, 2]]);
      const [panelNbt, stepNbt, byteNbt] = await Promise.all(changes.map(({ entity }) => readBlockEntity(entity)));
      assert.deepEqual(panelNbt.Data.Material, { Name: "minecraft:oak_stairs", Properties: {
        facing: panelFacing, half: "bottom", shape: mirrorX ? "inner_right" : "inner_left", waterlogged: "false",
      } });
      assert.equal(panelNbt.Data.Item.id, "minecraft:stick");
      assert.deepEqual(stepNbt.Data.Material, { Name: "create:copycat_base" });
      assert.equal(stepNbt.Data.Item.id, "minecraft:air");
      const slots = byteNbt.Data.material_data;
      assert.deepEqual(Object.keys(slots).sort(), [bottom, top]);
      assert.deepEqual(slots[bottom].material, { Name: "minecraft:oak_sign", Properties: {
        rotation: String(((mirrorX ? 15 : 1) + 4 * turn) % 16), waterlogged: "false",
      } });
      assert.deepEqual(slots[top].material, { Name: "minecraft:birch_log", Properties: { axis: turn % 2 ? "z" : "x" } });
      assert.deepEqual([slots[bottom].consumedItem.id, slots[top].consumedItem.id], ["minecraft:oak_sign", "minecraft:oak_log"]);
      assert.deepEqual((await readTemplateBlock(changes[2])).cells.filter(c => c.enabled).map(c => c.key).sort(), [bottom, top]);
      if (mirrorX && turn === 1) await checkMirroredPersistence(code, candidate);
    }
  }
});

async function checkMirroredPersistence(code, candidate) {
  assert.deepEqual(await run(code), candidate);
  for (const block of candidate.changes) {
    const span = candidate.ownership[0].spans.find(s => s.state === block.state);
    assert.equal(span.entityHash, hash(block.entity));
  }
  for (const format of ["schem", "litematic", "nbt"]) {
    const { bytes } = await encodeBlueprint(format, createSchematic(size, 3465), candidate.changes);
    const imported = (await decodeBlueprint(format, bytes)).blocks.toSorted((a, b) => a.y - b.y);
    const expected = candidate.changes.toSorted((a, b) => a.y - b.y);
    assert.deepEqual(imported.map(b => b.state), expected.map(b => b.state), format);
    assert.deepEqual(await Promise.all(imported.map(b => readBlockEntity(b.entity))),
      await Promise.all(expected.map(b => readBlockEntity(b.entity))), format);
  }
  const history = new SceneHistory([]);
  history.applyWorkflow(candidate.changes, validateWorkflowSceneState({ guides: [guide], ownership: candidate.ownership }, size));
  const reloaded = SceneHistory.fromSnapshot(history.exportSnapshot());
  assert.ok(reloaded.undo());
  assert.deepEqual(reloaded.blocks(), []);
  assert.ok(reloaded.redo());
  for (const block of candidate.changes) assert.deepEqual(reloaded.blockAt(block), block);
  assert.deepEqual(reloaded.workflowState().ownership, candidate.ownership);
}

test("nested mirrors and cancelling turns preserve the identity shell and exact entity bytes", async () => {
  const origin = { x: 5, y: 0, z: 0 };
  const wrap = body => transformed(origin, { mirrorX: true },
    'voxel.scope("facade",{rotate:0},()=>{' + transformed(origin, { mirrorX: true }, body) + '});');
  const opaque = 'voxel.template(1,0,0,' + JSON.stringify(single(panel, "example:track[shape=diagonal_ne]")) + ');';
  const recipe = symmetryRecipe + opaque;
  const direct = await run(recipe);
  const cancelled = await run(wrap(recipe));
  assert.deepEqual(cancelled.changes, direct.changes);
  assert.deepEqual(cancelled.ownership[0].spans, direct.ownership[0].spans);

  const proper = await run(transformed(origin, { yaw: 90 }, symmetryRecipe));
  const cancellingMirrors = transformed(origin, { yaw: 90, mirrorX: true }, mirrored(symmetryRecipe));
  assert.deepEqual((await run(cancellingMirrors)).changes, proper.changes);
  const doubleMirror = transformed(origin, { mirrorX: true, mirrorZ: true }, symmetryRecipe);
  assert.deepEqual((await run(doubleMirror)).changes, (await run(transformed(origin, { yaw: 180 }, symmetryRecipe))).changes);
  const mirrorZ = transformed(origin, { mirrorZ: true }, symmetryRecipe);
  assert.deepEqual((await run(mirrorZ)).changes, (await run(transformed(origin, { yaw: 180, mirrorX: true }, symmetryRecipe))).changes);
  const turnedScope = transformed(origin, { mirrorX: true }, 'voxel.scope("facade",{rotate:1},()=>{' + symmetryRecipe + '});');
  assert.deepEqual((await run(turnedScope)).changes, (await run(transformed(zero, { yaw: 270, mirrorX: true }, symmetryRecipe))).changes);
});

test("scoped templates encode panel, step and opposite octants, with material and shell turned exactly once", async () => {
  const panelSpec = single(panel + "[facing=north]", "minecraft:spruce_log[axis=x]");
  const stepSpec = single(step + "[facing=north,half=top]", "minecraft:stone");
  const program = place(0, panelSpec) +
    'voxel.transformed({x:1,y:0,z:0},{yaw:180},()=>{' + place(0, stepSpec) + '});' +
    'voxel.transformed({x:2,y:0,z:0},{yaw:90},()=>{' + place(0, octants("minecraft:quartz_pillar[axis=z]")) +
    'if (!voxel.get(0,0,0).includes("bottom_northwest=true")) throw Error("inverse slot read");});';
  const result = await run(program);
  const [a, b, c] = result.changes;
  assert.match(a.state, /facing=north/);
  assert.match(b.state, /facing=south,half=top/);
  assert.match(c.state, /bottom_northeast=true/);
  assert.deepEqual(workflowShape(a.state).boxes, [{ min: { x: 0, y: 0, z: .8125 }, max: { x: 1, y: 1, z: 1 } }]);
  assert.equal(workflowShape(b.state).boxes[0].min.y, .5);
  assert.deepEqual(workflowShape(c.state).boxes, [
    { min: { x: .5, y: 0, z: 0 }, max: { x: 1, y: .5, z: .5 } },
    { min: { x: 0, y: .5, z: .5 }, max: { x: .5, y: 1, z: 1 } },
  ]);
  assert.deepEqual(await view(a), [["material", "minecraft:spruce_log[axis=x]"]]);
  assert.deepEqual(await view(b), [["material", "minecraft:stone"]]);
  assert.deepEqual(await view(c), [["bottom_northeast","minecraft:quartz_pillar[axis=x]"],["top_southwest","minecraft:oak_log[axis=z]"]]);
  assert.deepEqual(result.ownership[0].spans.map(s => s.entityHash), result.changes.map(b => hash(b.entity)));
  assert.deepEqual((await run(program)).candidateId, result.candidateId);

  const turned = await run('voxel.transformed({x:1,y:0,z:3},{yaw:180},()=>{' + place(1, octants("minecraft:quartz_pillar[axis=z]")) + '});');
  assert.deepEqual(await view(turned.changes[0]), [["top_northwest","minecraft:oak_log[axis=x]"],["bottom_southeast","minecraft:quartz_pillar[axis=z]"]]);
  assert.equal(turned.changes[0].x, 0);
  for (const format of ["schem", "litematic", "nbt"]) {
    const { bytes } = await encodeBlueprint(format, createSchematic(size, 3465), result.changes);
    const restored = (await decodeBlueprint(format, bytes)).blocks.sort((a, b) => a.x - b.x);
    assert.deepEqual(restored.map(c => c.state), result.changes.map(c => c.state), format);
    assert.deepEqual(await Promise.all(restored.map(view)), await Promise.all(result.changes.map(view)), format);
  }
});

test("material-only changes survive batch diffing, persist their digests and undo/redo exact entity bytes", async () => {
  const source = place(0, octants("minecraft:stone"));
  const original = await run(source + place(1, octants("minecraft:stone")));
  const seeded = evolve(request, original);
  const replacement = place(0, octants("minecraft:gold_block"));
  const jobs = [{ partId: "trim", guideId: "facade", code: replacement },
    { partId: "extra", guideId: "facade", code: 'voxel.block(4,0,0,"stone");' }];
  const one = await run(replacement, seeded);
  assert.equal(one.summary.replaced, 1);
  assert.equal(one.changes[0].state, original.changes[0].state);
  assert.equal(original.ownership[0].spans.length, 2);
  assert.notEqual(original.ownership[0].spans[0].entityHash, one.ownership[0].spans[0].entityHash);
  const related = ownership => indexReplicationCandidate({ kind: "ownership", size, ownership }).related(["facade"]);
  assert.notDeepEqual(related(original.ownership), related(one.ownership));
  const multiple = await compileWorkflowBatch({ ...seeded, jobs }, undefined, compileWorkflowCandidate);
  assert.deepEqual(multiple.changes[0], one.changes[0]);
  assert.deepEqual(multiple.baseTemplateEntities, one.baseTemplateEntities);
  assert.deepEqual(multiple.summary, { replaced: 1, added: 1, removed: 0 });
  const next = evolve(seeded, multiple);
  assert.deepEqual((await compileWorkflowBatch({ ...next, jobs }, undefined, compileWorkflowCandidate)).changes, []);
  assert.deepEqual((await run(replacement + place(1, octants("minecraft:stone")), { ...next, replacePart: true })).changes, []);
  const scene = candidate => validateWorkflowSceneState({ guides: [guide], ownership: candidate.ownership }, size);
  const history = new SceneHistory([]);
  history.applyWorkflow(original.changes, scene(original));
  history.applyWorkflow(multiple.changes, scene(multiple));
  const reloaded = SceneHistory.fromSnapshot(history.exportSnapshot());
  assert.ok(reloaded.undo());
  assert.deepEqual(reloaded.blockAt(original.changes[0]), original.changes[0]);
  assert.deepEqual(reloaded.workflowState().ownership, original.ownership);
  assert.ok(reloaded.redo());
  assert.deepEqual(reloaded.blockAt(original.changes[0]), one.changes[0]);
  assert.deepEqual(reloaded.workflowState().ownership, multiple.ownership);
  const bad = structuredClone(multiple);
  bad.ownership.find(o => o.partId === "trim").spans[0].entityHash = "abc";
  assert.throws(() => scene(bad), /SHA-256/);
  assert.equal(Object.hasOwn(multiple.ownership.find(o => o.partId === "extra").spans[0], "entityHash"), false);
  const shellOnly = await run('voxel.block(0,0,0,' + JSON.stringify(one.changes[0].state) + ')', next);
  assert.equal(shellOnly.summary.replaced, 1);
  assert.equal(shellOnly.changes[0].entity, undefined);
  const clear = await run('voxel.clearOwn(0,0,0)', next);
  assert.equal(clear.changes[0].state, "minecraft:air");
  assert.equal(clear.changes[0].entity, undefined);
});

test("only a matching authored template may be replaced or cleared, including at approval", async () => {
  const source = place(0, single(panel, "minecraft:stone"));
  const change = place(0, single(panel, "minecraft:gold_block"));
  const original = await run(source), owned = evolve(request, original);
  const candidate = await run(change, owned);
  const manual = candidate.changes[0];
  const verify = (before, result, live) => verifyTemplateEntityChanges(before, result, () => live, blockCatalog);
  await verify(owned.scene.ownership, candidate, original.changes[0]);
  const { baseTemplateEntities, ...withoutObservation } = candidate;
  assert.equal(baseTemplateEntities["0,0,0"].entityHash, hash(original.changes[0].entity));
  await assert.rejects(verify(owned.scene.ownership, withoutObservation, original.changes[0]), /protected block entity/);
  await assert.rejects(verify(candidate.ownership, candidate, manual), /protected block entity/);
  await assert.rejects(verify(owned.scene.ownership, candidate, manual), /protected block entity/);
  await assert.rejects(verify(owned.scene.ownership, candidate, undefined), /protected block entity/);
  await assert.rejects(verify([], original, manual), /protected block entity/);
  await assert.rejects(verify([], { ...original, changes: [manual] }, undefined), /digest/);
  await assert.rejects(verify(owned.scene.ownership, { ...candidate, affectedPartIds: ["other"] }, original.changes[0]), /protected block entity/);
  const modified = { ...owned, scope: { ...owned.scope, blocks: [manual] } };
  await assert.rejects(run(source, modified), /external edit/);
  await assert.rejects(run(change, { ...modified, replacePart: true }), /external edit/);
  for (const code of [change, 'voxel.clearOwn(0,0,0)', 'voxel.block(0,0,0,"glass")']) {
    await assert.rejects(run(code, { ...owned, partId: "other", allowOverwriteUnowned: true }), /protected block entity/);
    await assert.rejects(run(code, { ...owned, scene: request.scene, allowOverwriteUnowned: true }), /protected block entity/);
  }
  const remove = await run('void 0', { ...owned, replacePart: true });
  await verify(owned.scene.ownership, remove, original.changes[0]);
  await assert.rejects(verify(owned.scene.ownership, remove, manual), /protected block entity/);
  const alternate = await run(change);
  const removeAlt = await run('void 0', { ...evolve(request, alternate), replacePart: true });
  assert.deepEqual(remove.changes, removeAlt.changes);
  assert.notEqual(remove.candidateId, removeAlt.candidateId);
});

test("template descriptors respect write order, priorities, occupancy, profile and transform boundaries", async () => {
  const a = place(0, single(step, "minecraft:stone"));
  assert.deepEqual((await run(a + 'voxel.clearOwn(0,0,0)')).changes, []);
  assert.deepEqual((await run(a + 'voxel.block(0,0,0,"glass")')).changes, [{ x:0,y:0,z:0,state:"minecraft:glass" }]);
  const priority = 'voxel.scope("facade",{priority:3},()=>{' + a + '});';
  assert.deepEqual(await view((await run(priority + place(0, single(step, "minecraft:gold_block")))).changes[0]), [["material", "minecraft:stone"]]);
  for (const [spec, error] of [
    [single("minecraft:stone", "minecraft:stone"), /supported template profile/],
    [single(panel, "broken["), /方块 ID 或方块状态/],
    [{ state: byte, cells: { bottom_northwest: { enabled: false } } }, /occupied slot/],
    [{ state: byte, cells: { not_a_slot: { enabled: true } } }, /Unknown template slot/],
    [{ state: byte, cells: { bottom_northwest: { enabled: 1 } } }, /布尔值/],
    [single(panel, "minecraft:air"), /Air is not a template material/],
    [{ state: byte + "[top_southeast=true]", cells: { bottom_northwest: { enabled: false, material: "minecraft:stone" } } },
      /requires an occupied slot/],
    [{ state: byte + "[top_southeast=true]", cells: { bottom_northwest: { itemId: "minecraft:stick" } } },
      /requires an occupied slot/],
  ]) {
    await rejectsCaughtTemplate(mirrored(place(0, spec)), error);
  }
  await assert.rejects(run('voxel.template(0,0,0,{state:"create:copycat_panel",cells:{material:{material:"x".repeat(9000)}}})'), /too long/);
  for (const options of [{ yaw: 45, mirrorX: true }, { pitch: 90 }, { roll: 180 }]) {
    await rejectsCaughtTemplate(transformed(zero, options, a), /unsupported_transform/);
  }
  await assert.rejects(run('voxel.block(0,0,0,"copycats:copycat_byte")'), /occupied slot/);
  await rejectsCaughtTemplate(mirrored(a), /supported template profile/, { ...request, scope: { ...request.scope, templateDataVersion: 3953 } });
  await rejectsCaughtTemplate(mirrored(a), /write selection/, { ...request, scope: { ...request.scope, writeMask: new Set() } });
});

test("invalid numeric template coordinates and frame options latch guest errors", async () => {
  const a = place(0, single(step, "minecraft:stone"));
  for (const value of ["NaN", "Infinity", "null"]) {
    await rejectsCaughtTemplate(`voxel.transformed({x:0,y:0,z:0},{yaw:${value},mirrorX:true},()=>{${a}})`, /Invalid voxel.transformed option yaw/);
    await rejectsCaughtTemplate(`voxel.scope("facade",{rotate:${value}},()=>{${mirrored(a)}})`, /Scope rotation/);
    await rejectsCaughtTemplate(`voxel.template(${value},0,0,${JSON.stringify(single(panel, "minecraft:stone"))})`, /coordinates must be finite/);
  }
});

async function rejectsCaughtTemplate(code, error, input = request) {
  const snapshot = structuredClone(input);
  const validWrite = 'voxel.block(0,0,0,"stone");';
  await assert.rejects(run('try {' + code + '} catch {}' + validWrite, input), error);
  assert.deepEqual(input, snapshot);
  assert.deepEqual((await run(validWrite)).changes, [{ x: 0, y: 0, z: 0, state: "minecraft:stone" }]);
}

const createJar = process.env.VOXEL_CREATE_608_JAR, copycatsJar = process.env.VOXEL_COPYCATS_307_JAR;
test("published Create 6.0.8 and Copycats+ 3.0.7 resources supply writable, rotatable program templates",
  { skip: !createJar || !copycatsJar }, async () => {
    const archives = await Promise.all([createJar, copycatsJar].map(async path => readVerifiedBlockResources(await readFile(path))));
    const catalog = writableAgentCatalog(archives.flat());
    const code = 'voxel.transformed({x:3,y:0,z:0},{yaw:90},()=>{' +
      place(0, single(panel, "minecraft:stone")) + place(1, single(step, "minecraft:birch_log[axis=x]")) +
      place(2, octants("minecraft:spruce_log[axis=x]")) + '});';
    const result = await run(code, { ...request, scope: { ...request.scope, blockCatalog: catalog, templateDataVersion: 3465 } });
    assert.equal(result.changes.length, 3);
    assert.deepEqual(await view(result.changes[2]), [["bottom_northeast","minecraft:spruce_log[axis=z]"],["top_southwest","minecraft:oak_log[axis=z]"]]);
    assert.ok(result.changes.every(block => block.entity.length > 0));
    await checkByteFrames({ ...request, scope: { ...request.scope, blockCatalog: catalog } });
  });

test("entity-free scoped candidates retain deterministic identity and omit entity fields", async () => {
  const inputs = { ...request, projectId: "room", nodeId: "build.shell",
    baseGeneration: 2, seed: 7, partId: "floor", guideId: "floor", scene: { guides: [{ ...guide, guideId: "floor" }], ownership: [] } };
  const code = 'voxel.block(0,0,0, "stone");';
  const candidate = await run(code, inputs);
  assert.deepEqual(candidate, await run(code, inputs));
  assert.notEqual(candidate.candidateId, (await run(code, { ...inputs, baseGeneration: 3 })).candidateId);
  assert.deepEqual(candidate.changes, [{ x: 0, y: 0, z: 0, state: "minecraft:stone" }]);
  assert.deepEqual(candidate.affectedPartIds, ["floor"]);
  assert.equal(Object.hasOwn(candidate, "baseTemplateEntities"), false);
  assert.equal(Object.hasOwn(candidate.changes[0], "entity"), false);
  assert.equal(Object.hasOwn(candidate.ownership[0].spans[0], "entityHash"), false);
});

test("buried owners release their layer without disturbing the visible template, including in a batch", async () => {
  const initial = await run('voxel.block(0,0,0,"stone")');
  const under = evolve(request, initial);
  const crown = place(0, single(panel, "minecraft:stone"));
  const top = await run('voxel.scope("facade",{priority:3},()=>{' + crown + '})', { ...under, partId: "top" });
  const stack = evolve(under, top);
  const manual = (await run(place(0, single(panel, "minecraft:gold_block")))).changes[0];
  for (const replacePart of [true, false]) {
    const code = replacePart ? "void 0" : "voxel.clearOwn(0,0,0);voxel.clearOwn(0,0,0)";
    const job = { partId: request.partId, guideId: guide.guideId, replacePart, code };
    for (const release of [await run(code, { ...stack, replacePart }), await compileWorkflowBatch({
      ...stack, jobs: [job, { partId: "extra", guideId: guide.guideId, code: "void 0" }],
    }, undefined, compileWorkflowCandidate)]) {
      assert.deepEqual(release.changes, []);
      assert.deepEqual(release.baseTemplateEntities, { "0,0,0": { partId: "top", entityHash: hash(top.changes[0].entity) } });
      const span = release.ownership.find(p => p.partId === "top").spans[0];
      assert.deepEqual(span.under, [{ state: "minecraft:air" }]);
      assert.equal(span.entityHash, hash(top.changes[0].entity));
      assert.deepEqual(evolve(stack, release).scope.blocks, top.changes);
      const verify = live => verifyTemplateEntityChanges(stack.scene.ownership, release, () => live, blockCatalog);
      await verify(top.changes[0]);
      for (const live of [manual, undefined, { ...top.changes[0], state: "minecraft:chest" }]) {
        await assert.rejects(verify(live), /protected block entity/);
      }
      await assert.rejects(verifyTemplateEntityChanges(stack.scene.ownership,
        { ...release, baseTemplateEntities: undefined }, () => top.changes[0], blockCatalog), /observed entity/);
      const revealed = await run("voxel.clearOwn(0,0,0)", { ...evolve(stack, release), partId: "top" });
      assert.deepEqual(revealed.changes, [{ x: 0, y: 0, z: 0, state: "minecraft:air" }]);
    }
    await assert.rejects(run(code, { ...stack, replacePart, scope: { ...stack.scope, blocks: [manual] } }), /external edit/);
  }
});

test("a template release permits a new owner only in a subsequent commit, across batches and folded repairs", async () => {
  const source = place(0, single(panel, "minecraft:stone")), initial = await run(source);
  const seeded = evolve(request, initial), clear = "voxel.clearOwn(0,0,0)";
  const release = await run(clear, seeded), released = evolve(seeded, release);
  await verifyTemplateEntityChanges(seeded.scene.ownership, release, () => initial.changes[0], blockCatalog);
  const provisional = foldDraft([], initial, release);
  assert.deepEqual(provisional.changes, []);
  assert.deepEqual(provisional.releasedDraftTemplates, { "0,0,0": request.partId });
  for (const material of ["minecraft:stone", "minecraft:dirt"]) {
    const code = place(0, single(panel, material)), partId = "other";
    const next = await run(code, { ...released, partId });
    await verifyTemplateEntityChanges(released.scene.ownership, next, () => undefined, blockCatalog);
    await assert.rejects(compileWorkflowBatch({ ...seeded, jobs: [
      { partId: request.partId, guideId: guide.guideId, code: clear }, { partId, guideId: guide.guideId, code },
    ] }, undefined, compileWorkflowCandidate), /transfer a template/);
    assert.throws(() => foldDraft(initial.changes, release, next), /transfer a template/);
    assert.throws(() => foldDraft([], provisional, next), /transfer a template/);
    // A persisted pre-fix zero-delta handoff (with or without its original observation) fails at approval.
    for (const observations of [undefined, release.baseTemplateEntities]) {
      const forged = { ...next, changes: [], baseTemplateEntities: observations };
      await assert.rejects(verifyTemplateEntityChanges(seeded.scene.ownership, forged, () => initial.changes[0], blockCatalog), /transfer a template/);
      await assert.rejects(verifyTemplateEntityChanges([], forged, () => next.changes[0], blockCatalog), /protected block entity|observed entity/);
    }
  }
  const reclaimed = foldDraft([], provisional, await run(source, released));
  assert.deepEqual(reclaimed.changes, initial.changes);
  assert.equal(reclaimed.releasedDraftTemplates, undefined);
});

test("copied materials rotate rail and tank shapes and reject opaque shapes only when turned", async () => {
  for (const [material, expected] of [
    ["minecraft:rail[shape=north_south]", "minecraft:rail[shape=east_west]"],
    ["minecraft:powered_rail[shape=ascending_west]", "minecraft:powered_rail[shape=ascending_north]"],
    ["create:fluid_tank[shape=window_ne]", "create:fluid_tank[shape=window_se]"],
  ]) {
    const result = await run('voxel.scope("facade",{rotate:1},()=>{' + place(0, single(panel, material)) + '})');
    assert.deepEqual(await view(result.changes[0]), [["material", expected]]);
  }
  const opaque = "example:track[shape=diagonal_ne]", code = place(0, single(panel, opaque));
  assert.deepEqual(await view((await run(code)).changes[0]), [["material", opaque]]);
  await assert.rejects(run('voxel.scope("facade",{rotate:1},()=>{' + code + '})'), /unsupported_transform/);
});

test("copied rail, tank and side properties reflect before the turn codec", async () => {
  for (const [material, expected] of [
    ["minecraft:powered_rail[shape=ascending_west]", "minecraft:powered_rail[powered=false,shape=ascending_south,waterlogged=false]"],
    ["minecraft:rail[shape=south_east]", "minecraft:rail[shape=north_west,waterlogged=false]"],
    ["create:fluid_tank[shape=window_ne]", "create:fluid_tank[shape=window_ne]"],
    ["minecraft:cobblestone_wall[east=low,west=tall,up=true]",
      "minecraft:cobblestone_wall[north=low,east=none,west=none,up=true,waterlogged=false,south=tall]"],
  ]) {
    const result = await run(transformed(zero, { yaw: 90, mirrorX: true }, place(0, single(panel, material))));
    assert.deepEqual(await view(result.changes[0]), [["material", expected]]);
  }
  await rejectsCaughtTemplate(mirrored(place(0, single(panel, "example:track[shape=diagonal_ne]"))), /unsupported_transform/);
  await rejectsCaughtTemplate(mirrored(place(0, single(panel, "example:device[attachment=3]"))), /unsupported_transform/);
});

async function reflectedMaterialNbt(material, options, input = request) {
  const result = await run(transformed(zero, { mirrorX: true, ...options }, place(0, single(panel, material))), input);
  return (await readBlockEntity(result.changes[0].entity)).Data.Material;
}

test("mirrored copied materials resolve omitted catalog directions before encoding", async () => {
  const door = await reflectedMaterialNbt("minecraft:oak_door[facing=east]");
  assert.deepEqual(door, { Name: "minecraft:oak_door", Properties: {
    facing: "west", half: "lower", hinge: "right", open: "false", powered: "false",
  } });
  assert.deepEqual(await reflectedMaterialNbt("minecraft:oak_door[facing=east,hinge=left]"), door);

  const quarterTurn = { yaw: 90 };
  const stair = await reflectedMaterialNbt("minecraft:oak_stairs", quarterTurn);
  assert.deepEqual(stair, { Name: "minecraft:oak_stairs", Properties: { facing: "east", half: "bottom", shape: "straight", waterlogged: "false" } });
  assert.deepEqual(await reflectedMaterialNbt("minecraft:oak_stairs[facing=north]", quarterTurn), stair);

  const modStair = "create:cut_andesite_stairs";
  const entry = { status: "registry", states: { facing: ["north", "east", "south", "west"] }, defaults: { facing: "north" } };
  const input = { ...request, scope: { ...request.scope, blockCatalog: { ...blockCatalog, [modStair]: entry } } };
  assert.deepEqual(await reflectedMaterialNbt(modStair, quarterTurn, input), { Name: modStair, Properties: { facing: "east" } });
});

test("mirrored vanilla materials preserve invariant defaults and authored values through a turn", async () => {
  for (const [name, sparse, explicit, properties] of [
    ["minecraft:redstone_wire", "east=side,power=9", "east=side,north=none,power=9,south=none,west=none",
      { north: "side", east: "none", power: "9", west: "none", south: "none" }],
    ["minecraft:piston", "facing=east", "extended=false,facing=east", { extended: "false", facing: "north" }],
    ["minecraft:oak_fence_gate", "facing=east,in_wall=true,open=true", "facing=east,in_wall=true,open=true,powered=false",
      { facing: "north", in_wall: "true", open: "true", powered: "false" }],
    ["minecraft:oak_hanging_sign", "rotation=3", "rotation=3,attached=false,waterlogged=false",
      { attached: "false", rotation: "1", waterlogged: "false" }],
  ]) {
    const options = { yaw: 90 };
    const actual = await reflectedMaterialNbt(`${name}[${sparse}]`, options);
    assert.deepEqual(actual, { Name: name, Properties: properties });
    assert.deepEqual(await reflectedMaterialNbt(`${name}[${explicit}]`, options), actual);
  }
});

test("mirrored imported materials preserve catalogued scalar properties", async () => {
  const name = "probe:counter";
  const entry = {
    defaults: { age: "0", facing: "east", level: "1", lit: "false", power: "7" },
    states: { age: ["0", "1"], facing: ["east", "west"], level: ["0", "1"], lit: ["false", "true"], power: ["0", "7"] },
  };
  const input = { ...request, scope: { ...request.scope, blockCatalog: { ...blockCatalog, [name]: entry } } };
  const expected = { Name: name, Properties: { age: "0", facing: "west", level: "1", lit: "false", power: "7" } };
  assert.deepEqual(await reflectedMaterialNbt(name, {}, input), expected);
  assert.deepEqual(await reflectedMaterialNbt(`${name}[age=0,facing=east,level=1,lit=false,power=7]`, {}, input), expected);
});

test("reflections reject opaque catalog directions whether omitted or authored", async () => {
  const bracketCycle = ["zircon", "amber", "onyx", "coral"];
  const switchCycle = ["open", "lit", "powered", "locked"];
  const input = { ...request, scope: { ...request.scope, blockCatalog: {
    ...blockCatalog,
    "create:deployer": { ...createRegistry["create:deployer"], status: "registry" },
    "probe:compass": { states: { dial_direction: ["east", "west"] }, defaults: { dial_direction: "east" } },
    "probe:dial": { states: { mode: ["north_east", "south_west"] }, defaults: { mode: "north_east" } },
    "probe:incline": { states: { mode: ["ascending_east", "ascending_west"] }, defaults: { mode: "ascending_east" } },
    "joinery:bracket": { states: booleanCycleDomains(bracketCycle), defaults: { amber: "true" }, rotationCycles: [bracketCycle] },
    "probe:switch": { states: booleanCycleDomains(switchCycle), defaults: { powered: "true" }, rotationCycles: [switchCycle] },
  } } };
  for (const [name, state, defaultProperty, options] of [
    ["create:deployer", "facing=up", "axis_along_first=true", { mirrorX: true, yaw: 90 }],
    ["probe:compass", "", "dial_direction=east", { mirrorX: true }],
    ["probe:dial", "", "mode=north_east", { mirrorX: true }],
    ["probe:incline", "", "mode=ascending_east", { mirrorX: true }],
    ["joinery:bracket", "", "amber=true", { mirrorX: true }],
    ["probe:switch", "", "powered=true", { mirrorX: true }],
  ]) {
    const sparse = state ? `${name}[${state}]` : name;
    const explicit = `${name}[${[state, defaultProperty].filter(Boolean).join(",")}]`;
    for (const material of [sparse, explicit]) {
      const source = place(0, single(panel, material));
      await rejectsCaughtTemplate(transformed(zero, options, source),
        { message: `unsupported_transform: ${name} has ${defaultProperty}.` }, input);
      assert.deepEqual(await view((await run(source, input)).changes[0]), [["material", material]]);
    }
  }
});

function booleanCycleDomains(cycle) {
  return Object.fromEntries(cycle.map(key => [key, ["true", "false"]]));
}

test("both reflected Create tank windows keep unequal vertical flags in NBT", async () => {
  const tank = "create:fluid_tank", creativeTank = "create:creative_fluid_tank";
  const input = { ...request, scope: { ...request.scope, blockCatalog: {
    ...blockCatalog, [tank]: createRegistry[tank], [creativeTank]: createRegistry[creativeTank],
  } } };
  const normal = await reflectedMaterialNbt(`${tank}[shape=window_ne,top=false]`, {}, input);
  assert.deepEqual(normal, { Name: tank, Properties: { bottom: "true", shape: "window_nw", top: "false" } });
  assert.deepEqual(await reflectedMaterialNbt(`${tank}[bottom=true,shape=window_ne,top=false]`, {}, input), normal);
  const creative = await reflectedMaterialNbt(`${creativeTank}[bottom=false,shape=window_se]`, {}, input);
  assert.deepEqual(creative, { Name: creativeTank, Properties: { bottom: "false", shape: "window_sw", top: "true" } });
  assert.deepEqual(await reflectedMaterialNbt(`${creativeTank}[bottom=false,shape=window_se,top=true]`, {}, input), creative);
});

test("reflected descriptors keep entity edit protections and cannot transfer ownership in a draft", async () => {
  const source = mirrored(place(0, single(panel, "minecraft:oak_door[facing=east,hinge=left]")));
  const initial = await run(source);
  assert.deepEqual(await view(initial.changes[0]), [["material", "minecraft:oak_door[facing=west,half=lower,hinge=right,open=false,powered=false]"]]);
  const owned = evolve(request, initial);
  const replacement = mirrored(place(0, single(panel, "minecraft:glass")));
  const manual = (await run(replacement)).changes[0];
  await rejectsCaughtTemplate(source, /external edit/, { ...owned, scope: { ...owned.scope, blocks: [manual] } });
  await rejectsCaughtTemplate(replacement, /protected block entity/, { ...owned, partId: "extra", allowOverwriteUnowned: true });
  await rejectsCaughtTemplate(replacement, /protected block entity/, { ...owned, scene: request.scene, allowOverwriteUnowned: true });

  const clear = "voxel.clearOwn(0,0,0)";
  const release = await run(clear, owned);
  const next = await run(replacement, { ...evolve(owned, release), partId: "extra" });
  assert.throws(() => foldDraft(initial.changes, release, next), /transfer a template/);
  await assert.rejects(compileWorkflowBatch({ ...owned, jobs: [
    { partId: request.partId, guideId: guide.guideId, code: clear }, { partId: "extra", guideId: guide.guideId, code: replacement },
  ] }, undefined, compileWorkflowCandidate), /transfer a template/);
});

async function checkByteFrames(input) {
  for (const turns of [1, 2, 3]) {
    const slot = ["", "bottom_northeast", "bottom_southeast", "bottom_southwest"][turns];
    const state = byte + "[bottom_northwest=true]";
    const body = 'voxel.block(0,0,0,' + JSON.stringify(state) + ');voxel.box(0,1,0,0,1,0,' + JSON.stringify(state) + ');' +
      'voxel.template(0,2,0,' + JSON.stringify({ state: byte, cells: { bottom_northwest: { enabled: true, material: "minecraft:stone" } } }) + ');' +
      'for(let y=0;y<3;y++) if(!voxel.get(0,y,0).includes("bottom_northwest=true")) throw Error("local slot mismatch");';
    for (const frame of ['voxel.scope("facade",{rotate:' + turns + '}', 'voxel.transformed({x:2,y:0,z:2},{yaw:' + turns * 90 + '}']) {
      const candidate = await run(frame + ',()=>{' + body + '})', input);
      assert.equal(candidate.changes.length, 3);
      assert.ok(candidate.changes.every(c => c.state.includes(slot + "=true")));
      assert.deepEqual(await view(candidate.changes[2]), [[slot, "minecraft:stone"]]);
    }
  }
}

test("ordinary block, box and template share forward and inverse byte slot rotation", () => checkByteFrames(request));

test("approval refuses an ownership-only claim over a newly added manual entity", async () => {
  const handPlaced = { x: 0, y: 0, z: 0, state: "minecraft:stone" };
  const seeded = { ...request, allowOverwriteUnowned: true, scope: { ...request.scope, blocks: [handPlaced] } };
  const claim = await run('voxel.block(0,0,0,"stone")', seeded);
  assert.deepEqual(claim.changes, []);
  assert.equal(claim.ownership[0].spans.length, 1);
  await verifyTemplateEntityChanges([], claim, () => handPlaced, blockCatalog);
  const manual = (await run(place(0, single(panel, "minecraft:stone")))).changes[0];
  await assert.rejects(verifyTemplateEntityChanges([], claim, () => manual, blockCatalog), /protected block entity/);
  const edited = { ...evolve(seeded, claim), scope: { ...seeded.scope, blocks: [manual] }, replacePart: true };
  const release = await run("void 0", edited);
  assert.deepEqual(release.changes, []);
  assert.equal(release.ownership.find(part => part.partId === request.partId)?.spans.length ?? 0, 0);
  await verifyTemplateEntityChanges(claim.ownership, release, () => manual, blockCatalog);
});

test("same-owner metadata-only repairs retain the original digest through approval", async () => {
  const source = place(0, single(panel, "minecraft:stone"));
  const initial = await run(source), seeded = evolve(request, initial);
  const gold = place(0, single(panel, "minecraft:gold_block"));
  const paint = await run(gold, seeded), overlay = evolve(seeded, paint);
  const repair = await run('voxel.scope("facade",{priority:2},()=>{' + source + '})', overlay);
  const folded = foldDraft(seeded.scope.blocks, paint, repair);
  assert.deepEqual(folded.changes, []);
  assert.deepEqual(folded.baseTemplateEntities, paint.baseTemplateEntities);
  assert.equal(folded.ownership[0].spans[0].priority, 2);
  const verify = (candidate, live) => verifyTemplateEntityChanges(initial.ownership, candidate, () => live, blockCatalog);
  await verify(folded, initial.changes[0]);
  await assert.rejects(verify(folded, paint.changes[0]), /protected block entity/);
  await assert.rejects(verify({ ...folded, affectedPartIds: [] }, initial.changes[0]), /observed entity/);
});
