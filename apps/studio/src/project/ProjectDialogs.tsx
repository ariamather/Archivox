import { useLayoutEffect, useRef, useState, type ChangeEventHandler, type FormEvent, type ReactNode, type Ref } from "react";
import { AssetLibrary } from "../AssetLibrary";
import type { Asset, AssetVersion } from "../storage";
import { demoSize } from "../scene";
import { projectViewportKey } from "../projectSize.ts";
import { Icon } from "../StudioIcon";
import { HistoryPanel } from "./HistoryPanel";
import { ProjectHistoryExportDialog } from "./ProjectHistoryExportDialog";
import { ProjectResizeForm, type ReadResizeScope, type ResizeOpening } from "./ProjectResizeForm.tsx";
import { useProjectLibraryStatus, type ProjectSession, type useProjectLibrary, type useProjectLibraryState } from "./useProjectLibrary.ts";
import type { useProjectFiles } from "./useProjectFiles.ts";
import "./project-library.css";

type Dialog = "projects" | "new" | "rename" | "resize" | "assets" | "saveAsset" | "import" | "part" | "export" | "history" | "help";

export function useProjectDialogState({ actions, setError }: ProjectSession) {
  const [dialog, setDialog] = useState<Dialog>();
  const [title, setTitle] = useState("");
  const opener = useRef<HTMLElement | null>(null);
  const [libraryQuery, setLibraryQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);

  function presentDialog(next: Dialog, initial = "", trigger?: HTMLElement) {
    if (trigger) opener.current = trigger;
    else if (!dialog) opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!actions.readBlocked().dirty) setError("");
    setTitle(initial);
    setLibraryQuery("");
    setDialog(next);
  }

  function dismissDialog() {
    setDialog(undefined);
  }

  return { dialog, opener: opener.current, title, setTitle, libraryQuery, setLibraryQuery, showArchived, setShowArchived, presentDialog, dismissDialog };
}

function Modal({ title, close, children, className, opener, closeDisabled }: {
  title: string; close: () => void; children: ReactNode; className: string; opener: HTMLElement | null; closeDisabled?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const returnFocus = useRef(opener);
  useLayoutEffect(() => { returnFocus.current = opener; }, [opener]);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (!element.open) element.showModal();
    element.querySelector<HTMLElement>("[data-dialog-autofocus]")?.focus({ preventScroll: true });
  }, [title]);
  useLayoutEffect(() => {
    const element = dialog.current;
    return () => {
      element?.close();
      returnFocus.current?.focus({ preventScroll: true });
    };
  }, []);
  return <dialog ref={dialog} className={`modal ${className}`} aria-label={title}
    onCancel={(event) => { event.preventDefault(); close(); }}>
    <header><h2>{title}</h2><button type="button" className="icon-button" aria-label="关闭" disabled={closeDisabled} onClick={close}>×</button></header>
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
    {dialog === "new" && <p className="subtle">新建 {demoSize.width} × {demoSize.height} × {demoSize.length} 的空场景，可在本机工程中调整尺寸。</p>}
    {dialog === "part" && !selection && <p role="alert" className="inline-error">选区已清除，请重新选择。</p>}
    <div className="modal-actions modal-footer">
      <button type="button" onClick={close}>取消</button>
      <button type="submit" className="primary" data-perf-edit={dialog === "rename" ? "rename" : dialog === "part" ? "namePart" : undefined}
        disabled={(dialog === "new" ? toolsDisabled : editingDisabled) || !title.trim() || dialog === "part" && !selection}>{dialog === "new" ? "创建工程" : "保存"}</button>
    </div>
  </form>;
}

