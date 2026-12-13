import assert from "node:assert/strict";
import test from "node:test";
import { compileWorkflowCandidate } from "../../packages/workflow-kernel/src/agentProgramsV2Compiler.ts";
import { workflowGuideReads } from "../../packages/workflow-kernel/src/agentProgramsV2Guides.ts";

const p = (x, y, z) => ({ x, y, z });
const box = (min, max) => ({ min, max });
const plot = box(p(0, 0, 0), p(23, 11, 23));
const boxA = box(p(1, 0, 1), p(9, 7, 9));
const boxB = box(p(12, 0, 12), p(20, 7, 20));
const ellipse = (rx = 2, rz = 1) => ({
  kind: "ellipse", slices: [{ y: 0, rx, rz }, { y: 8, rx, rz }],
});
const guide = (guideId, bounds, loftProfile) => ({
  guideId, name: guideId, kind: "mass", boxes: [bounds], ...(loftProfile && { loftProfile }),
});
const target = guide("plot", plot);
const a = guide("a", boxA, ellipse());
const b = guide("b", boxB, ellipse());
const scope = { size: { width: 24, height: 12, length: 24 }, projectBounds: plot, writeRange: null, blocks: [] };
const request = { scope, scene: { guides: [target, a, b], ownership: [] }, seed: 15,
  engine: "scoped_v2", nodeId: "build.whole", phase: "whole", projectId: "guide-test", baseMarker: "head",
  baseGeneration: 7, partId: "design", guideId: "plot" };
const run = (code, overrides, options) => compileWorkflowCandidate({ ...request, ...overrides, code }, options);
const withGuides = guides => ({ scene: { ...request.scene, guides } });
const hash = candidate => candidate.ownership[0].inputHash;
const wrap = (origin, options, code) => `voxel.transformed(${JSON.stringify(origin)},${JSON.stringify(options)},()=>{${code}});`;
const cellKey = ({ x, y, z }) => `${x},${y},${z}`;

async function assertAtomic(code, overrides, message) {
  const input = { ...request, ...overrides, code: `try { ${code} } catch {} voxel.block(0,0,0,"stone");` };
  const before = structuredClone(input);
  await assert.rejects(compileWorkflowCandidate(input), message);
  assert.deepEqual(input, before);
  assert.deepEqual((await run('voxel.block(0,0,0,"stone")')).changes, [{ ...p(0, 0, 0), state: "minecraft:stone" }]);
}

test("analytic handles have frozen data, clamped face heights, canonical rotated points, and no host entry points", async () => {
  const turned = guide("a", boxA, { ...ellipse(), slices: [
    { y: 0, rx: 2, rz: 1, yaw: 0 }, { y: 8, rx: 2, rz: 1, yaw: 180 },
  ] });
  const code = `
    const g = voxel.guide("a");
    if (g.id !== "a" || g.kind !== "ellipse" || !Object.isFrozen(g) || !Object.isFrozen(g.sample)) throw Error("handle");
    const s = g.sample(4), pt = g.pointAt(4, 360);
    if (!Object.isFrozen(s) || s.cx !== 5 || s.cz !== 5 || s.yaw !== 90) throw Error("slice");
    if (!Object.isFrozen(pt) || pt.x !== 5 || pt.y !== 4 || pt.z !== 7 || pt.nx !== 0 || pt.nz !== 1) throw Error("point");
    if (g.sample(-1e40).y !== 0 || g.sample(1e40).y !== 8) throw Error("clamp");
    if (voxel.__queryField || voxel.loftGuideSample || globalThis.__workflowHost) throw Error("host internals");
    voxel.scope("a", () => { if (g.sample(4).cx !== 5) throw Error("world frame"); });
    if (voxel.block(pt.x, pt.y, pt.z, "stone") !== undefined || voxel.get(pt.x, pt.y, pt.z) !== "minecraft:stone") throw Error("old bridge");
  `;
  assert.deepEqual((await run(code, withGuides([target, turned]))).changes, [{ ...p(5, 4, 7), state: "minecraft:stone" }]);
});

