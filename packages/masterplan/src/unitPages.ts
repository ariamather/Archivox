import { exportWorkflowState, workflowStateRef } from "../../core/src/historySteps.ts";
import { ScenePage } from "../../core/src/scenePage.ts";
import { scenePageKey, scenePagePosition, type ScenePageCoords } from "../../core/src/renderProtocol.ts";
import type { PartBox, Position, ScenePart } from "../../core/src/parts.ts";
import type { WorkflowSceneState } from "../../core/src/workflow.ts";
import { createPageReader, writePage, writePageDirectory, type PageDirectoryEntry } from "../../project-file/src/pageCodec.ts";
import { writeV6ProjectNamedParts } from "../../project-file/src/v6ProjectHistory.ts";
import { writeWorkflowIndex } from "../../project-file/src/v6Workflow.ts";
import { add, contains, envelope, overlaps, sub, type Box, type UnitEntry, type XYZ } from "./manifest.ts";
import { CARVE, checkUnitSize, sizeOf, type RecordPool, type UnitHead } from "./heads.ts";

export interface Piece { unit:UnitEntry; head:UnitHead; clip:Box }
export function intersection(a:Box,b:Box): Box | undefined {
  if (!overlaps(a,b)) return;
  return {min:a.min.map((n,i)=>Math.max(n,b.min[i])) as XYZ,max:a.max.map((n,i)=>Math.min(n,b.max[i])) as XYZ};
}
export function bounds(unit:UnitEntry,head:UnitHead):Box {
  return {min:unit.origin,max:add(unit.origin,sub(sizeOf(head.project.manifest),[1,1,1]))};
}
const xyz = ({x,y,z}:Position):XYZ => [x,y,z];
const pos = ([x,y,z]:XYZ):Position => ({x,y,z});
const shift = (box:Box,by:XYZ):Box => ({min:sub(box.min,by),max:sub(box.max,by)});

async function pageRoot(pool:RecordPool,pieces:Piece[],out:UnitEntry) {
  type Input = {piece:Piece; ref?:PageDirectoryEntry; clear:boolean};
  const pages = new Map<string,{coords:ScenePageCoords;inputs:Input[]}>();
  for (const piece of pieces) {
    const {head,unit,clip} = piece, {project} = head;
    const clear = unit.air==="clear" && out.air==="keep";
    const local = shift(clip,unit.origin);
    const refs = new Map<string,PageDirectoryEntry>();
    const reader = createPageReader(project.readRecord);
    for await (const ref of reader.readDirectory(project.manifest.currentRoot)) refs.set(scenePageKey(ref),ref);
    const delta = sub(unit.origin,out.origin).map(n=>n/16);
    function include(p:ScenePageCoords) {
      const coords = {px:p.px+delta[0],py:p.py+delta[1],pz:p.pz+delta[2]};
      const key = scenePageKey(coords);
      let row = pages.get(key);
      if (!row) pages.set(key,row={coords,inputs:[]});
      row.inputs.push({piece,ref:refs.get(scenePageKey(p)),clear});
    }
    if (clear) {
      for (let px=Math.floor(local.min[0]/16);px<=Math.floor(local.max[0]/16);px++)
        for (let py=Math.floor(local.min[1]/16);py<=Math.floor(local.max[1]/16);py++)
          for (let pz=Math.floor(local.min[2]/16);pz<=Math.floor(local.max[2]/16);pz++) include({px,py,pz});
    } else for (const ref of refs.values()) {
      if (overlaps(local,{min:xyz(scenePagePosition(ref,0)),max:xyz(scenePagePosition(ref,4095))})) include(ref);
    }
  }
  const entries: PageDirectoryEntry[] = [];
  for (const {coords,inputs} of pages.values()) {
    const first = add(xyz(scenePagePosition(coords,0)),out.origin);
    const {ref,piece,clear} = inputs[0];
    if (inputs.length===1 && !clear && ref && contains(piece.clip,first) && contains(piece.clip,add(first,[15,15,15]))) {
      entries.push({...coords,page:ref.page});
      continue;
    }
    const page = new ScenePage(coords);
    for (const {piece:{unit,head,clip},ref,clear} of inputs) {
      const source = ref && head.root.pageAt(ref.px,ref.py,ref.pz);
      for (let i=0;i<4096;i++) {
        const p = add(first,[i&15,i>>8,(i>>4)&15]);
        if (!contains(clip,p)) continue;
        const block = source?.blockAt(i);
        if (block) page.set(i,block.state,block.entity);
        else if (clear && unit.territory.some(b=>contains(b,p))) page.set(i,CARVE,undefined);
      }
    }
    const sealed = page.seal();
    if (sealed) entries.push({...coords,page:(await writePage(sealed.view.exportSnapshot(),pool.intern))!});
  }
  return writePageDirectory(entries,pool.intern);
}

