import { test } from "node:test";
import assert from "node:assert/strict";
import { SceneHistory } from "../../core/src/index.ts";
import { buildProjectBounds, parseBuildEditRequest, planBuildEdit } from "../src/build-edit.ts";

const binding = { windowSessionId: "window", projectId: "project", generation: 3, selectionRevision: 2 };
const box = buildProjectBounds({ width: 4, height: 2, length: 2 });
const a = { x: 0, y: 0, z: 0 };
const b = { x: 1, y: 0, z: 0 };
const c = { x: 2, y: 0, z: 0 };
const d = { x: 3, y: 0, z: 0 };
const withBinding = edits => ({ ...binding, operationId: "build", edits });
const inScene = scene => ({ ...binding, scene, selection: box, projectBounds: box });

test("construction canonicalizes states, classifies all edits, and applies as one reversible history edit", () => {
  const scene = new SceneHistory([
    { ...b, state: "minecraft:stone" },
    { ...c, state: "minecraft:glass" },
    { ...d, state: "othermod:machine[powered=true,facing=west]", entity: Uint8Array.of(8) },
  ]);
  const before = scene.blocks();
  const request = withBinding([
    { position: d, state: "othermod:machine[facing=west,powered=true]" },
    { position: c, state: null },
    { position: b, state: "minecraft:stone_bricks" },
    { position: a, state: "othermod:panel[vertical=false,facing=north]" },
  ]);
  const { changes, diff } = planBuildEdit(inScene(scene), request);
  assert.equal(diff.placed, 1);
  assert.equal(diff.replaced, 1);
  assert.equal(diff.erased, 1);
  assert.equal(diff.unchanged, 1);
  assert.equal(diff.changed, 3);
  assert.equal(diff.examples[0].after, "othermod:panel[facing=north,vertical=false]");
  assert.deepEqual(scene.blocks(), before);
  assert.equal(scene.apply(changes), true);
  assert.deepEqual(scene.blockAt(d), before[2]);
  assert.equal(scene.undo(), true);
  assert.deepEqual(scene.blocks(), before);
});

test("construction rejects protected entities, selection holes, and invalid input without a partial edit", () => {
  const scene = new SceneHistory([{ ...b, state: "minecraft:chest[facing=north,type=single,waterlogged=false]", entity: Uint8Array.of(10) }]);
  const context = inScene(scene);
  const place = { position: a, state: "minecraft:stone" };
  const erase = { position: b, state: null };
  assert.throws(() => planBuildEdit(context, withBinding([place, erase])), { code: "block_entity_protected" });
  assert.throws(() => planBuildEdit({ ...context, selectionMask: new Set(["0,0,0"]) }, withBinding([place, erase])), { code: "position_outside_selection" });
  assert.throws(() => planBuildEdit({ ...context, projectBounds: { min: a, max: a } }, withBinding([place, erase])), { code: "position_outside_project" });
  assert.throws(() => parseBuildEditRequest(withBinding([place, place])), /more than once/);
  assert.throws(() => parseBuildEditRequest(withBinding([{ ...place, state: "minecraft:stone[axis=x,axis=y]" }])), /重复/);
  assert.throws(() => parseBuildEditRequest(withBinding([{ ...place, state: "stone" }])), /namespaced/);
  assert.throws(() => parseBuildEditRequest(withBinding(Array(129).fill(place))), /128/);
  assert.equal(scene.version, 0);
  assert.equal(scene.blockAt(a), undefined);
  assert.deepEqual(scene.blockAt(b).entity, Uint8Array.of(10));
});
