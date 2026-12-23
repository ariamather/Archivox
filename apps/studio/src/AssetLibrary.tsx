import { useEffect, useRef, useState, type FormEvent } from "react";
import { copyAssetVersion, listAssets, saveAsset, type ProjectRecord } from "./storage.ts";
import { type Asset, type AssetVersion } from "./projectStore/assets.ts";
import { ProjectAssetFiles, ProjectSourceFile, type FileCategory } from "./ProjectAssetFiles";
import { projectAssetReadScope, projectAssetWriteScope } from "./projectAttachmentAdmission.ts";
import { studioProjectScope, type ProjectLiveScope, checkProjectLiveScope } from "./projectStore/scope.ts";
import "./asset-library.css";

const assetCategories = [["blocks", "方块素材"], ["source", "导入源"], ["references", "参考图"], ["exports", "导出成果"]] as const;
type AssetCategory = "blocks" | "source" | FileCategory;

interface Selection extends Pick<AssetVersion, "size" | "blocks"> {
  title?: string;
}

type AssetMutation = { changed: (projectId: string, generation: number) => Promise<void>; release: () => void; scope: ProjectLiveScope };

interface AssetLibraryProps {
  projectId: string;
  generation: number;
  activeProjects: ReadonlyArray<Pick<ProjectRecord, "id" | "title" | "archived" | "generation">>;
  mode: "browse" | "save";
  selection?: Selection;
  actionsLocked: () => boolean;
  readScope: ProjectLiveScope;
  canPlace: boolean;
  onPlace: (asset: Asset, version: AssetVersion) => void;
  onCancel: () => void;
  beginMutation: () => AssetMutation | undefined;
  onSaved?: (asset: Asset) => void;
}

function sizeLabel({ width, height, length }: AssetVersion["size"]) {
  return `${width} × ${height} × ${length}`;
}

function sortAssets(assets: Asset[]) {
  return assets.sort((a, b) => b.updated - a.updated || a.title.localeCompare(b.title, "zh-CN"));
}

