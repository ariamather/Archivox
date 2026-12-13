import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { compileWorkflowCandidate } from "../../packages/workflow-kernel/src/agentProgramsV2Compiler.ts";
import { fieldCell, nominatePairedTops, planFieldShell } from "../../packages/workflow-kernel/src/primitives/fieldShellPlan.ts";
import { readFieldShellSource } from "../../packages/workflow-kernel/src/primitives/fieldShellSource.ts";
import { preflightPairedTops, verifyFieldShell } from "../../packages/workflow-kernel/src/primitives/fieldShellVerify.ts";
import { readProgramExample } from "../../packages/workflow-kernel/src/programExamples.ts";
import { bindWorkflowPalette } from "../../packages/workflow-kernel/src/workflowPalette.ts";

const p = (x, y, z) => ({ x, y, z });
const key = ({ x, y, z }) => `${x},${y},${z}`;
const box = (min, max = min) => ({ min, max });
const bounds = box(p(0, 0, 0), p(159, 159, 159));
const scope = { size: { width: 160, height: 160, length: 160 }, projectBounds: bounds, blocks: [], writeRange: null };
const guide = { guideId: "field", kind: "mass", name: "Field", boxes: [bounds] };
const scene = { guides: [guide], ownership: [] };
const request = { engine: "scoped_v2", nodeId: "build.whole", partId: "roof", guideId: guide.guideId, scope, scene,
  projectId: "field-shell", baseMarker: "base", baseGeneration: 3, phase: "whole", seed: 42 };
const rectangle = (x0, z0, x1, z1) => [[x0, z0], [x1, z0], [x1, z1], [x0, z1]];
const roof = { footprint: rectangle(3, 4, 16, 13),
  surface: { kind: "hip", ridgeAxis: "x", eaveY: 7, rise: 4, cornerLift: 0.8 } };
