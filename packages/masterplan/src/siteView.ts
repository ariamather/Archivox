import { ScenePage, readonlyScenePage } from "../../core/src/scenePage.ts";
import { scenePageCoordsFromKey, scenePagePosition, type ScenePageKey, type ReadonlyScenePage } from "../../core/src/renderProtocol.ts";
import type { SceneBlock } from "../../core/src/index.ts";
import { AIR } from "../../core/src/sceneValues.ts";
import { unitInputs, type PartDependencies } from "./siteStyle.ts";
import type { DesignAssets } from "./designAssets.ts";
import { KEEP, CARVE, checkUnitSize, sizeOf, type UnitHead, type FrozenContent } from "./heads.ts";
import { add, contains, digest, overlaps, sub, type Box, type Hash, type InstanceEntry, type PortDecl,
  type Rot, type SiteManifest, type UnitEntry, type XYZ } from "./manifest.ts";

export type Placement = UnitEntry | InstanceEntry;
export interface SitePin { siteRev: number; manifest: Hash; units: Record<string, {revision: number; root: Hash}> }
export type SceneContent = Pick<FrozenContent, "root" | "size" | "snapshot">;
export interface SiteAssets extends DesignAssets {
  heads: Readonly<Record<string, UnitHead>>;
  content: Readonly<Record<Hash, SceneContent>>;
  rotate?: (state: string, rot: Rot, entity?: Uint8Array) => { state: string; entity?: Uint8Array } | undefined;
  rulesVersion?: string;
  partDependencies?: (unitId:string,partId:string) => PartDependencies | undefined;
  /** Host adapter for workflow-kernel's circulation_reachability inspector. */
  circulation?: (blocks: SceneBlock[], size: {width:number; height:number; length:number}, entry: XYZ, goal: XYZ) => boolean;
}
export interface SiteFrame extends SiteAssets {
  name?: string;
  siteRev: number;
  plan: SiteManifest;
  content: Readonly<Record<Hash, FrozenContent>>;
}

export function normalizeSiteName(value: unknown): string {
  if (typeof value !== "string" || /[\p{Cc}\p{Cs}]/u.test(value)) throw new Error("Invalid Site name");
  const name = value.trim();
  if (!name || name.length > 80) throw new Error("Invalid Site name");
  return name;
}
type ReadFrame = SiteAssets & Pick<SiteFrame, "siteRev" | "plan">;
export interface UnitBinding {
  /** Accepted project manifest, including history and ownership, even when geometry is unchanged. */
  root: Hash;
  inputs?: ReturnType<typeof unitInputs>;
  siteId: string; unitId: string; revision: number; contractHash: Hash; writeRange: Box[]; halo: Box[]; ports: PortDecl[];
}
export interface OwnerRun { start: number; length: number; ownerId: string }
export interface SiteReadView {
  pin(): SitePin;
  page(key: ScenePageKey): { page: ReadonlyScenePage; owners: readonly OwnerRun[] } | "empty" | "unknown";
  ownerAt(p: XYZ): string | null;
}
export function pin(frame: ReadFrame): SitePin {
  return {siteRev:frame.siteRev, manifest:digest(frame.plan), units:Object.fromEntries(frame.plan.units.map(({id}) => {
    const head = frame.heads[id];
    return [id,{revision:head.revision,root:head.project.manifest.currentRoot.hash}];
  }))};
}
export function binding(frame: SiteFrame, unitId: string): UnitBinding {
  const unit = frame.plan.units.find(u => u.id === unitId);
  if (!unit) throw new Error("Unknown Unit " + unitId);
  const ports = frame.plan.ports.filter(p => p.unitId === unitId);
  const {origin,territory} = unit, pad: XYZ = [16,16,16];
  const {revision,project} = frame.heads[unitId];
  return {siteId:frame.plan.id, unitId, revision, root:project.manifestRef.hash, contractHash:digest({territory,origin,ports}),
    inputs:unitInputs(frame,unitId),writeRange:territory, halo:territory.map(({min,max}) => ({min:sub(min,pad),max:add(max,pad)})), ports};
}
function turn([x,y,z]: XYZ, rot: number): XYZ {
  switch (rot) {
    case 90: return [-z,y,x];
    case 180: return [-x,y,-z];
    case 270: return [z,y,-x];
    default: return [x,y,z];
  }
}
export function world(entry: Placement, p: XYZ) {
  return add(entry.origin, "content" in entry ? turn(sub(p,entry.content.pivot),entry.rotation) : p);
}
export function mappedBox(entry: Placement, box: Box): Box {
  const a = world(entry,box.min), b = world(entry,box.max);
  return {min:a.map((v,i) => Math.min(v,b[i])) as XYZ,max:a.map((v,i) => Math.max(v,b[i])) as XYZ};
}
export function source(entry: Placement, assets: SiteAssets) {
  if ("content" in entry) return assets.content[entry.content.snapshot];
  const head = assets.heads[entry.id];
  return head && {root:head.root,size:sizeOf(head.project.manifest)};
}
export function checkTerritory(entry: Placement, assets: SiteAssets) {
  const data = source(entry,assets);
  if (!data || ("content" in entry && (data.size.some((v,i) => v !== entry.content.size[i]) ||
      assets.content[entry.content.snapshot].snapshot !== entry.content.snapshot))) throw new Error("Missing or invalid content " + entry.id);
  if (!("content" in entry)) checkUnitSize(assets.heads[entry.id].project.manifest.size);
  for (const key of data.root.pageKeys()) {
    const page = data.root.page(key)!;
    const min:XYZ = [page.px*16,page.py*16,page.pz*16];
    const box = mappedBox(entry,{min,max:add(min,[15,15,15])});
    const covered = entry.territory.some(b=>contains(b,box.min) && contains(b,box.max));
    const markers = new Set<number>();
    for (let id=1;id<=page.paletteSize;id++) {
      const state = page.stateForId(id);
      if (state===KEEP || state===CARVE) markers.add(id);
    }
    if (covered && !markers.size) continue;
    for (let i=0;i<4096;i++) {
      const id = page.stateIdAt(i);
      if (!id) continue;
      if (markers.has(id) && page.blockAt(i)?.entity) throw new Error("Marker with entity " + entry.id);
      if (covered) continue;
      const {x,y,z} = scenePagePosition(page,i), p = world(entry,[x,y,z]);
      if (!entry.territory.some(b=>contains(b,p))) throw new Error("Outside territory " + entry.id + " at " + p);
    }
  }
}
export function appendRun(runs: OwnerRun[], index: number, ownerId: string) {
  const last = runs.at(-1);
  if (last?.ownerId === ownerId && last.start+last.length === index) last.length++;
  else runs.push({start:index,length:1,ownerId});
}
export type Cell = Pick<SceneBlock,"state" | "entity"> & { ownerId: string };
export type BaseState = (p: XYZ) => string | Cell | undefined;
export class SiteView implements SiteReadView {
  readonly frame: ReadFrame;
  readonly entries: Placement[];
  readonly #base?: BaseState;
  readonly #permits?: (p:XYZ)=>boolean;
  readonly #rotated = new Map<string, string>();

