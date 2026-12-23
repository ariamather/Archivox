import type { ReactNode, Ref } from "react";
import { Icon } from "./StudioIcon";
import type { ProjectQueueState } from "./projectEditQueue.ts";
import "./workbench-frame.css";

export function WorkbenchFrame({ header, children, dialogs }: { header: ReactNode; children: ReactNode; dialogs: ReactNode }) {
  return <div className="app">{header}{children}{dialogs}</div>;
}

export function WorkbenchHeader({ site, workflowLauncher, workflowOpen, libraryActive, hasProject, busy,
  projectActionsDisabled, exportBusy, openBuilding, openWorkflow, requestProjects, requestAssets, quickExport, exportOptions }: {
  site?: ReactNode;
  workflowLauncher: Ref<HTMLButtonElement>;
  workflowOpen: boolean;
  libraryActive: boolean;
  hasProject: boolean;
  busy: boolean;
  projectActionsDisabled: boolean;
  exportBusy: boolean;
  openBuilding: () => void;
  openWorkflow: () => void;
  requestProjects: () => void;
  requestAssets: () => void;
  quickExport: () => void;
  exportOptions: () => void;
}) {
  return <header className="app-header">
    <div className="brand"><img className="brand-logo" src="./archivox.svg" alt="" width="26" height="26" /><strong>Archivox</strong></div>
    <span className="header-separator" />
    <nav className="header-navigation" aria-label="工作室导航">
      <button type="button" aria-label="建筑" title="建筑" aria-current={!workflowOpen && !libraryActive ? "page" : undefined}
        onClick={openBuilding}><Icon name="asset" /><span>建筑</span></button>
      <button ref={workflowLauncher} type="button" className="workflow-launch" aria-label="工作流画板" title="工作流画板"
        aria-controls="workflow-board" aria-expanded={workflowOpen} aria-current={workflowOpen && !libraryActive ? "page" : undefined}
        onClick={openWorkflow} disabled={!hasProject}><Icon name="workflow" /><span>工作流画板</span></button>
      <button type="button" aria-label="工程库" title="工程库" aria-current={libraryActive ? "page" : undefined}
        onClick={requestProjects} disabled={!hasProject && busy}><Icon name="folder" /><span>工程库</span></button>
    </nav>
    {site}
    <div className="header-actions">
      <button type="button" onClick={requestAssets} disabled={!hasProject} aria-label="素材库" title="素材库"><Icon name="grid" /><span>素材库</span></button>
      <button type="button" className="header-export" onClick={quickExport} disabled={projectActionsDisabled || exportBusy} aria-label="导出" title="导出 Sponge v3 蓝图"><Icon name="download" /><span>导出</span></button>
      <button type="button" className="export-more" aria-label="更多导出选项" title="更多导出选项" disabled={projectActionsDisabled} onClick={exportOptions}><Icon name="chevron" /></button>
    </div>
  </header>;
}

export function ProjectToolbar({ title, queue, busy, dirty, editingDisabled, toolsDisabled, rename, requestProjects, create, createSite, chooseImport,
  cancelImport, cancelExport }: {
  title: string;
  queue?: ProjectQueueState;
  busy: string;
  dirty: boolean;
  editingDisabled: boolean;
  toolsDisabled: boolean;
  rename: () => void;
  requestProjects: () => void;
  create: () => void;
  createSite: () => void;
  chooseImport: (trigger: HTMLButtonElement) => void;
  cancelImport?: () => void;
  cancelExport?: () => void;
}) {
  const saveStatus = queue?.problem ? "失败或冲突" : queue?.unconfirmed ? `保存中 ${queue.unconfirmed} 步` :
    busy || "已存于本机";
  return <div className="project-toolbar">
    <h1><button type="button" className="project-title" disabled={editingDisabled} title="重命名工程" onClick={rename}>{title}</button></h1>
    <button type="button" className="icon-button switch-project" aria-label="切换工程" title="切换工程" onClick={requestProjects} disabled={!!busy}><Icon name="chevron" /></button>
    <span role="status" className={`save-status ${dirty ? "dirty" : ""}`}><i />{saveStatus}</span>
    {cancelImport && <button type="button" onClick={cancelImport}>取消导入</button>}
    {cancelExport && <button type="button" onClick={cancelExport}>取消导出</button>}
    <div className="project-actions">
      <button type="button" className="primary" disabled={toolsDisabled} onClick={create}><Icon name="plus" /><span>新建<span className="project-action-label">建筑</span></span></button>
      <button type="button" className="project-create-site" aria-label="新建总装" title="新建总装" disabled={toolsDisabled}
        onClick={createSite}><Icon name="grid" /><span className="project-action-label">新建总装</span></button>
      <button type="button" className="project-import" aria-label="导入蓝图或工程包" title="导入蓝图或工程包" disabled={toolsDisabled} onClick={event => chooseImport(event.currentTarget)}><Icon name="upload" /></button>
    </div>
  </div>;
}

export function WorkbenchFooter({ metadata, blockCount, workflowCoversCanvas, coordinate, layer, showLayer }: {
  metadata: string;
  blockCount: number;
  workflowCoversCanvas: boolean;
  coordinate: { x: number; z: number } | null;
  layer: number;
  showLayer: boolean;
}) {
  return <footer className="app-footer">
    <span>建筑尺寸 {metadata}</span><span>{blockCount.toLocaleString()} 方块</span>
    <span className="footer-coordinate">{workflowCoversCanvas ? "工作流画板" : coordinate ? `X ${coordinate.x} / Y ${layer} / Z ${coordinate.z}` : showLayer ? `Y = ${layer}` : "三维视图"}</span>
  </footer>;
}

export function WorkbenchLoading({ busy, error, hasProjects, retry, requestProjects }: {
  busy: string; error: string; hasProjects: boolean; retry: () => void; requestProjects: () => void;
}) {
  return <main className="loading"><Icon name="asset" /><h1>{busy || "本机工程暂时无法打开"}</h1>
    {error && <p role="alert">{error}</p>}
    {!busy && <button type="button" onClick={retry}>重新打开工程库</button>}
    {hasProjects && !busy && <button type="button" onClick={requestProjects}>选择其他工程</button>}
  </main>;
}

export function ProjectSessionToast({ queue, problem, notice, busy, overWorkflow, retry, copy, discard, dismiss }: {
  queue?: ProjectQueueState; problem?: string; notice: string; busy: boolean; overWorkflow: boolean;
  retry: () => void; copy: () => void; discard: () => void; dismiss: () => void;
}) {
  if (!problem && !notice) return null;
  return <div className={`toast ${problem ? "error" : ""}`} style={overWorkflow ? { zIndex: 5 } : undefined}
    role={problem ? "alert" : "status"}>
    <span>{problem || notice}</span>
    {queue?.problem ? <>
      <span>本窗口已确认版本 {queue.confirmedGeneration} · 未确认 {queue.unconfirmed} 步
        {queue.winner === null ? " · 数据库工程已删除" : queue.winner ? ` · 数据库当前版本 ${queue.winner.generation}` : ""}</span>
      <div className="recovery-actions">
        {!!queue.pending && <>
          <button type="button" disabled={busy || queue.running} onClick={retry}>重试保存</button>
          <button type="button" disabled={busy || queue.running} onClick={copy}>另存副本</button>
        </>}
        <button type="button" onClick={discard} disabled={busy || queue.running}>{queue.pending ? "丢弃未保存改动" : "载入已保存工程"}</button>
      </div>
    </> : <button type="button" className="icon-button" onClick={dismiss} aria-label="关闭消息">×</button>}
  </div>;
}
