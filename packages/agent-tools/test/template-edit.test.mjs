import assert from "node:assert/strict";
import test from "node:test";
import { SceneHistory } from "../../core/src/index.ts";
import { parseTemplateEditRequest, planTemplateEdit, readSelectedTemplate } from "../src/template-edit.ts";

test("template Agent reads and plans a scoped material and rotation batch", async () => {
  const position = { x: 1, y: 2, z: 3 };
  const state = "copycats:copycat_byte[top_northwest=true]";
  const scene = new SceneHistory([{ ...position, state }]);
  const context = { projectId: "project", windowSessionId: "paired", generation: 6, selectionRevision: 1, scene,
    selection: { min: { x: 1, y: 2, z: 3 }, max: { x: 2, y: 2, z: 4 } }, selectionMask: new Set(["1,2,3"]) };
  const read = await readSelectedTemplate(context, position);
  assert.equal(read.cells.filter(({ enabled }) => enabled).at(0).key, "top_northwest");
  const request = parseTemplateEditRequest({ ...context, operationId: "request", kind: "template", position, edit: {
    cells: { top_northwest: { material: "minecraft:oak_log[axis=x]" } }, turns: 1,
  } });
  const { changes, diff } = await planTemplateEdit(context, request);
  assert.equal(changes.length, 1);
  assert.equal(diff.changed, 1);
  assert.equal(scene.version, 0);
  assert.equal(diff.after.cells.find(({ key }) => key === "top_northeast").material, "minecraft:oak_log[axis=z]");
  assert(scene.apply(changes));
  assert(scene.undo());
  assert.deepEqual(scene.blocks(), [{ ...position, state }]);
  await assert.rejects(planTemplateEdit(context, { ...request, generation: 5 }), { code: "stale-generation" });
  await assert.rejects(planTemplateEdit(context, { ...request, position: { x: 2, y: 2, z: 4 } }), { code: "range-outside-selection" });
  await assert.rejects(readSelectedTemplate(context, { x: 2, y: 2, z: 4 }), { code: "range-outside-selection" });
  assert.throws(() => parseTemplateEditRequest({ ...request, edit: { cells: { top_northwest: { enabled: "yes" } } } }));
});
