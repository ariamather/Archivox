import { useContext, useEffect, useRef, useState } from "react";
import type { WorkflowDelivery } from "../../../packages/core/src/workflow.ts";
import type { WorkflowCall } from "./workflowEndpoint.ts";
import type { reportMetadata } from "./workflowArtifacts.ts";
import { readBoardAssessmentStamp, savedAssessmentReport } from "./workflowBoardAssessment.ts";
import { assertWorkflowResult } from "./workflowBoardReview.ts";
import { inspectionReasonText, WorkflowWalkReport } from "./WorkflowBoardReport.tsx";
import { FloorSceneContext, WorkflowFloorPicker } from "./WorkflowFloorPicker.tsx";
import type { WorkflowBoardActions, WorkflowBoardSnapshot } from "./workflow/workflowBoardState.ts";
import { checkProjectLiveScope } from "./projectStore/scope.ts";

type Walk = Extract<WorkflowDelivery, { kind: "walkable" }>;
type SceneResult = { report?: ReturnType<typeof reportMetadata>; message?: string };
const staleMessage = "场景或资源已改变，请重新检查。";
const axes = ["X", "Y", "Z"] as const;

const emptyFeet = () => ["", "", ""];

function Feet({ label, name, value, change }: { label: string; name: string; value: string[]; change: (feet: string[]) => void }) {
  return <div className="workflow-walk-feet">{axes.map((axis, index) =>
    <label key={axis}>{axis}<input type="number" required step={1} min={0} aria-label={label + " " + axis}
      name={name} value={value[index]} onChange={event => change(value.map((v, i) => i === index ? event.target.value : v))} /></label>)}</div>;
}

type Row = { key: number; id: string; name: string; feet: string[] };
const newRow = (key: number): Row => ({ key, id: "target-" + (key + 1), name: "", feet: emptyFeet() });

export function WalkFields({ initial, onEdit, planning = false }: { initial?: Walk; onEdit?: () => void; planning?: boolean }) {
  const source = useContext(FloorSceneContext);
  const [entry, setEntry] = useState(() => initial?.entry.map(String) ?? emptyFeet());
  const [rows, setRows] = useState<Row[]>(() => initial?.targets.map(({ id, name, feet }, key) =>
    ({ key, id, name, feet: feet.map(String) })) ?? [newRow(0)]);
  const [mark, setMark] = useState<number | "entry" | "new">();
  const next = useRef(rows.length);
  function update(key: number, patch: Partial<Row>) {
    setRows(previous => previous.map(row => row.key === key ? { ...row, ...patch } : row));
  }
  const points = [{ key: "entry", name: "入口", feet: entry }, ...rows.map((row, index) => ({ ...row, name: row.name || "目的地 " + (index + 1) }))];
  const vacant = rows.find(row => row.feet.every(value => value === ""));
  const active = mark === "new" ? { name: "目的地 " + (rows.length + 1) } : points.find(point => point.key === mark);
  function place(feet: string[]) {
    if (mark === "entry") setEntry(feet);
    else if (mark === "new") {
      const row = newRow(next.current++);
      setRows([...rows, { ...row, name: active!.name, feet }]);
      setMark(row.key);
    } else update(mark!, { name: active!.name, feet });
    onEdit?.();
  }
  return <fieldset><legend>入口与必达房间</legend>
    <button type="button" onClick={() => setMark("entry")}>📍 视口选入口</button>
    <button type="button" disabled={entry.every(v => v === "")} onClick={() => { setEntry(emptyFeet()); onEdit?.(); }}>清除入口</button>
    <button type="button" disabled={!vacant && rows.length >= 32} onClick={() => setMark(vacant?.key ?? "new")}>🚩 视口加必达房间点</button>
    {rows.map((row, index) => {
      const label = "目的地 " + (index + 1);
      return <fieldset key={row.key}><legend>{label}</legend>
        <label className="workflow-field">标识<input required maxLength={128} name="targetId" value={row.id} onChange={e => update(row.key, { id: e.target.value })} /></label>
        <label className="workflow-field">名称<input required maxLength={64} name="targetName" value={row.name} onChange={e => update(row.key, { name: e.target.value })} /></label>
        <button type="button" onClick={() => setMark(row.key)}>视口定位此目的地</button>
        <button type="button" onClick={() => {
          const rest = rows.filter(other => other.key !== row.key);
          setRows(rest.length ? rest : [newRow(next.current++)]);
          onEdit?.();
        }}>移除目的地</button>
      </fieldset>;
    })}
    <button type="button" disabled={rows.length >= 32} onClick={() => { setRows([...rows, newRow(next.current++)]); onEdit?.(); }}>添加目的地</button>
    <details><summary>高级坐标输入</summary>
      <fieldset><legend>入口</legend><Feet label="入口" name="entry" value={entry} change={setEntry} /></fieldset>
      {rows.map((row, index) => <fieldset key={row.key}><legend>{row.name || "目的地 " + (index + 1)}</legend>
        <Feet label={"目的地 " + (index + 1)} name="targetFeet" value={row.feet} change={feet => update(row.key, { feet })} />
      </fieldset>)}
    </details>
    {source && active && <WorkflowFloorPicker source={source} label={active.name} planning={planning} close={() => setMark(undefined)}
      flags={points.filter(point => point.feet.every(v => v !== "" && Number.isInteger(Number(v)))).map(({ key, name, feet }) =>
        ({ entry: key === "entry", label: name, x: Number(feet[0]), y: Number(feet[1]), z: Number(feet[2]) }))}
      onPick={place} />}
  </fieldset>;
}

