import { useState, type FormEvent } from "react";
import { bindWorkflowPalette } from "@voxel/workflow-kernel/workflowPalette";
import { freezeSiteStyle, proposeLayout, stalePartInput } from "../../../../packages/masterplan/src/index.ts";
import type { BuildContext } from "../buildContext.ts";
import { starterMaterials } from "../workflowStarter.ts";
import type { WorkspaceProps } from "./SiteUnits.tsx";

export function StylePanel({ site,store,catalog }: WorkspaceProps & { catalog?: BuildContext["blockCatalog"] }) {
  const frame = store.frame, { plan } = frame, { style } = plan;
  const binding = style.palette && frame.palettes?.[style.palette];
  const [roles,update] = useState(() => binding ? binding.roles.map(({ roleId,state })=>[roleId,state])
    : ["@wall","@roof"].map(role=>[role,starterMaterials[role]]));
  const dirty = plan.units.flatMap(unit=>frame.heads[unit.id].metadata.workflow.ownership
    .filter(record=>stalePartInput(frame,unit.id,record)).map(record=>unit.name+" / "+record.partId));
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const n = (key: string) => Number(data.get(key));
    site.change(async next=>{
      const entries = roles.map(([id,state])=>[id.trim(),state.trim()]);
      const palette = await bindWorkflowPalette({ roles:entries.map(([id])=>id) },Object.fromEntries(entries),catalog);
      const floors = String(data.get("floors")).trim();
      const assets = freezeSiteStyle(palette,{
        grid:{ stride:n("stride"),postWidth:n("post"),originX:n("x"),originZ:n("z") },
        ...(floors && { floorElevations:floors.split(/[，,\s]+/).map(Number) }),
      });
      await next.approve(proposeLayout(next.frame,{ ...plan,style:assets.style }),{},assets);
    });
  }
  return <form className="site-stack" onSubmit={submit}>
    <h3>共享色板</h3>
    <p className="subtle">工作流默认使用同名角色。改色后保留已建内容，标出需要重建的部件。</p>
    {roles.map(([id,state],i)=><div className="site-row site-role" key={i}>
      <input aria-label={"角色 "+(i+1)} value={id} required placeholder="@wall"
        onChange={e=>update(roles.map((row,j)=>i===j ? [e.target.value,state] : row))} />
      <input aria-label={"材料 "+(id || i+1)} value={state} placeholder="minecraft:stone" required
        onChange={e=>update(roles.map((row,j)=>i===j ? [id,e.target.value] : row))} />
      <button type="button" aria-label={"移除 "+id} disabled={roles.length===1} onClick={()=>update(roles.filter((_,j)=>i!==j))}>×</button>
    </div>)}
    <button type="button" onClick={()=>update([...roles,["",""]])}>添加角色</button>
    <h3>开间与楼层</h3>
    <div className="site-fields">
      <label>开间 <input name="stride" type="number" min={1} defaultValue={style.grid?.stride ?? 4} required /></label>
      <label>柱宽 <input name="post" type="number" min={1} defaultValue={style.grid?.postWidth ?? 1} required /></label>
      <label>原点 X <input name="x" type="number" defaultValue={style.grid?.originX ?? 0} required /></label>
      <label>原点 Z <input name="z" type="number" defaultValue={style.grid?.originZ ?? 0} required /></label>
    </div>
    <label>世界楼层标高 <input name="floors" placeholder="64, 68, 72" defaultValue={style.floorElevations?.join(", ")} /></label>
    <button className="primary">应用共享风格</button>
    <output>已标脏 {dirty.length} 个部件</output>
    {dirty.map((part,i)=><em key={i}>{part}</em>)}
  </form>;
}