test("guide lookup and reuse respect the whole authorized envelope", async () => {
  for (const [code, overrides, message] of [
    ['voxel.guide("missing")', {}, /No readable loft profile/],
    ['voxel.guide("plot")', {}, /No readable loft profile/],
    ['voxel.guide("b")', { guideId: "a" }, /read bounds/],
    ['voxel.guide("b")', { scope: { ...scope, writeRange: boxA } }, /read bounds/],
    ['voxel.guide("a")', { scope: { ...scope, writeMask: new Set(["1,0,1"]) } }, /exact selection/],
    ['const g=voxel.guide("a"); voxel.scope({min:{x:4,y:0,z:4},max:{x:7,y:7,z:7}}, () => g.pointAt(3,0))', {}, /active voxel scope/],
    ['voxel.guide("a").sample(Infinity)', {}, /finite numbers/],
    ['voxel.guide("a").pointAt(2, NaN)', {}, /finite numbers/],
    ['voxel.guide("a").pointAt(2)', {}, /finite numbers/],
    ['voxel.guide(42)', {}, /Expected a loft guide ID/],
    ['voxel.guide("a").sample(null)', {}, /finite numbers/],
  ]) await assertAtomic(code, overrides, message);
  const split = { ...target, boxes: [
    box(p(0, 0, 0), p(4, 11, 23)), box(p(5, 0, 0), p(23, 11, 23)),
  ] };
  await run('voxel.guide("a").pointAt(3,0)', withGuides([split, a]));
  split.boxes[1].min.x = 6;
  await assertAtomic('voxel.guide("a").pointAt(3,0)', withGuides([split, a]), /read bounds/);
});

test("guide coverage tests every cell in a resampled scope, even on a cache hit", async () => {
  const localScope = JSON.stringify(box(p(0, 0, 0), p(1, 1, 1)));
  const flat = { kind: "ellipse", slices: [{ y: 1, rx: .24, rz: .24 }, { y: 2, rx: .24, rz: .24 }] };
  const covered = guide("covered", box(p(8, 1, 8), p(8, 1, 9)), flat);
  const missing = guide("missing", box(p(8, 1, 8), p(9, 1, 8)), flat);
  const inScope = code => wrap(p(8, 1, 8), { yaw: 45 }, `voxel.scope(${localScope},()=>{${code}});`);
  const overrides = withGuides([target, covered, missing]);
  await run(`const g=voxel.guide("covered"); ${inScope('g.sample(1.5);')} g.pointAt(1.5, 0);`, overrides);
  await assertAtomic(inScope('voxel.guide("missing")'), overrides, /active voxel scope/);
  await assertAtomic(`const g=voxel.guide("missing"); ${inScope('g.pointAt(1.5,0);')}`, overrides, /active voxel scope/);

  const afterInner = wrap(p(1, 1, 1), { roll: 35 }, 'voxel.block(0,0,0,"stone");');
  const outer = JSON.stringify(box(p(4, 0, 4), p(7, 7, 7)));
  await assertAtomic(`const g=voxel.guide("a"); voxel.scope(${outer},()=>{${afterInner} g.sample(4);});`,
    {}, /active voxel scope/);
  const mask = new Set();
  for (let x = 1; x <= 9; x++) for (let y = 0; y <= 7; y++) for (let z = 1; z <= 9; z++) mask.add(cellKey(p(x, y, z)));
  await run('voxel.guide("a").sample(4)', { scope: { ...scope, writeMask: mask } });
  mask.delete("9,7,9");
  await assertAtomic('voxel.guide("a").sample(4)', { scope: { ...scope, writeMask: mask } }, /exact selection/);
});