export function walkQuery(data: FormData) {
  const feet = data.getAll("targetFeet").map(Number), names = data.getAll("targetName");
  return { entry: data.getAll("entry").map(Number), targets: data.getAll("targetId").map((id, i) =>
    ({ id, name: names[i], feet: feet.slice(i * 3, i * 3 + 3) })) };
}

export function WorkflowSceneWalk({ call, disabled, runAction, head, bindReadScope }: {
  call: WorkflowCall; disabled: boolean; head: WorkflowBoardSnapshot["head"]; bindReadScope: WorkflowBoardActions["bindReadScope"];
  runAction: (label: string, task: (signal: AbortSignal) => Promise<void>) => Promise<boolean>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef(0);
  const pending = useRef<AbortController>(undefined);
  const [result, setResult] = useState<SceneResult>();
  const report = result?.report;
  function clearResult() { pending.current?.abort(); request.current++; setResult(undefined); }
  useEffect(() => {
    const library = typeof BroadcastChannel === "function" ? new BroadcastChannel("voxel-material-library") : undefined;
    if (library) library.onmessage = () => {
      pending.current?.abort();
      request.current++;
      setResult(previous => previous && { message: staleMessage });
    };
    return () => { pending.current?.abort(); request.current++; library?.close(); };
  }, []);
  return <>
    <button type="button" disabled={disabled} onClick={() => { clearResult(); dialog.current?.showModal(); }}>检查通行</button>
    <dialog className="workflow-walk-dialog" ref={dialog} aria-label="检查已保存场景的通行" onClose={clearResult}>
      <form className="workflow-input" onChange={clearResult} onSubmit={event => {
        event.preventDefault();
        const assessment = walkQuery(new FormData(event.currentTarget));
        const id = ++request.current;
        pending.current?.abort();
        const lifetime = new AbortController();
        pending.current = lifetime;
        void runAction("正在检查通行", async signal => {
          setResult({ message: "正在检查通行…" });
          try {
            const scope = bindReadScope(AbortSignal.any([signal, lifetime.signal]));
            const stamp = await readBoardAssessmentStamp(head, scope);
            let report;
            if (stamp) {
              const response = await call("workflow.get", { assessment }, "user", scope.signal);
              assertWorkflowResult(response);
              report = await savedAssessmentReport(response, head.marker, stamp, scope);
            }
            checkProjectLiveScope(scope);
            if (id !== request.current) return;
            setResult(report ? { report } : { message: staleMessage });
          } catch (error) {
            if (id !== request.current) return;
            setResult({ message: String(error) });
            throw error;
          } finally { if (pending.current === lifetime) pending.current = undefined; }
        });
      }}>
        <h3>已保存场景 · 检查通行</h3>
        <fieldset disabled={disabled}><WalkFields onEdit={clearResult} /><button type="submit" className="workflow-primary">运行检查</button></fieldset>
        <p role="status">{result?.message}</p>
        {report && <><p>场景版本 {head.generation} · {report.verdict.eligible ? "检查通过" : inspectionReasonText(report.verdict.reasons)}</p>
          <WorkflowWalkReport assessment={report.assessment} /></>}
        <button type="button" onClick={() => dialog.current?.close()}>关闭</button>
      </form>
    </dialog>
  </>;
}
