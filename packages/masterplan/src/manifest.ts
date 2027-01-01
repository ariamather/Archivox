import { canonicalJsonBytes, hashToBytes, sha256Hex, type Hash } from "@voxel/project-file/v6Records";
import { freezeHistoryValue } from "../../core/src/historySteps.ts";

export type { Hash };
export type XYZ = [number, number, number];
export type UnitId = string;
export type Rot = 0 | 90 | 180 | 270;
export type Box = { min: XYZ; max: XYZ };
export type RectXZ = { minX: number; minZ: number; maxX: number; maxZ: number };
export interface ContentRef {
  snapshot: Hash;
  size: XYZ;
  pivot: XYZ;
  origin?: { projectId: string; revision: number };
  importedFrom?: "voxelproj" | "litematic" | "schem" | "nbt";
}
export interface Parcel {
  id: string;
  name: string;
  rect: RectXZ;
  ground: {
    y: "auto" | { relative: number } | { absolute: number };
    margin: number; maxSlope: number; kitId?: string; foundation: "fill" | "none";
    clear?: ("vegetation" | "surface" | "fluid")[];
  };
  priority: number;
}
interface Placement {
  id: string;
  name: string;
  origin: XYZ;
  /** Inclusive, in site coordinates. */
  territory: Box[];
  air: "keep" | "clear";
}
export interface UnitEntry extends Placement {
  kind: "building" | "connector" | "landscape";
  projectId: string;
  parcelId?: string;
}
export interface InstanceEntry extends Placement { content: ContentRef; rotation: Rot }
export interface PortDecl {
  id: string;
  unitId: UnitId;
  kind: "door" | "bridge" | "abut" | "stair";
  box: Box;
  facing: "+x" | "-x" | "+z" | "-z";
  floorY: number;
  clear: { w: number; h: number };
  contract: Hash;
}
export type Endpoint = { unitId: UnitId; portId: string };
export interface PortLink {
  id: string;
  a: Endpoint;
  b: Endpoint;
  via?: UnitId;
  bound?: { a: Hash; b: Hash };
}
export interface SiteStyle {
  palette?: Hash;
  catalogHash?: Hash;
  grid?: { stride: number; postWidth: number; originX: number; originZ: number };
  floorElevations?: number[];
}
export type Role = "surface" | "fill" | "wall" | "edge";
export type Kit = { id: string; roles: Partial<Record<Role, string>> };
export type TerrainBase =
  | { kind: "flat"; preset: "auto" | "classic" | "raised63" | "void" }
  | { kind: "heightfield"; asset: Hash; origin: [number, number]; baseY: number; skirt: number }
  | { kind: "world-target" };
export type TerrainOp = { id: string; kind: "parcel-grade"; parcelId: string };
export interface TerrainDesign { base: TerrainBase; ops: TerrainOp[] }
export type SiteChecklist = { unitId: UnitId; runId: string }[];
export type SiteRoute = { spawn: XYZ; destination: XYZ; linkId: string };
export interface SiteManifest {
  route?: SiteRoute;
  format: "voxel-site";
  version: 1;
  id: string;
  terrain: TerrainDesign;
  parcels: Parcel[];
  units: UnitEntry[];
  instances: InstanceEntry[];
  ports: PortDecl[];
  links: PortLink[];
  style: SiteStyle;
  keepouts: { id: string; rect: RectXZ }[];
  kits: Kit[];
  checklist?: SiteChecklist;
}
export interface NewWorld {
  kind: "new-world"; id: string; name: string; levelName: string; seed: string;
  spawn?: XYZ; biome?: string; gameRules?: Record<string, boolean | number>;
}

export const digest = (value: unknown) => sha256Hex(canonicalJsonBytes(value));
export const add = ([x,y,z]: XYZ, [dx,dy,dz]: XYZ): XYZ => [x+dx,y+dy,z+dz];
export const sub = ([x,y,z]: XYZ, [dx,dy,dz]: XYZ): XYZ => [x-dx,y-dy,z-dz];
export const contains = ({min,max}: Box, p: XYZ) => p.every((v,i) => min[i] <= v && v <= max[i]);
export const overlaps = (a: Box, b: Box) => a.min.every((v,i) => v <= b.max[i] && b.min[i] <= a.max[i]);
export function envelope(boxes: Box[]): Box {
  const box = structuredClone(boxes[0]);
  for (const {min,max} of boxes) for (let i = 0; i < 3; i++) {
    box.min[i] = Math.min(box.min[i], min[i]);
    box.max[i] = Math.max(box.max[i], max[i]);
  }
  return box;
}
export function portContract({kind, box, facing, floorY, clear}: Omit<PortDecl, "contract">) {
  return digest({kind, box, facing, floorY, clear});
}
export function endpoint(plan: SiteManifest, end: Endpoint) {
  const port = plan.ports.find(p => p.id === end.portId && p.unitId === end.unitId);
  const unit = plan.units.find(u => u.id === end.unitId);
  if (unit && port) return { unit, port, hash: digest([port.contract, unit.origin]) };
}
export function bindLink(plan: SiteManifest, link: PortLink): PortLink {
  const a = endpoint(plan, link.a), b = endpoint(plan, link.b);
  if (!a || !b) throw new Error("PORT_MISMATCH " + link.id);
  return { ...link, bound: { a: a.hash, b: b.hash } };
}
export function stale(plan: SiteManifest, link: PortLink) {
  const a = endpoint(plan, link.a), b = endpoint(plan, link.b);
  return !a || !b || (link.bound ? a.hash !== link.bound.a || b.hash !== link.bound.b : !!link.via);
}

