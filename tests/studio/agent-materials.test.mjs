import assert from "node:assert/strict";
import test from "node:test";
import { runAgentMaterialTool } from "../../apps/studio/src/agentMaterials.ts";
import { getAgentBlockFamily, getAgentBlockTone, readAgentVoxelPalette, writableAgentCatalog } from "../../packages/workflow-kernel/src/agentMaterialsCatalog.ts";
import createStates from "../../packages/mod-resources/src/data/create-registry/create-1.20.1-6.0.8.json" with {type:"json"};
import createColors from "../../packages/mod-resources/src/data/create-registry/create-color.json" with {type:"json"};

const p = (x, y, z = 0) => ({ x, y, z });
const block = (x, y, state, z = 0) => ({ ...p(x, y, z), state: "minecraft:" + state });
const part = (id, name, min, max) => ({ id, name, min, max });
const empty = { projectId: "material-fixture", revision: 5, blocks: [], parts: [] };
const call = (name, args = {}, scene = empty) => runAgentMaterialTool(name, args, scene);

test("texture refreshes retain the program catalog guard while changes to writable states invalidate it", () => {
  const block = { id: "furniture:chair", agent: { writable: true, states: { facing: ["north", "south"] } } };
  const before = writableAgentCatalog([block]);
  const refreshed = [structuredClone(block), { id: "minecraft:oak_planks", preview: {} }];
  assert.equal(writableAgentCatalog(refreshed, before), before);
  refreshed[0].agent.states.facing.push("west");
  assert.notEqual(writableAgentCatalog(refreshed, before), before);
  assert.notEqual(writableAgentCatalog([], before), before);
});

test("Java block search returns real state defaults, dates, tags and measured tones", () => {
  const oak = call("materials.search", { query: "oak stairs", limit: 1 });
  assert.equal(oak.version, "26.3");
  assert.equal(oak.nextOffset, 1);
  assert.equal(oak.blocks[0].id, "minecraft:oak_stairs");
  assert.equal(oak.blocks[0].defaults.half, "bottom");
  assert.deepEqual(oak.blocks[0].states.half, ["top", "bottom"]);
  assert.equal(oak.blocks[0].tone, "#a58651");
  assert.equal(oak.blocks[0].topTone, "#a58551");
  const next = call("materials.search", { query: "oak stairs", limit: 1, offset: oak.nextOffset });
  assert.notEqual(next.blocks[0].id, oak.blocks[0].id);
  const newest = call("materials.search", { query: "pale_oak_planks", since: "1.21", limit: 20 });
  assert(newest.blocks.some(entry => entry.id === "minecraft:pale_oak_planks" && entry.since === "1.21.4"));
  assert.equal(call("materials.search", { query: "pale_oak_planks", until: "1.20.1" }).total, 0);
  assert.equal(call("materials.search", { query: "oak_stairs", until: "1.20.1", limit: 1 }).blocks[0].defaults.facing, "north");
  const tones = call("materials.search", { tone: "#a58651", category: "stairs", tags: ["wood"], limit: 3 });
  assert.equal(tones.blocks[0].id, "minecraft:oak_stairs");
  assert.equal(tones.blocks[0].distance, 0);
  assert(tones.blocks.every(entry => entry.category === "stairs" && entry.tags.includes("wood")));
  const page = call("materials.search", { limit: 1024 });
  assert.equal(page.total, 1286);
  assert.equal(page.nextOffset, page.blocks.length);
  assert(page.blocks.length < 1024);
});

test("catalog includes available local mod properties without claiming a vanilla date or tone", () => {
  const catalog = { blocks: [{
    id: "create:test_slab", name: "Test Slab", states: { properties: [{ name: "type", values: ["top", "bottom", "double"] }] },
  }] };
  const result = call("materials.search", { query: "test_slab" }, { ...empty, catalog }).blocks[0];
  assert.equal(result.id, "create:test_slab");
  assert.deepEqual(result.states, { type: ["top", "bottom", "double"] });
  assert.equal(result.since, undefined);
  assert.equal(result.tone, undefined);
  assert.equal(result.status, "resource-only");
  assert.equal(result.writable, false);
  assert.equal(call("materials.search", { query: "test_slab", until: "1.20.1" }, { ...empty, catalog }).total, 0);
});

