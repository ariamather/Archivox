import { useMemo, useRef, useState, type FormEvent } from "react";
import { normalizeSiteName, type SiteFrame } from "../../../../packages/masterplan/src/siteView.ts";
import type { SiteSummary } from "../projectStore/sites.ts";
import { Icon } from "../StudioIcon";
import { siteDisplayName } from "./siteAccess.ts";
import { useSiteLibrary } from "./useSiteLibrary.ts";
import type { SiteWorkspace } from "./useSiteWorkspace.ts";

export function SiteImportButton({ site, disabled }: { site: SiteWorkspace; disabled: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return <>
    <button type="button" disabled={disabled} onClick={() => input.current?.click()}><Icon name="upload" />导入总装 (.voxelsite)</button>
    <input type="file" ref={input} accept=".voxelsite" hidden aria-label="选择总装文件" onChange={event => {
      const file = event.currentTarget.files?.[0];
      event.currentTarget.value = "";
      if (file) site.enterFromUI({ kind: "import", file });
    }} />
  </>;
}

function commonPrefixLength(left: string[], right: string[]) {
  const limit = Math.min(left.length, right.length);
  let length = 0;
  while (length < limit && left[length] === right[length]) length++;
  return length;
}

function siteLabels(rows: SiteSummary[]) {
  const names = new Map<string, string[]>();
  const labels = new Map<string, string>();
  for (const { id, name } of rows) {
    const label = siteDisplayName(id, name);
    labels.set(id, label);
    const ids = names.get(label);
    if (ids) ids.push(id);
    else names.set(label, [id]);
  }
  for (const [label, ids] of names) {
    if (ids.length < 2) continue;
    // Matching prefixes are contiguous in sorted order. Only the two neighbors can require a longer label.
    const points = ids.sort().map(id => [...id]);
    let previous = 0;
    for (const [i, id] of ids.entries()) {
      const next = i + 1 < ids.length ? commonPrefixLength(points[i], points[i + 1]) : 0;
      const length = Math.max(12, previous + 1, next + 1);
      labels.set(id, label + " · " + points[i].slice(0, length).join(""));
      previous = next;
    }
  }
  return labels;
}

function SiteRow({ row, label, frame, site }: { row: SiteSummary; label: string; frame?: SiteFrame; site: SiteWorkspace }) {
  const current = frame?.plan.id === row.id;
  const unitCount = row.unitCount ?? (current && frame.siteRev === row.siteRev ? frame.plan.units.length : null);
  return <li>
    <button type="button" className="site-library-row" title={label + " · " + row.id}
      disabled={site.busy} onClick={() => site.openFromLibrary(row.id)}>
      <strong>{label}</strong>
      <span>{unitCount === null ? "单元数未知" : `${unitCount} 个单元`}</span>
      <span>r{row.siteRev}</span>
      <span>{row.updatedAt === null ? "时间未知" : new Date(row.updatedAt).toLocaleString()}</span>
      <span>{current ? "当前总装 · 进入" : "打开"}</span>
    </button>
    <details className="site-library-id">
      <summary aria-label={label + "的完整 ID"}>完整 ID</summary>
      <input aria-label={label + "的总装 ID"} value={row.id} readOnly onFocus={event => event.currentTarget.select()} />
    </details>
  </li>;
}

export function SiteLibrary({ site }: { site: SiteWorkspace }) {
  const [query, setQuery] = useState("");
  const { list, reload } = useSiteLibrary();
  const labels = useMemo(() => siteLabels(list.status === "ready" ? list.rows : []), [list]);
  const search = query.trim().toLowerCase();
  const rows = list.status === "ready" ? list.rows : [];
  const matched = rows.filter(row => row.name.toLowerCase().includes(search) || row.id.toLowerCase().includes(search));
  return <>
    <input className="search site-search" aria-label="搜索总装" placeholder="搜索总装名称或 ID" value={query}
      onChange={event => setQuery(event.currentTarget.value)} data-dialog-autofocus />
    {site.dirty && <p className="subtle" role="status">请先保存当前建筑的改动。</p>}
    <SiteOpeningStatus site={site} verifyPublication={() => {
      setQuery("");
      reload(site.clearUnconfirmedPublication);
    }} verifying={list.status === "loading"} />
    {list.status === "loading" && <p className="subtle" role="status">正在读取总装列表…</p>}
    {list.status === "error" && <div className="library-feedback">
      <p role="alert" className="inline-error">{list.message}</p>
      {!site.publicationUnconfirmed && <button type="button" onClick={() => reload()}>重试读取总装</button>}
    </div>}
    {list.status === "ready" && (matched.length ? <ul className="site-library-list">
      {matched.map(row => <SiteRow key={row.id} row={row} label={labels.get(row.id)!} frame={site.store?.frame} site={site} />)}
    </ul> : <p className="subtle" role="status">{rows.length ? "没有匹配的总装。" : "还没有本机总装。"}</p>)}
  </>;
}

export function SiteOpeningStatus({ site, verifyPublication, verifying }: {
  site: SiteWorkspace; verifyPublication?: () => void; verifying?: boolean;
}) {
  return <>
    {site.issue && <p className="inline-error" role="alert">{site.issue}</p>}
    {site.publicationUnconfirmed && <div className="library-feedback">
      <p className="inline-error" role="alert">无法确认发布结果，请返回本机总装刷新核查。</p>
      {verifyPublication ? <button type="button" onClick={verifyPublication} disabled={verifying}>刷新核查</button>
        : <button type="button" onClick={site.showPublicationLibrary}>查看总装库</button>}
    </div>}
    {site.selecting && <div className="library-feedback">
      <span role="status">正在打开总装…</span><button type="button" onClick={site.cancelSelection}>取消当前操作</button>
    </div>}
  </>;
}

function validatedName(value: string) {
  try { return normalizeSiteName(value); }
  catch { return undefined; }
}

export function NewSiteForm({ site, close }: { site: SiteWorkspace; close: () => void }) {
  const [value, setValue] = useState("");
  const name = validatedName(value);
  function submit(event: FormEvent) {
    event.preventDefault();
    if (name) site.enterFromUI({ kind: "new", name });
  }
  return <form onSubmit={submit}>
    <label className="form-label">总装名称<input required maxLength={80} data-dialog-autofocus value={value} disabled={site.selecting}
      onChange={event => setValue(event.currentTarget.value)} /></label>
    <p className="subtle">空总装 · 初始平地 · 可在地形中调整</p>
    {value.trim() && !name && <p className="inline-error" role="alert">总装名称须为 1 至 80 个字符，且不能含控制字符。</p>}
    <SiteOpeningStatus site={site} />
    <div className="modal-actions modal-footer">
      <button type="button" onClick={close}>取消</button>
      <button type="submit" className="primary" disabled={!name || site.busy || site.publicationUnconfirmed}>创建并进入</button>
    </div>
  </form>;
}