test("transformed callbacks leave guide coordinates and guide loft placement in world space", async () => {
  const loft = 'voxel.loft({guideId:"b"}, "stone");';
  const plain = await run(loft);
  assert.equal(plain.candidateId, "9d76fdc5e89bc7f5e43579c0f91f9de7d550737b97306d3ad56d9cd8b37f953d");
  assert.equal(hash(plain), "2e4c049cae9cb50a56e9010196aa2be961037b272459ad4f8e96734ba58f8992");
  const code = `const g=voxel.guide("b"); ${wrap(p(9, 7, 1), { yaw: 30, pitch: 45, mirrorZ: true }, `
    const point = g.pointAt(4, 90);
    if (point.x !== 16 || point.y !== 4 || point.z !== 17) throw Error("guide moved");
    voxel.scope("b", {rotate:1}, () => { ${loft} });
  `)}`;
  assert.deepEqual((await run(code)).changes, plain.changes);
  const log = await run(wrap(p(2, 1, 3), { pitch: 90 }, 'voxel.loft({guideId:"b"},"oak_log[axis=y]");'));
  assert.deepEqual(log.changes, plain.changes.map(cell => ({ ...cell, state: "minecraft:oak_log[axis=z]" })));

  const guides = new Map(request.scene.guides.map(guide => [guide.guideId, guide]));
  const reads = workflowGuideReads(request, guides, { check() {}, visit() {} }, () => [{ boxes: [plot] }]);
  reads.query("b", "pointAt", 0, 0);
  reads.query("a", "sample", 0);
  assert.deepEqual(await reads.dependency(),
    ["loft-guides-v1", "014794730797f220ba9709c7a20a9d81b649aaa4728507f0bff5ebbe6e32a57b"]);
});

test("actual guide dependencies change input hashes independently of raster output", async () => {
  const code = 'voxel.guide("a").sample(0); voxel.guide("b").pointAt(0,0); voxel.block(0,0,0,"stone")';
  const before = await run(code);
  assert.equal(before.candidateId, "ec6084790293eada01d71d2d4d6d85bbfdcf8cf803977376f37d0814791649c0");
  assert.equal(hash(before), "33810bfb13b5a396084d4dce7b7c83b9c92e09f33a2f33bd71ec65248ace1860");
  const second = guide("b", boxB, ellipse(3));
  const after = await run(code, withGuides([target, a, second]));
  assert.deepEqual(after.changes, before.changes);
  assert.notEqual(hash(after), hash(before));
  assert.notEqual(after.candidateId, before.candidateId);
  assert.deepEqual(await run(code, withGuides([second, target, a])), after);

  const metadata = await run(code, withGuides([target, a, { ...b, surfaceTreatment: "painted" }]));
  assert.notEqual(hash(metadata), hash(before));
  const shifted = await run(code, withGuides([target, a, { ...b, boxes: [box(p(13, 0, 12), p(20, 7, 20))] }]));
  assert.notEqual(hash(shifted), hash(before));
  const explicit = { ...b, loftProfile: { ...ellipse(), center: { x: 16, z: 16 } } };
  assert.deepEqual(await run(code, withGuides([target, a, explicit])), before);
  const split = { ...b, boxes: [box(p(12, 0, 12), p(15, 7, 20)), box(p(16, 0, 12), p(20, 7, 20))] };
  const reordered = { ...split, boxes: [...split.boxes].reverse() };
  assert.deepEqual(await run(code, withGuides([target, a, split])), await run(code, withGuides([target, a, reordered])));

  const loft = 'voxel.loft({guideId:"b"}, "stone");';
  const [plain, renamed] = await Promise.all([run(loft), run(loft, withGuides([target, a, { ...b, name: "renamed" }]))]);
  assert.deepEqual(plain.changes, renamed.changes);
  assert.notEqual(hash(plain), hash(renamed));
  const none = 'voxel.block(0,0,0,"stone")';
  assert.deepEqual(await run(none), await run(none, withGuides([target, a, second])));

  const registry = finish => ({ "fixture:tile": { nameEn: "Tile", states: { finish: ["rough", "smooth"] },
    defaults: { finish }, tags: ["full"] } });
  const materialCode = 'voxel.guide("a").sample(0); voxel.block(0,0,0,"fixture:tile")';
  const rough = await run(materialCode, { scope: { ...scope, blockCatalog: registry("rough") } });
  const smooth = await run(materialCode, { scope: { ...scope, blockCatalog: registry("smooth") } });
  assert.notEqual(hash(rough), hash(smooth));
});

