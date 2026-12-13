import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectBuild } from "../../apps/cli/pipeline.mjs";
import { compileNodeJob } from "../../apps/cli/compiler.mjs";
import { readWorkflowStage } from "../../apps/cli/workflow-stages.mjs";
import { validateInteriorLayoutSpec } from "../../packages/core/src/workflowPlanning.ts";
import { compileWorkflowCandidate } from "../../packages/workflow-kernel/src/agentProgramsV2Compiler.ts";
import { workflowMaterials } from "../../packages/workflow-kernel/src/agentProgramsV2Model.ts";
import { stairRun } from "../../packages/workflow-kernel/src/primitives/stairRun.ts";
import { materializeWorkflowBlocks } from "../../packages/workflow-kernel/src/workflowCandidateBatch.ts";

const p = (x, y, z) => ({ x, y, z });
const key = ({ x, y, z }) => `${x},${y},${z}`;
const box = (min, max = min) => ({ min, max });
const block = (point, state = "stone") => ({ ...point, state: `minecraft:${state}` });
const size = { width: 52, height: 34, length: 52 };
const projectBounds = box(p(0, 0, 0), p(51, 33, 51));
const guide = { guideId: "traffic", name: "Traffic stairs", kind: "stair", boxes: [projectBounds] };
const interior = { baseMarker: "base", guides: [guide], entry: p(3, 1, 6), portals: [], permits: [], clearances: [], mechanicalAxes: [] };
const request = { scope: { size, projectBounds, writeRange: null, blocks: [] }, scene: { guides: [guide], ownership: [], interior },
  engine: "scoped_v2", nodeId: "build.interior", phase: "interior", projectId: "stairs", baseMarker: "base", baseGeneration: 4,
  partId: "treads", guideId: guide.guideId, seed: 0 };
const run = (code, input) => compileWorkflowCandidate({ ...request, ...input, code });
const straight = { from: [3, 1, 6], to: [12, 5, 6] };
const straightOptions = { width: 1, tread: "stone_stairs", exit: { depth: 3 } };
const recipe = (path, options = straightOptions) => `voxel.stairRun(${JSON.stringify(path)}, ${JSON.stringify(options)});`;
const code = recipe(straight);
const occupied = (candidate, position) => candidate.changes.find(cell => key(cell) === key(position));
const apply = (input, candidate) => ({ ...input, scope: { ...input.scope,
  blocks: materializeWorkflowBlocks(input.scope.blocks, candidate.changes) }, scene: { ...input.scene, ownership: candidate.ownership } });
const owner = (partId, blocks, under = [{ state: "minecraft:air" }]) => ({ partId, guideId: guide.guideId, engineVersion: "scoped_v2",
  seed: 0, inputHash: "fixture", historyMarker: "base", spans: blocks.map(({ x, y, z, state }) => ({ start: p(x, y, z), length: 1, state, priority: 0, under })) });

async function rejectsAtomically(source, error, input = request, probe = p(1, 0, 1)) {
  const snapshot = structuredClone(input);
  const validWrite = `voxel.block(${key(probe)},"stone");`;
  await assert.rejects(run(`try { ${source} } catch {} ${validWrite}`, input), error);
  assert.deepEqual(input, snapshot);
  assert.deepEqual(occupied(await run(validWrite, input), probe), block(probe));
}

function checkWalk(candidate, entry, goals, input = request, hasStairs = true) {
  const delivery = { kind: "walkable", entry, targets: Object.entries(goals).map(([id, feet]) => ({ id, name: id, feet })) };
  const blocks = materializeWorkflowBlocks(input.scope.blocks, candidate.changes);
  const stage = readWorkflowStage(candidate.nodeId, "shell_then_interior");
  const report = inspectBuild({ size }, blocks, input.scene, candidate, { delivery, stage });
  assert.deepEqual(report.assessment?.targets.map(({ id, status }) => [id, status]),
    Object.keys(goals).map(id => [id, "reached"]), JSON.stringify(report.issues));
  assert.deepEqual(report.verdict, { eligible: true, reasons: [], walkStatus: "passed" });
  assert.equal(report.coverage.complete, true);
  assert.equal(report.counts.stair_headroom, 0);
  assert.equal(report.counts.floating_clusters, 0);
  if (hasStairs) {
    assert.equal(report.assessment.rules.stair_headroom.status, "checked");
    assert.ok(report.assessment.rules.stair_headroom.tested > 0);
  } else assert.equal(report.assessment.rules.stair_headroom.status, "not_applicable");
  return report;
}

