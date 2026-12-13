import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import type { Position } from "../../../packages/core/src/parts.ts";
import type { ReplicationBox, ReplicationBudget, ReplicationExpected, ReplicationObserved,
  ReplicationPoint, ReplicationWaiverAudit } from "../../../packages/core/src/workflowReplicationTypes.ts";
import type { ReviewImage, ReviewRow } from "./workflowBoardReview.ts";

const axes = ["x", "y", "z"] as const;

export function ReviewError({ error }: { error: string }) {
  return error ? <p role="alert" className="workflow-problem">{error}</p> : null;
}

const waiverRetirementLabels: Record<ReplicationWaiverAudit["reason"], string> = {
  reference_changed: "参考照片或约束已变更",
  layout_changed: "布局已变更",
  candidate_changed: "施工候选已变更",
  replaced: "已被新的豁免取代",
};

export function ReviewWaiverStatus({ row }: { row: ReviewRow }) {
  return <>
    {row.waiver && <p>豁免 · {row.waiver.name} · {row.waiver.reason}</p>}
    {row.waiverAudit?.map(({ waiver, reason }) => <p key={waiver.waiverId}>
      豁免已失效 · {waiver.name} · {waiverRetirementLabels[reason]} · 原理由 {waiver.reason}
    </p>)}
  </>;
}

export function NumberField({ label, value, change, min, max, step = "any" }: {
  label: string; value: number; change: (value: number) => void; min?: number; max?: number; step?: number | "any";
}) {
  return <label className="workflow-field"><span>{label}</span><input type="number" min={min} max={max} step={step}
    value={Number.isFinite(value) ? value : ""} onChange={event => change(event.target.valueAsNumber)} /></label>;
}

export function VectorFields({ label, value, change, step }: {
  label: string; value: Position; change: (value: Position) => void; step?: number;
}) {
  return <fieldset className="workflow-review-vector"><legend>{label}</legend>
    {axes.map(axis => <NumberField label={axis.toUpperCase()} key={axis} value={value[axis]} step={step}
      change={coordinate => change({ ...value, [axis]: coordinate })} />)}
  </fieldset>;
}

export function BoxFields({ label, value, change }: {
  label: string; value: ReplicationBox; change: (box: ReplicationBox) => void;
}) {
  const names = { x: "左", y: "顶", width: "宽", height: "高" } as const;
  return <fieldset className="workflow-review-vector"><legend>{label}（0–1）</legend>
    {(["x", "y", "width", "height"] as const).map(key => <NumberField key={key} label={names[key]} value={value[key]} min={0} max={1}
      change={coordinate => change({ ...value, [key]: coordinate })} />)}
  </fieldset>;
}

type ExpectationKind = ReplicationExpected["kind"];
const kindLabels = { count: "数量", ratio: "比例", enum: "类别" } as const;
const seedExpected = { count: { kind: "count", value: 1 }, ratio: { kind: "ratio", value: 1, tolerance: 0.05 },
  enum: { kind: "enum", value: "" } } satisfies Record<ExpectationKind, ReplicationExpected>;

export function defaultExpected(kind: ExpectationKind): ReplicationExpected { return seedExpected[kind]; }

export function ExpectedFields({ label, value, change, lockKind, choices }: {
  label: string; value: ReplicationExpected; change: (value: ReplicationExpected) => void;
  lockKind?: boolean; choices?: string[];
}) {
  return <fieldset className="workflow-review-vector"><legend>{label}</legend>
    {!lockKind && <label className="workflow-field"><span>类型</span><select value={value.kind}
      onChange={event => change(defaultExpected(event.target.value as ExpectationKind))}>
      {Object.entries(kindLabels).map(([kind, text]) => <option key={kind} value={kind}>{text}</option>)}
    </select></label>}
    {value.kind === "enum" ? <label className="workflow-field"><span>值</span>
      {choices ? <select value={value.value} onChange={event => change({ kind: "enum", value: event.target.value })}>
        <option value="">请选择</option>{choices.map(choice => <option key={choice}>{choice}</option>)}
      </select> : <input value={value.value} onChange={event => change({ kind: "enum", value: event.target.value })} />}</label> :
      <NumberField label="值" min={0} value={value.value} step={value.kind === "count" ? 1 : "any"} change={next => change({ ...value, value: next })} />}
    {value.kind === "ratio" && <NumberField label="容差" min={0} value={value.tolerance} change={next => change({ ...value, tolerance: next })} />}
  </fieldset>;
}

export function valueLabel(value: ReplicationExpected | ReplicationObserved | undefined) {
  if (!value || value.kind === "unknown") return "未知";
  return value.kind === "ratio" && "tolerance" in value ? `${value.value} ± ${value.tolerance}` : String(value.value);
}

export function BudgetFields({ value, expected, p0, change }: {
  value: ReplicationBudget; expected: ReplicationExpected; p0: boolean; change: (value: ReplicationBudget) => void;
}) {
  return <fieldset><legend>表征预算</legend>
    <label className="workflow-field"><span>精度</span><select value={value.mode}
      onChange={event => {
        const mode = event.target.value as ReplicationBudget["mode"];
        change(mode === "block-accurate" ? { mode } : { mode, reason: "" });
      }}>
      <option value="block-accurate">按方块还原</option><option value="approximated">近似表达</option>
      {!p0 && <option value="omitted">省略</option>}
    </select></label>
    {value.mode !== "block-accurate" && <label className="workflow-field"><span>理由</span>
      <input maxLength={1024} value={value.reason} onChange={event => change({ ...value, reason: event.target.value })} /></label>}
    {value.mode === "approximated" && expected.kind === "ratio" && <>
      <label><input type="checkbox" checked={Boolean(value.expected)}
        onChange={event => change({ mode: value.mode, reason: value.reason, ...(event.target.checked && { expected }) })} /> 设定近似比例</label>
      {value.expected && <ExpectedFields label="近似比例" value={value.expected} lockKind change={next => change({ ...value, expected: next })} />}
    </>}
  </fieldset>;
}

