import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { decodeProjectFile, encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { createSchematic, encodeSchematic } from "../../packages/schematic/src/index.ts";

const output = process.argv[2];
if (!output?.endsWith(".voxelproj")) throw new Error("Supply a destination .voxelproj file.");
const size = { width: 11, height: 5, length: 9 };
const blocks = [];
for (let x = 0; x < size.width; x++) {
  for (let z = 0; z < size.length; z++) blocks.push({ x, y: 0, z, state: "minecraft:stone_bricks" });
}
for (const [i, axis] of ["x", "y", "z"].entries()) {
  const x = 2 + 3 * i;
  blocks.push({ x, y: 1, z: 2, state: "create:andesite_pillar[axis=" + axis + "]" });
  blocks.push({ x, y: 1, z: 4, state: "create:shaft[axis=" + axis + "]" });
}
const stairs = [
  "facing=north,half=bottom,shape=straight,waterlogged=true",
  "facing=east,half=bottom,shape=inner_left,waterlogged=false",
  "facing=south,half=top,shape=outer_right,waterlogged=false",
];
stairs.forEach((properties, i) => blocks.push({ x: 2 + i * 3, y: 1, z: 7, state: "create:cut_andesite_stairs[" + properties + "]" }));
const scene = new SceneHistory(blocks);
scene.apply([], [
  { id: "columns", name: "安山岩柱", min: { x: 2, y: 1, z: 2 }, max: { x: 8, y: 1, z: 2 } },
  { id: "shafts", name: "传动杆", min: { x: 2, y: 1, z: 4 }, max: { x: 8, y: 1, z: 4 } },
  { id: "stairs", name: "安山岩楼梯", min: { x: 2, y: 1, z: 7 }, max: { x: 8, y: 1, z: 7 } },
]);
const source = await encodeSchematic(createSchematic(size), scene.blocks());
const bytes = encodeProjectFile({ sourceProjectId: "create-block-state-sample", sourceRevision: 1,
  title: "机械动力 · 方块属性样板", size, snapshot: scene.exportSnapshot(), source, assets: [] });
assert.deepEqual(SceneHistory.fromSnapshot(decodeProjectFile(bytes).snapshot).blocks(), scene.blocks());
await writeFile(output, bytes);
