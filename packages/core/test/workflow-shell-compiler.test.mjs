import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { decodeSchematic } from "../../schematic/src/index.ts";
import { compileWorkflowCandidate } from "../../workflow-kernel/src/agentProgramsV2Compiler.ts";
import { compileWorkflowBatch, finalizeShellConflict, foldDraft, materializeWorkflowBlocks } from "../../workflow-kernel/src/workflowCandidateBatch.ts";
import { templateProfile } from "../../mod-resources/src/template-profiles.ts";
import { verifyTemplateEntityChanges } from "../../workflow-kernel/src/workflowTemplateEntities.ts";

const stone = "minecraft:stone", glass = "minecraft:glass", air = "minecraft:air";
const pos = (x, y = 0, z = 0) => ({ x, y, z });
const box = { min: pos(0), max: pos(9, 3, 3) };
const block = (x, state = stone, y = 0, z = 0) => ({ ...pos(x, y, z), state });
const room = { guideId: "room", name: "Room", kind: "room", boxes: [box] };
const owner = (partId, x, length = 1) => ({ partId, guideId: partId === "facade" ? "shell" : "room",
  historyMarker: "import", seed: 0, inputHash: "previous", engineVersion: "scoped_v2",
  spans: [{ start: pos(x), length, state: stone, priority: 0, under: [{ state: air }] }] });
const scene = { guides: [room], ownership: [owner("interior", 3)], importedShellMarker: "import",
  interior: { guides: [room], baseMarker: "import", permits: [], clearances: [] } };
const baseline = { source: "imported_shell", marker: "import" };
const request = { projectId: "demo", baseMarker: "after-plan", baseGeneration: 3, nodeId: "build.fitout", phase: "interior", engine: "scoped_v2",
  shellBaseline: baseline, partId: "interior", guideId: room.guideId, seed: 0, scene,
  scope: { projectBounds: box, size: { width: 10, height: 4, length: 4 }, writeRange: null,
    blocks: [block(0), block(1), block(2, stone, 1), block(3), { ...block(4), entity: Uint8Array.of(4, 9, 0) }] } };
const run = (code, options = request) => compileWorkflowCandidate({ ...options, code });
const overlay = (base, previous) => ({ ...base, scope: { ...base.scope, blocks: materializeWorkflowBlocks(base.scope.blocks, previous.changes) },
  scene: { ...base.scene, ownership: previous.ownership } });

test("imported occupancy, six-neighbour clusters and the exact proposed owner survive net compilation", async () => {
  const code = 'voxel.carve(0,0,0); voxel.block(1,0,0,"glass"); voxel.block(2,1,0,"glass"); voxel.clearOwn(3,0,0); voxel.block(5,0,0,"glass");';
  const candidate = await run(code);
  const { cells, clusters, diffDigest, candidateId } = candidate.shellConflictDiff;
  assert.equal(candidateId, candidate.candidateId);
  assert.deepEqual(cells.map(c => [c.position, c.before, c.after, c.partId]), [
    [pos(0), stone, air, "interior"], [pos(1), stone, glass, "interior"], [pos(2, 1), stone, glass, "interior"],
  ]);
  assert.deepEqual(clusters.map(cluster => [cluster.sampleCoord, cluster.bounds, cluster.cellCount, cluster.touchesEntity]), [
    [pos(0), { min: pos(0), max: pos(1) }, 2, false],
    [pos(2, 1), { min: pos(2, 1), max: pos(2, 1) }, 1, false],
  ]);
  assert.equal(cells[0].clusterId, cells[1].clusterId);
  assert.notEqual(cells[0].clusterId, cells[2].clusterId);
  assert.equal((await run(code)).shellConflictDiff.diffDigest, diffDigest);
  const reordered = await finalizeShellConflict({ ...candidate, candidateId: "another-attempt", changes: [...candidate.changes].reverse() },
    request.scope.blocks, scene, "interior", baseline);
  assert.equal(reordered.shellConflictDiff.diffDigest, diffDigest);
  assert.equal(reordered.shellConflictDiff.candidateId, "another-attempt");
  assert.equal((await run('voxel.block(3,0,0,"glass"); voxel.block(6,0,0,"stone");')).shellConflictDiff, undefined);
  assert.equal((await run('voxel.block(0,0,0,"glass")', { ...request,
    scope: { ...request.scope, blocks: [block(0, "minecraft:cave_air")] } })).shellConflictDiff, undefined);
  assert.equal((await run('voxel.block(1,0,0,"stone");')).ownership.some(part => part.spans.some(span => span.start.x === 1)), false);
  assert.deepEqual(request.scope.blocks.at(-1).entity, Uint8Array.of(4, 9, 0));
  await assert.rejects(run('voxel.block(4,0,0,"glass")', { ...request, shellBaseline: undefined, allowOverwriteUnowned: true }), /protected block entity/);
  await assert.rejects(run('voxel.block(1,0,0,"glass")', { ...request, shellBaseline: undefined }), /unowned/);
  await assert.rejects(run("voxel.carve(1,0,0)", { ...request, shellBaseline: undefined }), /aperture ID/);
  await assert.rejects(run("voxel.carve(1,0,0)", { ...request, guideId: "missing" }), /Unknown target guide missing/);
});