test("verified Create resources support bilingual, namespace, version, material and palette queries", () => {
  const resource = (id, nameEn, nameZh, materialClass, form, family) => {
    const key = "create:" + id;
    const { tone, topTone, full } = createColors[key] ?? {};
    return { id:key, name:nameZh, agent:{ ...createStates[key], nameEn, nameZh,
      materialClass, form, family, tone, topTone, tags:[materialClass, ...full ? ["full"] : []] } };
  };
  const family = "create:cut_andesite";
  const rows = [
    resource("andesite_pillar","Andesite Pillar","安山岩柱","stone"),
    resource("shaft","Shaft","传动杆","metal"),
    resource("cut_andesite","Cut Andesite","切制安山岩","stone","block",family),
    resource("cut_andesite_stairs","Cut Andesite Stairs","切制安山岩楼梯","stone","stairs",family),
    resource("cut_andesite_slab","Cut Andesite Slab","切制安山岩台阶","stone","slab",family),
  ];
  const local = { ...empty, catalog: { blocks: rows } };
  for (const query of ["Shaft", "传动杆", "create:shaft"]) {
    const [matching] = call("materials.search",{query,until:"1.20.1"},local).blocks;
    assert.equal(matching.id,"create:shaft");
    assert.equal(matching.version,"1.20.1");
    assert.equal(matching.status,"registry");
    assert.equal(matching.writable,true);
    assert.deepEqual(matching.defaults,{axis:"y",waterlogged:"false"});
  }
  assert.equal(call("materials.search",{query:"minecraft:shaft"},local).total,0);
  assert.equal(call("materials.search",{query:"minecraft:shaft stairs"},local).blocks.some(row=>row.id.startsWith("create:")),false);
  assert.equal(call("materials.search",{query:"create: stone"},local).blocks.every(row=>row.id.startsWith("create:")),true);
  assert.equal(call("materials.search",{query:"create:shaft",until:"1.20"},local).total,0);
  const [solid] = call("materials.search",{query:"create:cut_andesite",category:"stone",tags:["full"],tone:"#8e8e8f"},local).blocks;
  assert.equal(solid.id,"create:cut_andesite");
  assert.equal(solid.distance,0);
  assert.equal(solid.materialClass,"stone");
  const stairs = call("materials.search",{query:"切制安山岩楼梯",until:"1.20.1"},local).blocks[0];
  assert.deepEqual(stairs.states.waterlogged,["false","true"]);
  assert.deepEqual(stairs.defaults,{facing:"north",half:"bottom",shape:"straight",waterlogged:"false"});
  const catalog = Object.fromEntries(rows.map(({id,agent})=>[id,agent]));
  assert.equal(getAgentBlockTone("create:shaft[axis=z]",catalog),"#6c716d");
  const associated = getAgentBlockFamily("create:cut_andesite_stairs",catalog);
  assert.equal(associated.block,family);
  assert.deepEqual(associated.forms,{stairs:"create:cut_andesite_stairs",slab:"create:cut_andesite_slab"});
  const style = call("materials.gradient",{from:"create:cut_andesite",to:"andesite",steps:2,pool:["stone"]},local);
  assert.deepEqual(style.blocks,["create:cut_andesite","andesite"]);
  assert.equal(readAgentVoxelPalette(catalog).find(row=>row.id==="create:shaft").defaults.waterlogged,"false");
});

test("texture-sampled furniture can be named as gradient endpoints and intermediate stops", () => {
  const catalog = ["dark_chair", "gray_chair", "pale_chair"].map((name, index) => ({
    id: "workshop:" + name, name, agent: { status: "asset", writable: true, states: {},
      form: "chair", tags: ["wood"], tone: ["#151515", "#828282", "#efefef"][index] },
  }));
  const ids = catalog.map(row => row.id);
  const gradient = call("materials.gradient", { from: ids[0], to: ids[2], pool: [ids[1]], steps: 3 }, { ...empty, catalog: { blocks: catalog } });
  assert.deepEqual(gradient.blocks, ids);
});

test("family lookup identifies native forms, borrowed forms, and related stone variants", () => {
  const oak = call("materials.family", { id: "minecraft:oak_stairs[facing=east]" });
  assert.equal(oak.block, "oak_planks");
  assert.equal(oak.form, "stairs");
  assert.equal(oak.forms.door, "oak_door");
  assert.equal(oak.forms.stripped_log, "stripped_oak_log");
  assert.deepEqual(oak.borrowed, []);
  const deepslate = call("materials.family", { id: "polished_deepslate_wall" });
  assert.equal(deepslate.block, "polished_deepslate");
  assert(deepslate.related.includes("cracked_deepslate_tiles"));
  const smooth = call("materials.family", { id: "stone_bricks" });
  assert.equal(smooth.forms.wall, "stone_brick_wall");
  assert.throws(() => call("materials.family", { id: "missing_block" }), /Unknown block/u);
});

