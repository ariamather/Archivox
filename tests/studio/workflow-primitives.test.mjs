import assert from "node:assert/strict";
import { test } from "node:test";
import { workflowPrimitives } from "../../packages/workflow-kernel/src/agentProgramsV2Primitives.ts";
import { compileWorkflowCandidate } from "../../packages/workflow-kernel/src/agentProgramsV2Compiler.ts";
import primitiveBaseline from "../fixtures/workflow-primitives-baseline.json" with { type: "json" };

const p = (x, y, z) => ({ x, y, z });
const box = (min, max = min) => ({ min, max });
const key = ({ x, y, z }) => `${x},${y},${z}`;
const scope = { size: { width: 40, height: 24, length: 40 }, projectBounds: box(p(0, 0, 0), p(39, 23, 39)),
  writeRange: null, blocks: [] };
const guides = [{ guideId: "room-guide", name: "Room", kind: "mass", boxes: [scope.projectBounds] }];
const request = { scope, scene: { guides, ownership: [] }, seed: 42,
  engine: "scoped_v2", nodeId: "build.shell", phase: "exterior", projectId: "workshop", baseMarker: "base", baseGeneration: 6, partId: "room", guideId: "room-guide" };
const run = (code, input) => compileWorkflowCandidate({ ...request, ...input, code });
const cells = ({ changes }) => new Set(changes.map(key));

// Authored against main@08205a6 before extracting the primitive implementations.
const primitiveCalls = {
  line: '[3.5,1,2.5,0.5,0,0.5,"stone"]',
  bezier: '[[[0,0,0],[2,5,2],[4,0,1]],"glass",{radius:1,steps:6}]',
  catenary: '[[5,3,0],[0,2,1],1.5,"stone",{steps:7}]',
  arch: '[[0,0,0],[4,0,0],2,"bricks",{style:"pointed",steps:8}]',
  helix: '[[0,0,0],2,3,-0.5,"glass",{steps:7}]',
  cylinder: '[[0,0.5,0],2,2,"stone",{radiusZ:1.5,hollow:true}]',
  ellipsoid: '[[0,0,0],2,2,1.5,"glass",{hemisphere:"upper",wallThickness:0.75}]',
  polygon: '[[[0,0],[0,3],[1,3],[1,1],[3,1],[3,0],[0,0]],0.5,2,"bricks",{hollow:true}]',
  loft: '[[{y:0.5,points:[[0,0],[3,0],[3,3],[0,3]]},{y:2.5,pointsXZ:[[1,1],[2,1],[2,2],[1,2]]}],"stone",{style:"smooth",hollow:true}]',
  replaceWhere: '[{min:{x:0,y:0,z:0},max:{x:3,y:0,z:2}},[{from:"stone",to:"bricks"}],{seed:21,clusterSize:2,chance:0.7}]',
  scatterOnSurfaces: '[{min:{x:0,y:1,z:0},max:{x:3,y:1,z:2}},["lantern"],{onBlocks:"stone",minSpacing:2}]',
};

for (const [name, args] of Object.entries(primitiveCalls)) {
  test(`${name} preserves its original Guest return and exact candidate`, async () => {
    const setup = name === "replaceWhere" || name === "scatterOnSurfaces" ? 'voxel.box(0,0,0,3,0,2,"stone");' : "";
    const candidate = await run(`voxel.transformed({x:13,y:6,z:13},{yaw:30,mirrorX:true},() => {
      ${setup}
      if (voxel.${name}(...${args}) !== undefined) throw Error("Expected undefined from ${name}");
    });`);
    const { changes, ownership, candidateId } = candidate;
    assert.deepEqual({ changes, ownership, candidateId }, primitiveBaseline[name]);
  });
}

function hasAll(actual, ...expected) {
  for (const position of expected) assert.ok(actual.has(position), `Missing voxel ${position}`);
}

function hasNone(actual, ...excluded) {
  for (const position of excluded) assert.ok(!actual.has(position), `Unexpected voxel ${position}`);
}

