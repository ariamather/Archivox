import { Int32, write, type CompoundTag } from "nbtify";
import { zlibSync } from "fflate";
import { compoundList, JAVA_1201_DATA_VERSION, JAVA_NBT } from "@voxel-studio/schematic/nbt";
import { encodeSection, heightmaps, type HeightmapPredicate } from "./section.ts";
import type { FlatTerrain } from "./terrain.ts";

export const blockEntityBytes = Object.freeze({ entity: 8 * 1024 ** 2, chunk: 16 * 1024 ** 2 });

export async function encodeChunk(cx: number, cz: number, terrain: FlatTerrain, sections: CompoundTag[],
    edits: Map<number, string[]>, entities: ReturnType<typeof compoundList>, predicate?: HeightmapPredicate, biome?: string) {
  for (const [section, cells] of edits) sections[section] = encodeSection(section, cells, biome);
  const root: CompoundTag = {
    DataVersion: new Int32(JAVA_1201_DATA_VERSION), xPos: new Int32(cx), zPos: new Int32(cz), yPos: new Int32(-4),
    Status: "minecraft:full", LastUpdate: 0n, InhabitedTime: 0n, isLightOn: false,
    sections, block_entities: entities, fluid_ticks: compoundList(), block_ticks: compoundList(), PostProcessing: [],
    structures: { References: {}, starts: {} },
  };
  if (predicate) root.Heightmaps = heightmaps(predicate, terrain, edits);
  const raw = await write(root, { ...JAVA_NBT, rootName: "" });
  if (raw.byteLength > blockEntityBytes.chunk) throw new Error(`Chunk (${cx}, ${cz}) exceeds 16 MiB`);
  return zlibSync(raw);
}
