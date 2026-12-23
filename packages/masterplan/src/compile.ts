import { KEEP, CARVE } from "./heads.ts";
import { AIR } from "../../core/src/sceneValues.ts";
import { scenePageCoordsFromKey } from "@voxel/core/renderProtocol";
import { flatTerrainSource, knownSample, resolveTerrain, type FlatSource, type FlatTerrainSource, type MeasuredIdentity, type MeasuredTerrainSource } from "./terrain.ts";
import { designAssets } from "./designAssets.ts";
export type { FlatSource } from "./terrain.ts";
import { readJavaNbt, writeJavaNbt } from "@voxel-studio/schematic/nbt";
import { add, checkBox, contains, normalizeManifest, sub, type Box, type Hash, type SiteManifest, type XYZ } from "./manifest.ts";
import { appendRun, checkTerritory, mappedBox, pin, SiteView, source, type Cell, type OwnerRun, type Placement, type SiteAssets, type SitePin } from "./siteView.ts";
import { checkReachability, deliveryRoute, siteEntrance } from "./reachability.ts";

export interface ChunkEdit {
  cx: number;
  cz: number;
  /** 0 keeps the base. Positive IDs index palette[id-1], including explicit air. */
  sections: {sy: number; palette: string[]; cells: Uint16Array}[];
  blockEntities: {x: number; y: number; z: number; nbt: Uint8Array}[];
  owners: {ownerId: string; count: number}[];
  ownerRuns: (OwnerRun & {sy: number})[];
}
type NewWorldTerrain = ({kind:"flat"} | Extract<SiteManifest["terrain"]["base"],{kind:"heightfield"}>)
  & {preset:FlatSource["preset"]};
export interface CompileInfo {
  siteId: string;
  planHash: Hash;
  pin: SitePin;
  terrain: NewWorldTerrain | MeasuredIdentity;
  terrainDigest: Hash;
  compiler: string;
  rulesVersion: string;
  entrance?: XYZ;
  scope?: Box;
}
export interface CompileReport {chunks: number; cells: number}
export interface OutputSink {
  begin(info: CompileInfo): Promise<void>;
  chunk(edit: ChunkEdit): Promise<void>;
  end(report: CompileReport, signal?: AbortSignal): Promise<void>;
  abort(): Promise<void>;
}
export interface CompileOptions {
  spawn?: XYZ;
  scope?: Box;
  signal?: AbortSignal;
  blockEntityBytes?: Readonly<{ entity: number; chunk: number }>;
  /** Scope of evaluated objects, including any competing objects in the fixed design. */
  selectOwners?: (plan: SiteManifest) => ReadonlySet<string>;
  /** Observe the solved layers in site coordinates before the diff discards matching states. */
  observe?: (at: XYZ, ground: Cell | undefined, building: Cell | undefined) => false | void;
}
export function regionKey(cx: number,cz: number) {
  return {rx:Math.floor(cx/32),rz:Math.floor(cz/32),slot:(cz&31)*32+(cx&31)};
}
type Terrain = ReturnType<typeof resolveTerrain>;
type Window = {cx:number; cz:number; generate:boolean; sections:Map<number,Set<Placement>>};
function windows(view: SiteView, terrain:Terrain, {scope,signal}: CompileOptions, owners?: ReadonlySet<string>) {
  const chunks = new Map<string,Window>();
  function include(box: Box, entry?: Placement) {
    const {min,max} = box;
    for (let i=0; i<3; i++) {
      if (scope) {
        min[i] = Math.max(min[i],scope.min[i]);
        max[i] = Math.min(max[i],scope.max[i]);
      }
      if (min[i] > max[i]) return;
    }
    for (let cx=Math.floor(min[0]/16); cx<=Math.floor(max[0]/16); cx++) {
      for (let cz=Math.floor(min[2]/16); cz<=Math.floor(max[2]/16); cz++) {
        const key = cx+","+cz;
        let chunk = chunks.get(key);
        if (!chunk) chunks.set(key,chunk={cx,cz,generate:false,sections:new Map()});
        if (!entry) { chunk.generate = true; continue; }
        for (let sy=Math.floor(min[1]/16); sy<=Math.floor(max[1]/16); sy++) {
          let entries = chunk.sections.get(sy);
          if (!entries) chunk.sections.set(sy,entries=new Set());
          entries.add(entry);
        }
      }
    }
  }
  for (const r of terrain.regions) {
    include({min:[r.minX,terrain.minY,r.minZ],max:[r.maxX,terrain.maxYExclusive-1,r.maxZ]});
  }
  for (const entry of view.entries) {
    if (owners && !owners.has(entry.id)) continue;
    signal?.throwIfAborted();
    checkTerritory(entry,view.frame);
    const {root,size} = source(entry,view.frame);
    const bounds = mappedBox(entry,{min:[0,0,0],max:sub(size,[1,1,1])});
    if (entry.air === "clear") {
      for (const box of entry.territory) {
        const min = box.min.map((v,i) => Math.max(v,bounds.min[i])) as XYZ;
        const max = box.max.map((v,i) => Math.min(v,bounds.max[i])) as XYZ;
        include({min,max},entry);
      }
    } else for (const key of root.pageKeys()) {
      const {px,py,pz} = scenePageCoordsFromKey(key);
      const min: XYZ = [px*16,py*16,pz*16];
      include(mappedBox(entry,{min,max:add(min,[15,15,15])}),entry);
    }
  }
  return [...chunks.values()].sort((a,b) => {
    const l = regionKey(a.cx,a.cz), r = regionKey(b.cx,b.cz);
    return l.rx-r.rx || l.rz-r.rz || l.slot-r.slot;
  });
}

