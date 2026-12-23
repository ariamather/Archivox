import { add, bindLink, checkBox, contains, envelope, overlaps, portContract, stale, sub,
  type Box, type PortDecl, type SiteManifest, type UnitEntry, type XYZ } from "./manifest.ts";
import { SiteStore } from "./siteStore.ts";
import { bounds, intersection, newHead, type Piece } from "./unitPages.ts";

export interface NewUnit { id:string; name?:string; projectId?:string }
export interface UnitCut extends NewUnit { box:Box }
interface Output { unit: UnitEntry; pieces: Piece[] }
const volume = ({min,max}:Box) => min.reduce((n,x,i)=>n*(max[i]-x+1),1);

function output(next:NewUnit,territory:Box[],pieces:Piece[]): Output {
  const parent = pieces[0].unit;
  const origin = envelope(pieces.map(p=>p.clip)).min.map(v=>Math.floor(v/16)*16) as XYZ;
  const unit:UnitEntry = {...parent,origin,territory,id:next.id,name:next.name ?? next.id,projectId:next.projectId ?? next.id};
  if (pieces.length>1) {
    if (pieces.some(p=>p.unit.parcelId!==parent.parcelId)) delete unit.parcelId;
    // A larger project box must not clear previously out-of-bounds ordinary air.
    unit.air = "keep";
  }
  return {unit,pieces};
}

function abut(plan:SiteManifest,a:UnitEntry,b:UnitEntry) {
  for (const left of a.territory) for (const right of b.territory) for (const axis of [0,2]) {
    if (left.max[axis]+1!==right.min[axis]) continue;
    const step:XYZ = [0,0,0];
    step[axis] = 1;
    const face = intersection(left,{min:sub(right.min,step),max:sub(right.max,step)});
    if (!face) continue;
    const link = "abut-"+plan.links.length+"-"+a.id+"-"+b.id;
    function port(unit:UnitEntry,side:"+"|"-",at:Box) {
      const box = {min:sub(at.min,unit.origin),max:sub(at.max,unit.origin)};
      const id = link+side;
      const p: Omit<PortDecl,"contract"> = {id,unitId:unit.id,kind:"abut",box,floorY:box.min[1],
        facing:axis===0 ? (side==="+" ? "+x":"-x") : (side==="+" ? "+z":"-z"),
        clear:{w:box.max[2-axis]-box.min[2-axis]+1,h:box.max[1]-box.min[1]+1}};
      plan.ports.push({...p,contract:portContract(p)});
      return {unitId:unit.id,portId:id};
    }
    const first = port(a,"+",face), second = port(b,"-",{min:add(face.min,step),max:add(face.max,step)});
    plan.links.push(bindLink(plan,{id:link,a:first,b:second}));
  }
}

function rewire(plan: SiteManifest, before: SiteManifest, ids:Set<string>, units:UnitEntry[]) {
  const retired = new Set<string>();
  plan.links = plan.links.filter(({a,b})=>{
    if (!ids.has(a.unitId) || !ids.has(b.unitId)) return true;
    retired.add(a.portId);
    retired.add(b.portId);
    return false;
  });
  plan.ports = plan.ports.filter(p=>!retired.has(p.id));
  for (const p of plan.ports) if (ids.has(p.unitId)) {
    const old = before.units.find(u=>u.id===p.unitId)!;
    const unit = units.find(u=>u.territory.some(b=>contains(b,add(p.box.min,old.origin)) && contains(b,add(p.box.max,old.origin))));
    if (!unit) throw new Error("Cut crosses port " + p.id);
    const delta = sub(old.origin,unit.origin);
    p.unitId = unit.id;
    p.box = {min:add(p.box.min,delta),max:add(p.box.max,delta)};
    p.floorY += delta[1];
    p.contract = portContract(p);
  }
  plan.links = plan.links.map(link=>{
    if (link.via && ids.has(link.via)) {
      if (units.length!==1 || units[0].kind!=="connector") throw new Error("Cannot split linked connector " + link.via);
      link.via = units[0].id;
    }
    if (!ids.has(link.a.unitId) && !ids.has(link.b.unitId)) return link;
    const valid = !stale(before,link);
    for (const end of [link.a,link.b]) if (ids.has(end.unitId)) {
      const port = plan.ports.find(p=>p.id===end.portId);
      if (port) end.unitId = port.unitId;
    }
    return valid && link.bound ? bindLink(plan,link) : link;
  });
  for (const a of units) for (const b of units) if (a!==b) abut(plan,a,b);
}

