import type { FilterSpec, Position, SceneBlock, ScenePart, SceneQueryHandle } from "../../../packages/core/src/index.ts";
import type { BlockResource } from "../../../packages/mod-resources/src/index.ts";
import { blockVisibleInView, type BuildViewFilter } from "@voxel/workflow-kernel/buildInspection";
import { getAgentBlockFamily, getAgentBlockGradient, listAgentMaterialBlocks, materialBlockId, materialBlockName } from "@voxel/workflow-kernel/agentMaterialsCatalog";
import { checkAgentMaterialSupport } from "./agentMaterialsSupport.ts";
import { countMaterials } from "./materialCounts.ts";

export type AgentMaterialTool = "materials.search" | "materials.gradient" | "materials.family" |
  "materials.support" | "materials.bill" | "materials.feasibility";
export type AgentMaterialScene = {
  projectId: string; revision: number; parts: readonly ScenePart[];
  filter?: BuildViewFilter | FilterSpec; maxLayer?: number | null; catalog?: { blocks: readonly BlockResource[] } | null;
} & ({ query: SceneQueryHandle } | { blocks: readonly SceneBlock[] });

const descriptions = ["Overworld basics", "Crafted & smelted", "Nether", "End & ocean", "Luxury"] as const;
const easyTerrain = /^(?:dirt|grass_block|coarse_dirt|rooted_dirt|podzol|mycelium|sand|red_sand|gravel|stone|deepslate|netherrack|end_stone|water|lava|snow|snow_block)$/u;
const endOcean = /^(?:purpur|end_stone|end_rod|chorus|shulker)|shulker_box$|prismarine|sea_lantern|sponge/u;
const nether = /nether|blackstone|basalt|quartz|crimson|warped|glowstone|shroomlight|magma|soul_|ancient_debris|^obsidian$/u;
const crafted = /glass|brick|smooth_|polished_|chiseled_|cut_|concrete|terracotta|wool|carpet|deepslate|tuff|copper|lantern|_bed$|bookshelf|furnace|anvil|iron|packed_mud|calcite|amethyst|candle|banner|barrel|lectern|stonecutter/u;
const air = new Set(["air", "void_air", "cave_air"]);
const minutesPerItemByTier = [0.02, 0.05, 0.1, 0.16, 3] as const;
const scarceMinutes = new Map(Object.entries({
  diamond_block: 12, emerald_block: 6, netherite_block: 90, gold_block: 4, iron_block: 1.5,
  lapis_block: 0.6, redstone_block: 0.3, copper_block: 0.5, raw_gold_block: 3, raw_iron_block: 1.2,
  beacon: 45, conduit: 40, dragon_egg: 120, ancient_debris: 20, crying_obsidian: 2, obsidian: 0.4,
  amethyst_block: 0.3, budding_amethyst: 999, sponge: 8, wet_sponge: 8, heavy_core: 60, reinforced_deepslate: 999,
}));
const creativeBlocks = new Set(["budding_amethyst", "reinforced_deepslate", "bedrock", "barrier", "command_block", "structure_block"]);

function tierForMaterial(id: string): 0 | 1 | 2 | 3 | 4 {
  const scarce = scarceMinutes.get(id);
  if (scarce !== undefined && scarce >= 1.5) return 4;
  if (endOcean.test(id)) return 3;
  if (nether.test(id)) return 2;
  if (crafted.test(id) || scarce !== undefined || id.includes(":")) return 1;
  return 0;
}

function stackSizeForItem(id: string) {
  if (/_bed$|shulker_box$|^cake$|_banner_pattern$/u.test(id)) return 1;
  if (/_sign$|_banner$|^(?:snowball|ender_pearl|egg|armor_stand)$/u.test(id)) return 16;
  return 64;
}

function wireId(id: string) {
  return id.includes(":") ? id : "minecraft:" + id;
}

