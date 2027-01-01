import { AIR } from "../../core/src/sceneValues.ts";
import type { ReadonlyScenePage } from "../../core/src/renderProtocol.ts";
import { digest, type Hash, type Parcel, type RectXZ, type SiteManifest, type XYZ } from "./manifest.ts";
import type { DesignAssets } from "./designAssets.ts";

export type ClearCategory = NonNullable<Parcel["ground"]["clear"]>[number];
export interface RegistryView {
  readonly has: (state:string) => boolean;
  readonly tags: (state:string) => readonly string[];
}
export interface TerrainSample {
  readonly state: string;
  readonly replaceable?: boolean;
  readonly fluid?: string;
  readonly protected?: boolean;
  readonly entity?: Uint8Array;
  /** Adapter-classified obstruction. Even replaceable vegetation requires explicit permission. */
  readonly clear?: ClearCategory;
}
export interface ColumnSamples {
  /** Highest supporting block and highest occupied cell (including fluid or vegetation). */
  readonly surfaceY: number;
  readonly topY: number;
  at(y:number): TerrainSample | "unknown";
}
/** A pinned read-only snapshot. Column coordinates are world cells, page coordinates are floor-divided by 16. */
export interface TerrainSource {
  readonly minY: number;
  readonly maxYExclusive: number;
  readonly registry: RegistryView;
  readonly digest: Hash;
  column(x:number,z:number): ColumnSamples | "unknown";
  page?(px:number,py:number,pz:number): ReadonlyScenePage | "unknown";
}
export interface MeasuredIdentity {
  readonly kind: "measured";
  readonly sampleId: string;
  readonly baseDigest: Hash;
  readonly liveDigest: Hash;
  readonly registryDigest: Hash;
  readonly translate: readonly [number,number];
  readonly bindingDigest: Hash;
}
export interface MeasuredTerrainSource extends TerrainSource {
  readonly kind: "measured";
  readonly identity: MeasuredIdentity;
}
export interface FlatTerrainSource extends TerrainSource {
  readonly kind: "flat";
  readonly preset: FlatSource["preset"];
}
export interface FlatSource {
  minY: number; maxYExclusive: number;
  preset: "classic" | "raised63" | "void";
  column: readonly string[];
}

const air = Object.freeze({state:AIR});
export function flatTerrainSource(input: FlatSource): FlatTerrainSource {
  const {minY,maxYExclusive} = input;
  const column = input.column.map(state => Object.freeze({state}));
  let topY = maxYExclusive-1;
  while (topY>=minY && column[topY-minY]?.state===AIR) topY--;
  if ((topY<minY) !== (input.preset==="void") || maxYExclusive-minY!==column.length) throw new Error("Incompatible flat source");
  const samples = Object.freeze({surfaceY:topY,topY,at:(y:number) => column[y-minY] ?? air});
  return Object.freeze({kind:"flat",minY,maxYExclusive,preset:input.preset,digest:digest(input),column:() => samples,
    registry:Object.freeze({has:() => true,tags:() => []})});
}

export function knownSample<T>(value:T | "unknown", coordinateSystem:"site" | "world-cell" | "world-chunk",
    at: readonly number[], sample:"column" | "cell" | "neighborhood"): T {
  if (value === "unknown") {
    throw Object.assign(new Error(`NEEDS_SAMPLING ${coordinateSystem} ${sample} ${at}`),
      {code:"NEEDS_SAMPLING",coordinateSystem,sample,at});
  }
  return value;
}
function distance(r: RectXZ,x:number,z:number) {
  return Math.max(0,r.minX-x,x-r.maxX,r.minZ-z,z-r.maxZ);
}
function expand(r:RectXZ,d:number): RectXZ {
  const rect = {minX:r.minX-d,minZ:r.minZ-d,maxX:r.maxX+d,maxZ:r.maxZ+d};
  if (!Object.values(rect).every(Number.isSafeInteger)) throw new RangeError("Invalid terrain extent or skirt");
  return rect;
}
function lowerMedian(rect: RectXZ, height:(x:number,z:number)=>number, signal?:AbortSignal) {
  const counts = new Map<number,number>();
  let n = 0;
  for (let z=rect.minZ; z<=rect.maxZ; z++) {
    signal?.throwIfAborted();
    for (let x=rect.minX; x<=rect.maxX; x++) {
      const h = height(x,z);
      counts.set(h,(counts.get(h) ?? 0)+1);
      n++;
    }
  }
  let left = Math.ceil(n/2);
  for (const [h,count] of [...counts].sort(([a],[b])=>a-b)) if ((left-=count)<=0) return h;
  throw new Error("Empty footprint");
}

export interface TerrainColumn {
  readonly min: number;
  readonly max: number;
  readonly surfaceY: number;
  readonly originalSurfaceY: number;
  readonly gradeId?: string;
  permits(sample:TerrainSample): boolean;
  original(y:number): TerrainSample;
  cell(y:number): {state:string;ownerId:string};
}

/** Resolve the complete footprints before clipping export windows. Disjoint op domains let a column
 * skip all preceding identity operations without changing the ordered design. */
