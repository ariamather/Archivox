import assert from "node:assert/strict";
import test from "node:test";
import { SceneHistory } from "../../core/src/index.ts";
import { encodeProjectFile, decodeProjectFile } from "../../project-file/src/index.ts";
import { templateProfile } from "../../mod-resources/src/template-profiles.ts";
import { buildSeed } from "../../../apps/cli/pipeline.mjs";
import { plotBounds } from "../../../apps/cli/recipe.mjs";
import { writeFlatWorld } from "../src/index.ts";
import { readRegions, blockAt } from "./readback.mjs";

test("Node multi-job template edits survive project reopening and reach final Anvil slots", async () => {
  const panel = "create:copycat_panel";
  const step = "create:copycat_step";
  const byte = "copycats:copycat_byte";
  const blockCatalog = Object.fromEntries([panel, step, byte].map(id => {
    const profile = templateProfile(id);
    const states = { ...profile.properties };
    for (const { key, position } of profile.slots) {
      if (position) states[key] = ["false", "true"];
    }
    const defaults = Object.fromEntries(Object.entries(states).map(([key, values]) => [key, values[0]]));
    return [id, { states, defaults }];
  }));
  const size = { width: 5, height: 3, length: 4 };
  const macro = { front: "+z", storeys: [], guides: [{ guideId: "plot", kind: "mass", name: "Plot", boxes: [plotBounds(size)] }] };
  const job = (partId, code) => ({ guideId: "plot", partId, code });
  const single = (x, state, material) => {
    const descriptor = { state, cells: { material: { material } } };
    return "voxel.template(" + x + ",0,0," + JSON.stringify(descriptor) + ");";
  };
  const initial = [
    single(0, panel, "minecraft:stone"),
    single(1, step, "minecraft:birch_log[axis=z]"),
    'voxel.template(2,0,0,{state:"copycats:copycat_byte",cells:{top_northeast:{enabled:true,material:"minecraft:quartz_pillar[axis=x]"}}});',
  ].join("\n");
  const build = await buildSeed({
    title: "Template gallery", projectId: "exhibit", size, macro, template: "whole_build",
    stages: [
      { nodeId: "build.whole", jobs: [job("facade", initial)] },
      { nodeId: "build.whole", jobs: [job("facade", single(0, panel, "minecraft:oak_log[axis=x]")), job("plinth", 'voxel.block(3,0,0,"glass")')] },
    ],
  }, 3, { blockCatalog });
  const saved = SceneHistory.fromSnapshot(decodeProjectFile(encodeProjectFile(build.project)).snapshot).blocks();
  const files = new Map();
  const index = await writeFlatWorld({ levelName: "Template test", seed: 3n }, [{ id: "first", blocks: saved }], {
    file(path, data) { files.set(path, data); }, close() {},
  });
  const { x, y, z } = index.stamps[0].bounds.min;
  const chunk = readRegions(files).get([Math.floor(x / 16), Math.floor(z / 16)].join());
  const entities = [...chunk.block_entities].sort((a, b) => a.x - b.x);
  assert.deepEqual(entities.map(e => [e.id, e.x, e.y, e.z]), [
    ["create:copycat", x, y, z], ["create:copycat", x + 1, y, z], ["copycats:multistate_copycat", x + 2, y, z],
  ]);
  assert.deepEqual(entities[0].Material, { Name: "minecraft:oak_log", Properties: { axis: "x" } });
  assert.deepEqual(entities[1].Material, { Name: "minecraft:birch_log", Properties: { axis: "z" } });
  assert.equal(blockAt(chunk, x + 2, y, z).Properties.top_northeast, "true");
  assert.deepEqual(entities[2].material_data.top_northeast.material, { Name: "minecraft:quartz_pillar", Properties: { axis: "x" } });
});
