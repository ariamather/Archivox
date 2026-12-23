import { useEffect, useMemo, useState } from "react";
import { DEFAULT_V6_FILE_LIMITS, openProject } from "../../../../packages/project-file/src/index.ts";
import { add, envelope, proposeLayout, sceneTree, sub, type SiteStore, type UnitEntry, type XYZ } from "../../../../packages/masterplan/src/index.ts";
import { getNativeBridge } from "../nativeBridge.ts";
import { openNativeProjectSink, openWebProjectSink, webProjectSource } from "../projectStore/streams.ts";
import { readBrowserFile, previewBlueprintFile, studioFileName } from "../projectFiles.ts";
import { blueprintUnit, forkUnit, unitContext } from "./exchange.ts";
import { localRange } from "./session.ts";
import { UnitOps } from "./UnitOps.tsx";
import type { SiteWorkspace } from "./useSiteWorkspace.ts";

export type WorkspaceProps = { site: SiteWorkspace; store: SiteStore; selected?: string; select(id: string): void };
export function PositionInputs({ value, change, step = 16 }: { value: XYZ; change(p: XYZ): void; step?: number }) {
  return <div className="site-row site-xyz">{value.map((n,i) => <label key={i}>{"XYZ"[i]}
    <input type="number" step={step} value={n} onChange={event => {
      const next: XYZ = [...value]; next[i] = Number(event.target.value); change(next);
    }} /></label>)}</div>;
}

function Placement({ site, store, unit }: { site: SiteWorkspace; store: SiteStore; unit: UnitEntry }) {
  const [position, move] = useState(unit.origin);
  const [context, setContext] = useState(false);
  const [file, choose] = useState<File>();
  const { plan } = store.frame;
  function relocate() {
    const delta = sub(position,unit.origin);
    const moved = { ...unit, origin: position, territory: unit.territory.map(b => ({ min:add(b.min,delta), max:add(b.max,delta) })) };
    site.change(next => next.approve(proposeLayout(next.frame, { ...plan, units: plan.units.map(u => u === unit ? moved : u) })));
  }
  function extract() {
    site.run(async ({ signal }) => {
      const options = { mode: "full" as const, suggestedName: studioFileName("voxelproj",unit.name), signal };
      const sink = await (getNativeBridge() ? openNativeProjectSink(options) : openWebProjectSink(options));
      if (!sink) return;
      try { await store.extract(unit.id,sink,context ? await unitContext(store.frame,unit.id) : undefined); }
      catch (error) { await sink.abort(); throw error; }
    });
  }
  function reimport(replace: boolean) {
    site.change(async (next, { signal }) => {
      const opened = await openProject(webProjectSource(file!,signal),DEFAULT_V6_FILE_LIMITS,signal);
      if (opened.version !== 6) throw new Error("请使用带 SiteLink 的 v6 工程包。");
      try {
        if (opened.readonlyReason) throw new Error(opened.readonlyReason);
        if (opened.slots["site.json"]?.unitId !== unit.id) throw new Error("请先选中抽出此文件的单元。");
        await next.reimport(opened, replace ? { replace: next.binding(unit.id) } : { fork: forkUnit(unit,position) });
      } finally { await opened.release(); }
    });
  }
  return <div className="site-stack">
    <button className="primary" onClick={() => site.edit(unit)}>聚焦编辑 · {unit.name}</button>
    <p className="subtle">撤销仅影响当前单元。邻接 16 格只读，确认保存后自动同步。</p>
    <PositionInputs value={position} change={move} />
    <div className="site-row">
      <button onClick={relocate}>移动到此原点</button>
      <label>普通空气 <select value={unit.air} onChange={event => {
        const air = event.target.value as UnitEntry["air"];
        site.change(next => next.approve(proposeLayout(next.frame, { ...plan, units: plan.units.map(u => u === unit ? { ...u,air } : u) })));
      }}><option value="keep">保留基底</option><option value="clear">清空基底</option></select></label>
    </div>
    <div className="site-row">
      <button onClick={extract}>抽出 .voxelproj</button>
      <label><input type="checkbox" checked={context} onChange={e => setContext(e.target.checked)} /> 附带邻域</label>
    </div>
    <details><summary>回导已抽出的工程</summary>
      <input aria-label="选择回导工程" type="file" accept=".voxelproj" onChange={e => choose(e.target.files?.[0])} />
      <div className="site-row">
        <button disabled={!file} onClick={() => reimport(false)}>在上述原点分叉</button>
        <button disabled={!file} onClick={() => { if (window.confirm("替换此单元的已确认工程和历史？")) reimport(true); }}>替换原单元</button>
      </div>
    </details>
  </div>;
}