test("elliptical lofts rasterize world-facing Y sections by centers and keep exact write guards", async () => {
  const loft = { kind: "ellipse", center: { x: 5, z: 5 }, slices: [
    {y:0.5, rx:2.5, rz:1, yaw:90}, {y:1.5, rx:2.5, rz:1, yaw:90},
  ] };
  const source = JSON.stringify(loft);
  const code = `if (voxel.loft(${source},"stone") !== undefined) throw Error("loft return");`;
  const plain = await run(code);
  assert.equal(plain.candidateId, "8bff4f92baac983535da389184ee1023fcaf15defe5f7af0f76f404bd0421a30");
  assert.equal(hash(plain), "194d77f327dd3b2237b8949ea6c96394adf478cb6dc339aa08c1496dc82ee78d");
  assert.deepEqual(plain.changes.filter(({x,y}) => x === 5 && y === 0).map(({z}) => z), [3, 4, 5, 6, 7]);
  assert.ok(plain.changes.every(({x,y,z}) => x >= 4 && x <= 6 && z >= 3 && z <= 7 && (y === 0 || y === 1)));
  const translated = await run(`voxel.scope("a", () => { ${code} });`);
  assert.deepEqual(translated.changes, plain.changes);
  assert.equal(translated.candidateId, "47358f782cc0d9803d1a2f17b5e69e7679fb4e63393f5fbef43df6ad7578f2a8");
  assert.equal(hash(translated), "d5b1d9d3fcb1c869bf756c69f3628f6eaafc99a1eded61cc2eb75e13d51724af");
  assert.deepEqual((await run(wrap(p(0, 0, 0), {}, code))).changes, plain.changes);
  const shell = await run(`voxel.loft(${source},"stone",{hollow:true,wallThickness:0.5})`);
  assert.ok(!shell.changes.some(({x,z}) => x === 5 && z === 5));
  assert.ok(shell.changes.length && shell.changes.length < plain.changes.length);
  await assert.rejects(run(code, { scope: { ...scope, writeMask: new Set(["5,0,3"]) } }), /outside the active write selection/);
  await assert.rejects(run(code, { guideId: "b" }), /outside target guide/);
  await assert.rejects(run(`voxel.loft(${source},"stone",{axis:"x"})`), /Y axis and linear/);
  await assert.rejects(run(`voxel.loft(${source},"stone",{interpolation:"smooth"})`), /Y axis and linear/);
  await assert.rejects(run('voxel.loft({guideId:"a",axis:"y"},"stone")'), /only guideId/);
  const {center, ...withoutCenter} = loft;
  await assert.rejects(run(`voxel.loft(${JSON.stringify(withoutCenter)},"stone")`), /require a center/);
  const reversed = {...loft, slices: [...loft.slices].reverse()};
  await assert.rejects(run(`voxel.loft(${JSON.stringify(reversed)},"stone")`), /strictly increasing/);
  const negative = {...loft, slices: [{...loft.slices[0],rx:-1}, loft.slices[1]]};
  await assert.rejects(run(`voxel.loft(${JSON.stringify(negative)},"stone")`), /rx/);
});

test("cancelling yaws preserve a tangent inline ellipse and reject outward translations", async () => {
  const source = { kind: "ellipse", center: { x: 23, z: 7 }, slices: [
    { y: .5, rx: .5, rz: 1 }, { y: 1.5, rx: .5, rz: 1 },
  ] };
  const loft = `voxel.loft(${JSON.stringify(source)},"stone");`;
  const root = (await run(loft)).changes;
  assert.equal(root.length, 6);
  const zero = p(0, 0, 0);
  const cancelling = (yaw, origin = zero) => wrap(zero, { yaw }, wrap(origin, { yaw: -yaw }, loft));
  for (const yaw of [8, 12, 27]) {
    assert.deepEqual((await run(cancelling(yaw))).changes, root);
  }
  const outward = p(1e-12, 0, 0);
  await assertAtomic(wrap(outward, {}, loft), {}, /envelope leaves the project bounds/);
  await assertAtomic(cancelling(8, outward), {}, /envelope leaves the project bounds/);
});