export function checkBox(box: Box) {
  if (!xyz(box.min) || !xyz(box.max) || !contains(box, box.min)) throw new Error("Invalid box");
}
function xyz(p: XYZ) { return Array.isArray(p) && p.length === 3 && p.every(Number.isSafeInteger); }
function fields(value: object, names: string) {
  const allowed = names.split(" ");
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error("Unsupported site field " + key);
}
export { fields as checkSiteFields };
const sets = ["parcels", "units", "instances", "ports", "links", "keepouts", "kits"] as const;
function checkTerrainBase(terrain: TerrainDesign) {
  fields(terrain, "base ops");
  const {base} = terrain;
  if (base.kind === "heightfield") {
    fields(base,"kind asset origin baseY skirt");
    hashToBytes(base.asset);
    if (!Array.isArray(base.origin) || base.origin.length !== 2 ||
        ![...base.origin,base.baseY,base.skirt].every(Number.isSafeInteger) || base.skirt < 1) throw new Error("Invalid heightfield or skirt");
  } else if (base.kind === "world-target") {
    fields(base,"kind");
  } else {
    fields(base,"kind preset");
    if (base.kind !== "flat" || !["auto","classic","raised63","void"].includes(base.preset)) throw new Error("Unsupported terrain base");
  }
}

function sortAndCheckIds(plan: SiteManifest) {
  const ids = new Set([plan.id, "terrain"]);
  for (const key of sets) {
    plan[key].sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    for (const {id} of plan[key]) {
      if (!id.trim() || id.length > 256 || ids.has(id)) throw new Error("Invalid or duplicate site ID " + id);
      ids.add(id);
    }
  }
  return ids;
}

function checkTerrainOps({terrain:{ops},parcels}: SiteManifest, ids: Set<string>) {
  if (!Array.isArray(ops)) throw new Error("Unsupported terrain operations");
  const pending = new Set(parcels.map(p => p.id));
  for (const op of ops) {
    fields(op,"id kind parcelId");
    if (op.kind !== "parcel-grade") throw new Error("Unsupported terrain operation");
    if (!op.id.trim() || ids.has(op.id) || !pending.delete(op.parcelId)) throw new Error("Invalid parcel-grade " + op.id);
    ids.add(op.id);
  }
  if (pending.size) throw new Error("Missing parcel-grade " + [...pending]);
}

function checkStyle({kits,style}: SiteManifest) {
  for (const kit of kits) {
    fields(kit,"id roles");
    fields(kit.roles,"surface fill wall edge");
    if (Object.values(kit.roles).some(s => !s.trim())) throw new Error("Invalid kit " + kit.id);
  }
  fields(style, "grid palette floorElevations catalogHash");
  if (style.palette !== undefined) hashToBytes(style.palette);
  if (style.catalogHash !== undefined) hashToBytes(style.catalogHash);
  if (style.grid) {
    const {stride,postWidth,originX,originZ} = style.grid;
    if (![stride,postWidth,originX,originZ].every(Number.isSafeInteger) || stride<1 || postWidth<1 || postWidth>stride) throw new Error("Invalid style grid");
  }
  if (style.floorElevations && !style.floorElevations.every(Number.isSafeInteger)) throw new Error("Invalid floor elevations");
}

function checkParcels(plan: SiteManifest) {
  const {parcels} = plan;
  for (const {rect,id} of [...parcels, ...plan.keepouts]) {
    const {minX,minZ,maxX,maxZ} = rect;
    if (![minX,minZ,maxX,maxZ].every(Number.isSafeInteger) || minX > maxX || minZ > maxZ) throw new Error("Invalid rect " + id);
  }
  for (const parcel of parcels) {
    fields(parcel, "id name rect ground priority");
    fields(parcel.ground, "y margin maxSlope kitId foundation clear");
    const {y,margin,maxSlope,foundation} = parcel.ground;
    if (![parcel.priority,margin].every(Number.isSafeInteger) || margin<0 || !Number.isFinite(maxSlope) || maxSlope<0 ||
        !["fill","none"].includes(foundation) || (y !== "auto" && (!y || typeof y !== "object" ||
          Object.keys(y).length !== 1 || !Number.isSafeInteger("relative" in y ? y.relative : y.absolute)))) throw new Error("Invalid parcel " + parcel.id);
    const {kitId,clear} = parcel.ground;
    if (kitId !== undefined && !plan.kits.some(k => k.id === kitId)) throw new Error("Unknown kit " + kitId);
    if (clear !== undefined) {
      if (!Array.isArray(clear) || clear.some(c => !["vegetation","surface","fluid"].includes(c))) throw new Error("Invalid clear mask");
      parcel.ground.clear = [...new Set(clear)].sort();
    }
    const a = parcel.rect;
    if (![a.minX-margin,a.minZ-margin,a.maxX+margin,a.maxZ+margin].every(Number.isSafeInteger)) throw new Error("Invalid margin");
    if (parcels.some(({rect:b,id}) => id !== parcel.id && a.minX<=b.maxX && a.maxX>=b.minX &&
        a.minZ<=b.maxZ && a.maxZ>=b.minZ)) throw new Error("Parcel conflict " + parcel.id);
  }
}

