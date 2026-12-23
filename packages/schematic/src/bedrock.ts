import { Float32, Int8, Int32, type CompoundTag } from "nbtify";
import type { SceneBlock } from "../../core/src/index.ts";
import { blockState, stateParts, validatedBlocks, type BlueprintExportOptions, type BlueprintExportResult } from "./exchange-common.ts";
import type { SchematicDocument } from "./index.ts";
import { javaBlockState } from "./java-catalog.ts";
import legacy from "./data/bedrock-1.20.0.json" with { type: "json" };
import mapping from "./data/agent-bedrock-catalog.json" with { type: "json" };
import javaCatalog from "./data/genmc-java.json" with { type: "json" };

type Value = string | number;
type Rule = Value | null | readonly [keys: readonly string[], values: Record<string, Value | null>];
type Entry = { n: Rule; s?: Record<string, Rule>; pot?: { n: string; s: Record<string, Value> } };
export type BedrockKind = { name: string; states: Record<string, Value>; water: boolean; entity?: CompoundTag };
const entries = mapping.blocks as unknown as Record<string, Entry>;
const defaults = mapping.defaults as Record<string, Record<string, string>>;
const substitutions = mapping.substitutions as Record<string, string>;
const propertyTypes = mapping.types as Record<string, string>;
const validStates = javaCatalog as Record<string, Record<string, readonly string[]>>;
export const bedrockVersion = mapping.version;
export const bedrockAir: BedrockKind = { name: "minecraft:air", states: {}, water: false };
export const bedrockWater: BedrockKind = { name: "minecraft:water", states: { liquid_depth: 0 }, water: false };
const waterPlants = new Set(["seagrass", "tall_seagrass", "kelp", "kelp_plant", "bubble_column"]);
const colors = ["white", "orange", "magenta", "light_blue", "yellow", "lime", "pink", "gray", "light_gray", "cyan",
  "purple", "blue", "brown", "green", "red", "black"];
const heads = ["skeleton_skull", "wither_skeleton_skull", "zombie_head", "player_head", "creeper_head", "dragon_head", "piglin_head"];
const aliases: Record<string, string> = { grass: "short_grass", grass_path: "dirt_path", chain: "iron_chain" };
export const bedrockPaletteKey = ({ name, states }: BedrockKind) => `${name}[${Object.keys(states).sort().map(key => `${key}=${states[key]}`).join(",")}]`;

function paletteStates(states: Record<string, Value>): CompoundTag {
  return Object.fromEntries(Object.keys(states).sort().map(key => {
    const state = states[key]!;
    const type = propertyTypes[key];
    return [key, type === "s" ? String(state) : type === "b" ? new Int8(Number(state)) : new Int32(Number(state))];
  }));
}

function blockEntity(id: string, properties: Record<string, string>, entry: Entry): CompoundTag | undefined {
  const common = { isMovable: new Int8(1) };
  if (id === "note_block") return { id: "Music", note: new Int8(Number(properties.note ?? 0)), ...common };
  const bed = /^(.+)_bed$/.exec(id);
  const bedColor = colors.indexOf(bed?.[1] ?? "");
  if (bedColor >= 0) return { id: "Bed", color: new Int8(bedColor), ...common };
  const banner = /^(.+?)(?:_wall)?_banner$/.exec(id);
  const bannerColor = colors.indexOf(banner?.[1] ?? "");
  if (bannerColor >= 0) return { id: "Banner", Base: new Int32(15 - bannerColor), Type: new Int32(0), ...common };
  if (entry.pot) return { id: "FlowerPot", PlantBlock: { name: `minecraft:${entry.pot.n}`,
    states: paletteStates(entry.pot.s), version: new Int32(mapping.version) }, ...common };
  const head = heads.findIndex(type => type === id || type.replace(/_(skull|head)$/, "_wall_$1") === id);
  if (head >= 0) return { id: "Skull", SkullType: new Int8(head),
    Rotation: new Float32(id.includes("_wall_") ? 0 : Number(properties.rotation ?? 0) * 22.5), MouthMoving: new Int8(0), ...common };
}

