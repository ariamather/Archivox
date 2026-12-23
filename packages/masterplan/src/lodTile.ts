import { ScenePageRoot } from "../../core/src/scenePageRoot.ts";
import { ScenePage } from "../../core/src/scenePage.ts";
import { scenePageCoordsFromKey, scenePageKey, scenePageLocalIndex, type MeshResult, type SceneQueryRevision,
  type ReadonlyScenePage, type ScenePageCoords, type ScenePageKey } from "../../core/src/renderProtocol.ts";
import { digest, type Hash, type XYZ } from "./manifest.ts";
import type { SiteReadView } from "./siteView.ts";

export type LodLevel = 1 | 2 | 3 | 4;
export interface LodSource extends Pick<SiteReadView,"page"> {
  /** Content hash of the composite page, including placement and subtraction. null is known empty. */
  pageHash(key:ScenePageKey):Hash | null | "unknown";
  terrainDigest:Hash;
  /** Versions the block-to-full-cube material mapping, including any translucent substitutes. */
  materialVersion:string;
  opaqueProxy(state:string):string;
}
export interface LodTile {
  readonly key:Hash;
  readonly k:LodLevel;
  readonly uCellScale:number;
  readonly origin:XYZ;
  readonly coverage:readonly ScenePageKey[];
  /** Coarse grid page coordinates. Supply only this page to greedy so the outside faces stay capped. */
  readonly page?:ReadonlyScenePage;
}
export type LodCache = Map<Hash,LodTile>;

/** A coarse cell never straddles a source page. Vote among occupied cells so thin walls survive. */
function reducePage(input:ReadonlyScenePage,output:ScenePage,scale:number,proxy:LodSource["opaqueProxy"]) {
  const offset = (page:number) => (page & (scale-1))*(16/scale);
  const ox = offset(input.px), oy = offset(input.py), oz = offset(input.pz);
  const counts = new Map<string,number>();
  for (let y=0;y<16;y+=scale) for (let z=0;z<16;z+=scale) for (let x=0;x<16;x+=scale) {
    counts.clear();
    let winner = "", best = 0;
    for (let dy=0;dy<scale;dy++) for (let dz=0;dz<scale;dz++) for (let dx=0;dx<scale;dx++) {
      const id = input.stateIdAt(scenePageLocalIndex(x+dx,y+dy,z+dz));
      if (!id) continue;
      const state = input.stateForId(id)!;
      const n = (counts.get(state) ?? 0)+1;
      counts.set(state,n);
      if (n>best || n===best && state<winner) { best=n; winner=state; }
    }
    if (best) output.set(scenePageLocalIndex(ox+x/scale,oy+y/scale,oz+z/scale),proxy(winner),undefined);
  }
}

export function buildLodTile(source:LodSource,coords:ScenePageCoords,k:LodLevel,cache?:LodCache): LodTile {
  if (![1,2,3,4].includes(k)) throw new RangeError("LOD level must be 1..4");
  const scale = 2**k, {px,py,pz} = coords;
  const coverage:ScenePageKey[] = [], hashes:(Hash|null)[] = [];
  for (let y=0;y<scale;y++) for (let z=0;z<scale;z++) for (let x=0;x<scale;x++) {
    const page = scenePageKey({px:px*scale+x,py:py*scale+y,pz:pz*scale+z});
    const hash = source.pageHash(page);
    if (hash==="unknown") throw new Error("NEEDS_SAMPLING " + page);
    coverage.push(page);
    hashes.push(hash);
  }
  const key = digest([k,px,py,pz,source.terrainDigest,source.materialVersion,hashes]);
  const cached = cache?.get(key);
  if (cached) return cached;
  const coarse = new ScenePage(coords);
  for (const [i,page] of coverage.entries()) {
    if (hashes[i]===null) continue;
    const sample = source.page(page);
    if (sample==="unknown") throw new Error("NEEDS_SAMPLING " + page);
    if (sample!=="empty") reducePage(sample.page,coarse,scale,state=>source.opaqueProxy(state));
  }
  const origin:XYZ = [px*16*scale,py*16*scale,pz*16*scale];
  const tile = Object.freeze({key,k,uCellScale:scale,origin:Object.freeze(origin) as XYZ,
    coverage:Object.freeze(coverage),page:coarse.seal()?.view});
  cache?.set(key,tile);
  return tile;
}

/** Exact pages own all their cells, including air. Removing whole coarse cells before meshing exposes
 * closed cut faces. Opaque stand-ins keep translucent surfaces exclusive to the exact layer. */
export function visibleLod(tile:LodTile,exact:ReadonlySet<ScenePageKey>) {
  const {page,coverage,uCellScale:scale} = tile;
  const remaining = coverage.filter(key=>!exact.has(key));
  if (!page || !remaining.length) return;
  if (remaining.length===coverage.length) return tile;
  const masked = ScenePage.fromSnapshot(page.exportSnapshot());
  const width = 16/scale;
  for (const key of coverage) if (exact.has(key)) {
    const {px,py,pz} = scenePageCoordsFromKey(key);
    const start = scenePageLocalIndex(px*width,py*width,pz*width);
    for (let y=0;y<width;y++) for (let z=0;z<width;z++) for (let x=0;x<width;x++) {
      masked.set(start+256*y+16*z+x,undefined,undefined);
    }
  }
  const view = masked.seal()?.view;
  if (view) return {...tile,key:digest([tile.key,remaining]),coverage:remaining,page:view};
}

/** Isolate the coarse page from exact neighbors. Greedy emits the boundary quads as caps. */
export function lodMeshInput(tile:LodTile,token:SceneQueryRevision) {
  if (!tile.page) return;
  const {px,py,pz} = tile.page;
  const handle = ScenePageRoot.fromPages([tile.page.exportSnapshot()],token);
  return {handle,chunk:{px,py,pz},uCellScale:tile.uCellScale,origin:tile.origin};
}

/** Charge actual greedy output including caps. Mixed levels must have disjoint visible coverage. */
export function lodTriangles(draws:Iterable<{tile:LodTile;mesh:Pick<MeshResult,"batches">}>) {
  const used = new Set<ScenePageKey>();
  let triangles = 0;
  for (const {tile,mesh} of draws) {
    for (const key of tile.coverage) {
      if (used.has(key)) throw new Error("Overlapping LOD tiles " + key);
      used.add(key);
    }
    for (const batch of mesh.batches) {
      if (batch.bucket==="transparent") throw new Error("Transparent LOD proxy");
      triangles += batch.indices.length/3;
      if (triangles>2_000_000) throw new RangeError("LOD triangle budget exceeded");
    }
  }
  return triangles;
}