function checkPlacements({units,instances,parcels}: SiteManifest) {
  const projects = new Set<string>();
  for (const unit of units) {
    fields(unit, "id name kind projectId parcelId origin territory air");
    if (!unit.projectId.trim() || projects.has(unit.projectId) || !["connector","building","landscape"].includes(unit.kind) ||
        unit.origin.some(n => n % 16) || (unit.parcelId !== undefined && !parcels.some(p => p.id === unit.parcelId))) {
      throw new Error("Invalid Unit " + unit.id);
    }
    projects.add(unit.projectId);
  }
  for (const item of instances) {
    fields(item, "id name content origin rotation territory air");
    hashToBytes(item.content.snapshot);
    if (![0,90,180,270].includes(item.rotation) || !xyz(item.content.size) || item.content.size.some(n => n < 1) ||
        !xyz(item.content.pivot)) throw new Error("Invalid Instance " + item.id);
  }
  const occupied: {id: string; box: Box}[] = [];
  for (const {id,origin,territory,air} of [...units, ...instances]) {
    if (!xyz(origin) || !territory.length || !["keep","clear"].includes(air)) throw new Error("Invalid placement " + id);
    for (const box of territory) {
      checkBox(box);
      const conflict = occupied.find(other => other.id !== id && overlaps(other.box, box));
      if (conflict) throw new Error("Territory conflict " + id + " / " + conflict.id);
      occupied.push({id,box});
    }
  }
}

function checkConnections(plan: SiteManifest) {
  const {units,ports,links} = plan;
  for (const p of ports) {
    fields(p, "id unitId kind box facing floorY clear contract");
    checkBox(p.box);
    const {min,max} = p.box, {w,h} = p.clear;
    const owner = units.find(u => u.id === p.unitId);
    const axis = p.facing.endsWith("x") ? 0 : 2, side = p.facing[0] === "+" ? "max" : "min";
    if (!owner || !["+x","-x","+z","-z"].includes(p.facing) || !["door","bridge","abut","stair"].includes(p.kind) ||
        ![w,h,p.floorY].every(Number.isSafeInteger) || w < 1 || h < 1 || max[2-axis]-min[2-axis]+1 < w ||
        min[1] > p.floorY || p.floorY+h-1 > max[1] || min[axis] !== max[axis] || p.contract !== portContract(p) ||
        !owner.territory.some(b => b[side][axis] === min[axis]+owner.origin[axis] &&
          contains(b,add(min,owner.origin)) && contains(b,add(max,owner.origin)))) throw new Error("Invalid port " + p.id);
  }
  for (const link of links) {
    fields(link, "id a b via bound");
    if (link.bound) { hashToBytes(link.bound.a); hashToBytes(link.bound.b); }
    if (link.a.unitId === link.b.unitId || (link.via && !units.some(u => u.id === link.via && u.kind === "connector")) ||
        (!link.bound && (!endpoint(plan,link.a) || !endpoint(plan,link.b)))) throw new Error("Invalid link " + link.id);
  }
  if (plan.route !== undefined) {
    fields(plan.route,"spawn destination linkId");
    const { spawn, destination, linkId } = plan.route;
    if (!xyz(spawn) || !xyz(destination) || !links.some(link => link.id === linkId)) throw new Error("Invalid site route");
  }
  for (const item of plan.checklist ?? []) {
    fields(item, "unitId runId");
    if (!item.runId.trim() || !units.some(u => u.id === item.unitId)) throw new Error("Invalid checklist entry");
  }
}

export function normalizeManifest(input: SiteManifest): SiteManifest {
  const plan = structuredClone(input);
  fields(plan, "format version id terrain style checklist route " + sets.join(" "));
  if (plan.version !== 1 || plan.format !== "voxel-site" || !plan.id?.trim()) throw new Error("Unsupported SiteManifest");
  checkTerrainBase(plan.terrain);
  checkTerrainOps(plan,sortAndCheckIds(plan));
  checkStyle(plan);
  checkParcels(plan);
  checkPlacements(plan);
  checkConnections(plan);
  return freezeHistoryValue(plan);
}
export const planHash = (plan: SiteManifest) => digest(normalizeManifest(plan));
