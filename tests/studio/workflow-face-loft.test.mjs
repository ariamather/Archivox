import assert from "node:assert/strict";
import test from "node:test";
import { compileNodeJob } from "../../apps/cli/compiler.mjs";
import { plotBounds } from "../../apps/cli/recipe.mjs";
import { validateMacroSpatialSpec } from "../../packages/core/src/workflowPlanning.ts";
import { compileWorkflowCandidate } from "../../packages/workflow-kernel/src/agentProgramsV2Compiler.ts";
import { bindWorkflowPalette } from "../../packages/workflow-kernel/src/workflowPalette.ts";
import { readProgramExample } from "../../packages/workflow-kernel/src/programExamples.ts";
import { readFaceLoft } from "../../packages/workflow-kernel/src/primitives/loftShellOptions.ts";
import { columnInterface, maxColumnCells, worldColumns } from "../../packages/workflow-kernel/src/primitives/worldColumns.ts";
import { ellipse, faceLoftRecipe as recipe, fontaineShell, fontaineSource, laputaShell, laputaSource } from "./workflow-face-loft-fixtures.mjs";

const size = { width: 56, height: 36, length: 56 };
const scope = { size, projectBounds: plotBounds(size), blocks: [], writeRange: null };
const target = { guideId: "tower", name: "Tower", kind: "mass", boxes: [scope.projectBounds] };
const request = { scope, scene: { guides: [target], ownership: [] }, projectId: "face-loft", baseMarker: "base", baseGeneration: 1,
  nodeId: "build.whole", engine: "scoped_v2", seed: 42, phase: "whole", guideId: "tower", partId: "tower" };
const p = (x, y, z) => ({ x, y, z });
const key = ({ x, y, z }) => `${x},${y},${z}`;
const pos = value => p(...value.split(",").map(Number));
const box = (min, max = min) => ({ min, max });
const occupied = candidate => new Set(candidate.changes.filter(cell => cell.state !== "minecraft:air").map(key));
const run = (code, overrides, options) => compileWorkflowCandidate({ ...request, code, ...overrides }, options);
const wrap = (origin, options, code) => `voxel.transformed(${JSON.stringify(origin)},${JSON.stringify(options)},()=>{${code}});`;

async function rejectsAtomically(code, error, overrides) {
  const input = { ...request, ...overrides, code: `try {${code}} catch {} voxel.block(0,0,0,"stone");` };
  const before = structuredClone(input);
  await assert.rejects(compileWorkflowCandidate(input), error);
  assert.deepEqual(input, before);
  assert.deepEqual((await compileWorkflowCandidate({ ...input, code: 'voxel.block(0,0,0,"stone")' })).changes,
    [{ ...p(0, 0, 0), state: "minecraft:stone" }]);
}

function flood(start, accepts) {
  const seen = new Set(), queue = [start];
  while (queue.length) {
    const at = queue.pop(), id = key(at);
    if (seen.has(id) || !accepts(at, id)) continue;
    seen.add(id);
    const { x, y, z } = at;
    queue.push(p(x - 1, y, z), p(x + 1, y, z), p(x, y, z - 1), p(x, y, z + 1), p(x, y - 1, z), p(x, y + 1, z));
  }
  return seen;
}

function outside(solid, bounds) {
  const { min, max } = bounds;
  return flood(min, ({ x, y, z }, id) => x >= min.x && x <= max.x && y >= min.y && y <= max.y &&
    z >= min.z && z <= max.z && !solid.has(id));
}

function assertConnected(solid) {
  assert.ok(solid.size > 0);
  assert.equal(flood(pos(solid.values().next().value), (_at, id) => solid.has(id)).size, solid.size);
}

function disk(y, cx, cz, rx, rz = rx) {
  const cells = [];
  for (let x = Math.ceil(cx - rx); x <= cx + rx; x++) for (let z = Math.ceil(cz - rz); z <= cz + rz; z++) {
    if (((x - cx) / rx) ** 2 + ((z - cz) / rz) ** 2 <= 1) cells.push(p(x, y, z));
  }
  return cells;
}

test("world columns partition shared faces and retain separated half-open vertical intervals", () => {
  const faces = [];
  columnInterface([{ low: 2, high: 5 }, { low: 9, high: 12 }], [{ low: 3, high: 10 }],
    (range, face) => faces.push([range.low, range.high, face]));
  assert.deepEqual(faces, [[2, 3, "left"], [3, 5, "shared"], [5, 9, "right"], [9, 10, "shared"], [10, 12, "left"]]);
  const grid = worldColumns(box(p(2, 2, 3), p(2, 12, 3))), ranges = [];
  grid.intervals(grid.index(p(2, 2, 3)), at => [2, 3, 4, 9, 10, 11].includes(grid.position(at).y), () => {}, range => ranges.push(range));
  assert.deepEqual(ranges, [{ low: 2, high: 5 }, { low: 9, high: 12 }]);
  assert.equal(worldColumns(box(p(0, 0, 0), p(29, 125, 29))).size, maxColumnCells);
  assert.throws(() => worldColumns(box(p(0, 0, 0), p(29, 126, 29))), /132096.*131072/);
});

