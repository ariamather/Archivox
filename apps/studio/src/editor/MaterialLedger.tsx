import { useMemo } from "react";
import { clipBoundsFromBox, isBlockVisibleInFilter, normalizeFilterSpec, type FilterSpec, type SceneBlock, type SceneQueryHandle } from "../../../../packages/core/src/index";
import type { InspectionSettings } from "../../../../packages/project-file/src/inspection";
import { countMaterials } from "../materialCounts";

import type { BuildSelection } from "@voxel/workflow-kernel/buildInspection";

type Props = {
  active: boolean;
  query: SceneQueryHandle;
  filter?: FilterSpec;
  selection?: BuildSelection | null;
  scope: string;
  title: string;
  generation: number;
  settings: InspectionSettings;
  disabled: boolean;
  name: (state: string) => string;
  update: (next: InspectionSettings) => void;
  exportCsv: (csv: string) => void;
  copyCsv: (csv: string) => void;
};

function csvCell(value: string | number) {
  const cell = String(value);
  const safe = /^[=+@\-\t\r]/.test(cell) ? "'" + cell : cell;
  return '"' + safe.replace(/"/g, '""') + '"';
}

export function MaterialLedger({ active, query, filter, selection, scope, title, generation, settings, disabled, name, update, exportCsv, copyCsv }: Props) {
  const counted = useMemo(() => {
    if (!active) return null;
    const selectedBounds = selection?.kind === "box" ? clipBoundsFromBox(selection) : null;
    const { clipBounds } = normalizeFilterSpec({ cut: filter?.clipBounds, visibleBounds: selectedBounds });
    return countMaterials(visit => {
      const add = (block: SceneBlock) => { if (!filter || isBlockVisibleInFilter(block, filter)) visit(block); };
      if (selection?.kind === "blocks") {
        for (const { x, y, z } of selection.positions) {
          const block = query.blockAt(x, y, z);
          if (block) add(block);
        }
      } else if (clipBounds) query.forEachInBounds(clipBounds, add);
      else query.forEachBlock(add);
    });
  }, [active, query, filter, selection]);
  const rows = counted?.rows ?? null;
  const blockCount = counted?.blockCount ?? 0;
  function csv() {
    const header = ["工程", "修订", "范围", "方块 ID", "名称", "建筑方块数", "备料数量", "已备", "待备"];
    const data = (rows ?? []).map(({ id, cells, items }) => {
      const ready = Math.min(items, settings.supplies[id] ?? 0);
      return [title, generation, scope, id, name(id), cells, items, ready, items - ready];
    });
    return [header, ...data].map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
  }
  const missing = rows?.reduce((total,row) => total + Math.max(0, row.items - (settings.supplies[row.id] ?? 0)), 0) ?? 0;
  return <section className="panel-section material-section" hidden={!active}>
    <div className="section-heading"><h2>已用材料</h2><span>{rows?.length ?? 0} 种</span></div>
    <p className="subtle">{scope} · {blockCount.toLocaleString()} 个建筑方块</p>
    <ul>{rows?.map(({ id, cells, items }) => <li key={id} title={id}>
      <label><input type="checkbox" checked={(settings.supplies[id] ?? 0) >= items} disabled={disabled || !items}
        onChange={event => update({ ...settings, supplies: { ...settings.supplies,
          [id]: event.target.checked ? Math.max(items, settings.supplies[id] ?? 0) : 0 } })} />
        {name(id)}{cells !== items && <small>备 {items}</small>}</label><b>{cells.toLocaleString()}</b>
    </li>)}</ul>
    {(rows === null || rows.length > 0) && <details><summary>备料与工时</summary>
      <p>待备 {missing.toLocaleString()} 件。双层台阶备两件，门和床按完整一件计。模组按格估算，伪装材料另备。</p>
      <label>放置速度（格／分钟）<input aria-label="每分钟放置方块数" type="number" min={1} max={3600} key={settings.blocksPerMinute}
        defaultValue={settings.blocksPerMinute} disabled={disabled} onBlur={event => {
          const n = event.currentTarget.valueAsNumber;
          if (Number.isInteger(n) && n >= 1 && n <= 3600 && n !== settings.blocksPerMinute) update({ ...settings, blocksPerMinute: n });
          else event.currentTarget.value = String(settings.blocksPerMinute);
        }} /></label>
      <p>预计放置 {Math.ceil(blockCount / settings.blocksPerMinute)} 分钟。采集、合成和移动另计。</p>
      <button type="button" onClick={() => copyCsv(csv())}>复制材料表</button>
      <button type="button" onClick={() => exportCsv(csv())}>导出材料 CSV</button>
    </details>}
  </section>;
}
