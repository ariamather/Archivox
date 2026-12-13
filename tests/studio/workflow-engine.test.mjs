import assert from "node:assert/strict";
import { test } from "node:test";
import { compileWorkflowCandidate, runWorkflowCandidateWorker } from "../../apps/studio/src/agentProgramsV2.ts";
import { workflowCatalogFingerprint } from "../../packages/workflow-kernel/src/workflowPalette.ts";
import { rows as createRegistry } from "../../packages/mod-resources/src/create-registry-data.ts";
import { parseBlockState } from "../../packages/mod-resources/src/blockstates.ts";

const p = (x, y, z) => ({ x, y, z });
const box = (min, max = min) => ({ min, max });
const key = ({ x, y, z }) => `${x},${y},${z}`;
const block = (position, state, entity) => ({ ...position, state, ...(entity && { entity }) });
const air = "minecraft:air";
const scope = { size: { width: 20, height: 12, length: 20 }, projectBounds: box(p(0, 0, 0), p(19, 11, 19)),
  writeRange: null, blocks: [] };
const guide = (guideId, ...boxes) => ({ guideId, name: guideId, kind: "room", boxes });
const whole = guide("room-guide", scope.projectBounds);
const defaultRequest = { scope, scene: { guides: [whole], ownership: [] }, seed: 42,
  engine: "scoped_v2", nodeId: "build.shell", phase: "exterior", projectId: "workshop", baseMarker: "base", baseGeneration: 6, partId: "room", guideId: "room-guide" };
const run = (code, input = {}, options) => compileWorkflowCandidate({ ...defaultRequest, ...input, code }, options);
const states = blocks => new Map(blocks.map(value => [key(value), value.state]));
const cells = blocks => new Map(blocks.map(value => [key(value), value]));
const props = state => parseBlockState(state).properties;
const byPart = (candidate, id = "room") => candidate.ownership.find(value => value.partId === id);
const evolve = ({ scope, scene, ...request }, candidate) => {
  const map = cells(scope.blocks);
  for (const change of candidate.changes) {
    if (change.state === air) map.delete(key(change));
    else map.set(key(change), change);
  }
  return { ...request, scope: { ...scope, blocks: [...map.values()] }, scene: { ...scene, ownership: candidate.ownership } };
};

test("all four rotations map every cell of a non-square guide and invert local facing reads", async () => {
  const scene = { ...defaultRequest.scene, guides: [whole, guide("wing", box(p(4, 2, 5), p(5, 2, 7)))] };
  const directions = ["north", "east", "south", "west"];
  for (let r = 0; r < 4; r++) {
    const w = r % 2 ? 3 : 2, d = r % 2 ? 2 : 3;
    const expected = new Map();
    for (let x = 0; x < w; x++) for (let z = 0; z < d; z++) {
      const [dx, dz] = [[x, z], [d - 1 - z, x], [w - 1 - x, d - 1 - z], [z, w - 1 - x]][r];
      expected.set(key(p(4 + dx, 2, 5 + dz)), `${directions[r]}:${x === 0 && z === 0 ? "true" : "false"}`);
    }
    const code = `voxel.scope("wing", { rotate: ${r} }, () => {
      if (voxel.size.x !== ${w} || voxel.size.z !== ${d}) throw Error("size");
      voxel.box(0, 0, 0, ${w - 1}, 0, ${d - 1}, "oak_stairs");
      voxel.set(0, 0, 0, voxel.state("oak_stairs", { waterlogged: true, shape: "inner_left" }));
      if (!voxel.get(0, 0, 0).includes("facing=north,half=bottom,shape=inner_left,waterlogged=true")) throw Error("get");
    });`;
    const candidate = await run(code, { scene });
    for (const change of candidate.changes) {
      const { facing, waterlogged } = props(change.state);
      assert.equal(`${facing}:${waterlogged}`, expected.get(key(change)));
    }
    assert.equal(candidate.changes.length, 6);
  }
});

