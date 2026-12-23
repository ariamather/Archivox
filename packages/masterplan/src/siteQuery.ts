import { AIR } from "../../core/src/sceneValues.ts";
import { add, sub, checkBox, type Box, type XYZ } from "./manifest.ts";
import { observe, sceneTree, summary, type TreeCache } from "./sceneTree.ts";
import { SiteView, type SiteFrame } from "./siteView.ts";
import { proposeLayout } from "./siteStore.ts";

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const budget = 44*1024;
function cursorIndex(cursor=0) {
  if (!Number.isSafeInteger(cursor) || cursor<0) throw new RangeError("Invalid cursor");
  return cursor;
}
export type Sample = {
  target:string | Box;
  view:"summary" | "top" | "slice" | "blocks";
  layer:"self" | "context";
  unitId?:string;
  y?:number;
  cursor?:number;
};

/** A capability over one confirmed pin. Approval and mutation stay on the host's SiteStore. */
export function siteQuery(frame: SiteFrame, cache: TreeCache = new Map(), view = new SiteView(frame)) {
  // Pin each measurement as it is made. Later units may evict it from the shared cache.
  const measures: TreeCache = new Map();
  const {pin,nodes} = sceneTree(frame,cache,measures);
  const revision = {siteRev:pin.siteRev,units:Object.fromEntries(Object.entries(pin.units).map(([id,v]) => [id,v.revision]))};
  const byId = new Map(nodes.map(node => [node.id,node]));
  function lookup(id: string) {
    const node = byId.get(id);
    if (!node) throw new Error("Unknown scene node " + id);
    return node;
  }
  function tree({path,depth=1,cursor}: {path?:string; depth?:number; cursor?:number} = {}) {
    if (![0,1,2].includes(depth)) throw new RangeError("Tree depth must be 0..2");
    const start = lookup(path ?? frame.plan.id);
    const rows = [start];
    let parents = new Set([start.id]);
    for (let d=0; d<depth; d++) {
      const children = nodes.filter(n => n.parent && parents.has(n.parent));
      rows.push(...children);
      parents = new Set(children.map(c => c.id));
    }
    const page = [];
    let i = cursorIndex(cursor);
    let remaining = budget-bytes({...revision,nodes:[],cursor:rows.length});
    for (; i<rows.length; i++) {
      const {id,name,kind,parent,stats} = rows[i];
      const row = {id,name,kind,parent,count:stats?.count,drift:stats?.drift};
      remaining -= bytes(row)+1;
      if (remaining<0) break;
      page.push(row);
    }
    if (remaining<0 && !page.length) throw new RangeError("Site revision or node exceeds tree budget");
    return {...revision,nodes:page,...(i<rows.length && {cursor:i})};
  }
  function inspect({id}: {id:string}) {
    const result = {...revision,node:lookup(id)};
    return bytes(result) <= budget ? result : {...revision,node:{id},truncated:true};
  }
  function sample(request: Sample) {
    const {target,layer,view:mode} = request;
    if (!["summary","slice","blocks","top"].includes(mode) || !["self","context"].includes(layer)) throw new Error("Invalid sample");
    const node = typeof target === "string" ? lookup(target) : undefined;
    const box = typeof target === "string" ? node?.box : target;
    const unit = request.unitId ?? node?.unitId;
    const self = layer === "self" && node && node.unitId === unit && frame.plan.units.find(u => u.id === unit);
    const measured = self ? measures.get(self.id) : undefined;
    if (self && node?.stats && mode === "summary" && (!frame.plan.keepouts.length || !node.stats.count)) {
      const {bounds,...rest} = node.stats;
      return {...revision,summary:{...rest,...(bounds && {bounds:{min:add(bounds.min,self.origin),max:add(bounds.max,self.origin)}})}};
    }
    if (!box || (layer === "self" && !unit)) throw new Error("Sample requires bounds and a self Unit");
    checkBox(box);
    const {min,max} = box;
    const width = max[0]-min[0]+1, length = max[2]-min[2]+1;
    const slice = mode === "slice", y = request.y ?? min[1];
    if (slice && (!Number.isSafeInteger(y) || y<min[1] || y>max[1])) throw new RangeError("Invalid slice Y");
    const volume = width*length*(slice ? 1 : max[1]-min[1]+1);
    if (!Number.isSafeInteger(volume) || (mode === "top" && (width>64 || length>64)) ||
        (mode !== "blocks" && volume>1_048_576)) throw new RangeError("Sample bounds exceed budget");
    if (mode === "top" && self && node?.kind === "unit" && measured?.top && !frame.plan.keepouts.length) {
      return {...revision,top:measured.top.map(({p,state}) => ({p:add(p,self.origin),state,unitId:unit}))};
    }
    const stats = summary(), blocks = [], top = new Map<number,unknown>();
    if (self && node?.stats) stats.drift = node.stats.drift;
    const runs: {start:number;length:number;state:string;unitId:string|null}[] = [];
    const start = cursorIndex(request.cursor);
    let i = mode === "blocks" ? start : 0;
    for (; i<volume; i++) {
      if (mode === "blocks" && (blocks.length === 1024 || i-start === 65536)) break;
      const column = i%(width*length);
      const p: XYZ = [min[0]+i%width,slice ? y : min[1]+Math.floor(i/(width*length)),min[2]+Math.floor(column/width)];
      const cell = view.cell(p);
      if (cell === "unknown") return {...revision,unknown:true,at:p};
      let visible = layer === "context" || cell?.ownerId === unit;
      if (visible && self && (node?.partId || node?.kind === "unowned")) {
        visible = measured!.ownerAt(sub(p,self.origin)) === node.partId;
      }
      const state = visible && cell ? cell.state : AIR, unitId = visible && cell ? cell.ownerId : null;
      if (slice) {
        const last = runs.at(-1);
        if (last && last.unitId === unitId && last.state === state) last.length++;
        else runs.push({start:i,length:1,state,unitId});
      } else if (state !== AIR) {
        if (mode === "summary") observe(stats,p,state);
        if (mode === "top") top.set(column,{p,state,unitId});
        if (mode === "blocks") blocks.push({p,state,unitId});
      }
    }
    if (mode === "summary") return {...revision,summary:stats};
    if (mode === "top") return {...revision,top:[...top.values()]};
    if (slice) return {...revision,y,runs};
    return {...revision,blocks,...(i<volume && {cursor:i})};
  }
  return {tree,inspect,sample,propose:(plan: SiteFrame["plan"]) => proposeLayout(frame,plan)};
}
