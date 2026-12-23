import { useEffect, useMemo, useRef, useState } from "react";
import {
  formatBlockState, initialBlockProperties,
} from "../../../packages/mod-resources/src/index.ts";
import { BlockStateEditor, blockStateId } from "./BlockStateEditor";

import { vanillaKey, vanillaVersion, type LibrarySnapshot } from "./resourceLibrary";

type Props = {
  catalog: LibrarySnapshot | null;
  importFiles: (files: File[]) => void;
  pickNativeResources?: () => void;
  removeSource: (key: string) => void;
  installBase: () => void;
  busy: boolean;
  baseNotice: string;
  brush: string;
  onUseBrush: (state: string) => void;
  disabled?: boolean;
  cacheNotice?: string;
};

const pageSize = 12;

function focusSelection(heading: HTMLHeadingElement | null) {
  heading?.parentElement?.scrollIntoView({ block: "nearest" });
  heading?.focus({ preventScroll: true });
}

export function ModResources({ catalog, importFiles, pickNativeResources, removeSource, installBase, busy, baseNotice, brush, onUseBrush, disabled, cacheNotice }: Props) {
  const picker = useRef<HTMLInputElement>(null);
  const selectedHeading = useRef<HTMLHeadingElement>(null);
  const [selectedId, setSelectedId] = useState<string>();
  const [filter, setFilter] = useState("");
  const [page, setPage] = useState(0);
  useEffect(() => {
    if (selectedId) focusSelection(selectedHeading.current);
  }, [selectedId]);

  const query = filter.trim().toLowerCase();
  const matches = useMemo(() => catalog?.blocks.filter(({ id, name, agent }) =>
    [id, name, agent?.nameEn ?? "", agent?.nameZh ?? ""].some(label => label.toLowerCase().includes(query))) ?? [], [catalog, query]);
  const selected = useMemo(() => catalog?.blocks.find((entry) => entry.id === selectedId), [catalog, selectedId]);
  const pages = Math.max(1, Math.ceil(matches.length / pageSize));
  const activePage = Math.min(page, pages - 1);

  return (
    <details className="mod-resources">
      <summary>本地材质库</summary>
      <div className="mod-resources-body">
        {catalog?.sources.some(source => source.key === vanillaKey) ? <p>原版基础材质 · Java {vanillaVersion}</p>
          : <div><p role="status">{baseNotice || "原版基础材质尚未就绪。"}</p>
            <button type="button" onClick={installBase} disabled={busy || baseNotice.startsWith("正在")}>下载原版材质</button></div>}
        <button type="button" disabled={disabled || busy} onClick={pickNativeResources ?? (() => picker.current?.click())}>导入 JAR 或资源包</button>
        <input ref={picker} type="file" accept=".jar,.zip" multiple hidden aria-label="选择模组 JAR"
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            if (files.length && !disabled) { importFiles(files); setPage(0); setFilter(""); setSelectedId(undefined); }
          }} />
        {busy && <p role="status">正在读取本地材质库…</p>}
        {cacheNotice && <p role="status">{cacheNotice}</p>}
        {catalog && catalog.sources.length > 0 && <>
          <ul className="mod-catalog-file" aria-label="材质来源，优先级从高到低">
            {[...catalog.sources].reverse().map(source => <li key={source.key}>
              <span>{source.file} · {source.count ? source.count.toLocaleString() + " 种方块" : source.assets.toLocaleString() + " 个资源文件"}</span>
              {source.key !== vanillaKey && <button type="button" disabled={disabled || busy}
                aria-label={"移除 " + source.file} onClick={() => removeSource(source.key)}>移除</button>}
            </li>)}
          </ul>
          <input type="search" aria-label="搜索模组方块" placeholder="搜索名称或方块 ID" value={filter} onChange={(event) => {
            setFilter(event.target.value);
            setPage(0);
          }} />
          {matches.length > 0 ? <>
            <ul className="mod-catalog-list" aria-label="匹配的模组方块" key={activePage}>
              {matches.slice(activePage * pageSize, (activePage + 1) * pageSize).map((entry) =>
                <li key={entry.id}>
                  <button type="button" data-block-id={entry.id} aria-pressed={entry.id === selectedId} onClick={() => {
                    if (selectedId === entry.id) focusSelection(selectedHeading.current);
                    else setSelectedId(entry.id);
                  }}>
                    <span>{entry.name}</span>{entry.name !== entry.id && <small>{entry.id}</small>}
                  </button>
                </li>)}
            </ul>
            {pages > 1 && <nav className="mod-catalog-pages" aria-label="模组方块分页">
              <button type="button" disabled={activePage === 0} onClick={() => setPage(activePage - 1)}>上一页</button>
              <span role="status">{activePage + 1} / {pages}</span>
              <button type="button" disabled={activePage === pages - 1} onClick={() => setPage(activePage + 1)}>下一页</button>
            </nav>}
          </> : <p role="status">没有匹配的方块。</p>}
          {selected && <section className="mod-catalog-selection" aria-label="选中的模组方块">
            <h3 ref={selectedHeading} tabIndex={-1}>{selected.name}</h3>
            <BlockStateEditor key={selected.id} resource={selected}
              state={blockStateId(brush) === selected.id ? brush : formatBlockState(selected.id, selected.agent?.defaults ?? initialBlockProperties(selected))}
              activeBrush={brush} onApply={onUseBrush} disabled={disabled || busy} />
          </section>}
        </>}
      </div>
    </details>
  );
}
