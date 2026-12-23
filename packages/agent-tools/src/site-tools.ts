import { SCENE_PAGE_SIZE, scenePageCoords, scenePageKey } from "@voxel/core/renderProtocol";
import type { SceneBlock } from "../../core/src/index.ts";
import { AIR } from "../../core/src/sceneValues.ts";
import { bindLink, checkBox, envelope, portContract, proposeLayout, sceneTree, siteQuery, SiteView, sub,
  type Box, type PortDecl, type SiteFrame, type SiteManifest, type SiteReadView, type TreeCache } from "../../masterplan/src/index.ts";
import { flatTerrainSource, resolveTerrain } from "@voxel/masterplan/terrain";
import { flatSource } from "@voxel/world-save/flatSource";
import { editError } from "./edit-transaction.ts";

const readBudget = 44 * 1024;
const sampleBudget = 512 * 1024 - 1024;
const pageBudget = 512;
const encoder = new TextEncoder();
const withinBudget = (value: unknown, budget: number) => encoder.encode(JSON.stringify(value)).length <= budget;

export function siteRevision(frame: SiteFrame) {
  return { siteRev: frame.siteRev, units: Object.fromEntries(Object.entries(frame.heads).map(([id, unit]) => [id, unit.revision])) };
}

export function exactSiteView(frame: SiteFrame) {
  const source = flatSource(frame.plan);
  if (frame.plan.terrain.base.kind === "heightfield" || frame.plan.terrain.ops.length) {
    const terrain = resolveTerrain(frame.plan, frame, flatTerrainSource(source));
    return new SiteView(frame, terrain.cellAt, terrain.permits);
  }
  const { column, minY } = source;
  return new SiteView(frame, ([, y]) => column[y - minY] ?? AIR);
}

export function siteReads(frame: SiteFrame, cache: TreeCache) {
  const query = siteQuery(frame, cache, exactSiteView(frame));
  return {
    tree: query.tree,
    sample(args: Parameters<typeof query.sample>[0]) {
      const result = query.sample(args);
      if (!withinBudget(result, sampleBudget)) throw editError("tool_capacity", "Choose smaller bounds for this Site sample.");
      return result;
    },
    inspect({ id }: { id: string }) {
      const result = query.inspect({ id });
      if (id !== frame.plan.id) return result;
      const full = { ...result, plan: frame.plan };
      return withinBudget(full, readBudget) ? full : { ...result, truncated: true };
    },
  };
}

export type AgentSitePlan = Omit<SiteManifest, "ports"> & { ports: (Omit<PortDecl, "contract"> & { contract?: string })[] };

export function prepareSiteProposal(frame: SiteFrame, input: AgentSitePlan, siteRev: number) {
  if (siteRev !== frame.siteRev) {
    throw editError("stale_site", "Read the current Site layout before proposing changes.");
  }
  const plan: SiteManifest = { ...input, ports: input.ports.map(port => ({ ...port, contract: portContract(port) })) };
  const existing = new Set(frame.plan.links.map(({ id }) => id));
  const links = plan.links.map(link => link.via && !link.bound && !existing.has(link.id) ? bindLink(plan, link) : link);
  return proposeLayout(frame, { ...plan, links });
}

export function siteRenderBounds(frame: SiteFrame, cache: TreeCache, target: Box | string): Box {
  if (typeof target !== "string") return target;
  if (target === frame.plan.id) {
    const boxes = [...frame.plan.units, ...frame.plan.instances].flatMap(entry => entry.territory);
    if (boxes.length) return envelope(boxes);
  }
  const node = sceneTree(frame, cache).nodes.find(({ id }) => id === target);
  if (node?.box) return node.box;
  throw new Error("Render requires a node with bounds or an explicit world box.");
}

/** Assemble a local, exact crop. An unloaded page and a known empty page are different. */
export function exactSiteCrop(view: SiteReadView, bounds: Box, signal?: AbortSignal) {
  checkBox(bounds);
  const { min, max } = bounds;
  const first = scenePageCoords(...min), last = scenePageCoords(...max);
  const pageCount = (last.px - first.px + 1) * (last.py - first.py + 1) * (last.pz - first.pz + 1);
  if (pageCount > pageBudget) {
    throw editError("tool_capacity", `Site render exceeds the exact page budget (actual=${pageCount}, limit=${pageBudget}, pageSize=${SCENE_PAGE_SIZE}). ` +
      `Start with a 128×128×128 crop or smaller. Align each minimum coordinate to a multiple of ${SCENE_PAGE_SIZE} and use inclusive max = min + 127 for a 128³ crop.`);
  }
  const [width, height, length] = sub(max, min).map(difference => difference + 1);
  const blocks: SceneBlock[] = [];
  for (let py = first.py; py <= last.py; py++) for (let pz = first.pz; pz <= last.pz; pz++) for (let px = first.px; px <= last.px; px++) {
    signal?.throwIfAborted();
    const key = scenePageKey({ px, py, pz });
    const result = view.page(key);
    if (result === "unknown") throw editError("site_page_unknown", `Exact Site page ${key} is unavailable.`);
    if (result !== "empty") appendCropPage(blocks, result.page, bounds);
  }
  return { blocks, size: { width, height, length }, origin: min };
}

function appendCropPage(blocks: SceneBlock[], page: Exclude<ReturnType<SiteReadView["page"]>, string>["page"], { min, max }: Box) {
  for (let index = 0; index < 4096; index++) {
    if (!page.stateIdAt(index)) continue;
    const block = page.blockAt(index)!;
    const { x, y, z } = block;
    if (x >= min[0] && x <= max[0] && y >= min[1] && y <= max[1] && z >= min[2] && z <= max[2]) {
      blocks.push({ ...block, x: x - min[0], y: y - min[1], z: z - min[2] });
    }
  }
}
