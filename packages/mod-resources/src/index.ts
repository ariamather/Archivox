import { isWorkflowObject as isRecord } from "../../core/src/workflowGeometry.ts";
import { validResourcePath } from "./resource-values.ts";
import { openResourceArchive } from "./archive.ts";
import { readBlockState, unavailableBlockState, type BlockStateResource } from "./blockstates.ts";
import { isBlockModelEntry, readBlockPreview, type BlockModelCache, type BlockPreviewResource } from "./models.ts";
import { enrichVerifiedCreateResources, verifyCreateArchive, type AgentBlockResource } from "./create-registry.ts";
import { assetAgentResolver, blockTranslation } from "./asset-agent-resource.ts";
import { byteRuntimeStates } from "./template-profiles.ts";

export { maxArchiveBytes } from "./archive.ts";
export {
  formatBlockState, initialBlockProperties, parseBlockState, updateBlockProperty,
  type BlockStateProperties, type BlockStateResource,
} from "./blockstates.ts";
export type { BlockPreviewResource } from "./models.ts";

export type { AgentBlockResource } from "./create-registry.ts";
export type BlockResource = { id: string; name: string; states?: BlockStateResource; preview?: BlockPreviewResource; agent?: AgentBlockResource };

const blockPath = /^assets\/([a-z0-9_.-]+)\/blockstates\/([a-z0-9_./-]+)\.json$/;
const languagePath = /^assets\/([a-z0-9_.-]+)\/lang\/(zh_cn|en_us)\.json$/;
const maxStateBytes = 512 * 1024;
const maxLanguageBytes = 16 * 1024 * 1024;
const maxPreviewEntryBytes = 2 * 1024 * 1024;
const maxCatalogStates = 16_384;
const stateParserVersion = 1;
const decoder = new TextDecoder("utf-8", { fatal: true });

function readJson(bytes: Uint8Array): unknown {
  return JSON.parse(decoder.decode(bytes));
}

function identifyBlock(path: string): string | undefined {
  const match = blockPath.exec(path);
  if (match && path.length <= 512 && validResourcePath(match[2])) {
    return match[1] + ":" + match[2];
  }
}

export type ResourceLayer = {
  blocks: Map<string, { states: BlockStateResource; blockstate?: unknown; stateParserVersion?: number }>;
  entries: Record<string, Uint8Array>;
  translations: { en_us: Map<string, string>; zh_cn: Map<string, string> };
  registry?: Map<string, AgentBlockResource>;
};

/** Retain resource paths so models, their parents and textures can come from different archives. */
function extractResourceLayer(archive: Uint8Array, allowEmpty: boolean = false) {
  const zip = openResourceArchive(archive);
  const blocks: ResourceLayer["blocks"] = new Map();
  const previewEntries: Record<string, Uint8Array> = Object.create(null);
  const translations = { en_us: new Map<string, string>(), zh_cn: new Map<string, string>() };
  let stateBudget = 32 * 1024 * 1024;
  let languageBudget = maxLanguageBytes;
  let previewBudget = 24 * 1024 * 1024;
  let foundPreviewPath = false;

  for (const entry of zip.entries()) {
    const { path } = entry;
    const cost = Math.max(entry.size, entry.packed);
    const id = identifyBlock(path);
    if (id) {
      if (blocks.has(id)) continue;
      if (blocks.size >= maxCatalogStates) throw new Error("模组中的方块状态资源过多。");
      if (cost > maxStateBytes || cost > stateBudget) {
        blocks.set(id, { states: unavailableBlockState(path, "resource-limit") });
        continue;
      }
      stateBudget -= cost;
      const bytes = zip.extract(entry);
      if (!bytes) {
        blocks.set(id, { states: unavailableBlockState(path, "unreadable-entry") });
        continue;
      }
      let blockstate: unknown;
      try {
        blockstate = readJson(bytes);
      } catch {
        blocks.set(id, { states: unavailableBlockState(path, "invalid-json") });
        continue;
      }
      blocks.set(id, { states: readBlockState(path, blockstate), blockstate, stateParserVersion });
      continue;
    }

    const language = languagePath.exec(path)?.[2] as keyof typeof translations | undefined;
    if (language) {
      if (cost > languageBudget) continue;
      languageBudget -= cost;
      const bytes = zip.extract(entry);
      if (!bytes) continue;
      try {
        const labels = readJson(bytes);
        if (isRecord(labels)) {
          for (const [key, value] of Object.entries(labels)) {
            if (key.startsWith("block.") && typeof value === "string") translations[language].set(key, value);
          }
        }
      } catch {
        // Fall back to another locale or the resource ID.
      }
    } else if (isBlockModelEntry(path)) {
      foundPreviewPath = true;
      if (cost > maxPreviewEntryBytes || cost > previewBudget || Object.hasOwn(previewEntries, path)) continue;
      previewBudget -= cost;
      const bytes = zip.extract(entry);
      if (bytes) previewEntries[path] = bytes;
    }
  }

  if ((!allowEmpty || foundPreviewPath) && !blocks.size && !Object.keys(previewEntries).length) {
    throw new Error("文件中没有找到 Minecraft 方块状态资源、方块模型或贴图。");
  }
  return { blocks, translations, entries: previewEntries } satisfies ResourceLayer;
}

