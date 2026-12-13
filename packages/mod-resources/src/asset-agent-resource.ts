import type { BlockResource, ResourceLayer } from "./index.ts";
import { formatBlockState } from "./blockstates.ts";
import type { AgentBlockResource } from "./create-registry.ts";
import { blockPreviewGeometry, blockPreviewParticles } from "./models.ts";
import { textureSampler, type ToneSample } from "./png-tones.ts";
import { readAssetState } from "./resource-defaults.ts";
import { inferMultipartRotationCycles } from "./multipart-rotation.ts";

const structuralForms = ["fence_gate", "trapdoor", "stairs", "slab", "wall", "fence", "door", "palisade", "pillar", "beam", "support", "lattice"];
const detailForms = ["flower_box", "pressure_plate", "service_bell", "connector", "chandelier", "brazier", "bonfire", "lantern", "lamp",
  "drawer", "shutter", "curtain", "chair", "bench", "stool", "sofa", "seat", "table", "shelf", "bed", "button", "panel", "chain"];
const forms = [...structuralForms, ...detailForms];
const shapes = ["stairs", "slab", "wall", "fence"];
const colorWords = /^(?:(light|dark)_)?(white|gr[ae]y|black|beige|brown|red|orange|yellow|green|cyan|blue|purple|pink)(?:_|$)/u;
const materialWords = new Map([
  ["wood", /\b(?:wood|log|planks?|oak|spruce|birch|acacia|jungle|mangrove|cherry|bamboo|warped|crimson|mahogany|willow|walnut|pine|maple|cedar|teak|ebony|rubberwood)\b/u],
  ["stone", /\b(?:stone|cobblestone|limestone|slate|deepslate|tuff|andesite|diorite|granite|sandstone|basalt|obsidian|marble|calcite|quartz|brick|bricks)\b/u],
  ["metal", /\b(?:metal|iron|steel|copper|bronze|brass|gold|aluminum|silver|zinc|tin)\b/u],
  ["glass", /\bglass\b/u], ["fabric", /\b(?:wool|carpet|cotton|silk|fabric|curtain)\b/u],
  ["earth", /\b(?:dirt|soil|mud|sand|gravel|clay|earth)\b/u],
  ["concrete", /\bconcrete\b/u], ["terracotta", /\bterracotta\b/u],
]);

// Empty requirements mean the property must exist, regardless of its domain.
const formDomains = new Map<string, Record<string, string[]>>([
  ["slab", { type: ["double", "top", "bottom"] }],
  ["stairs", { facing: [], half: ["top"], shape: ["straight", "outer_left"] }],
  ["door", { hinge: ["left", "right"], half: ["upper"], open: [] }],
  ["fence_gate", { facing: [], open: [], in_wall: [] }],
]);
const formCategories = new Map<string | undefined, string>([
  ...shapes.map(form => [form, form] as const),
  ...detailForms.map(form => [form, "detail"] as const),
  ["palisade", "fence"],
]);
const materialCategories = new Map<string | undefined, string>([
  ["earth", "terrain"], ["stone", "stone"], ["wood", "wood"], ["glass", "glass"],
]);
const formTags = new Map<string | undefined, string>([
  ...["chandelier", "brazier", "bonfire", "lantern", "lamp"].map(form => [form, "light-source"] as const),
  ...["service_bell", "drawer", "shutter", "button", "door", "trapdoor", "pressure_plate", "fence_gate"]
    .map(form => [form, "functional"] as const),
  ["connector", "technical"],
]);

function formFromProperties(states: Record<string, string[]>) {
  for (const [form, required] of formDomains) {
    if (Object.entries(required).every(([key, values]) => {
      const domain = states[key];
      return domain && values.every(value => domain.includes(value));
    })) return form;
  }
}

function metadata(id: string, nameEn: string | undefined, peers: ReadonlyMap<string, unknown>, states: Record<string, string[]>) {
  const path = id.split(":")[1];
  const kind = path.split("/").at(-1)!;
  const form = forms.find(value => kind === value || kind.endsWith("_" + value)) ?? formFromProperties(states);
  const words = (kind + " " + (nameEn ?? "").toLowerCase()).replaceAll("_", " ");
  const materialClass = [...materialWords].find(([, pattern]) => pattern.test(words))?.[0];
  const category = formCategories.get(form) ?? materialCategories.get(materialClass) ?? "detail";
  const tags = materialClass ? [materialClass] : [];
  if (form) tags.push(form);
  const color = colorWords.exec(kind);
  if (color) tags.push(...[color[1], color[2].replace("grey", "gray")].filter(Boolean));
  const tag = formTags.get(form);
  if (tag) tags.push(tag);

  // Require a matching block and shape within the same asset namespace.
  const stem = form && shapes.includes(form) && id.endsWith("_" + form) ? id.slice(0, -form.length - 1) : id;
  const base = [stem, stem + "s"].find(candidate => peers.has(candidate));
  const family = base && shapes.some(shape => [base, base.replace(/s$/u, "")].some(prefix => peers.has(prefix + "_" + shape))) ? base : undefined;
  return { category, materialClass, tags, ...(form || family ? { form: form ?? "block" } : {}), ...(family && { family }) };
}

