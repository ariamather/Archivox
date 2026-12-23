import { useEffect, useState } from "react";
import { agentNoteUpdates, readAgentNotes, type AgentNote } from "./agentNotes";
import { exportUpdates, listExports, type ExportRecord } from "./exportJournal";
import { getNativeBridge } from "./nativeBridge";
import { compareBytes } from "../../../packages/project-file/src/v6Records.ts";
import { projectAssetReadScope } from "./projectAttachmentAdmission.ts";
import { saveStudioFile, studioFileName, withFileSaveBoundary } from "./projectFiles";
import { studioProjectScope, type ProjectLiveScope, checkProjectLiveScope } from "./projectStore/scope.ts";
import { loadProjectSource, type ProjectRecord } from "./storage.ts";
import { readProjectHead } from "./projectStore/session.ts";

export type FileCategory = "references" | "exports";
type Reference = AgentNote & { photo: File };
type AssetFile = { category: "references"; name: string; record: Reference } | { category: "exports"; name: string; record: ExportRecord };

async function filesFor(projectId: string, category: FileCategory): Promise<AssetFile[]> {
  if (category === "exports") {
    return (await listExports(projectId)).map((record) => ({ category, record, name: record.name }));
  }
  const notes = await readAgentNotes(projectId);
  return notes.reverse().filter((note): note is Reference => note.photo instanceof File)
    .map((record) => ({ category, record, name: record.photo.name }));
}

function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

