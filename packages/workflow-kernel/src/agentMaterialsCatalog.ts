import { integerInRange } from "./workflowNumbers.ts";
import { compareWorkflowText } from "../../core/src/workflowGeometry.ts";
import { sameWorkflowValue } from "../../core/src/workflowScene.ts";
import type { BlockResource } from "../../mod-resources/src/index.ts";
import type { BuildBlockCatalog } from "../../agent-tools/src/build-operations.ts";
import javaStates from "../../schematic/src/data/genmc-java.json" with { type: "json" };
import java1201 from "../../schematic/src/data/java-1.20.1.json" with { type: "json" };
import { blockCatalogData as data } from "./blockCatalogData.ts";

type Color = readonly [number, number, number];
type BlockProperties = Record<string, readonly string[]>;
type BlockEntry = {
  id: string; name: string; category: string; tags: readonly string[]; states: BlockProperties;
  since?: string; defaults?: Readonly<Record<string, string>>; materialClass?: string; tone?: string; topTone?: string;
  contrast?: number; transparent?: boolean; emission?: number;
  nameEn?: string; nameZh?: string; version?: string; writable?: boolean; status?: "registry" | "asset" | "resource-only";
  family?: string; form?: string;
};
type MaterialCatalog = readonly BlockResource[] | BuildBlockCatalog;

// The public genMC 26.3 catalog provided the release, default-state, family and
// measured default-pack color facts. Java states are the existing interchange table.
// No textures, models, shapes, or executable code from the catalog are distributed.
const fields = javaStates as Record<string, BlockProperties>;
const oldFields = java1201 as unknown as Record<string, readonly [number, ...readonly [string, string, readonly string[]][]]>;
const blocks = data.blocks.map(([id, name, since, category, defaults, tags, materialClass, transparent, emission, tone, topTone, contrast]): BlockEntry => ({
  id, name, since, category, defaults, tags, states: fields[id], materialClass, transparent: Boolean(transparent), emission,
  tone: tone ?? undefined, topTone: topTone ?? undefined, contrast: contrast ?? undefined,
}));
const byName = new Map(blocks.map(block => [block.id, block]));
const colorPattern = /^#[0-9a-f]{6}$/iu;
const versionPattern = /^\d+\.\d+(\.\d+)?$/u;
const forms = ["wall_hanging_sign", "hanging_sign", "wall_sign", "pressure_plate", "fence_gate", "trapdoor", "stairs", "slab", "wall", "sign", "door", "fence", "button"];
const aliases: Readonly<Record<string, string>> = {
  grey: "gray", darker: "dark", lighter: "light", wooden: "wood", timber: "wood", rock: "stone",
  metallic: "metal", iron: "metal", textile: "fabric", cloth: "fabric", plaster: "concrete", soil: "earth",
  japanese: "asian", chinese: "asian", oriental: "asian", lamp: "light-source", glow: "light-source",
};
const bytes = new TextEncoder();
const resultBudget = 26 * 1024;
const qualifiedId = (id: string) => id.includes(":") ? id : "minecraft:" + id;

/** Texture-only library refreshes keep grants and in-flight program guards on the same catalog. */
export function writableAgentCatalog(blocks: readonly BlockResource[] | undefined, previous?: BuildBlockCatalog) {
  if (!blocks) return;
  const next: BuildBlockCatalog = Object.fromEntries(blocks.flatMap(block => block.agent ? [[block.id, block.agent]] : []));
  return previous && sameWorkflowValue(previous, next) ? previous : next;
}

export function materialBlockId(state: string) {
  return state.split("[", 1)[0].replace(/^minecraft:/u, "");
}

export function isLocalFullCube(entry: BuildBlockCatalog[string] | undefined) {
  return entry?.tags?.includes("full") === true;
}

export function materialBlockName(id: string, catalog?: MaterialCatalog) {
  return findMaterialBlock(id, catalog)?.name;
}

export function getAgentBlockTone(id: string, catalog?: MaterialCatalog) {
  return findMaterialBlock(id, catalog)?.tone ?? null;
}