function observedBlocks(scene: AgentMaterialScene, onlyVisible: boolean, visit: (block: SceneBlock) => void) {
  const add = (block: SceneBlock) => {
    if (!air.has(materialBlockId(block.state)) && (!onlyVisible ||
        (scene.maxLayer == null || block.y <= scene.maxLayer) && blockVisibleInView(block, scene.filter))) visit(block);
  };
  if ("query" in scene) {
    const bounds = onlyVisible && scene.filter && "clipBounds" in scene.filter && scene.filter.clipBounds;
    if (bounds) scene.query.forEachInBounds(bounds, add);
    else scene.query.forEachBlock(add);
  } else scene.blocks.forEach(add);
}

function billOfMaterials(scene: AgentMaterialScene, onlyVisible: boolean, observe?: (block: SceneBlock) => void) {
  const catalog = scene.catalog?.blocks;
  const { rows } = countMaterials(visit => observedBlocks(scene, onlyVisible, block => {
    visit(block);
    observe?.(block);
  }));
  return rows.filter(row => row.items > 0).map(({ id: state, items: count }) => {
    const id = materialBlockId(state);
    const stackSize = stackSizeForItem(id);
    const stacks = Math.floor(count / stackSize), remainder = count % stackSize;
    return { id: wireId(id), name: materialBlockName(id, catalog) ?? id,
      count, stacks, remainder, shulkers: Math.ceil(count / (27 * stackSize)), tier: tierForMaterial(id),
      stackSize, natural: easyTerrain.test(id),
      stacksLabel: stackSize === 1 ? count + "×" : stacks ? stacks + " st" + (remainder ? " + " + remainder : "") : String(remainder),
    };
  }).sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
}

function materialReport(scene: AgentMaterialScene, onlyVisible: boolean) {
  const items = billOfMaterials(scene, onlyVisible);
  const materials = [];
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const row of items) {
    bytes += encoder.encode(JSON.stringify(row)).length + 1;
    if (bytes > 26 * 1024) break;
    materials.push(row);
  }
  return { projectId: scene.projectId, revision: scene.revision, onlyVisible, totalItems: items.reduce((sum, row) => sum + row.count, 0),
    materials, ...materials.length < items.length && { truncated: true, distinctMaterials: items.length },
  };
}

function includeInBounds(bounds: { from: Position; to: Position } | undefined, block: Position) {
  if (!bounds) {
    const { x, y, z } = block;
    return { from: { x, y, z }, to: { x, y, z } };
  }
  for (const axis of ["x", "y", "z"] as const) {
    bounds.from[axis] = Math.min(bounds.from[axis], block[axis]);
    bounds.to[axis] = Math.max(bounds.to[axis], block[axis]);
  }
  return bounds;
}

function roundedHours(value: number) {
  return value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
}