test("line rasterizes a continuous 3D diagonal and sweeps solid or hollow radii", async () => {
  const thin = await run(`voxel.line(1,1,1,4,4,4,"stone",undefined);`);
  assert.deepEqual(cells(thin), new Set(["1,1,1", "2,2,2", "3,3,3", "4,4,4"]));
  assert.deepEqual(cells(await run(`voxel.line(4,4,4,1,1,1,"stone");`)), cells(thin));
  const thick = cells(await run(`voxel.line(4,5,5,8,5,5,"stone",{thickness:2});`));
  hasAll(thick, "3,5,5", "4,5,5", "6,6,5", "6,5,4", "9,5,5");
  hasNone(thick, "6,6,6", "6,7,5");
  const tube = cells(await run(`voxel.line(5,5,5,9,5,5,"stone",{radius:2,hollow:true,wallThickness:1});`));
  hasAll(tube, "3,5,5", "7,7,5", "11,5,5");
  hasNone(tube, "5,5,5", "7,6,5", "9,5,5");
  const joined = cells(await run(`voxel.bezier([[5,5,5],[9,5,5]],"stone",{radius:2,hollow:true,steps:4});`));
  assert.deepEqual(joined, tube);
});

test("Bézier, catenary, arch and helix include their 3D anchors and expected midpoints", async () => {
  const curved = await run(`
    voxel.bezier([[2,2,2], {x:6,y:10,z:6}, [10,2,10]], "stone", {steps: 8});
    voxel.catenary([2,7,17], [10,9,17], 3, "glass");
    voxel.catenary([2,7,19], [10,9,19], -3, "glass");
    voxel.arch([2,2,25], [10,2,25], 5, "bricks", {style:"circular", steps:24});
    voxel.helix({x:25,y:3,z:10}, 4, 8, 1, "oak_planks", {steps: 32});
  `);
  const byState = state => cells({ changes: curved.changes.filter(change => change.state === `minecraft:${state}`) });
  hasAll(byState("stone"), "2,2,2", "6,6,6", "10,2,10");
  hasNone(byState("stone"), "6,10,6");
  hasAll(byState("glass"), "2,7,17", "6,5,17", "10,9,17");
  hasAll(byState("glass"), "2,7,19", "6,11,19", "10,9,19");
  hasAll(byState("bricks"), "2,2,25", "6,7,25", "10,2,25");
  hasAll(byState("oak_planks"), "29,3,10", "25,5,14", "21,7,10", "25,9,6", "29,11,10");
  const straight = cells(await run(`
    voxel.catenary([3,2,3],[5,4,5],0,"glass");
    voxel.arch([3,2,7],[5,4,9],0,"glass");
    voxel.helix([15,3,10],0,3,2,"glass");
  `));
  assert.equal(straight.size, 10);
  const left = cells(await run(`voxel.helix([20,3,20],4,4,-0.25,"glass");`));
  hasAll(left, "24,3,20", "20,7,16");
});

test("elliptical cylinders and ellipsoids honor shell thickness and hemisphere", async () => {
  const result = await run(`
    voxel.cylinder([7,2,8], 3, 3, "stone", {radiusZ: 2, hollow:true, wallThickness:1});
    voxel.ellipsoid({x:19,y:6,z:8}, 4, 3, 2, "glass", {hemisphere:"upper", hollow:true});
    voxel.ellipsoid([28,6,8], 2, 3, 2, "bricks", {hemisphere:"lower"});
  `);
  const shape = cells(result);
  hasAll(shape, "4,2,8", "7,4,10", "10,4,8", "15,6,8", "19,9,8", "19,6,10", "28,3,8", "28,6,8");
  hasNone(shape, "7,2,8", "9,3,8", "7,5,10", "19,8,8", "19,6,8", "19,5,8", "28,7,8");
  assert.equal((await run(`voxel.ellipsoid([3,3,3],1,1,1,"stone");`)).changes.length, 7);
});

test("polygon extrusion fills concave profiles, accepts either winding and can leave a hollow interior", async () => {
  const outline = [[2,2],[7,2],[7,4],[5,4],[5,7],[2,7]];
  const code = points => `voxel.polygon(${JSON.stringify(points)},2,2,"stone");`;
  const concave = cells(await run(code([...outline, outline[0]])));
  hasAll(concave, "2,2,2", "7,3,4", "5,3,7", "3,2,5");
  hasNone(concave, "6,2,5", "7,2,7", "2,4,2");
  assert.deepEqual(cells(await run(code([...outline].reverse()))), concave);
  const shell = cells(await run(`voxel.polygon([{x:2,z:2},{x:7,z:2},{x:7,z:7},{x:2,z:7}],2,2,"stone",{hollow:true,wallThickness:2});`));
  hasAll(shell, "2,2,2", "3,2,4", "6,3,5", "7,3,7");
  hasNone(shell, "4,2,4", "5,3,5");
});