function accumulate(sum: ToneSample, sample: ToneSample, area: number) {
  sum.red += sample.red * area;
  sum.green += sample.green * area;
  sum.blue += sample.blue * area;
  sum.alpha += sample.alpha * area;
}

function hex({ red, green, blue, alpha }: ToneSample) {
  if (alpha) return "#" + [red, green, blue].map(value => Math.round(value / alpha).toString(16).padStart(2, "0")).join("");
}

function appearance(block: BlockResource, state: string, sample: ReturnType<typeof textureSampler>) {
  const geometry = blockPreviewGeometry(block.preview, state);
  const side = { red: 0, green: 0, blue: 0, alpha: 0 };
  const top = { ...side }, bottom = { ...side };
  const boxes = geometry?.boxes ?? [];
  const first = boxes[0];
  let full = boxes.length === 1 && !first.complex && !geometry?.cutout &&
    first.min.every(value => value === 0) && first.max.every(value => value === 1);
  let transparent = false;
  for (const box of boxes) for (const face of box.faces) {
    if (!face?.texture) { full = false; continue; }
    const [a, b, , d] = face.vertices;
    const u = b.map((value, axis) => value - a[axis]), v = d.map((value, axis) => value - a[axis]);
    const area = Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]);
    const corners = face.vertices.map(face.uv);
    const us = corners.map(([u]) => u), vs = corners.map(([, v]) => v);
    const bounds = [Math.min(...us), Math.min(...vs), Math.max(...us), Math.max(...vs)] as const;
    const measure = area > 0 && bounds.every(Number.isFinite) ? sample(face.texture, bounds) : undefined;
    if (!measure || measure.alpha < 1) full = false;
    if (!measure) continue;
    if (measure.alpha < 1) transparent = true;
    accumulate(face.direction === 2 ? top : face.direction === 3 ? bottom : side, measure, area);
  }
  const up = hex(top);
  let tone = hex(side) ?? up ?? hex(bottom);
  if (!tone) {
    const particle = { red: 0, green: 0, blue: 0, alpha: 0 };
    for (const texture of new Set(blockPreviewParticles(block.preview, state))) {
      const measurement = sample(texture, [0, 0, 1, 1]);
      if (measurement) accumulate(particle, measurement, 1);
    }
    tone = hex(particle);
  }
  return { tone, topTone: up ?? tone, full, transparent };
}

export function blockTranslation(id: string, translations: ResourceLayer["translations"]) {
  const key = "block." + id.replace(":", ".").replaceAll("/", ".");
  return { nameEn: translations.en_us.get(key), nameZh: translations.zh_cn.get(key) };
}

export function assetAgentResolver(peers: ReadonlyMap<string, unknown>) {
  const sample = textureSampler();
  return (block: BlockResource, names: { nameEn?: string; nameZh?: string } = {}, blockstate?: unknown): AgentBlockResource | undefined => {
    if (!block.states || block.id.startsWith("minecraft:")) return;
    const state = readAssetState(block.id, block.states);
    if (!state) return;
    const rotationCycles = inferMultipartRotationCycles(blockstate, state.states, block.states);
    const { nameEn, nameZh } = names;
    const labels = { ...(nameEn && { nameEn: nameEn.slice(0, 256) }), ...(nameZh && { nameZh: nameZh.slice(0, 256) }) };
    const derived = metadata(block.id, labels.nameEn, peers, state.states);
    const measured = appearance(block, formatBlockState(block.id, state.defaults), sample);
    if (measured?.full) derived.tags.push("full");
    if (measured?.transparent) derived.tags.push("transparent");
    return { status: "asset", writable: true, ...state, ...labels, ...derived, ...(rotationCycles.length > 0 && { rotationCycles }),
      ...(measured?.tone && { tone: measured.tone }), ...(measured?.topTone && { topTone: measured.topTone }) };
  };
}
