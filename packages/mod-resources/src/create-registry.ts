import type { BlockResource } from "./index.ts";
import type { BlockRotationCatalogEntry } from "./state-rotation.ts";

export const createJarBytes = 19_170_905;
export const createJarSha256 = "6fbb910c367dbce8e4fc7e5bf64b6edd4de980906ed00af8e47e4af843c0d9b0";

type Lookup = Record<string, { states: Record<string, string[]>; defaults: Record<string, string> }>;
type Appearance = { tone?: string; topTone?: string; full?: boolean };

export type AgentBlockResource = Pick<BlockRotationCatalogEntry, "status" | "rotationCycles"> & {
  states: Record<string, string[]>;
  defaults?: Record<string, string>;
  nameEn?: string;
  nameZh?: string;
  tone?: string;
  topTone?: string;
  materialClass?: string;
  tags?: string[];
  family?: string;
  form?: string;
  category?: string;
  writable?: true;
};

export async function verifyCreateArchive(bytes: Uint8Array) {
  if (bytes.length !== createJarBytes || !globalThis.crypto?.subtle) return false;
  const payload = bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer : Uint8Array.from(bytes).buffer;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", payload));
  return [...hash].map(byte => byte.toString(16).padStart(2, "0")).join("") === createJarSha256;
}

const forms = ["stairs", "slab", "wall"];
function familyFor(id: string, registry: Lookup) {
  const form = forms.find(kind => id.endsWith("_" + kind));
  const stem = form ? id.slice(0, -form.length - 1) : id;
  const family = [stem, stem + "s"].find(candidate => Object.hasOwn(registry, candidate));
  if (!family || !forms.some(kind => [family, family.replace(/s$/u, "")].some(base => Object.hasOwn(registry, base + "_" + kind)))) return;
  return { family, form: form ?? "block" };
}

const stoneNames = /^(?:cut_|polished_cut_|small_|layered_)?(?:andesite|diorite|granite|limestone|scoria|scorchia|asurine|crimsite|ochrum|veridium|tuff|deepslate|calcite|dripstone)(?:_bricks?)?(?:_(?:pillar|stairs|slab|wall))?$/u;

export async function enrichVerifiedCreateResources(blocks: BlockResource[], labels: {
  en_us: ReadonlyMap<string, string>; zh_cn: ReadonlyMap<string, string>;
}) {
  const { rows, colors } = await import("./create-registry-data.ts");
  const registry = rows as Lookup;
  const appearances = colors as Record<string, Appearance>;
  return blocks.map(block => {
    if (!Object.hasOwn(registry, block.id)) return block;
    const verified = registry[block.id]!;
    const translation = "block." + block.id.replace(":", ".").replaceAll("/", ".");
    const nameEn = labels.en_us.get(translation);
    const nameZh = labels.zh_cn.get(translation);
    const preview = appearances[block.id];
    const member = familyFor(block.id, registry);
    const kind = block.id.slice("create:".length);
    const materialClass = stoneNames.test(kind) ? "stone" : kind === "shaft" ? "metal" : undefined;
    const tags = [...(materialClass ? [materialClass] : []), ...(preview?.full ? ["full"] : []),
      ...(kind === "shaft" ? ["functional", "technical"] : [])];
    const agent: AgentBlockResource = { ...verified, status: "registry", nameEn, nameZh, tone: preview?.tone, topTone: preview?.topTone,
      materialClass, tags, ...member };
    return { ...block, agent };
  });
}