test("loft interpolates corresponding vertices per layer, with linear and smooth profiles", async () => {
  const slices = [
    { y: 2, pointsXZ: [[2,2],[4,2],[4,7],[2,7]] },
    { y: 6, pointsXZ: [[2,2],[12,2],[12,7],[2,7]] },
    { y: 8, points: [[2,2],[8,2],[8,7],[2,7]] },
  ];
  const recipe = style => `voxel.loft(${JSON.stringify(slices)},"stone",{style:"${style}"});`;
  const linear = cells(await run(recipe("linear")));
  const smooth = cells(await run(recipe("smooth")));
  hasAll(linear, "4,2,3", "6,3,3", "8,4,3", "10,5,3", "12,6,3", "10,7,3", "8,8,3");
  hasNone(linear, "7,3,3", "11,5,3");
  hasAll(smooth, "4,2,3", "5,3,3", "8,4,3", "10,5,3", "12,6,3", "8,8,3");
  hasNone(smooth, "6,3,3", "9,8,3");
  assert.deepEqual(await run(recipe("smooth")), await run(recipe("smooth")));
  const shell = cells(await run(`voxel.loft(${JSON.stringify(slices)},"glass",{interpolation:"smooth",wallThickness:1});`));
  hasAll(shell, "2,6,4", "12,6,4", "7,6,7");
  hasNone(shell, "7,6,4");
});

test("unequal polygon lofts use the perimeter knot union between exact authored controls", async () => {
  const outlines = [
    [[2, 2], [8, 2], [2, 10]],
    [[2, 2], [8, 2], [8, 8], [2, 8]],
    [[3, 2], [9, 2], [9, 7], [5, 5], [3, 8]],
  ];
  const heights = [2, 6, 10];
  for (const reverse of [false, true]) for (const style of ["linear", "smooth"]) {
    const slices = outlines.map(([first, ...tail], i) => ({ y: heights[i], points: [first, ...(reverse ? tail.reverse() : tail)] }));
    const result = await run(`voxel.loft(${JSON.stringify(slices)},"stone",{style:"${style}"});`);
    for (const { y, points } of slices) {
      const polygon = await run(`voxel.polygon(${JSON.stringify(points)},${y},1,"stone");`);
      assert.deepEqual(result.changes.filter(cell => cell.y === y), polygon.changes);
      hasAll(cells(polygon), ...points.map(([x, z]) => key(p(x, y, z))));
    }
    // Both perimeters are 24. Their combined distances from the seam are 0, 6, 12, 16 and 18.
    const t = style === "linear" ? 1 / 4 : 5 / 32;
    const intermediate = [[2, 2], [8, 2], [4.4 + 3.6 * t, 6.8 + 1.2 * t], [2 + 2 * t, 10 - 2 * t], [2, 8]];
    const expected = await run(`voxel.polygon(${JSON.stringify(intermediate)},3,1,"stone");`);
    assert.deepEqual(result.changes.filter(cell => cell.y === 3), expected.changes);
  }
});

test("ordinary equal-count lofts still accept authored indexed correspondence across winding", async () => {
  const result = await run(`voxel.loft([{y:2,points:[[2,2],[8,2],[2,8]]},{y:3,points:[[2,2],[2,8],[8,2]]}],"stone");`);
  assert.equal(result.changes.length, 56);
  assert.deepEqual(result.changes.filter(cell => cell.y === 2).map(cell => key({ ...cell, y: 3 })),
    result.changes.filter(cell => cell.y === 3).map(key));
});