test("nested scopes compose affine coordinates before rounding and rotate whole doors and beds once", async () => {
  const candidate = await run(`
    voxel.scope({min:{x:4.125,y:1.25,z:4.25},max:{x:7.125,y:4.25,z:8.25}}, {rotate:1}, () => {
      voxel.scope({min:{x:0.25,y:0.25,z:0.25},max:{x:3.25,y:2.25,z:2.25}}, {rotate:3}, () => {
        voxel.door(0.5,0.5,1.5,"oak_door[hinge=right,open=true]","east");
        voxel.bed(1.5,0.5,0.5,"red_bed","east");
      });
    });
  `);
  const map = states(candidate.changes);
  const door = [...map].filter(([, value]) => value.includes("oak_door"));
  const bed = [...map].filter(([, value]) => value.includes("red_bed"));
  assert.deepEqual(door, [
    ["5,2,6", "minecraft:oak_door[facing=east,half=lower,hinge=right,open=true,powered=false]"],
    ["5,3,6", "minecraft:oak_door[facing=east,half=upper,hinge=right,open=true,powered=false]"],
  ]);
  assert.deepEqual(bed, [
    ["6,2,5", "minecraft:red_bed[facing=east,occupied=false,part=foot]"],
    ["7,2,5", "minecraft:red_bed[facing=east,occupied=false,part=head]"],
  ]);
  const scene = { ...defaultRequest.scene, guides: [
    whole,
    guide("parent", box(p(5, 1, 5), p(8, 2, 9))),
    guide("world-child", box(p(6, 1, 6), p(7, 2, 7))),
  ] };
  const absolute = await run(`voxel.scope("parent",{rotate:1},()=>voxel.scope("world-child",{rotate:3},()=>{
    voxel.block(0,0,0,"oak_log[axis=x]");
  }));`, { scene });
  assert.deepEqual(absolute.changes, [block(p(6, 1, 6), "minecraft:oak_log[axis=x]")]);
  const gapped = { ...scene, guides: [whole, guide("gap", box(p(1, 1, 1)), box(p(3, 1, 1)))] };
  await assert.rejects(run(`voxel.scope("gap",()=>voxel.box(0,0,0,2,0,0,"stone"))`, { scene: gapped }), /outside the active voxel scope/);
});

test("QuickJS exposes a frozen synchronous API and honors deterministic seeds, memory and timeout limits", async () => {
  const code = `
    if (!Object.isFrozen(voxel) || !Object.isFrozen(voxel.size) || !Object.isFrozen(voxel.palette) ||
        !Object.isFrozen(voxel.set) || [typeof fetch, typeof window, typeof process, typeof Date, typeof __workflowHost]
          .some(value => value !== 'undefined')) throw Error("host");
    for (let i=1;i<12;i++) voxel.block(i,0,0,Math.random()<0.5?"stone":"glass");
  `;
  const first = await run(code);
  assert.match(first.candidateId, /^[a-f0-9]{64}$/u);
  assert.deepEqual(await run(code), first);
  assert.notDeepEqual((await run(code, { seed: 1 })).changes, first.changes);
  assert.notEqual((await run(code, { baseGeneration: 7 })).candidateId, first.candidateId);
  assert.notEqual((await run(code, { baseMarker: "fork" })).candidateId, first.candidateId);
  assert.notEqual((await run(code, { projectId: "other" })).candidateId, first.candidateId);
  const localBox = JSON.stringify(box(p(1, 0, 0)));
  await assert.rejects(run(`voxel.scope(${localBox}, async () => {})`), /synchronous/);
  await assert.rejects(run(`void Promise.resolve().then(() => voxel.block(1,0,0, "glass")); 0;`), /asynchronous/);
  await assert.rejects(run(`void import("fs")`), /Imports are unavailable|synchronous/);
  await assert.rejects(run(`new ArrayBuffer(64 * 1024 * 1024)`), /out of memory/i);
  await assert.rejects(run(`for (;;) {}`, {}, { timeoutMs: 60 }), /timed out/);
  await assert.rejects(run(" ".repeat(160_001)), /source length/);
});

test("door and bed placements reject a blocked second cell without exposing a partial draft", async () => {
  const location = p(1, 1, 1);
  const start = { ...scope, writeMask: new Set([key(location)]) };
  for (const source of ['voxel.door(1,1,1,"minecraft:oak_door","north")', 'voxel.bed(1,1,1,"minecraft:red_bed","east")']) {
    await assert.rejects(run(`try { ${source}; } catch {} `, { scope: start }), /active write selection/);
    assert.equal((await run(source)).changes.length, 2);
  }
  assert.deepEqual(start.blocks, []);
});

