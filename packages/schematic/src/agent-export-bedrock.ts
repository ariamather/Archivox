import { zipSync, type Zippable } from "fflate";
import { Float32, Int8, Int32, TAG, TAG_TYPE, write, type CompoundTag } from "nbtify";
import type { SceneBlock } from "../../core/src/index.ts";
import type { SchematicDocument } from "./index.ts";
import { blockState, checkExchangeBytes, compoundList, crossFormatWarnings, intList, stateParts, type Vector } from "./exchange-common.ts";
import mapping from "./data/agent-bedrock-catalog.json" with { type: "json" };
import javaCatalog from "./data/genmc-java.json" with { type: "json" };

type Value = string | number;
type Rule = Value | null | readonly [keys: readonly string[], values: Record<string, Value | null>];
type Entry = { n: Rule; s?: Record<string, Rule>; pot?: { n: string; s: Record<string, Value> } };
type Kind = { name: string; states: Record<string, Value>; water: boolean; entity?: CompoundTag };
type Shard = { id: string; offset: Vector; size: Vector };
type HashTag = { type: "byte" | "int" | "float"; value: number } | { type: "string"; value: string } |
  { type: "compound"; value: Record<string, HashTag> };

const entries = mapping.blocks as unknown as Record<string, Entry>;
const defaults = mapping.defaults as Record<string, Record<string, string>>;
const substitutions = mapping.substitutions as Record<string, string>;
const propertyTypes = mapping.types as Record<string, string>;
const validStates = javaCatalog as Record<string, Record<string, readonly string[]>>;
const limit: Vector = [64, 384, 64];
const air: Kind = { name: "minecraft:air", states: {}, water: false };
const water: Kind = { name: "minecraft:water", states: { liquid_depth: 0 }, water: false };
const waterPlants = new Set(["seagrass", "tall_seagrass", "kelp", "kelp_plant", "bubble_column"]);
const colors = ["white", "orange", "magenta", "light_blue", "yellow", "lime", "pink", "gray", "light_gray", "cyan",
  "purple", "blue", "brown", "green", "red", "black"];
const heads = ["skeleton_skull", "wither_skeleton_skull", "zombie_head", "player_head", "creeper_head", "dragon_head", "piglin_head"];
const aliases: Record<string, string> = { grass: "short_grass", grass_path: "dirt_path", chain: "iron_chain" };
const placementKey = ({ name, states }: Kind) => `${name}[${Object.keys(states).sort().map(key => `${key}=${states[key]}`).join(",")}]`;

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

function entityHashTag(tag: CompoundTag): Record<string, HashTag> {
  return Object.fromEntries(Object.entries(tag).map(([key, tag]): [string, HashTag] => {
    if (tag instanceof Int8) return [key, { type: "byte", value: Number(tag) }];
    if (tag instanceof Int32) return [key, { type: "int", value: Number(tag) }];
    if (tag instanceof Float32) return [key, { type: "float", value: Number(tag) }];
    if (typeof tag === "string") return [key, { type: "string", value: tag }];
    return [key, { type: "compound", value: entityHashTag(tag as CompoundTag) }];
  }));
}

function translate(state: string) {
  const source = stateParts(state);
  const raw = source.name.replace(/^minecraft:/, "");
  const original = Object.hasOwn(aliases, raw) ? aliases[raw]! : raw;
  const replacement = Object.hasOwn(substitutions, original) ? substitutions[original] : undefined;
  const id = replacement ?? original;
  const wire = blockState(original, source.properties);
  if (id === "air") return { kind: air, wire, replaced: replacement !== undefined };
  const entry = Object.hasOwn(entries, id) ? entries[id] : undefined;
  if (!entry) throw new Error(`No Bedrock block for ${state}.`);
  const sourceProperties = { ...source.properties };
  if (original.endsWith("_leaves") && sourceProperties.persistent === undefined) sourceProperties.persistent = "true";
  if (original === "water" && sourceProperties.level === undefined) sourceProperties.level = "0";
  const accepted = validStates[id] ?? {};
  const explicit = Object.fromEntries(Object.entries(sourceProperties).filter(([key, value]) => accepted[key]?.includes(value)));
  const properties = { ...(Object.hasOwn(defaults, id) ? defaults[id] : {}), ...explicit };
  const rule = (value: Rule): Value | null => {
    if (value === null || typeof value !== "object") return value;
    const [keys, values] = value;
    const key = keys.map(key => properties[key]).join(",");
    return Object.hasOwn(values, key) ? values[key]! : Object.values(values)[0]!;
  };
  const states = Object.fromEntries(Object.entries(entry.s ?? {}).flatMap(([key, value]) => {
    const resolved = rule(value);
    return resolved === null ? [] : [[key, resolved]];
  }));
  return { kind: { name: `minecraft:${rule(entry.n)}`, states,
    water: properties.waterlogged === "true" || waterPlants.has(id), entity: blockEntity(id, properties, entry) },
    wire, replaced: replacement !== undefined };
}

function volume([x, y, z]: Vector) { return x * y * z; }

