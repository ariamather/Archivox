import { canImportBlueprintAsset } from "./capacity.ts";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ChangeEventHandler, type FormEvent, type ReactNode, type Ref } from "react";
import { AssetLibrary } from "../AssetLibrary";
import type { Asset, AssetVersion } from "../projectStore/assets.ts";
import { newProjectSize } from "../scene";
import { projectViewportKey } from "../projectSize.ts";
import { getNativeBridge } from "../nativeBridge.ts";
import { v5ProjectSaveWarning } from "../projectStore/edits.ts";
import { Icon } from "../StudioIcon";
import { worldHandoff } from "../worldDirectory.ts";
import { HistoryPanel } from "./HistoryPanel";
import { LibraryDialog } from "./LibraryDialog.tsx";
import { ProjectHistoryExportDialog } from "./ProjectHistoryExportDialog";
import { ProjectResizeForm, type ReadResizeScope, type ResizeOpening } from "./ProjectResizeForm.tsx";
import { useProjectLibraryStatus, type ProjectSession, type useProjectLibrary, type useProjectLibraryState } from "./useProjectLibrary.ts";
import { useProjectFiles } from "./useProjectFiles.ts";
import { NewSiteForm } from "../site/SiteLibrary.tsx";
import type { SiteNavigation } from "../site/useSiteSelection.ts";
import type { SiteWorkspace } from "../site/useSiteWorkspace.ts";
import "./project-library.css";

type LibraryPage = "projects" | "sites";
type Dialog = LibraryPage | "new" | "newSite" | "site" | "rename" | "resize" | "assets" | "saveAsset" | "import" | "part" | "export" | "history" | "help";
export type DialogRoute = Dialog | "historyExport";

function libraryPage(dialog?: string): LibraryPage | undefined {
  if (dialog === "projects" || dialog === "sites") return dialog;
}

export function useProjectDialogState(session: ProjectSession, activate: Parameters<typeof useProjectFiles>[0]["activate"]) {
  const { actions, setError, busy } = session;
  const [requested, setDialog] = useState<Dialog>();
  const [title, setTitle] = useState("");
  const opener = useRef<HTMLElement | null>(null);
  const origin = useRef<LibraryPage>(undefined);
  const liveDialog = useRef<DialogRoute>(undefined);
  const [libraryQuery, setLibraryQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);

  function presentDialog(next: Dialog, initial = "", trigger?: HTMLElement) {
    if (!liveDialog.current) opener.current = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    if (next === "new" || next === "newSite") origin.current = libraryPage(liveDialog.current);
    if (!actions.readBlocked().dirty) setError("");
    setTitle(initial);
    setLibraryQuery("");
    setDialog(next);
  }

  function dismissDialog() {
    setDialog(undefined);
    files.cancelImportPreview();
  }
  const files = useProjectFiles({ session, activate, exportOptionsOpen: requested === "export", dismissDialog,
    presentImport: trigger => presentDialog("import", "", trigger) });
  const dialog: DialogRoute | undefined = requested ?? (files.historyExport ? "historyExport" : undefined);
  useLayoutEffect(() => { liveDialog.current = dialog; }, [dialog]);
  const deferredFocus = useRef<HTMLElement>(null);
  const restoreFocus = useCallback((target: HTMLElement) => {
    if (target.matches(":disabled")) deferredFocus.current = target;
    else target.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    const target = deferredFocus.current;
    if (!target) return;
    if (dialog || !target.isConnected || document.activeElement !== document.body) {
      deferredFocus.current = null;
    } else if (!target.matches(":disabled")) {
      deferredFocus.current = null;
      target.focus({ preventScroll: true });
    }
  }, [dialog, busy]);
  const siteNavigation: SiteNavigation = {
    dialog, close: () => { if (liveDialog.current === "site") dismissDialog(); },
    showSite: trigger => presentDialog("site", "", trigger),
    showSites: trigger => presentDialog("sites", "", trigger),
  };
  function cancelCreation() {
    if (origin.current) presentDialog(origin.current);
    else dismissDialog();
  }
  function requestProjects() {
    if (!session.project && actions.readBlocked().busy) return;
    setShowArchived(false);
    presentDialog("projects");
  }
  return { dialog, libraryPage: libraryPage(dialog), files, opener: opener.current, restoreFocus, siteNavigation,
    title, setTitle, libraryQuery, setLibraryQuery, showArchived, setShowArchived, presentDialog, dismissDialog, cancelCreation, requestProjects };
}