test("a WorldEdit chest can be proposed and committed only with a receipt matching its live bytes", async () => {
  const { blocks } = await decodeSchematic(await readFile(new URL("../../schematic/test/fixtures/worldedit-v2.schem", import.meta.url)));
  const imported = blocks.find(b => b.entity);
  const chest = { ...imported, ...pos(4) }, originalBytes = chest.entity.slice();
  for (const ownership of [[], [{ ...owner("facade", 4), spans: [{ ...owner("facade", 4).spans[0], state: chest.state }] }]]) {
    const base = { ...request, scene: { ...scene, ownership }, scope: { ...request.scope, blocks: [chest] } };
    const candidate = await run("voxel.carve(4,0,0)", base);
    const { candidateId, baseMarker, baseGeneration, diffDigest, cells } = candidate.shellConflictDiff;
    const receipt = { candidateId, baseMarker, baseGeneration, diffDigest, opId: "approve-chest" };
    assert.deepEqual(cells.map(c => [c.partId, c.before, c.after]), [["interior", chest.state, air]]);
    assert.ok(cells[0].entityHash);
    const verify = (live, approval) => verifyTemplateEntityChanges(ownership, candidate, () => live, undefined, undefined, approval);
    await assert.rejects(verify(chest), /protected block entity/);
    await assert.rejects(verify(chest, { ...receipt, diffDigest: "stale" }), /protected block entity/);
    await assert.rejects(verify({ ...chest, entity: Uint8Array.of(1, 2) }, receipt), /protected block entity/);
    await assert.rejects(verify(undefined, receipt), /protected block entity/);
    await verify(chest, receipt);
    assert.deepEqual(materializeWorkflowBlocks([chest], candidate.changes), []);
    assert.deepEqual(chest.entity, originalBytes);
    const repair = await run('voxel.block(2,0,0,"glass")', { ...overlay(base, candidate), replacePart: true });
    const folded = await foldDraft([chest], candidate, repair, { scene: base.scene, baseline: base.shellBaseline });
    assert.equal(folded.shellConflictDiff, undefined);
    assert.deepEqual(folded.changes, [block(2, glass)]);
    assert.deepEqual(materializeWorkflowBlocks([chest], folded.changes)[0].entity, originalBytes);
    await verifyTemplateEntityChanges(ownership, folded, p => p.x === 4 ? chest : undefined);
  }
});

test("imported exterior and unknown guides are protected and stale interior claims cannot suppress a diff", async () => {
  for (const guideId of ["shell", "retired-guide"]) {
    const base = { ...request, scene: { ...scene, ownership: [{ ...owner("foreigner", 0), guideId }] } };
    const changed = await run('voxel.block(0,0,0,"glass")', base);
    assert.equal(changed.shellConflictDiff.cells[0].partId, "interior");
  }
  const movedRoom = { ...room, guideId: "former-room", boxes: [{ min: pos(7), max: pos(7) }] };
  const moved = { ...request, scene: { ...scene, guides: [room, movedRoom], interior: { ...scene.interior, guides: [room, movedRoom] },
    ownership: [{ ...owner("old-furniture", 0), guideId: movedRoom.guideId }] } };
  assert.equal((await run('voxel.block(0,0,0,"glass")', moved)).shellConflictDiff.cells[0].partId, "interior");
  const stale = { ...request, scene: { ...scene, ownership: [owner("interior", 0)] },
    scope: { ...request.scope, blocks: [block(0, "minecraft:bricks")] } };
  await assert.rejects(run('voxel.block(0,0,0,"glass")', stale), /stale ownership/);
  const live = await run('voxel.block(0,0,0,"glass")');
  assert.equal((await finalizeShellConflict(live, stale.scope.blocks, stale.scene, stale.phase, stale.shellBaseline)).shellConflictDiff.cells.length, 1);
  for (const name of ["air", "minecraft:air", "cave_air", "minecraft:cave_air", "void_air", "minecraft:void_air"]) {
    assert.equal((await finalizeShellConflict(live, [block(0, name)], scene, "interior", baseline)).shellConflictDiff, undefined);
  }
});

