import { useState } from "react";
import { bindLink, checkReachability, deliveryRoute, proposeLayout, stale, writeSiteArchive,
  type SiteChecklist, type SiteStore } from "../../../../packages/masterplan/src/index.ts";
import type { ViewportMaterials } from "../BuildViewport.tsx";
import { useModalDialog } from "../project/ProjectDialogs.tsx";
import { openSiteSink } from "../projectStore/streams.ts";
import { branchSite } from "./exchange.ts";
import { siteDisplayName } from "./siteAccess.ts";
import { inspectSiteCirculation as circulation } from "@voxel/workflow-kernel/workflowInspection";
import { exactSiteView, prepareSiteProposal } from "../../../../packages/agent-tools/src/site-tools.ts";
import { SitePreview } from "./SitePreview.tsx";
import { TerrainPanel } from "./TerrainPanel.tsx";
import { StylePanel } from "./StylePanel.tsx";
import { PositionInputs, SiteUnits, type WorkspaceProps } from "./SiteUnits.tsx";
import { NewWorldPanel } from "./NewWorldPanel.tsx";
import type { SiteWorkspace } from "./useSiteWorkspace.ts";
import type { SiteNavigation } from "./useSiteSelection.ts";
import "./site.css";

function Delivery({ site,store }: WorkspaceProps) {
  const [name,rename] = useState("");
  const [full,choose] = useState<string[]>([]);
  return <>
    <h3>命名快照</h3>
    <div className="site-row">
      <input placeholder="快照名称" aria-label="快照名称" value={name} onChange={e => rename(e.target.value)} />
      <button disabled={!name.trim()} onClick={() => site.change(next => next.snapshot(name.trim()))}>保存整站</button>
    </div>
    {[...store.snapshots()].map(([label,frame]) => <div className="site-row" key={label}>
      <span>{label} · r{frame.siteRev}</span>
      <button onClick={() => site.enterFromUI({ kind: "branch", store: branchSite(store.branch(label)) })}>另开分支</button>
    </div>)}
    <h3>单文件交换</h3>
    <p className="subtle">默认只分享当前成果。勾选要保留完整历史与重做的单元。</p>
    {store.frame.plan.units.map(unit => <label key={unit.id}>
      <input type="checkbox" checked={full.includes(unit.id)} onChange={e =>
        choose(e.target.checked ? [...full,unit.id] : full.filter(id => id !== unit.id))} /> {unit.name} · full
    </label>)}
    <button onClick={() => site.run(async (scope, operation) => {
      await site.verifyDelivery(operation);
      const sink = await openSiteSink("Site-" + store.frame.siteRev + ".voxelsite", scope.signal);
      if (sink) await writeSiteArchive(store,sink,{ full,signal:scope.signal });
    })}>导出 .voxelsite</button>
    {site.confirmation !== "local" && <NewWorldPanel store={store} verifyDelivery={site.verifyDelivery} />}
  </>;
}

