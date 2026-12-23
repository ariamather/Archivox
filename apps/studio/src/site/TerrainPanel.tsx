import { useState, type FormEvent } from "react";
import type { ClearCategory, Parcel } from "../../../../packages/masterplan/src/index.ts";
import type { WorkspaceProps } from "./SiteUnits.tsx";
import { applyTerrain, fieldBase, gradeParcel, readHeightfield } from "./terrainDesign.ts";

function Heightmap({ site,store }: WorkspaceProps) {
  const { plan,heightfields } = store.frame, { base } = plan.terrain;
  const current = base.kind === "heightfield" ? base : undefined;
  const field = current && heightfields![current.asset];
  const [file,choose] = useState<File>();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    site.change(async next => {
      const asset = file ? await readHeightfield(file) : field!;
      const base = fieldBase(asset,[Number(data.get("x")),Number(data.get("z"))],Number(data.get("baseY")),Number(data.get("skirt")));
      await applyTerrain(next,{ ...plan,terrain:{ ...plan.terrain,base } },{ heightfields:{ [asset.hash]:asset } });
    });
  }
  return <form className="site-stack" onSubmit={submit}>
    <h3>高度场</h3>
    <p className="subtle">每个像素对应一列，顶面为基准高度加灰度值（0–255）。外沿过渡至 Y=63。</p>
    {field && <code>{field.width} × {field.length} · Δ {field.min}–{field.max} · {field.hash.slice(0,12)}</code>}
    <label>灰度图 <input type="file" accept="image/png,image/bmp,image/webp" onChange={e => choose(e.target.files?.[0])} /></label>
    <div className="site-fields">
      <label>原点 X <input name="x" type="number" required defaultValue={current?.origin[0] ?? 0} /></label>
      <label>原点 Z <input name="z" type="number" required defaultValue={current?.origin[1] ?? 0} /></label>
      <label>基准高度 baseY <input name="baseY" type="number" required defaultValue={current?.baseY ?? 63} /></label>
      <label>外沿宽度 skirt <input name="skirt" type="number" required min={1} defaultValue={current?.skirt ?? 8} /></label>
    </div>
    <div className="site-row">
      <button className="primary" disabled={!file && !field}>应用高度场</button>
      {current && <button type="button" onClick={() => site.change(next => applyTerrain(next,{
        ...plan,terrain:{ ...plan.terrain,base:{ kind:"flat",preset:"raised63" } },
      }))}>恢复平地</button>}
    </div>
  </form>;
}

const masks: [ClearCategory,string][] = [["vegetation","植被"],["surface","表层"],["fluid","流体"]];
function ParcelEditor({ site,store,parcel }: WorkspaceProps & { parcel?: Parcel }) {
  const { plan } = store.frame, ground = parcel?.ground, y = ground?.y;
  const [mode,setMode] = useState(!y || y === "auto" ? "auto" : "absolute" in y ? "absolute" : "relative");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const n = (key: string) => Number(data.get(key));
    const kitId = String(data.get("kit"));
    const updated: Parcel = {
      id:parcel?.id ?? crypto.randomUUID(), name:String(data.get("name")).trim(), priority:n("priority"),
      rect:{ minX:n("minX"),minZ:n("minZ"),maxX:n("maxX"),maxZ:n("maxZ") },
      ground:{ margin:n("margin"),maxSlope:n("slope"),foundation:data.has("fill") ? "fill" : "none",
        clear:masks.map(([id])=>id).filter(id=>data.has(id)), ...(kitId && { kitId }),
        y:mode === "auto" ? "auto" : mode === "relative" ? { relative:n("y") } : { absolute:n("y") } },
    };
    site.change(next => applyTerrain(next,gradeParcel(plan,updated)));
  }
  return <form className="site-stack" onSubmit={submit}>
    <label>地块名称 <input name="name" required defaultValue={parcel?.name ?? "台地"} /></label>
    <div className="site-fields">
      {(["minX","minZ","maxX","maxZ"] as const).map(key => <label key={key}>{key}
        <input type="number" name={key} required defaultValue={parcel?.rect[key] ?? (key.startsWith("min") ? 0 : 15)} /></label>)}
      <label>标高 <select value={mode} onChange={e=>setMode(e.target.value)}>
        <option value="auto">中位数</option><option value="relative">相对中位数</option><option value="absolute">指定 Y</option>
      </select></label>
      <label>高度或偏移 <input name="y" type="number" required disabled={mode==="auto"}
        defaultValue={!y || y==="auto" ? 0 : "relative" in y ? y.relative : y.absolute} /></label>
      <label>护坡宽度 <input name="margin" type="number" min={0} required defaultValue={ground?.margin ?? 4} /></label>
      <label>最大坡度 <input name="slope" type="number" step="any" min={0} required defaultValue={ground?.maxSlope ?? 1} /></label>
      <label>优先级 <input name="priority" type="number" required defaultValue={parcel?.priority ?? 0} /></label>
      <label>护坡材料 <select name="kit" defaultValue={ground?.kitId ?? ""}><option value="">沿用地表</option>
        {plan.kits.map(kit=><option key={kit.id}>{kit.id}</option>)}</select></label>
    </div>
    <label><input type="checkbox" name="fill" defaultChecked={ground?.foundation !== "none"} /> 填实地基</label>
    <strong>允许清场</strong>
    <div className="site-row">{masks.map(([id,label])=><label key={id}>
      <input name={id} type="checkbox" defaultChecked={ground?.clear?.includes(id) ?? false} /> {label}</label>)}</div>
    <p className="subtle">仅授权勾选的类别。保护区保持原状，既有存档施工由 v3.0 复核。</p>
    <button className="primary">{parcel ? "更新地块" : "创建地块"}</button>
    {parcel && <button type="button" onClick={() => site.change(next=>applyTerrain(next,{ ...plan,
      parcels:plan.parcels.filter(p=>p.id!==parcel.id),
      terrain:{ ...plan.terrain,ops:plan.terrain.ops.filter(op=>op.parcelId!==parcel.id) },
    }))}>移除地块与护坡</button>}
  </form>;
}

export function TerrainPanel(props: WorkspaceProps) {
  const [id,select] = useState("");
  const { plan,siteRev } = props.store.frame;
  const parcel = plan.parcels.find(p=>p.id===id);
  return <>
    <Heightmap key={siteRev} {...props} />
    <h3>台地与护坡</h3>
    <select aria-label="选择地块" value={parcel?.id ?? ""} onChange={e=>select(e.target.value)}>
      <option value="">新建地块</option>{plan.parcels.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
    </select>
    <ParcelEditor key={JSON.stringify([id,siteRev])} {...props} parcel={parcel} />
  </>;
}
