import { Int32, write, type CompoundTag } from "nbtify";
import { zlibSync } from "fflate";
import type { SceneBlock } from "../../core/src/index.ts";
import { compoundList, exportBlockEntity, JAVA_1201_DATA_VERSION, JAVA_NBT } from "../../schematic/src/exchange-common.ts";
import { worldEntity } from "./entities.ts";
import { encodeSection, heightmaps, terrainCells, type HeightmapPredicate } from "./section.ts";
import { MIN_Y, type FlatTerrain } from "./terrain.ts";
import type { Position, States } from "./layout.ts";

export interface BuildingChunk {
  cx: number;
  cz: number;
  sourceMin: Position;
  origin: Position;
  blocks: SceneBlock[];
}

export async function compressChunk(chunk: BuildingChunk, states: States, terrain: FlatTerrain,
    base: CompoundTag[], predicate?: HeightmapPredicate) {
  const { cx, cz, sourceMin, origin } = chunk;
  const sections = base.slice();
  const edits = new Map<number, string[]>();
  const occupied = new Set<number>();
  const entities = compoundList();
  for (const block of chunk.blocks) {
    const x = (block.x - sourceMin.x) + origin.x;
    const y = (block.y - sourceMin.y) + origin.y;
    const z = (block.z - sourceMin.z) + origin.z;
    const dy = y - MIN_Y;
    const section = Math.floor(dy / 16);
    const cell = (dy % 16) * 256 + (z - cz * 16) * 16 + (x - cx * 16);
    const index = section * 4096 + cell;
    if (occupied.has(index)) throw new Error(`Duplicate block at ${x},${y},${z}`);
    occupied.add(index);
    const state = states.get(block.state);
    let cells = edits.get(section);
    if (!cells) edits.set(section, cells = terrainCells(terrain, section));
    cells[cell] = state;
    if (block.entity !== undefined) {
      const entity = await exportBlockEntity(block.entity, [x, y, z]);
      const shell = state.split("[", 1)[0];
      entities.push(worldEntity(shell, entity, states));
    }
  }
  for (const [section, cells] of edits) sections[section] = encodeSection(section, cells);
  const root: CompoundTag = {
    DataVersion: new Int32(JAVA_1201_DATA_VERSION), xPos: new Int32(cx), zPos: new Int32(cz), yPos: new Int32(-4),
    Status: "minecraft:full", LastUpdate: 0n, InhabitedTime: 0n, isLightOn: false,
    sections, block_entities: entities, fluid_ticks: compoundList(), block_ticks: compoundList(), PostProcessing: [],
    structures: { References: {}, starts: {} },
  };
  if (predicate) root.Heightmaps = heightmaps(predicate, terrain, edits);
  return zlibSync(await write(root, { ...JAVA_NBT, rootName: "" }));
}