function Connections({ site,store,selected }: WorkspaceProps) {
  const { plan } = store.frame;
  const [runId,setRun] = useState("");
  const [result,setResult] = useState("");
  const route = deliveryRoute(plan);
  const [path,setPath] = useState(() => route ?? { linkId: plan.links[0]?.id, spawn: [0,64,0] as [number,number,number],
    destination: [0,64,0] as [number,number,number] });
  const [json,write] = useState(() => JSON.stringify(plan,null,2));
  const unit = (id: string) => plan.units.find(u => u.id === id);
  const checklist = plan.checklist ?? [];
  const save = (list: SiteChecklist) => site.change(next => next.approve(proposeLayout(next.frame, { ...plan, checklist: list })));
  return <>
    <h3>施工清单</h3>
    {checklist.map(({ unitId,runId },i) => <div className="site-row" key={i}>
      <button onClick={() => site.edit(unit(unitId)!,runId)}>{i+1} · {unit(unitId)?.name}</button>
      <code>{runId}</code>
      <button disabled={!i} aria-label="上移" onClick={() => {
        const list = checklist.slice(); list.splice(i-1,0,...list.splice(i,1)); save(list);
      }}>↑</button>
      <button onClick={() => save(checklist.filter((_,j) => i !== j))}>移除</button>
    </div>)}
    <div className="site-row">
      <input aria-label="工作流运行 ID" placeholder="工作流运行 ID" value={runId} onChange={e => setRun(e.target.value)} />
      <button disabled={!runId.trim() || !unit(selected ?? "")} onClick={() => save([...checklist, { unitId: selected!, runId: runId.trim() }])}>
        关联{unit(selected ?? "")?.name}
      </button>
    </div>
    <h3>接缝与端口</h3>
    {plan.links.map(link => <div className="site-row" key={link.id}>
      <span>{link.a.portId} → {link.b.portId}</span>
      {stale(plan,link) && <><em>stale</em>
        <button onClick={() => site.change(next => next.approve(proposeLayout(next.frame, { ...plan,
          links: plan.links.map(other => other === link ? bindLink(plan,link) : other) })))}>确认端口变更</button></>}
    </div>)}
    {!!plan.links.length && <details><summary>交付路线（世界坐标）</summary>
      <select aria-label="交付链接" value={path.linkId} onChange={e => setPath({ ...path,linkId:e.target.value })}>
        {plan.links.map(link => <option key={link.id}>{link.id}</option>)}
      </select>
      出生点 <PositionInputs step={1} value={path.spawn} change={spawn => setPath({ ...path,spawn })} />
      目标点 <PositionInputs step={1} value={path.destination} change={destination => setPath({ ...path,destination })} />
      <button onClick={() => site.change(next => next.approve(proposeLayout(next.frame,{ ...plan,route:path })))}>保存交付路线</button>
    </details>}
    {route && <span>当前路线 {route.spawn.join(",")} → {route.linkId} → {route.destination.join(",")}</span>}
    <button disabled={!plan.links.length} onClick={() => site.run(async () => {
      const issues = checkReachability(exactSiteView({ ...store.frame, circulation }), route);
      setResult(issues.map(issue => issue.linkId + " · " + issue.code).join(" / ") || (route ? "交付路线与接缝均可达" : "仅检查了接缝，请设置交付路线。"));
    })}>检查跨单元可达性</button>
    {result && <output>{result}</output>}
    <details><summary>编辑布局、领地与端口</summary>
      <textarea aria-label="布局清单 JSON" rows={16} value={json} onChange={e => write(e.target.value)} />
      <button onClick={() => site.run(async () => site.propose(prepareSiteProposal(store.frame,JSON.parse(json),store.frame.siteRev)))}>预览差异</button>
    </details>
  </>;
}

function Review({ site }: { site: SiteWorkspace }) {
  const proposal = site.pending!;
  const outdated = proposal.base.siteRev !== site.store?.frame.siteRev;
  return <section className="site-stack">
    <h3>布局提案 · 基于 r{proposal.base.siteRev}</h3>
    {outdated && <p role="alert">总装已有新修订，请驳回后重新读取并提交提案。</p>}
    {proposal.diff.map(({ field,before,after }) => <details key={field} open>
      <summary>{field}</summary>
      <pre className="site-before">− {JSON.stringify(before,null,2)}</pre>
      <pre className="site-after">+ {JSON.stringify(after,null,2)}</pre>
    </details>)}
    <div className="site-row">
      <button className="primary" disabled={outdated || !proposal.diff.length} onClick={() => site.approve(proposal)}>批准并保存</button>
      <button onClick={() => site.propose(undefined)}>驳回</button>
    </div>
  </section>;
}