test("box writes enforce project bounds, exact selection masks and block entities atomically", async () => {
  const chest = block(p(3, 1, 1), "minecraft:chest", Uint8Array.of(43, 8));
  const before = { ...scope, blocks: [chest], writeRange: box(p(1, 1, 1), p(3, 1, 1)), writeMask: new Set(["1,1,1", "3,1,1"]) };
  await assert.rejects(run(`try { voxel.box(1,1,1,3,1,1,"stone"); } catch {}`, { scope: before }), /write selection/);
  await assert.rejects(run(`voxel.box(1,1,1,3,1,1,"stone")`, {
    scope: { ...before, writeMask: undefined }, allowOverwriteUnowned: true,
  }), /protected block entity/);
  await assert.rejects(run(`voxel.block(1,1,1,"stone")`, { scope: { ...scope, writeMask: new Set() } }), /write selection/);
  await assert.rejects(run(`voxel.block(20,0,0,"stone")`), /build bounds/);
  await assert.rejects(run(`voxel.block(1,0,0,"stone")`, { guideId: "missing" }), /Unknown target guide missing/);
  const expansion = { nodeId: "build.whole", phase: "whole", guideId: "plot", expandStandalonePlot: true,
    scope: { ...scope, expandable: true }, scene: { guides: [{ ...whole, guideId: "plot", kind: "mass" }], ownership: [] } };
  await assert.rejects(run(`voxel.block(767,767,767,"stone")`, expansion), /build volume/);
  await assert.rejects(run(`voxel.block(1,0,0,"stone")`, { ...expansion, phase: "exterior" }), /default standalone plot/);
  const accepted = await run(`voxel.block(1,1,1,"stone")`, { scope: before });
  assert.deepEqual(accepted.changes, [block(p(1, 1, 1), "minecraft:stone")]);
  assert.deepEqual(chest, block(p(3, 1, 1), "minecraft:chest", Uint8Array.of(43, 8)));
  assert.deepEqual(before.blocks, [chest]);
});

test("replacePart splits exact spans, preserves user edits, neighbors and entities, and protects multi-cell groups", async () => {
  const neighbor = await run(`voxel.block(6,1,1,"stone_bricks"); voxel.block(7,1,1,"bookshelf");`, { partId: "neighbor" });
  let input = evolve(defaultRequest, neighbor);
  const built = await run(`voxel.box(1,1,1,5,1,1,"stone");`, input);
  assert.deepEqual(byPart(built).spans, [{ start: p(1, 1, 1), length: 5, state: "minecraft:stone", priority: 0, under: [{ state: air }] }]);
  input = evolve(input, built);
  const chest = block(p(3, 1, 1), "minecraft:chest", Uint8Array.of(2, 3, 4));
  const positionMap = cells(input.scope.blocks);
  positionMap.set("2,1,1", block(p(2, 1, 1), "minecraft:gold_block"));
  positionMap.set("3,1,1", chest);
  positionMap.delete("4,1,1");
  positionMap.set("8,1,1", block(p(8, 1, 1), "minecraft:emerald_block"));
  input = { ...input, scope: { ...input.scope, blocks: [...positionMap.values()] }, replacePart: true };
  const rebuilt = await run(`
    voxel.box(1,1,1,4,1,1,"oak_planks");
    voxel.box(6,1,1,8,1,1,"oak_planks");
    voxel.door(3,1,1,"oak_door");
  `, input);
  assert.deepEqual(rebuilt.changes, [block(p(1, 1, 1), "minecraft:oak_planks"), block(p(5, 1, 1), air)]);
  assert.deepEqual(rebuilt.summary, { added: 0, removed: 1, replaced: 1 });
  assert.deepEqual(byPart(rebuilt).spans.map(({ start, length }) => [start, length]), [[p(1, 1, 1), 1]]);
  assert.deepEqual(byPart(rebuilt, "neighbor"), byPart(neighbor, "neighbor"));
  assert.deepEqual(evolve(input, rebuilt).scope.blocks.find(value => key(value) === key(chest)), chest);
});