test("straight stair runs reach the approach, upper landing and railed exit through inspectBuild", async () => {
  const options = { ...straightOptions, width: 2, rail: { left: "oak_fence", right: "oak_fence" } };
  const source = recipe(straight, options);
  const candidate = await run(source);
  assert.deepEqual(await compileNodeJob({ ...request, code: source }), candidate);
  assert.equal(occupied(candidate, p(6, 1, 6)).state, "minecraft:stone_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]");
  assert.match(occupied(candidate, p(6, 2, 5)).state, /^minecraft:oak_fence\[/u);
  assert.match(occupied(candidate, p(6, 2, 8)).state, /^minecraft:oak_fence\[/u);
  checkWalk(candidate, [3, 1, 6], { approach: [4, 1, 6], landing: [12, 5, 6], top: [15, 5, 6] });
  const quartz = await run(recipe(straight, { ...straightOptions, tread: "quartz_block" }));
  assert.match(occupied(quartz, p(6, 1, 6)).state, /^minecraft:quartz_stairs\[/u);
});

test("switchbacks reach the turn platforms and top in both directions", async () => {
  for (const secondLane of [8, 20]) {
    const firstLane = 14;
    const points = [[4, 1, firstLane], [17, 5, firstLane], [17, 5, secondLane], [4, 9, secondLane]];
    const candidate = await run(recipe(points, { ...straightOptions, width: 3, rail: "oak_fence" }));
    checkWalk(candidate, points[0], { first_turn: points[1], return_landing: points[2], top: [1, 9, secondLane] });
  }
});

test("an upright mirror rotates block facings and preserves the measured top route", async () => {
  const candidate = await run(`voxel.transformed({x:27,y:0,z:0},{mirrorX:true},()=>{ ${code} });`);
  assert.match(occupied(candidate, p(21, 1, 6)).state, /facing=west/u);
  checkWalk(candidate, [24, 1, 6], { approach: [23, 1, 6], landing: [15, 5, 6], top: [12, 5, 6] });
});

test("a mirrored switchback reports the conflicting world cell", async () => {
  const source = recipe([[3, 1, 6], [12, 5, 6], [3, 9, 6]], { width: 1, tread: "stone" });
  await rejectsAtomically(`voxel.transformed({x:27,y:2,z:3},{mirrorX:true},()=>{ ${source} });`,
    /treads overlap at different elevations or orientations at \(17,6,9\).*lateral landing leg/u);
});

test("slab treads provide a 0.5-block stepping route and preserve the top exit", async () => {
  const path = { from: [3, 1, 12], to: [17, 5, 12] };
  const candidate = await run(recipe(path, { ...straightOptions, tread: "stone_slab", headroom: 2 }));
  assert.deepEqual([...new Set(candidate.changes.filter(({ state }) => state ===
    "minecraft:stone_slab[type=bottom,waterlogged=false]").map(({ y }) => y))], [1, 2, 3, 4]);
  checkWalk(candidate, [3, 1, 12], { approach: [4, 1, 12], landing: [17, 5, 12], top: [20, 5, 12] }, request, false);
});

test("reversed stairs and slab ramps retain the same floors and are reachable from both ends", async () => {
  const path = { from: [3, 1, 12], to: [17, 5, 12] };
  for (const tread of ["stone_stairs", "stone_slab"]) {
    const options = { width: 2, tread, headroom: 2 };
    const ascending = await run(recipe(path, options));
    const descending = await run(recipe({ from: path.to, to: path.from }, options));
    const retraced = await run(recipe([path.from, path.to, path.from], options));
    assert.deepEqual(descending.changes, ascending.changes);
    assert.deepEqual(retraced.changes, ascending.changes);
    const hasStairs = tread === "stone_stairs";
    checkWalk(descending, path.from, { upper: path.to }, request, hasStairs);
    checkWalk(descending, path.to, { lower: path.from }, request, hasStairs);
  }
});

test("descending even-width stairs orient asymmetric rails and the terminal exit by travel direction", async () => {
  const options = { width: 2, tread: "stone_stairs", rail: { left: "oak_fence", right: "spruce_fence" }, exit: { depth: 2 } };
  const candidate = await run(recipe({ from: straight.to, to: straight.from }, options));
  assert.match(occupied(candidate, p(6, 1, 6)).state, /facing=east/u);
  assert.match(occupied(candidate, p(6, 1, 7)).state, /facing=east/u);
  assert.match(occupied(candidate, p(6, 2, 8)).state, /^minecraft:oak_fence\[/u);
  assert.match(occupied(candidate, p(6, 2, 5)).state, /^minecraft:spruce_fence\[/u);
  assert.equal(occupied(candidate, p(14, 4, 6)), undefined);
  checkWalk(candidate, straight.to, { lower_exit: [1, 1, 6] });
  checkWalk(candidate, [1, 1, 6], { upper: straight.to });
});

test("an ascending, level, then descending route reaches both landings and its lower exit", async () => {
  const waypoints = [[4, 1, 14], [17, 5, 14], [17, 5, 22], [4, 1, 22]];
  const candidate = await run(recipe(waypoints, { ...straightOptions, width: 3, rail: "oak_fence" }));
  checkWalk(candidate, waypoints[0], { first_turn: waypoints[1], second_turn: waypoints[2], lower_exit: [1, 1, 22] });
  checkWalk(candidate, [1, 1, 22], { first_turn: waypoints[1], second_turn: waypoints[2], start: waypoints[0] });
});

test("level retracing deduplicates the wide tread footprint without extending an endpoint", async () => {
  const from = [4, 1, 14], to = [17, 1, 14];
  const options = { width: 4, tread: "stone" };
  const single = await run(recipe({ from, to }, options));
  const retrace = await run(recipe([from, to, from], options));
  assert.deepEqual(retrace.changes, single.changes);
  assert.equal(retrace.changes.length, 14 * 4);
  checkWalk(retrace, from, { turnaround: to }, request, false);
  checkWalk(retrace, to, { return: from }, request, false);
});

const spiral = { kind: "spiral", center: { x: 24, z: 24 }, baseY: 1, rise: 16, innerRadius: 7, turns: 2 };
const spiralOptions = { width: 1, tread: "stone_stairs", rail: { left: "oak_fence" } };

test("two-turn spirals preserve earlier treads and reach named landings and the upper exit in both windings", async () => {
  for (const turns of [2, -2]) {
    const path = { ...spiral, turns,
      landings: [{ y: 5, depth: 3 }, { y: 9, depth: 3 }, { y: 17, depth: 3 }] };
    const options = { ...spiralOptions, carve: "own" };
    const candidate = await run(recipe(path, options));
    assert.equal(candidate.changes.filter(({ state }) => state.includes("_stairs[")).length, 16);
    assert.equal(candidate.changes.filter(({ state }) => state === "minecraft:air").length, 0);
    checkWalk(candidate, [32, 1, 24], { west_landing: [13, 5, 24], next_turn: [35, 9, 24], top: [35, 17, 24] });
  }
});

test("spiral clearance admits a low partial turn and rejects real clashes on repeated turns", async () => {
  const partial = await run(recipe({ ...spiral, turns: 0.75, rise: 2 }, spiralOptions));
  checkWalk(partial, [32, 1, 24], { top: [24, 3, 16] });

  const tight = await run(recipe({ ...spiral, rise: 10 }, spiralOptions));
  checkWalk(tight, [32, 1, 24], { first_turn: [32, 6, 24], top: [32, 11, 24] });
  for (const [turns, rise] of [[1, 4], [1.25, 6], [2, 9]]) for (const winding of [turns, -turns]) {
    await rejectsAtomically(recipe({ ...spiral, turns: winding, rise }, spiralOptions), /overlap reserved headroom at \(32,3,24\)/u);
  }
});

test("spiral start angles normalize large safe multiples of 90", async () => {
  for (const [angle, equivalent] of [[450, 90], [-450, 270], [9007199254740960, 9007199254740960 % 360]]) {
    const path = { ...spiral, turns: -0.75, rise: 6 };
    const expected = await run(recipe({ ...path, startAngle: equivalent }, spiralOptions));
    const candidate = await run(recipe({ ...path, startAngle: angle }, spiralOptions));
    assert.deepEqual(candidate.changes, expected.changes);
  }
});

const quarter = { ...spiral, turns: 0.25, innerRadius: 6, rise: 8 };

test("an exact flat spiral exit uses the earliest eligible straight row and leaves the rail opening clear", async () => {
  const candidate = await run(recipe({ ...quarter, landings: [{ y: 5, depth: 3 }] },
    { ...spiralOptions, rail: "oak_fence" }));
  assert.equal(occupied(candidate, p(34, 4, 30)).state, "minecraft:stone_slab[type=double,waterlogged=false]");
  assert.equal(occupied(candidate, p(32, 5, 30)), undefined);
  assert.match(occupied(candidate, p(34, 5, 31)).state, /^minecraft:oak_fence\[/u);
  checkWalk(candidate, [31, 1, 24], { east_exit: [34, 5, 30], top: [24, 9, 31] });
});

const wideSpiral = { ...spiral, turns: 0.25, innerRadius: 16, rise: 4 };
const wideSpiralOptions = { width: 3, tread: "stone", rail: "oak_fence" };

test("a wide spiral exits at the first row whose entire entrance is flat", async () => {
  const candidate = await run(recipe({ ...wideSpiral, landings: [{ y: 2, depth: 3 }] }, wideSpiralOptions));
  assert.match(occupied(candidate, p(42, 1, 33)).state, /^minecraft:stone_stairs\[/u);
  for (const z of [34, 35, 36]) {
    assert.equal(occupied(candidate, p(45, 1, z)).state, "minecraft:stone");
    assert.equal(occupied(candidate, p(43, 2, z)), undefined);
  }
  assert.match(occupied(candidate, p(45, 2, 33)).state, /^minecraft:oak_fence\[/u);
  checkWalk(candidate, [42, 1, 24], { east_exit: [45, 2, 35] });
  checkWalk(candidate, [45, 2, 35], { top: [24, 5, 42] });
});

test("wide spiral landing errors list only heights with a fully flat entrance", async () => {
  for (const y of [2, 99]) {
    const message = new RegExp(`Spiral landing ${y} needs a flat row on a straight side\\. Eligible heights: 1, 7, 13\\.$`, "u");
    await rejectsAtomically(recipe({ ...wideSpiral, rise: 12, landings: [{ y, depth: 3 }] }, wideSpiralOptions), message);
  }
});

for (const { endpoint, feet, min, max, count, entry, target } of [
  { endpoint: "base", feet: 1, min: [42, 0, 23], max: [45, 0, 25], count: 203, entry: [45, 1, 24], target: [24, 5, 42] },
  { endpoint: "top", feet: 5, min: [23, 3, 42], max: [25, 4, 45], count: 211, entry: [42, 1, 24], target: [24, 5, 45] },
]) {
  test(`a wide spiral retains the baseline ${endpoint} midpoint with an exact write mask`, async () => {
    const options = { width: 3, tread: "stone" };
    const coil = await run(recipe(wideSpiral, options));
    const expected = new Map(coil.changes.map(cell => [key(cell), cell]));
    for (let x = min[0]; x <= max[0]; x++) for (let y = min[1]; y <= max[1]; y++) for (let z = min[2]; z <= max[2]; z++) {
      const position = p(x, y, z);
      expected.set(key(position), block(position));
    }
    const writeMask = new Set(expected.keys());
    const input = { ...request, scope: { ...request.scope, writeMask } };
    const candidate = await run(recipe({ ...wideSpiral, landings: [{ y: feet, depth: 3 }] }, options), input);
    assert.equal(candidate.changes.length, count);
    assert.deepEqual(new Map(candidate.changes.map(cell => [key(cell), cell])), expected);
    checkWalk(candidate, entry, { landing: target }, input);
  });
}

test("a spiral midpoint takes priority over earlier eligible rows at the same height", async () => {
  const path = { ...spiral, turns: 0.75, rise: 2, landings: [{ y: 1, depth: 3 }] };
  const candidate = await run(recipe(path, spiralOptions));
  assert.ok(occupied(candidate, p(24, 0, 35)));
  assert.equal(occupied(candidate, p(35, 0, 24)), undefined);
  checkWalk(candidate, [32, 1, 24], { south_exit: [24, 1, 35] });
});

const gate = p(12, 5, 6);
const gateAbove = p(12, 6, 6);
const permit = { apertureId: "own", hostPartId: "shell", baseMarker: "base", purpose: "stairwell", boxes: [box(gate, gateAbove)] };
const namedCode = recipe(straight, { ...straightOptions, carve: { apertureId: permit.apertureId } });

function locked({ permits = [permit], host = permit.hostPartId, blockers = [block(gate), block(gateAbove)],
  visible = blockers, shellBaseline, scope = {} } = {}) {
  const sideWall = Array.from({ length: 7 }, (_, y) => block(p(12, y, 7)));
  return { ...request, shellBaseline, scope: { ...request.scope, blocks: [...visible, ...sideWall], ...scope },
    scene: { ...request.scene, shellLock: { baseMarker: "base", partIds: [...new Set([permit.hostPartId, host])] },
      ownership: [owner(host, [...blockers, ...sideWall]), ...(host === permit.hostPartId ? [] : [owner(permit.hostPartId, [])])],
      interior: { ...interior, permits } } };
}

test("named permits remove only occupied headroom cells and survive ordinary and replacing re-execution", async () => {
  const fixture = locked({ shellBaseline: { source: "shell_lock", marker: "base" } });
  const envelope = [box(p(3, 0, 0), projectBounds.max)];
  const traffic = { ...guide, boxes: envelope };
  const mass = { ...traffic, guideId: "mass", kind: "mass" };
  const floor = { ...traffic, guideId: "floor", kind: "floor", boxes: [box(p(12, 0, 6), p(12, 6, 7))] };
  const macro = { front: "-x", guides: [mass, floor], storeys: [] };
  const ownership = fixture.scene.ownership.map(part => ({ ...part, guideId: floor.guideId }));
  const layout = { ...fixture.scene.interior, guides: [traffic], portals: [
    { portalId: "approach", from: "outside", to: traffic.guideId, position: interior.entry, facing: "+x" },
  ] };
  const approved = validateInteriorLayoutSpec(layout, { size, macro, shellLock: fixture.scene.shellLock, ownership });
  const input = { ...fixture, scene: { ...fixture.scene, macro, ownership, guides: [mass, floor, traffic], interior: approved } };
  const passed = await run(namedCode, input);
  assert.deepEqual(passed.changes.filter(({ state }) => state === "minecraft:air"), [block(gate, "air"), block(gateAbove, "air")]);
  assert.equal(passed.shellConflictDiff, undefined);
  assert.equal(occupied(passed, p(12, 4, 6)).state, "minecraft:stone_slab[type=double,waterlogged=false]");
  assert.equal(occupied(passed, p(12, 6, 7)), undefined);
  assert.equal(occupied(passed, p(12, 7, 6)), undefined);
  checkWalk(passed, [3, 1, 6], { permit_landing: [12, 5, 6], top: [15, 5, 6] }, input);
  const overbroad = { ...layout, permits: [{ ...permit, boxes: [box(p(12, 4, 6), p(12, 7, 6))] }] };
  assert.throws(() => validateInteriorLayoutSpec(overbroad, { size, macro, shellLock: input.scene.shellLock, ownership }), /outside the host's owned cells/u);
  assert.deepEqual((await run(namedCode, { ...input, scene: { ...input.scene, interior: overbroad } })).changes, passed.changes);
  const next = apply(input, passed);
  for (const replacePart of [false, true]) {
    const repeated = await run(namedCode, { ...next, replacePart });
    assert.deepEqual(repeated.changes, []);
    assert.equal(repeated.shellConflictDiff, undefined);
    assert.deepEqual(repeated.ownership.map(({ partId, spans }) => [partId, spans]), passed.ownership.map(({ partId, spans }) => [partId, spans]));
  }
});

test("default and explicit none ignore scope carve, and own cannot open a shell", async () => {
  const input = locked({ shellBaseline: { source: "shell_lock", marker: "base" } });
  for (const carve of [undefined, "none", "own"]) {
    const source = recipe(straight, { ...straightOptions, carve });
    await rejectsAtomically(`voxel.scope(${JSON.stringify(projectBounds)}, {carve:"own"}, () => {
      ${source} });`, /Stair headroom is blocked at \(12,5,6\)/u, input);
  }
});

test("named permits require current ownership, matching markers, precise boxes, and untouched host cells", async () => {
  const narrowerPermit = { ...permit, boxes: [box(gate)] };
  for (const [input, error] of [
    [locked({ permits: [{ ...permit, baseMarker: "stale" }] }), /Invalid or stale aperture permit/u],
    [locked({ host: "wrong_host" }), /does not match the visible locked host/u],
    [locked({ permits: [narrowerPermit] }), /outside aperture/u],
    [locked({ visible: [block(gate, "bricks"), block(gateAbove)] }), /user edit or stale ownership/u],
    [locked({ visible: [{ ...block(gate), entity: new Uint8Array([1]) }, block(gateAbove)],
      shellBaseline: { source: "shell_lock", marker: "base" } }), /protected block entity/u],
  ]) await rejectsAtomically(namedCode, error, input);
  const covered = `voxel.carve("own",12,5,6); voxel.block(12,5,6,"bricks"); ${namedCode}`;
  await rejectsAtomically(covered, /does not match the visible locked host/u, locked());
});

test("own releases only the active part and checks the visible lower layer", async () => {
  const obstruction = block(gate, "glass");
  const owned = under => ({ ...request, scope: { ...request.scope, blocks: [obstruction] },
    scene: { ...request.scene, ownership: [owner(request.partId, [obstruction], under)] } });
  const carve = recipe(straight, { ...straightOptions, carve: "own" });
  await rejectsAtomically(carve, /Stair headroom is blocked/u, owned([{ partId: "wall", state: "minecraft:stone", priority: -1 }]));
  const own = owned();
  const passed = await run(carve, own);
  assert.deepEqual(occupied(passed, gate), block(gate, "air"));
  checkWalk(passed, [3, 1, 6], { landing: [12, 5, 6], top: [15, 5, 6] }, own);
});

test("headroom includes the actual lift on an ascending edge and preserves an upper half outside the sweep", async () => {
  const slabPath = { from: [3, 1, 12], to: [17, 5, 12] };
  const slabCode = recipe(slabPath, { ...straightOptions, tread: "stone_slab", headroom: 2, carve: "own" });
  const overhead = [11, 12].map(x => block(p(x, 5, 12), "stone_slab[type=top,waterlogged=false]"));
  const supportWall = Array.from({ length: 6 }, (_, y) => block(p(11, y, 13)));
  const input = { ...request, scope: { ...request.scope, blocks: [...overhead, ...supportWall] },
    scene: { ...request.scene, ownership: [owner(request.partId, overhead)] } };
  const slab = await run(slabCode, input);
  assert.equal(occupied(slab, overhead[0]), undefined);
  assert.deepEqual(occupied(slab, overhead[1]), block(overhead[1], "air"));
  checkWalk(slab, [3, 1, 12], { half_tread: [11, 3, 12], top: [20, 5, 12] }, input, false);

  const approaching = block(p(5, 3, 6), "stone_slab[type=bottom,waterlogged=false]");
  await assert.rejects(run(recipe(straight, { ...straightOptions, headroom: 2 }),
    { scope: { ...request.scope, blocks: [approaching] } }), /Stair headroom is blocked at \(5,3,6\)/u);
});

test("stair placements and removals respect guide gaps, exact masks, priority and circulation reservations", async () => {
  const empty = await run(code);
  const all = new Set(empty.changes.map(key));
  const maskGap = new Set(all);
  maskGap.delete(key(p(6, 1, 6)));
  for (const writeRange of [null, projectBounds]) {
    await rejectsAtomically(code, /active write selection/u, { ...request,
      scope: { ...request.scope, writeRange, writeMask: maskGap } }, p(3, 0, 6));
  }
  const input = locked({ scope: { writeMask: new Set([...all, key(gate)]) } });
  await rejectsAtomically(namedCode, /Position \(12,6,6\) is outside the active write selection/u, input, p(3, 0, 6));
  assert.deepEqual((await run(code, { scope: { ...request.scope, writeMask: all } })).changes, empty.changes);
  const split = { ...guide, guideId: "split", boxes: [box(p(0, 0, 0), p(5, 33, 51)), box(p(7, 0, 0), p(51, 33, 51))] };
  await rejectsAtomically(`voxel.scope("split", () => { ${code} });`, /outside the active voxel scope/u,
    { ...request, scene: { ...request.scene, guides: [guide, split] } });
  const otherBlock = block(p(6, 1, 6), "bricks");
  await rejectsAtomically(code, /Equal-priority ownership conflict/u, { ...request, scope: { ...request.scope, blocks: [otherBlock] },
    scene: { ...request.scene, ownership: [owner("neighbor", [otherBlock])] } });
  const clearances = [{ boxes: [box(p(6, 1, 6))] }];
  assert.ok((await run(code, { scene: { ...request.scene, interior: { ...interior, clearances } } })).changes.length);
  const slabCode = recipe({ from: [3, 1, 12], to: [17, 5, 12] }, { ...straightOptions, tread: "stone_slab" });
  await rejectsAtomically(slabCode, /reserved for circulation/u, { ...request,
    scene: { ...request.scene, interior: { ...interior, clearances: [{ boxes: [box(p(6, 1, 12))] }] } } });
  await rejectsAtomically(recipe(straight, { ...straightOptions, rail: "oak_fence" }), /reserved for circulation/u, { ...request,
    scene: { ...request.scene, interior: { ...interior, clearances: [{ boxes: [box(p(6, 2, 5))] }] } } });
});

test("locked and imported shell placements stay protected even in an approved shell review", async () => {
  const tread = p(6, 1, 6);
  const shell = block(tread, "bricks");
  await rejectsAtomically(code, /locked or imported shell/u, locked({ blockers: [shell], shellBaseline: { source: "shell_lock", marker: "base" } }));
  const imported = { ...request, allowOverwriteUnowned: true, scope: { ...request.scope, blocks: [shell] },
    scene: { ...request.scene, importedShellMarker: "base" } };
  for (const shellBaseline of [undefined, { source: "imported_shell", marker: "base" }]) {
    await rejectsAtomically(code, /locked or imported shell/u, { ...imported, shellBaseline });
  }
  const approved = { ...imported, shellBaseline: { source: "imported_shell", marker: "base" } };
  const legacy = await run('voxel.block(6,1,6,"glass");', approved);
  assert.deepEqual(legacy.shellConflictDiff.cells.map(({ position }) => position), [tread]);
  const obstruction = block(gate);
  const obstructed = { ...approved, scope: { ...approved.scope, blocks: [obstruction] } };
  await rejectsAtomically(recipe(straight, { ...straightOptions, carve: "own" }), /Stair headroom is blocked/u, obstructed);
  await rejectsAtomically(namedCode, /Invalid or stale aperture permit/u, obstructed);
});

test("protected user edits and entities are never silently replaced by stair geometry", async () => {
  const first = await run(code);
  const prior = apply(request, first);
  const changed = (replacement) => ({ ...prior.scope, blocks: prior.scope.blocks.map(cell =>
    key(cell) === key(replacement) ? replacement : cell) });
  const edited = block(p(6, 1, 6), "bricks");
  await rejectsAtomically(code, /user edit or stale ownership/u, { ...prior, scope: changed(edited) });
  await rejectsAtomically(code, /Stair placement was blocked/u, { ...prior, scope: changed(edited), replacePart: true });
  const entity = { ...block(p(6, 1, 6), "chest"), entity: new Uint8Array([1]) };
  await rejectsAtomically(code, /protected block entity/u, { ...request, scope: { ...request.scope, blocks: [entity] }, allowOverwriteUnowned: true });
});

test("auto-connecting a scoped rail does not edit an existing neighbor outside the scope", async () => {
  const neighbor = block(p(6, 2, 4), "oak_fence");
  const input = { ...request, autoConnect: true, scope: { ...request.scope, blocks: [neighbor] },
    scene: { ...request.scene, ownership: [owner(request.partId, [neighbor])] } };
  const scope = box(p(0, 0, 5), p(24, 10, 10));
  const source = recipe({ from: [3, 1, 1], to: [12, 5, 1] }, { ...straightOptions, rail: { left: "oak_fence" } });
  const candidate = await run(`voxel.scope(${JSON.stringify(scope)}, () => { ${source} });`, input);
  assert.equal(occupied(candidate, neighbor), undefined);
  assert.match(occupied(candidate, p(6, 2, 5)).state, /north=true/u);
});

test("invalid stair calls and representative resource bounds reject atomically", async () => {
  const invalid = [
    [recipe({ from: [3, 1, 6], to: [12, 5, 7] }), /cardinal axis/u],
    [recipe({ from: [3, 1, 6], to: [3, 2, 6] }), /cardinal axis/u],
    [recipe({ from: [3, 1, 6], to: [8, 6, 6] }), /too steep/u],
    [recipe({ from: [8, 6, 6], to: [3, 1, 6] }), /too steep/u],
    [recipe([[3, 1, 6], [12, 5, 6], [3, 9, 6]]),
      /treads overlap at different elevations or orientations at \(10,4,6\).*lateral landing leg/u],
    [recipe([[3, 1, 6], [12, 5, 6], [8, 6, 6]], { width: 1, tread: "stone" }),
      /overlap reserved headroom at \(8,4,6\).*lateral landing leg/u],
    [recipe(Array.from({ length: 34 }, (_, i) => [i, 1, 6])), /waypoint count/u],
    [recipe(straight, { ...straightOptions, width: 33 }), /Stair width/u],
    [recipe(straight, { ...straightOptions, headroom: 1 }), /Stair headroom/u],
    [recipe(straight, { ...straightOptions, carve: "aperture" }), /stair carve must be an object/u],
    [recipe(straight, { ...straightOptions, pitch: 1 }), /Unknown stair options field pitch/u],
    [recipe(straight, { ...straightOptions, landingState: "oak_fence" }), /needs a full cube/u],
    [recipe({ ...spiral, turns: 0.2 }), /Spiral quarter turns/u],
    [recipe({ ...spiral, startAngle: 45 }), /Spiral start angle/u],
    [recipe({ ...quarter, landings: [{ y: 2, depth: 3 }] }), /landing 2 needs a flat row.*Eligible heights: 1, 5, 9\./u],
    [recipe({ ...quarter, landings: [{ y: 40, depth: 3 }] }), /landing 40 needs a flat row.*Eligible heights: 1, 5, 9\./u],
    [recipe({ ...quarter, landings: [{ y: 5, depth: 3 }, { y: 5, depth: 4 }] }), /Duplicate spiral landing height 5/u],
    [recipe({ ...quarter, landings: [{ y: 9, depth: 3 }] }), /top already has an exit/u],
    [recipe({ ...spiral, rise: 128, innerRadius: 128, turns: 8 }, { ...straightOptions, width: 32 }), /131072-cell planning budget/u],
    [recipe({ ...spiral, turns: 1, rise: 8, innerRadius: 53, landings: [{ y: 1, depth: 14 }, { y: 5, depth: 14 }] },
      { width: 32, tread: "stone" }), /131072-cell planning budget/u],
    [recipe([[5, 1, 5], [15, 2, 5], [15, 3, 15], [5, 3, 15], [5, 3, 5]], { width: 1, tread: "stone", carve: "own" }), /overlap reserved headroom/u],
    [`voxel.transformed({x:0,y:0,z:0},{pitch:90},()=>{ ${code} });`, /upright, cardinal cell frame/u],
    [`voxel.transformed({x:0,y:0,z:0},{yaw:45},()=>{ ${code} });`, /upright, cardinal cell frame/u],
  ];
  for (const [source, error] of invalid) await rejectsAtomically(source, error);
  let visits = 0, writes = 0;
  assert.throws(() => stairRun({ materials: workflowMaterials(), groundY: 0,
    visit() { if (++visits > 30) throw new RangeError("Test stair visit budget exhausted."); },
    place() { writes++; return true; }, read: () => "minecraft:air", clear: () => "minecraft:air", assertAperture() {},
  }, { from: [3, 1, 6], to: [48, 5, 6] }, { width: 8, tread: "stone" }), /visit budget exhausted/u);
  assert.equal(writes, 0);
});

test("stair numeric fields reject null and nonfinite values at the host and through the guest bridge", async () => {
  const host = { materials: workflowMaterials(), groundY: 0, visit() {}, place() { assert.fail("Unexpected stair write."); },
    read: () => "minecraft:air", clear: () => "minecraft:air", assertAperture() {} };
  const template = { path: { ...quarter, landings: [{ y: 5, depth: 3 }] },
    options: { ...straightOptions, rail: { left: "oak_fence" } } };
  const fields = [
    ["options.width", /Stair width/u],
    ["options.headroom", /Stair headroom/u],
    ["options.landingDepth", /Stair landing depth/u],
    ["options.rail.height", /Stair rail height/u],
    ["options.exit.depth", /Stair exit depth/u],
    ["path.center.x", /Stair coordinate/u],
    ["path.baseY", /Stair coordinate/u],
    ["path.rise", /Spiral rise/u],
    ["path.innerRadius", /Spiral inner radius/u],
    ["path.turns", /Spiral (?:turns|quarter turns)/u],
    ["path.startAngle", /Spiral start angle/u],
    ["path.landings.0.y", /Stair coordinate/u],
    ["path.landings.0.depth", /Stair exit depth/u],
  ];
  for (const [field, error] of fields) for (const value of [NaN, Infinity, null]) {
    const fixture = structuredClone(template);
    const parts = field.split(".");
    const name = parts.pop();
    parts.reduce((object, property) => object[property], fixture)[name] = value;
    assert.throws(() => stairRun(host, fixture.path, fixture.options), error);
    const access = [...parts, name].map(name => `[${JSON.stringify(name)}]`).join("");
    await rejectsAtomically(`const fixture = ${JSON.stringify(template)}; fixture${access} = ${value};
      voxel.stairRun(fixture.path, fixture.options);`, error);
  }
});

test("stair conflict diagnostics use the host's mapped world coordinates", () => {
  const host = { materials: workflowMaterials(), groundY: 0, visit() {},
    world: local => p(27 - local.x, local.y + 2, local.z + 3),
    place() { assert.fail("Unexpected stair write."); },
    read: () => "minecraft:air", clear: () => "minecraft:air", assertAperture() {} };
  const start = [3, 1, 6], turn = [12, 5, 6];
  const options = { width: 1, tread: "stone" };
  assert.throws(() => stairRun(host, [start, turn, [3, 9, 6]], options),
    /treads overlap.*at \(17,6,9\).*lateral landing leg/u);
  assert.throws(() => stairRun(host, [start, turn, [8, 6, 6]], options),
    /overlap reserved headroom at \(19,6,9\).*lateral landing leg/u);
});

test("a wide run just below the planning ceiling retains all tread rows", async () => {
  const size = { width: 700, height: 130, length: 70 };
  const bounds = box(p(0, 0, 0), p(699, 129, 69));
  const candidate = await run(recipe({ from: [3, 1, 35], to: [680, 120, 35] }, {
    width: 32, tread: "stone", headroom: 4, landingDepth: 2,
  }), { scope: { ...request.scope, size, projectBounds: bounds }, scene: { guides: [{ ...guide, boxes: [bounds] }], ownership: [] } });
  assert.equal(candidate.changes.filter(({ state }) => state.includes("_stairs[")).length, 119 * 32);
  assert.equal(occupied(candidate, p(680, 119, 51)).state, "minecraft:stone");
  assert.ok(candidate.changes.length > 40_000);
});