test("geometry uses scoped material orientation, ownership priority, selection and block entity guards", async () => {
  const scoped = await run(`voxel.scope({min:{x:4,y:2,z:7},max:{x:8,y:4,z:11}},{rotate:1,priority:5},()=>{
    voxel.line(1,1,1,3,1,1,"oak_log[axis=x]");
  });`);
  assert.deepEqual(cells(scoped), new Set(["7,3,8", "7,3,9", "7,3,10"]));
  for (const { state } of scoped.changes) assert.equal(state, "minecraft:oak_log[axis=z]");
  for (const { priority } of scoped.ownership[0].spans) assert.equal(priority, 5);
  const active = `voxel.scope({min:{x:4,y:2,z:7},max:{x:8,y:4,z:11}},()=>voxel.line(2,1,2,6,1,2,"stone"));`;
  await assert.rejects(run(active), /outside the active voxel scope/);
  const code = `try { voxel.line(2,2,2,4,2,2,"stone"); } catch {}`;
  await assert.rejects(run(code, { scope: { ...scope, writeMask: new Set(["2,2,2", "4,2,2"]) } }), /write selection/);
  const chest = { ...p(3,2,2), state: "minecraft:chest", entity: Uint8Array.of(42) };
  await assert.rejects(run(code, { scope: { ...scope, blocks: [chest] }, allowOverwriteUnowned: true }), /protected block entity/);
  await assert.rejects(run(`voxel.ellipsoid([0,1,1],2,1,1,"stone");`), /project's build bounds/);
  const placed = await run(`voxel.cylinder([4,2,4],1,1,"stone");`);
  await assert.rejects(run(`voxel.polygon([[2,2],[6,2],[6,6],[2,6]],2,1,"glass");`, {
    partId: "different", nodeId: "build.interior", phase: "interior", scope: { ...scope, blocks: placed.changes },
    scene: { guides, ownership: placed.ownership, shellLock: { baseMarker: "base", partIds: ["room"] } },
  }), /shell locked/);
});

test("invalid input rejects atomically and the host budget includes geometry visits without writes", async () => {
  const invalid = [
    [`voxel.line(0,0,0,1,1,1,"air")`, /clearOwn or voxel.carve/],
    [`voxel.line(0,0,0,Infinity,1,1,"stone")`, /finite number/],
    [`voxel.line(1,1,1,2,2,2,"stone",{radius:1,thickness:1})`, /Choose radius or thickness/],
    [`voxel.bezier([[1,1,1]],"stone")`, /Bézier curve needs/],
    [`voxel.bezier([[1,1,1],[2,2,2]],"stone",{steps:16385})`, /steps/],
    [`voxel.helix([10,2,10],4,8,10000,"stone")`, /at most 16384 steps/],
    [`voxel.catenary([2,8,4],[2,5,4],1,"stone")`, /horizontal separation/],
    [`voxel.arch([2,2,2],[5,2,2],1,"stone",{style:"unknown"})`, /arch style/],
    [`voxel.cylinder([4,4,4],2,1.5,"stone")`, /whole number/],
    [`voxel.ellipsoid([4,4,4],2,0,2,"stone")`, /positive/],
    [`voxel.ellipsoid([4,4,4],2,2,2,"stone",{hemisphere:"west"})`, /hemisphere/],
    [`voxel.polygon([[2,2],[3,3],[4,4]],2,1,"stone")`, /nonzero area/],
    [`voxel.loft([{y:2,points:[[1,1],[3,1],[3,3]]},{y:2,points:[[1,1],[4,1],[4,4]]}],"stone")`, /strictly increasing/],
    [`voxel.loft([{y:2,points:[[1,1],[3,1],[3,3]]},{y:3,points:[[1,1],[1,4],[4,4],[4,1]]}],"stone")`, /matching winding/],
    [`voxel.loft([{y:2,points:[[1,1],[3,1],[3,3]]},{y:3,points:[[1,1],[4,1],[4,4]]}],"stone",{wallThickness:null})`, /wallThickness/],
    [`voxel.bezier([[1,1,1],[2,2,2]],"stone",{extra:"x".repeat(160_001)})`, /argument is too long/],
  ];
  for (const [code, error] of invalid) {
    const before = structuredClone(request);
    await assert.rejects(run(`try { ${code}; } catch {} voxel.block(0,0,0,"stone");`), error);
    assert.deepEqual(request, before);
  }
  assert.deepEqual((await run('voxel.block(0,0,0,"stone")')).changes, [{ ...p(0, 0, 0), state: "minecraft:stone" }]);
  let visited = 0, written = 0, visitLimit = 30;
  const primitives = workflowPrimitives(() => () => { written++; }, {
    visit() { if (++visited > visitLimit) throw new RangeError("Geometry test budget exhausted."); },
    check() {},
  });
  assert.throws(() => primitives.polygon([[0,0],[40,0],[40,40],[0,40]], 0, 1, "stone", { hollow:true, wallThickness:0.1 }), /budget exhausted/);
  assert.ok(written < visited);
  written = visited = 0;
  assert.throws(() => primitives.line(0,0,0,20,20,20,"stone",{radius:5,hollow:true}), /budget exhausted/);
  assert.equal(written, 0);
  visited = 0;
  visitLimit = 11;
  const unmatched = [{ y: 2, points: [[2, 2], [8, 2], [2, 10]] }, { y: 6, points: [[2, 2], [8, 2], [8, 8], [2, 8]] }];
  assert.throws(() => primitives.loft(unmatched, "stone"), /budget exhausted/);
  assert.equal(written, 0);
});