/** Territory has already been checked. A translated keep page can be read directly without
 * redoing the placement lookup and allocating transformed positions for each occupied voxel. */
function alignedReader(view:SiteView,entries:Placement[],min:XYZ) {
  if (entries.length!==1 || view.frame.plan.keepouts.length) return;
  const entry = entries[0];
  if (entry.air!=="keep" || ("rotation" in entry && entry.rotation)) return;
  const local = sub(min,"content" in entry ? sub(entry.origin,entry.content.pivot) : entry.origin);
  if (local.some(n=>n%16)) return;
  const page = source(entry,view.frame).root.pageAt(local[0]/16,local[1]/16,local[2]/16);
  if (!page) return;
  const states = Array.from({length:page.paletteSize},(_,i)=>{
    const state = page.stateForId(i+1);
    if (!state || state===KEEP) return;
    return {state:state===CARVE ? AIR : state,ownerId:entry.id,entity:undefined};
  });
  return (i:number) => {
    const cell = states[page.stateIdAt(i)-1];
    return cell && page.entityByteLengthAt?.(i) ? {...cell,entity:page.blockAt(i)!.entity} : cell;
  };
}

async function* edits(view: SiteView, terrain: Terrain, options: CompileOptions, owners?: ReadonlySet<string>) {
  const {scope,signal,blockEntityBytes,observe} = options;
  for (const {cx,cz,sections,generate} of windows(view,terrain,options,owners)) {
    signal?.throwIfAborted();
    const edit: ChunkEdit = {cx,cz,sections:[],blockEntities:[],owners:[],ownerRuns:[]};
    const counts = new Map<string,number>();
    let entityBytes = 0, evaluated = false;
    const columns = new Array<ReturnType<Terrain["column"]> | undefined>(256);
    if (generate) for (let i=0; i<256; i++) {
      const x = cx*16+(i&15), z = cz*16+(i>>4);
      if (scope && (x<scope.min[0] || x>scope.max[0] || z<scope.min[2] || z>scope.max[2])) continue;
      if (!terrain.includes(x,z)) continue;
      const col = columns[i] = terrain.column(x,z);
      for (let sy=Math.floor(col.min/16);sy<=Math.floor(col.max/16);sy++) {
        if (!sections.has(sy)) sections.set(sy,new Set());
      }
    }
    for (const sy of [...sections.keys()].sort((a,b) => a-b)) {
      const entries = [...sections.get(sy)!], palette = new Map<string,number>();
      const cells = new Uint16Array(4096), runs: OwnerRun[] = [];
      const read = alignedReader(view,entries,[cx*16,sy*16,cz*16]);
      for (let i=0; i<4096; i++) {
        const x = cx*16+(i&15), y = sy*16+(i>>8), z = cz*16+((i>>4)&15);
        if (scope && !contains(scope,[x,y,z])) continue;
        const building = knownSample(read ? read(i) : entries.length ? view.edit([x,y,z],entries) : undefined,
          "site",[x,y,z],"cell");
        let col = columns[i&255];
        if (!building && (!generate || !col || y<col.min || y>col.max)) continue;
        if (!col) col = columns[i&255] = terrain.column(x,z);
        if (y < terrain.minY || y >= terrain.maxYExclusive) throw new Error("WORLD_HEIGHT " + building?.ownerId + " at " + [x,y,z]);
        const original = col.original(y);
        if (!col.permits(original)) continue;
        const ground = !building || observe && generate && y>=col.min && y<=col.max ? col.cell(y) : undefined;
        if (observe && (building || ground && ground.ownerId!=="terrain")) {
          if (observe([x,y,z],ground?.ownerId==="terrain" ? undefined : ground,building)===false) continue;
          evaluated = true;
        }
        const {state,ownerId} = building ?? ground!;
        const entity = building?.entity;
        if (!entity && state === original.state) continue;
        if (!palette.has(state)) palette.set(state,palette.size+1);
        cells[i] = palette.get(state)!;
        appendRun(runs,i,ownerId);
        counts.set(ownerId,(counts.get(ownerId) ?? 0)+1);
        if (entity) {
          const p = [x,y,z];
          if (blockEntityBytes && entity.byteLength > blockEntityBytes.entity) {
            throw new RangeError(`Block entity exceeds ${blockEntityBytes.entity / 2 ** 20} MiB in ${ownerId} at ${p}`);
          }
          const nbt = await readJavaNbt(entity,false);
          nbt.Pos = new Int32Array(p);
          const bytes = await writeJavaNbt(nbt,true);
          entityBytes += bytes.byteLength;
          if (blockEntityBytes && bytes.byteLength > blockEntityBytes.entity) {
            throw new RangeError(`Block entity exceeds ${blockEntityBytes.entity / 2 ** 20} MiB in ${ownerId} at ${p}`);
          }
          if (blockEntityBytes && entityBytes > blockEntityBytes.chunk) {
            throw new RangeError(`Chunk ${cx},${cz} exceeds ${blockEntityBytes.chunk / 2 ** 20} MiB storing block entities in ${ownerId} at ${p}`);
          }
          edit.blockEntities.push({x,y,z,nbt:bytes});
        }
      }
      if (palette.size) {
        edit.sections.push({sy,palette:[...palette.keys()],cells});
        for (const run of runs) edit.ownerRuns.push({sy,...run});
      }
    }
    edit.owners = [...counts].map(([ownerId,count]) => ({ownerId,count}));
    if (generate || evaluated || edit.sections.length) yield edit;
  }
}

