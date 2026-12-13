import assert from "node:assert/strict";
import test from "node:test";
import { describeDomain } from "../../apps/relay/catalog.mjs";
import { tools } from "../../apps/relay/tools.mjs";
import { builtinGuidanceSkills } from "../../packages/core/src/skills/builtins.ts";
import { createWorkflowPlot } from "../../packages/core/src/workflowPlanning.ts";
import { validateWorkflowSceneState } from "../../packages/core/src/workflowScene.ts";
import { compileWorkflowCandidate } from "../../packages/workflow-kernel/src/agentProgramsV2Compiler.ts";
import { readProgramCapabilities } from "../../packages/workflow-kernel/src/programCapabilities.ts";
import { roleFormNames } from "../../packages/workflow-kernel/src/workflowPalette.ts";

test("current build Skill references published scoped_v2 topics, methods, parameters and example IDs", async () => {
  const { content } = (await builtinGuidanceSkills()).find(skill => skill.defaultNodeTypes.includes("build"));
  const leaf = action => describeDomain({ domain: "program", action });
  const topics = leaf("capabilities").inputSchema.properties.topic.enum;
  const named = [...content.matchAll(/`(core|circulation|shells|curves|surface)`/g)].map(([, topic]) => topic);
  assert.deepEqual([...new Set(named)].sort(), [...topics].sort());

  const published = Object.fromEntries(topics.map(topic => [topic, readProgramCapabilities({ topic }).topics[topic]]));
  const methods = new Map(Object.values(published).flatMap(({ api }) => Object.keys(api).map(signature => {
    const [name, parameters = ""] = signature.split("(");
    return [name, parameters.split(",").filter(Boolean).length];
  })));
  for (const [, method, parameters] of content.matchAll(/`(voxel\.\w+)(?:\(([^)]*)\))?/g)) {
    assert.ok(methods.has(method), method);
    if (parameters !== undefined) assert.equal(parameters.split(",").length, methods.get(method), method);
  }
  assert.match(content, /`program\.capabilities\(\{ topic \}\)`/);
  assert.match(content, /`program\.example\(\{ id \}\)`/);
  assert.match(content, /`jobs\[\]\.partId`.*`stalePartIds`/s);
  assert.doesNotMatch(content, /装饰券|城垛|檐下藏灯|直向拱桥/);
  const transformed = Object.entries(published.core.api).find(([signature]) => signature.startsWith("voxel.transformed("))[1];
  for (const option of ["yaw", "mirrorX"]) {
    assert.ok(content.includes("`" + option + "`"));
    assert.match(transformed, new RegExp(option));
  }
  for (const option of ["clusterSize", "seed"]) {
    assert.ok(content.includes("`" + option + "`"));
    assert.match(published.surface.options, new RegExp(option));
  }
  assert.match(content, /`faces\.soffit`/);
  assert.match(published.shells.fieldShell.options, /faces:\{[^}]*soffit\?/);
  assert.match(content, /`finish: \{ mode: "forms" \}`/);
  assert.match(published.shells.fieldShell.options, /finish\?:\{mode:[^}]*'forms'/);
  const forms = [...content.matchAll(/`@role\.([a-z]+)`/g)].map(([, form]) => form);
  assert.deepEqual(forms, ["stairs", "slab"]);
  assert.ok(forms.every(form => roleFormNames.includes(form)));
  assert.equal(published.shells.returns, "undefined");
  assert.match(content, /`mode: "slab_ramp"`/);
  assert.match(published.circulation.options.mode, /slab_ramp/);
  assert.match(content, /`carve: \{ apertureId \}`/);
  assert.match(published.circulation.options.carve, /apertureId/);
  assert.match(content, /`voxel\.guide\(id\)\.pointAt\(y, angleDeg\)`/);
  assert.ok(published.core.guide["pointAt(y,angleDeg)"]);
  assert.match(content, /`autoConnect`/);
  assert.equal(leaf("preview").inputSchema.properties.autoConnect.type, "boolean");
  assert.ok(leaf("example").inputSchema.properties.id.enum.includes("standalone_plot"));
  assert.match(content, /`standalone_plot`/);
  assert.ok(!JSON.stringify(tools).includes(content));
});

test("the build Skill's transformed and replaceWhere signatures execute together in scoped_v2", async () => {
  const size = { width: 8, height: 8, length: 8 };
  const macro = createWorkflowPlot(size);
  const scene = validateWorkflowSceneState({ macro, guides: macro.guides, ownership: [] }, size);
  const code = `voxel.scope("plot", () => {
    voxel.transformed({x:3,y:0,z:2}, {yaw:90,mirrorX:true}, () => voxel.block(1,0,0,"minecraft:stone"));
    voxel.replaceWhere("scope", [{from:"minecraft:stone", to:"minecraft:cobblestone"}], {clusterSize:2,seed:42});
  });`;
  const candidate = await compileWorkflowCandidate({
    code, engine: "scoped_v2", seed: 42, scene, projectId: "skill-contract", baseMarker: "base", baseGeneration: 0,
    nodeId: "build.whole", partId: "build", guideId: "plot", phase: "whole",
    scope: { size, projectBounds: macro.guides[0].boxes[0], blocks: [], writeRange: null },
  });
  assert.deepEqual(candidate.changes.map(({ x, y, z, state }) => ({ x, y, z, state })), [
    { x: 3, y: 0, z: 1, state: "minecraft:cobblestone" },
  ]);
});