const faces = { outer: "stone_bricks", side: "andesite", soffit: "calcite", ridge: "chiseled_stone_bricks" };
const forms = { faces, finish: { mode: "forms" } };
const op = (source = roof, options = { faces }) => `voxel.fieldShell(${JSON.stringify(source)},${JSON.stringify(options)});`;
const run = (code, inputs, options) => compileWorkflowCandidate({ ...request, code, ...inputs }, options);
const block = (position, state = "bricks") => ({ ...position, state: `minecraft:${state}` });
const idMap = candidate => new Map(candidate.changes.map(cell => [key(cell), cell.state]));
const has = (candidate, position) => candidate.changes.some(cell => key(cell) === key(position));
const partial = state => /_(?:stairs|slab)\[/.test(state);
const owner = (partId, cells, priority = 0) => ({ partId, guideId: request.guideId, engineVersion: "scoped_v2", seed: 0,
  inputHash: "fixture", historyMarker: "base", spans: cells.map(({ x, y, z, state }) =>
    ({ start: p(x, y, z), length: 1, state, priority, under: [{ state: "minecraft:air" }] })) });
const neighbors = ([x, y, z]) => [[x-1,y,z],[x+1,y,z],[x,y-1,z],[x,y+1,z],[x,y,z-1],[x,y,z+1]];

function flood(start, allowed) {
  const queue = [start], seen = new Set([start.join(",")]);
  for (let i = 0; i < queue.length; i++) for (const next of neighbors(queue[i])) {
    const id = next.join(",");
    if (seen.has(id) || !allowed(next, id)) continue;
    seen.add(id);
    queue.push(next);
  }
  return seen;
}

function outsideAir(candidate, [x0, y0, z0], [x1, y1, z1], cap = () => false) {
  const seals = new Set(candidate.changes.filter(({ state }) => !partial(state)).map(key));
  const first = [...seals][0].split(",").map(Number);
  assert.equal(flood(first, (_at, id) => seals.has(id)).size, seals.size);
  return flood([x0, y1, z0], ([x, y, z], id) => x0 <= x && x <= x1 && y0 <= y && y <= y1 && z0 <= z && z <= z1 &&
    !cap([x, y, z]) && !seals.has(id));
}

async function rejectsAtomically(code, expected, inputs, options) {
  const snapshot = structuredClone(inputs);
  const diagnostics = [];
  await assert.rejects(run(`try { ${code} } catch {} voxel.block(1,1,1,"stone");`, inputs,
    { ...options, onDiagnostics: stats => diagnostics.push(stats) }), expected);
  assert.deepEqual(inputs, snapshot);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual((await run('voxel.block(1,1,1,"stone");')).changes.map(key), ["1,1,1"]);
}

test("fieldShell preserves an opaque, face-connected roof across hip/gable shoulders and both kinds of opening", async () => {
  const source = { ...roof, upperGables: [{ xz: [7, 6, 11, 11],
    surface: { kind: "profiledGable", ridgeAxis: "x", eaveY: 10, profile: [[0, 0], [.5, 3], [1, 0]], depthRise: 2 } }],
    openings: [{ kind: "rect", xz: [5, 6, 6, 7] }, { kind: "upper", xz: [12, 7, 14, 9] }] };
  const upper = block(p(12, 10, 7));
  const inputs = { scope: { ...scope, blocks: [upper] } };
  const full = await run(op(source), inputs), finished = await run(op(source, forms), { ...inputs, autoConnect: true });
  assert.deepEqual(full.changes, (await run(op(source, { faces, finish: { mode: "full" } }), inputs)).changes);
  assert.deepEqual(full.changes.map(key), finished.changes.map(key));
  assert.ok(finished.changes.some(({ state }) => /_(?:stairs|slab)\[/.test(state)));
  const fullMap = idMap(full), opaque = new Set(finished.changes.filter(({ state }) => !/_(?:stairs|slab)\[/.test(state)).map(key));
  const first = [...opaque][0].split(",").map(Number);
  assert.equal(flood(first, (_position, id) => opaque.has(id)).size, opaque.size);
  for (const cell of finished.changes) if (!opaque.has(key(cell))) assert.ok(opaque.has(key(p(cell.x, cell.y - 1, cell.z))));
  assert.equal(fullMap.get("9,14,8"), "minecraft:chiseled_stone_bricks");
  assert.ok(fullMap.has("7,9,8"), "the raised gable should reach the adjoining roof shoulder");
  assert.ok([...fullMap.values()].includes("minecraft:calcite"));
  assert.ok([...fullMap.values()].includes("minecraft:andesite"));
  assert.ok(full.changes.every(({ x, z }) => (x !== 5 || z !== 6) && (x < 12 || x >= 14 || z < 7 || z >= 9)));
  // Close the room and the exact ports independently. Opaque backing must stop exterior air.
  const cap = ([x,y,z]) => y === 2 || ((x === 2 || x === 16) && y < 7) || ((z === 3 || z === 13) && y < 7) ||
    (x === 5 && z === 6) || (x >= 12 && x < 14 && z >= 7 && z < 9);
  const outside = flood([2, 17, 3], ([x,y,z], id) => x >= 2 && x <= 16 && y >= 2 && y <= 17 && z >= 3 && z <= 13 &&
    !cap([x,y,z]) && !opaque.has(id));
  assert.ok(!outside.has("9,4,8"));
  await assert.rejects(run(op(source) + 'voxel.block(12,10,7,"stone");', { ...inputs, allowOverwriteUnowned: true }), /upper opening changed/);
  await assert.rejects(run(op(source), { ...inputs, replacePart: true, scene: { ...scene, ownership: [owner("roof", [upper])] } }),
    /opening.*affected by replacePart/);
  await assert.rejects(run(op(source) + 'voxel.block(5,8,6,"stone");', inputs), /reserved air is obstructed/);
  await assert.rejects(run(op(source), { scope: { ...scope, blocks: [block(p(5, 8, 6))] } }), /reserved air is obstructed/);
});

test("glass roof and stained-glass island retain collision seals across roles and finishes", async () => {
  const palette = await bindWorkflowPalette({ roles: ["@glazing", "@masonry"] },
    { "@glazing": "minecraft:glass", "@masonry": "minecraft:stone_bricks" });
  const options = { faces: { outer: "@glazing.block" } };
  const full = await run(op(roof, options), { palette, autoConnect: true });
  assert.ok(full.changes.every(({ state }) => state === "minecraft:glass"));
  const owned = await run(op(roof, options), { palette, scope: { ...scope, blocks: full.changes },
    scene: { ...scene, ownership: [owner(request.partId, full.changes)] } });
  assert.deepEqual(owned.changes, []);
  const cap = ([x, y, z]) => y === 2 || ((x === 2 || x === 16 || z === 3 || z === 13) && y < 7);
  assert.ok(!outsideAir(full, [2, 2, 3], [16, 16, 13], cap).has("9,4,8"));
  const stats = [];
  const finished = { ...options, finish: { mode: "forms" } };
  assert.deepEqual((await run(op(roof, finished), { palette }, { onDiagnostics: row => stats.push(row) })).changes, full.changes);
  assert.equal(stats[0].materialReasons.missing_form, 2);
  assert.ok(stats[0].fallbackReasons.unavailable > 0);
  await rejectsAtomically(op(roof, { ...finished, finish: { mode: "forms", strict: true } }), /lacks required catalog forms/, { palette });
  const readOnly = { ...palette, roles: palette.roles.map(role => ({ ...role, writable: false })) };
  await rejectsAtomically(op(roof, options), /no writable binding/, { palette: readOnly });

  const island = { footprint: rectangle(3, 4, 16, 13), surface: {
    kind: "heightPair", top: [[9, 9], [9, 9]], bottom: [[3, 3], [3, 3]],
  } };
  const glazing = await run(op(island, { faces: { outer: "blue_stained_glass" } }));
  assert.ok(glazing.changes.every(({ state }) => state === "minecraft:blue_stained_glass"));
  assert.ok(!outsideAir(glazing, [2, 2, 3], [16, 10, 13]).has("9,5,8"));
  const mixed = await run(op(island, { faces: { outer: "tinted_glass", soffit: "blue_stained_glass", side: "@masonry" } }), { palette });
  const mixedStates = idMap(mixed);
  assert.equal(mixedStates.get("9,8,8"), "minecraft:tinted_glass");
  assert.equal(mixedStates.get("9,3,8"), "minecraft:blue_stained_glass");
  assert.equal(mixedStates.get("3,5,8"), "minecraft:stone_bricks");
  assert.ok(!outsideAir(mixed, [2, 2, 3], [16, 10, 13]).has("9,5,8"));
  await rejectsAtomically(op(island, { faces: { outer: "blue_stained_glass" } }) + 'voxel.block(3,5,8,"glass_pane");',
    /Protected placement changed/, { autoConnect: true });
});

test("field sources have deterministic cardinal samples and reject ambiguous or malformed input", async () => {
  const gable = readFieldShellSource({ ...roof, surface: { kind: "profiledGable", eaveY: 7, ridgeAxis: "x",
    profile: [[0, 0], [.5, 4], [1, 0]], depthRise: -2 } }, () => {});
  assert.equal(gable.top(8, 8), 11 - (5.5 / 13) * 2);
  assert.equal(gable.top(12, 8), 11 - (9.5 / 13) * 2);
  assert.ok(Math.abs(gable.top(4, 6) - gable.top(8, 6) - 8 / 13) < 1e-12);
  const pyramid = { ...roof, footprint: rectangle(3, 4, 12, 13) };
  const red = await run(op(pyramid, forms));
  const yaws = [[90, false, ({ x, y, z }) => p(30-z, y, 25+x)], [0, true, ({ x, y, z }) => p(30-x,y,25+z)]];
  for (const [yaw, mirrorX, world] of yaws) {
    const transformed = await run(`voxel.transformed({x:30,y:0,z:25},{yaw:${yaw},mirrorX:${mirrorX}},()=>{${op(pyramid, forms)}});`);
    assert.deepEqual(transformed.changes.map(key).sort(), red.changes.map(world).map(key).sort());
  }
  const apexes = red.changes.filter(({ state }) => state === "minecraft:chiseled_stone_bricks");
  assert.deepEqual(apexes.map(key), ["7,10,8"]);
  await assert.rejects(run(`voxel.transformed({x:30,y:0,z:25},{yaw:45},()=>{${op()}});`), /upright, cardinal/);
  for (const [bad, error] of [
    [{ ...roof, surface: { ...roof.surface, ridgeAxis: "z" } }, /long footprint axis/],
    [{ ...roof, surface: { ...roof.surface, cornerLift: null } }, /cornerLift/],
    [{ ...roof, footprint: [[3, 4], [16, 4], [3, 13], [16, 13]] }, /cyclic order/],
    [{ ...roof, surface: { kind: "profiledGable", ridgeAxis: "x", eaveY: 7, profile: [[0, 0], [0, 3], [1, 0]] } }, /strictly increasing/],
    [{ ...roof, openings: [{ kind: "rect", xz: [4, 5, 8, 9] }, { kind: "upper", xz: [7, 6, 10, 11] }] }, /must be disjoint/],
    [{ ...roof, openings: [{ kind: "rect", xz: [4, 5, 18, 9] }] }, /within the footprint/],
  ]) await assert.rejects(run(`try { ${op(bad)} } catch {} voxel.block(1,1,1,"stone");`), error);
});

test("a heightPair paints underneath and along a rift while leaving an enclosed deep interior", async () => {
  const source = { footprint: rectangle(3, 4, 16, 13), surface: { kind: "heightPair",
    top: [[12, 13, 12], [13, 15, 13], [12, 13, 12]], bottom: [[7, 5, 7], [5, 3, 5], [7, 5, 7]] },
    openings: [{ kind: "rect", xz: [8, 4, 11, 7] }] };
  const candidate = await run(op(source)), solid = idMap(candidate);
  // Complete candidate bytes captured on 4228019 before adding paired fitting.
  assert.equal(createHash("sha256").update(JSON.stringify(candidate)).digest("hex"),
    "0d27a7b041a1f92a112951f1b5f2c671b7e8f9d03ed09d704b8fcda60d8cbc58");
  assert.equal(solid.get("9,3,8"), "minecraft:calcite");
  assert.equal(solid.get("9,14,8"), "minecraft:stone_bricks");
  assert.equal(solid.get("9,8,7"), "minecraft:andesite");
  assert.ok(!solid.has("9,8,6") && !solid.has("9,9,8"));
  const outside = flood([2, 2, 3], ([x, y, z], id) => x >= 2 && x < 17 && y >= 2 && y < 17 && z >= 3 && z < 14 && !solid.has(id));
  assert.ok(outside.has("9,8,6"));
  assert.ok(!outside.has("9,9,8"));
  const fitted = await run(op(source, forms));
  assert.equal(idMap(fitted).get("9,14,8"), "minecraft:stone_bricks");
  assert.ok(!outsideAir(fitted, [2, 2, 3], [16, 16, 13]).has("9,9,8"));
  await assert.rejects(run(op({ ...source, surface: { ...source.surface, bottom: [[2, 4], [6, 8]] } })), /matching dimensions/);
  await rejectsAtomically(op({ ...source, openings: [{ kind: "rect", xz: [8, 4, 11, 13] }] }, forms), /not face-connected/);
  await rejectsAtomically(op(source, forms) + 'voxel.block(9,9,8,"stone");', /reserved air is obstructed/);
});

test("heightPair quantizes exact rational heights and preserves near-integer differences in cardinal frames", async () => {
  const island = { footprint: rectangle(-9, -7, 10, 8), surface: { kind: "heightPair",
    top: [[11, 12, 13, 12, 11], [12, 15, 17, 16, 12], [12, 16, 18, 16, 12], [10, 12, 13, 13, 10]],
    bottom: [[8, 8, 8, 8, 8], [8, 5, 4, 5, 8], [8, 5, 3, 5, 8], [7, 7, 7, 7, 7]] },
    openings: [{ kind: "rect", xz: [-1, -7, 3, 1] }] };
  const local = readFieldShellSource(island, () => {});
  // At (-8,3), integer bilinear weights are [702, 324, 78, 36] over 1140.
  assert.equal((12 * 702 + 16 * 324 + 10 * 78 + 12 * 36) / 1140, 13);
  assert.deepEqual(local.interval(-8, 3), { low: 7, high: 13 });
  for (const [yaw, mirrorX, place] of [
    [0, false, (x, z) => [30+x, 30+z]],
    [90, false, (x, z) => [30-z, 30+x]],
    [0, true, (x, z) => [30-x, 30+z]],
  ]) {
    const result = await run(`voxel.transformed({x:30,y:0,z:30},{yaw:${yaw},mirrorX:${mirrorX}},()=>{${op(island)}});`);
    const [x, z] = place(-8, 3), states = idMap(result);
    assert.equal(states.get(key(p(x, 12, z))), "minecraft:stone_bricks");
    assert.equal(states.get(key(p(x, 7, z))), "minecraft:calcite");
    assert.ok(!states.has(key(p(x, 13, z))) && !states.has(key(p(x, 6, z))));
  }
  // The perturbed decimal knots move the weighted average by less than a double's ULP.
  for (const [topLeft, bottomLeft, low, high] of [
    [12.1, 7.1, 8, 13],
    [12.100000000000001, 7.099999999999999, 7, 14],
    [12.099999999999998, 7.100000000000001, 8, 13],
  ]) {
    const field = readFieldShellSource({ footprint: rectangle(-1, -1, 2, 2), surface: {
      kind: "heightPair", top: [[topLeft, 13.9], [12.3, 13.7]], bottom: [[bottomLeft, 8.9], [7.3, 8.7]],
    } }, () => {});
    assert.deepEqual(field.interval(0, 0), { low, high });
  }
  const negative = readFieldShellSource({ footprint: rectangle(-1, -1, 2, 2), surface: {
    kind: "heightPair", top: [[-1.9999999999999998, -2], [-2, -2]], bottom: [[-5.000000000000001, -5], [-5, -5]],
  } }, () => {});
  assert.deepEqual(negative.interval(0, 0), { low: -6, high: -1 });
});

const slopingPair = { footprint: rectangle(3, 4, 16, 13), surface: { kind: "heightPair",
  top: [[8.05, 8.89], [8.16, 8.95]], bottom: [[7.4, 7.4], [7.4, 7.4]] } };
const fitOverGlass = { ...forms, faces: { ...faces, soffit: "tinted_glass" } };

function topError({ x, y, z, state }) {
  const high = /facing=(north|east|south|west)/.exec(state)?.[1];
  let error = 0;
  for (const [u, v, sides] of [[.25, .25, ["west", "north"]], [.75, .25, ["east", "north"]],
    [.25, .75, ["west", "south"]], [.75, .75, ["east", "south"]]]) {
    const s = (x - 3 + u) / 13, t = (z - 4 + v) / 9;
    const target = (1 - s) * (1 - t) * 8.05 + s * (1 - t) * 8.89 + (1 - s) * t * 8.16 + s * t * 8.95;
    const height = !partial(state) || sides.includes(high) ? 1 : .5;
    error += Math.abs(y + height - target);
  }
  return error / 4;
}

test("paired upper forms improve four independent samples, mirror cardinally, and remain mandatory over glass", async () => {
  const stats = [];
  const finish = { ...fitOverGlass, finish: { mode: "forms", strict: true } };
  const full = await run(op(slopingPair, { faces: finish.faces }), undefined, { onDiagnostics: row => stats.push(row) });
  const fitted = await run(op(slopingPair, finish), undefined, { onDiagnostics: row => stats.push(row) });
  assert.deepEqual(fitted.changes.map(key), full.changes.map(key));
  assert.equal(full.changes.length, 13 * 9 * 2);
  const top = fitted.changes.filter(({ y }) => y === 8);
  const chosen = top.filter(({ state }) => partial(state));
  const fittedStates = idMap(fitted);
  assert.ok(chosen.length > 0);
  assert.ok(top.reduce((sum, cell) => sum + topError(cell), 0) <
    full.changes.filter(({ y }) => y === 8).reduce((sum, cell) => sum + topError(cell), 0));
  for (const cell of chosen) {
    assert.ok(topError(cell) < topError({ ...cell, state: "minecraft:stone_bricks" }));
    assert.equal(fittedStates.get(key(p(cell.x, cell.y - 1, cell.z))), "minecraft:tinted_glass");
  }
  assert.ok(outsideAir(fitted, [2, 6, 3], [16, 10, 13]).has("3,9,4"));
  assert.ok(stats[1].visits > stats[0].visits && stats[1].peakScratchBytes > stats[0].peakScratchBytes);
  assert.equal(stats[1].writes, stats[0].writes);
  assert.ok(stats[1].candidateTests > 0 && stats[1].candidateTests <= top.length * 5);

  const mirror = await run(`voxel.transformed({x:30,y:0,z:25},{mirrorX:true},()=>{${op(slopingPair, finish)}});`);
  const mirrored = idMap(mirror);
  for (const { x, y, z, state } of fitted.changes) {
    assert.equal(mirrored.get(key(p(30 - x, y, 25 + z))), state.replace(/facing=(east|west)/, (_, face) =>
      face === "east" ? "facing=west" : "facing=east"));
  }
  const auto = await run(op(slopingPair, finish), { autoConnect: true });
  assert.deepEqual(auto.changes.map(key), fitted.changes.map(key));
  const target = chosen[0];
  const mask = new Set(fitted.changes.map(key));
  mask.delete(key(target));
  const obstacle = block(target);
  await rejectsAtomically(op(slopingPair, finish), /active write selection/, { scope: { ...scope, writeMask: mask } });
  await rejectsAtomically(op(slopingPair, finish), /protected block entity/,
    { scope: { ...scope, blocks: [{ ...obstacle, entity: new Uint8Array([9]) }] } });
  await rejectsAtomically(op(slopingPair, finish), /Required protected placement was blocked/,
    { scope: { ...scope, blocks: [obstacle] }, scene: { ...scene, ownership: [owner("other", [obstacle], 5)] } });
  await rejectsAtomically(op(slopingPair, finish) + `voxel.block(${target.x},${target.y},${target.z},"glass");`,
    /Protected placement changed/, { autoConnect: true });
});

test("paired forms reject a connected stair whose final corner loses the fit improvement", async () => {
  const top = Array.from({ length: 6 }, () => Array(6).fill(8.75));
  const bottom = top.map(row => row.map(() => 7.4));
  top[3].splice(0, 3, 8.5, 8.73, 8.4);
  top[4].splice(0, 2, 8.5, 8.8254);
  const source = { ...slopingPair, surface: { kind: "heightPair", top, bottom } };
  const options = { ...forms, faces: { outer: "stone_bricks" } };
  const code = op(source, options);
  const target = p(5, 8, 10);
  const straight = idMap(await run(code, { autoConnect: false })).get(key(target));
  assert.match(straight, /facing=east,half=bottom,shape=straight/);

  // Independent quarter-point heights for the straight east stair and the outer-right corner.
  const heights = [8.738024, 8.762948, 8.760957, 8.793528];
  const error = samples => samples.reduce((sum, y, i) => sum + Math.abs(y - heights[i]), 0) / 4;
  const full = error([9, 9, 9, 9]);
  assert.ok(error([8.5, 9, 8.5, 9]) < full);
  assert.ok(error([8.5, 8.5, 8.5, 9]) > full);
  assert.ok(error([8.5, 9, 9, 9]) < full);
  const worse = /fieldShell paired top no longer improves on the full block at world \(5,8,10\)/;
  await rejectsAtomically(code, worse, { autoConnect: true });
  const corner = straight.replace("shape=straight", "shape=outer_right");
  await rejectsAtomically(code + `voxel.block(5,8,10,${JSON.stringify(corner)});`, worse, { autoConnect: false });
  const better = straight.replace("shape=straight", "shape=inner_right");
  const accepted = await run(code + `voxel.block(5,8,10,${JSON.stringify(better)});`, { autoConnect: false });
  assert.equal(idMap(accepted).get(key(target)), better);
});

test("paired forms preserve thin faces, steep joins, through-holes and upper stamps", async () => {
  const source = { ...slopingPair, surface: { kind: "heightPair",
    top: [[8.05, 8.4, 8.9, 13, 13.5], [8.16, 8.48, 8.95, 13, 13.8]],
    bottom: [[7.3, 7.4, 7.7, 7.9, 12.8], [7.3, 7.4, 7.7, 7.9, 12.8]] },
    openings: [{ kind: "rect", xz: [5, 6, 6, 7] }, { kind: "upper", xz: [8, 9, 9, 10] }] };
  const inputs = { scope: { ...scope, blocks: [block(p(8, 9, 9))] }, autoConnect: true };
  const full = await run(op(source), inputs), fitted = await run(op(source, forms), inputs);
  assert.deepEqual(fitted.changes.map(key), full.changes.map(key));
  const at = idMap(fitted);
  for (const pos of [p(15, 13, 8), p(10, 10, 8), p(6, 8, 6), p(9, 8, 9)]) {
    assert.equal(at.get(key(pos)), "minecraft:stone_bricks", key(pos));
  }
  const thin = { ...slopingPair, surface: { ...slopingPair.surface, bottom: [[7.6, 8.6], [7.6, 8.6]] } };
  const thinStates = idMap(await run(op(thin, forms)));
  assert.equal(thinStates.get("12,8,8"), "minecraft:stone_bricks");
  assert.ok(!thinStates.has("12,7,8"));
  const exterior = outsideAir(fitted, [2, 6, 3], [16, 15, 13]);
  assert.ok(exterior.has("5,7,6") && exterior.has("8,9,9"));
  await rejectsAtomically(op(source, forms) + 'voxel.block(8,9,9,"stone");', /upper opening changed/,
    { ...inputs, allowOverwriteUnowned: true });
});

test("paired preflight preserves the whole full top when omitting all nominees disconnects a cavity ceiling", async () => {
  const high = Array.from({ length: 5 }, () => Array(5).fill(8.6));
  const low = high.map(row => row.map(() => 7.9));
  low[2][2] = 4;
  const source = { ...slopingPair, surface: { kind: "heightPair", top: high, bottom: low } };
  const visit = () => {}, charge = () => {}, identity = pos => pos;
  const plan = planFieldShell(readFieldShellSource(source, visit), identity, identity, visit, charge);
  const nominations = nominatePairedTops(plan, visit);
  assert.ok(nominations.some(Boolean));
  assert.equal(preflightPairedTops(plan, visit, charge), undefined);
  const stats = [];
  const fitted = await run(op(source, forms), undefined, { onDiagnostics: row => stats.push(row) });
  const full = await run(op(source));
  assert.deepEqual(fitted.changes, full.changes);
  assert.equal(stats[0].fallbackReasons.unapproved, 13 * 9);
  assert.equal(stats[0].candidateTests, 0);
  const cavity = plan.grid.position(plan.cells.indexOf(fieldCell.cavity));
  assert.ok(!outsideAir(fitted, [2, 3, 3], [16, 10, 13]).has(key(cavity)));
  // A connected backing still fails if its floor exposes the cavity to the exterior flood.
  const boxSource = { ...slopingPair, surface: { ...slopingPair.surface, bottom: [[3, 3], [3, 3]] } };
  const leaky = planFieldShell(readFieldShellSource(boxSource, visit), identity, identity, visit, charge);
  leaky.cells[leaky.grid.index(p(9, 3, 8))] = 0;
  assert.throws(() => verifyFieldShell(leaky, () => true, visit), /backing leaks at world/);

  let visits = 0;
  const limit = new Error("simulated visit budget exhausted");
  nominatePairedTops(plan, () => visits++);
  assert.throws(() => preflightPairedTops(plan, () => { if (--visits < -plan.grid.size) throw limit; }, charge), error => error === limit);
});

test("mandatory backing rejects exact mask, scope gaps, stale owners, locked/imported shells and entities", async () => {
  const baseline = await run(op());
  const target = p(4, 6, 4);
  assert.ok(has(baseline, target));
  const mask = new Set(baseline.changes.map(key));
  mask.delete(key(target));
  await assert.rejects(run(op(), { scope: { ...scope, writeMask: mask } }), /active write selection/);
  const gap = { ...guide, guideId: "gap", boxes: [box(p(0,0,0),p(3,159,159)), box(p(5,0,0),bounds.max)] };
  await assert.rejects(run(`voxel.scope("gap",()=>{${op()}});`, { scene: { ...scene, guides: [guide, gap] } }), /active voxel scope/);
  const obstacle = block(target);
  const blocks = { ...scope, blocks: [obstacle] };
  const other = { ...scene, ownership: [owner("other", [obstacle])] };
  await assert.rejects(run(op(), { scope: blocks, scene: other }), /Equal-priority/);
  await assert.rejects(run(op(), { scope: blocks, scene: { ...scene, ownership: [owner("other", [obstacle], 5)] } }), /Required protected placement was blocked/);
  await assert.rejects(run(op(), { scope: blocks, scene: { ...scene, ownership: [owner("other", [block(target, "stone")])] } }), /stale ownership/);
  const interior = { baseMarker: "base", guides: [guide], entry: p(3, 1, 3), portals: [], permits: [], clearances: [], mechanicalAxes: [] };
  await assert.rejects(run(op(), { phase: "interior", scene: { ...scene,
    interior: { ...interior, clearances: [{ boxes: [box(target)] }] } } }), /reserved for circulation/);
  await assert.rejects(run(op(), { phase: "interior", allowOverwriteUnowned: true, scope: blocks,
    scene: { ...scene, importedShellMarker: "base", interior },
    shellBaseline: { source: "imported_shell", marker: "base" } }), /locked or imported shell/);
  await assert.rejects(run(op(), { phase: "interior", scope: blocks,
    scene: { ...other, interior, shellLock: { baseMarker: "base", partIds: ["other"] } },
    shellBaseline: { source: "shell_lock", marker: "base" } }), /locked or imported shell/);
  await assert.rejects(run(op(), { scope: { ...scope, blocks: [{ ...obstacle, entity: new Uint8Array([1, 2, 3]) }] } }), /protected block entity/);
  await assert.rejects(run(op() + 'voxel.block(4,6,4,"glass");'), /Protected placement changed/);
});

test("field faces reject unsafe catalog materials and guest code cannot swallow a failed seal", async () => {
  for (const state of ["air", "water", "glass_pane", "stone_brick_stairs", "stone_brick_slab[type=double]", "piston",
    "sand", "white_concrete_powder", "ice", "oak_leaves[persistent=true,waterlogged=false]",
    "oak_leaves[persistent=false,waterlogged=false]", "oak_leaves[persistent=true,waterlogged=true]"]) {
    await rejectsAtomically(op(roof, { faces: { outer: "glass", side: state } }), /full collision seal|air.*place/i);
  }
  await rejectsAtomically(op(roof, { faces: { outer: "stone_bricks", ridge: "tinted_glass[waterlogged=false]" } }), /property/i);
});

test("field numbers reject explicit null and nonfinite values before fitting", async () => {
  const gable = { ...roof, surface: { kind: "profiledGable", ridgeAxis: "x", eaveY: 7, profile: [[0, 0], [1, 3]] } };
  for (const numeric of ["null", "NaN", "Infinity", "-Infinity"]) {
    const pair = { ...slopingPair, surface: { ...slopingPair.surface, top: [["NUMBER", 8.89], [8.16, 8.95]] } };
    const gableOptions = { ...gable, surface: { ...gable.surface, depthRise: "NUMBER" } };
    await rejectsAtomically(op(pair, forms).replace('"NUMBER"', numeric), /grid height/);
    await rejectsAtomically(op(gableOptions, forms).replace('"NUMBER"', numeric), /depthRise/);
  }
  for (const value of [null, NaN, Infinity, -Infinity]) {
    const pair = { ...slopingPair, surface: { ...slopingPair.surface, bottom: [[value, 7.4], [7.4, 7.4]] } };
    assert.throws(() => readFieldShellSource(pair, () => {}), /grid height/);
  }
});

test("an optional form keeps the rejected original state and the rest of the backed transaction", async () => {
  const normal = await run(op(roof, forms));
  const target = normal.changes.find(({ state }) => /_(?:stairs|slab)\[/.test(state));
  assert.ok(target);
  const obstacle = block(target);
  const stats = [];
  const rejected = await run(op(roof, forms), { scope: { ...scope, blocks: [{ ...obstacle, entity: new Uint8Array([9]) }] } },
    { onDiagnostics: result => stats.push(result) });
  assert.deepEqual(rejected.changes, normal.changes.filter(cell => key(cell) !== key(target)));
  assert.equal(stats[0].fallbackReasons.ownership, 1);
  const cap = ([x, y, z]) => y === 2 || ((x === 2 || x === 16 || z === 3 || z === 13) && y < 7);
  assert.ok(!outsideAir(rejected, [2, 2, 3], [16, 16, 13], cap).has("9,4,8"));
  const mask = new Set(normal.changes.map(key));
  mask.delete(key(target));
  const exact = await run(op(roof, forms), { scope: { ...scope, writeMask: mask } });
  assert.deepEqual(exact.changes, rejected.changes);
  const unavailable = { faces: { outer: "calcite" }, finish: { mode: "forms" } };
  const noForms = await run(op(roof, unavailable));
  assert.ok(noForms.changes.length && noForms.changes.every(({ state }) => state === "minecraft:calcite"));
  await assert.rejects(run(op(roof, { ...unavailable, finish: { mode: "forms", strict: true } })), /lacks required catalog forms/);
  const palette = await bindWorkflowPalette({ roles: ["@tile"] }, { "@tile": "minecraft:stone_bricks" });
  const { slab, ...partialForms } = palette.roles[0].forms;
  assert.ok(slab);
  const partialPalette = { ...palette, roles: [{ ...palette.roles[0], forms: partialForms }] };
  const partial = await run(op(roof, { ...forms, faces: { ...faces, outer: "@tile" } }), { palette: partialPalette },
    { onDiagnostics: result => stats.push(result) });
  assert.ok(partial.changes.some(({ state }) => state.includes("stone_brick_stairs[")));
  assert.ok(!partial.changes.some(({ state }) => state.includes("stone_brick_slab[")));
  assert.deepEqual(stats[1].materialReasons, { missing_form: 1, catalog_mismatch: 0, property_domain: 0 });
});

test("named 2.0 clearance uses the actual final scene and captured scope", async () => {
  const source = { ...roof, surface: { ...roof.surface, eaveY: 14, rise: 2 } };
  const clearance = [{ name: "pavilion aisle", points: [[5, 2, 6], [6, 2, 6], [7, 2, 6]] }];
  const aisle = 'voxel.box(5,1,6,7,1,6,"stone");';
  const field = op(source, { faces, clearance });
  for (const autoConnect of [false, true]) {
    await run(aisle + field + 'voxel.block(6,4,6,"stone");', { autoConnect });
    await rejectsAtomically(aisle + field + 'voxel.block(6,3,6,"stone_slab[type=top]");',
      /pavilion aisle has less than 2.0/, { autoConnect });
  }
  const nested = box(p(3, 5, 4), p(15, 20, 12));
  await assert.rejects(run(aisle + `voxel.scope(${JSON.stringify(nested)},()=>{${op({ ...source,
    footprint: rectangle(0, 0, 13, 9) }, { faces, clearance: [{ name: "range", points: [[2,-3,2],[3,-3,2]] }] })}});`));
});

test("fieldShell proposed writes fit exactly at 32768 and reject one extra cell, with per-job diagnostics", async t => {
  const large = { footprint: rectangle(0, 0, 128, 128), surface: { kind: "heightPair",
    top: [[3.1, 3.1], [3.1, 3.1]], bottom: [[2, 2], [2, 2]] } };
  const metrics = [];
  const exact = await run(op(large), undefined, { onDiagnostics: stats => metrics.push(stats) });
  assert.equal(exact.changes.length, 32768);
  assert.equal(metrics[0].plannedCells, 32768);
  assert.equal(metrics[0].writes, 32768);
  assert.equal(metrics[0].candidateTests, 0);
  assert.ok(metrics[0].visits > 32768 && metrics[0].peakScratchBytes > 0);
  const fitted = await run(op(large, forms));
  assert.deepEqual(fitted.changes.map(key), exact.changes.map(key));
  assert.ok(fitted.changes.some(({ state }) => partial(state)));
  const extra = { ...large, surface: { ...large.surface, top: [[3.1, 3.1], [3.1, 4.009]] } };
  await rejectsAtomically(op(extra, forms), /32769 writes.*32768/);
  await assert.rejects(run(op(large), undefined, { timeoutMs: 1, onDiagnostics: stats => metrics.push(stats) }), /timed out/);
  assert.equal(metrics.length, 1);
  const observed = [];
  const [a, b] = await Promise.all([run(op(), undefined, { onDiagnostics: stats => observed.push(stats) }), run(op())]);
  assert.deepEqual(a, b);
  assert.equal(observed.length, 1);
  assert.ok(observed[0].plannedCells < metrics[0].plannedCells);
  t.diagnostic(JSON.stringify(metrics[0]));
});

test("published scoped roof example produces forms and keeps its exact skylight clear", async () => {
  const { code, fixture, seed } = readProgramExample("hip_roof_skylight");
  const palette = await bindWorkflowPalette({ roles: Object.keys(fixture.materials) }, fixture.materials);
  const result = await run(code, { ...fixture, palette, seed, scene: { ...scene, guides: fixture.macro.guides }, autoConnect: true });
  assert.ok(result.changes.some(({ state }) => /stone_brick_(?:stairs|slab)\[/.test(state)));
  assert.ok(result.changes.filter(({ y }) => y > 4).every(({ x, z }) => x < 8 || x >= 11 || z < 7 || z >= 9));
});

test("fieldShell raster counts its exterior halo at the exact cap and rejects one additional layer", async () => {
  const island = top => ({ footprint: rectangle(0, 0, 30, 30), surface: { kind: "heightPair",
    top: [[top, top], [top, top]], bottom: [[2, 2], [2, 2]] } });
  const exact = await run(op(island(128)));
  assert.equal(exact.changes.length, 116 * 124 + 2 * 900);
  await rejectsAtomically(op(island(129), forms), /132096 cells.*131072/);
  const atCap = op(island(128), forms).repeat(2);
  assert.deepEqual((await run(atCap)).changes, exact.changes);
  await rejectsAtomically(atCap + op(), /262144 retained cells/);
});