test("Fontaine r5→2 makes shared shoulders while retaining three-cell air crosses", async t => {
  const code = recipe(fontaineSource, fontaineShell), candidate = await run(code, { autoConnect: true });
  assert.equal(candidate.candidateId, "14ba46a6db37f5aca928dddfff24627def0db1f9d401734dd529ae641a019e2a");
  assert.equal(candidate.ownership[0].inputHash, "33bfd637c6e04dc8a9ff78deecb981d307d6a2d811aea62f10256e828deae0d1");
  const solid = occupied(candidate);
  assertConnected(solid);
  const bounds = box(p(10, 0, 10), p(22, 5, 22));
  const air = outside(solid, bounds);
  const envelope = new Set([5, 5, 2, 2].flatMap((r, i) => disk(i + 1, 16, 16, r)).map(key));
  assert.ok([...solid].every(id => envelope.has(id)));
  for (const y of [2, 3]) for (const at of [p(16, y, 16), p(15, y, 16), p(17, y, 16), p(16, y, 15), p(16, y, 17)]) {
    assert.ok(!solid.has(key(at)) && !air.has(key(at)), `${key(at)} must be sealed air`);
  }
  assert.ok(solid.has("18,2,16") && solid.has("18,3,16"), "a shoulder owns both sides of the transition face");
  const legacy = occupied(await run(`voxel.loft(${JSON.stringify(fontaineSource)},"stone",{hollow:true})`));
  assert.equal([...legacy].filter(id => pos(id).y === 2 && legacy.has(key({ ...pos(id), y: 3 }))).length, 0);
  assert.deepEqual(candidate.changes, (await run(code, { autoConnect: false })).changes);
  t.diagnostic(JSON.stringify({ fixture: "Fontaine", blocks: solid.size, enclosedAir: [...envelope].filter(id => !solid.has(id)).length }));
});

test("a tilted callback keeps guide-based protected sections world upright", async () => {
  const profile = { ...target, guideId: "profile", loftProfile: fontaineSource,
    boxes: [box(p(10, 1, 10), p(22, 4, 22))] };
  const overrides = { scene: { ...request.scene, guides: [target, profile] } };
  const code = recipe({ guideId: "profile" }, fontaineShell);
  const plain = await run(code, overrides);
  const transformed = await run(wrap(p(8, 12, 8), { pitch: 45, yaw: 110, mirrorX: true },
    `voxel.scope("profile",()=>{${code}});`), overrides);
  assert.deepEqual(transformed.changes, plain.changes);
  assert.deepEqual(plain.changes, (await run(recipe(fontaineSource, fontaineShell))).changes);
});

test("continuous face polygons rasterize their world vertices at 45 degrees", async () => {
  const pointsXZ = [[-8, -5], [9, -5], [8, 6], [-7, 7]];
  const source = [{ y: 1, pointsXZ }, { y: 6, pointsXZ }];
  const origin = p(25.25, 2, 24.5);
  const band = { state: "calcite", angle: [12, 102], y: [4, 8] };
  const options = { minCavityWidth: 3, cavities: [{ id: "center", at: [25, 5, 25] }], bands: [band] };
  const world = source.map(({ y, pointsXZ }) => ({ y: y + origin.y, pointsXZ: pointsXZ.map(([x, z]) =>
    [origin.x + (x-z) / Math.SQRT2, origin.z + (x+z) / Math.SQRT2]) }));
  const actual = await run(wrap(origin, { yaw: 45 }, recipe(source, options)));
  assert.deepEqual(actual.changes, (await run(recipe(world, options))).changes);
  assertConnected(occupied(actual));
  assert.ok(actual.changes.some(({ state }) => state === "minecraft:calcite"));
});

test("unequal protected polygons preserve control corners and a sealed concave chamber", async () => {
  const sequences = [
    [[[5, 5], [25, 5], [5, 25]], [[5, 5], [25, 5], [25, 25], [5, 25]], [[5, 5], [26, 5], [26, 19], [19, 25], [5, 25]]],
    [[[6, 6], [24, 6], [24, 18], [15, 18], [15, 24], [6, 24]], [[7, 6], [24, 6], [25, 15], [22, 18], [16, 18], [16, 25], [7, 25]]],
  ];
  const bounds = box(p(4, 1, 4), p(27, 15, 26));
  for (const outlines of sequences) for (const style of ["linear", "smooth"]) {
    let forward;
    for (const reverse of [false, true]) {
      const source = outlines.map(([first, ...tail], i) => ({ y: 2 + 6 * i, points: [first, ...(reverse ? tail.reverse() : tail)] }));
      const options = { style, shell: { join: "face", cavities: [{ id: "room", at: [10, 6, 10] }] } };
      const code = `voxel.loft(${JSON.stringify(source)},"stone",${JSON.stringify(options)});`;
      const candidate = await run(code), solid = occupied(candidate);
      assertConnected(solid);
      const air = outside(solid, bounds);
      assert.ok(!solid.has("10,6,10") && !air.has("10,6,10"));
      if (reverse) assert.deepEqual(solid, forward);
      else forward = solid;
      for (const { y, points } of source) {
        const polygon = occupied(await run(`voxel.polygon(${JSON.stringify(points)},${y},1,"stone");`));
        const envelope = new Set();
        for (let x = 4; x <= 27; x++) for (let z = 4; z <= 26; z++) {
          const id = key(p(x, y, z));
          if (!air.has(id)) envelope.add(id);
        }
        assert.deepEqual(envelope, polygon);
        for (const [x, z] of points) assert.ok(solid.has(key(p(x, y, z))));
      }
    }
  }
});

test("an exact midpoint on one protected ring preserves the raster in both loft orders", async () => {
  const coarse = [[4, 4], [22, 4], [24, 10], [24, 24], [4, 24]];
  const subdivided = [[4, 4], [22, 4], [23, 7], [24, 10], [24, 24], [4, 24]];
  const loft = (from, to) => run(recipe([{ y: 2, points: from }, { y: 8, points: to }]));
  const expected = (await loft(coarse, coarse)).changes;
  assert.equal(expected.length, 1264);
  assert.deepEqual((await loft(subdivided, subdivided)).changes, expected);
  assert.deepEqual((await loft(coarse, subdivided)).changes, expected);
  assert.deepEqual((await loft(subdivided, coarse)).changes, expected);
});