test("composed frames map all eight planar symmetries and orient facing once", async () => {
  const body = 'voxel.block(2,1,1,"oak_stairs[facing=east]");';
  const state = facing => `minecraft:oak_stairs[facing=${facing},half=bottom,shape=straight,waterlogged=false]`;
  const turn = [
    (x, z) => [x, z], (x, z) => [-z, x], (x, z) => [-x, -z], (x, z) => [z, -x],
  ];
  const faces = { "1,0": "east", "0,1": "south", "-1,0": "west", "0,-1": "north" };
  for (const mirrorX of [false, true]) for (let i = 0; i < 4; i++) {
    const side = mirrorX ? -1 : 1;
    const [x, z] = turn[i](side * 2, 1);
    const facing = faces[turn[i](side, 0).join(",")];
    const result = await run(wrap(p(12, 1, 12), { yaw: i * 90, mirrorX }, body));
    assert.deepEqual(result.changes, [{ ...p(x + 12, 2, z + 12), state: state(facing) }]);
  }

  const block = 'voxel.block(1,1,2,"oak_stairs[facing=east]");';
  const firstScope = JSON.stringify(box(p(5, 1, 5), p(15, 8, 15)));
  const firstTransform = JSON.stringify(box(p(2, 1, 3), p(10, 7, 11)));
  const nested = [
    [`voxel.scope(${firstScope},{rotate:1},()=>{${wrap(p(2, 1, 2), { yaw: 90 }, block)}});`, p(12, 3, 5)],
    [wrap(p(16, 0, 5), { yaw: 90 }, `voxel.scope(${firstTransform},{rotate:1},()=>{${block}});`), p(12, 2, 13)],
  ];
  for (const [code, at] of nested) {
    assert.deepEqual((await run(code)).changes, [{ ...at, state: state("west") }]);
  }

  const direct = (await run(block)).changes;
  const zero = p(0, 0, 0);
  assert.deepEqual((await run(wrap(zero, { mirrorZ: true }, wrap(zero, { mirrorZ: true }, block)))).changes, direct);
  const fourTurns = turn.reduce(code => wrap(zero, { yaw: 90 }, code), block);
  assert.deepEqual((await run(fourTurns)).changes, direct);
});

test("explicit inline placement composes independently of intervening plain scopes", async () => {
  const profile = { kind: "ellipse", center: { x: -1, z: 1 }, slices: [
    { y: -.5, rx: 1.5, rz: .75 }, { y: 1.5, rx: 1.5, rz: .75 },
  ] };
  const body = `voxel.loft(${JSON.stringify(profile)},"stone");`;
  const origins = [p(6, 2, 7), p(16, 5, 17)];
  const pair = await run(origins.map(origin => wrap(origin, {}, body)).join(""));
  const localCells = [-1, 0, 1].flatMap(y => [-2, -1, 0].map(x => p(x, y, 1)));
  assert.deepEqual(new Set(pair.changes.map(cellKey)), new Set(origins.flatMap(origin =>
    localCells.map(({ x, y, z }) => cellKey(p(origin.x + x, origin.y + y, origin.z + z))))));

  const outerScope = JSON.stringify(box(p(-4, -2, -4), p(5, 5, 5)));
  const nested = wrap(p(10, 3, 10), { mirrorX: true },
    `voxel.scope(${outerScope},()=>{${wrap(p(5, 2, 4), { yaw: 90 }, body)}});`);
  assert.deepEqual(new Set((await run(nested)).changes.map(cellKey)), new Set(localCells.map(({ x, y, z }) =>
    cellKey(p(9 + z, 3 + y, 10 + x)))));
  const innerScope = JSON.stringify(box(p(-3, -1, 0), p(1, 2, 3)));
  const inScope = wrap(origins[0], {}, `voxel.scope(${innerScope},{rotate:1},()=>{${body}});`);
  const first = (await run(wrap(origins[0], {}, body))).changes;
  assert.deepEqual((await run(inScope)).changes, first);
  const writeMask = new Set(first.slice(1).map(cellKey));
  await assertAtomic(inScope, { scope: { ...scope, writeMask } }, /outside the active write selection/);
  const restricted = JSON.stringify(box(p(-1, -1, 0), p(1, 2, 3)));
  await assertAtomic(wrap(origins[0], {}, `voxel.scope(${restricted},()=>{${body}});`), {}, /active voxel scope/);
});