export function readAgentVoxelPalette(catalog?: MaterialCatalog) {
  const local = [...localCatalog(catalog).values()].filter(block => block.writable);
  return [...blocks, ...local].map(({ id, tone, topTone, contrast, states, defaults, transparent, emission }) => ({
    id, color: tone ?? null, tone: tone ?? null, topTone: topTone ?? null, contrast: contrast ?? null,
    states, defaults, transparent, emission,
  }));
}

const preparedCatalogs = new WeakMap<MaterialCatalog, ReadonlyMap<string, BlockEntry>>();
const noLocalBlocks = new Map<string, BlockEntry>();

function localCatalog(catalog?: MaterialCatalog) {
  if (!catalog) return noLocalBlocks;
  const cached = preparedCatalogs.get(catalog);
  if (cached) return cached;
  const source = Array.isArray(catalog) ? (catalog as readonly BlockResource[]).map(({ id, name, states, agent }) => ({
    id, name, agent, observed: states?.properties,
  })) : Object.entries(catalog as BuildBlockCatalog).map(([id, agent]) => ({
    id, name: agent.nameZh ?? agent.nameEn ?? id, agent, observed: undefined,
  }));
  const output = new Map<string, BlockEntry>();
  for (const { id, name, agent, observed } of source) {
    if (!id.includes(":") || id.startsWith("minecraft:")) continue;
    const inferred = agent && "status" in agent && agent.status === "asset";
    const form = agent?.form ?? forms.find(candidate => id.endsWith("_" + candidate));
    const category = agent && "category" in agent && typeof agent.category === "string" ? agent.category
      : form && ["stairs", "slab", "fence", "wall"].includes(form) ? form : agent?.materialClass === "stone" ? "stone" : "detail";
    output.set(id, { ...agent, id, name: name.slice(0, 256), form, category, tags: agent?.tags ?? [],
      states: agent?.states ?? Object.fromEntries((observed ?? []).map(({ name, values }) => [name, values])),
      writable: agent !== undefined, status: inferred ? "asset" : agent ? "registry" : "resource-only",
      ...(agent && !inferred && { version: "1.20.1" }),
    });
  }
  preparedCatalogs.set(catalog, output);
  return output;
}

function findMaterialBlock(state: string, catalog?: MaterialCatalog) {
  const id = materialBlockId(state);
  return byName.get(id) ?? localCatalog(catalog).get(id);
}

function unpackVersion(value: unknown): readonly number[] | undefined {
  if (value === undefined) return;
  if (typeof value !== "string" || !versionPattern.test(value)) throw new Error("Expected a Java version such as 1.20 or 1.20.1.");
  const parts = value.split(".").map(Number);
  if (!parts.every(Number.isSafeInteger)) throw new Error("Invalid Java version.");
  return parts;
}

function compareVersion(a: readonly number[], b: readonly number[]) {
  return a[0] - b[0] || a[1] - b[1] || (a[2] ?? 0) - (b[2] ?? 0);
}