function authoredEllipse(x, z, y, angle, origin) {
  const turn = angle * Math.PI / 180;
  const dx = x - origin.x, dz = z - origin.z;
  const lx = -(dx * Math.cos(turn) + dz * Math.sin(turn)) + .5;
  const lz = dz * Math.cos(turn) - dx * Math.sin(turn) - .5;
  const yaw = 55 * (y - origin.y) / 5 * Math.PI / 180;
  const u = (lx * Math.cos(yaw) + lz * Math.sin(yaw)) / 8.5;
  const v = (lz * Math.cos(yaw) - lx * Math.sin(yaw)) / 5;
  return { inside: u * u + v * v <= 1 + 1e-12, phase: (Math.atan2(v, u) * 180 / Math.PI + 360) % 360 };
}

test("placed face ellipses sample continuous reflected axes, including twisted half-cell boundaries", async () => {
  const source = ellipse([[.5, 8.5, 5], [5.5, 8.5, 5, 0, 55]], { x: -.5, z: .5 });
  const origin = p(23, 6, 17.5), room = p(23, 8, 18);
  const spec = { minCavityWidth: 3, cavities: [{ id: "room", at: [room.x, room.y, room.z] }],
    bands: [{ state: "gold_block", angle: [350, 60], y: [8, 10] }] };
  for (const yaw of [0, 31]) {
    const candidate = await run(wrap(origin, { yaw, mirrorX: true }, recipe(source, spec)));
    const solid = occupied(candidate);
    assertConnected(solid);
    const envelope = box(p(10, 5, 5), p(35, 12, 30));
    assert.ok(!solid.has(key(room)) && !outside(solid, envelope).has(key(room)));
    for (const y of [6, 11]) {
      const cap = [];
      for (let x = 10; x <= 35; x++) for (let z = 5; z <= 30; z++) {
        if (authoredEllipse(x, z, y, yaw, origin).inside) cap.push(key(p(x, y, z)));
      }
      assert.deepEqual(new Set(candidate.changes.filter(c => c.y === y).map(key)), new Set(cap));
    }
    let gold = 0;
    for (const { x, y, z, state } of candidate.changes) {
      const { phase, inside } = authoredEllipse(x, z, y, yaw, origin);
      assert.ok(inside);
      const painted = y >= 8 && y < 10 && (phase >= 350 - 1e-9 || phase < 60 - 1e-9);
      assert.equal(state, painted ? "minecraft:gold_block" : "minecraft:stone", key(p(x, y, z)));
      if (painted) gold++;
    }
    assert.ok(gold > 0);
    if (!yaw) {
      assert.ok(solid.has("15,6,18") && solid.has("32,6,18"), "the half-integer center supports both boundary cells");
      assert.ok(!solid.has("14,6,18") && !solid.has("33,6,18"));
    }
  }
});

test("placed protected lofts reject tilt, fractional Y and nonfinite numeric options atomically", async () => {
  const loft = recipe(fontaineSource);
  const tinyY = p(0, 7.5e-11, 0);
  assert.deepEqual((await run(wrap(tinyY, {}, loft))).changes, (await run(loft)).changes);
  const bad = [
    [wrap(p(1, 2, 3), { pitch: 5 }, loft), /upright frame/],
    [wrap(p(1, .1, 3), {}, loft), /integral Y displacement/],
    [wrap(tinyY, {}, wrap(tinyY, {}, loft)), /integral Y displacement/],
  ];
  for (const number of ["NaN", "Infinity", "null"]) {
    bad.push([`voxel.loft(${JSON.stringify(fontaineSource)},"stone",{wallThickness:${number},shell:{join:"face"}});`, /wallThickness/]);
    bad.push([`voxel.loft(${JSON.stringify(fontaineSource)},"stone",{shell:{join:"face",minCavityWidth:${number}}});`, /minCavityWidth/]);
    bad.push([`voxel.loft(${JSON.stringify(fontaineSource)},"stone",
      {shell:{join:"face",openings:[{id:"door",y:[2,3],angle:[320,40],minWidth:${number}}]}});`, /opening minWidth/]);
  }
  for (const [code, error] of bad) await rejectsAtomically(code, error);
});

test("the face loft option reader rejects null and nonfinite widths directly", () => {
  for (const invalid of [NaN, Infinity, null]) {
    assert.throws(() => readFaceLoft({ wallThickness: invalid, shell: { join: "face" } }), /wallThickness/);
    assert.throws(() => readFaceLoft({ shell: { join: "face", minCavityWidth: invalid } }), /minCavityWidth/);
    assert.throws(() => readFaceLoft({ shell: { join: "face", openings: [
      { id: "door", y: [2, 3], angle: [320, 40], minWidth: invalid },
    ] } }), /opening minWidth/);
  }
});

test("Laputa's stepped lower shell closes its underside and keeps the chamber off the skin", async t => {
  const result = await run(recipe(laputaSource, laputaShell, 1, "glass"));
  const solid = occupied(result), air = outside(solid, box(p(5, 1, 6), p(30, 10, 26)));
  assertConnected(solid);
  assert.ok(solid.has("16,2,16") && solid.has("18,9,16"));
  assert.ok(!air.has("16,4,16") && !air.has("18,8,16"));
  assert.ok(result.changes.every(block => block.state === "minecraft:glass"));
  t.diagnostic(JSON.stringify({ fixture: "Laputa", blocks: solid.size, spans: result.ownership[0].spans.length }));
});

