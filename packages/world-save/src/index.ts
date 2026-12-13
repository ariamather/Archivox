import { compressChunk, type BuildingChunk } from "./chunk.ts";
import { isAir, layout, States, type Stamp, type WorldIndex } from "./layout.ts";
import { levelDat } from "./levelDat.ts";
import { regionBytes, type ChunkRecord } from "./region.ts";
import { baseSections, type HeightmapPredicate } from "./section.ts";
import type { WorldSink } from "./sink.ts";
import { flatTerrain, type FlatPreset } from "./terrain.ts";

export { createZipSink, type WorldSink } from "./sink.ts";
export type { Stamp, WorldIndex, GalleryEntry, Entrance, Position } from "./layout.ts";
export type { HeightmapPredicate, HeightmapType } from "./section.ts";
export type { FlatPreset } from "./terrain.ts";

export interface FlatWorldSpec {
  levelName: string;
  seed: bigint;
  preset?: FlatPreset;
  /** Omit to let Minecraft prime heightmaps with the installed block registry. */
  heightmapPredicate?: HeightmapPredicate;
}

function json(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(value, null, 2) + "\n");
}

function groupRegions(plots: ReturnType<typeof layout>, states: States) {
  const regions = new Map<string, Map<number, BuildingChunk>>();
  for (const { stamp, sourceMin, entry } of plots) {
    const origin = entry.bounds.min;
    for (const block of stamp.blocks) {
      if (isAir(states.get(block.state))) continue;
      const cx = Math.floor(((block.x - sourceMin.x) + origin.x) / 16);
      const cz = Math.floor(((block.z - sourceMin.z) + origin.z) / 16);
      const rx = Math.floor(cx / 32), rz = Math.floor(cz / 32);
      const file = `region/r.${rx}.${rz}.mca`;
      let chunks = regions.get(file);
      if (!chunks) regions.set(file, chunks = new Map());
      const slot = (cx - rx * 32) + (cz - rz * 32) * 32;
      let chunk = chunks.get(slot);
      if (!chunk) chunks.set(slot, chunk = { cx, cz, sourceMin, origin, blocks: [] });
      chunk.blocks.push(block);
    }
  }
  return regions;
}

/** Write an independent Java 1.20.1 save. The returned index is also stored in index.json. */
export async function writeFlatWorld(spec: FlatWorldSpec, stamps: readonly Stamp[], sink: WorldSink): Promise<WorldIndex> {
  try {
    // Java NBT strings carry an unsigned-short byte length in modified UTF-8.
    let nameBytes = 0;
    for (let i = 0; i < spec.levelName.length; i++) {
      const c = spec.levelName.charCodeAt(i);
      nameBytes += c > 0 && c < 128 ? 1 : c < 2048 ? 2 : 3;
    }
    if (!spec.levelName.trim() || nameBytes > 65535) throw new Error("Invalid world levelName");
    if (typeof spec.seed !== "bigint" || BigInt.asIntN(64, spec.seed) !== spec.seed) {
      throw new Error("World seed must be a signed 64-bit bigint");
    }
    const terrain = flatTerrain(spec.preset);
    const states = new States();
    const plots = layout(stamps, terrain.baseY, states);
    const index = { spawn: plots[0].entry.entrance, stamps: plots.map(p => p.entry) };
    const now = Date.now();
    const base = baseSections(terrain);
    const regions = groupRegions(plots, states);
    await sink.file("level.dat", await levelDat(spec.levelName, spec.seed, terrain, index.spawn, now));
    for (const [path, chunks] of regions) {
      const records: ChunkRecord[] = [];
      for (const chunk of chunks.values()) {
        const compressed = await compressChunk(chunk, states, terrain, base, spec.heightmapPredicate);
        records.push({ cx: chunk.cx, cz: chunk.cz, compressed });
      }
      await sink.file(path, regionBytes(records, Math.floor(now / 1000)));
      regions.delete(path);
    }
    await sink.file("index.json", json(index));
    await sink.file("requiredMods.json", json({ namespaces: [...states.namespaces].sort() }));
    await sink.close();
    return index;
  } catch (error) {
    try {
      await sink.abort?.();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "World export failed and cleanup also failed", { cause: error });
    }
    throw error;
  }
}