function NewUnit({ site, store }: WorkspaceProps) {
  const { plan } = store.frame;
  const [name,setName] = useState("");
  const [kind,setKind] = useState<UnitEntry["kind"]>("building");
  const [warnings,report] = useState<readonly string[]>([]);
  const last = [...plan.units, ...plan.instances].flatMap(u => u.territory);
  const start = last.length ? Math.ceil((envelope(last).max[0]+1)/16)*16 : 0;
  const [origin,move] = useState<XYZ>([start,64,0]);
  useEffect(() => move([start,64,0]), [start]);
  function entry(title: string, size: {width:number; height:number; length:number}, projectId = crypto.randomUUID() as string): UnitEntry {
    return { id: crypto.randomUUID(), projectId, kind, name: name.trim() || title, origin, territory: [localRange(origin,size)], air: "keep" };
  }
  function propose(unit: UnitEntry) {
    try { site.propose(proposeLayout(store.frame, { ...plan, units: [...plan.units,unit] })); }
    catch (error) { site.setIssue(String(error)); }
  }
  function importFile(file: File) {
    site.change(async (next, { signal }) => {
      const { source, kind } = await readBrowserFile(file);
      if (kind === "voxelproj") throw new Error("带站点链接的工程请从原单元回导。");
      const { document,root } = await previewBlueprintFile(kind,source,signal,undefined,"site");
      report(document.warnings);
      const unit = entry(document.title || file.name,document.size);
      const pin = await blueprintUnit(next.pool,unit,root,document);
      await next.approve(proposeLayout(next.frame,{ ...plan, units: [...plan.units,unit] }),{ [unit.projectId]: pin });
    });
  }
  return <><details open={!plan.units.length}>
    <summary>添加单元</summary>
    <div className="site-stack">
      <div className="site-row"><input aria-label="单元名称" placeholder="单元名称" value={name} onChange={e => setName(e.target.value)} />
        <select aria-label="单元类型" value={kind} onChange={e => setKind(e.target.value as UnitEntry["kind"])}>
          <option value="building">建筑</option><option value="connector">连接体</option><option value="landscape">景观</option>
        </select></div>
      <PositionInputs value={origin} change={move} />
      <div className="site-row">
        <button onClick={() => propose(entry("新单元",{ width:16, height:32, length:16 }))}>新建 16 × 32 × 16</button>
        {site.project && <button onClick={() => site.attach(entry(site.project!.title,site.project!.size,site.project!.id))}>接入当前建筑</button>}
      </div>
      <label>从蓝图添加 <input type="file" accept=".litematic,.nbt,.schem,.schematic,.json" onChange={e => {
        const file = e.target.files?.[0]; e.target.value = ""; if (file) importFile(file);
      }} /></label>
    </div>
  </details>
  {warnings.map(warning => <p key={warning} role="status">{warning}</p>)}</>;
}

export function SiteUnits(props: WorkspaceProps) {
  const { site,store,selected,select } = props;
  const tree = useMemo(() => sceneTree(store.frame), [store]);
  const unit = store.frame.plan.units.find(u => u.id === selected);
  return <>
    <NewUnit {...props} />
    <div className="site-list">{tree.nodes.filter(n => n.kind === "unit" || n.kind === "instance").map(n =>
      <button key={n.id} aria-pressed={selected === n.id} onClick={() => select(n.id)}>
        <strong>{n.name}</strong><span>{n.stats ? n.stats.count.toLocaleString() + " 格" : "冻结实例"}</span>
        {!!n.stats?.drift && <em>drift {n.stats.drift}</em>}
      </button>)}</div>
    {unit && <UnitOps key={unit.id} {...props} unit={unit} />}
    {unit && <Placement key={JSON.stringify([unit.id,unit.origin])} site={site} store={store} unit={unit} />}
  </>;
}
