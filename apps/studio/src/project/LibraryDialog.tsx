import { Icon } from "../StudioIcon";
import { SiteImportButton, SiteLibrary, SiteOpeningStatus } from "../site/SiteLibrary.tsx";
import type { SiteWorkspace } from "../site/useSiteWorkspace.ts";
import type { useProjectDialogState } from "./ProjectDialogs.tsx";
import type { useProjectLibrary, useProjectLibraryState } from "./useProjectLibrary.ts";

type Props = {
  page: "projects" | "sites";
  state: ReturnType<typeof useProjectDialogState>;
  library: ReturnType<typeof useProjectLibrary>;
  libraryState: ReturnType<typeof useProjectLibraryState>;
  libraryStatus: { loading?: boolean; error?: string };
  site: SiteWorkspace;
  projectId?: string;
  title?: string;
  dirty: boolean;
  toolsDisabled: boolean;
  editingDisabled: boolean;
  resizeDisabled: boolean;
  layer: number;
  chooseImport(trigger: HTMLButtonElement): void;
  openResize(): void;
};

export function LibraryDialog(props: Props) {
  const { page, site, state: { presentDialog }, toolsDisabled, chooseImport } = props;
  const sitePublicationDisabled = site.busy || site.publicationUnconfirmed;
  return <>
    <div className="library-controls">
      <nav aria-label="本机资产库">
        <button type="button" aria-current={page === "projects" ? "page" : undefined} disabled={site.selecting}
          onClick={() => presentDialog("projects")}>本机工程</button>
        <button type="button" aria-current={page === "sites" ? "page" : undefined} disabled={site.selecting}
          onClick={() => presentDialog("sites")}>本机总装</button>
      </nav>
      <div className="library-create">
        <button type="button" className="primary" disabled={toolsDisabled} onClick={() => presentDialog("new")}><Icon name="plus" />新建工程</button>
        <button type="button" className="primary" disabled={sitePublicationDisabled} onClick={() => presentDialog("newSite")}><Icon name="plus" />新建总装</button>
      </div>
      <div className="library-import">
        <button type="button" disabled={toolsDisabled} onClick={event => chooseImport(event.currentTarget)}><Icon name="upload" />导入蓝图或工程包</button>
        <SiteImportButton site={site} disabled={sitePublicationDisabled} />
      </div>
    </div>
    {page === "sites" ? <SiteLibrary site={site} /> : <>
      <SiteOpeningStatus site={site} />
      <ProjectLibraryRows {...props} />
    </>}
  </>;
}

function ProjectLibraryRows({ state, libraryState, library, libraryStatus, projectId, title, dirty, toolsDisabled,
  editingDisabled, resizeDisabled, layer, openResize }: Props) {
  const { libraryQuery, setLibraryQuery, showArchived, setShowArchived, presentDialog } = state;
  const { projects, readOnly } = libraryState;
  const { openFromLibrary, toggleArchive, deleteProject, retrieveOriginal, saveCopy } = library;
  const projectActionsDisabled = toolsDisabled || !projectId;
  const query = libraryQuery.trim().toLowerCase();
  const lockedProjects = new Set(readOnly.map(row => row.projectId));
  const matchingProjects = projects.filter(row => !lockedProjects.has(row.id) &&
    Boolean(row.archived) === showArchived && row.title.toLowerCase().includes(query));
  const matchingReadOnly = readOnly.filter(row =>
    Boolean(row.summary?.archived) === showArchived && (row.summary?.title ?? row.projectId).toLowerCase().includes(query));

  return <>
    {libraryStatus.error && <p role="alert" className="inline-error">{libraryStatus.error}</p>}
    <div className="project-library-filters">
      <input className="search" data-dialog-autofocus aria-label="搜索工程" placeholder="搜索本机工程" value={libraryQuery} onChange={(event) => setLibraryQuery(event.target.value)} />
      <label className="archive-filter"><input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} />查看已归档工程</label>
    </div>
    {matchingProjects.length || matchingReadOnly.length ? <div className="picker project-picker">
      {matchingProjects.map((row) => <div className="project-row" key={row.id}>
        <button type="button" className="project-open" disabled={toolsDisabled || !!row.archived} title={row.title} onClick={() => openFromLibrary(row)}>
          <Icon name="folder" /><span>{row.title}</span>{row.id === projectId && <small className="project-current">当前工程</small>}
        </button>
        <div className="project-row-actions">
          <button type="button" disabled={toolsDisabled} aria-label={(row.archived ? "恢复 " : "归档 ") + row.title} onClick={() => toggleArchive(row)}>{row.archived ? "恢复" : "归档"}</button>
          {row.archived && <button type="button" className="project-delete" disabled={toolsDisabled} aria-label={"永久删除 " + row.title} onClick={() => deleteProject(row)}>删除</button>}
        </div>
      </div>)}
      {matchingReadOnly.map(row => <div className="project-row" key={row.projectId}>
        <div><strong>{row.summary?.title ?? row.projectId}</strong>
          <p className="subtle">只读 · {row.reason.code} · {row.reason.bytes.toLocaleString()} / {row.reason.limit.toLocaleString()} 字节</p>
        </div>
        <div className="project-row-actions"><button type="button" disabled={toolsDisabled}
          aria-label={`取回原件 ${row.summary?.title ?? row.projectId}`} onClick={() => retrieveOriginal(row)}>取回原件</button></div>
      </div>)}
    </div> : libraryStatus.loading ? <p className="subtle" role="status">正在读取工程列表…</p> : <p className="subtle">没有匹配的工程。</p>}
    {dirty && <p className="subtle">先完成当前工程保存，再切换工程。</p>}
    <div className="modal-actions modal-footer"><button type="button" disabled={projectActionsDisabled} onClick={() => saveCopy(layer)}>复制当前工程</button><button type="button" onClick={() => presentDialog("rename", title)} disabled={editingDisabled || !projectId}>重命名当前工程</button>
      <button type="button" disabled={resizeDisabled} onClick={openResize}>调整当前工程尺寸</button>
    </div>
  </>;
}
