import { useMemo, useState } from "react";
import { normalizeBuildBlockState, type BuildBlockCatalog } from "../../../packages/agent-tools/src/build-operations.ts";
import { blockState } from "../../../packages/schematic/src/exchange-common.ts";
import { listAgentMaterialBlocks } from "@voxel/workflow-kernel/agentMaterialsCatalog";
import "./workflow-floor-palette.css";

export type PaletteCatalog = BuildBlockCatalog;

function PaletteSearch({ catalog }: { catalog?: PaletteCatalog }) {
  const [source, setSource] = useState("");
  const [query, setQuery] = useState("");
  const [pages, setPages] = useState([0]);
  const [notice, setNotice] = useState("");
  const offset = pages[pages.length - 1];
  const result = useMemo(() => {
    try {
      const term = query.trim();
      const search = source && !term.includes(":") ? source + ":" + term : term;
      if (source && !search.startsWith(source + ":")) return { rows: [], next: null };
      const exact = search.includes("[") ? normalizeBuildBlockState(search, catalog) : undefined;
      const response = listAgentMaterialBlocks({ query: exact?.split("[")[0] ?? search, limit: 24, offset }, catalog);
      return { rows: response.blocks.filter(row => !exact || row.id === exact.split("[")[0]).map(row => ({
        state: exact ?? blockState(row.id, row.defaults ?? {}), name: row.name, tone: row.tone,
      })), next: exact ? null : response.nextOffset };
    } catch (error) { return { rows: [], next: null, error: (error as Error).message }; }
  }, [catalog, query, offset, source]);
  return <div className="workflow-palette-search">
    <label>方块来源 <select value={source} onChange={event => {
      setSource(event.target.value); setQuery(""); setPages([0]); setNotice("");
    }}>
      <option value="">全部</option><option value="minecraft">原版</option>
      <option value="create">Create</option><option value="copycats">Copycats+</option>
    </select></label>
    <label>查询方块或完整 BlockState <input type="search" maxLength={512} value={query} onChange={event => {
      setQuery(event.target.value); setPages([0]); setNotice("");
    }} placeholder={source ? "输入当前来源的方块 ID 或完整状态" : "minecraft:oak_stairs[facing=east]"} /></label>
    <ul aria-label="候选方块">{result.rows.map(({ state, name, tone }) => <li key={state}>
      <button type="button" aria-label={"复制 " + state} onClick={async () => {
        try { await navigator.clipboard.writeText(state); setNotice("已复制 " + state); }
        catch { setNotice("复制失败，可选中方块的 BlockState 文本复制。"); }
      }}><i style={{ backgroundColor: tone }} aria-hidden="true" />{name}</button><code>{state}</code>
    </li>)}</ul>
    {!result.rows.length && <p>{result.error ?? "没有匹配的方块。"}</p>}
    <div className="workflow-palette-pages">
      <button type="button" disabled={pages.length === 1} onClick={() => setPages(pages.slice(0, -1))}>上一页</button>
      <span>第 {pages.length} 页</span>
      <button type="button" disabled={result.next === null} onClick={() => setPages([...pages, result.next!])}>下一页</button>
      <output aria-live="polite">{notice}</output>
    </div>
  </div>;
}

export function WorkflowPaletteStrip({ catalog }: { catalog?: PaletteCatalog }) {
  const [open, setOpen] = useState(false);
  return <details className="workflow-palette-strip" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>候选色板</summary>{open && <PaletteSearch catalog={catalog} />}
  </details>;
}