const tabs = ["单元", "地形", "共享风格", "清单与接缝", "快照与导出"] as const;
function Workspace({ site, store, materials }: { site: SiteWorkspace; store: SiteStore; materials: ViewportMaterials }) {
  const [tab,show] = useState<typeof tabs[number]>("单元");
  const [id,select] = useState(site.focus);
  const { plan,siteRev } = store.frame;
  const selected = [...plan.units,...plan.instances].find(u => u.id === id)?.id ?? plan.units[0]?.id;
  const props = { site,store,selected,select };
  return <div className="site-grid">
    <SitePreview frame={store.frame} selected={selected} select={select} materials={materials} />
    <aside className="site-stack">
      <div className="site-row">
        <span className="subtle">布局 r{siteRev}</span>
        <button disabled={!!site.pending} onClick={() => site.change(next => next.undo())}>撤销布局</button>
        <button disabled={!!site.pending} onClick={() => site.change(next => next.redo())}>重做布局</button>
      </div>
      <div className="site-row">
        <label><input type="checkbox" checked={site.manualLayout} disabled={site.layoutToggleDisabled}
          onChange={event => site.toggleLayoutApproval(event.currentTarget.checked)} /> 开启布局人工审批</label>
        <span className="subtle">关闭时，MCP 布局提案会直接保存到本机。仅本次打开 Studio 有效。</span>
      </div>
      {site.pending ? <Review site={site} /> : <>
        <div className="site-row">{tabs.map(name => <button key={name} aria-pressed={tab === name} onClick={() => show(name)}>{name}</button>)}</div>
        {tab === "单元" && <SiteUnits {...props} />}
        {tab === "地形" && <TerrainPanel {...props} />}
        {tab === "共享风格" && <StylePanel key={siteRev} {...props} catalog={materials.blockCatalog} />}
        {tab === "清单与接缝" && <Connections key={siteRev} {...props} />}
        {tab === "快照与导出" && <Delivery {...props} />}
      </>}
    </aside>
  </div>;
}

export function SitePanel({ site, materials, navigation, opener, restoreFocus }: {
  site: SiteWorkspace; materials: ViewportMaterials; navigation: SiteNavigation;
  opener: HTMLElement | null; restoreFocus(opener: HTMLElement): void;
}) {
  const dialog = useModalDialog({ opener, restoreFocus }, "site");
  const store = site.store!;
  const { plan, name, siteRev } = store.frame;
  const title = `${siteDisplayName(plan.id, name)} · ${plan.units.length} 个单元 · r${siteRev}`;
  const status = site.syncError ? "同步待处理" : site.publishing || site.confirmation === "local" ? "正在同步总装" :
    site.pending ? "布局提案待审批" : "已发布到本机";
  function close() {
    if (site.selecting) site.cancelSelection();
    else navigation.close();
  }
  return <dialog ref={dialog} className="site-panel" aria-label="总装工作区" onCancel={event => {
    event.preventDefault(); close();
  }}>
    <fieldset>
      <header><h2 title={title}>{title}</h2>
        {site.selecting && <button type="button" onClick={site.cancelSelection}>取消切换总装</button>}
        {site.canCancel && <button onClick={site.cancel}>取消当前操作</button>}
        {site.linked && !site.syncError && <button disabled={site.busy || Boolean(site.pending) || site.confirmation === "local"}
          onClick={site.detach}>结束单元关联，保留本地工程</button>}
        <button type="button" disabled={site.selecting} onClick={() => navigation.showSites()}>切换总装</button>
        <button type="button" disabled={site.selecting} onClick={close} data-dialog-autofocus
          title={site.project?.title}>返回当前建筑</button>
      </header>
      <p role="status">{status}</p>
      <fieldset disabled={site.busy} style={{ flex: 1, height: "auto", minHeight: 0, padding: 0 }}>
        {site.issue && <div className="site-row" role="alert">{site.issue}</div>}
        {site.syncError && <div className="site-row" role="alert">{site.syncError}
          {!site.uncertain && <button onClick={site.retry}>重试同步</button>}
          <button onClick={site.detachAfterSyncError}>保留本地工程并载入远端总装</button>
        </div>}
        {!site.syncError && <Workspace key={plan.id} site={site} store={store} materials={materials} />}
      </fieldset>
    </fieldset>
  </dialog>;
}
