import type { SceneBlock } from "../../../packages/core/src/index.ts";
import { parseBlockState } from "../../../packages/mod-resources/src/blockstates.ts";
import { perf } from "./perf.ts";

const pairedPlants = new Set(["minecraft:sunflower", "minecraft:lilac", "minecraft:rose_bush", "minecraft:peony",
  "minecraft:tall_grass", "minecraft:large_fern", "minecraft:pitcher_plant", "minecraft:tall_seagrass", "minecraft:tall_dry_grass"]);

export function materialCounts(blocks: readonly SceneBlock[]) {
  return countMaterials(visit => blocks.forEach(visit)).rows;
}

export function countMaterials(forEach: (visit: (block: SceneBlock) => void) => void) {
  let blockCount = 0;
  const rows = new Map<string, { id: string; cells: number; items: number }>();
  const cached = new Map<string, { id: string; items: number }>();
  forEach(({ state }) => {
    blockCount++;
    let ingredient = cached.get(state);
    if (!ingredient) {
      const id = state.split("[", 1)[0];
      const properties = parseBlockState(state)?.properties ?? {};
      let items = 1;
      if (id.startsWith("minecraft:")) {
        if (id.endsWith("_slab") && properties.type === "double") items = 2;
        if (id.endsWith("_door") && properties.half === "upper") items = 0;
        if (pairedPlants.has(id) && properties.half === "upper") items = 0;
        if (id.endsWith("_bed") && properties.part === "head") items = 0;
        if (id === "minecraft:snow") items = Number(properties.layers) || 1;
        if (id === "minecraft:sea_pickle") items = Number(properties.pickles) || 1;
        if (id === "minecraft:candle" || id.endsWith("_candle")) items = Number(properties.candles) || 1;
      }
      ingredient = { id, items };
      cached.set(state, ingredient);
    }
    const { id, items } = ingredient;
    const row = rows.get(id) ?? { id, cells: 0, items: 0 };
    row.cells++;
    row.items += items;
    rows.set(id, row);
  });
  perf?.count("materialCounts", 1, { blockCount });
  return { blockCount, rows: [...rows.values()].sort((a, b) => b.cells - a.cells || a.id.localeCompare(b.id)) };
}