export function resolveResourceLayers(layers: readonly ResourceLayer[]): BlockResource[] {
  const blocks: ResourceLayer["blocks"] = new Map();
  const entries: ResourceLayer["entries"] = Object.create(null);
  const translations: ResourceLayer["translations"] = { en_us: new Map(), zh_cn: new Map() };
  const registry = new Map<string, AgentBlockResource>();
  for (const layer of layers) {
    for (const [id, definition] of layer.blocks) blocks.set(id, definition);
    Object.assign(entries, layer.entries);
    for (const locale of ["en_us", "zh_cn"] as const) {
      for (const [key, value] of layer.translations[locale]) translations[locale].set(key, value);
    }
    for (const [id, agent] of layer.registry ?? []) registry.set(id, agent.status === "registry" ? agent : { ...agent, status: "registry" });
  }

  const cache: BlockModelCache = new Map();
  const resolveAgent = assetAgentResolver(blocks);
  const resources: BlockResource[] = [...blocks.keys()].sort().map((id) => {
    const saved = blocks.get(id)!;
    const { blockstate } = saved;
    const states = blockstate === undefined || saved.stateParserVersion === stateParserVersion
      ? saved.states : readBlockState(saved.states.path, blockstate);
    const names = blockTranslation(id, translations);
    const name = names.nameZh ?? names.nameEn ?? id;
    // A partial multipart has already discarded unusable parts. Preview the recognized subset.
    const previewStates = states.source === "multipart" && states.status === "partial" && states.issue === "invalid-entries"
      ? { ...states, status: "parsed" as const } : states;
    const preview = blockstate === undefined ? undefined : readBlockPreview(blockstate, entries, cache, previewStates);
    const block = { id, name, states, ...(preview && { preview }) };
    let agent = registry.get(id) ?? resolveAgent(block, names, blockstate);
    if (id === "copycats:copycat_byte" && agent?.status === "asset" && !Object.keys(agent.states).length) {
      agent = { ...agent, states: byteRuntimeStates,
        defaults: Object.fromEntries(Object.keys(byteRuntimeStates).map(key => [key, "false"])) };
    }
    return { ...block, ...(agent && { agent }),
      ...(preview && agent?.status === "asset" && { preview: { ...preview, defaults: agent.defaults } }) };
  });
  return resources;
}

export function readBlockResources(archive: Uint8Array): BlockResource[] {
  return resolveResourceLayers([extractResourceLayer(archive)]);
}

export async function readResourceLayer(archive: Uint8Array, { allowEmpty = false } = {}): Promise<ResourceLayer> {
  const layer: ResourceLayer = extractResourceLayer(archive, allowEmpty);
  if (await verifyCreateArchive(archive)) {
    const rows = [...layer.blocks.keys()].map(id => ({ id, name: id }));
    const verified = await enrichVerifiedCreateResources(rows, layer.translations);
    layer.registry = new Map(verified.flatMap(block => block.agent ? [[block.id, block.agent] as const] : []));
  }
  return layer;
}

export async function readVerifiedBlockResources(archive: Uint8Array) {
  return resolveResourceLayers([await readResourceLayer(archive)]);
}
