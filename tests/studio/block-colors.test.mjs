import assert from "node:assert/strict";
import test from "node:test";
import { blockFaceColor, blockSurfaceColor } from "../../apps/studio/src/blockColors.ts";
import { getAgentBlockTone } from "../../packages/workflow-kernel/src/agentMaterialsCatalog.ts";
import { material, palette } from "../../apps/studio/src/scene.ts";

test("the renderer and material picker share measured default-pack colors", () => {
  for (const id of ["white_concrete", "smooth_quartz", "gray_concrete", "bamboo_planks", "oak_leaves"]) {
    assert.equal(material("minecraft:" + id).color, getAgentBlockTone(id));
  }
  assert.equal(blockFaceColor("minecraft:white_concrete"), "#cfd5d6");
  assert.equal(palette.at(-1)[2], palette.at(-2)[2]);
  assert.equal(blockFaceColor("create:andesite_alloy_block"), "#868d88");
  assert.equal(blockFaceColor("custom:white_concrete"), blockFaceColor("custom:unknown"));
  assert.notEqual(blockFaceColor("custom:white_concrete"), blockFaceColor("white_concrete"));
});

test("end grain follows the pillar axis and other blocks use their top measurement", () => {
  for (const [id, side, end] of [["oak_log", "#715834", "#9d7e4c"], ["stripped_bamboo_block", "#c4af52", "#b8a44d"]]) {
    for (const axis of ["x", "y", "z"]) for (const face of ["x", "y", "z"]) {
      assert.equal(blockSurfaceColor(`minecraft:${id}[axis=${axis}]`, face), axis === face ? end : side);
    }
    assert.equal(blockSurfaceColor(id, "y"), end);
  }
  assert.equal(blockSurfaceColor("grass_block[snowy=false]", "y"), "#526d30");
  assert.equal(blockSurfaceColor("grass_block[snowy=false]", "x"), "#7c7342");
});