export function ProjectDialogs({ state, library, libraryState, files, session, editor, readResizeScope, dismissDialog }: {
  state: ReturnType<typeof useProjectDialogState>;
  library: ReturnType<typeof useProjectLibrary>;
  libraryState: ReturnType<typeof useProjectLibraryState>;
  dismissDialog: () => void;
  files: ReturnType<typeof useProjectFiles>;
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
  const { dialog, opener, title, setTitle, libraryQuery, setLibraryQuery, showArchived, setShowArchived, presentDialog } = state;
  const { project, handle: sessionHandle, queueState, busy, dirty, problem, setNotice } = session;
  const { projects, refreshLibrary } = libraryState;
  const { createProject, renameProject, saveCopy, openFromLibrary, toggleArchive, deleteProject, projectActionsLocked } = library;
  const { incoming, importBlueprintAsset, confirmImport, exportFile, clearBeforePlace, setClearBeforePlace, exports, historyExport } = files;
  const { layer, editingDisabled, selection, canPlace, placeAsset, restoreVersion, namePart, freeView } = editor;
  const [resizeOpening, setResizeOpening] = useState<ResizeOpening>();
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
    if (session.actions.readBlocked().busy && !["history", "help", "projects", "assets"].includes(dialog ?? "")) return;
    dismissDialog();
  }

  function submitName(event: FormEvent) {
    event.preventDefault();
    if (dialog === "new") createProject(title);
    if (dialog === "rename") renameProject(title, freeView);
    if (dialog === "part") namePart(event);
  }

  const confirmedHistory = dialog === "history" ? sessionHandle?.readHistory() : undefined;
  const dialogs = {
    projects: "本机工程", new: "新建工程", rename: "重命名工程", resize: "调整当前工程尺寸",
    assets: "本机素材", saveAsset: "保存选区为素材", import: incoming?.kind === "voxelproj" ? "导入便携工程包" : incoming?.kind === "blueprint" && incoming.format === "schem" ? `导入 Sponge v${incoming.document.sourceSpongeVersion ?? 3} 蓝图` : "导入建筑蓝图", part: "命名部件", export: "导出建筑", history: "工程历史", help: "建筑帮助",
  };
  const matchingProjects = dialog === "projects" ? projects.filter((row) =>
    Boolean(row.archived) === showArchived && row.title.toLowerCase().includes(libraryQuery.trim().toLowerCase())) : [];

  return <>
    {dialog && <Modal title={dialogs[dialog]} className={`${dialog}-modal`} close={closeDialog} opener={opener}
      closeDisabled={dialog === "resize" && Boolean(busy)}>
      {problem && <p role="alert" className="inline-error">{problem}</p>}
      {(dialog === "projects" || dialog === "assets") && libraryStatus.error && <p role="alert" className="inline-error">{libraryStatus.error}</p>}
      {dialog === "help" && <p>拖动旋转三维视图，滚轮缩放。按 S 开启框选，或在结构面板选择、隔离和隐藏命名部件。</p>}
      {dialog === "projects" && <>
        <div className="project-library-filters">
          <input className="search" aria-label="搜索工程" placeholder="搜索本机工程" value={libraryQuery} onChange={(event) => setLibraryQuery(event.target.value)} />
          <label className="archive-filter"><input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} />查看已归档工程</label>
        </div>
        {matchingProjects.length > 0 ? <div className="picker project-picker">
          {matchingProjects.map((row) => <div className="project-row" key={row.id}>
            <button type="button" className="project-open" disabled={toolsDisabled || !!row.archived} title={row.title} onClick={() => openFromLibrary(row)}>
              <Icon name="folder" /><span>{row.title}</span>{row.id === project?.id && <small className="project-current">当前工程</small>}
            </button>
            <div className="project-row-actions">
              <button type="button" disabled={toolsDisabled} aria-label={(row.archived ? "恢复 " : "归档 ") + row.title} onClick={() => toggleArchive(row)}>{row.archived ? "恢复" : "归档"}</button>
              {row.archived && <button type="button" className="project-delete" disabled={toolsDisabled} aria-label={"永久删除 " + row.title} onClick={() => deleteProject(row)}>删除</button>}
            </div>
          </div>)}
        </div> : libraryStatus.loading ? <p className="subtle" role="status">正在读取工程列表…</p> : <p className="subtle">没有匹配的工程。</p>}
        {dirty && <p className="subtle">先完成当前工程保存，再切换工程。</p>}
        <div className="modal-actions modal-footer"><button type="button" disabled={projectActionsDisabled} onClick={() => saveCopy(layer)}>复制当前工程</button><button type="button" onClick={() => presentDialog("rename", project?.title)} disabled={editingDisabled || !project}>重命名当前工程</button>
          <button type="button" disabled={resizeDisabled} onClick={openResize}>调整当前工程尺寸</button>
          <button type="button" className="primary" onClick={() => presentDialog("new")} disabled={toolsDisabled}><Icon name="plus" />新建工程</button></div>
      </>}
      <ProjectNameForm dialog={dialog} selection={selection} title={title} setTitle={setTitle} toolsDisabled={toolsDisabled}
        editingDisabled={editingDisabled} onSubmit={submitName} close={closeDialog} />
      {dialog === "resize" && resizeOpening && <ProjectResizeForm opening={resizeOpening} session={session}
        readScope={readResizeScope} disabled={resizeDisabled} close={dismissDialog} />}
      {dialog === "import" && incoming?.kind === "blueprint" && <>
        <p>{incoming.title}</p>
        <dl className="import-meta"><div><dt>尺寸 X × Y × Z</dt><dd>{incoming.document.size.width} × {incoming.document.size.height} × {incoming.document.size.length}</dd></div>
          <div><dt>Minecraft 数据版本</dt><dd>{incoming.document.dataVersion}</dd></div>
          <div><dt>原始偏移</dt><dd>{incoming.document.offset.join(", ")}</dd></div>
          <div><dt>方块</dt><dd>{incoming.document.blocks.length.toLocaleString()}</dd></div>
          <div><dt>方块实体</dt><dd>{incoming.document.blocks.filter((block) => block.entity).length.toLocaleString()}</dd></div></dl>
        {incoming.document.warnings.map((warning) => <p className="subtle" key={warning}>{warning}</p>)}
        <div className="modal-actions modal-footer">
          <button type="button" className="import-asset-action" disabled={toolsDisabled || !incoming.document.blocks.length} onClick={importBlueprintAsset}>加入当前工程素材库</button>
          <button type="button" onClick={closeDialog}>取消</button>
          <button type="button" className="primary" disabled={toolsDisabled} onClick={confirmImport}>作为新工程打开</button>
        </div>
      </>}
      {dialog === "import" && incoming?.kind === "voxelproj" && <>
        <p>{incoming.bundle.title}</p>
        <dl className="import-meta"><div><dt>尺寸 X × Y × Z</dt><dd>{incoming.bundle.size.width} × {incoming.bundle.size.height} × {incoming.bundle.size.length}</dd></div>
          <div><dt>当前历史位置</dt><dd>{incoming.bundle.snapshot.cursor} / {incoming.bundle.snapshot.edits.length}</dd></div>
          <div><dt>素材版本</dt><dd>{incoming.bundle.assets.length}</dd></div></dl>
        <div className="modal-actions modal-footer">
          <button type="button" onClick={closeDialog}>取消</button>
          <button type="button" className="primary" disabled={toolsDisabled} onClick={confirmImport}>作为独立副本打开</button>
        </div>
      </>}
      {dialog === "export" && <>
        <div className="export-options">
          <button type="button" disabled={toolsDisabled} onClick={() => exportFile("voxelproj")}><Icon name="folder" /><span>便携工程包 (.voxelproj)<small>建筑、历史与素材</small></span></button>
          <button type="button" disabled={toolsDisabled} onClick={() => exportFile("schem")}><Icon name="asset" /><span>Sponge v3 蓝图 (.schem)<small>WorldEdit</small></span></button>
          <button type="button" disabled={toolsDisabled} onClick={() => exportFile("zip")}><Icon name="download" /><span>Java 1.20.1 平地世界 (.zip)<small>将压缩包内的世界文件夹解压至 saves</small></span></button>
          {([["nbt","Java 结构 / Create 蓝图"],["litematic","Litematica 蓝图"],["blueprint","Structurize 装饰蓝图"],["mcfunction","Java 放置函数"],["mcstructure","基岩版结构"],["mcpack","基岩版行为包"],["json","genMC 建筑"]] as const).map(([format,label]) =>
            <button type="button" key={format} disabled={toolsDisabled} onClick={() => exportFile(format)}><Icon name="download" /><span>{label} (.{format})</span></button>)}
        </div>
        <label className="export-clear"><input type="checkbox" checked={clearBeforePlace} onChange={e => setClearBeforePlace(e.target.checked)} /> Java 函数清空放置范围，.nbt 写入建筑内的空气</label>
        {!!exports.length && <details className="export-records"><summary>本机导出记录（{exports.length}）</summary>
          {exports.map(record=><article key={record.id}><strong>{record.name}</strong><small>
            {new Date(record.created).toLocaleString()} · {record.revision===project?.generation?"当前":"历史"}修订 {record.revision}{record.scope && " · "+record.scope}</small>
            {record.warnings?.map((warning,i)=><p key={i}>{warning}</p>)}{record.command && <code>{record.command}</code>}</article>)}
        </details>}
      </>}
      {confirmedHistory && project && <>
        {!!queueState?.pending && <p className="subtle">正在查看已确认的工程历史。</p>}
        <HistoryPanel key={projectViewportKey(project.id + ":" + confirmedHistory.head.revision, project.size)} history={confirmedHistory.history} size={project.size}
          layer={layer} disabled={editingDisabled} onRestore={restoreVersion} />
      </>}
      {(dialog === "assets" || dialog === "saveAsset") && project && <AssetLibrary key={sessionHandle?.id + dialog} projectId={project.id}
        generation={queueState?.confirmedGeneration ?? project.generation} activeProjects={projects} mode={dialog === "assets" ? "browse" : "save"} selection={selection}
        actionsLocked={projectActionsLocked} canPlace={canPlace && !editingDisabled} onPlace={placeAsset} onCancel={closeDialog}
        beginMutation={() => sessionHandle?.beginAssetMutation()} onSaved={() => { dismissDialog(); setNotice("素材已保存。"); }} />}
    </Modal>}
    {historyExport && <ProjectHistoryExportDialog exceeded={historyExport.exceeded} historyError={historyExport.historyError}
      onConfirm={() => historyExport.settle(true)} onCancel={() => historyExport.settle(false)} />}
  </>;
}