test("an approved shell baseline retains named permit validation and ownership locks", async () => {
  const base = { ...request, shellBaseline: { source: "shell_lock", marker: "approved" }, scene: { ...scene, importedShellMarker: undefined,
    ownership: [owner("facade", 0, 2), owner("interior", 3)], shellLock: { baseMarker: "approved", partIds: ["facade"] },
    interior: { ...scene.interior, baseMarker: "approved", permits: [{ apertureId: "door", hostPartId: "facade", purpose: "doorway",
      baseMarker: "approved", boxes: [{ min: pos(0), max: pos(0) }] }] } } };
  const candidate = await run('voxel.carve("door",0,0,0); voxel.carve(1,0,0); voxel.block(3,0,0,"glass");', base);
  assert.deepEqual(candidate.shellConflictDiff.cells.map(c => c.position), [pos(1)]);
  assert.equal(candidate.shellConflictDiff.shellSource, "shell_lock");
  await assert.rejects(run('voxel.block(0,0,0,"glass")', base), /shell locked/);
  await assert.rejects(run('voxel.carve(0,0,0)', base), /shell locked/);
  await assert.rejects(run('voxel.carve("door",1,0,0)', base), /outside aperture/);
  await assert.rejects(run('voxel.carve("missing",1,0,0)', base), /stale aperture/);
  await assert.rejects(run('voxel.carve("door",0,0,0)', { ...base, phase: "exterior" }), /approved interior baseline/);
  await assert.rejects(run('voxel.carve("door",0,0,0)', { ...base, shellBaseline: { ...base.shellBaseline, marker: "stale" } }),
    /approved interior baseline/);
  await assert.rejects(run('voxel.block(1,0,0,"glass")', { ...base, shellBaseline: undefined }), /shell locked/);
  await assert.rejects(run('voxel.block(1,0,0,"glass")', { ...base, partId: "facade" }), /shell locked/);
});

test("a batch and a replacement fold describe the original base, eliding restored cells", async () => {
  const jobs = [{ partId: "carpenter", guideId: "room", code: 'voxel.block(0,0,0,"glass");' },
    { partId: "plumber", guideId: "room", code: 'voxel.carve(1,0,0);' }];
  const first = await compileWorkflowBatch({ ...request, jobs }, undefined, job => compileWorkflowCandidate(job));
  assert.equal(first.shellConflictDiff.candidateId, first.candidateId);
  assert.deepEqual(first.shellConflictDiff.cells.map(c => c.partId), ["carpenter", "plumber"]);
  const repair = await run('voxel.block(2,1,0,"glass");', { ...overlay(request, first), partId: "carpenter", replacePart: true });
  const review = { scene, baseline };
  const folded = await foldDraft(request.scope.blocks, first, { ...repair, candidateId: "host-id" }, review);
  assert.deepEqual(folded.shellConflictDiff.cells.map(c => c.position), [pos(1), pos(2, 1)]);
  assert.equal(folded.shellConflictDiff.candidateId, "host-id");
  assert.throws(() => foldDraft(request.scope.blocks, first, repair), /original scene/);
  const reverted = await run("void 0;", { ...overlay(request, first), partId: "carpenter", replacePart: true });
  const final = await foldDraft(request.scope.blocks, first, reverted, review);
  assert.deepEqual(final.shellConflictDiff.cells.map(c => c.position), [pos(1)]);
});

test("an unchanged shell cannot be claimed for a later unreviewed write", async () => {
  const restored = await run('voxel.block(0,0,0,"glass"); voxel.block(0,0,0,"stone");');
  assert.deepEqual(restored.changes, []);
  assert.equal(restored.ownership.some(part => part.spans.some(span => span.start.x === 0)), false);
  const jobs = [
    { partId: "builder", guideId: "room", code: 'voxel.block(0,0,0,"glass");' },
    { partId: "painter", guideId: "room", code: 'voxel.scope("room",{priority:1},()=>voxel.block(0,0,0,"stone"));' },
  ];
  const batch = await compileWorkflowBatch({ ...request, jobs }, undefined, job => compileWorkflowCandidate(job));
  assert.deepEqual(batch.changes, []);
  assert.equal(batch.shellConflictDiff, undefined);
  const next = await run('voxel.scope("room",{priority:1},()=>voxel.block(0,0,0,"glass"));',
    { ...overlay(request, batch), partId: "painter" });
  assert.deepEqual(next.shellConflictDiff.cells.map(cell => cell.position), [pos(0)]);
  const release = await run('voxel.clearOwn(0,0,0);', { ...overlay(request, batch), partId: "painter" });
  assert.deepEqual(release.shellConflictDiff.cells.map(cell => cell.partId), ["painter"]);
});

