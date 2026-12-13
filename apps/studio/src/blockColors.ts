import { blockCatalogData } from "@voxel/workflow-kernel/blockCatalogData";
import createColors from "../../../packages/mod-resources/src/data/create-registry/create-color.json" with { type: "json" };

type Axis = "x" | "y" | "z";
type Measurement = { tone: string | null; topTone?: string | null; defaults?: Record<string, string> };
const colors = new Map<string, Measurement>(Object.entries(createColors));
for (const [id, , , , defaults, , , , , tone, topTone] of blockCatalogData.blocks) {
  colors.set("minecraft:" + id, { tone, topTone, defaults });
}

function measurement(state: string) {
  const id = state.split("[", 1)[0];
  return colors.get(id.includes(":") ? id : "minecraft:" + id);
}

export function defaultBlockProperties(id: string) { return measurement(id)?.defaults; }

export function blockAxis(state: string): Axis | undefined {
  const axis = /(?:\[|,)axis=([xyz])(?:,|\])/.exec(state)?.[1] ?? measurement(state)?.defaults?.axis;
  return axis === "x" || axis === "y" || axis === "z" ? axis : undefined;
}

// Imported model textures take precedence in 3D. A neutral placeholder marks missing measurements.
export function blockFaceColor(state: string, face = "side"): string {
  const measured = measurement(state);
  if (face === "top" || face === "end") return measured?.topTone ?? measured?.tone ?? "#92969a";
  return measured?.tone ?? "#92969a";
}

export function blockSurfaceColor(state: string, normal: Axis): string {
  const axis = blockAxis(state);
  const top = axis ? normal === axis : normal === "y";
  return blockFaceColor(state, top ? "top" : "side");
}

// Default plains tint for models with tintindex 0. Spruce, birch and mangrove have fixed leaf tints.
export function blockTint(id: string, state: string) {
  const name = id.replace(/^minecraft:/, "");
  if (name === "spruce_leaves") return 0x619961;
  if (name === "birch_leaves") return 0x80a755;
  if (name === "mangrove_leaves") return 0x92c648;
  if (name === "lily_pad") return 0x208030;
  if (name === "vine" || !name.includes(":") && name.endsWith("_leaves")) return 0x77ab2f;
  if (["grass_block", "grass", "tall_grass", "fern", "large_fern", "sugar_cane"].includes(name)) return 0x91bd59;
  if (name === "redstone_wire") {
    const power = Number(/(?:\[|,)power=(\d+)/.exec(state)?.[1] ?? 0) / 15;
    const red = power > 0 ? power * 0.6 + 0.4 : 0.3;
    return (Math.round(red * 255) << 16) | (Math.round(Math.max(0, power * power * 0.7 - 0.5) * 255) << 8);
  }
  return 0xffffff;
}
