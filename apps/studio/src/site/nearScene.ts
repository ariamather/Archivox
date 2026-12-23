import { ScenePageRoot } from "../../../../packages/core/src/scenePageRoot.ts";
import { scenePageCoords, scenePageKey, type ScenePageKey } from "../../../../packages/core/src/renderProtocol.ts";
import { SiteView, add, binding, contains, envelope, overlaps, solid, source, sub, world,
  type Box, type SiteFrame, type XYZ } from "../../../../packages/masterplan/src/index.ts";
import { SITE_EXACT_CELL_LIMIT, siteExactBudget } from "./lodPolicy.ts";

const padding: XYZ = [384, 384, 384];

function localClip(bounds: Box, origin: XYZ) {
  const [minX,minY,minZ] = sub(bounds.min,origin);
  const [maxX,maxY,maxZ] = sub(bounds.max,origin);
  return { minX,minY,minZ,maxX,maxY,maxZ };
}

export function nearScene(frame: SiteFrame, center?: string, haloOnly = false, exactBudget?: number) {
  const budget = siteExactBudget(exactBudget);
  const view = new SiteView(frame);
  const anchor = view.entries.find(u => u.id === center) ?? view.entries[0];
  const halo = haloOnly && anchor ? binding(frame, anchor.id).halo : undefined;
  const focus = anchor && envelope(anchor.territory);
  const window = halo ? envelope(halo) : focus && { min: sub(focus.min, padding), max: add(focus.max, padding) };
  const entries = view.entries.filter(entry => (!halo || entry !== anchor) &&
    entry.territory.some(box => !window || overlaps(box, window)));
  if (anchor && !halo) entries.sort((a,b) => Number(b === anchor) - Number(a === anchor));
  const bounds: Box = entries.length ? envelope(entries.flatMap(e => e.territory)) : focus ?? { min: [0,0,0], max: [15,15,15] };
  if (window) for (let i = 0; i < 3; i++) {
    bounds.min[i] = Math.max(bounds.min[i], window.min[i]);
    bounds.max[i] = Math.min(bounds.max[i], window.max[i]);
  }
  // Rebase in JS (float64) before either E32 vertices or the camera enter the GPU.
  const origin = halo ? anchor.origin : bounds.min.map(n => Math.floor(n / 16) * 16) as XYZ;
  const [width, height, length] = add(sub(bounds.max, origin), [1,1,1]);
  const owners = new Map<ScenePageKey, Set<string>>();
  const included = new Set<string>();
  let count = 0, clipped = false;
  const token = { projectId: frame.plan.id, confirmedGeneration: frame.siteRev, confirmedRevision: frame.siteRev,
    draftRevision: frame.siteRev, blockRevision: frame.siteRev, cursor: 0 };
  const root = ScenePageRoot.from({ forEachBlock(visit) {
    for (const entry of entries) {
      const asset = source(entry, frame);
      if (!asset) throw new Error("缺少精确页 " + entry.name);
      if (count >= budget && !halo) { clipped = true; break; }
      const clip = "content" in entry ? undefined : localClip(bounds,entry.origin);
      const limited = !halo && count + asset.root.blockCount > budget;
      const admitted = new Map<ScenePageKey,boolean>();
      let remaining = budget - count;
      included.add(entry.id);
      asset.root.forEachBlock(block => {
        const p = world(entry, [block.x,block.y,block.z]);
        if (!contains(bounds,p) || (halo && !halo.some(box => contains(box,p)))) return;
        const cell = view.edit(p,[entry]);
        if (cell === "unknown") throw new Error("缺少精确页 " + entry.name);
        if (!cell || !solid(cell.state)) return;
        if (limited) {
          const key = scenePageKey(scenePageCoords(block.x,block.y,block.z));
          if (!admitted.has(key)) {
            const cost = asset.root.page(key)!.nonEmptyCount;
            admitted.set(key,cost <= remaining);
            if (cost <= remaining) remaining -= cost;
            else clipped = true;
          }
          if (!admitted.get(key)) return;
        }
        if (++count > budget) throw new RangeError("只读光晕超出近场预算。");
        const [x,y,z] = sub(p, origin);
        const key = scenePageKey(scenePageCoords(x,y,z));
        let ids = owners.get(key);
        if (!ids) owners.set(key, ids = new Set());
        ids.add(entry.id);
        visit({ x, y, z, state: cell.state, entity: cell.entity });
      }, clip);
    }
  } }, token);
  const pages = new Map([...owners].map(([page, ids]) => [page, JSON.stringify([...ids].sort())]));
  return { root, origin, size: { width, height, length }, pages, included,
    clipped: clipped || !halo && entries.length < view.entries.length };
}

export function withHalo(root: ScenePageRoot, halo: ScenePageRoot) {
  if (root.blockCount + halo.blockCount > SITE_EXACT_CELL_LIMIT) return;
  return root.withChanges(halo.blockValues(), root.token);
}
