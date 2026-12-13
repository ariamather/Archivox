import assert from "node:assert/strict";
import test from "node:test";
import { compileWorkflowCandidate } from "../../apps/studio/src/agentProgramsV2.ts";

const p = (x, y, z) => ({ x, y, z });
const extent = { min: p(0, 0, 0), max: p(19, 19, 19) };
const scope = { size: { width: 20, height: 20, length: 20 }, projectBounds: extent, writeRange: null, blocks: [] };
const guides = [{ guideId: "wing", name: "Wing", kind: "mass", boxes: [extent] }];
const base = {
  scope,
  scene: { guides, ownership: [] },
  seed: 23,
  engine: "scoped_v2",
  nodeId: "build.shell", phase: "exterior",
  projectId: "surfaces",
  baseMarker: "base",
  baseGeneration: 0,
  partId: "wing",
  guideId: "wing"
};
const run = (code, overrides = {}) => compileWorkflowCandidate({ ...base, ...overrides, code });

test("nested transforms compose, rotate only once, and place diagonal local boxes", async () => {
  const c = await run(`
    voxel.transformed({x:6,y:4,z:6},{yaw:45},()=>{
      voxel.box(0,0,0,4,0,0,"stone");
      voxel.transformed({x:0,y:0,z:0},{yaw:45},()=>{
        voxel.block(3,1,0,"oak_stairs[facing=north]");
        if(!voxel.get(3,1,0).includes("facing=north")) throw Error("inverse read");
      });
    });
    voxel.transformed({x:3,y:4,z:3},{mirrorX:true},()=>voxel.door(1,0,0,"oak_door[hinge=left]","east"));
    voxel.transformed({x:2,y:3,z:2},{pitch:90},()=>voxel.block(0,0,1,"oak_log[axis=z]"));
    voxel.transformed({x:2,y:3,z:2},{roll:90},()=>voxel.block(1,0,0,"dispenser[facing=east]"));
  `);
  assert.deepEqual(
    c.changes.filter((b) => b.state === "minecraft:stone").map((b) => [b.x, b.z]),
    [
      [6, 6],
      [7, 7],
      [8, 8],
      [9, 9]
    ]
  );
  assert.match(c.changes.find((b) => b.x === 6 && b.y === 5 && b.z === 9).state, /facing=east/);
  assert.match(c.changes.find((b) => b.x === 2 && b.y === 4 && b.z === 3).state, /facing=west,half=lower,hinge=right/);
  assert.match(c.changes.find((b) => b.y === 2).state, /axis=y/);
  assert.match(c.changes.find((b) => b.z === 2 && b.y === 4).state, /facing=up/);
});

test("transforms honor nested masks, scope, atomically paired blocks and synchronous callbacks", async () => {
  await assert.rejects(
    run('voxel.transformed({x:1,y:1,z:1},{roll:90},()=>voxel.door(0,0,0,"oak_door","east"))'),
    /aligned/
  );
  await assert.rejects(
    run(
      'voxel.scope({min:{x:1,y:1,z:1},max:{x:2,y:1,z:2}},()=>voxel.transformed({x:0,y:0,z:0},{yaw:45},()=>voxel.set(3,0,0,"stone")))'
    ),
    /outside/
  );
  await assert.rejects(run("voxel.transformed({x:4,y:2,z:4},{},async()=>{})"), /synchronous/);
  const box = { min: p(0, 0, 0), max: p(3, 0, 1) };
  const code = `voxel.transformed({x:8,y:4,z:8},{yaw:45},()=>voxel.scope(${JSON.stringify(box)},()=>voxel.box(0,0,0,3,0,1,"stone")))`;
  const c = await run(code);
  assert.ok(c.changes.length >= 5);
  await assert.rejects(run(code, { scope: { ...scope, writeMask: new Set(["8,4,8"]) } }), /selection/);
});

