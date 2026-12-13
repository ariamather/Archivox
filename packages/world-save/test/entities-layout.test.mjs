import assert from "node:assert/strict";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { Int8, Int32, write, TAG, TAG_TYPE } from "nbtify";
import { normalizeBuildBlockState } from "../../agent-tools/src/build-operations.ts";
import { writeFlatWorld } from "../src/index.ts";
import { blockAt, decodeNbt, readRegions, types } from "./readback.mjs";

const spec = { levelName: "Mod gallery", seed: 123n };
const item = (id, count = 1) => ({ id, Count: new Int8(count) });
const log = (wood, axis) => ({ Name: "minecraft:" + wood + "_log", Properties: { axis } });
const slot = (wood, axis) => ({ material: log(wood, axis), consumedItem: item("minecraft:" + wood + "_log"), enableCT: new Int8(1) });
const text = { messages: ['{"text":"Hello"}', '""', '""', '""'], color: "black", has_glowing_text: new Int8(0) };
function envelope(Id, Data) {
  return write({ Id, Pos: new Int32Array([999, -888, 777]), Data }, { endian: "big", compression: null, rootName: "" });
}
function memory() {
  const files = new Map();
  return { files, file: (path, bytes) => files.set(path, bytes), close() {} };
}

test("Studio producer aliases place their exact Java 1.20.1 blocks and preserve properties", async () => {
  const states = ["chain[axis=x]", "grass", "grass_path"].map(value => normalizeBuildBlockState(value));
  assert.deepEqual(states, ["minecraft:iron_chain[axis=x]", "minecraft:short_grass", "minecraft:dirt_path"]);
  states.push("minecraft:grass_path", "minecraft:sign[rotation=8]", "minecraft:wall_sign[facing=east]", "mod:iron_chain[axis=x]");
  const blocks = states.map((state, x) => ({ x, y: 0, z: 0, state }));
  const sink = memory();
  await writeFlatWorld(spec, [{ id: "aliases", blocks }], sink);
  const chunk = readRegions(sink.files).get("0,0");
  assert.deepEqual(blocks.map(({ x }) => blockAt(chunk, x, 64, 0)), [
    { Name: "minecraft:chain", Properties: { axis: "x" } }, { Name: "minecraft:grass" },
    { Name: "minecraft:dirt_path" }, { Name: "minecraft:dirt_path" },
    { Name: "minecraft:oak_sign", Properties: { rotation: "8" } },
    { Name: "minecraft:oak_wall_sign", Properties: { facing: "east" } },
    { Name: "mod:iron_chain", Properties: { axis: "x" } },
  ]);
});

test("validate Java 1.20.1 entity types against shells and normalize unqualified entity IDs", async () => {
  const run = async (state, id) => {
    const blocks = [{ state, x: 0, y: 0, z: 0, entity: await envelope(id, {}) }];
    const sink = memory();
    await writeFlatWorld(spec, [{ id: "pair", blocks }], sink);
    return readRegions(sink.files).get("0,0").block_entities[0].id;
  };
  for (const [shell, id] of [
    ["chest", "chest"], ["furnace", "furnace"], ["spawner", "mob_spawner"], ["piglin_wall_head", "skull"],
    ["bee_nest", "beehive"], ["suspicious_sand", "brushable_block"], ["red_shulker_box", "shulker_box"],
    ["cherry_wall_hanging_sign", "hanging_sign"], ["addon:custom_chest", "chest"],
  ]) assert.equal(await run(shell, id), "minecraft:" + id);
  await assert.rejects(run("stone", "minecraft:chest"), /minecraft:stone .*cannot carry minecraft:chest/);
  await assert.rejects(run("furnace", "chest"), /requires minecraft:furnace, got minecraft:chest/);
  await assert.rejects(run("addon:custom_chest", "missing_vanilla_type"), /Unknown Java 1.20.1 block entity/);
  assert.equal(await run("addon:custom_chest", "storage:unknown"), "storage:unknown");
});

test("vanilla inventory items contribute their mod IDs while unrelated NBT remains opaque", async () => {
  async function required(state, id, data) {
    const sink = memory();
    const blocks = [{ x: 0, y: 0, z: 0, state, entity: await envelope(id, data) }];
    await writeFlatWorld(spec, [{ id: "inventory", blocks }], sink);
    return JSON.parse(new TextDecoder().decode(sink.files.get("requiredMods.json"))).namespaces;
  }
  const inventory = { Items: [{ Slot: new Int8(0), ...item("create:brass_ingot") }],
    Label: "unrelated:caption", Custom: { id: "unrelated:item" } };
  assert.deepEqual(await required("chest", "chest", inventory), ["create"]);
  assert.deepEqual(await required("hopper", "hopper", inventory), ["create"]);
  assert.deepEqual(await required("oak_sign", "sign", inventory), []);
  assert.deepEqual(await required("jukebox", "jukebox", { RecordItem: item("music:record") }), ["music"]);
  assert.deepEqual(await required("lectern", "lectern", { Book: item("manuals:guide") }), ["manuals"]);
  assert.deepEqual(await required("addon:custom", "addon:entity", inventory), ["addon"]);
});