test("fractional and tilted inline paints resample local cells once and preflight continuous bounds", async () => {
  const source = { kind: "ellipse", slices: [
    { y: .5, cx: 0, cz: 0, rx: 1.5, rz: .75 }, { y: 1.5, cx: 0, cz: 0, rx: 1.5, rz: .75 },
  ] };
  const code = `voxel.loft(${JSON.stringify(source)},"stone");`;
  const origin = p(8.49, 5.26, 9.11), yaw = 45, pitch = 30;
  const actual = await run(wrap(origin, { yaw, pitch }, code));
  const localCells = [0, 1].flatMap(y => [-1, 0, 1].map(x => p(x, y, 0)));
  const c = Math.SQRT1_2, s = Math.SQRT1_2;
  const expected = localCells.map(({ x, y }) => cellKey(p(Math.round(origin.x + c * x - s * y * .5),
    Math.round(origin.y + y * Math.sqrt(3) / 2), Math.round(origin.z + s * x + c * y * .5))));
  assert.deepEqual(new Set(actual.changes.map(cellKey)), new Set(expected));

  const twisted = { kind: "ellipse", center: { x: 0, z: 0 }, slices: [
    { y: .5, rx: 2, rz: .5, yaw: -90 }, { y: 1.5, rx: 2, rz: .5, yaw: 90 },
  ] };
  await assertAtomic(wrap(p(1, 2, 6), {}, `voxel.loft(${JSON.stringify(twisted)},"stone");`), {}, /envelope leaves the project bounds/);
  const tangent = { ...source, slices: source.slices.map(slice => ({ ...slice, rx: .5, rz: .5 })) };
  for (const yaw of [37, 90]) {
    assert.equal((await run(wrap(p(0, 2, 6), { yaw }, `voxel.loft(${JSON.stringify(tangent)},"stone");`))).changes.length, 2);
  }
  tangent.slices.forEach(slice => { slice.rz += 1e-12; });
  await assertAtomic(wrap(p(0, 2, 6), { yaw: 90 }, `voxel.loft(${JSON.stringify(tangent)},"stone");`), {}, /project bounds/);
  for (const bad of ["NaN", "Infinity", "null"]) {
    const invalid = JSON.stringify(source).replace('"rx":1.5', `"rx":${bad}`);
    await assertAtomic(wrap(origin, {}, `voxel.loft(${invalid},"stone");`), {}, /rx/);
    await assertAtomic(wrap(origin, {}, `voxel.loft(${JSON.stringify(source)},"stone",{wallThickness:${bad}});`), {}, /wallThickness/);
    await assertAtomic(`voxel.transformed({x:8,y:4,z:8},{yaw:${bad}},()=>{});`, {}, /transformed option yaw/);
    await assertAtomic(`voxel.scope("a",{rotate:${bad}},()=>{});`, {}, /Scope rotation/);
  }
});

const stair = 'voxel.stairRun({from:[2,1,3],to:[11,5,3]},{width:1,tread:"stone_stairs"});';

test("stairs accept a composed integer lattice and reject real yaw or origin drift", async () => {
  const direct = await run(wrap(p(6, 0, 4), {}, stair));
  const nested = 'voxel.transformed({x:4,y:0,z:4},{yaw:45},()=>{' +
    `voxel.transformed({x:Math.SQRT2,y:0,z:-Math.SQRT2},{yaw:-45},()=>{${stair}});});`;
  assert.deepEqual((await run(nested)).changes, direct.changes);
  for (const [origin, options] of [[p(0, 0, 0), { yaw: .00001 }], [p(.001, 0, 0), {}]]) {
    await assertAtomic(wrap(origin, options, stair), {}, /upright, cardinal cell frame/);
  }
});

test("small translations compose before painting or testing the final stair lattice", async () => {
  const delta = 7.5e-11;
  const localScope = JSON.stringify(box(p(delta, 0, 0), p(15 + delta, 8, 8)));
  const translate = code => wrap(p(delta, 0, 0), {}, code);
  const equivalent = [
    code => wrap(p(2 * delta, 0, 0), {}, code),
    code => translate(translate(code)),
    code => translate(`voxel.scope(${localScope},()=>{${code}});`),
  ];
  for (const place of equivalent) {
    const result = await run(place('voxel.block(0.4999999999,2,2,"stone");'));
    assert.deepEqual(result.changes, [{ ...p(1, 2, 2), state: "minecraft:stone" }]);
    await assertAtomic(place(stair), {}, /upright, cardinal cell frame/);
  }
});