type DialogFocus = { opener: HTMLElement | null; restoreFocus: (opener: HTMLElement) => void };

export function useModalDialog({ opener, restoreFocus }: DialogFocus, autofocusKey: unknown, focusClose?: boolean) {
  const dialog = useRef<HTMLDialogElement>(null);
  const returnFocus = useRef(opener);
  useLayoutEffect(() => { returnFocus.current = opener; }, [opener]);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (!element.open) element.showModal();
    element.querySelector<HTMLElement>("[data-dialog-autofocus]")?.focus({ preventScroll: true });
  }, [autofocusKey, focusClose]);
  useLayoutEffect(() => {
    const element = dialog.current;
    return () => {
      element?.close();
      if (returnFocus.current?.isConnected) restoreFocus(returnFocus.current);
    };
  }, [restoreFocus]);
  return dialog;
}

export function Modal({ title, close, children, className, opener, restoreFocus, closeDisabled, focusClose }: DialogFocus & {
  title: string; close: () => void; children: ReactNode; className: string; closeDisabled?: boolean; focusClose?: boolean;
}) {
  const dialog = useModalDialog({ opener, restoreFocus }, title, focusClose);
  return <dialog ref={dialog} className={`modal ${className}`} aria-label={title}
    onCancel={(event) => { event.preventDefault(); close(); }}>
    <header><h2>{title}</h2><button type="button" className="icon-button" aria-label="关闭" data-dialog-autofocus={focusClose || undefined}
      disabled={closeDisabled} onClick={close}>×</button></header>
    <div className="modal-content">{children}</div>
  </dialog>;
}

export function ProjectFileInput({ input, onChange }: { input: Ref<HTMLInputElement>; onChange: ChangeEventHandler<HTMLInputElement> }) {
  return <input ref={input} type="file" accept=".schem,.voxelproj,.litematic,.nbt,.schematic,.json" hidden aria-label="选择蓝图或工程包" onChange={onChange} />;
}

function ProjectNameForm({ dialog, selection, title, setTitle, toolsDisabled, editingDisabled, onSubmit, close }: {
  dialog?: Dialog;
  selection: Parameters<typeof AssetLibrary>[0]["selection"];
  title: string;
  setTitle: (value: string) => void;
  toolsDisabled: boolean;
  editingDisabled: boolean;
  onSubmit: (event: FormEvent) => void;
  close: () => void;
}) {
  if (dialog !== "rename" && dialog !== "new" && dialog !== "part") return null;
  return <form onSubmit={onSubmit}>
    <label className="form-label">名称<input required maxLength={80} data-dialog-autofocus value={title} onChange={(event) => setTitle(event.target.value)} /></label>
    {dialog === "new" && <p className="subtle">新建 {Object.values(newProjectSize()).join(" × ")} 的空场景，可在本机工程中调整尺寸。</p>}
    {dialog === "part" && !selection && <p role="alert" className="inline-error">选区已清除，请重新选择。</p>}
    <div className="modal-actions modal-footer">
      <button type="button" onClick={close}>取消</button>
      <button type="submit" className="primary" data-perf-edit={dialog === "rename" ? "rename" : dialog === "part" ? "namePart" : undefined}
        disabled={(dialog === "new" ? toolsDisabled : editingDisabled) || !title.trim() || dialog === "part" && !selection}>{dialog === "new" ? "创建工程" : "保存"}</button>
    </div>
  </form>;
}

