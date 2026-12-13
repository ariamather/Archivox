import { AIR } from "../../schematic/src/exchange-common.ts";

export const MIN_Y = -64;
export const MAX_Y = 319;
export type FlatPreset = "raised63" | "classic";

export function flatTerrain(preset: FlatPreset = "raised63") {
  if (preset !== "raised63" && preset !== "classic") throw new Error(`Unknown flat preset: ${preset}`);
  const layers = [
    { block: "minecraft:bedrock", height: 1 },
    ...(preset === "raised63" ? [{ block: "minecraft:stone", height: 124 }] : []),
    { block: "minecraft:dirt", height: 2 },
    { block: "minecraft:grass_block", height: 1 },
  ];
  const column: string[] = layers.flatMap(({ block, height }) => Array<string>(height).fill(block));
  const baseY = MIN_Y + column.length;
  while (column.length < MAX_Y - MIN_Y + 1) column.push(AIR);
  return { layers, column, baseY };
}

export type FlatTerrain = ReturnType<typeof flatTerrain>;