export async function encodeAgentBedrock(format: "mcpack" | "mcstructure", document: SchematicDocument,
  blocks: readonly SceneBlock[], title: string, slug: string) {
  const size: Vector = [document.size.width, document.size.height, document.size.length];
  if (format === "mcstructure" && size.some((axis, i) => axis > limit[i]!)) {
    throw new Error(`This build is ${size.join(" × ")}; a Bedrock structure holds up to ${limit.join(" × ")}. Export the .mcpack, which splits it into parts.`);
  }
  const kinds = [air];
  const kindIds = new Map<string, number>();
  const palette = new Map([[placementKey(air), air]]);
  const cellIds = new Uint32Array(volume(size));
  const replaced: Record<string, string> = {};
  for (const block of blocks) {
    let id = kindIds.get(block.state);
    if (id === undefined) {
      const value = translate(block.state);
      const key = placementKey(value.kind);
      if (value.replaced) replaced[value.wire] = key;
      if (value.kind.water) palette.set(placementKey(water), water);
      palette.set(key, value.kind);
      id = kinds.length;
      kinds.push(value.kind);
      kindIds.set(block.state, id);
    }
    cellIds[block.z + size[2] * (block.y + size[1] * block.x)] = id;
  }
  const paletteIds = new Map([...palette.keys()].map((key, id) => [key, new Int32(id)]));
  const kindPalette = kinds.map(kind => paletteIds.get(placementKey(kind))!);
  const waterId = paletteIds.get(placementKey(water));
  const names = compoundList([...palette.values()].map(kind => ({
    name: kind.name, states: paletteStates(kind.states), version: new Int32(mapping.version),
  })));

  async function structure({ offset, size: dims }: Shard) {
    const primary = new Array<Int32>(volume(dims));
    const secondary = new Array<Int32>(primary.length).fill(new Int32(-1));
    const entityData: CompoundTag = {};
    let pos = 0;
    for (let x = 0; x < dims[0]; x++) for (let y = 0; y < dims[1]; y++) for (let z = 0; z < dims[2]; z++) {
      const id = cellIds[(z + offset[2]) + size[2] * (y + offset[1] + size[1] * (x + offset[0]))]!;
      primary[pos] = kindPalette[id]!;
      const kind = kinds[id]!;
      if (kind.water) secondary[pos] = waterId!;
      if (kind.entity) entityData[String(pos)] = {
        block_entity_data: { ...kind.entity, x: new Int32(x), y: new Int32(y), z: new Int32(z) },
      };
      pos++;
    }
    return checkExchangeBytes(await write({
      format_version: new Int32(1), size: intList(dims), structure_world_origin: intList([0, 0, 0]),
      structure: {
        block_indices: Object.assign([
          Object.assign(primary, { [TAG_TYPE]: TAG.INT }), Object.assign(secondary, { [TAG_TYPE]: TAG.INT }),
        ], { [TAG_TYPE]: TAG.LIST }),
        entities: compoundList(),
        palette: { default: { block_palette: names, block_position_data: entityData } },
      },
    }, { endian: "little", rootName: "", compression: null, bedrockLevel: false }));
  }

  const warnings = crossFormatWarnings(document);
  const entityCount = blocks.filter(block => block.entity !== undefined).length;
  if (entityCount) warnings.push(`Bedrock 没有写入 ${entityCount} 个原 Java 方块实体的附属数据。`);
  if (format === "mcstructure") return { bytes: await structure({ id: slug, size, offset: [0, 0, 0] }), size, replaced, warnings };

  let hash = 2166136261;
  const mix = (value: number) => { hash = Math.imul(hash ^ value, 16777619); };
  for (const kind of kinds) {
    for (const ch of placementKey(kind)) mix(ch.charCodeAt(0));
    mix(Number(kind.water));
    for (const ch of JSON.stringify(kind.entity ? entityHashTag(kind.entity) : null)) mix(ch.charCodeAt(0));
  }
  cellIds.forEach(mix);
  size.forEach(mix);
  const basename = `${slug.replace(/[^a-z0-9_]/g, "_")}_${(hash >>> 0).toString(16).padStart(8, "0").slice(0, 4)}`;
  const command = `/function genmc/${basename}`;
  const shards: Shard[] = [];
  for (let x = 0; x < size[0]; x += limit[0]) for (let y = 0; y < size[1]; y += limit[1]) for (let z = 0; z < size[2]; z += limit[2]) {
    shards.push({ id: `${basename}_${x / limit[0]}_${y / limit[1]}_${z / limit[2]}`, offset: [x, y, z],
      size: [Math.min(limit[0], size[0] - x), Math.min(limit[1], size[1] - y), Math.min(limit[2], size[2] - z)] });
  }
  if (shards.length === 1) shards[0]!.id = basename;
  const manifest = {
    format_version: 2,
    header: { name: `Archivox · ${title}`.slice(0, 64),
      description: `${size.join(" × ")} blocks. Stand at the north-west corner and run ${command}`,
      uuid: crypto.randomUUID(), version: [1, 0, 0], min_engine_version: [1, 21, 60] },
    modules: [{ type: "data", uuid: crypto.randomUUID(), version: [1, 0, 0] }],
  };
  const utf8 = new TextEncoder();
  const files: Zippable = { "manifest.json": utf8.encode(JSON.stringify(manifest, null, 2)) };
  files[`functions/genmc/${basename}.mcfunction`] = utf8.encode([
    `# Archivox · ${title} (${size.join(" × ")} blocks)`,
    `# Stand where the build's lowest north-west corner should be, then run ${command}`,
    ...shards.map(shard => `structure load "genmc:${shard.id}" ${shard.offset.map(axis => `~${axis}`).join(" ")}`),
    "",
  ].join("\n"));
  for (const shard of shards) files[`structures/genmc/${shard.id}.mcstructure`] = await structure(shard);
  return { bytes: checkExchangeBytes(zipSync(files, { level: 6 })), size, replaced, warnings, command,
    structures: shards.map(shard => `genmc:${shard.id}`) };
}