test("open end caps admit axial access and exact virtual plugs recover a closed shell", async () => {
  const source = ellipse([[3, 6.5], [10, 6.5]]);
  const options = { minCavityWidth: 3, caps: { bottom: "open", top: "open" } };
  const opened = occupied(await run(recipe(source, options, 2)));
  const closed = occupied(await run(recipe(source, { minCavityWidth: 3 }, 2)));
  assertConnected(opened);
  assert.ok(outside(opened, box(p(8, 2, 8), p(24, 10, 24))).has("16,6,16"));
  const missing = [...closed].filter(id => !opened.has(id));
  assert.ok(missing.length > 20 && missing.every(id => [3, 9].includes(pos(id).y)));
  for (const y of [3, 9]) assert.ok(!opened.has(`16,${y},16`) && opened.has(`22,${y},16`));
  assert.ok(!outside(closed, box(p(8, 2, 8), p(24, 10, 24))).has("16,6,16"));
  const lid = disk(10, 16, 16, 6.5).map(at => ({ ...at, state: "minecraft:stone" }));
  await rejectsAtomically(recipe(source, options, 2), /top.*no exterior-to-cavity access/, { scope: { ...scope, blocks: lid } });
});

const taper = [[2, .75], [4.5, .75], [8.5, 6], [12, 6]];

test("omitted cavity width allows solid closed tips on either end and preserves an open opposite mouth", async () => {
  const bounds = box(p(9, 1, 9), p(23, 12, 23));
  for (const tipAtBottom of [true, false]) {
    const controls = tipAtBottom ? taper : taper.map(([y, radius]) => [14 - y, radius]).reverse();
    const source = ellipse(controls), cavityY = tipAtBottom ? 8 : 5, tipY = tipAtBottom ? 3 : 10;
    const room = { cavities: [{ id: "room", at: [16, cavityY, 16] }] };
    const closed = occupied(await run(recipe(source, room)));
    assertConnected(closed);
    assert.ok(closed.has(`16,${tipY},16`));
    const air = outside(closed, bounds);
    const chamber = flood(p(16, cavityY, 16), ({ x, y, z }, id) =>
      x >= 9 && x <= 23 && y >= 1 && y <= 12 && z >= 9 && z <= 23 && !closed.has(id));
    assert.ok(chamber.size > 1);
    assert.ok([...chamber].every(id => !air.has(id)));
    const mouth = tipAtBottom ? "top" : "bottom";
    const open = occupied(await run(recipe(source, { ...room, caps: { [mouth]: "open" } })));
    const removed = [...closed].filter(cell => !open.has(cell));
    assert.ok(removed.length > 0 && removed.every(id => pos(id).y === (tipAtBottom ? 11 : 2)));
    assert.ok(outside(open, bounds).has(`16,${cavityY},16`));
    await rejectsAtomically(recipe(source, { ...room, minCavityWidth: 1 }), /cavity collapsed.*width 1/);
    await rejectsAtomically(recipe(source, { caps: { [tipAtBottom ? "bottom" : "top"]: "open" } }), /cavity collapsed.*width 1/);
    await rejectsAtomically(recipe(source, { cavities: [{ id: "tip", at: [16, tipY, 16] }] }), /cavity tip is not planned air/);
  }
});

test("default width still requires face contact behind tips and an uninterrupted interior chamber", async () => {
  const separatedTip = ellipse([[2, .75], [2.5, .75], [3.5, .75, .75, 4], [5.5, .75, .75, 4], [8.5, 6, 6, 4], [12, 6, 6, 4]]);
  const pinched = ellipse([[2, 5], [5.5, 5], [6.5, .75], [7.5, 5], [12, 5]]);
  const solid = ellipse([[2, .75], [8, .75]]);
  const onlyCaps = ellipse([[2, 5], [4, 5]]);
  const wide = ellipse([[2, 3], [8, 3]]);
  for (const [source, shell, error] of [
    [separatedTip, {}, /sections are separated.*Y=2/],
    [pinched, {}, /cavity collapsed across the next Y face \(width 1\)/],
    [solid, {}, /cavity collapsed between the caps/],
    [onlyCaps, {}, /at least three world Y layers/],
    [wide, { minCavityWidth: 8 }, /cavity collapsed.*width 8/],
  ]) await rejectsAtomically(recipe(source, shell), error);
});