/** An offline operation returns a new branch. The archived pin is read-only and has no layout undo edge. */
async function replace(store:SiteStore,ids:Set<string>,outputs:Output[],active:ReadonlySet<string>) {
  const frame = store.frame;
  function checkIdle() {
    for (const id of ids) if (active.has(id)) throw new Error("Active run for " + id);
    if (frame!==store.frame) throw new Error("Stale Site");
  }
  checkIdle();
  const plan = structuredClone(frame.plan), units = outputs.map(o=>o.unit);
  for (const u of units) if (plan.units.some(old=>old.id===u.id || old.projectId===u.projectId)) throw new Error("Expected new Unit " + u.id);
  plan.units = [...plan.units.filter(u=>!ids.has(u.id)),...units];
  if (plan.checklist) plan.checklist = plan.checklist.filter(item=>!ids.has(item.unitId));
  rewire(plan,frame.plan,ids,units);
  const heads = {...frame.heads};
  for (const {unit,pieces} of outputs) heads[unit.id] = await newHead(store.pool,pieces,unit);
  checkIdle();
  const snapshots = store.snapshots();
  const archive = "archive/"+frame.siteRev+"/"+[...ids].join("+");
  if (snapshots.has(archive)) throw new Error("Existing archive " + archive);
  snapshots.set(archive,frame);
  return {store:new SiteStore({...frame,plan,heads,siteRev:frame.siteRev+1},store.pool,snapshots),archive};
}

/** Inclusive site-space X/Z partitions. Ports in v1 have horizontal normals. */
export async function splitUnit(store:SiteStore,unitId:string,cuts:UnitCut[],active:ReadonlySet<string>) {
  const {plan,heads} = store.frame, unit = plan.units.find(u=>u.id===unitId);
  if (!unit || cuts.length<2) throw new Error("Invalid split");
  const head = heads[unitId], extent = bounds(unit,head);
  const outputs = cuts.map((cut,i)=>{
    checkBox(cut.box);
    if (cuts.slice(0,i).some(other=>overlaps(other.box,cut.box))) throw new Error("Overlapping cuts");
    const territory = unit.territory.flatMap(b=>intersection(b,cut.box) ?? []);
    const clip = intersection(extent,cut.box);
    if (!territory.length || !clip) throw new Error("Empty cut " + cut.id);
    return output(cut,territory,[{unit,head,clip}]);
  });
  for (const b of unit.territory) {
    let covered = 0;
    for (const {box} of cuts) {
      const piece = intersection(b,box);
      if (!piece) continue;
      if (piece.min[1]!==b.min[1] || piece.max[1]!==b.max[1]) throw new Error("Vertical abut is unsupported");
      covered += volume(piece);
    }
    if (covered!==volume(b)) throw new Error("Incomplete cut coverage");
  }
  return replace(store,new Set([unitId]),outputs,active);
}

export async function mergeUnits(store:SiteStore,unitIds:string[],next:NewUnit,active:ReadonlySet<string>) {
  const {plan,heads} = store.frame, ids = new Set(unitIds);
  const units = plan.units.filter(u=>ids.has(u.id));
  if (units.length<2 || units.length!==unitIds.length) throw new Error("Invalid merge");
  const pieces = units.map(unit=>({unit,head:heads[unit.id],clip:bounds(unit,heads[unit.id])}));
  return replace(store,ids,[output(next,units.flatMap(u=>u.territory),pieces)],active);
}
