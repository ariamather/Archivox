import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { cabin, demoSize } from "../../apps/studio/src/scene.ts";
import { planMaterialReplacement, previewMaterialReplacement } from "../../packages/agent-tools/src/index.ts";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { decodeProjectFile, encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { createSchematic, encodeSchematic } from "../../packages/schematic/src/index.ts";

const output = process.argv[2];
if (!output?.endsWith(".voxelproj")) throw new Error("Supply an output .voxelproj path.");

const scene = new SceneHistory(cabin());
const original = scene.blocks();
const range = { min: { x: 4, y: 4, z: 3 }, max: { x: 14, y: 9, z: 13 } };
scene.apply([], [{ id: "cabin-roof", name: "双坡屋顶", ...range }]);

// The fixture models one user window. Runtime sessions and receipts stay out of the file.
const binding = { windowSessionId: "fixture-window", projectId: "phase3-roof-fixture", generation: 2, selectionRevision: 1 };
const context = { ...binding, selection: range, scene };
const request = { ...binding, range, operationId: "fixture-roof-replacement", fromBlockId: "minecraft:spruce_stairs", toBlockId: "minecraft:dark_oak_stairs" };
const preview = previewMaterialReplacement(context, request);
assert.deepEqual(scene.blocks(), original);
const { changes, diff } = planMaterialReplacement(context, request);
assert.deepEqual(preview, diff);
assert.equal(diff.inRange, 125);
assert.equal(diff.changed, 109);
assert.equal(scene.apply(changes), true);
const modified = scene.blocks();
assert.equal(scene.undo(), true);
assert.deepEqual(scene.blocks(), original);

const source = await encodeSchematic(createSchematic(demoSize), original);
const bytes = encodeProjectFile({ sourceProjectId: binding.projectId,
  // Initial save, naming the part, replacing the roof, then undo.
  sourceRevision: 4, title: "云杉小屋 · 屋顶换材验收", size: demoSize,
  snapshot: scene.exportSnapshot(), source, assets: [] });
const reopened = SceneHistory.fromSnapshot(decodeProjectFile(bytes).snapshot);
assert.deepEqual(reopened.blocks(), original);
assert.equal(reopened.redo(), true);
assert.deepEqual(reopened.blocks(), modified);
assert.equal(reopened.undo(), true);
assert.deepEqual(reopened.blocks(), original);
await writeFile(resolve(output), bytes);
console.log(`Verified roof fixture: ${original.length} blocks, ${preview.inRange} selected, ${preview.changed} replacements, initial history 1/2.`);
