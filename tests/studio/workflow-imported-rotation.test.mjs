import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { compileWorkflowCandidate } from "../../apps/studio/src/agentProgramsV2.ts";
import { workflowCatalogFingerprint } from "../../packages/workflow-kernel/src/workflowPalette.ts";
import { readResourceLayer, resolveResourceLayers } from "../../packages/mod-resources/src/index.ts";
import { rotateBlockState } from "../../packages/mod-resources/src/state-rotation.ts";

const position = (x, y, z) => ({ x, y, z });
const box = (min, max) => ({ min, max });
const block = (x, y, z, state) => ({ ...position(x, y, z), state });
const directions = ["north", "east", "south", "west"];
const bool = ["false", "true"];
const sides = ["none", "low", "tall"];

function run(code, blockCatalog, { blocks = [], palette, autoConnect } = {}) {
  const scope = { size: { width: 16, height: 8, length: 16 }, projectBounds: box(position(0, 0, 0), position(15, 7, 15)),
    writeRange: null, blocks, blockCatalog };
  const guide = { guideId: "room-guide", name: "Room", kind: "mass", boxes: [scope.projectBounds] };
  return compileWorkflowCandidate({ code, scope, palette, autoConnect, scene: { guides: [guide], ownership: [] }, seed: 7,
    engine: "scoped_v2", nodeId: "build.shell", phase: "exterior", projectId: "rotation", baseMarker: "base", baseGeneration: 2,
    partId: "room", guideId: "room-guide" });
}

test("imported state rotation permutes compatible directional and axis domains over all four turns", () => {
  const domains = {
    facing: [...directions, "up", "down"], horizontal_facing: directions, axis: ["x", "y", "z"],
    horizontal_axis: ["east_west", "north_south"], orientation: directions.map(side => "up_" + side),
    east: sides, north: sides, south: sides, west: sides,
    x: bool, z: bool, east_west: sides, north_south: ["tall", "none", "low"],
  };
  const original = "example:fixture[axis=x,east=tall,east_west=low,facing=up,horizontal_axis=north_south,horizontal_facing=north,north=low,north_south=none,orientation=up_west,south=none,west=tall,x=true,z=false]";
  const turned = "example:fixture[axis=z,east=low,east_west=none,facing=up,horizontal_axis=east_west,horizontal_facing=east,north=tall,north_south=low,orientation=up_north,south=tall,west=none,x=false,z=true]";
  const rotate = (state, turn) => rotateBlockState(state, turn, id => id === "example:fixture" ? { states: domains } : undefined);
  assert.equal(rotate(original, 1), turned);
  for (let turn = 0; turn < 4; turn++) {
    assert.equal(rotate(rotate(original, turn), (4 - turn) % 4), original);
    assert.equal(rotate(rotate(original, turn), 1), rotate(original, (turn + 1) % 4));
  }
});

test("unequal or incomplete imported domains and unrelated custom properties keep their values", () => {
  const domains = {
    axis: ["x", "z", "custom"], east: bool, north: bool, south: bool, west: sides,
    facing: ["north", "east"], horizontal_facing: [...directions, "diagonal"], rotation: ["0", "1"],
    custom_direction: directions, x: bool, z: sides,
  };
  const original = "example:fixture[axis=x,constructor=opaque,custom_direction=north,east=false,facing=north,horizontal_facing=east,north=true,rotation=1,south=false,west=tall,x=true,z=low]";
  const lookup = () => ({ states: domains });
  for (const turn of [1, 2, 3]) assert.equal(rotateBlockState(original, turn, lookup), original);
  assert.equal(rotateBlockState("example:old[facing=north,north=true]", 1, () => undefined), "example:old[facing=north,north=true]");
});

test("QuickJS nested scopes rotate palette lookups, box writes and inverse reads with the same imported domains", async () => {
  const state = "example:fixture[east=false,horizontal_facing=north,north=true,south=false,west=false]";
  const actual = "example:fixture[east=false,horizontal_facing=west,north=false,south=false,west=true]";
  const defaults = { east: "false", horizontal_facing: "north", north: "true", south: "false", west: "false" };
  const states = { east: bool, horizontal_facing: directions, north: bool, south: bool, west: bool };
  const catalog = { "example:fixture": { states, defaults } };
  const palette = { catalogHash: await workflowCatalogFingerprint(catalog), roles: [
    { roleId: "@fixture", state, writable: true, forms: { block: "example:fixture" } },
  ] };
  const candidate = await run(`
    voxel.scope({min:{x:3,y:1,z:3},max:{x:6,y:1,z:6}}, {rotate:1}, () => {
      voxel.scope({min:{x:0,y:0,z:0},max:{x:3,y:0,z:3}}, {rotate:2}, () => {
        const localState = ${JSON.stringify(state)};
        if (voxel.get(0,0,0) !== localState) throw Error("read snapshot");
        if (voxel.get(3,0,0) !== "example:old[facing=north,north=true]") throw Error("read unavailable block");
        voxel.block(1,0,0,"@fixture");
        voxel.set(2,0,0,voxel.palette["@fixture"]);
        voxel.box(0,0,1,1,0,1,voxel.state("@fixture.block", {north:true}));
        for (const [x,z] of [[1,0],[2,0],[0,1],[1,1]]) {
          if (voxel.get(x,0,z) !== localState) throw Error("read placement");
        }
      });
      if (!voxel.get(2,0,3).includes("horizontal_facing=south")) throw Error("read from parent frame");
    });`, catalog, { palette, blocks: [block(3, 1, 6, actual), block(3, 1, 3, "example:old[facing=north,north=true]")] });
  assert.deepEqual(candidate.changes, [block(3, 1, 4, actual), block(3, 1, 5, actual), block(4, 1, 5, actual), block(4, 1, 6, actual)]);
});