export function resolveTerrain(plan: SiteManifest, assets: DesignAssets, source: FlatTerrainSource | MeasuredTerrainSource, signal?: AbortSignal, owners?: ReadonlySet<string>) {
  const {base,ops} = plan.terrain, {minY,maxYExclusive} = source;
  const regions: RectXZ[] = [];
  const check = (h:number) => {
    if (!Number.isSafeInteger(h) || h<minY || h>=maxYExclusive) throw new RangeError("WORLD_HEIGHT " + h);
    return h;
  };
  const [dx,dz] = source.kind === "measured" ? source.identity.translate : [0,0];
  const coords = source.kind === "measured" ? "world-cell" : "site";
  const original = (x:number,z:number) => knownSample(source.column(x+dx,z+dz),coords,[x+dx,z+dz],"column");
  let height = (_x:number,_z:number,flat:number) => flat;
  if (base.kind === "world-target" && source.kind !== "measured") throw new Error("Expected measured terrain");
  if (base.kind === "heightfield" && source.kind === "flat") {
    const field = assets.heightfields?.[base.asset];
    if (!field || field.hash!==base.asset) throw new Error("Missing heightfield");
    const {origin:[minX,minZ],baseY,skirt} = base;
    const maxX = minX+field.width-1, maxZ = minZ+field.length-1;
    const rect = {minX,minZ,maxX,maxZ};
    regions.push(expand(rect,skirt));
    check(baseY+field.min);
    check(baseY+field.max);
    height = (x,z,flat) => {
      const d = distance(rect,x,z);
      if (d>=skirt) return flat;
      const h = baseY + field.sample(Math.max(minX,Math.min(x,maxX))-minX,Math.max(minZ,Math.min(z,maxZ))-minZ);
      return h+Math.floor((flat-h)*d/skirt);
    };
  }
  const grades = ops.filter(({id})=>!owners || owners.has(id)).map(({id,parcelId}) => {
    const parcel = plan.parcels.find(p=>p.id===parcelId)!;
    const {rect,ground:{margin,y,kitId}} = parcel;
    regions.push(expand(rect,margin));
    const target = y!=="auto" && "absolute" in y ? y.absolute :
      lowerMedian(rect,(x,z)=>height(x,z,original(x,z).surfaceY),signal)+(y==="auto" ? 0 : y.relative);
    const roles = plan.kits.find(k=>k.id===kitId)?.roles ?? {};
    for (const state of Object.values(roles)) if (!source.registry.has(state)) throw new Error("Unknown state " + state);
    return {id,parcel,roles,target:check(target)};
  });
  function includes(x:number,z:number) {
    return regions.some(rect=>!distance(rect,x,z));
  }
  function gradeAt(x:number,z:number) {
    if (plan.keepouts.some(k=>!distance(k.rect,x,z))) return;
    let winner: typeof grades[number] | undefined;
    for (const grade of grades) {
      const p = grade.parcel, d = distance(p.rect,x,z);
      if (!d) return grade;
      if (d>p.ground.margin) continue;
      const w = winner?.parcel;
      if (!w || p.priority>w.priority || p.priority===w.priority && p.id<w.id) winner = grade;
    }
    return winner;
  }
  function column(x:number,z:number): TerrainColumn {
    const samples = original(x,z), flat = samples.surfaceY, h = height(x,z,flat);
    const at = (y:number) => knownSample(samples.at(y),coords,[x+dx,y,z+dz],"cell");
    const grade = gradeAt(x,z);
    const d = grade ? distance(grade.parcel.rect,x,z) : 0;
    const slope = grade ? Math.floor(d*grade.parcel.ground.maxSlope) : 0;
    const target = grade ? Math.max(grade.target-slope,Math.min(h,grade.target+slope)) : h;
    const surface = () => at(flat).state;
    const fill = () => at(Math.max(minY,flat-1)).state;

    const min = Math.min(flat,h,target), max = Math.max(h,target,samples.topY);
    function permits(sample:TerrainSample) {
      if (sample.protected || sample.entity) return false;
      const mask = grade?.parcel.ground.clear;
      if (sample.fluid && !mask?.includes("fluid")) return false;
      return !sample.clear || !!mask?.includes(sample.clear);
    }
    function cell(y:number) {
      const sample = at(y);
      let state = sample.state, ownerId = "terrain";
      if (!permits(sample)) return {state,ownerId};
      if (h!==flat && y>=Math.min(flat,h)) state = y>h ? AIR : y===h ? surface() : fill();
      if (!grade || y<Math.min(h,target)) return {state,ownerId};
      const {roles,parcel:{ground}} = grade;
      const category = sample.clear ?? (sample.fluid ? "fluid" : undefined);
      if (y>target) {
        if (y>h && !category) return {state,ownerId};
        state = AIR;
      } else if (y===target) state = (d ? roles.edge : undefined) ?? roles.surface ?? surface();
      else if (ground.foundation==="fill") state = (d ? roles.wall : undefined) ?? roles.fill ?? fill();
      else if (!category) return {state,ownerId};
      else state = AIR;
      return {state,ownerId:grade.id};
    }
    return {min,max,surfaceY:target,originalSurfaceY:flat,gradeId:grade?.id,permits,original:at,cell};
  }
  const terrainDigest = digest({source:source.kind === "measured" ? source.identity : source.digest,
    terrain:source.kind === "measured" ? {ops} : plan.terrain,parcels:plan.parcels,keepouts:plan.keepouts,kits:plan.kits,
    ...(owners && {owners:[...owners].sort()})});
  function cellAt([x,y,z]:XYZ) {
    if (y<minY || y>=maxYExclusive) return;
    const cell = column(x,z).cell(y);
    if (cell.state!==AIR) return cell;
  }
  function permits([x,y,z]:XYZ) {
    if (y<minY || y>=maxYExclusive) return true;
    const col = column(x,z);
    return col.permits(col.original(y));
  }
  return {minY,maxYExclusive,regions,includes,column,cellAt,permits,terrainDigest};
}