test("panel, step, byte, chest, sign and unknown entities retain typed payloads at absolute positions", async () => {
  const fixtures = [
    ["create:copycat_panel[waterlogged=false,facing=east]", "create:copycat",
      { Material: log("spruce", "z"), Item: item("minecraft:spruce_log") }],
    ["create:copycat_step[half=top,facing=south]", "create:copycat",
      { Material: { Name: "minecraft:quartz_pillar", Properties: { axis: "x" } }, Item: item("minecraft:quartz_pillar") }],
    ["copycats:copycat_byte[bottom_northwest=true,top_southeast=true]", "copycats:multistate_copycat",
      { material_data: { bottom_northwest: slot("oak", "x"), top_southeast: slot("birch", "z") } }],
    ["minecraft:chest[facing=north,type=single]", "minecraft:chest",
      { Items: [{ Slot: new Int8(0), ...item("minecraft:torch", 16) }] }],
    ["minecraft:oak_sign[rotation=8]", "minecraft:sign", { is_waxed: new Int8(1), front_text: text, back_text: text }],
    ["workshop:lamp", "workshop:custom_entity", {
      id: "stale", x: new Int32(101), keepPacked: new Int8(1),
      Empty: Object.assign([], { [TAG_TYPE]: TAG.LONG }), Bytes: new Int8Array([-1, 10]), Tick: 123456789012345n,
    }],
  ];
  const blocks = await Promise.all(fixtures.map(async ([state, id, data], i) =>
    ({ state, x: -99 + i * 205, y: -33 + i * 16, z: -48 + i * 204, entity: await envelope(id, data) })));
  const sink = memory();
  const { stamps: [entry] } = await writeFlatWorld(spec, [{ id: "fixtures", blocks }], sink);
  const chunks = readRegions(sink.files);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(sink.files.get("requiredMods.json"))), {
    namespaces: ["copycats", "create", "workshop"],
  });
  for (const [i, [state, id, data]] of fixtures.entries()) {
    const { x, y, z } = entry.bounds.min;
    const wx = x + i * 205, wy = y + i * 16, wz = z + i * 204;
    const c = chunks.get([Math.floor(wx / 16), Math.floor(wz / 16)].join());
    assert.equal(c.block_entities.length, 1);
    const [e] = c.block_entities;
    assert.deepEqual([e.id, e.x, e.y, e.z, e.keepPacked], [id, wx, wy, wz, 0]);
    assert.deepEqual([e[types].x, e[types].y, e[types].z, e[types].keepPacked], [3, 3, 3, 1]);
    const saved = blockAt(c, wx, wy, wz);
    assert.equal(saved.Name, state.split("[")[0]);
    assert.deepEqual(Object.keys(saved.Properties ?? {}), Object.keys(saved.Properties ?? {}).sort());
    const reference = decodeNbt(await envelope(id, data)).Data;
    for (const key of Object.keys(data).filter(k => !["id", "x", "keepPacked"].includes(k))) {
      assert.deepEqual(e[key], reference[key]);
      assert.equal(e[types][key], reference[types][key]);
    }
    if (e.Item) assert.equal(e.Item[types].Count, 1);
    if (e.material_data) {
      for (const part of Object.values(e.material_data)) {
        assert.equal(part[types].enableCT, 1);
        assert.equal(part.consumedItem[types].Count, 1);
      }
    }
    if (e.Items) assert.deepEqual(e.Items[0][types], { Slot: 1, id: 8, Count: 1 });
    if (e.front_text) assert.equal(e.front_text.messages[types], 8);
    if (e.Empty) assert.equal(e.Empty[types], 4);
  }
});

