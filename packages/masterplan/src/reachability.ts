import type { SceneBlock } from "../../core/src/index.ts";
import { AIR } from "../../core/src/sceneValues.ts";
import { add, contains, endpoint, envelope, stale, sub, type PortDecl, type SiteManifest, type SiteRoute, type XYZ } from "./manifest.ts";
import type { SiteView } from "./siteView.ts";

export type PortIssue = {code: "PORT_MISMATCH" | "PORT_BLOCKED"; linkId: string};
const directions: Record<PortDecl["facing"],XYZ> = {"+x":[1,0,0],"-x":[-1,0,0],"+z":[0,0,1],"-z":[0,0,-1]};
type End = NonNullable<ReturnType<typeof endpoint>>;

function matchingFaces(a: End, b: End, via?: string) {
  if (a.port.clear.w!==b.port.clear.w || a.port.clear.h!==b.port.clear.h) return false;
  if (via) {
    // A connector can turn or change elevation between its two openings.
    const width = ({box,facing}: PortDecl) => {
      const axis = facing.endsWith("x") ? 2 : 0;
      return box.max[axis]-box.min[axis];
    };
    const height = ({box}: PortDecl) => box.max[1]-box.min[1];
    return width(a.port)===width(b.port) && height(a.port)===height(b.port);
  }
  const step = directions[a.port.facing], back = directions[b.port.facing];
  return step.every((d,i)=>d===-back[i]) && (["min","max"] as const).every(corner=>{
    const contact = add(add(a.unit.origin,a.port.box[corner]),step);
    const opposite = add(b.unit.origin,b.port.box[corner]);
    return contact.every((v,i)=>v===opposite[i]);
  });
}

function lane(view: SiteView, {port,unit}: End) {
  const start = add(port.box.min,unit.origin);
  start[1] = port.floorY + unit.origin[1];
  const axis = port.facing.endsWith("x") ? 2 : 0;
  for (let w = 0; w < port.clear.w; w++) for (let h = 0; h < port.clear.h; h++) {
    const p: XYZ = [...start];
    p[axis] += w;
    p[1] += h;
    const cell = view.cell(p);
    if (cell === "unknown" || (cell && cell.state !== AIR)) return;
  }
  return {feet:start, outside:add(start,directions[port.facing])};
}

/** Inspect one leg in local coordinates. Clipping to its owner prevents a path around a broken bridge. */
function walk(view: SiteView, ownerId: string, from: XYZ, to: XYZ) {
  const owner = view.entries.find(e => e.id === ownerId)!;
  const {min,max} = envelope([...owner.territory,{min:from,max:from},{min:to,max:to}]);
  min[1]--;
  max[1]++;
  const [width,height,length] = add(sub(max,min),[1,1,1]);
  const blocks: SceneBlock[] = [];
  const entry = sub(from,min), goal = sub(to,min);
  const same = entry.every((v,i) => v === goal[i]);
  if (width*height*length > 8_000_000) throw new RangeError("Circulation inspection too large " + ownerId);
  for (let y=0; y<height; y++) for (let z=0; z<length; z++) for (let x=0; x<width; x++) {
    const p = add(min,[x,y,z]);
    if (!(x === entry[0] && z === entry[2] || x === goal[0] && z === goal[2]) &&
        !owner.territory.some(box => contains(box,p) || contains(box,add(p,[0,1,0])))) continue;
    const cell = view.cell(p);
    if (cell === "unknown") return false;
    if (cell && cell.state !== AIR) blocks.push({x,y,z,state:cell.state});
  }
  if (same) return blocks.some(b => b.x === entry[0] && b.z === entry[2] && b.y === entry[1]-1);
  if (view.frame.circulation) return view.frame.circulation(blocks,{width,height,length},entry,goal);

  // Standalone fallback for full cubes. Never treat an unknown page as a route.
  const key = (x:number,y:number,z:number) => (y*length+z)*width+x;
  const solid = new Set(blocks.map(({x,y,z}) => key(x,y,z)));
  const stands = (x:number,y:number,z:number) => x>=0 && x<width && z>=0 && z<length && y>0 && y+1<height &&
    solid.has(key(x,y-1,z)) && !solid.has(key(x,y,z)) && !solid.has(key(x,y+1,z));
  if (!stands(...entry)) return false;
  const queue = [entry], seen = new Set([key(...entry)]);
  for (const [x,y,z] of queue) {
    if (key(x,y,z) === key(...goal)) return true;
    for (const [dx,,dz] of Object.values(directions)) for (const rise of [0,1,-1]) {
      const next: XYZ = [x+dx,y+rise,z+dz];
      if (!stands(...next) || seen.has(key(...next)) || (rise && solid.has(key(rise>0 ? x : x+dx,y+2+(rise<0 ? -1 : 0),rise>0 ? z : z+dz)))) continue;
      queue.push(next);
      seen.add(key(...next));
    }
  }
  return false;
}

