import assert from "node:assert/strict";
import test from "node:test";
import { inspectBuildScene } from "../../apps/studio/src/agentSceneReport.ts";

test("inspect_scene distinguishes a two-cell doorway from a blocked route at the same camera position", () => {
  const blocks = Array.from({ length: 5 }, (_, x) => ({ x, y: 0, z: 1, state: "minecraft:stone" }));
  blocks.push({ x: 2, y: 3, z: 1, state: "minecraft:stone" });
  const scene = { projectId: "door", title: "Door", size: { width: 8, height: 8, length: 8 }, revision: 1, blocks };
  const routes = [{ name: "doorway", from: { x: 0, y: 1, z: 1 }, to: { x: 4, y: 1, z: 1 } }];
  const report = inspectBuildScene(scene, [], { expectedRevision: 1, routes });
  assert.deepEqual(report.dimensions, { x: 5, y: 4, z: 1 });
  assert.deepEqual(report.routes, [{ name: "doorway", reachable: true, steps: 4, visited: 5 }]);
  assert.deepEqual(report.materials, [{ id: "minecraft:stone", count: 6 }]);

  const lower = { ...scene, revision: 2, blocks: [...blocks, { x: 2, y: 2, z: 1, state: "minecraft:stone" }] };
  assert.throws(() => inspectBuildScene(lower, [], { expectedRevision: 1, routes }));
  assert.throws(() => inspectBuildScene(lower, [], { expectedRevision: 2, routes: [{ ...routes[0], to: { x: 8, y: 1, z: 1 } }] }));
  const blocked = inspectBuildScene(lower, [], { expectedRevision: 2, routes });
  assert.equal(blocked.routes[0].reachable, false);
  assert.equal(blocked.routes[0].visited, 2);
  assert.deepEqual(inspectBuildScene(lower, [], { expectedRevision: 2 }).routes, []);
});

test("inspect_scene keeps recipe writes and inclusive bounds, accounts for actual blocks and names materials", () => {
  const origin = { x: 0, y: 0, z: 0 };
  const corner = { x: 3, y: 1, z: 2 };
  const scene = { projectId: "marker", title: "Marker", size: { width: 8, height: 8, length: 8 }, revision: 7, blocks: [
    { ...origin, state: "minecraft:stone" },
    { ...corner, state: "minecraft:stone" },
    { x: 7, y: 7, z: 7, state: "minecraft:cave_air" },
  ] };
  const region = { name: "Garden/Path", bounds: { from: origin, to: corner }, own: { from: origin, to: origin }, writes: 5 };
  const report = inspectBuildScene(scene, [
    { id: "voxel-part:Garden/Path", name: "Path", min: origin, max: corner },
    { id: "marker-2", name: "Corner", min: corner, max: corner },
  ], { expectedRevision: 7, previewId: "applied" }, [region], (id) => id === "minecraft:stone" ? "Stone" : undefined);
  assert.equal(report.previewId, "applied");
  assert.deepEqual(report.parts, [region, { id: "marker-2", name: "Corner", bounds: { from: corner, to: corner } }]);
  assert.deepEqual(report.budget, { blocks: 2, maxBlocks: 10_000_000 });
  assert.deepEqual(report.bounds, { from: origin, to: corner });
  assert.deepEqual(report.dimensions, { x: 4, y: 2, z: 3 });
  assert.deepEqual(report.materials, [{ id: "minecraft:stone", count: 2, name: "Stone" }]);
});

test("inspect_scene reports when the route budget is exhausted and keeps a normalized response", () => {
  const width = 520, length = 520;
  const blocks = Array.from({ length: width * length }, (_, index) => {
    return { x: index % width, y: 0, z: Math.floor(index / width), state: "minecraft:stone" };
  });
  const scene = { projectId: "floor", title: "Floor", size: { width, height: 3, length }, revision: 2, blocks };
  const report = inspectBuildScene(scene, [], { expectedRevision: 2, routes: [
    { name: "long walk", from: { x: 0, y: 1, z: 0 }, to: { x: width - 1, y: 1, z: length - 1 } },
  ] });
  assert.equal(report.routes[0].reachable, false);
  assert.equal(report.routes[0].steps, null);
  assert.equal(report.routes[0].reason, "Search budget exhausted.");
  assert.ok(report.routes[0].visited > 250_000);
});

test("pinned point lookups preserve the array route model across fluids, steps and a page boundary", async () => {
  const { ScenePageRoot } = await import("../../packages/core/src/index.ts");
  const size = { width: 36, height: 8, length: 2 };
  const floor = Array.from({ length: size.width }, (_, x) => ({ x, y: 0, z: 0, state: "minecraft:stone" }));
  const routes = [{ name: "cross", from: { x: 0, y: 1, z: 0 }, to: { x: 35, y: 1, z: 0 } }];
  const args = { expectedRevision: 1, routes };
  const project = { projectId: "route", title: "Route", revision: 1, size };
  for (const state of ["minecraft:stone", "minecraft:cave_air", "minecraft:water", "minecraft:lava"]) {
    const blocks = [...floor, { x: 16, y: 1, z: 0, state }];
    const reference = inspectBuildScene({ ...project, blocks }, [], args);
    const root = ScenePageRoot.from({ forEachBlock: visit => blocks.forEach(visit) }, {});
    let points = 0;
    const query = { forEachBlock: visit => root.forEachBlock(visit), blockAt(...p) { points++; return root.blockAt(...p); } };
    assert.deepEqual(inspectBuildScene({ ...project, query, get blocks() { assert.fail("materialized route"); } }, [], args), reference);
    assert.ok(points > 35);
  }
});
