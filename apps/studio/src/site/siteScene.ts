import { ScenePageRoot, type PageReplacement } from "../../../../packages/core/src/scenePageRoot.ts";
import { ScenePage } from "../../../../packages/core/src/scenePage.ts";
import { scenePageCoords, scenePageCoordsFromKey, scenePageKey, type ReadonlyScenePage,
  type ScenePageKey, type ScenePageCoords } from "@voxel/core/renderProtocol";
import { add, buildLodTile, digest, envelope, mappedBox, SiteView,
  solid, source, sub, visibleLod, type Box, type LodLevel, type LodSource, type LodTile,
  type Placement, type SiteFrame, type XYZ } from "../../../../packages/masterplan/src/index.ts";
import { flatTerrainSource, resolveTerrain } from "@voxel/masterplan/terrain";
import { flatSource } from "@voxel/world-save/flatSource";
import { perf } from "../perf.ts";
import { resolveVoxelShape } from "../voxelFaces.ts";
import { SITE_EXACT_CELL_LIMIT, siteExactBudget, siteExactRadius, siteLodLevel } from "./lodPolicy.ts";

export function siteTerrain(frame: SiteFrame) {
  return resolveTerrain(frame.plan, frame, flatTerrainSource(flatSource(frame.plan)));
}

const extent = (p: ScenePageCoords): XYZ => [16*p.px,16*p.py,16*p.pz];
type Page = { coords: ScenePageCoords; entries: Set<Placement>; terrain: boolean; hash?: string };

function indexPages(frame: SiteFrame, terrain: ReturnType<typeof siteTerrain>, origin: XYZ) {
  const pages = new Map<ScenePageKey,Page>();
  function include(box: Box, entry?: Placement) {
    const a = scenePageCoords(...sub(box.min,origin)), b = scenePageCoords(...sub(box.max,origin));
    for (let py=a.py; py<=b.py; py++) for (let pz=a.pz; pz<=b.pz; pz++) for (let px=a.px; px<=b.px; px++) {
      const coords = { px,py,pz }, key = scenePageKey(coords);
      let page = pages.get(key);
      if (!page) pages.set(key,page = { coords,entries:new Set(),terrain:false });
      if (entry) {
        page.entries.add(entry);
        // A tunnel can sit below the relief band. Its KEEP cells still sample the source column.
        const [x,,z] = add(extent(coords),origin);
        page.terrain ||= terrain.regions.some(r => x <= r.maxX && x+15 >= r.minX && z <= r.maxZ && z+15 >= r.minZ);
      } else page.terrain = true;
    }
  }
  for (const entry of [...frame.plan.units,...frame.plan.instances]) {
    const asset = source(entry,frame);
    for (const key of asset.root.pageKeys()) {
      const min = extent(scenePageCoordsFromKey(key));
      include(mappedBox(entry,{ min,max:add(min,[15,15,15]) }), entry);
    }
    if (entry.air === "clear" && terrain.regions.length) for (const box of entry.territory) include(box,entry);
  }
  // Only index the vertical band occupied by the relief, down to the lowest adjoining surface.
  for (const { minX,minZ,maxX,maxZ } of terrain.regions) {
    for (let x=minX; x<=maxX; x+=16) for (let z=minZ; z<=maxZ; z+=16) {
      const endX = Math.min(x+15,maxX), endZ = Math.min(z+15,maxZ);
      let low = Infinity, high = -Infinity;
      for (let i=x-1; i<=endX+1; i++) for (let j=z-1; j<=endZ+1; j++) {
        const column = terrain.column(i,j);
        low = Math.min(low,column.min);
        high = Math.max(high,column.surfaceY);
      }
      include({ min:[x,low,z], max:[endX,high,endZ] });
    }
  }
  return pages;
}

