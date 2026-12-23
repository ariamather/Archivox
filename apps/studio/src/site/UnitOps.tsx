import { useState } from "react";
import { envelope, mergeUnits, splitUnit, type UnitEntry } from "../../../../packages/masterplan/src/index.ts";
import type { WorkspaceProps } from "./SiteUnits.tsx";

export function UnitOps({ site, store, unit }: WorkspaceProps & { unit: UnitEntry }) {
  const { min,max } = envelope(unit.territory);
  const [axis,choose] = useState(0);
  const [other,select] = useState("");
  const start = min[axis], end = max[axis];
  const candidates = store.frame.plan.units.filter(u=>u.id!==unit.id);
  return <details>
    <summary>离线拆分与合并</summary>
    <p>目标单元须先归档工作流。原版保存在命名快照中，新单元从当前内容开始记录历史。</p>
    <form className="site-row" onSubmit={event=>{
      event.preventDefault();
      const at = Number(new FormData(event.currentTarget).get("at"));
      const cuts = ["A","B"].map((suffix,i) => {
        const box = structuredClone({ min,max });
        if (i) box.min[axis] = at;
        else box.max[axis] = at-1;
        return { id:crypto.randomUUID(),name:unit.name+" · "+suffix,box };
      });
      site.offline([unit.id],(store,active)=>splitUnit(store,unit.id,cuts,active));
    }}>
      <select aria-label="切分轴" value={axis} onChange={e=>choose(Number(e.target.value))}>
        <option value="0">X</option><option value="2">Z</option>
      </select>
      {start < end ? <label>第二段起点 <input key={axis} type="number" name="at" min={start+1} max={end}
        required defaultValue={Math.ceil((start+end)/2)} /></label> : <span>当前方向不足两格</span>}
      <button disabled={start>=end}>拆分</button>
    </form>
    {!!candidates.length && <div className="site-row">
      <select aria-label="合并对象" value={other} onChange={e=>select(e.target.value)}>
        <option value="">选择另一单元</option>{candidates.map(u=><option key={u.id} value={u.id}>{u.name}</option>)}
      </select>
      <button disabled={!other} onClick={()=>{
        const ids = [unit.id,other], name = unit.name+" + "+candidates.find(u=>u.id===other)!.name;
        site.offline(ids,(store,active)=>mergeUnits(store,ids,{ id:crypto.randomUUID(),name },active));
      }}>合并</button>
    </div>}
  </details>;
}