test("staggered tower windows cut through the full wall, wrap zero, and individually meet measured width", async t => {
  const source = ellipse([[1, 9, 7], [12, 9, 7], [16, 7, 6]]);
  const lower = { id: "lower", y: [3, 7], angle: [322, 40], phase: 5, minWidth: 2 };
  const upper = { id: "upper", y: [8, 12], angle: [130, 212], phase: -7, minWidth: 2 };
  const spec = { minCavityWidth: 3, cavities: [{ id: "room", at: [16, 7, 16] }],
    bands: [{ state: "calcite", angle: [350, 60], y: [2, 13], depth: [0, 1], phase: 2 },
      { state: "bricks", depth: [1, 2] }] };
  const bounds = box(p(5, 0, 6), p(27, 16, 26));
  const closed = occupied(await run(recipe(source, spec, 2)));
  const cut = await run(recipe(source, { ...spec, openings: [lower, upper] }, 2));
  const solid = occupied(cut), plugs = [...closed].filter(id => !solid.has(id));
  assertConnected(solid);
  assert.ok(!outside(new Set([...solid, ...plugs]), bounds).has("16,7,16"));
  for (const opening of [lower, upper]) {
    const sealedOthers = new Set([...solid, ...plugs.filter(id => pos(id).y < opening.y[0] || pos(id).y >= opening.y[1])]);
    assert.ok(outside(sealedOthers, bounds).has("16,7,16"), opening.id);
  }
  for (const [y, side, zs] of [[3, 1, [15, 16, 17]], [5, 1, [15, 16, 17]], [9, -1, [15, 16, 17]]]) {
    // Three concrete, disjoint planar lines cut the full thickness, including the inner and outer wall cells.
    for (const z of zs) for (let x = 16; Math.abs(x - 16) <= 11; x += side) {
      assert.ok(!solid.has(`${x},${y},${z}`), `window path blocked at ${x},${y},${z}`);
    }
  }
  assert.ok(plugs.includes("24,3,14") && !plugs.includes("24,6,13"), "phase must shift the lower edge between layers");
  const state = new Map(cut.changes.map(cell => [key(cell), cell.state]));
  assert.equal(state.get("25,2,16"), "minecraft:calcite");
  assert.equal(state.get("24,2,16"), "minecraft:bricks");
  const narrow = { ...lower, angle: [355, 5], phase: 0, minWidth: 2 };
  await rejectsAtomically(recipe(source, { openings: [narrow] }, 2), /lower throat width 1 is below 2/);
  const curtain = [];
  for (let y = 3; y < 7; y++) for (let z = 8; z < 25; z++) for (let x = 21; x <= 26; x++) {
    const cell = p(x, y, z), id = key(cell);
    if (!closed.has(id) && !plugs.includes(id) && ((x - 16) / 9) ** 2 + ((z - 16) / 7) ** 2 > 1) {
      curtain.push({ ...cell, state: "minecraft:stone" });
    }
  }
  await rejectsAtomically(recipe(source, { openings: [lower] }, 2), /lower has no exterior-to-cavity access/, { scope: { ...scope, blocks: curtain } });
  t.diagnostic(JSON.stringify({ fixture: "Sagrada", blocks: solid.size, exactPlugs: plugs.length, spans: cut.ownership[0].spans.length }));
});

test("a hollow exterior pocket at the mouth does not connect a port to the real halo", async () => {
  const source = ellipse([[2, 5], [5.5, 5], [7.5, 8], [9, 8]]);
  const code = recipe(source, { openings: [{ id: "east", y: [3, 4], angle: [355, 5] }] }, 2);
  const curtain = [[23, 3, 16], [22, 2, 16], [22, 4, 16], [22, 3, 15], [22, 3, 17], [21, 3, 15], [21, 3, 17]];
  assert.ok((await run(code)).changes.length);
  await rejectsAtomically(code, /east has no exterior-to-cavity access/,
    { scope: { ...scope, blocks: curtain.map(coords => block(p(...coords))) } });
});

test("ellipse angle is parametric and rotated, while polygon phases follow perimeter from the first vertex", async () => {
  const round = ellipse([[2, 10, 4, 0, 90], [8, 10, 4, 0, 90]]);
  const bands = [{ state: "gold_block", angle: [25, 40] }, { state: "bricks", angle: [350, 10] }];
  const result = await run(recipe(round, { bands }, 2));
  const state = new Map(result.changes.map(cell => [key(cell), cell.state]));
  assert.equal(state.get("14,4,24"), "minecraft:gold_block"); // atan2(2/4, 8/10) ≈32°, plain polar angle ≈14°.
  assert.equal(state.get("16,4,26"), "minecraft:bricks"); // Rotated zero follows +Z.
  const footprint = [[6, 6], [21, 6], [21, 16], [16, 16], [16, 22], [6, 22]];
  const points = (y, offset) => ({ y, points: footprint.map(([x, z]) => [x + offset, z]) });
  const source = [points(3, 0), points(7, 2)];
  const shell = { cavities: [{ id: "wing", at: [12, 5, 18] }], minCavityWidth: 3,
    bands: [{ state: "gold_block", angle: [340, 30], depth: [0, 0.5] }, { state: "bricks", angle: [340, 30], depth: [0, 2] }] };
  const polygon = await run(recipe(source, shell, 2));
  assert.equal(polygon.candidateId, "0bd6e99ccad1b6179bb86f8723681eed4021e8f9ce88ccfcda589112ab865d75");
  assert.equal(polygon.ownership[0].inputHash, "038af6828928eb11f56edbc51c7c799d39d2eabb21af1af5141597f630dab501");
  const lookup = new Map(polygon.changes.map(cell => [key(cell), cell.state]));
  assert.equal(lookup.get("9,5,6"), "minecraft:gold_block"); // Along first edge.
  assert.equal(lookup.get("7,5,8"), "minecraft:gold_block"); // Along last edge, wrapping across seam.
  assert.equal(lookup.get("9,5,7"), "minecraft:bricks"); // First matching depth wins.
  assert.ok(!lookup.has("20,5,20"), "concave missing quadrant stays absent");
  assertConnected(occupied(polygon));
  assert.ok(!outside(occupied(polygon), box(p(4, 2, 4), p(25, 8, 24))).has("12,5,18"));
  const mirror = await run(`voxel.transformed({x:34,y:0,z:34},{yaw:90,mirrorX:true},()=>${recipe(source, { ...shell,
    cavities: [{ id: "wing", at: [16, 5, 22] }] }, 2)})`);
  assert.deepEqual(new Map(mirror.changes.map(cell => [key(cell), cell.state])),
    new Map(polygon.changes.map(({ x, y, z, state }) => [key(p(34 - z, y, 34 - x)), state])));
});