test("order, chunk-aligned plots, 16-block corridors and safe directional teleports", async () => {
  const sizes = [[19, 31], [3, 20], [33, 25], [36, 3], [4, 45], [19, 18], [1, 5]];
  const fronts = ["north", "south", "east", "west", "east", "north", undefined];
  const stamps = sizes.map(([w, d], i) => ({ id: "plot-" + i, front: fronts[i], blocks: [
    { x: -8, y: 77, z: 35, state: "minecraft:stone" }, { x: w - 9, y: 78, z: d + 34, state: "minecraft:stone" },
  ] }));
  const sink = memory();
  const result = await writeFlatWorld(spec, stamps, sink);
  const { spawn, stamps: entries } = result;
  assert.deepEqual(entries.map(e => e.id), stamps.map(s => s.id));
  assert.deepEqual(spawn, entries[0].entrance);
  const level = decodeNbt(gunzipSync(sink.files.get("level.dat"))).Data;
  assert.deepEqual([level.SpawnX, level.SpawnY, level.SpawnZ, level.SpawnAngle], [spawn.x, spawn.y, spawn.z, spawn.yaw]);
  assert.ok(entries.some(e => e.bounds.min.x < 0) && entries.some(e => e.bounds.min.z < 0));
  assert.ok(entries.some(e => e.bounds.max.x > 0) && entries.some(e => e.bounds.max.z > 0));
  entries.forEach(({ bounds: { min, max }, entrance: p, tp }, i) => {
    assert.equal(min.x & 15, 0);
    assert.equal(min.z & 15, 0);
    assert.deepEqual([max.x - min.x + 1, max.z - min.z + 1], sizes[i]);
    assert.equal(p.y, 64);
    const f = fronts[i] ?? "south";
    const expected = { north: [0, min.z - 6, p.z], south: [180, max.z + 6, p.z],
      west: [-90, min.x - 6, p.x], east: [90, max.x + 6, p.x] }[f];
    assert.equal(p.yaw, expected[0]);
    assert.equal(expected[1], expected[2]);
    assert.equal(tp, `/tp @s ${p.x + 0.5} ${p.y} ${p.z + 0.5} ${p.yaw} 0`);
    for (const [j, { bounds: b }] of entries.entries()) {
      assert.ok(p.x < b.min.x || p.x > b.max.x || p.z < b.min.z || p.z > b.max.z);
      if (i !== j) assert.ok(Math.max(min.x - b.max.x, b.min.x - max.x, min.z - b.max.z, b.min.z - max.z) >= 17);
    }
  });
});

test("reject invalid shells, air entities, duplicates, out-of-height stamps and seeds", async () => {
  const entity = await envelope("minecraft:furnace", {});
  const b = { x: 0, y: 1, z: 2, state: "minecraft:stone" };
  const run = (blocks, options) => writeFlatWorld({ ...spec, ...options }, [{ id: "bad", blocks }], memory());
  for (const state of ["create:copycat_panel", "create:copycat_step", "copycats:copycat_byte", "minecraft:chest", "minecraft:oak_wall_sign"]) {
    await assert.rejects(run([{ ...b, state, entity }]), /requires .*got minecraft:furnace/);
  }
  for (const state of ["air", "minecraft:cave_air", "minecraft:void_air"]) {
    await assert.rejects(run([{ ...b, state, entity }]), /Air cannot carry/);
  }
  await assert.rejects(run([b, b]), /Duplicate block/);
  await assert.rejects(run([b, { ...b, y: 257 }]), /build height/);
  await assert.rejects(run([]), /no occupied blocks/);
  await assert.rejects(run([b], { seed: 1n << 63n }), /seed/);
  await assert.rejects(run([{ ...b, x: 0.5 }]), /position/);
});

test("validate vanilla palette names and properties against Java 1.20.1 and pass through mod states", async () => {
  const run = (state, sink) => writeFlatWorld(spec, [{ id: "palette", blocks: [{ x: 0, y: 0, z: 0, state }] }], sink);
  for (const state of ["pale_oak_planks", "minecraft:barrier[waterlogged=false]", "minecraft:oak_log[axis=north]", "air[ignored=true]"]) {
    const sink = memory();
    await assert.rejects(run(state, sink), error => error.message.includes("Unsupported Java 1.20.1") && error.message.includes(state));
    assert.equal(sink.files.size, 0);
  }
  const sink = memory();
  await run("addon:barrier[waterlogged=true,axis=north]", sink);
  assert.deepEqual(blockAt(readRegions(sink.files).get("0,0"), 0, 64, 0), {
    Name: "addon:barrier", Properties: { axis: "north", waterlogged: "true" },
  });
});

test("required mods include entity, material and consumed-item namespaces, plus Create for a byte-only gallery", async () => {
  async function namespaces(state, id, data) {
    const sink = memory();
    const blocks = [{ x: 0, y: 0, z: 0, state, entity: await envelope(id, data) }];
    await writeFlatWorld(spec, [{ id: "mods", blocks }], sink);
    return JSON.parse(new TextDecoder().decode(sink.files.get("requiredMods.json"))).namespaces;
  }
  assert.deepEqual(await namespaces("copycats:copycat_byte", "copycats:multistate_copycat", {}), ["copycats", "create"]);
  const templateData = {
    Material: { Name: "facings:marble" }, Item: item("items:marble_plate"),
    Label: "unrelated:caption", Custom: { id: "unrelated:item", Name: "unrelated:block" },
  };
  for (const shell of ["create:copycat_panel", "create:copycat_step"]) {
    assert.deepEqual(await namespaces(shell, "create:copycat", templateData), ["create", "facings", "items"]);
  }
  const part = { material: { Name: "facings:marble" }, consumedItem: item("items:chisel") };
  assert.deepEqual(await namespaces("copycats:copycat_byte", "copycats:multistate_copycat", {
    material_data: { top_southeast: part, unrelated: { material: { Name: "unrelated:block" } } },
  }), ["copycats", "create", "facings", "items"]);
  assert.deepEqual(await namespaces("shells:custom", "storage:lamp", templateData), ["shells", "storage"]);
});