const fixtureDir = process.env.VOXEL_MOD_ROTATION_FIXTURES;
test("QuickJS rotates imported Furniture, Decorative Blocks and verified Create release states", { skip: !fixtureDir }, async () => {
  const files = ["create.jar", "another_furniture-forge-1.20.1-3.0.4.jar", "decorative_blocks-forge-1.20.1-4.1.3.jar"];
  const layers = await Promise.all(files.map(async file => readResourceLayer(await readFile(join(fixtureDir, file)))));
  assert.equal(layers[0].registry?.size, 643);
  const resources = new Map(resolveResourceLayers(layers).map(resource => [resource.id, resource]));
  const ids = ["another_furniture:oak_table", "another_furniture:oak_bench", "decorative_blocks:oak_beam",
    "decorative_blocks:oak_palisade", "decorative_blocks:oak_support", "create:metal_girder", "create:fluid_tank",
    "create:shaft", "create:cut_andesite_brick_wall", "create:track", "another_furniture:spruce_table",
    "decorative_blocks:spruce_beam", "create:cut_granite_brick_wall"];
  const catalog = Object.fromEntries(ids.map(id => {
    const agent = resources.get(id)?.agent;
    assert(agent, `${id} must be writable from its imported JAR`);
    return [id, agent];
  }));
  assert.equal(catalog["create:track"].status, "registry");
  assert.deepEqual(catalog["another_furniture:oak_table"].rotationCycles, [["leg_1", "leg_2", "leg_3", "leg_4"]]);
  for (const side of directions) assert.deepEqual(new Set(catalog["decorative_blocks:oak_palisade"].states[side]), new Set(bool));
  const states = [
    ["another_furniture:oak_table", { facing: "north", leg_1: true, leg_2: false, leg_3: false, leg_4: false },
      { facing: "east", leg_1: "false", leg_2: "true", leg_3: "false", leg_4: "false" }],
    ["another_furniture:oak_bench", { facing: "west", horizontal_1: "left", horizontal_2: "right" },
      { facing: "north", horizontal_1: "left", horizontal_2: "right" }],
    ["decorative_blocks:oak_beam", { axis: "x" }, { axis: "z" }],
    ["decorative_blocks:oak_palisade", { east: true, north: false, south: false, west: false },
      { east: "false", north: "false", south: "true", west: "false" }],
    ["decorative_blocks:oak_support", { facing: "north", horizontal: "big", vertical: "small", up: true },
      { facing: "east", horizontal: "big", vertical: "small", up: "true" }],
    ["create:metal_girder", { bottom: true, top: false, x: true, z: false },
      { bottom: "true", top: "false", x: "false", z: "true" }],
    ["create:fluid_tank", { shape: "window_ne" }, { shape: "window_se" }],
    ["create:shaft", { axis: "x", waterlogged: true }, { axis: "z", waterlogged: "true" }],
    ["create:cut_andesite_brick_wall", { east: "none", north: "tall", south: "none", west: "low", waterlogged: true },
      { east: "tall", north: "low", south: "none", west: "none", waterlogged: "true" }],
  ];
  const palette = { catalogHash: await workflowCatalogFingerprint(catalog), roles: [
    { roleId: "@shaft", state: "create:shaft[axis=x,waterlogged=true]", writable: true, forms: {} },
  ] };
  const replacements = [
    [states[0], "another_furniture:spruce_table"], [states[2], "decorative_blocks:spruce_beam"],
    [states[8], "create:cut_granite_brick_wall"]
  ];
  const changed = await run(`
    for (const [x,[[source,props],target]] of ${JSON.stringify(replacements)}.entries()) {
      voxel.block(x,1,1,voxel.state(source,props));
      const p={x,y:1,z:1};
      voxel.replaceWhere({min:p,max:p},[{from:source,to:target}]);
    }`, catalog);
  assert.equal(changed.changes.length, replacements.length);
  for (const [i, [[, props], id]] of replacements.entries()) {
    assert.equal(changed.changes[i].state.split("[")[0], id);
    for (const [key, value] of Object.entries(props)) assert.ok(changed.changes[i].state.includes(key + "=" + value));
  }
  const z = states.length - 1;
  const candidate = await run(`
    voxel.scope({min:{x:2,y:1,z:2},max:{x:5,y:1,z:${2 + z}}}, {rotate:2}, () => {
      voxel.scope({min:{x:0,y:0,z:0},max:{x:3,y:0,z:${z}}}, {rotate:3}, () => {
        for (const [i,[id,props]] of ${JSON.stringify(states)}.entries()) {
          const state = id === "create:shaft" ? voxel.palette["@shaft"] : voxel.state(id,props);
          voxel.block(i,0,0,state);
          if (voxel.get(i,0,0) !== state) throw Error("inverse " + id);
        }
      });
    });`, catalog, { palette, autoConnect: true });
  assert.equal(candidate.changes.length, states.length);
  for (const [i, [id, , expected]] of states.entries()) {
    const state = Object.entries({ ...catalog[id].defaults, ...expected }).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, value]) => `${key}=${value}`).join(",");
    assert.deepEqual(candidate.changes[i], block(5, 1, 2 + i, `${id}[${state}]`));
  }
  await assert.rejects(run(`voxel.scope({min:{x:0,y:0,z:0},max:{x:0,y:0,z:0}}, {rotate:1}, () => {
    voxel.block(0,0,0,"create:track");
  });`, catalog), /unsupported_transform: create:track has shape=/);
});