const block = (position, state = "minecraft:stone") => ({ ...position, state });
const owner = (partId, position, priority = 0, state = "minecraft:stone") => ({
  partId, guideId: "tower", engineVersion: "scoped_v2", seed: 0, inputHash: "prior", historyMarker: "base",
  spans: [{ start: position, state, length: 1, priority, under: [{ state: "minecraft:air" }] }],
});

test("failed transitions and named cavity conflicts report the offending world layer and cell", async () => {
  const separated = ellipse([[2, 3], [2.5, 3], [3.5, 3, 3, 8], [6, 3, 3, 8]]);
  await assert.rejects(run(recipe(separated)), /separated.*Y=2, world \(16,2,13\)/);
  const collapsed = ellipse([[2, 3], [2.5, 3], [3.5, 1], [6, 1]]);
  await assert.rejects(run(recipe(collapsed, { minCavityWidth: 3 })), /collapsed.*Y=2, world \(16,2,15\)/);
  const source = ellipse([[2, 5], [8, 5]]);
  await assert.rejects(run(recipe(source, { cavities: [{ id: "outside", at: [5, 3, 5] }] })), /cavity outside.*Y=3, world \(5,3,5\)/);
  await assert.rejects(run(recipe(source, {}, 1, "stone_slab")), /known full collision block/);
  await assert.rejects(run(recipe(source, { bands: [{ state: "water" }] })), /known full collision block/);
  const seam = { id: "window", y: [3, 6], angle: [320, 40] };
  await rejectsAtomically(recipe(source, { openings: [seam, { ...seam, id: "other" }] }, 2), /window and other overlap.*world/);
  await rejectsAtomically(recipe(source, { openings: [{ ...seam, angle: [1, 1.01] }] }), /window has no cut cells/);
});

test("protected correspondence rejects invalid authored rings and collapsed interpolated edges", async () => {
  const square = [[5, 5], [22, 5], [22, 22], [5, 22]];
  const triangle = [[5, 5], [22, 5], [5, 22]];
  const crossing = [[5, 5], [24, 22], [5, 22], [15, 5]];
  const opposingSeam = [[22, 22], [5, 22], [5, 13], [5, 5], [22, 5]];
  const span = (a, b, topY = 6) => [{ y: 2, points: a }, { y: topY, points: b }];
  for (const [source, error] of [
    [span(square, [...triangle].reverse()), /matching winding/],
    [span(crossing, triangle), /crosses itself.*Y=2/],
    [span(square, opposingSeam), /collapsed edge.*Y=4/],
    [span(square, triangle, 1), /strictly increasing/],
    [ellipse([[2, 0], [8, 5]]), /expected a positive radius/],
  ]) await rejectsAtomically(recipe(source), error);
});

test("required material, cavity and cut cells use exact masks and guide unions", async () => {
  const source = ellipse([[2, 5], [8, 5]]), code = recipe(source);
  const cells = new Set(Array.from({ length: 6 }, (_, i) => disk(i + 2, 16, 16, 5)).flat().map(key));
  const solidGap = "16,2,16", airGap = "16,4,16";
  assert.deepEqual((await run(code, { scope: { ...scope, writeMask: cells } })).changes, (await run(code)).changes);
  for (const gap of [solidGap, airGap]) {
    const mask = new Set(cells); mask.delete(gap);
    await assert.rejects(run(code, { scope: { ...scope, writeMask: mask } }), new RegExp(`Position \\(${gap}\\).*selection`));
  }
  const a = box(p(0, 0, 0), p(15, 35, 55)), b = box(p(16, 0, 0), p(55, 35, 55));
  const scene = { guides: [{ ...target, boxes: [a, b] }], ownership: [] };
  assert.deepEqual((await run(code, { scene })).changes, (await run(code)).changes);
  const gapScene = { ...scene, guides: [{ ...target, boxes: [a, { ...b, min: p(17, 0, 0) }] }] };
  await assert.rejects(run(code, { scene: gapScene }), /outside target guide tower/);
  await assert.rejects(run(`voxel.scope("tower",()=>${code})`, { scene: gapScene }), /outside the active voxel scope/);
  const opening = { id: "east", y: [3, 6], angle: [320, 40] };
  await assert.rejects(run(recipe(source, { openings: [opening] }, 2), { scope: { ...scope, writeMask: cells } }), /east has no exterior-to-cavity access/);
  for (let y = 3; y < 6; y++) cells.add(`22,${y},16`);
  assert.ok((await run(recipe(source, { openings: [opening] }, 2), { scope: { ...scope, writeMask: cells } })).changes.length);
  cells.delete("21,4,16");
  await assert.rejects(run(recipe(source, { openings: [opening] }, 2), { scope: { ...scope, writeMask: cells } }), /21,4,16.*selection/);
});

