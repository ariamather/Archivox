import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { strToU8, zipSync } from "fflate";
import { readVerifiedBlockResources } from "../src/index.ts";
import { listAgentMaterialBlocks } from "../../workflow-kernel/src/agentMaterialsCatalog.ts";
import { blockPreviewStatus } from "../src/models.ts";
import registry from "../src/data/create-registry/create-1.20.1-6.0.8.json" with { type:"json" };
import colors from "../src/data/create-registry/create-color.json" with { type:"json" };

test("Create registry covers the measured release and records only allowed default values", () => {
  assert.equal(Object.keys(registry).length, 643);
  assert.equal(Object.values(registry).reduce((sum, row) => sum + Object.keys(row.states).length, 0), 1552);
  for (const [id, { states, defaults }] of Object.entries(registry)) {
    assert.match(id, /^create:[a-z0-9_/]+$/);
    assert.deepEqual(Object.keys(states), Object.keys(defaults));
    for (const [field, value] of Object.entries(defaults)) assert(states[field].includes(value), `${id} ${field}`);
  }
  assert.deepEqual(registry["create:andesite_pillar"].defaults, {axis:"y",east:"false",north:"false",south:"false",west:"false"});
  assert.deepEqual(registry["create:shaft"].defaults, {axis:"y",waterlogged:"false"});
  assert.deepEqual(registry["create:cut_andesite_stairs"].defaults, {facing:"north",half:"bottom",shape:"straight",waterlogged:"false"});
  assert.deepEqual(colors["create:andesite_pillar"], {tone:"#848486",topTone:"#8f8f8f",full:true});
  assert.deepEqual(colors["create:shaft"], {tone:"#6c716d",topTone:"#747874"});
  assert.deepEqual(colors["create:cut_andesite_stairs"], {tone:"#8e8e8f",topTone:"#8e8e8f"});
  assert.equal(colors["create:copycat_panel"], undefined);
});

test("an unsigned Create block gets only its asset-derived metadata", async () => {
  const zip = zipSync({
    "assets/create/blockstates/shaft.json":strToU8('{"variants":{"axis=x":{"model":"create:block/shaft"}}}'),
    "assets/create/lang/zh_cn.json":strToU8('{"block.create.shaft":"假传动杆"}'),
  });
  const [shaft] = await readVerifiedBlockResources(zip);
  assert.equal(shaft.id, "create:shaft");
  assert.equal(shaft.name, "假传动杆");
  assert.deepEqual(shaft.states.properties, [{name:"axis",values:["x"]}]);
  assert.equal(shaft.agent.status, "asset");
  assert.equal(shaft.agent.writable, true);
  assert.deepEqual(shaft.agent.states, { axis: ["x"] });
  assert.deepEqual(shaft.agent.defaults, { axis: "x" });
  assert.equal(shaft.agent.tone, undefined);
  const [row] = listAgentMaterialBlocks({ query: shaft.id }, [shaft]).blocks;
  assert.equal(row.status, "asset");
  assert.equal(row.version, undefined);
  assert.deepEqual(row.defaults, { axis: "x" });
});

const jar = process.env.VOXEL_CREATE_608_JAR;
test("authentic Create JAR receives registry data and exact colors while the altered JAR derives assets", {skip:!jar}, async () => {
  const bytes = await readFile(jar);
  const catalog = await readVerifiedBlockResources(bytes);
  assert.equal(catalog.length, 643);
  assert.equal(catalog.filter(block=>block.agent).length, catalog.length);
  for (const { id, agent } of catalog) {
    assert.equal(agent.status, "registry", id);
    assert.deepEqual(agent.states, registry[id].states, id);
    assert.deepEqual(agent.defaults, registry[id].defaults, id);
    assert.equal(agent.tone, colors[id]?.tone, id);
    assert.equal(agent.topTone, colors[id]?.topTone, id);
  }
  const at = id => catalog.find(block=>block.id === "create:" + id);
  const shaft = at("shaft");
  assert.equal(shaft.agent.nameZh,"传动杆");
  assert.equal(shaft.agent.nameEn,"Shaft");
  assert.deepEqual(shaft.agent.defaults,{axis:"y",waterlogged:"false"});
  assert.deepEqual(shaft.states.properties,[{name:"axis",values:["x","y","z"]}]);
  assert.equal(shaft.agent.tone,"#6c716d");
  assert.equal(at("andesite_casing").agent.materialClass,undefined);
  assert.equal(at("cut_andesite_brick_stairs").agent.family,"create:cut_andesite_bricks");
  assert.equal(blockPreviewStatus(shaft.preview,"create:shaft[axis=z,waterlogged=true]"),"model");
  assert(at("copycat_panel").agent);
  assert.equal(at("copycat_panel").agent.tone,undefined);
  assert.equal(blockPreviewStatus(at("copycat_panel").preview,"create:copycat_panel[facing=up,waterlogged=false]"),"placeholder");

  const modified = Buffer.from(bytes);
  modified[10] ^= 1; // DOS timestamp in the first ZIP local header, not the compressed entry.
  const relative = await readVerifiedBlockResources(modified);
  assert.equal(relative.length, 643);
  assert(relative.every(block=>block.agent?.status === "asset"));
  const unsignedShaft = relative.find(block=>block.id === "create:shaft").agent;
  assert.equal(unsignedShaft.status, "asset");
  assert.deepEqual(unsignedShaft.defaults, { axis: "y" });
  assert.equal(unsignedShaft.states.waterlogged, undefined);
});