test("a cancelling yaw still contributes to child translations through the raw parent basis", async () => {
  const yaw = 4e-9, radians = yaw * Math.PI / 180;
  const origin = p(10 * Math.cos(radians), 0, 10 * Math.sin(radians));
  const localScope = JSON.stringify(box(p(10, 0, 0), p(23, 10, 11)));
  const equivalent = [
    code => wrap(origin, {}, code),
    code => wrap(p(0, 0, 0), { yaw }, wrap(p(10, 0, 0), { yaw: -yaw }, code)),
    code => wrap(p(0, 0, 0), { yaw }, `voxel.scope(${localScope},()=>{${wrap(p(0, 0, 0), { yaw: -yaw }, code)}});`),
  ];
  for (const place of equivalent) {
    const result = await run(place('voxel.block(2,2,0.4999999999,"stone");'));
    assert.deepEqual(result.changes, [{ ...p(12, 2, 1), state: "minecraft:stone" }]);
    await assertAtomic(place(stair), {}, /upright, cardinal cell frame/);
  }
});

test("an authored fractional origin keeps baseline half-cell rounding and candidate identity", async () => {
  const code = 'voxel.transformed({x:-7.5e-11,y:0,z:0},{},()=>{voxel.block(0.5,2,2,"stone");});';
  const result = await run(code);
  assert.deepEqual(result.changes, [{ ...p(0, 2, 2), state: "minecraft:stone" }]);
  assert.equal(result.candidateId, "f97a88f0f6f69ea273d6790bf5514a874ecf0b401b4afef32090d616d1c8e97b");

  const source = { kind: "ellipse", center: { x: 0, z: 0 }, slices: [.5, 1.5].map(y => ({ y, rx: .24, rz: .24 })) };
  const loft = `voxel.loft(${JSON.stringify(source)},"stone");`;
  const placed = wrap(p(-7.5e-11, 0, 0), {}, wrap(p(.5, 2, 2), {}, loft));
  assert.deepEqual((await run(placed)).changes, [2, 3].map(y => ({ ...p(0, y, 2), state: "minecraft:stone" })));
});

test("job guide budget failures are latched and the next or concurrent job stays isolated", async () => {
  const repeated = 'for(let i=0;i<5000;i++) voxel.guide("a");';
  await assertAtomic(repeated, {}, /calls exceed/);
  await assertAtomic('const g=voxel.guide("a"); for(let i=0;i<4090;i++) g.pointAt(1.3,i+0.123);', {}, /Guest byte budget/);
  const many = Array.from({ length: 65 }, (_, i) => guide("g" + i, boxA, ellipse()));
  const manyReads = 'for(let i=0;i<65;i++) voxel.guide("g"+i);';
  await assertAtomic(manyReads, withGuides([target, ...many]), /Too many loft guides/);
  const fullSlices = Array.from({ length: 64 }, (_, i) => ({ y: i / 8, rx: 2, rz: 1, yaw: i * 0.1 }));
  const large = many.map(g => ({ ...g, loftProfile: { kind:"ellipse", slices:fullSlices } }));
  await assertAtomic(manyReads, withGuides([target, ...large]), /host byte budget/);
  await assert.rejects(run('voxel.guide("a"); while(true){}', {}, { timeoutMs: 80 }), /timed out/i);
  await assert.rejects(run('try { voxel.guide("a").sample(NaN); } catch {} voxel.block(0,0,0,"stone");'), /finite numbers/);
  await assert.rejects(run('try { voxel.guide("a".repeat(500000)); } catch {}'), /Expected a loft guide ID/);
  const code = 'voxel.block(voxel.guide("a").pointAt(4,0).x,4,5,"stone")';
  const [small, bigger] = await Promise.all([run(code), run(code, withGuides([target, guide("a", boxA, ellipse(3))]))]);
  assert.equal(small.changes[0].x, 7);
  assert.equal(bigger.changes[0].x, 8);
  assert.deepEqual(await run(code), small);
});