test("OKLab wool and explicit palettes preserve endpoints without introducing color into a neutral ramp", () => {
  const wool = call("materials.gradient", { from: "minecraft:white_wool", to: "black_wool", steps: 5, pool: ["wool"] });
  assert.deepEqual(wool.blocks, ["white_wool", "light_gray_wool", "gray_wool", "black_wool"]);
  assert.deepEqual(wool.colors, ["#eaeded", "#8e8f87", "#3f4548", "#16161b"]);
  const explicit = call("materials.gradient", { from: "white_wool", to: "black_wool", steps: 3, pool: ["gray_concrete"] });
  assert.deepEqual(explicit.blocks, ["white_wool", "gray_concrete", "black_wool"]);
  assert.throws(() => call("materials.gradient", { from: "oak_stairs", to: "oak_planks" }), /full block/u);
});

test("survival bill counts paired blocks and reuses live isolation, cut and hidden filters", () => {
  const scene = { ...empty, blocks: [
    block(0, 0, "oak_slab[type=double]"), block(1, 0, "oak_door[half=lower]"), block(1, 1, "oak_door[half=upper]"),
    block(2, 0, "white_bed[part=foot]"), block(3, 0, "white_bed[part=head]"),
    block(4, 0, "sunflower[half=lower]"), block(4, 1, "sunflower[half=upper]"),
    block(5, 0, "oak_sign"), block(6, 0, "diamond_block"), block(0, 3, "red_wool"),
  ], maxLayer: 1, filter: { isolatedPart: { min: p(0, 0), max: p(5, 4) }, hiddenParts: [{ min: p(4, 0), max: p(4, 1) }] } };
  const all = call("materials.bill", {}, scene);
  assert.equal(all.totalItems, 8);
  const byId = new Map(all.materials.map(row => [row.id, row]));
  for (const id of ["oak_door", "white_bed", "sunflower"]) assert.equal(byId.get("minecraft:" + id).count, 1);
  assert.equal(byId.get("minecraft:oak_slab").count, 2);
  assert.equal(byId.get("minecraft:white_bed").stackSize, 1);
  assert.equal(byId.get("minecraft:oak_sign").stackSize, 16);
  assert.equal(byId.get("minecraft:diamond_block").tier, 4);
  const visible = call("materials.bill", { onlyVisible: true }, scene);
  assert.equal(visible.totalItems, 5);
  assert.deepEqual(new Set(visible.materials.map(row => row.id)), new Set(["minecraft:oak_slab", "minecraft:oak_door", "minecraft:white_bed", "minecraft:oak_sign"]));
});

test("survival estimates distinguish sourcing, structure, terrain and team effort", () => {
  const scene = { ...empty, blocks: [
    ...Array.from({ length: 502 }, (_, x) => block(x, 4, "glass")),
    ...Array.from({ length: 20 }, (_, x) => block(x, 5, "diamond_block")),
    ...Array.from({ length: 28 }, (_, x) => block(x, 3, "dirt")),
  ], maxLayer: 4 };
  const whole = call("materials.feasibility", {}, scene);
  assert.equal(whole.structureBlocks, 522);
  assert.equal(whole.terraformBlocks, 28);
  assert.equal(whole.class, "lategame");
  assert.equal(whole.highestTier, 4);
  assert(whole.farms.includes("Glass auto-smelter"));
  assert(whole.requirements.includes("20 luxury items"));
  assert(whole.teamHours < whole.hours.total);
  assert(whole.assumptions.some(line => line.includes("three hours")));
  const scoped = call("materials.feasibility", { onlyVisible: true }, scene);
  assert.equal(scoped.highestTier, 1);
  assert(scoped.hours.gather < whole.hours.gather);
});

test("support checks leaf structures, accepts raised eaves over a terrace, and reports drops by path prefix", () => {
  const scene = { ...empty, blocks: [
    block(0, 4, "stone_bricks"), block(1, 4, "stone_bricks"), block(2, 8, "oak_planks"), block(3, 5, "oak_planks"),
    block(0, 3, "stone"), block(1, 0, "stone"), block(2, 3, "stone"), block(3, 3, "water"),
    block(6, 2, "oak_planks"),
  ], parts: [
    part("city", "City", p(0, 4), p(4, 10)),
    part("deck", "Deck", p(0, 4), p(3, 8)),
    part("shelter", "Woods/Shelter", p(6, 2), p(6, 2)),
  ] };
  const result = call("materials.support", { parts: ["City"] }, scene);
  assert.equal(result.checkedParts, 1);
  assert.equal(result.overhangingParts, 1);
  assert.deepEqual(result.parts[0], { part: "City/Deck", id: "deck", base: 4, overhanging: 2, columns: 4,
    deepestDrop: 4, bounds: { from: p(1, 4), to: p(3, 5) }, samples: [p(1, 4), p(3, 5)] });
  assert.equal(call("materials.support", { parts: ["City"], tolerance: 4 }, scene).overhangingParts, 0);
  const all = call("materials.support", { limit: 1 }, scene);
  assert.equal(all.overhangingParts, 2);
  assert.equal(all.parts.length, 1);
  assert.equal(all.truncated, true);
});