function toLinear(value: number) {
  const srgb = value / 255;
  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

// Björn Ottosson's published sRGB-to-OKLab transform.
function okLab(hex: string): Color {
  const [r, g, b] = [1, 3, 5].map(offset => toLinear(Number.parseInt(hex.slice(offset, offset + 2), 16)));
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function delta(a: Color, b: Color) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

const tones = new Map(blocks.flatMap(block => block.tone ? [[block.id, okLab(block.tone)] as const] : []));
const moddedTones = new Map<string, Color>();
function colorOf(block: BlockEntry) {
  const known = tones.get(block.id);
  if (known || !block.tone || !colorPattern.test(block.tone)) return known;
  let color = moddedTones.get(block.tone);
  if (!color) { color = okLab(block.tone); moddedTones.set(block.tone, color); }
  return color;
}

function wordMatches(block: BlockEntry, word: string) {
  const searchable = [block.id, block.name, block.nameEn ?? "", block.nameZh ?? ""].join(" ").toLowerCase();
  if (word.includes(":")) return qualifiedId(block.id).startsWith(word) ? 2 : 0;
  if (/[_\p{Script=Han}]/u.test(word)) return searchable.includes(word) ? 2 : 0;
  if (searchable.split(/[^\p{L}\p{N}]+/u).some(token => token === word || token === word + "s" ||
      word === token + "s" || word.length > 3 && token.startsWith(word))) return 2;
  const tag = Object.hasOwn(aliases, word) ? aliases[word] : word;
  if (block.tags.includes(tag)) return 1;
  return 0;
}

function blockForWire(block: BlockEntry, use1201: boolean, distance?: number) {
  const { id, materialClass: _materialClass, ...caps } = block;
  const versioned = use1201 ? oldFields[id]?.slice(1) as readonly [string, string, readonly string[]][] | undefined : undefined;
  return {
    id: qualifiedId(id),
    ...caps,
    ...(block.writable !== undefined && { materialClass: _materialClass }),
    ...versioned && {
      states: Object.fromEntries(versioned.map(([name, , values]) => [name, values])),
      defaults: Object.fromEntries(versioned.map(([name, value]) => [name, value])),
    },
    ...distance !== undefined && { distance: Math.round(distance * 1000) / 1000 },
  };
}

export function listAgentMaterialBlocks(args: Record<string, unknown>, catalog?: MaterialCatalog) {
  const { query = "", offset = 0, limit = 128, category, tags = [], tone } = args;
  if (typeof query !== "string" || query.length > 100 || !integerInRange(offset, 0) ||
      !integerInRange(limit, 1, 1024) || !Array.isArray(tags) ||
      tone !== undefined && (typeof tone !== "string" || !colorPattern.test(tone))) throw new Error("Invalid block catalog search.");
  const since = unpackVersion(args.since), until = unpackVersion(args.until);
  const use1201 = !!until && compareVersion(until, [1, 20, 1]) === 0;
  const phrase = query.trim().toLowerCase();
  const queryWords = phrase.split(/[\s,;/]+/u).filter(Boolean);
  const namespaces = new Set(queryWords.flatMap(word => /^([a-z0-9_.-]+):/.exec(word)?.[1] ?? []));
  const target = typeof tone === "string" ? okLab(tone) : undefined;
  const available = [...blocks, ...localCatalog(catalog).values()];
  const matches = available.flatMap(block => {
    const namespace = block.id.includes(":") ? block.id.split(":", 1)[0] : "minecraft";
    if (namespaces.size && !namespaces.has(namespace)) return [];
    if (category && category !== block.category || !tags.every(tag => block.tags.includes(tag))) return [];
    if (use1201 && block.writable === undefined && !Object.hasOwn(oldFields, block.id)) return [];
    if (since || until) {
      const introduction = unpackVersion(block.since ?? block.version);
      if (!introduction || since && compareVersion(introduction, since) < 0 || until && compareVersion(introduction, until) > 0) return [];
    }
    const color = colorOf(block);
    if (target && !color) return [];
    const scores = queryWords.map(word => wordMatches(block, word));
    return [{
      block, scores, hits: scores.filter(Boolean).length, nameHits: scores.filter(score => score === 2).length,
      exact: Number([block.id, block.id.split(":").at(-1), "minecraft:" + block.id,
        block.name.toLowerCase(), block.nameEn?.toLowerCase(), block.nameZh?.toLowerCase()].includes(phrase)),
      distance: target && color ? delta(target, color) : undefined,
    }];
  });
  const highest = matches.reduce((maximum, row) => Math.max(maximum, row.hits), 0);
  const results = (queryWords.length ? matches.filter(row => highest > 0 && row.hits === highest) : matches)
    .sort((a, b) => b.exact - a.exact || b.nameHits - a.nameHits || (a.distance ?? 0) - (b.distance ?? 0));
  const page = [];
  let usedBytes = 0;
  for (const row of results.slice(offset, offset + limit)) {
    const entry = blockForWire(row.block, use1201, row.distance);
    usedBytes += bytes.encode(JSON.stringify(entry)).length + 1;
    if (usedBytes > resultBudget) {
      if (!page.length) throw new Error("One block's catalog state values exceed the response limit.");
      break;
    }
    page.push(entry);
  }
  const unknown = queryWords.filter((_, index) => matches.every(row => !row.scores[index]));
  return { version: data.version, total: results.length, offset, nextOffset: offset + page.length < results.length ? offset + page.length : null,
    syntax: "Use minecraft:oak_stairs[facing=east,half=top]. Missing properties use catalog defaults. Writable mod rows use a verified registry or observed assets.",
    blocks: page,
    ...(highest > 0 && highest < queryWords.length || unknown.length > 0) &&
      { note: unknown.length ? "Unmatched search words: " + unknown.join(", ") + "." : "Showing the blocks that match the most words." },
  };
}

export function getAgentBlockFamily(value: unknown, catalog?: MaterialCatalog) {
  if (typeof value !== "string" || !value) throw new Error("Specify a block ID.");
  const id = materialBlockId(value);
  const entry = byName.get(id);
  if (entry) {
    const [block, form] = Object.hasOwn(data.members, id) ? data.members[id] : [id, "block"];
    const details = Object.hasOwn(data.families, block) ? data.families[block] : { forms: {}, borrowed: [], related: [] };
    return { block, form, ...details, tone: byName.get(block)?.tone ?? null, materialClass: entry.materialClass };
  }
  const local = localCatalog(catalog);
  const member = local.get(id);
  if (!member) throw new Error("Unknown block. Search materials.search for a valid ID.");
  const family = local.get(member.family!);
  const result = (block: BlockEntry, forms: Record<string, string> = {}) => ({
    block: block.id, form: member.form ?? "block", forms, borrowed: [], related: [],
    tone: block.tone ?? null, materialClass: member.materialClass ?? "modded",
  });
  if (family) {
    // Match the resource loader's ID order when callers supply a catalog directly.
    const siblings = [...local.values()].filter(block => block.writable && block.family === family.id)
      .sort((a, b) => compareWorkflowText(a.id, b.id));
    const owned = Object.fromEntries(siblings.flatMap(block => block.form && block.form !== "block" ? [[block.form, block.id]] : []));
    return result(family, owned);
  }
  const memberForm = member.form;
  if (memberForm === "block") return result(member);
  const stem = memberForm ? id.slice(0, -(memberForm.length + 1)) : id;
  const block = [stem, stem + "s", stem + "_planks"].find(candidate => local.has(candidate)) ?? id;
  const owned = Object.fromEntries(forms.flatMap(form => {
    const counterpart = [stem, stem.replace(/s$/u, "")].map(stem => stem + "_" + form).find(id => local.has(id));
    return counterpart ? [[form, counterpart]] : [];
  }));
  return result(local.get(block)!, owned);
}

type GradientStop = { block: BlockEntry; color: Color; position: number; deviation: number };
const excludedByDefault = new Set(["functional", "ore", "precious", "light-source", "chiseled", "patterned", "technical", "busy"]);
const unrestrictedEntries = new Set(["all", "survival"]);

function materialPool(pool: unknown[], catalog: MaterialCatalog | undefined) {
  const available = [...blocks, ...localCatalog(catalog).values()];
  const knownClasses = new Set(available.map(block => block.materialClass));
  const named = new Set<string>();
  const classes = new Set<string | undefined>();
  const unrestricted = !pool.length;
  for (const value of pool) {
    if (typeof value !== "string") throw new Error("Invalid gradient pool entry.");
    if (unrestrictedEntries.has(value)) {
      for (const material of knownClasses) if (material) classes.add(material);
    } else if (knownClasses.has(value)) classes.add(value);
    else named.add(gradientBlock(value, catalog).block.id);
  }
  const allowed = (block: BlockEntry, extra: (block: BlockEntry) => boolean) => named.has(block.id) ||
    block.tags.includes("full") && (unrestricted || classes.has(block.materialClass ?? "")) &&
    !block.tags.some(tag => excludedByDefault.has(tag)) && extra(block);
  return { available, allowed };
}

function gradientBlock(value: unknown, catalog?: MaterialCatalog) {
  if (typeof value !== "string") throw new Error("Use full block IDs for gradient endpoints and named pool blocks.");
  const block = findMaterialBlock(value, catalog), color = block && colorOf(block);
  if (!block || !color || (block.status !== "asset" && !block.tags.includes("full"))) {
    throw new Error(value + " needs a measured full block or an imported block with a sampled texture for a gradient.");
  }
  return { block, color, position: 0, deviation: 0 };
}

function chooseStops(from: GradientStop, to: GradientStop, pool: readonly GradientStop[], count: number, span: number) {
  // Each pass finds an increasing path through the ramp. Sampling the closest
  // contenders at each step bounds the search without rounding the colors.
  let previous = [{ stop: from, cost: 0, path: [from] }];
  for (let index = 1; index < count; index++) {
    const target = index / (count - 1);
    const estimate = (stop: GradientStop) => Math.abs(stop.position - target) * span + stop.deviation * 1.6;
    const choices = index === count - 1 ? [to] : [...pool].sort((a, b) => estimate(a) - estimate(b)).slice(0, 32);
    previous = choices.flatMap(stop => {
      let best: typeof previous[number] | undefined;
      for (const prior of previous) {
        if (prior.stop.position >= stop.position) continue;
        const uneven = Math.abs(delta(prior.stop.color, stop.color) - span / (count - 1));
        const change = prior.stop.block.materialClass === stop.block.materialClass ? 0 : 0.013;
        const cost = prior.cost + estimate(stop) + uneven * 0.65 + change;
        if (!best || cost < best.cost) best = { stop, cost, path: [...prior.path, stop] };
      }
      return best ? [best] : [];
    });
    if (!previous.length) return;
  }
  return previous[0]?.path;
}

export function getAgentBlockGradient(args: Record<string, unknown>, catalog?: MaterialCatalog) {
  const from = gradientBlock(args.from, catalog), to = { ...gradientBlock(args.to, catalog), position: 1 };
  const requestedPool = args.pool ?? [];
  const span = delta(from.color, to.color);
  const steps = args.steps ?? Math.max(2, Math.min(12, Math.round(span / 0.04) + 1));
  if (!integerInRange(steps, 2, 16) ||
      !Array.isArray(requestedPool) || requestedPool.length > 256) throw new Error("Invalid gradient steps or pool.");
  const { available, allowed } = materialPool(requestedPool, catalog);
  const stable = (block: BlockEntry) => !/^(?:(?:red_)?sand|gravel)$|_concrete_powder$/u.test(block.id);
  const endpoints = new Set([from.block.id, to.block.id]);
  const direction = from.color.map((value, index) => to.color[index] - value) as unknown as Color;
  const endpointChroma = Math.max(Math.hypot(...from.color.slice(1)), Math.hypot(...to.color.slice(1)));
  const corridor = Math.min(0.14, 0.028 + endpointChroma, Math.max(0.04, span * 0.23));
  const onPath = span < 1e-6 ? [] : available.flatMap((block): GradientStop[] => {
    if (endpoints.has(block.id) || !allowed(block, stable)) return [];
    const color = colorOf(block);
    if (!color) return [];
    const position = (color[0] - from.color[0]) * direction[0] + (color[1] - from.color[1]) * direction[1] +
      (color[2] - from.color[2]) * direction[2];
    const fraction = position / (span * span);
    if (fraction <= 0.02 || fraction >= 0.98) return [];
    const closest = from.color.map((value, index) => value + direction[index] * fraction) as unknown as Color;
    const deviation = delta(color, closest);
    return deviation <= corridor ? [{ block, color, position: fraction, deviation }] : [];
  });
  let route: GradientStop[] | undefined;
  if (span < 1e-6) route = [from];
  for (let count = Math.min(steps, onPath.length + 2); !route && count >= 2; count--) {
    route = chooseStops(from, to, onPath, count, span);
  }
  const ramp = route ?? [from, to];
  return { from: from.block.id, to: to.block.id, blocks: ramp.map(stop => stop.block.id), colors: ramp.map(stop => stop.block.tone),
    ...(ramp.length < steps && { note: `Found ${ramp.length} of ${steps} distinct steps within the color corridor.` }),
    usage: "Use the returned block IDs in order for height bands, or pass them as replacements to voxel.replaceWhere.",
  };
}
