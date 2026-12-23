import { sha256Hex } from "@voxel/project-file/v6Records";
import { freezeHistoryValue } from "../../core/src/historySteps.ts";
import { AIR } from "../../core/src/sceneValues.ts";
import { stalePartInput } from "./siteStyle.ts";
import { CARVE, checkUnitSize, solid, UNIT_AXIS_LIMIT, type UnitHead } from "./heads.ts";
import { add, digest, envelope, stale, type Box, type XYZ } from "./manifest.ts";
import { binding, mappedBox, pin, type SiteFrame } from "./siteView.ts";

export interface Summary { count:number; bounds?:Box; materials:Record<string,number>; drift:number }
export function summary(): Summary { return {count:0,materials:{},drift:0}; }
export function observe(stats: Summary, p: XYZ, state: string) {
  if (!solid(state)) return;
  stats.count++;
  stats.materials[state] = (stats.materials[state] ?? 0)+1;
  const box = stats.bounds ??= {min:[...p],max:[...p]};
  for (let i=0; i<3; i++) {
    box.min[i] = Math.min(box.min[i],p[i]);
    box.max[i] = Math.max(box.max[i],p[i]);
  }
}

const driftState = (state = AIR) => state === CARVE ? AIR : state;
function measure({root,metadata}: UnitHead) {
  const all = summary(), unowned = summary();
  const parts: Record<string,Summary> = Object.create(null);
  const rows = new Map<number, {x:number; end:number; partId:string}[]>();
  const top = new Map<number,{p:XYZ;state:string}>();
  for (const record of metadata.workflow.ownership) {
    const stats = parts[record.partId] = summary();
    for (const {start,length,state,entityHash} of record.spans) {
      const {x,y,z} = start;
      const key = y*UNIT_AXIS_LIMIT+z;
      let row = rows.get(key);
      if (!row) rows.set(key,row=[]);
      row.push({x,end:x+length,partId:record.partId});
      for (let i=x; i<x+length; i++) {
        const block = root.blockAt(i,y,z);
        if (driftState(block?.state) !== driftState(state) || (block?.entity && sha256Hex(block.entity)) !== entityHash) {
          stats.drift++;
          all.drift++;
        }
      }
    }
  }
  const ownerAt = ([x,y,z]: XYZ) => rows.get(y*UNIT_AXIS_LIMIT+z)?.find(span => span.x <= x && x < span.end)?.partId;
  root.forEachBlock(({x,y,z,state}) => {
    if (!solid(state)) return;
    const p: XYZ = [x,y,z], owner = ownerAt(p);
    observe(all,p,state);
    observe(owner === undefined ? unowned : parts[owner],p,state);
    const key = x*UNIT_AXIS_LIMIT+z;
    if (top.size <= 4096 && (top.get(key)?.p[1] ?? -1)<y) top.set(key,{p,state});
  });
  return freezeHistoryValue({all,unowned,parts,ownerAt,top:top.size <= 4096 ? [...top.values()] : undefined});
}
export type TreeCache = Map<string,ReturnType<typeof measure>>;
export interface SceneNode {
  id:string;
  parent?:string;
  kind:"site" | "unit" | "instance" | "port" | "part" | "guide" | "unowned";
  name:string;
  stats?:Summary;
  detail:unknown;
  box?:Box;
  unitId?:string;
  partId?:string;
}
export const measurementKey = (head: UnitHead) => head.project.manifest.currentRoot.hash + ":" + digest(head.metadata.workflow.ownership);
const path = (...ids: string[]) => ids.map(encodeURIComponent).join("/");
export function sceneTree(frame: SiteFrame, cache: TreeCache = new Map(), byUnit?: TreeCache) {
  const {plan,heads} = frame, revision = pin(frame);
  const nodes: SceneNode[] = [{id:plan.id,kind:"site",name:frame.name ?? plan.id,detail:{style:plan.style,checklist:plan.checklist}}];
  for (const unit of plan.units) {
    const {id,origin} = unit, head = heads[id], {workflow,parts} = head.metadata;
    checkUnitSize(head.project.manifest.size);
    const key = measurementKey(head);
    let measured = cache.get(key);
    if (!measured) {
      measured = measure(head);
      if (cache.size >= 256) cache.delete(cache.keys().next().value!);
      cache.set(key,measured);
    }
    byUnit?.set(id,measured);
    const invalid = plan.links.filter(link => link.via === id && stale(plan,link));
    // A current-only archive can project a different manifest for the same scene.
    const {root,...contract} = binding(frame,id);
    nodes.push({id,unitId:id,parent:plan.id,kind:"unit",name:unit.name,box:envelope(unit.territory),stats:measured.all,
      detail:{...unit,...contract,stale:!!invalid.length,style:plan.style}});
    for (const record of workflow.ownership) {
      const guide = workflow.metadata.guides.find(g => g.guideId === record.guideId);
      const stats = measured.parts[record.partId], part = path(id,"part",record.partId);
      const changed = stalePartInput(frame,id,record);
      nodes.push({id:part,parent:id,unitId:id,kind:"part",partId:record.partId,name:record.partId,stats,
        box:stats.bounds && mappedBox(unit,stats.bounds),detail:{inputHash:record.inputHash,stale:stats.drift>0 || !!changed}});
      if (guide) nodes.push({id:path(id,"part",record.partId,guide.guideId),parent:part,unitId:id,kind:"guide",
        name:guide.name,detail:guide,box:guide.boxes.length ? envelope(guide.boxes.map(({min,max}) =>
          mappedBox(unit,{min:[min.x,min.y,min.z],max:[max.x,max.y,max.z]}))) : undefined});
    }
    for (const part of parts.values()) if (part.manual) {
      const {min,max} = part;
      nodes.push({id:path(id,"manual",part.id),parent:id,unitId:id,kind:"part",name:part.name,detail:part,
        box:{min:add([min.x,min.y,min.z],origin),max:add([max.x,max.y,max.z],origin)}});
    }
    const stats = measured.unowned;
    nodes.push({id:path(id,"unowned"),parent:id,unitId:id,kind:"unowned",name:"unowned",stats,
      box:stats.bounds && mappedBox(unit,stats.bounds),detail:{}});
  }
  for (const entry of plan.instances) nodes.push({id:entry.id,parent:plan.id,unitId:entry.id,kind:"instance",name:entry.name,
    detail:entry,box:envelope(entry.territory)});
  for (const port of plan.ports) {
    const owner = plan.units.find(u => u.id === port.unitId)!;
    nodes.push({id:port.id,parent:plan.id,unitId:port.unitId,kind:"port",name:port.id,box:mappedBox(owner,port.box),detail:port});
  }
  return {pin:revision,nodes};
}