function feet({ unit, port }: End) {
  return add(unit.origin, [port.box.min[0], port.floorY, port.box.min[2]]);
}

export function siteEntrance(plan: SiteManifest) {
  const door = plan.ports.find(p => p.kind === "door");
  return plan.route?.spawn ?? (door && feet(endpoint(plan, { unitId: door.unitId, portId: door.id })!));
}

/** Explicit destinations survive exchange. Older plans use the entrance and the receiving door or port. */
export function deliveryRoute(plan: SiteManifest, spawn = siteEntrance(plan)): SiteRoute | undefined {
  if (!spawn) return;
  if (plan.route) return { ...plan.route, spawn };
  const owner = plan.units.find(u => u.territory.some(box => contains(box, spawn)));
  const entrance = plan.ports.find(p => p.kind === "door")?.unitId;
  const source = owner && plan.links.some(link => [link.a.unitId,link.b.unitId].includes(owner.id)) ? owner.id : entrance;
  for (const link of plan.links) {
    const target = link.a.unitId === source ? link.b : link.b.unitId === source ? link.a : undefined;
    if (!target) continue;
    const end = endpoint(plan, target);
    if (!end || end.port.kind === "abut") continue;
    const door = plan.ports.find(p => p.unitId === target.unitId && p.kind === "door" && p.id !== target.portId);
    return { spawn, destination: feet({ ...end, port: door ?? end.port }), linkId: link.id };
  }
}

/** Optional route adds the entrance and destination legs to the seam checks. */
export function checkReachability(view: SiteView, route?: SiteRoute): PortIssue[] {
  const {plan} = view.frame;
  const issues: PortIssue[] = [];
  if (route && !plan.links.some(l => l.id === route.linkId)) return [{code:"PORT_MISMATCH",linkId:route.linkId}];
  for (const link of plan.links) {
    const linkId = link.id;
    const a = endpoint(plan,link.a), b = endpoint(plan,link.b);
    if (!a || !b || stale(plan,link)) { issues.push({code:"PORT_MISMATCH",linkId}); continue; }
    if (!matchingFaces(a,b,link.via)) {
      issues.push({code:"PORT_MISMATCH",linkId});
      continue;
    }
    if (a.port.kind === "abut" || b.port.kind === "abut") {
      if (a.port.kind !== b.port.kind || link.via) issues.push({code:"PORT_MISMATCH",linkId});
      // Contact is structural only. It can never certify a walkable route.
      else if (route?.linkId === linkId) issues.push({code:"PORT_BLOCKED",linkId});
      continue;
    }
    const left = lane(view,a), right = lane(view,b);
    if (!left || !right) { issues.push({code:"PORT_BLOCKED",linkId}); continue; }
    const via = plan.units.find(u => u.id === link.via);
    const aligned = via ? [left.outside,right.outside].every(p => via.territory.some(box => contains(box,p))) :
      left.outside.every((v,i) => v === right.feet[i] && right.outside[i] === left.feet[i]);
    if (!aligned) { issues.push({code:"PORT_MISMATCH",linkId}); continue; }
    if (!walk(view,link.via ?? a.unit.id,left.feet,right.feet)) {
      issues.push({code:"PORT_BLOCKED",linkId});
      continue;
    }
    if (route?.linkId !== linkId) continue;
    const reverse = b.unit.territory.some(box => contains(box,route.spawn));
    const start = reverse ? route.destination : route.spawn, finish = reverse ? route.spawn : route.destination;
    if (!a.unit.territory.some(box => contains(box,start)) || !b.unit.territory.some(box => contains(box,finish)) ||
        !walk(view,a.unit.id,start,left.feet) || !walk(view,b.unit.id,right.feet,finish)) {
      issues.push({code:"PORT_BLOCKED",linkId});
    }
  }
  return issues;
}
