import assert from "node:assert/strict";
import { test } from "node:test";
import { parseBlockState } from "../src/blockstates.ts";
import { rows as createRegistry } from "../src/create-registry-data.ts";
import { rotateBlockState } from "../src/state-rotation.ts";
import { connectedBlockState } from "../src/state-connections.ts";

const p = (x, y, z) => ({ x, y, z });
const properties = state => parseBlockState(state).properties;
const rotate = (state, turns) => rotateBlockState(state, turns, id =>
  createRegistry[id] && { ...createRegistry[id], status: "registry" });

test("state rotation is canonical, invertible, and preserves vertical state and handedness", () => {
  const samples = [
    "minecraft:oak_stairs[facing=north,half=top,shape=outer_right,waterlogged=true]",
    "minecraft:oak_door[facing=south,half=upper,hinge=right,open=true,powered=false]",
    "minecraft:red_bed[facing=west,occupied=false,part=head]",
    "minecraft:rail[shape=south_east,waterlogged=true]",
    "minecraft:powered_rail[powered=true,shape=ascending_north,waterlogged=false]",
    "minecraft:furnace[facing=east,lit=true]",
    "minecraft:oak_sign[rotation=13,waterlogged=true]",
    "minecraft:barrel[facing=up,open=false]",
    "minecraft:jigsaw[orientation=down_east]",
    "create:shaft[axis=x,waterlogged=true]",
    "create:shaft[axis=y,waterlogged=true]",
    "create:andesite_pillar[axis=x,east=false,north=true,south=false,west=false]",
    "minecraft:cobblestone_wall[east=none,north=tall,south=low,up=true,waterlogged=false,west=none]",
    "create:fluid_tank[bottom=true,shape=window_ne,top=true]",
  ];
  for (const state of samples) for (let turn = 0; turn < 4; turn++) {
    const rotated = rotate(state, turn);
    assert.equal(rotate(rotated, (4 - turn) % 4), state);
    assert.equal(rotate(rotated, 1), rotate(state, (turn + 1) % 4));
  }
  assert.equal(rotate(samples[3], 1), "minecraft:rail[shape=south_west,waterlogged=true]");
  assert.equal(rotate(samples[6], 1), "minecraft:oak_sign[rotation=1,waterlogged=true]");
  assert.equal(rotate(samples[8], 1), "minecraft:jigsaw[orientation=down_south]");
  assert.equal(rotate(samples[9], 1), "create:shaft[axis=z,waterlogged=true]");
  assert.deepEqual(properties(rotate(samples[11], 1)), { axis: "z", east: "true", north: "false", south: "false", west: "false" });
  assert.equal(rotate(samples[13], 1), "create:fluid_tank[bottom=true,shape=window_se,top=true]");
  assert.equal(rotate("create:other[unverified_facing=diagonal]", 1), "create:other[unverified_facing=diagonal]");
  assert.throws(() => rotate("create:track[shape=cr_ndx,turn=false,waterlogged=false]", 1), /unsupported_transform/);
});

test("connections use fence groups, gate orientation, matching stair halves and solid faces", () => {
  const center = p(2, 2, 2);
  const map = new Map();
  const key = ({ x, y, z }) => [x, y, z].join(",");
  const at = (position, state) => map.set(key(position), state);
  const read = position => map.get(key(position));
  const full = id => id === "minecraft:stone";
  const fixed = state => properties(connectedBlockState(center, state, read, full));
  const fence = "minecraft:oak_fence[east=false,north=false,south=false,waterlogged=true,west=false]";
  at(p(2, 2, 1), "minecraft:nether_brick_fence");
  at(p(3, 2, 2), "minecraft:oak_fence_gate[facing=north]");
  at(p(2, 2, 3), "minecraft:birch_fence");
  at(p(1, 2, 2), "minecraft:stone");
  assert.deepEqual(fixed(fence), { east: "true", north: "false", south: "true", waterlogged: "true", west: "true" });
  assert.equal(connectedBlockState(center, "minecraft:oak_fence[east=true,north=false,south=true,waterlogged=true,west=true]", read, full), undefined);

  const stair = "minecraft:oak_stairs[facing=north,half=bottom,shape=straight,waterlogged=true]";
  at(p(2, 2, 1), "minecraft:oak_stairs[facing=east,half=top]");
  at(p(2, 2, 3), "minecraft:oak_stairs[facing=west,half=bottom]");
  assert.equal(fixed(stair).shape, "inner_left");
  at(p(2, 2, 1), "minecraft:oak_stairs[facing=east,half=bottom]");
  assert.equal(fixed(stair).shape, "outer_right");

  const pane = "minecraft:glass_pane[east=false,north=false,south=false,waterlogged=true,west=false]";
  at(p(3, 2, 2), "minecraft:oak_stairs[facing=west,half=bottom,shape=straight]");
  at(p(2, 2, 1), "minecraft:oak_slab[type=top]");
  at(p(2, 2, 3), "minecraft:iron_bars");
  assert.deepEqual(fixed(pane), { east: "true", north: "false", south: "true", waterlogged: "true", west: "true" });
});

test("a wall cap changes its arms and post with bottom support and keeps its waterlogged property", () => {
  const wall = "minecraft:cobblestone_wall[east=none,north=none,south=none,up=true,waterlogged=true,west=none]";
  const position = p(0, 0, 0);
  const read = above => ({ x, y, z }) => (x === 0 && z === 0 && y === 1) ? above : (y === 0 && z === 0 && Math.abs(x) === 1) ? wall : undefined;
  const full = id => id === "minecraft:stone";
  const expected = { east: "low", north: "none", south: "none", up: "false", waterlogged: "true", west: "low" };
  assert.deepEqual(properties(connectedBlockState(position, wall, read(undefined), full)), expected);
  assert.deepEqual(properties(connectedBlockState(position, wall, read("minecraft:stone_slab[type=top]"), full)), expected);
  assert.deepEqual(properties(connectedBlockState(position, wall, read("minecraft:stone_slab[type=bottom]"), full)),
    { ...expected, east: "tall", west: "tall" });
  assert.deepEqual(properties(connectedBlockState(position, wall,
    read("minecraft:cobblestone_wall[east=none,north=low,south=none,up=true,waterlogged=false,west=none]"), full)),
    { ...expected, up: "true" });
});