test("family replacement preserves legal vanilla and imported states, including properties without defaults", async () => {
  const props = { facing: ["east", "west"], waterlogged: ["true", "false"], custom: ["wide"] };
  const ids = ["another_furniture:test_a", "decorative_blocks:test_b", "create:test_c"];
  const blockCatalog = Object.fromEntries(ids.map((id) => [id, { states: props }]));
  const c = await run(
    `
    voxel.block(1,0,1,"oak_stairs[facing=east,half=top,shape=outer_right,waterlogged=true]");
    voxel.block(2,0,1,"another_furniture:test_a[facing=west,custom=wide,waterlogged=true]");
    voxel.block(3,0,1,"decorative_blocks:test_b[facing=east,waterlogged=true]");
    voxel.replaceWhere({min:{x:1,y:0,z:1},max:{x:3,y:0,z:1}},[
      {from:"oak_stairs",to:"birch_stairs"},{from:"another_furniture:test_a",to:"decorative_blocks:test_b"},
      {from:"decorative_blocks:test_b",to:"create:test_c"}
    ]);
    voxel.replaceWhere({min:{x:3,y:0,z:1},max:{x:3,y:0,z:1}},["oak_slab"]);
  `,
    { scope: { ...scope, blockCatalog } }
  );
  assert.deepEqual(
    c.changes.map((b) => b.state),
    [
      "minecraft:birch_stairs[facing=east,half=top,shape=outer_right,waterlogged=true]",
      "decorative_blocks:test_b[custom=wide,facing=west,waterlogged=true]",
      "minecraft:oak_slab[type=bottom,waterlogged=true]"
    ]
  );
});

test("seeded material clusters and height gradient are stable across recompilation", async () => {
  const code = `
    voxel.scope({min:{x:0,y:0,z:0},max:{x:11,y:4,z:11}},()=>{
      voxel.box(0,0,0,11,4,11,"stone");
      voxel.replaceWhere("scope",["red_concrete","white_concrete"],{clusterSize:3,chance:1,yMin:0,yMax:4});
    });`;
  const a = await run(code);
  assert.equal(JSON.stringify(await run(code)), JSON.stringify(a));
  assert.notDeepEqual((await run(code, { seed: 12 })).changes, a.changes);
  assert.ok(a.changes.filter((b) => b.y === 0).every((b) => b.state === "minecraft:stone"));
  const top = a.changes.filter((b) => b.y === 4);
  assert.ok(top.every((b) => b.state.endsWith("concrete")));
  for (const b of top) assert.equal(b.state, top.find((q) => q.x === b.x - (b.x % 3) && q.z === b.z - (b.z % 3)).state);
});

test("weighted scatter uses supporting blocks, air, spacing and deterministic seed", async () => {
  const code = `
    voxel.box(0,0,0,9,0,9,"oak_planks");
    voxel.block(0,1,0,"stone");
    voxel.box(10,0,0,12,0,9,"stone");
    voxel.scatterOnSurfaces({min:{x:0,y:1,z:0},max:{x:12,y:3,z:9}},["lantern",{state:"flower_pot",weight:2}],
      {onBlocks:["oak_planks"],chance:.7,seed:17,minSpacing:2.5});`;
  const a = await run(code);
  assert.equal(JSON.stringify(await run(code)), JSON.stringify(a));
  const props = a.changes.filter((b) => b.y > 0 && !b.state.endsWith(":stone"));
  assert.ok(props.length > 4);
  for (const [i, b] of props.entries()) {
    assert.ok(b.y === 1 && b.x < 10 && (b.x !== 0 || b.z !== 0));
    assert.ok(props.slice(i + 1).every((q) => Math.hypot(q.x - b.x, q.z - b.z) >= 2.5));
  }
});

test("surface edits respect shell locks and active selections", async () => {
  const pos = p(1, 0, 1),
    stone = { ...pos, state: "minecraft:stone" };
  const record = {
    partId: "shell",
    guideId: "shell",
    spans: [{ start: pos, length: 1, state: stone.state, priority: 1, under: [] }]
  };
  const scene = { guides, ownership: [record], shellLock: { partIds: ["shell"], baseMarker: "base" } };
  const second = { ...stone, x: 2 };
  const safe = await run('voxel.replaceWhere("scope",["bricks"])', {
    scope: { ...scope, blocks: [stone, second] }, allowOverwriteUnowned: true, scene, nodeId: "build.interior"
  });
  assert.deepEqual(safe.changes, [{ ...second, state: "minecraft:bricks" }]);
  const code = 'voxel.scatterOnSurfaces({min:{x:1,y:1,z:1},max:{x:1,y:1,z:1}},["lantern"])';
  const masked = await run(code, { scope: { ...scope, blocks: [stone], writeMask: new Set() } });
  assert.deepEqual(masked.changes, []);
});