export function compile(input: SiteManifest, assets: SiteAssets & {siteRev?:number},
    source: FlatSource | FlatTerrainSource | MeasuredTerrainSource, options: CompileOptions = {}) {
  options.signal?.throwIfAborted();
  const plan = normalizeManifest(input), base = plan.terrain.base;
  const inputSource = "kind" in source ? source : flatTerrainSource(source);
  const terrainInfo = inputSource.kind === "measured" ? structuredClone(inputSource.identity) :
    newWorldTerrain(base,inputSource.preset);
  const snapshotAssets = designAssets(plan,assets);
  const owners = options.selectOwners?.(plan);
  const terrain = resolveTerrain(plan,snapshotAssets,inputSource,options.signal,owners);
  const view = new SiteView({...assets,...snapshotAssets,plan,siteRev:assets.siteRev ?? 0,heads:{...assets.heads},content:{...assets.content}},
    terrain.cellAt,terrain.permits);
  const entrance = siteEntrance(plan);
  const issue = checkReachability(view, deliveryRoute(plan, options.spawn))[0];
  if (issue) throw Object.assign(new Error(issue.code + " " + issue.linkId),issue);
  const scope = options.scope && structuredClone(options.scope);
  if (scope) checkBox(scope);
  const snapshot = pin(view.frame);
  const info: CompileInfo = {siteId:plan.id,planHash:snapshot.manifest,pin:snapshot,compiler:"site-terrain-v1",
    terrain:terrainInfo,
    terrainDigest:terrain.terrainDigest,rulesVersion:assets.rulesVersion ?? "identity",
    ...(scope && {scope}),...(entrance && {entrance})};
  return Object.assign(edits(view,terrain,{...options,scope},owners),{info,signal:options.signal,view,terrain});
}
function newWorldTerrain(base: SiteManifest["terrain"]["base"], preset: FlatSource["preset"]): NewWorldTerrain {
  if (base.kind === "world-target") throw new Error("Expected measured terrain");
  if (!preset || base.kind === "flat" && base.preset !== "auto" && preset !== base.preset) {
    throw new Error("Incompatible flat source");
  }
  return base.kind === "heightfield" ? {...base,preset} : {kind:"flat",preset};
}
export async function compileTo(stream: ReturnType<typeof compile>, sink: OutputSink) {
  const report = {chunks:0,cells:0};
  try {
    await sink.begin(stream.info);
    for await (const edit of stream) {
      stream.signal?.throwIfAborted();
      await sink.chunk(edit);
      report.chunks++;
      for (const {count} of edit.owners) report.cells += count;
    }
    stream.signal?.throwIfAborted();
    await sink.end(report,stream.signal);
    return report;
  } catch (error) {
    try { await sink.abort(); }
    catch (cleanup) { throw new AggregateError([error,cleanup],"Export and cleanup failed",{cause:error}); }
    throw error;
  }
}