const percent = (value: number) => `${value * 100}%`;

function Mark({ box }: { box?: ReplicationBox }) {
  return box && <span aria-hidden="true" className="workflow-review-mark"
    style={{ left: percent(box.x), top: percent(box.y), width: percent(box.width), height: percent(box.height) }} />;
}

function rectBetween(a: ReplicationPoint, b: ReplicationPoint): ReplicationBox {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
}

function dragPoint(event: PointerEvent<HTMLElement>): ReplicationPoint {
  const bounds = event.currentTarget.getBoundingClientRect();
  const unit = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;
  return { x: unit((event.clientX - bounds.left) / bounds.width), y: unit((event.clientY - bounds.top) / bounds.height) };
}

export function ReviewPanel({ box, pick, children }: {
  box?: ReplicationBox; pick?: (box: ReplicationBox) => void; children: ReactNode;
}) {
  const start = useRef<ReplicationPoint>(null);
  const [draft, setDraft] = useState<ReplicationBox>();
  return <div className="workflow-review-image-panel" data-selectable={Boolean(pick)} onPointerDown={event => {
    if (!pick || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    start.current = dragPoint(event);
  }} onPointerMove={event => {
    if (start.current) setDraft(rectBetween(start.current, dragPoint(event)));
  }} onPointerCancel={() => { start.current = null; setDraft(undefined); }} onPointerUp={event => {
    if (!start.current) return;
    const result = rectBetween(start.current, dragPoint(event));
    start.current = null;
    setDraft(undefined);
    if (result.width > 0 && result.height > 0) pick?.(result);
  }}>{children}<Mark box={draft ?? box} /></div>;
}

export const reviewImageUrl = (image: ReviewImage) => `data:${image.mimeType};base64,${image.data}`;

export function ReviewCrop({ src, box, candidate, label }: { src: string; box: ReplicationBox; candidate?: boolean; label: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const image = new Image();
    image.onload = () => {
      const target = canvas.current;
      if (!target) return;
      const panelWidth = image.naturalWidth / (candidate ? 2 : 1), panelHeight = image.naturalHeight;
      const width = Math.max(1, box.width * panelWidth), height = Math.max(1, box.height * panelHeight);
      const scale = Math.min(1, 320 / Math.max(width, height));
      target.width = Math.max(1, Math.round(width * scale));
      target.height = Math.max(1, Math.round(height * scale));
      target.getContext("2d")?.drawImage(image, (box.x + Number(Boolean(candidate))) * panelWidth, box.y * panelHeight,
        width, height, 0, 0, target.width, target.height);
    };
    image.src = src;
    return () => { image.onload = null; };
  }, [src, box.x, box.y, box.width, box.height, candidate]);
  return <canvas ref={canvas} role="img" aria-label={label} />;
}

export function PairComparison({ image, refBox, candBox, pick }: {
  image: ReviewImage; refBox?: ReplicationBox; candBox?: ReplicationBox; pick?: (box: ReplicationBox) => void;
}) {
  const [view, setView] = useState<"pair" | "curtain" | "toggle">("pair");
  const [curtain, setCurtain] = useState(50);
  const [showCandidate, setShowCandidate] = useState(false);
  const photo = (candidate: boolean) => <>
    <img alt={candidate ? "候选渲染" : "参考实景图"} draggable={false}
      className={candidate ? "workflow-review-right" : undefined} src={reviewImageUrl(image)} />
    {image.baseline !== undefined && <span aria-hidden="true" className="workflow-review-baseline" style={{ top: percent(image.baseline) }} />}
  </>;
  return <div className="workflow-review-comparison">
    <div className="workflow-review-actions" aria-label="对照方式" role="group">
      <button type="button" aria-pressed={view === "pair"} onClick={() => setView("pair")}>并排</button>
      <button type="button" aria-pressed={view === "curtain"} onClick={() => setView("curtain")}>拉幕</button>
      <button type="button" aria-pressed={view === "toggle"} onClick={() => setView("toggle")}>切换</button>
    </div>
    {view === "pair" && <div className="workflow-review-pair">
      <div><strong>参考实景图</strong><ReviewPanel box={refBox}>{photo(false)}</ReviewPanel></div>
      <div><strong>候选渲染</strong><ReviewPanel box={candBox} pick={pick}>{photo(true)}</ReviewPanel></div>
    </div>}
    {view === "curtain" && <>
      <label className="workflow-field"><span>拉幕位置</span><input type="range" min={0} max={100} value={curtain}
        onChange={event => setCurtain(event.target.valueAsNumber)} /></label>
      <div className="workflow-review-overlay">
        <ReviewPanel box={refBox}>{photo(false)}</ReviewPanel>
        <div style={{ clipPath: `inset(0 0 0 ${curtain}%)` }}><ReviewPanel box={candBox}>{photo(true)}</ReviewPanel></div>
      </div>
    </>}
    {view === "toggle" && <>
      <label><input type="checkbox" checked={showCandidate} onChange={event => setShowCandidate(event.target.checked)} /> 显示候选渲染</label>
      <ReviewPanel box={showCandidate ? candBox : refBox} pick={showCandidate ? pick : undefined}>{photo(showCandidate)}</ReviewPanel>
    </>}
  </div>;
}