test("priority records ordered underlays, and clearing a hidden owner preserves the shared visible block", async () => {
  const position = p(2, 1, 2);
  const source = { ...defaultRequest, scope: { ...scope, blocks: [block(position, "minecraft:stone")] } };
  const target = JSON.stringify(box(position));
  const program = (priority, state) => `voxel.scope(${target},{priority:${priority}},()=>voxel.block(0,0,0,"${state}"));`;
  await assert.rejects(run(program(2, "glass"), source), /unowned block/);
  const a = await run(program(2, "glass"), { ...source, allowOverwriteUnowned: true });
  const first = evolve(source, a);
  const low = await run(program(1, "gold_block"), { ...first, partId: "low" });
  assert.deepEqual(low.changes, []);
  await assert.rejects(run(program(2, "gold_block"), { ...first, partId: "peer" }), /Equal-priority/);
  const b = await run(program(3, "gold_block"), { ...first, partId: "top" });
  assert.deepEqual(byPart(b, "top").spans[0].under, [{ state: "minecraft:stone" }, { state: "minecraft:glass", partId: "room", priority: 2 }]);
  const second = evolve(first, b);
  const hidden = await run(`voxel.clearOwn(2,1,2)`, second);
  assert.deepEqual(hidden.changes, []);
  assert.deepEqual(byPart(hidden, "top").spans[0].under, [{ state: "minecraft:stone" }]);
  const restored = await run(`voxel.clearOwn(2,1,2)`, { ...evolve(second, hidden), partId: "top" });
  assert.deepEqual(restored.changes, [block(position, "minecraft:stone")]);
});

test("a versioned aperture cuts only its matching locked host and preserves a waterlogged Create shaft", async () => {
  const floorGuide = guide("floor-guide", box(p(1, 2, 1), p(5, 2, 4)));
  const floor = await run(`voxel.box(1,2,1,5,2,4,"stone_bricks")`, { partId: "floor", guideId: "floor-guide",
    scene: { ...defaultRequest.scene, guides: [floorGuide] } });
  const base = evolve(defaultRequest, floor);
  const opening = p(3, 2, 2);
  const permit = { apertureId: "shaft", hostPartId: "floor", boxes: [box(opening)], purpose: "shaft", baseMarker: "sealed" };
  const catalog = { "create:shaft": createRegistry["create:shaft"] };
  const scene = { ...base.scene, guides: [whole, guide("drive", box(p(2, 2, 1), p(3, 2, 3))), guide("opening", box(opening))],
    shellLock: { baseMarker: "sealed", partIds: ["floor"] },
    interior: { baseMarker: "sealed", permits: [permit], guides: [], entry: p(0,0,0), portals: [], clearances: [], mechanicalAxes: [] } };
  const palette = { catalogHash: await workflowCatalogFingerprint(catalog), roles: [
    { roleId: "@shaft", state: "create:shaft[waterlogged=true,axis=x]", writable: true, forms: {} },
  ] };
  const input = { ...base, scene, nodeId: "build.interior", phase: "interior", baseMarker: "interior", partId: "shaft", scope: { ...base.scope, blockCatalog: catalog }, palette };
  const placed = await run(`voxel.scope("drive", {rotate:1,carve:"shaft"}, () => {
    voxel.carve(1,0,0);
    if (voxel.get(1,0,0) !== "minecraft:air") throw Error("carve not visible");
    voxel.block(1,0,0,"@shaft");
  });`, input);
  assert.deepEqual(placed.changes, [block(opening, "create:shaft[axis=z,waterlogged=true]")]);
  assert.deepEqual(byPart(placed, "shaft").spans[0].under, [{ state: air }, { state: "minecraft:stone_bricks", partId: "floor", priority: 0 }]);
  const carved = await run(`voxel.scope("opening",()=>voxel.carve("shaft"))`, input);
  assert.deepEqual(carved.changes, [block(opening, air)]);
  await assert.rejects(run(`voxel.carve("shaft",3,2,2); try { voxel.carve("shaft",4,2,2) } catch {}`, input), /outside aperture shaft/);
  await assert.rejects(run(`voxel.block(3,2,2,"@shaft")`, input), /shell locked/);
  await assert.rejects(run(`voxel.carve("shaft",3,2,2)`, { ...input, scene: { ...scene,
    interior: { ...scene.interior, permits: [{ ...permit, baseMarker: "stale" }] } } }), /stale aperture/);
  await assert.rejects(run(`voxel.carve("shaft",3,2,2)`, { ...input, scene: { ...scene,
    shellLock: { ...scene.shellLock, partIds: ["baseboard", "floor"] },
    ownership: [...scene.ownership, { ...byPart(floor, "floor"), partId: "baseboard", spans: [] }],
    interior: { ...scene.interior, permits: [{ ...permit, hostPartId: "baseboard" }] } } }), /does not match the visible locked host/);
  const released = await run("void 0", { ...evolve(input, placed), replacePart: true, baseMarker: "after-stairwell" });
  assert.deepEqual(released.changes, [block(opening, "minecraft:stone_bricks")]);
  await assert.rejects(run("void 0", { ...input, apertures: [{ apertureId: "shaft", position: opening }] }), /voxel.carve/);
  await assert.rejects(run("void 0", { ...input, palette: { ...palette, catalogHash: "stale" } }), /no longer matches/);
});