/** Only current geometry and ownership travel. Prior approval, run and shell locks remain in the archive. */
function projectMetadata(pieces:Piece[],out:UnitEntry) {
  const workflow: WorkflowSceneState = {guides:[],ownership:[]}, parts:ScenePart[] = [];
  for (const {unit,head,clip} of pieces) {
    const local = shift(clip,unit.origin), delta = sub(out.origin,unit.origin);
    const id = (key:string) => pieces.length===1 ? key : encodeURIComponent(unit.id)+"/"+key;
    const move = (p:Position) => pos(sub(xyz(p),delta));
    function crop(box:PartBox) {
      const b = intersection({min:xyz(box.min),max:xyz(box.max)},local);
      return b ? [{min:pos(sub(b.min,delta)),max:pos(sub(b.max,delta))}] : [];
    }
    const {guides,ownership} = exportWorkflowState(head.metadata.workflow);
    for (const guide of guides) {
      const boxes = guide.boxes.flatMap(crop);
      if (!boxes.length) continue;
      const {loftProfile,roofProfile,...geometry} = guide;
      workflow.guides.push({...geometry,guideId:id(guide.guideId),boxes,...(guide.parentId && {parentId:id(guide.parentId)})});
    }
    for (const record of ownership) {
      const spans = record.spans.flatMap(span=>{
        const {x,y,z} = span.start, left = Math.max(x,local.min[0]);
        const length = Math.min(x+span.length,local.max[0]+1)-left;
        if (length<=0 || !contains(local,[left,y,z])) return [];
        for (const layer of span.under) if (layer.partId) layer.partId = id(layer.partId);
        return [{...span,start:move({x:left,y,z}),length}];
      });
      if (spans.length) workflow.ownership.push({...record,spans,partId:id(record.partId),guideId:id(record.guideId)});
    }
    for (const part of head.metadata.parts.values()) {
      const [box] = crop(part);
      if (!box) continue;
      const boxes = part.boxes?.flatMap(crop), cells = part.cells?.filter(p=>contains(local,xyz(p))).map(move);
      if (part.manual && !boxes?.length && !cells?.length) continue;
      parts.push({...part,...box,id:id(part.id),...(part.parent && {parent:id(part.parent)}),...(boxes && {boxes}),...(cells && {cells})});
    }
  }
  return {parts,workflow};
}

export async function newHead(pool:RecordPool,pieces:Piece[],out:UnitEntry) {
  const {max} = envelope(pieces.map(p=>p.clip));
  const [width,height,length] = add(sub(max,out.origin),[1,1,1]);
  const size = {width,height,length};
  checkUnitSize(size);
  const {parts,workflow} = projectMetadata(pieces,out);
  // Validate retained spans even when their last guide was clipped away.
  const index = (workflow.guides.length || workflow.ownership.length) && await writeWorkflowIndex(workflowStateRef(workflow),pool.intern);
  const root = await pageRoot(pool,pieces,out);
  const named = parts.length && await writeV6ProjectNamedParts(parts,size,pool.intern);
  const project = await pool.withManifest({
    format:"VOXPROJ6",version:6,mode:"full",title:out.name,baseTitle:out.name,sourceProjectId:out.projectId,sourceRevision:0,
    size,origin:[0,0,0],expandable:false,baseId:out.projectId+":0",baseRoot:root,currentRoot:root,
    cursor:0,latestVersion:0,revision:0,blockRevision:0,redo:0,headEditId:null,latestEditId:null,
    ...(named && {baseParts:named,parts:named}),...(index && {baseWorkflowIndex:index,workflowIndex:index}),
  });
  return pool.head(project);
}