  constructor(frame: ReadFrame, base?: BaseState, permits?: (p:XYZ)=>boolean) {
    for (const head of Object.values(frame.heads)) checkUnitSize(head.project.manifest.size);
    this.frame = frame;
    this.entries = [...frame.plan.units,...frame.plan.instances];
    this.#base = base;
    this.#permits = permits;
  }
  pin() { return pin(this.frame); }
  /** undefined means keep. Explicit air is a real write, including on an otherwise empty page. */
  edit(p: XYZ, candidates = this.entries): Cell | "unknown" | undefined {
    const entry = candidates.find(e => e.territory.some(b => contains(b,p)));
    if (!entry) return;
    const [x,,z] = p;
    if (this.frame.plan.keepouts.some(({rect:r}) => x >= r.minX && x <= r.maxX && z >= r.minZ && z <= r.maxZ)) return;
    const asset = source(entry,this.frame);
    if (!asset) return "unknown";
    const delta = sub(p,entry.origin);
    const local = "content" in entry ? add(turn(delta,360-entry.rotation),entry.content.pivot) : delta;
    if (local.some((v,i) => v < 0 || v >= asset.size[i])) return;
    const block = asset.root.blockAt(...local);
    const ownerId = entry.id;
    if (block?.state === KEEP || (!block && entry.air === "keep")) return;
    if (!block || block.state === CARVE) return {ownerId,state:AIR};
    const {state,entity} = block;
    if (!("rotation" in entry) || !entry.rotation) return {ownerId,state,entity};
    const key = entry.rotation + ":" + state;
    const cached = !entity && this.#rotated.get(key);
    if (cached) return {ownerId,state:cached};
    const rotated = this.frame.rotate?.(state,entry.rotation,entity);
    if (!rotated || !!entity !== !!rotated.entity) throw new Error("Unsafe rotation " + ownerId + " at " + p);
    if (!entity) this.#rotated.set(key,rotated.state);
    return {...rotated,ownerId};
  }
  cell(p: XYZ, candidates = this.entries): Cell | "unknown" | undefined {
    const edit = this.edit(p,candidates);
    if (edit && (!this.#permits || this.#permits(p))) return edit;
    const state = this.#base?.(p);
    if (typeof state!=="string") return state;
    if (state !== AIR) return {state,ownerId:"terrain"};
  }
  ownerAt(p: XYZ) {
    const cell = this.cell(p);
    return cell === "unknown" ? null : cell?.ownerId ?? null;
  }
  page(key: ScenePageKey) {
    const coords = scenePageCoordsFromKey(key), page = new ScenePage(coords);
    const min: XYZ = [coords.px*16,coords.py*16,coords.pz*16], max = add(min,[15,15,15]);
    const entries = this.entries.filter(e => e.territory.some(b => overlaps(b,{min,max})));
    const owners: OwnerRun[] = [];
    for (let i=0; i<4096; i++) {
      const cell = this.cell(add(min,[i&15,i>>8,(i>>4)&15]),entries);
      if (cell === "unknown") return "unknown" as const;
      if (!cell) continue;
      appendRun(owners,i,cell.ownerId);
      if (cell.state !== AIR) page.set(i,cell.state,cell.entity);
    }
    return owners.length ? {page:readonlyScenePage(page,()=>{}),owners} : "empty" as const;
  }
}