function FileDetails({ file, actionsLocked, readScope, projectId }: {
  file: AssetFile; actionsLocked: () => boolean; readScope: ProjectLiveScope; projectId: string;
}) {
  const reference = file.category === "references" ? file.record : undefined;
  const exported = file.category === "exports" ? file.record : undefined;
  const localFile = exported?.file;
  const blob = reference?.photo ?? localFile?.blob;
  const [url, setUrl] = useState("");
  const [downloadError, setDownloadError] = useState("");
  const [saving, setSaving] = useState(false);
  const [previewError, setPreviewError] = useState(false);
  const native = localFile && !!getNativeBridge();
  const locked = actionsLocked();

  useEffect(() => {
    if (!blob) {
      setUrl("");
      return;
    }
    const next = URL.createObjectURL(blob);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);

  async function downloadExport() {
    if (!localFile || saving || actionsLocked()) return;
    setSaving(true);
    setDownloadError("");
    try {
      const title = file.name.slice(0, -(localFile.kind.length + 1));
      const scope = await projectAssetReadScope(projectId, readScope);
      const bytes = new Uint8Array(await localFile.blob.arrayBuffer());
      if (!actionsLocked()) await withFileSaveBoundary(bytes, {
        async prepare() {
          const latest = await listExports(projectId);
          if (!latest.some(({ id, file: cached }) => id === file.record.id && cached)) throw new Error("此导出文件已不可用。");
        },
        begin() { checkProjectLiveScope(scope); },
      }, () => saveStudioFile(localFile.kind, title, bytes));
    } catch (failure) {
      setDownloadError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  }

  return <section className="asset-library-detail asset-file-detail" aria-label={file.name}>
    <h3>{file.name}</h3>
    <p className="subtle">{new Date(file.record.created).toLocaleString()}{blob && ` · ${fileSize(blob.size)}`}</p>
    {reference && <p className="asset-file-note">{reference.text}</p>}
    {exported && <>
      <p className="subtle">工程修订 {exported.revision}{exported.scope && ` · ${exported.scope}`}</p>
      {exported.warnings?.map((warning, index) => <p className="subtle" key={index}>{warning}</p>)}
      {exported.command && <code>{exported.command}</code>}
    </>}
    {blob && url && !previewError && (reference || localFile?.kind === "png") &&
      <img className="asset-file-preview" src={url} alt={file.name} onError={() => setPreviewError(true)} />}
    {blob && url && !previewError && localFile?.kind === "mp4" &&
      <video className="asset-file-preview" src={url} aria-label={file.name} controls controlsList={locked ? "nodownload" : undefined}
        preload="metadata" onError={() => setPreviewError(true)} />}
    {previewError && <p className="subtle">无法预览此文件。可下载后查看。</p>}
    {downloadError && <p className="asset-library-error" role="alert">{downloadError}</p>}
    {blob ? <div className="modal-actions">
      {native ? <button type="button" onClick={() => void downloadExport()} disabled={saving || locked}>另存副本</button> :
        url && <a className="asset-file-download" role="link" aria-disabled={locked || undefined} href={locked ? undefined : url} download={file.name}
          onClick={event => {
            try { checkProjectLiveScope(readScope); if (actionsLocked()) event.preventDefault(); }
            catch { event.preventDefault(); }
          }}>{reference ? "下载参考图" : "下载导出文件"}</a>}
    </div> : <p className="subtle">本机只保留了导出记录。请在原先保存的位置查找文件。</p>}
  </section>;
}

export function ProjectAssetFiles({ projectId, category, query, actionsLocked, readScope }: {
  projectId: string; category: FileCategory; query: string; actionsLocked: () => boolean; readScope: ProjectLiveScope;
}) {
  const [files, setFiles] = useState<AssetFile[]>();
  const [selected, setSelected] = useState<string>();
  const [readError, setReadError] = useState(false);
  const [retry, setRetry] = useState(0);
  const title = category === "references" ? "参考图" : "导出成果";

  useEffect(() => {
    const controller = new AbortController();
    const route = studioProjectScope(readScope, { signal: controller.signal, verifyCurrent() {} });
    let request = 0;
    async function refresh() {
      const token = ++request;
      try {
        const scope = await projectAssetReadScope(projectId, route);
        const rows = await filesFor(projectId, category);
        scope.signal.throwIfAborted();
        if (token === request) { setFiles(rows); setReadError(false); }
      } catch {
        if (!route.signal.aborted && token === request) { setFiles(undefined); setReadError(true); }
      }
    }
    void refresh();
    const updates = typeof BroadcastChannel === "function"
      ? new BroadcastChannel(category === "references" ? agentNoteUpdates : exportUpdates) : null;
    if (updates) updates.onmessage = ({ data }) => { if (category === "exports" || data === projectId) void refresh(); };
    return () => { controller.abort(); updates?.close(); };
  }, [projectId, category, retry, readScope]);

  if (readError) return <p className="asset-library-error" role="alert">无法读取{title}。 <button type="button" onClick={() => { setReadError(false); setRetry(retry + 1); }}>重试</button></p>;
  if (!files) return <p className="subtle" role="status">正在读取{title}…</p>;
  const term = query.trim().toLocaleLowerCase();
  const matching = files.filter((file) => file.name.toLocaleLowerCase().includes(term) ||
    (file.category === "references" && file.record.text.toLocaleLowerCase().includes(term)));
  const activeFile = matching.find((file) => file.record.id === selected) ?? matching[0];
  if (!activeFile) return <p className="subtle">{term ? `没有匹配的${title}。` : category === "references"
    ? "此工程还没有参考图。附有图片的 Agent 任务保存后会出现在这里。" : "此工程还没有导出记录。"}</p>;
  return <div className="asset-library-results">
    <div className="picker asset-library-list" aria-label={`${title}列表`}>
      {matching.map((file) => <button type="button" key={file.record.id} aria-pressed={file.record.id === activeFile.record.id} title={file.name}
        onClick={() => setSelected(file.record.id)}><span>{file.name}</span>
        <small>{new Date(file.record.created).toLocaleDateString()}</small></button>)}
    </div>
    <FileDetails key={activeFile.record.id} file={activeFile} actionsLocked={actionsLocked} readScope={readScope} projectId={projectId} />
  </div>;
}

export function ProjectSourceFile({ projectId, query, generation, actionsLocked, readScope }: {
  projectId: string; query: string; generation?: number; actionsLocked: () => boolean; readScope: ProjectLiveScope;
}) {
  const [project, setProject] = useState<Pick<ProjectRecord, "title" | "source" | "sourceFormat">>();
  const [readError, setReadError] = useState(false);
  const [downloadError, setDownloadError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const read = new AbortController();
    setProject(undefined);
    const route = studioProjectScope(readScope, { signal: read.signal, verifyCurrent() {} });
    void projectAssetReadScope(projectId, route).then(scope => loadProjectSource(projectId, scope)).then(value => {
      checkProjectLiveScope(route);
      setProject(value);
      setReadError(false);
    }).catch(() => { if (!route.signal.aborted) setReadError(true); });
    const updates = typeof BroadcastChannel === "function" ? new BroadcastChannel(exportUpdates) : null;
    if (updates) updates.onmessage = ({ data }) => {
      if (data?.projectId === projectId && data.deleted) {
        read.abort();
        setProject(undefined);
        setReadError(true);
      }
    };
    return () => { read.abort(); updates?.close(); };
  }, [projectId, generation, readScope]);

  if (readError) return <p className="asset-library-error" role="alert">无法读取工程保存的源蓝图。</p>;
  if (!project) return <p className="subtle" role="status">正在读取导入源…</p>;
  if (!project.source) return <p className="subtle">此工程没有保存源蓝图。</p>;
  const kind = project.sourceFormat ?? "schem";
  const title = `${project.title}-源蓝图`;
  const name = studioFileName(kind, title);
  if (!name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) return <p className="subtle">没有匹配的源蓝图。</p>;

  async function downloadSource() {
    if (saving || !project?.source || actionsLocked()) return;
    setDownloadError("");
    setSaving(true);
    try {
      const scope = await projectAssetReadScope(projectId, readScope);
      const latest = await loadProjectSource(projectId, scope);
      if (!latest.source || compareBytes(latest.source, project.source) !== 0 ||
          latest.title !== project.title || latest.sourceFormat !== project.sourceFormat) throw new Error("工程保存的源蓝图已变更。");
      const bytes = latest.source;
      await withFileSaveBoundary(bytes, {
        async prepare() {
          const current = await readProjectHead(projectId, scope);
          if (actionsLocked() || current?.generation !== generation) throw new Error("工程操作已变更。");
        },
        begin() { checkProjectLiveScope(scope); },
      }, () => saveStudioFile(latest.sourceFormat ?? "schem", `${latest.title}-源蓝图`, bytes));
    } catch (failure) {
      setDownloadError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  }

  return <section className="asset-library-detail asset-file-detail" aria-label="工程保存的源蓝图">
    <h3>{name}</h3>
    <p className="subtle">工程保存的源蓝图 · {fileSize(project.source.byteLength)}</p>
    {downloadError && <p className="asset-library-error" role="alert">{downloadError}</p>}
    <div className="modal-actions"><button type="button" onClick={() => void downloadSource()} disabled={saving || actionsLocked()}>下载源蓝图</button></div>
  </section>;
}