test("protection rejects entities, user edits, priority skips, reservations and locked or imported shells", async () => {
  const code = recipe(ellipse([[2, 5], [8, 5]]));
  const at = p(16, 2, 16), center = p(16, 4, 16);
  const snapshot = (blocks, ownership = [], more = {}) => ({ scope: { ...scope, blocks }, scene: { guides: [target], ownership, ...more } });
  for (const [input, diagnostic] of [
    [snapshot([block(at)], [owner("other", at)]), /Equal-priority ownership conflict/],
    [snapshot([block(at)], [owner("other", at, 1)]), /Required protected placement was blocked/],
    [snapshot([block(at, "minecraft:bricks")], [owner("tower", at)]), /user edit or stale ownership/],
    [{ ...snapshot([block(at, "minecraft:bricks")], [owner("tower", at)]), replacePart: true }, /Required protected placement was blocked/],
    [snapshot([{ ...block(at, "minecraft:chest"), entity: Uint8Array.of(1) }]), /protected block entity/],
    [snapshot([block(at)]), /Required protected placement was blocked/],
    [snapshot([block(at)], [owner("host", at)], { shellLock: { partIds: ["host"], baseMarker: "base" } }), /locked or imported shell/],
    [{ ...snapshot([block(at)], [], { importedShellMarker: "import" }), allowOverwriteUnowned: true }, /locked or imported shell/],
    [{ ...snapshot([], [], { interior: { permits: [], clearances: [{ boxes: [box(at)] }] } }), phase: "interior" }, /reserved for circulation/],
    [{ ...snapshot([block(center)], [owner("tower", center)]), replacePart: true }, /air is obstructed.*16,4,16/],
  ]) await assert.rejects(run(code, input), diagnostic);
  const original = snapshot([block(center)], [owner("tower", center)]);
  await assert.rejects(run(code, original), /air is obstructed.*16,4,16/);
  const separatelyCleared = await run(`voxel.clearOwn(16,4,16); ${code}`, original);
  assert.ok(separatelyCleared.changes.some(cell => key(cell) === key(center) && cell.state === "minecraft:air"));
  const openings = [{ id: "east", y: [3, 6], angle: [320, 40] }];
  const cut = p(21, 3, 16), priorWall = snapshot([block(cut)], [owner("tower", cut)]);
  await assert.rejects(run(recipe(ellipse([[2, 5], [8, 5]]), { openings }, 2), { ...priorWall, replacePart: true }),
    /air is obstructed.*21,3,16/);
  const review = snapshot([block(at)], [owner("host", at)], {
    shellLock: { partIds: ["host"], baseMarker: "base" }, interior: { baseMarker: "base", guides: [target], clearances: [], permits: [] },
  });
  await assert.rejects(run(code, { ...review, phase: "interior", shellBaseline: { source: "shell_lock", marker: "base" } }), /locked or imported shell/);
  const exterior = block(p(2, 2, 2), "minecraft:glass");
  const preserved = await run(code, snapshot([exterior]));
  assert.ok(!preserved.changes.some(cell => key(cell) === key(exterior) || cell.state === "minecraft:air"));
});

test("final draft protection rejects later air, wall and mouth changes even with auto-connect", async () => {
  const source = ellipse([[2, 5], [8, 5]]), closed = recipe(ellipse(taper));
  const open = recipe(source, { openings: [{ id: "mouth", y: [3, 5], angle: [345, 15] }] }, 2);
  const inScope = code => `voxel.scope("tower",()=>{${code};});`;
  const connects = 'voxel.block(2,2,2,"oak_fence"); voxel.block(3,2,2,"stone");';
  for (const autoConnect of [false, true]) {
    const result = await run(`${inScope(closed)} ${connects}`, { autoConnect });
    const fence = result.changes.find(cell => key(cell) === "2,2,2");
    assert.match(fence.state, new RegExp(`^minecraft:oak_fence\\[east=${autoConnect},`));
    await rejectsAtomically(`${inScope(closed)} ${connects} voxel.block(16,8,16,"stone");`, /air is obstructed.*16,8,16/, { autoConnect });
    await rejectsAtomically(`${inScope(closed)} ${connects} voxel.clearOwn(16,2,16);`, /Protected placement changed.*16,2,16/, { autoConnect });
    await rejectsAtomically(`${inScope(open)} ${connects} for(const [x,z] of [[22,16],[21,15],[21,17]]) voxel.block(x,3,z,"stone");`,
      /mouth throat width/, { autoConnect });
  }
});

const largeSize = { width: 200, height: 130, length: 200 };
const largeScope = { ...scope, size: largeSize, projectBounds: plotBounds(largeSize) };
const largeRequest = { scope: largeScope, scene: { guides: [{ ...target, boxes: [largeScope.projectBounds] }], ownership: [] } };

test("protected polygon edge cap counts the subdivided interior layers", async () => {
  const ring = count => Array.from({ length: count }, (_, i) => {
    const angle = 2 * Math.PI * i / count;
    return [16 + 3.8 * Math.cos(angle), 16 + 3.8 * Math.sin(angle)];
  });
  // The coprime 127- and 128-vertex rings share only the seam knot. Their span has 63 intermediate layers.
  const source = count => [{ y: 2, points: ring(count) }, { y: 3, points: ring(127) }, { y: 67, points: ring(128) }];
  const below = await run(recipe(source(126)), largeRequest); // 16,383 edges
  assert.deepEqual((await run(recipe(source(127)), largeRequest)).changes, below.changes); // 16,384 edges
  await rejectsAtomically(recipe(source(128)), /16385 polygon section edges; the limit is 16384/, largeRequest);
  await rejectsAtomically(recipe(source(129)), /profile supports 128 vertices/, largeRequest);
});

