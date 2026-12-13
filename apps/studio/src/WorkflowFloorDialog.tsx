import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { normalizeFilterSpec } from "../../../packages/core/src/index.ts";
import { BuildViewport } from "./BuildViewport";
import type { BuildHit } from "./buildGeometry.ts";
import type { FloorPickerProps, FloorScene } from "./WorkflowFloorPicker.tsx";
import { WorkflowGeometry, WorkflowGeometryBudget } from "@voxel/workflow-kernel/workflowGeometry";

function columnGeometry(source: FloorScene, x: number, y: number, z: number) {
  // The picker clips its view, while clearance includes hidden floors and beams.
  const blocks = [];
  for (let layer = Math.max(0, y - 2); layer <= Math.min(source.size.height - 1, y + 3); layer++) {
    const block = source.scene.query.blockAt(x, layer, z);
    if (block) blocks.push(block);
  }
  return new WorkflowGeometry(source.size, blocks, undefined, [], new WorkflowGeometryBudget(1000),
    source.blockPreviews, source.templateDataVersion);
}

function standingPoint(source: FloorScene, hit: BuildHit | null, planning: boolean) {
  if (!hit) throw new Error("请点击地块内可见的地板顶面。");
  const { x, y, z, face } = hit;
  if (planning && y === -1) return { ...hit.adjacent, status: "规划脚格，待施工后实测净空" };
  if (face?.axis !== 1 || face.sign !== 1) throw new Error("不可站立，请选择有支撑的地板顶面。");
  const surface = y + face.plane;
  const geometry = columnGeometry(source, x, Math.floor(surface), z);
  const [stance] = geometry.stances(x + .5, z + .5, surface, surface, "actual");
  if (!stance) {
    throw new Error("不可站立：此处缺少支撑或 1.8 格净空不足。");
  }
  const status = geometry.approximateStep(stance, stance) ? "外形为近似值，请运行通行检查" : "可站立：有支撑，脚部净空通过";
  return { x, y: Math.floor(surface), z, status };
}

export default function WorkflowFloorDialog({ source, planning, flags, label, onPick, close }: FloorPickerProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [layer, setLayer] = useState(planning ? 0 : source.size.height - 1);
  const [feedback, setFeedback] = useState<{ text: string; valid: boolean }>();
  const filter = useMemo(() => normalizeFilterSpec({ maxLayer: layer }), [layer]);
  const overlay = useMemo(() => ({
    plane: planning ? { ...source.size, y: layer + 1 } : undefined,
    flags: planning ? flags.filter(flag => flag.y === layer + 1) : flags.filter(flag => flag.y <= layer + 1).map(flag => {
      const { x, y, z } = flag;
      const stance = columnGeometry(source, x, y, z).stances(x + .5, z + .5, y, y + 1).find(at => Math.floor(at.y) === y);
      return { ...flag, y: stance?.y ?? y };
    }),
  }), [source, flags, planning, layer]);
  useLayoutEffect(() => { dialog.current!.showModal(); }, []);
  function mark(hit: BuildHit | null) {
    try {
      const { x, y, z, status } = standingPoint(source, hit, planning);
      if (y >= source.size.height) throw new Error("脚格超出地块高度。");
      onPick([x, y, z].map(String));
      setFeedback({ text: label + " · (" + [x, y, z].join(", ") + ") · " + status, valid: true });
    } catch (error) { setFeedback({ text: (error as Error).message, valid: false }); }
  }
  return <dialog className="workflow-floor-dialog" ref={dialog} aria-label="点地板插旗"
    onPointerDown={event => event.stopPropagation()} onWheel={event => event.stopPropagation()}
    onKeyDown={event => event.stopPropagation()} onClose={event => { event.stopPropagation(); close(); }}>
    <header><strong>标记{label}</strong><button type="button" onClick={() => dialog.current!.close()}>完成标记</button></header>
    <p>{planning ? "点击绿色规划网格，选择未来地板上的脚格。" : "调整剖切上限，点击可见的地板顶面。"}</p>
    <label>{planning ? "规划地板 Y" : "剖切上限 Y"} <input type="range" min="0" max={source.size.height - 1}
      value={layer} onChange={event => { setLayer(event.currentTarget.valueAsNumber); setFeedback(undefined); }} /> <output>{layer}</output></label>
    <section className="workflow-floor-viewport">
      <BuildViewport scene={{ page: source.scene, size: source.size, filter, resetKey: "walk-floor" }}
        materials={{ previews: source.blockPreviews, templateDataVersion: source.templateDataVersion }}
        overlays={{ floor: overlay, onFloorHit: mark }} />
    </section>
    <output aria-live="polite" data-valid={feedback?.valid}>{feedback?.text}</output>
  </dialog>;
}
