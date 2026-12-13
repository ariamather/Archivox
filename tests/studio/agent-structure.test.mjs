import assert from "node:assert/strict";
import { test } from "node:test";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { partMatcher } from "../../packages/core/src/parts.ts";
import { decodeProjectFile, encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { readBuildComponents } from "../../apps/studio/src/agentComponents.ts";
import { readManualComponents, readStructureCamera, readStructureSelection, structurePartVisibility } from "../../apps/studio/src/agentStructure.ts";

const p = (x, y = 1, z = 1) => ({ x, y, z });
const box = (from, to = from) => ({ from, to });
const plot = { min: p(0, 0, 0), max: p(11, 7, 11) };
const size = { width: 12, height: 8, length: 12 };
const original = { id: "legacy", name: "保留的楼梯", min: p(10), max: p(10) };
const leaves = { id: "leaf", name: "手动部件", parent: "stems", group: "植物", note: "离散",
  boxes: [box(p(1), p(2)), box(p(5), p(6))], cells: [p(8)], blocks: ["oak_leaves[distance=1]"] };
const stems = { id: "stems", name: "根", boxes: [box(p(0))] };

test("manual components preserve disjoint geometry, filters, explicit parents and groups through undo and portable storage", () => {
  const blocks = [
    { ...p(1), state: "minecraft:oak_leaves[distance=3]" },
    { ...p(2), state: "minecraft:glass" },
    { ...p(4), state: "minecraft:oak_leaves" },
    { ...p(8), state: "minecraft:oak_leaves" },
  ];
  const scene = new SceneHistory(blocks, [original]);
  const patch = readManualComponents([leaves, stems], plot, scene.parts());
  assert.equal(patch.count, 2);
  assert(scene.apply([], patch.changes));
  assert.deepEqual(scene.blocks(), blocks);
  const stored = encodeProjectFile({ sourceProjectId: "sample", sourceRevision: 1, title: "部件", size, snapshot: scene.exportSnapshot(), assets: [] });
  const reopened = SceneHistory.fromSnapshot(decodeProjectFile(stored).snapshot);
  const manual = reopened.parts().find(part => part.id === "leaf");
  assert.deepEqual(reopened.blocks().filter(partMatcher(manual)), [blocks[0], blocks[3]]);
  const read = readBuildComponents({ projectId: "sample", revision: 1, blocks }, reopened.parts(), { hidden: [] });
  const actual = read.components.find(part => part.id === "leaf");
  assert.equal(actual.path, "根/手动部件");
  assert.equal(actual.group, "植物");
  assert.equal(actual.blockCount, 2);
  assert.deepEqual(actual.boxes, leaves.boxes);
  assert.deepEqual(actual.cells, leaves.cells);
  assert.deepEqual(actual.blocks, ["minecraft:oak_leaves"]);
  assert(reopened.undo());
  assert.deepEqual(reopened.parts(), [original]);
  assert(reopened.redo());
  assert(reopened.apply([], readManualComponents([], plot, reopened.parts()).changes));
  assert.deepEqual(reopened.parts(), [original]);
});

test("invalid components fail before writing and view controls accept only resolved geometry", () => {
  assert.throws(() => readManualComponents([leaves], plot, []), /parent/u);
  assert.throws(() => readManualComponents([leaves, { ...stems, parent: "leaf" }], plot, []), /cycle/u);
  assert.throws(() => readManualComponents([{ ...stems, cells: [p(400)] }], plot, []), /outside/u);
  assert.throws(() => readManualComponents([{ ...stems, boxes: [] }], plot, []), /requires/u);
  assert.throws(() => readManualComponents([{ ...stems, id: original.id }], plot, [original]), /already/u);
  assert.throws(() => readStructureSelection({ box: leaves.boxes[0], clear: true }, plot), /box or clear/u);
  assert.equal(readStructureSelection({ clear: true }, plot), null);
  assert.deepEqual(readStructureSelection({ box: leaves.boxes[0] }, plot), { min: p(1), max: p(2) });
  const view = readStructureCamera({ camera: "top", focus: leaves.boxes[0],
    pose: { position: p(4), target: p(5) }, fov: 70, lighting: "night", fit: true }, plot);
  assert.equal(view.fit, true);
  assert.equal(readStructureCamera({ fit: false }, plot).fit, false);
  assert.equal(readStructureCamera({}, plot).fit, undefined);
  assert.deepEqual(view.pose, { position: p(4), target: p(5) });
  assert.equal(readStructureCamera({ clearFocus: true }, plot).pose, null);
  assert.throws(() => readStructureCamera({ pose: { position: p(4), target: p(4) } }, plot), /differ/u);
  assert.deepEqual(structurePartVisibility(["component:legacy", "onlypart:outer"], [original, { ...original, id: "voxel-part:outer" }]),
    { hidden: ["legacy"], isolated: ["voxel-part:outer"] });
});
