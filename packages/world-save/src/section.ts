import { Int8, type CompoundTag } from "nbtify";
import { paletteTag } from "@voxel-studio/schematic/nbt";
import type { FlatTerrain } from "./terrain.ts";

/** Java 1.16+ SimpleBitStorage leaves the high remainder bits in each word unused. */
export function pack(values: Uint16Array, bits: number) {
  const perWord = Math.floor(64 / bits);
  const words = new BigInt64Array(Math.ceil(values.length / perWord));
  for (let start = 0; start < values.length; start += perWord) {
    let word = 0n;
    for (let i = Math.min(perWord, values.length - start) - 1; i >= 0; i--) {
      word = (word << BigInt(bits)) | BigInt(values[start + i]);
    }
    words[start / perWord] = word;
  }
  return words;
}

export function terrainCells(terrain: FlatTerrain, section: number) {
  const cells = new Array<string>(4096);
  for (let y = 0; y < 16; y++) cells.fill(terrain.column[section * 16 + y], y * 256, (y + 1) * 256);
  return cells;
}

function sectionTag(section: number, blockStates: CompoundTag, biome: string): CompoundTag {
  return { Y: new Int8(section - 4), biomes: { palette: [biome] }, block_states: blockStates };
}

export function encodeSection(section: number, cells: string[], biome = "minecraft:plains") {
  const indices = new Uint16Array(4096);
  const ids = new Map<string, number>();
  for (let i = 0; i < cells.length; i++) {
    const state = cells[i];
    let id = ids.get(state);
    if (id === undefined) {
      id = ids.size;
      ids.set(state, id);
    }
    indices[i] = id;
  }
  const palette = Array.from(ids.keys(), paletteTag);
  const data = palette.length === 1 ? undefined : pack(indices, Math.max(4, Math.ceil(Math.log2(ids.size))));
  return sectionTag(section, { palette, data }, biome);
}

export function baseSections(terrain: FlatTerrain, biome?: string) {
  return Array.from({ length: 24 }, (_, i) => encodeSection(i, terrainCells(terrain, i), biome));
}

const heightmapTypes = ["WORLD_SURFACE", "OCEAN_FLOOR", "MOTION_BLOCKING", "MOTION_BLOCKING_NO_LEAVES"] as const;
export type HeightmapType = typeof heightmapTypes[number];
/** Optional registry-backed predicate for the four full-chunk heightmap types. */
export type HeightmapPredicate = (type: HeightmapType, state: string) => boolean;

export function heightmaps(predicate: HeightmapPredicate, terrain: FlatTerrain, sections: Map<number, string[]>) {
  const maps: CompoundTag = {};
  for (const type of heightmapTypes) {
    const heights = new Uint16Array(256);
    const match = new Map<string, boolean>();
    for (let column = 0; column < 256; column++) {
      for (let dy = terrain.column.length - 1; dy >= 0; dy--) {
        const state = sections.get(dy >> 4)?.[(dy % 16) * 256 + column] ?? terrain.column[dy];
        if (!match.has(state)) match.set(state, predicate(type, state));
        if (match.get(state)) {
          heights[column] = dy + 1;
          break;
        }
      }
    }
    maps[type] = pack(heights, 9);
  }
  return maps;
}