test("NBT evidence binds both byte sequences and clusters use canonical cell order", async () => {
  const original = { ...block(0), entity: Uint8Array.of(1, 2) };
  const candidate = { ...await run('voxel.block(0,0,0,"glass");'), changes: [{ ...block(0, glass), entity: Uint8Array.of(3) }] };
  const finalize = (before, after) => finalizeShellConflict({ ...candidate, changes: [after] }, [before], scene, "interior", baseline);
  const evidence = (await finalize(original, candidate.changes[0])).shellConflictDiff;
  assert.equal(evidence.clusters[0].touchesEntity, true);
  assert.match(evidence.cells[0].entityHash, /^[a-f0-9]{64}$/);
  for (const [before, after] of [[{ ...original, entity: Uint8Array.of(2, 1) }, candidate.changes[0]],
    [original, { ...candidate.changes[0], entity: Uint8Array.of(4) }]]) {
    const next = (await finalize(before, after)).shellConflictDiff;
    assert.notEqual(next.diffDigest, evidence.diffDigest);
    assert.notEqual(next.cells[0].entityHash, evidence.cells[0].entityHash);
  }
});

test("a proposed copycat on an imported block binds its material bytes even with a fixed host candidate ID", async () => {
  const id = "create:copycat_panel", { properties: states } = templateProfile(id);
  const blockCatalog = { [id]: { states, defaults: Object.fromEntries(Object.entries(states).map(([key, values]) => [key, values[0]])) } };
  const build = async material => {
    const descriptor = { state: id, cells: { material: { material } } };
    const authored = await run('voxel.template(0,0,0,' + JSON.stringify(descriptor) + ')',
      { ...request, scope: { ...request.scope, blockCatalog } });
    assert.ok(authored.changes[0].entity instanceof Uint8Array);
    return (await finalizeShellConflict({ ...authored, candidateId: "fixed" }, request.scope.blocks, scene, "interior", baseline)).shellConflictDiff;
  };
  const a = await build("minecraft:stone"), b = await build("minecraft:gold_block");
  assert.equal(a.cells[0].after, b.cells[0].after);
  assert.equal(a.clusters[0].touchesEntity, true);
  assert.notEqual(a.cells[0].entityHash, b.cells[0].entityHash);
  assert.notEqual(a.diffDigest, b.diffDigest);
});

test("releasing a pending cover restores a foreign template's original owner, digest and exact bytes", async () => {
  const id = "create:copycat_panel", { properties: states } = templateProfile(id);
  const catalog = { [id]: { states, defaults: Object.fromEntries(Object.entries(states).map(([key, values]) => [key, values[0]])) } };
  const paint = material => 'voxel.template(0,0,0,' + JSON.stringify({ state: id, cells: { material: { material } } }) + ')';
  const exterior = await run(paint(stone), { ...request, nodeId: "build.shell", phase: "exterior", partId: "outside", guideId: "shell", shellBaseline: undefined,
    scope: { ...request.scope, blocks: [], blockCatalog: catalog }, scene: { guides: [{ ...room, guideId: "shell", kind: "shell" }], ownership: [] } });
  const original = exterior.changes[0];
  const base = { ...request, scene: { ...scene, ownership: exterior.ownership },
    scope: { ...request.scope, blocks: [original], blockCatalog: catalog } };
  for (const code of ['voxel.block(0,0,0,"glass");', paint("minecraft:gold_block")]) {
    const first = await run(code, base);
    const diff = first.shellConflictDiff;
    await verifyTemplateEntityChanges(base.scene.ownership, first, () => original, catalog, undefined, { ...diff, opId: "approved" });
    const repair = await run("void 0;", { ...overlay(base, first), replacePart: true });
    const folded = await foldDraft([original], first, repair, { scene: base.scene, baseline: base.shellBaseline });
    assert.deepEqual(folded.changes, []);
    assert.equal(folded.shellConflictDiff, undefined);
    assert.deepEqual(folded.ownership.find(part => part.partId === "outside"), exterior.ownership[0]);
    await verifyTemplateEntityChanges(base.scene.ownership, folded, () => original, catalog);
    assert.deepEqual(materializeWorkflowBlocks([original], folded.changes)[0].entity, original.entity);
  }
});

test("oversized conflict evidence is rejected before constructing clusters or serializing the full DTO", async () => {
  const base = [], changes = [], spans = [];
  const before = "example:" + "x".repeat(4096);
  for (let y = 0; y < 4; y++) {
    spans.push({ start: pos(0, y), length: 768, state: glass, priority: 0, under: [{ state: before }] });
    for (let x = 0; x < 768; x++) {
      base.push(block(x, before, y));
      changes.push(block(x, glass, y));
    }
  }
  const initial = await run('voxel.block(0,0,0,"glass")');
  await assert.rejects(finalizeShellConflict({ ...initial, changes, ownership: [{ ...owner("author", 0), spans }] },
    base, scene, "interior", baseline), /exceeds the review budget/);
});