test("face loft scratch, count, deadline and fault latching are bounded and job-local", async () => {
  const source = ellipse([[2, 4], [7, 4]]), code = recipe(source);
  const large = ellipse([[2, 30], [48, 30]], { x: 70, z: 70 });
  await rejectsAtomically(recipe(large), /raster needs.*131072/, largeRequest);
  const points = [[35, 35], [64, 35], [64, 64], [35, 64]];
  const through = y => recipe([{ y: 2, points }, { y, points }]);
  assert.equal((await run(through(126), largeRequest)).changes.length, 2 * 30 ** 2 + 123 * (30 ** 2 - 28 ** 2));
  const atLimit = through(127);
  await rejectsAtomically(through(128), /132096 cells; the limit is 131072/, largeRequest);
  const capped = await run(`${atLimit}; ${atLimit};`, largeRequest);
  assert.equal(capped.changes.length, 2 * 30 ** 2 + 124 * (30 ** 2 - 28 ** 2));
  await assert.rejects(run(`${atLimit}; ${atLimit}; ${code};`, largeRequest), /262144 retained cells/);
  await assert.rejects(run(recipe(source, { bands: Array(17).fill({ state: "stone" }) })), /bands needs 0 to 16/);
  const repeated = count => `for(let n=0;n<${count};n++) { ${code}; }`;
  assert.deepEqual((await run(repeated(32))).changes, (await run(code)).changes);
  await assert.rejects(run(repeated(33)), /Protected plan budget exceeded/);
  await assert.rejects(run(`${code}; while(true){}`, {}, { timeoutMs: 70 }), /timed out/i);
  const [one, two] = await Promise.all([run(code), run(recipe(ellipse([[3, 4], [8, 4]], { x: 27, z: 27 })))]);
  assert.equal(one.changes.length, two.changes.length);
  assert.ok(one.changes.every(({ x }) => x < 22) && two.changes.every(({ x }) => x > 22));
});

test("the actual CLI worker preserves the Canton Tower legacy count, spans and candidate ID", async t => {
  const { fixture, seed, code, engine } = readProgramExample("canton_tower_loft");
  const { size, materials, nodeId, guideId, partId } = fixture;
  const macro = validateMacroSpatialSpec(fixture.macro, size);
  const palette = await bindWorkflowPalette({ roles: Object.keys(materials) }, materials);
  const candidate = await compileNodeJob({ engine, code, seed, projectId: "canton-tower-parity", baseMarker: "tower-layout", baseGeneration: 1,
    nodeId, guideId, partId, phase: "whole", palette, scene: { guides: macro.guides, macro, ownership: [] },
    scope: { size, projectBounds: plotBounds(size), writeRange: null, blocks: [] } });
  assert.equal(candidate.changes.length, 5380);
  assert.equal(candidate.ownership[0].spans.length, 2242);
  assert.equal(candidate.candidateId, "70b39dc7d7c8e2aea95ec347c9e1d39b10283b1dd2474251785029866aca4486");
  t.diagnostic(`Canton Tower ${candidate.candidateId} ${candidate.changes.length} blocks ${candidate.ownership[0].spans.length} spans`);
});

async function recipeRequest(id, blocks = []) {
  const { fixture, seed, code, engine } = readProgramExample(id);
  const { size, materials, nodeId, guideId, partId } = fixture;
  const macro = validateMacroSpatialSpec(fixture.macro, size);
  const palette = await bindWorkflowPalette({ roles: Object.keys(materials) }, materials);
  return { engine, code, seed, projectId: id, baseMarker: "recipe", baseGeneration: 1, nodeId, guideId, partId,
    phase: "whole", palette, scene: { guides: macro.guides, macro, ownership: [] },
    scope: { size, projectBounds: plotBounds(size), writeRange: null, blocks } };
}

test("the actual CLI worker builds the published strict loft and the Guest recipes preserve exclusions", async t => {
  const tower = await recipeRequest("staggered_tower_windows");
  const abort = new AbortController();
  const cancelled = compileNodeJob({ ...tower, code: `${tower.code}; while(true){}` }, abort.signal);
  abort.abort(new Error("Fixture cancelled"));
  await assert.rejects(cancelled, /Fixture cancelled/);
  const started = performance.now();
  const candidate = await compileNodeJob(tower);
  const runtimeMs = performance.now() - started, solid = occupied(candidate);
  assertConnected(solid);
  assert.ok(outside(solid, box(p(5, 0, 6), p(27, 16, 26))).has("16,7,16"));
  assert.ok(candidate.changes.some(cell => cell.state === "minecraft:calcite"));
  t.diagnostic(JSON.stringify({ fixture: tower.projectId, runtimeMs, candidateId: candidate.candidateId,
    blocks: solid.size, spans: candidate.ownership[0].spans.length, bytes: Buffer.byteLength(JSON.stringify(candidate)) }));

  const ring = await compileWorkflowCandidate(await recipeRequest("mirrored_arcade_ring"));
  assert.ok(ring.changes.every(({ z }) => Math.abs(z - 24) > 2));
  const crests = ring.changes.filter(({ state }) => state === "minecraft:chiseled_stone_bricks");
  assert.equal(crests.length, 10);
  assert.ok(crests.some(cell => key(cell) === "23,3,32")); // Near half: tangent points toward -X.
  assert.ok(crests.some(cell => key(cell) === "23,3,16")); // Far half: mirror reverses the +X tangent.
  const foreign = block(p(8, 7, 6), "minecraft:lapis_block");
  const masonry = await compileWorkflowCandidate(await recipeRequest("masonry_glyph", [foreign]));
  assert.ok(!masonry.changes.some(cell => key(cell) === key(foreign)));
  assert.ok(!masonry.changes.some(({ x, y }) => x >= 10 && x <= 12 && y <= 4));
  assert.deepEqual(new Set(masonry.changes.map(({ state }) => state)), new Set([
    "minecraft:andesite", "minecraft:stone_bricks", "minecraft:gold_block",
  ]));
  assert.ok(masonry.changes.filter(({ state }) => state === "minecraft:gold_block").every(({ x, y, z }) =>
    x >= 8 && x <= 12 && y >= 2 && y <= 8 && z === 6));
});