export function ProjectDialogs({ state, library, libraryState, site, session, editor, readResizeScope }: {
  state: ReturnType<typeof useProjectDialogState>;
  library: ReturnType<typeof useProjectLibrary>;
  libraryState: ReturnType<typeof useProjectLibraryState>;
  site: SiteWorkspace;
  session: ProjectSession;
  readResizeScope: ReadResizeScope;
  editor: {
    layer: number;
    editingDisabled: boolean;
    selection: Parameters<typeof AssetLibrary>[0]["selection"];
    canPlace: boolean;
    placeAsset: (asset: Asset, version: AssetVersion) => void;
    restoreVersion: (version: number) => void;
    freeView: boolean;
    namePart: (event: FormEvent) => void;
  };
}) {
  const { dialog, libraryPage, opener, restoreFocus, title, setTitle, presentDialog, dismissDialog, files } = state;
  const { project, handle: sessionHandle, queueState, busy, dirty, problem, error, setNotice } = session;
  const { projects, refreshLibrary } = libraryState;
  const { createProject, renameProject, projectActionsLocked } = library;
  const { incoming, importBlueprintAsset, confirmImport, exportProject, exportFile, clearBeforePlace, setClearBeforePlace, exports, historyExport } = files;
  const { layer, editingDisabled, selection, canPlace, placeAsset, restoreVersion, namePart, freeView } = editor;
  const [resizeOpening, setResizeOpening] = useState<ResizeOpening>();
  const writerSignal = sessionHandle?.writerSignal;
  const assetReadScope = useMemo(() => {
    if (!writerSignal || !sessionHandle?.isCurrent()) return;
    return { signal: writerSignal, verifyCurrent: sessionHandle.bindWriter().verify };
  }, [sessionHandle, writerSignal]);
  const libraryStatus = useProjectLibraryStatus(dialog === "projects" || dialog === "assets", Boolean(busy || queueState?.pending), refreshLibrary);
  const toolsDisabled = Boolean(busy) || dirty;
  const projectActionsDisabled = toolsDisabled || !project;
  const resizeDisabled = projectActionsDisabled || freeView || Boolean(project?.archived) || !sessionHandle;
  function openResize() {
    if (resizeDisabled || !project || !sessionHandle?.isReadable(project)) return;
    setResizeOpening({ sessionId: sessionHandle.id, generation: project.generation, size: project.size, sourceSize: project.document?.size });
    presentDialog("resize");
  }
  function closeDialog() {
    if (site.selecting) { site.cancelSelection(); return; }
    if (session.actions.readBlocked().busy && !["history", "help", "projects", "sites", "assets", "import"].includes(dialog ?? "")) return;
    if (dialog === "new" || dialog === "newSite") {
      if (dialog === "newSite") site.setIssue("");
      state.cancelCreation();
      return;
    }
    dismissDialog();
  }

  function submitName(event: FormEvent) {
    event.preventDefault();
    if (dialog === "new") createProject(title);
    if (dialog === "rename") renameProject(title, freeView);
    if (dialog === "part") namePart(event);
  }

  if (!dialog || dialog === "site") return null;
  if (dialog === "historyExport") return historyExport && <ProjectHistoryExportDialog omissions={historyExport.proof?.omissions}
    failure={historyExport.failure} onConfirm={() => historyExport.settle(true)} onCancel={() => historyExport.settle(false)} />;

  const confirmedHistory = dialog === "history" ? sessionHandle?.readHistory() : undefined;
  const dialogs = {
    projects: "本机工程", sites: "本机总装", new: "新建工程", newSite: "新建总装", rename: "重命名工程", resize: "调整当前工程尺寸",
    assets: "本机素材", saveAsset: "保存选区为素材", import: incoming?.kind === "voxelproj" ? "导入便携工程包" : incoming?.kind === "blueprint" && incoming.format === "schem" ? `导入 Sponge v${incoming.document.sourceSpongeVersion ?? 3} 蓝图` : "导入蓝图或工程包", part: "命名部件", export: "导出建筑", history: "工程历史", help: "建筑帮助",
  };

  return <Modal title={dialogs[dialog]} className={`${dialog}-modal`} close={closeDialog} opener={opener} restoreFocus={restoreFocus}
      closeDisabled={dialog === "resize" && Boolean(busy)} focusClose={dialog === "import" && incoming?.kind === "blueprint"}>
      {problem && <p role="alert" className="inline-error">{problem}</p>}
      {dialog === "projects" && error && error !== problem && <p role="alert" className="inline-error">{error}</p>}
      {dialog === "assets" && libraryStatus.error && <p role="alert" className="inline-error">{libraryStatus.error}</p>}
      {dialog === "help" && <p>拖动旋转三维视图，滚轮缩放。按 S 开启框选，或在结构面板选择、隔离和隐藏命名部件。</p>}
      {libraryPage && <LibraryDialog page={libraryPage} state={state} library={library} libraryState={libraryState} libraryStatus={libraryStatus}
        site={site} projectId={project?.id} title={project?.title} dirty={dirty} toolsDisabled={toolsDisabled}
        editingDisabled={editingDisabled} resizeDisabled={resizeDisabled} layer={layer} chooseImport={files.chooseImport} openResize={openResize} />}
      {dialog === "newSite" && <NewSiteForm site={site} close={closeDialog} />}
      <ProjectNameForm dialog={dialog} selection={selection} title={title} setTitle={setTitle} toolsDisabled={toolsDisabled}
        editingDisabled={editingDisabled} onSubmit={submitName} close={closeDialog} />
      {dialog === "resize" && resizeOpening && <ProjectResizeForm opening={resizeOpening} session={session}
        readScope={readResizeScope} disabled={resizeDisabled} close={dismissDialog} />}
      {dialog === "import" && files.nativeImportChoice && <div className="modal-actions">
        <button type="button" data-dialog-autofocus onClick={() => files.chooseNativeImport("blueprint")}>选择蓝图</button>
        <button type="button" onClick={() => files.chooseNativeImport("voxelproj")}>选择工程包</button>
      </div>}
      {dialog === "import" && incoming?.kind === "blueprint" && <>
        <p>{incoming.title}</p>
        <dl className="import-meta"><div><dt>尺寸 X × Y × Z</dt><dd>{incoming.document.size.width} × {incoming.document.size.height} × {incoming.document.size.length}</dd></div>
          <div><dt>Minecraft 数据版本</dt><dd>{incoming.document.dataVersion}</dd></div>
          <div><dt>原始偏移</dt><dd>{incoming.document.offset.join(", ")}</dd></div>
          <div><dt>方块</dt><dd>{incoming.root.blockCount.toLocaleString()}</dd></div>
          <div><dt>方块实体</dt><dd>{incoming.entities.toLocaleString()}</dd></div></dl>
        {incoming.document.warnings.map((warning) => <p className="subtle" key={warning}>{warning}</p>)}
        {incoming.readonlyReason && <p role="status">{incoming.readonlyReason}</p>}
        <div className="modal-actions modal-footer">
          <button type="button" className="import-asset-action" disabled={toolsDisabled || !canImportBlueprintAsset(incoming.root)} onClick={importBlueprintAsset}>加入当前工程素材库</button>
          <button type="button" onClick={closeDialog}>取消</button>
          <button type="button" className="primary" disabled={toolsDisabled || Boolean(incoming.readonlyReason)} onClick={confirmImport}>作为新工程打开</button>
        </div>
      </>}
      {dialog === "import" && incoming?.kind === "voxelproj" && <>
        <p>{incoming.preview.title}</p>
        {incoming.preview.size && <dl className="import-meta">
          <div><dt>尺寸 X × Y × Z</dt><dd>{incoming.preview.size.width} × {incoming.preview.size.height} × {incoming.preview.size.length}</dd></div>
          <div><dt>当前历史位置</dt><dd>{incoming.preview.cursor} / {incoming.preview.latestVersion}</dd></div>
        </dl>}
        {incoming.preview.readonlyReason !== null && <p role="status">只读 · {incoming.preview.readonlyReason}</p>}
        {incoming.preview.version === 5 && incoming.preview.readonlyReason === null && <p role="status">{v5ProjectSaveWarning}</p>}
        <div className="modal-actions modal-footer">
          <button type="button" data-dialog-autofocus onClick={closeDialog}>取消</button>
          {incoming.preview.readonlyReason !== null || incoming.preview.version === 5
            ? <button type="button" onClick={() => incoming.choose("original")}>取回原件</button> : null}
          {incoming.preview.readonlyReason === null && <button type="button" className="primary" onClick={confirmImport}>
            {incoming.preview.version === 5 ? "同意保存为 v6 并打开" : "作为独立副本打开"}
          </button>}
        </div>
      </>}
      {dialog === "export" && <>
        <label className="export-clear">蓝图范围
          <select value={clearBeforePlace ? "declared" : files.box ?? (project?.source ? "declared" : "tight")}
            disabled={clearBeforePlace || toolsDisabled} onChange={e => files.setBox(e.target.value === "tight" ? "tight" : "declared")}>
            <option value="tight">紧裁实块，保留放置锚点</option>
            <option value="declared">保留工程完整范围</option>
          </select>
        </label>
        <div className="export-options">
          <button type="button" disabled={toolsDisabled} onClick={() => exportProject("full")}><Icon name="folder" /><span>便携工程包 (.voxelproj)<small>完整历史、重做与素材</small></span></button>
          <button type="button" disabled={toolsDisabled} onClick={() => exportProject("current")}><Icon name="folder" /><span>仅当前历史位置 (.voxelproj)<small>保存为新的工程包</small></span></button>
          <button type="button" disabled={toolsDisabled} onClick={() => exportFile("schem")}><Icon name="asset" /><span>Sponge v3 蓝图 (.schem)<small>WorldEdit</small></span></button>
          <button type="button" disabled={toolsDisabled} onClick={() => exportFile("zip")}><Icon name="download" />
            <span>Java 1.20.1 平地世界 {getNativeBridge() ? "（新目录）" : "(.zip)"}
              <small>建筑高至 256 格时，地面在 Y=63，下方含 124 层石头。257–380 格自动使用低地面。</small>
              <small>{worldHandoff}</small>
            </span>
          </button>
          <button type="button" disabled={toolsDisabled} onClick={() => exportFile("zip", "void")}><Icon name="download" />
            <span>Java 1.20.1 虚空世界 {getNativeBridge() ? "（新目录）" : "(.zip)"}
              <small>无地形，支持最高 384 格。</small>
              <small>{worldHandoff}</small>
            </span>
          </button>
          {([["nbt","Java 结构 / Create 蓝图"],["litematic","Litematica 蓝图"],["blueprint","Structurize 装饰蓝图"],["mcfunction","Java 放置函数"],["mcstructure","基岩版结构"],["mcpack","基岩版行为包"],["json","genMC 建筑"]] as const).map(([format,label]) =>
            <button type="button" key={format} disabled={toolsDisabled} onClick={() => exportFile(format)}><Icon name="download" /><span>{label} (.{format})</span></button>)}
        </div>
        <label className="export-clear"><input type="checkbox" checked={clearBeforePlace} onChange={e => setClearBeforePlace(e.target.checked)} /> 清空整个工程范围内的空格（含边缘，仅限支持的格式）</label>
        {!!exports.length && <details className="export-records"><summary>本机导出记录（{exports.length}）</summary>
          {exports.map(record=><article key={record.id}><strong>{record.name}</strong><small>
            {new Date(record.created).toLocaleString()} · {record.revision===project?.generation?"当前":"历史"}修订 {record.revision}{record.scope && " · "+record.scope}</small>
            {record.warnings?.map((warning,i)=><p key={i}>{warning}</p>)}{record.command && <code>{record.command}</code>}</article>)}
        </details>}
      </>}
      {confirmedHistory && project && <>
        {!!queueState?.pending && <p className="subtle">正在查看已确认的工程历史。</p>}
        <HistoryPanel key={projectViewportKey(project.id + ":" + confirmedHistory.head.revision, project.size)} history={confirmedHistory.history}
          preview={confirmedHistory.preview} size={project.size}
          layer={layer} disabled={editingDisabled} onRestore={restoreVersion} />
      </>}
      {(dialog === "assets" || dialog === "saveAsset") && project && assetReadScope && <AssetLibrary key={sessionHandle?.id + dialog} projectId={project.id}
        generation={queueState?.confirmedGeneration ?? project.generation} activeProjects={projects} mode={dialog === "assets" ? "browse" : "save"} selection={selection}
        actionsLocked={projectActionsLocked} readScope={assetReadScope} canPlace={canPlace && !editingDisabled} onPlace={placeAsset} onCancel={closeDialog}
        beginMutation={() => sessionHandle?.beginAssetMutation()} onSaved={() => { dismissDialog(); setNotice("素材已保存。"); }} />}
    </Modal>;
}
