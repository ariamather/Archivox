import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { normalizeFilterSpec } from "../../../packages/core/src/index.ts";
import type { PartBox } from "../../../packages/core/src/parts.ts";
import { BuildViewport } from "./BuildViewport.tsx";
import type { FloorScene } from "./WorkflowFloorPicker.tsx";
import type { ShellConflictDiff } from "../../../packages/core/src/workflowShellConflict.ts";
import { buildAxes } from "@voxel/workflow-kernel/buildInspection";
import { coordinates } from "./workflowBoardModel.ts";
import "./workflow-floor-palette.css";

// Limit the projected faces and hit edges per camera frame, independent of the size of the candidate.
const cellsPerPage = 256;
type Cell = ShellConflictDiff["cells"][number];

function groupCells(cells: readonly Cell[]) {
  const groups = new Map<string, Cell[]>();
  for (const cell of cells) {
    const group = groups.get(cell.clusterId);
    if (group) group.push(cell);
    else groups.set(cell.clusterId, [cell]);
  }
  return groups;
}

function frameCells(cells: readonly Cell[]): PartBox {
  const min = { ...cells[0].position }, max = { ...min };
  for (const { position } of cells) for (const axis of buildAxes) {
    min[axis] = Math.min(min[axis], position[axis]);
    max[axis] = Math.max(max[axis], position[axis]);
  }
  for (const axis of buildAxes) { min[axis] -= 2; max[axis] += 2; }
  return { min, max };
}

export default function WorkflowShellSection({ source, diff, close }: { source: FloorScene; diff: ShellConflictDiff; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [mounted, setMounted] = useState(false);
  const [clusterIndex, setClusterIndex] = useState(-1);
  const [page, setPage] = useState(0);
  const [layer, setLayer] = useState(source.size.height - 1);
  const cluster = diff.clusters[clusterIndex];
  const groups = useMemo(() => groupCells(diff.cells), [diff]);
  const cells = cluster ? groups.get(cluster.id)! : diff.cells;
  const slice = useMemo(() => cells.slice(page * cellsPerPage, (page + 1) * cellsPerPage), [cells, page]);
  const focus = useMemo(() => frameCells(slice), [slice]);
  const command = useMemo(() => ({ id: clusterIndex + "/" + page, focus, camera: "perspective" as const }), [clusterIndex, page, focus]);
  const filter = useMemo(() => normalizeFilterSpec({ maxLayer: layer }), [layer]);
  const guides = useMemo(() => Array.from(groupCells(slice), ([id, group]) => ({
    kind: "shell-conflict" as const, id, label: "外壳改动",
    boxes: group.filter(cell => cell.position.y <= layer).map(({ position }) => ({ min: position, max: position })),
  })), [slice, layer]);
  useLayoutEffect(() => {
    dialog.current!.showModal();
    // The renderer measures its canvas to fit the first page. A closed dialog has no dimensions.
    setMounted(true);
  }, []);
  function focusCluster(index: number) {
    setClusterIndex(index);
    setPage(0);
    setLayer(index < 0 ? source.size.height - 1 : diff.clusters[index].bounds.max.y);
  }
  return <dialog ref={dialog} className="workflow-floor-dialog workflow-shell-section" aria-label="外壳改动剖面"
    onPointerDown={event => event.stopPropagation()} onWheel={event => event.stopPropagation()}
    onKeyDown={event => event.stopPropagation()} onClose={event => { event.stopPropagation(); close(); }}>
    <header><strong>外壳改动剖面</strong><button type="button" onClick={() => dialog.current!.close()}>关闭剖面</button></header>
    <p>点击琥珀色方格可定位对应的外壳改动。</p>
    <div className="workflow-shell-actions" role="group" aria-label="定位连通片">
      <button type="button" aria-pressed={!cluster} onClick={() => focusCluster(-1)}>全部 {diff.clusters.length} 处</button>
      <button type="button" disabled={clusterIndex <= 0} onClick={() => focusCluster(clusterIndex - 1)}>上一处</button>
      <button type="button" disabled={clusterIndex + 1 >= diff.clusters.length}
        onClick={() => focusCluster(clusterIndex + 1)}>{cluster ? "下一处" : "定位第一处"}</button>
      {cluster && <output aria-live="polite">第 {clusterIndex + 1} 处 · {cluster.cellCount} 格 · ({coordinates(cluster.sampleCoord)}){cluster.touchesEntity && " · 含 NBT"}</output>}
    </div>
    {diff.clusters.length > 8 && <form className="workflow-shell-actions" onSubmit={event => {
      event.preventDefault();
      const index = Number(new FormData(event.currentTarget).get("cluster")) - 1;
      focusCluster(index);
    }}>
      <label>跳至第 <input name="cluster" aria-label="连通片序号" type="number" min="1" max={diff.clusters.length} required /> 处</label>
      <button type="submit">定位</button>
    </form>}
    {cluster && <p>样本改动 · <code>{cells[0].before}</code> → <code>{cells[0].after}</code> · {cells[0].partId}</p>}
    {cells.length > cellsPerPage && <div className="workflow-shell-actions" role="group" aria-label="分组查看改动格">
      <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)}>上一组</button>
      <output>显示第 {page * cellsPerPage + 1}–{page * cellsPerPage + slice.length} 格，共 {cells.length} 格</output>
      <button type="button" disabled={(page + 1) * cellsPerPage >= cells.length} onClick={() => setPage(page + 1)}>下一组</button>
    </div>}
    <label>剖切上限 Y <input type="range" min="0" max={source.size.height - 1} value={layer}
      onChange={event => setLayer(event.currentTarget.valueAsNumber)} /><output>{layer}</output></label>
    <section className="workflow-floor-viewport">
      {mounted && <BuildViewport scene={{ page: source.scene, size: source.size, filter, resetKey: diff.diffDigest }}
        materials={{ previews: source.blockPreviews, templateDataVersion: source.templateDataVersion }}
        camera={{ command }}
        overlays={{ guides, selectedGuide: cluster?.id,
          onGuide: id => focusCluster(diff.clusters.findIndex(item => item.id === id)) }} />}
    </section>
  </dialog>;
}