export function AssetLibrary({
  projectId, generation, activeProjects, mode, selection, actionsLocked, readScope, canPlace, onPlace, onCancel, beginMutation, onSaved,
}: AssetLibraryProps) {
  const [sourceId, setSourceId] = useState(projectId);
  const [category, setCategory] = useState<AssetCategory>("blocks");
  const [read, setRead] = useState<{ sourceId: string; generation: number | undefined; assets: Asset[] }>();
  const [refresh, setRefresh] = useState(0);
  const [readError, setReadError] = useState("");
  const [query, setQuery] = useState("");
  const [assetId, setAssetId] = useState("");
  const [versionNumber, setVersionNumber] = useState<number>();
  const [targetId, setTargetId] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveTarget, setSaveTarget] = useState("");
  const [title, setTitle] = useState(selection?.title ?? "");
  const [working, setWorking] = useState(false);
  const mutation = useRef(false);
  const mounted = useRef(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  const own = sourceId === projectId;
  const locked = actionsLocked();
  const sourceGeneration = own ? generation : activeProjects.find(({ id }) => id === sourceId)?.generation;
  const projects = activeProjects.filter((project) => project.id !== projectId && !project.archived);
  const titleCounts = new Map<string, number>();
  for (const { title } of projects) titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);

  function projectLabel(project: (typeof projects)[number]) {
    return (titleCounts.get(project.title) ?? 0) > 1 ? `${project.title} · ${project.id.slice(0, 8)}` : project.title;
  }

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (category !== "blocks") return;
    const read = new AbortController();
    const route = studioProjectScope(readScope, { signal: read.signal, verifyCurrent() {} });
    void projectAssetReadScope(sourceId, route).then(scope => listAssets(sourceId, scope)).then(assets => {
      checkProjectLiveScope(route);
      setRead({ sourceId, generation: sourceGeneration, assets: sortAssets(assets) });
      setReadError("");
    }).catch((failure: unknown) => {
      if (!route.signal.aborted) setReadError(failure instanceof Error ? failure.message : String(failure));
    });
    return () => read.abort();
  }, [sourceId, category, refresh, sourceGeneration, locked, readScope]);

  const sourceAssets = read?.sourceId === sourceId && read.generation === sourceGeneration ? read.assets : undefined;
  const loaded = sourceAssets !== undefined;
  const assets = sourceAssets ?? [];
  const matching = assets.filter((asset) => asset.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const activeAsset = matching.find(({ id }) => id === assetId) ?? matching[0];
  const latest = activeAsset?.versions.at(-1);
  const version = activeAsset?.versions.find((current) => current.version === versionNumber) ?? latest;
  const updating = assets.find(({ id }) => id === saveTarget);

  function changeSource(next: string) {
    setSourceId(next);
    setAssetId("");
    setVersionNumber(undefined);
    setQuery("");
    setReadError("");
    setError("");
    setStatus("");
  }

  function run(work: (owner: AssetMutation) => Promise<void>) {
    if (mutation.current || actionsLocked()) return;
    const owner = beginMutation();
    if (!owner) return;
    mutation.current = true;
    setWorking(true);
    setError("");
    setStatus("");
    void work(owner).catch((failure: unknown) => {
      if (mounted.current) setError(failure instanceof Error ? failure.message : String(failure));
    }).finally(() => {
      mutation.current = false;
      owner.release();
      if (mounted.current) setWorking(false);
    });
  }

  function submitSelection(event: FormEvent) {
    event.preventDefault();
    if (!selection || (saveTarget && !updating)) return;
    run(async ({ scope: route, changed }) => {
      const scope = await projectAssetWriteScope(projectId, generation, route);
      const result = await saveAsset({
        projectId, expectedGeneration: generation, size: selection.size, blocks: selection.blocks,
        title, assetId: updating?.id, expectedVersion: updating?.versions.at(-1)?.version,
      }, scope);
      await changed(projectId, result.generation);
      if (!mounted.current) return;
      setAssetId(result.asset.id);
      setVersionNumber(result.asset.versions.at(-1)?.version);
      setQuery("");
      setRefresh((value) => value + 1);
      setStatus(updating ? "已保存新版本。" : "已保存素材。");
      setSaving(false);
      onSaved?.(result.asset);
    });
  }

  function copy(asset: Asset, version: AssetVersion, destination: string) {
    run(async ({ scope: route, changed }) => {
      const expectedGeneration = destination === projectId ? generation : projects.find(project => project.id === destination)?.generation;
      if (expectedGeneration === undefined) throw new Error("目标工程已更新，请重新打开素材库。");
      const scope = await projectAssetWriteScope(destination, expectedGeneration, route, asset.projectId);
      const result = await copyAssetVersion({
        sourceProjectId: asset.projectId, sourceAssetId: asset.id, version: version.version,
        targetProjectId: destination, expectedGeneration,
      }, scope);
      await changed(destination, result.generation);
      if (destination === projectId) {
        if (!mounted.current) return;
        changeSource(projectId);
        setAssetId(result.asset.id);
        setRefresh((value) => value + 1);
        setStatus("已复制到当前工程。");
      } else if (mounted.current) {
        const target = projects.find(({ id }) => id === destination);
        setStatus(target ? `已复制到「${target.title}」。` : "已复制素材。");
      }
    });
  }

  return <div className="asset-library">
    {readError && category === "blocks" && <p role="alert" className="asset-library-error">{readError} <button type="button"
      onClick={() => { setReadError(""); setRefresh((value) => value + 1); }}>重新载入</button></p>}
    {error && <p role="alert" className="asset-library-error">{error}</p>}
    {status && <p role="status" className="asset-library-status">{status}</p>}
    {mode === "save" || saving ? (selection ? <form onSubmit={submitSelection}>
      <p className="subtle">{sizeLabel(selection.size)} · {selection.blocks.length.toLocaleString()} 个方块</p>
      <label className="form-label">保存到
        <select aria-label="保存到" value={saveTarget} disabled={working || locked || !loaded} onChange={(event) => setSaveTarget(event.target.value)}>
          <option value="">新建素材</option>
          {assets.map((asset) => <option key={asset.id} value={asset.id}>{asset.title}（新增版本）</option>)}
        </select>
      </label>
      {saveTarget === "" ? <label className="form-label">素材名称
        <input autoFocus={mode === "browse"} data-dialog-autofocus required maxLength={80} value={title} disabled={working || locked} onChange={(event) => setTitle(event.target.value)} />
      </label> : <p className="subtle">保存后可继续选择旧版。场景中的素材实例可独立编辑。</p>}
      <div className="modal-actions modal-footer">
        <button type="button" disabled={working} onClick={mode === "browse" ? () => setSaving(false) : onCancel}>取消</button>
        <button type="submit" className="primary"
          disabled={working || locked || !loaded || selection.blocks.length === 0 || (saveTarget ? !updating : !title.trim())}>
          {working ? "正在保存…" : saveTarget ? "保存新版本" : "保存素材"}
        </button>
      </div>
    </form> : <p className="subtle">先在画布选区或选择命名部件。</p>) : <>
      <div className="asset-library-categories" role="group" aria-label="素材类型">
        {assetCategories.map(([id, label]) => <button type="button" key={id} aria-pressed={category === id}
          disabled={working || (sourceId === null && id !== "blocks")} onClick={() => {
            if (category === id) return;
            setCategory(id);
            setQuery("");
            setReadError("");
            setStatus("");
            setError("");
          }}>{label}</button>)}
      </div>
      <div className="asset-library-fields">
        <label className="form-label">素材来源
          <select aria-label="素材来源" value={sourceId} disabled={working} onChange={(event) => changeSource(event.target.value)}>
            <option value={projectId}>当前工程</option>
            {projects.map((project) => <option key={project.id} value={project.id}>{projectLabel(project)}</option>)}
          </select>
        </label>
        <label className="form-label">搜索素材
          <input type="search" value={query} placeholder={category === "blocks" ? "素材名称" : category === "references" ? "文件名或任务内容" : "文件名"} onChange={(event) => {
            setQuery(event.target.value);
            setVersionNumber(undefined);
          }} />
        </label>
      </div>
      {category === "source" && <ProjectSourceFile key={sourceId} projectId={sourceId} query={query}
        generation={sourceGeneration} actionsLocked={actionsLocked} readScope={readScope} />}
      {(category === "references" || category === "exports") &&
        <ProjectAssetFiles key={`${sourceId}:${category}`} projectId={sourceId} category={category} query={query}
          actionsLocked={actionsLocked} readScope={readScope} />}
      {category === "blocks" && <>
        {!loaded && !readError && <p role="status" className="subtle">正在读取素材…</p>}
        {loaded && matching.length === 0 && <p className="subtle">{query.trim()
          ? "没有匹配的素材。"
          : own ? "当前工程没有素材。可以保存选区或复制其他工程的素材。" : "这里没有素材。"}</p>}
        {matching.length > 0 && <div className="asset-library-results">
          <div className="picker asset-library-list" aria-label="素材列表">
            {matching.map((asset) => <button type="button" aria-pressed={asset.id === activeAsset?.id} key={asset.id} disabled={working}
              title={asset.title} onClick={() => { setAssetId(asset.id); setVersionNumber(undefined); setError(""); setStatus(""); }}>
              <span>{asset.title}</span><small>{asset.versions[0]?.source && asset.versions.length === 1
                ? `源第 ${asset.versions[0].source.version} 版`
                : `${asset.versions.length.toLocaleString()} 个版本`}</small>
            </button>)}
          </div>
          {activeAsset && version && <section className="asset-library-detail" aria-label={`${activeAsset.title}的版本`}>
            <div className="asset-library-fields">
              <label className="form-label">版本
                <select aria-label="版本" value={version.version} disabled={working} onChange={(event) => setVersionNumber(Number(event.target.value))}>
                  {[...activeAsset.versions].reverse().map((option) => <option key={option.version} value={option.version}>
                    第 {option.version} 版{option === latest ? "（最新）" : ""}
                  </option>)}
                </select>
              </label>
              <p className="subtle">{sizeLabel(version.size)} · {version.blocks.length.toLocaleString()} 个方块</p>
            </div>
            {version.source && <p className="subtle asset-library-origin">来源 {version.source.projectTitle ?? version.source.projectId ?? "外部工程"} · 第 {version.source.version} 版</p>}
            {own ? <>
              <div className="modal-actions asset-place">
                {!locked && !canPlace && <p className="subtle">先在画布选择放置起点。</p>}
                <button type="button" className="primary" disabled={working || !canPlace}
                  onClick={() => onPlace(activeAsset, version)}>放置此版本</button>
              </div>
              {projects.length > 0 && <div className="asset-library-copy">
                <label className="form-label">复制到工程
                  <select aria-label="复制到工程" value={targetId} disabled={working || locked} onChange={(event) => setTargetId(event.target.value)}>
                    <option value="">选择目标工程</option>
                    {projects.map((project) => <option key={project.id} value={project.id}>{projectLabel(project)}</option>)}
                  </select>
                </label>
                <button type="button" disabled={working || locked || !projects.some(({ id }) => id === targetId)}
                  onClick={() => copy(activeAsset, version, targetId)}>复制此版本</button>
              </div>}
            </> : <div className="modal-actions">
              <button type="button" className="primary" disabled={working || locked} onClick={() => copy(activeAsset, version, projectId)}>复制到当前工程</button>
            </div>}
          </section>}
        </div>}
        {own && selection && <div className="modal-actions modal-footer">
          <button type="button" disabled={working || locked} onClick={() => {
            setTitle(selection.title ?? "");
            setSaveTarget("");
            setError("");
            setStatus("");
            setSaving(true);
          }}>保存选区</button>
        </div>}
      </>}
    </>}
  </div>;
}
