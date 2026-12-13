import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { editTemplateBlock } from "../../packages/mod-resources/src/block-templates.ts";
import { encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { createSchematic, encodeBlueprint, encodeSchematic } from "../../packages/schematic/src/index.ts";
import { cases, oak } from "./perf-cases.mjs";

const materials = [oak, "minecraft:spruce_planks", "minecraft:bricks"];
const dyes = "white orange magenta light_blue yellow lime pink gray light_gray cyan purple blue brown green red black".split(" ");
const noiseMaterials = ["wool", "concrete", "terracotta", "concrete_powder"]
  .flatMap(kind => dyes.map(dye => `minecraft:${dye}_${kind}`));

function xorshift(seed) {
  return () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };
}

function shape({ size: { width, height, length }, count, pattern, lever, leverState }) {
  const layerSize = width * length;
  const volume = layerSize * height;
  const position = cell => ({ x: cell % width, y: Math.floor(cell / layerSize), z: Math.floor(cell / width) % length });
  if (pattern === "empty") return [];
  if (pattern === "solid") return Array.from({ length: volume }, (_, cell) => ({ ...position(cell), state: oak }));
  if (pattern === "dense" || pattern === "lever") {
    const blocks = Array.from({ length: volume }, (_, cell) => ({ ...position(cell), state: materials[cell % materials.length] }));
    if (lever) blocks[(lever.y * length + lever.z) * width + lever.x] = { ...lever, state: leverState };
    return blocks;
  }
  if (pattern === "checkerboard" || pattern === "shell") {
    const blocks = [];
    for (let cell = 0; cell < volume; cell++) {
      const cellPosition = position(cell);
      const { x, y, z } = cellPosition;
      const boundary = x === 0 || x === width - 1 || y === 0 || y === height - 1 || z === 0 || z === length - 1;
      const partition = x % 40 === 0 && !(y < 4 && Math.abs(z - length / 2) <= 2);
      const include = pattern === "checkerboard" ? (x + y + z) % 2 === 0 : boundary || partition;
      if (include) blocks.push({ ...cellPosition, state: oak });
    }
    return blocks;
  }

  const occupied = new Set([0]);
  const nextPosition = xorshift(0x26c7d558);
  const nextMaterial = xorshift(0x5e0eba65);
  function nextSparseCell() {
    let cell;
    do { cell = nextPosition() % volume; } while (occupied.has(cell));
    occupied.add(cell);
    return cell;
  }
  return Array.from({ length: count }, (_, index) => {
    const state = index && pattern === "noise" ? noiseMaterials[nextMaterial() % noiseMaterials.length] : materials[index % materials.length];
    return { ...position(index ? nextSparseCell() : 0), state };
  });
}

async function templateBlocks({ cell, initial, initialMaterial, size: { width, length } }) {
  const panel = await editTemplateBlock({ ...cell, state: initial }, { cells: { material: { material: initialMaterial } } });
  const byte = await editTemplateBlock({ ...cell, state: "copycats:copycat_byte[bottom_northwest=true,waterlogged=false]" },
    { cells: { bottom_northwest: { material: oak }, top_southeast: { enabled: true, material: "minecraft:bricks" } } });
  const blocks = [];
  for (let z = 0; z < length; z++) {
    for (let x = 0; x < width; x++) {
      blocks.push({ x, y: 0, z, state: oak }, { ...((x + z) % 2 ? byte : panel), x, z });
    }
  }
  return blocks;
}

function projectFile(test, blocks) {
  const { name, size, history = 0 } = test;
  const snapshot = new SceneHistory(blocks).exportSnapshot();
  if (history) {
    // Use distinct occupied cells so all 5,000 history entries represent state changes.
    snapshot.edits = blocks.slice(1, history + 1).map(block => [{ ...block, state: "minecraft:spruce_planks" }]);
    snapshot.cursor = snapshot.revision = history;
    assert.equal(SceneHistory.fromSnapshot(snapshot).version, history);
  }
  return encodeProjectFile({ sourceProjectId: `perf-${name}`, sourceRevision: history, title: name, size, snapshot, assets: [] });
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  large: { type: "boolean" }, phase0: { type: "boolean" }, library: { type: "boolean" }, all: { type: "boolean" },
  fixture: { type: "string", multiple: true },
} });
if (positionals.length !== 1) throw new Error("Usage: node perf-fixtures.mjs <directory> [--large|--phase0|--library|--all|--fixture NAME]");
const directory = resolve(positionals[0]);
const groups = Object.keys(values).filter(key => key !== "fixture");
const selected = values.fixture?.length || groups.length ? cases.filter(test =>
  values.all || groups.includes(test.group) || values.fixture?.includes(test.name)) : cases.filter(test => test.group === "baseline");
for (const name of values.fixture ?? []) assert(cases.some(test => test.name === name), `Unknown fixture ${name}`);
await mkdir(directory, { recursive: true });
for (const test of selected) {
  const blocks = test.pattern === "templates" ? await templateBlocks(test) : shape(test);
  assert.equal(blocks.length, test.count, test.name);
  const document = createSchematic(test.size);
  const bytes = test.extension === "voxelproj" ? projectFile(test, blocks) : test.extension === "nbt"
    ? (await encodeBlueprint("nbt", document, blocks)).bytes : await encodeSchematic(document, blocks);
  const file = `${test.name}.${test.extension}`;
  await writeFile(join(directory, file), bytes);
  const { width, height, length } = test.size;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  console.log(JSON.stringify({ ...test, file, occupancy: test.count / (width * height * length), bytes: bytes.length, sha256 }));
}