test("autoConnect converges on owned voxels, disconnects removal halos and leaves foreign states untouched", async () => {
  const code = `
    voxel.box(2,1,3,4,1,3,"cobblestone_wall");
    voxel.block(3,2,3,"stone");
    voxel.block(2,1,5,"glass_pane");
    voxel.block(3,1,5,"iron_bars");
    voxel.block(2,1,7,"oak_fence");
    voxel.block(3,1,7,"birch_fence");
    voxel.block(5,1,6,"oak_stairs[facing=north]");
    voxel.block(5,1,5,"oak_stairs[facing=west]");
  `;
  const foreign = block(p(4, 1, 5), "minecraft:glass_pane");
  let input = { ...defaultRequest, scope: { ...scope, blocks: [foreign] }, autoConnect: true };
  const first = await run(code, input);
  const map = states(first.changes);
  assert.deepEqual(props(map.get("3,1,3")), { east: "tall", north: "none", south: "none", up: "false", waterlogged: "false", west: "tall" });
  assert.equal(props(map.get("2,1,3")).up, "true");
  assert.equal(props(map.get("2,1,5")).east, "true");
  assert.equal(props(map.get("3,1,5")).east, "true");
  assert.equal(props(map.get("3,1,5")).west, "true");
  assert.equal(props(map.get("2,1,7")).east, "true");
  assert.equal(props(map.get("5,1,6")).shape, "outer_left");
  assert.ok(!map.has("4,1,5"));
  input = evolve(input, first);
  assert.deepEqual((await run(code, input)).changes, []);
  const removed = await run(`voxel.clearOwn(3,2,3); voxel.clearOwn(3,1,5); voxel.clearOwn(3,1,7); voxel.clearOwn(5,1,5);`, input);
  const after = states(removed.changes);
  assert.equal(props(after.get("3,1,3")).east, "low");
  assert.equal(props(after.get("2,1,5")).east, "false");
  assert.equal(props(after.get("2,1,7")).east, "false");
  assert.equal(props(after.get("5,1,6")).shape, "straight");
  assert.ok(!after.has("4,1,5"));
  const excluded = await run(`voxel.clearOwn(3,1,5)`, { ...input, scope: { ...input.scope, writeMask: new Set(["3,1,5"]) } });
  assert.deepEqual(excluded.changes, [block(p(3, 1, 5), air)]);
});

test("scoped builds replace matching ownership and reject unsupported engines and explicit apertures", async () => {
  const code = 'voxel.box(1,1,1,3,1,1,"oak_stairs[facing=west]")';
  await assert.rejects(run(code, { engine: "legacy_v1" }), /requires scoped_v2/);
  await assert.rejects(run(code, { apertures: [] }), /voxel.carve/);
  const first = await run(code, { nodeId: "build.shell" });
  const state = evolve({ ...defaultRequest, nodeId: "build.shell" }, first);
  const rerun = await run('voxel.block(1,1,1,"glass")', { ...state, replacePart: true });
  assert.deepEqual(rerun.summary, { added: 0, removed: 2, replaced: 1 });
  assert.equal(rerun.nodeId, "build.shell");
  assert.equal(byPart(rerun).engineVersion, "scoped_v2");
  const scene = { ...state.scene, shellLock: { partIds: ["room"], baseMarker: "sealed" } };
  await assert.rejects(run('voxel.block(1,1,1,"glass")', { ...state, scene,
    partId: "neighbor", nodeId: "build.rooms", phase: "interior" }), /shell locked/);
});

test("the Studio Worker wrapper cancels already-aborted requests before workers are created", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled by caller");
  controller.abort(reason);
  await assert.rejects(runWorkflowCandidateWorker({ ...defaultRequest, code: "0" }, controller.signal), error => error === reason);
});