export function translateBedrock(state: string) {
  const source = stateParts(state);
  if (!source.name.startsWith("minecraft:")) return { missing: "mod-block" as const, source };
  const raw = source.name.replace(/^minecraft:/, "");
  const original = Object.hasOwn(aliases, raw) ? aliases[raw]! : raw;
  const replacement = Object.hasOwn(substitutions, original) ? substitutions[original] : undefined;
  const id = replacement ?? original;
  const wire = blockState(original, source.properties);
  if (id === "structure_void") return { source };
  const entry = Object.hasOwn(entries, id) ? entries[id] : undefined;
  if (!entry && id !== "air") return { source, missing: "unsupported-block" as const };
  const sourceProperties = { ...source.properties };
  if (original.endsWith("_leaves") && sourceProperties.persistent === undefined) sourceProperties.persistent = "true";
  if (original === "water" && sourceProperties.level === undefined) sourceProperties.level = "0";
  const accepted = validStates[id] ?? {};
  const explicit = Object.fromEntries(Object.entries(sourceProperties).filter(([key, value]) => Object.hasOwn(accepted, key) && accepted[key]!.includes(value)));
  const properties = { ...(Object.hasOwn(defaults, id) ? defaults[id] : {}), ...explicit };
  let fallback = false;
  const rule = (value: Rule): Value | null => {
    if (value === null || typeof value !== "object") return value;
    const [keys, values] = value;
    const key = keys.map(key => properties[key]).join(",");
    if (Object.hasOwn(values, key)) return values[key]!;
    fallback = true;
    return Object.values(values)[0]!;
  };
  const states = Object.fromEntries(Object.entries(entry?.s ?? {}).flatMap(([key, value]) => {
    const resolved = rule(value);
    return resolved === null ? [] : [[key, resolved]];
  }));
  const kind: BedrockKind = entry ? { name: `minecraft:${rule(entry.n)}`, states,
    water: properties.waterlogged === "true" || waterPlants.has(id), entity: blockEntity(id, properties, entry) } : bedrockAir;
  const lostState = fallback || (!replacement && Object.entries(sourceProperties).some(([key, value]) =>
    key !== "waterlogged" && explicit[key] !== value));
  const corner = kind.name.endsWith("_stairs") && properties.shape !== undefined && properties.shape !== "straight";
  return { source, kind, lostState, wire, corner, replaced: replacement !== undefined };
}

export function bedrockPaletteTag(kind: BedrockKind): CompoundTag {
  return { name: kind.name, states: paletteStates(kind.states), version: new Int32(bedrockVersion) };
}

const oldPalette = legacy.palette as unknown as readonly (readonly [string, Record<string, string | number | boolean>])[];
export function legacyBedrockPalette(source: ReturnType<typeof stateParts>): CompoundTag | undefined {
  const java = javaBlockState(source);
  const index = java && legacy.javaToBedrock[java.id];
  const entry = index === undefined ? undefined : oldPalette[index];
  if (!entry) return;
  const [name, states] = entry;
  return { name: `minecraft:${name}`, version: new Int32(legacy.version),
    states: Object.fromEntries(Object.entries(states).map(([key, value]) => [key,
      typeof value === "boolean" ? new Int8(Number(value)) : typeof value === "number" ? new Int32(value) : value])) };
}

export async function encodeBedrock(format: "mcpack" | "mcstructure", document: SchematicDocument,
  blocks: readonly SceneBlock[], options: BlueprintExportOptions): Promise<BlueprintExportResult> {
  validatedBlocks(document, blocks);
  const { encodeSmallBedrock } = await import("./bedrockParts.ts");
  return encodeSmallBedrock(format, document, blocks, options.title, undefined, options.clearBeforePlace === true);
}