/** A projection owns a single immutable pin. LOD inputs never enter the exact query root. */
export function siteScene(frame: SiteFrame, selected?: string) {
  const terrain = siteTerrain(frame), view = new SiteView(frame);
  const boxes = view.entries.flatMap(u => u.territory);
  for (const r of terrain.regions) boxes.push({ min:[r.minX,terrain.minY,r.minZ],max:[r.maxX,terrain.maxYExclusive-1,r.maxZ] });
  const bounds = envelope(boxes), anchor = view.entries.find(u => u.id === selected);
  const focus = anchor ? envelope(anchor.territory) : bounds;
  const origin = extent(scenePageCoords(...bounds.min));
  const center = sub(focus.min.map((v,i) => (v+focus.max[i]+1)/2) as XYZ,origin);
  const [width,height,length] = add(sub(bounds.max,origin),[1,1,1]);
  const index = indexPages(frame,terrain,origin);
  perf?.mark("sitePageIndex", { pages: index.size });
  const token = { projectId:frame.plan.id,confirmedGeneration:frame.siteRev,confirmedRevision:frame.siteRev,
    draftRevision:frame.siteRev,blockRevision:frame.siteRev,cursor:0 };
  const materials = new Map<string,string>();
  const hashes = new Map(view.entries.map(entry => [entry,digest([entry,"content" in entry ?
    entry.content.snapshot : frame.heads[entry.id].project.manifest.currentRoot.hash])]));

  function compose({coords,entries,terrain:ground}: Page): ReadonlyScenePage | undefined {
    const min = add(extent(coords),origin), candidates = [...entries], entry = candidates[0];
    // Aligned, untranslated contents can be sampled directly, including repeated frozen instances.
    if (!ground && candidates.length === 1 && !frame.plan.keepouts.length && !("rotation" in entry && entry.rotation)) {
      const offset = sub(min,entry.origin);
      const local = "content" in entry ? add(offset,entry.content.pivot) : offset;
      if (local.every(v => v%16 === 0)) {
        const page = source(entry,frame).root.pageAt(local[0]/16,local[1]/16,local[2]/16);
        if (!page) return;
        if (Array.from({length:page.paletteSize},(_,i)=>page.stateForId(i+1)!).every(solid)) {
          return ScenePage.fromSnapshot({ ...page.exportSnapshot(), ...coords }).seal()?.view;
        }
      }
    }
    const result = new ScenePage(coords);
    for (let z=0; z<16; z++) for (let x=0; x<16; x++) {
      const wx = min[0]+x, wz = min[2]+z;
      const column = ground && terrain.includes(wx,wz) ? terrain.column(wx,wz) : undefined;
      for (let y=0; y<16; y++) {
        const wy = min[1]+y;
        const edit = candidates.length ? view.edit([wx,wy,wz],candidates) : undefined;
        if (edit === "unknown") throw new Error("缺少精确页 " + min);
        const cell = edit ?? column?.cell(wy);
        if (cell && solid(cell.state)) result.set(y*256+z*16+x,cell.state,edit?.entity);
      }
    }
    return result.seal()?.view;
  }

  const lod: LodSource = {
    terrainDigest:terrain.terrainDigest, materialVersion:"opaque-cube-v1",
    opaqueProxy(state) {
      let proxy = materials.get(state);
      if (!proxy) {
        const shape = resolveVoxelShape(state);
        proxy = shape.full && !shape.transparent && shape.boxes.length === 1 ? state : "minecraft:stone";
        materials.set(state,proxy);
      }
      return proxy;
    },
    pageHash(key) {
      const page = index.get(key);
      if (!page) return null;
      return page.hash ??= digest([key,origin,...[...page.entries].map(e=>hashes.get(e))]);
    },
    page(key) {
      const page = compose(index.get(key)!);
      return page ? { page,owners:[] } : "empty";
    },
  };
  const baseTiles = new Map<string,LodTile>();
  let root = ScenePageRoot.fromPages([],token);
  function project(target = center, budget = SITE_EXACT_CELL_LIMIT, level?: LodLevel) {
    const start = perf ? performance.now() : 0;
    const exact = new Set<ScenePageKey>(), sitePages = new Map<ScenePageKey,string>();
    const changes: PageReplacement[] = [];
    const exactBudget = siteExactBudget(budget);
    const radius = siteExactRadius(exactBudget);
    const near = [...index].map(([key,p]) => {
      const [x,y,z] = sub(add(extent(p.coords),[8,8,8]),target);
      return { key,p,distance:Math.hypot(x,y,z),pinned:!!anchor && p.entries.has(anchor) };
    }).filter(p=>p.pinned || p.distance <= radius);
    near.sort((a,b)=>Number(b.pinned)-Number(a.pinned) || a.distance-b.distance);
    let remaining = exactBudget, limited = exactBudget < SITE_EXACT_CELL_LIMIT;
    for (const {key,p} of near) {
      const before = root.page(key), page = before ?? compose(p);
      if (page && page.nonEmptyCount > remaining) { limited = true; continue; }
      exact.add(key);
      if (!page) continue;
      remaining -= page.nonEmptyCount;
      if (!before) changes.push({ key,before:null,after:page });
      sitePages.set(key,JSON.stringify([...p.entries].map(e=>e.id).sort()));
    }
    for (const key of root.pageKeys()) if (!exact.has(key)) changes.push({ key,before:root.page(key)!,after:null });
    if (changes.length) root = root.withPages(changes,{ ...token,blockRevision:root.token.blockRevision+1 });

    const k = level ?? siteLodLevel(index.size);
    const scale = 2**k, tiles = new Map<ScenePageKey,LodTile>(), visited = new Set<ScenePageKey>();
    let tileHits = 0;
    for (const [key,{coords:{px,py,pz}}] of index) {
      if (exact.has(key)) continue;
      const coords = { px:Math.floor(px/scale),py:Math.floor(py/scale),pz:Math.floor(pz/scale) };
      const slot = scenePageKey(coords);
      if (visited.has(slot)) continue;
      visited.add(slot);
      const cacheKey = k + "/" + slot;
      let tile = baseTiles.get(cacheKey);
      if (tile) tileHits++;
      else baseTiles.set(cacheKey,tile = buildLodTile(lod,coords,k));
      const visible = visibleLod(tile,exact);
      if (visible) tiles.set(slot,visible);
    }
    perf?.mark("siteProjection", { durationMs: performance.now() - start, indexedPages: index.size,
      exactCells: root.blockCount, tiles: tiles.size, tileHits, tileMisses: visited.size - tileHits, level: k });
    return { root,sitePages,tiles,limited,k,exact };
  }
  return { project,origin,center,size:{width,height,length} };
}
