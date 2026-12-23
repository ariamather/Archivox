import { freezeHistoryValue } from "../../core/src/historySteps.ts";
import { digest, type SiteStyle } from "./manifest.ts";
import type { SiteFrame } from "./siteView.ts";

/** Dependencies come from the part's program inputs. No dirty flags or copies of accepted hashes. */
export interface PartDependencies {
  readonly inputHash:string;
  readonly roles?:readonly string[];
  readonly layout?:boolean;
}
export function unitInputs(frame:SiteFrame,unitId:string) {
  const {style,units} = frame.plan, unit = units.find(u=>u.id===unitId);
  if (!unit) throw new Error("Unknown Unit " + unitId);
  const {grid,floorElevations} = style, [x,y,z] = unit.origin;
  const layout: Pick<SiteStyle,"grid"|"floorElevations"> = {};
  if (grid) layout.grid = {...grid,originX:grid.originX-x,originZ:grid.originZ-z};
  if (floorElevations) layout.floorElevations = floorElevations.map(h=>h-y);
  const palette = style.palette && frame.palettes?.[style.palette];
  return freezeHistoryValue({layout,...(palette && {palette})});
}

/** Pass the filtered palette to scoped_v2, which hashes every role supplied to a part. */
export function resolvePartInputs(frame:SiteFrame,unitId:string,dependencies:PartDependencies) {
  return resolveInputs(unitInputs(frame,unitId),dependencies);
}

type UnitInputs = ReturnType<typeof unitInputs>;
function resolveInputs(unit: UnitInputs, dependencies: PartDependencies) {
  const ids = new Set(dependencies.roles);
  const roles = unit.palette?.roles.filter(r=>ids.has(r.roleId)) ?? [];
  if (ids.size!==roles.length) return;
  const inputs = {
    ...(ids.size>0 && {palette:{catalogHash:unit.palette!.catalogHash,roles}}),
    ...(dependencies.layout && {layout:unit.layout}),
  };
  const {inputHash} = dependencies;
  return freezeHistoryValue({...inputs,inputHash:ids.size || dependencies.layout ? digest([inputHash,inputs]) : inputHash});
}

export function partInputs(frame:SiteFrame,unitId:string,dependencies:PartDependencies) {
  const inputs = resolvePartInputs(frame,unitId,dependencies);
  if (!inputs) throw new Error("Missing Site palette role for " + unitId);
  return inputs;
}

/** Keep the program digest and its declared Site inputs in the existing 256-character ownership
 * label. Long or dynamic role lists bind the entire palette. No separate dirty state to migrate. */
export function siteInputHash(unit: UnitInputs, inputHash: string, roles: string[]) {
  const names = roles.join(",");
  const key = names.length > 120 ? "*" : names;
  const dependencies = { inputHash, layout:true, roles:key === "*" ? unit.palette?.roles.map(r=>r.roleId) : roles };
  return `site:${inputHash}:${key}:${resolveInputs(unit,dependencies)!.inputHash}`;
}

export function stalePartInput(frame: SiteFrame, id: string, { partId,inputHash }: { partId:string; inputHash:string }) {
  const deps = frame.partDependencies?.(id,partId);
  if (deps) return resolvePartInputs(frame,id,deps)?.inputHash !== inputHash;
  if (!inputHash.startsWith("site:")) return false;
  const [,program,key,accepted] = inputHash.split(":");
  const unit = unitInputs(frame,id);
  const roles = key === "*" ? unit.palette?.roles.map(r=>r.roleId) : key ? key.split(",") : [];
  return resolveInputs(unit,{ inputHash:program,layout:true,roles })?.inputHash !== accepted;
}
