import { AIR } from "@voxel-studio/schematic/nbt";
import type { Position } from "../../core/src/index.ts";

export const MIN_Y = -64;
export const MAX_Y = 319;
export type FlatPreset = "raised63" | "classic" | "void";
const raisedStone = 124;
const classicLayers = [
  { block: "minecraft:bedrock", height: 1 },
  { block: "minecraft:dirt", height: 2 },
  { block: "minecraft:grass_block", height: 1 },
];
const classicHeight = MAX_Y - MIN_Y + 1 - classicLayers.reduce((sum, layer) => sum + layer.height, 0);
const raisedHeight = classicHeight - raisedStone;

export function worldHeightError(metric: "height" | "minY" | "maxY", actual: number, limit: number,
    source?: string, at?: Position) {
  const detail = metric === "minY" ? `enters the protected flat terrain below Y=${limit} (bottom ${actual})`
    : `exceeds the build height limit (${metric} ${actual}, limit ${limit})`;
  return Object.assign(new RangeError(`${source ? `Stamp ${source}` : "World export"} ${detail}`), {
    code: "WORLD_HEIGHT", stage: "preflight", format: "flat-world", metric, actual, limit, source, at,
    suggestion: metric === "height" ? "Split the build or adjust its height or terrain preset."
      : "Adjust the fixed placement or choose a compatible terrain preset.",
  });
}

function checkPreset(preset: FlatPreset) {
  if (preset !== "raised63" && preset !== "classic" && preset !== "void") throw new Error(`Unknown flat preset: ${preset}`);
}

/** Select one preset for the entire save using the height of each occupied box. */
export function resolveFlatPreset(requested: FlatPreset | "auto", heights: readonly number[]): FlatPreset {
  if (requested !== "auto") checkPreset(requested);
  if (!heights.length) throw new Error("At least one stamp height is required");
  let tallest = 0;
  for (const height of heights) {
    if (!Number.isInteger(height) || height < 1) throw new Error(`Invalid stamp height: ${height}`);
    tallest = Math.max(tallest, height);
  }
  const limit = requested === "void" ? MAX_Y - MIN_Y + 1 : requested === "raised63" ? raisedHeight : classicHeight;
  if (tallest > limit) throw worldHeightError("height", tallest, limit);
  return requested === "auto" ? (tallest <= raisedHeight ? "raised63" : "classic") : requested;
}

export function flatTerrain(preset: FlatPreset = "raised63") {
  checkPreset(preset);
  // An explicit air layer keeps newly generated chunks empty as well.
  const layers = preset === "void" ? [{ block: AIR, height: 1 }] : classicLayers.map(layer => ({ ...layer }));
  if (preset === "raised63") layers.splice(1, 0, { block: "minecraft:stone", height: raisedStone });
  const column: string[] = layers.flatMap(({ block, height }) => Array<string>(height).fill(block));
  const baseY = preset === "void" ? MIN_Y : MIN_Y + column.length;
  while (column.length < MAX_Y - MIN_Y + 1) column.push(AIR);
  return { layers, column, baseY };
}

export type FlatTerrain = ReturnType<typeof flatTerrain>;