function feasibility(scene: AgentMaterialScene, onlyVisible: boolean) {
  const counts = [0, 0, 0, 0, 0];
  let gather = 0, place = 0, terraform = 0, terrain = 0;
  let structureBounds: { from: Position; to: Position } | undefined;
  let structure = 0;
  const materials = billOfMaterials(scene, onlyVisible, block => {
    if (easyTerrain.test(materialBlockId(block.state))) terrain++;
    else { structure++; structureBounds = includeInBounds(structureBounds, block); }
  });
  for (const item of materials) {
    const id = materialBlockId(item.id);
    if (item.natural) { terraform += item.count * 0.03 / 60; continue; }
    counts[item.tier] += item.count;
    gather += item.count * (scarceMinutes.get(id) ?? minutesPerItemByTier[item.tier]) / 60;
    place += item.count / 1000;
  }
  const height = structureBounds ? structureBounds.to.y - structureBounds.from.y + 1 : 0;
  place *= 1 + Math.min(0.6, Math.max(0, height - 24) / 100);
  const total = gather + place + terraform;
  const highestTier = counts.reduce((highest, count, index) => count >= 8 ? index : highest, 0);
  const luxury = counts[4];
  const level = total < 10 && highestTier <= 1 && structure < 6000 ? "starter"
    : total < 45 && highestTier <= 2 && luxury < 8 ? "midgame"
    : total < 160 && luxury < 64 ? "lategame" : "endgame";
  const labels = { starter: "Starter base", midgame: "Mid-game project", lategame: "Late-game build", endgame: "Endgame mega project" };
  const volume = (pattern: RegExp) => materials.reduce((sum, item) => sum + (pattern.test(materialBlockId(item.id)) ? item.count : 0), 0);
  const farms = ([
    [volume(/stone|andesite|granite|diorite|deepslate/u), 3000, "Stone or cobblestone generator"],
    [volume(/_log$|_wood$|_planks$|_stem$|_hyphae$/u), 1500, "Tree or fungus farm"],
    [volume(/glass/u), 500, "Glass auto-smelter"],
    [volume(/_concrete$/u), 500, "Concrete converter"],
    [volume(/_wool$|_carpet$/u), 300, "Wool farm"],
    [volume(/terracotta/u), 500, "Badlands or villager trading for terracotta"],
    [volume(/quartz/u), 400, "Nether quartz mining"],
    [volume(/iron|chain|hopper|anvil/u), 128, "Iron farm"],
  ] as const).flatMap(([count, threshold, label]) => count > threshold ? [label] : []);
  const requirements = [
    ...counts[2] > 0 ? ["Nether access"] : [],
    ...volume(/purpur|end_stone|end_rod|shulker/u) > 0 ? ["End access"] : [],
    ...volume(/prismarine|sea_lantern|sponge/u) > 0 ? ["Ocean monument materials"] : [],
    ...luxury ? [`${luxury} luxury items`] : [],
    ...height > 40 ? ["Scaffolding or elytra for tall work"] : [],
    ...materials.some(row => creativeBlocks.has(materialBlockId(row.id))) ? ["Some placed blocks require creative access or cannot be obtained as ordinary inventory items."] : [],
  ];
  return {
    projectId: scene.projectId, revision: scene.revision, onlyVisible, class: level, label: labels[level],
    score: Math.round(Math.min(100, Math.log10(1 + total) / Math.log10(400) * 100)),
    structureBlocks: structure, terraformBlocks: terrain, distinctMaterials: materials.length, highestTier,
    footprint: structureBounds ? { x: structureBounds.to.x - structureBounds.from.x + 1,
      z: structureBounds.to.z - structureBounds.from.z + 1 } : { x: 0, z: 0 },
    height, hours: { gather: roundedHours(gather), place: roundedHours(place), terraform: roundedHours(terraform), total: roundedHours(total) },
    teamHours: roundedHours(gather / 3 + place / 2.5 + terraform / 3),
    sessions: Math.max(1, Math.ceil(total / 3)),
    tiers: counts.flatMap((count, tier) => count ? [{ tier, label: descriptions[tier], blocks: count }] : []),
    farms, requirements,
    assumptions: [
      "Solo survival with efficient tools and no existing farms. Three-player estimates account for shared placing space.",
      "About 1,000 placed items per hour, with extra time for tall structures. Terrain and fluids count as terraforming.",
      "Each session is three hours. Crafting yields, mod-specific recipes and existing supplies can vary.",
    ],
  };
}

export function runAgentMaterialTool(name: AgentMaterialTool, args: Record<string, unknown>, scene: AgentMaterialScene) {
  if (name === "materials.search") return listAgentMaterialBlocks(args, scene.catalog?.blocks);
  if (name === "materials.family") return getAgentBlockFamily(args.id, scene.catalog?.blocks);
  if (name === "materials.gradient") return getAgentBlockGradient(args, scene.catalog?.blocks);
  if (name === "materials.support") {
    if ("blocks" in scene) return checkAgentMaterialSupport(scene, args);
    const blocks: SceneBlock[] = [];
    scene.query.forEachBlock(block => blocks.push(block));
    return checkAgentMaterialSupport({ ...scene, blocks }, args);
  }
  if (name === "materials.bill") return materialReport(scene, args.onlyVisible === true);
  return feasibility(scene, args.onlyVisible === true);
}
