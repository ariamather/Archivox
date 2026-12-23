import { useLayoutEffect, useState, type FormEvent } from "react";
import { maxPlotAxis } from "../../../../packages/agent-tools/src/build-limits.ts";
import { editError, EditOperationError } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import { strictReplicationWriteError } from "../projectPersistenceProtocol.ts";
import { ProjectResizeError, type ProjectResizeScope } from "../projectResize.ts";
import { projectDimensions, readProjectSize, sameProjectSize } from "../projectSize.ts";
import type { Size } from "../scene.ts";
import type { useProjectSession } from "./useProjectSession.ts";

type Session = ReturnType<typeof useProjectSession>;
type SizingDraft = Record<keyof Size, string>;
export type ResizeOpening = { sessionId: string; generation: number; size: Size; sourceSize?: Size };
export type ReadResizeScope = (session: string, allowBusy?: boolean) => ProjectResizeScope & { contextRevision: number };

const labels = { width: "宽 X", height: "高 Y", length: "长 Z" };
const sizeText = ({ width, height, length }: Size) => `${width} × ${height} × ${length}`;
const volume = ({ width, height, length }: Size) => width * height * length;
const cellCount = (count: number) => count.toLocaleString("zh-CN");
const staleMessage = "工程已更新，请关闭后重新打开尺寸调整。";

function parseDraft(draft: SizingDraft, previous: Size) {
  const values = projectDimensions.map(dimension => /^\d+$/.test(draft[dimension]) ? Number(draft[dimension]) : NaN);
  const [width, height, length] = values;
  const dimensions = { width, height, length };
  const invalid = projectDimensions.filter((key, i) => !Number.isInteger(values[i]) || values[i] < 1 || values[i] > Math.max(maxPlotAxis, previous[key]));
  try {
    return { size: readProjectSize(dimensions, previous), volume: volume(dimensions), invalid };
  } catch {
    const error = `每边请输入 1–${maxPlotAxis} 的整数。超长的原轴可保留。`;
    return { error, invalid, volume: invalid.length ? undefined : volume(dimensions) };
  }
}

const workflowReasons: Record<string, string> = {
  [strictReplicationWriteError]: "当前工程处于严格复刻模式。请使用工作流关卡，或先切换到自由模式再调整尺寸。",
  "An unarchived workflow run occupies this project. Archive the run before resizing.": "工程有未归档的工作流，请先归档。",
  "This project has a protected shell.": "工程的外壳受工作流保护。",
  "This project has a workflow scope lock.": "工程的写入范围受工作流锁定。",
  "This project has workflow-managed ownership.": "工程有由工作流管理的区域。",
  "This project has a protected imported shell.": "工程的原始外壳仍受保护。",
  "This project has active interior permits.": "工程有仍然有效的室内许可。",
};

function resizeError(error: unknown) {
  if (error instanceof ProjectResizeError) {
    const { minimumSize, occupiedBounds, historyPosition } = error.details;
    if (minimumSize) {
      const xyz = ({ x, y, z }: { x: number; y: number; z: number }) => `(${x}, ${y}, ${z})`;
      const occupied = occupiedBounds ? `${xyz(occupiedBounds.from)} 至 ${xyz(occupiedBounds.to)}` : "无方块";
      return `保留的工程数据至少需要 ${sizeText(minimumSize)}。当前方块范围为 ${occupied}。`;
    }
    switch (error.code) {
      case "project_resize_scope": return "写入范围超出目标尺寸，请先重新选择或解除写入限制。";
      case "project_resize_workflow": return workflowReasons[error.message] ?? (historyPosition === undefined
        ? "工程受工作流限制，请在工作流中检查工程状态后再调整尺寸。"
        : `历史位置 ${historyPosition} 的工作流范围超出目标尺寸，请增大目标尺寸。`);
      case "project_resize_navigation": return error.message.includes("saved spawn")
        ? "出生点在目标尺寸内不可用，请先清除或重设出生点。" : "保存的镜头路线超出目标尺寸允许的范围，请先清除或重设路线。";
      case "project_resize_invalid_data": return "暂时无法验证保留的工程数据，请重新打开工程后再试。";
    }
  }
  if (error instanceof EditOperationError) {
    if (error.code === "stale_guards") return staleMessage;
    if (error.code === "result_unknown") return "暂时无法确认尺寸调整结果。请先查看已保存的工程，再决定是否重试。";
  }
  return `无法调整工程尺寸。 ${error instanceof Error ? error.message : "请稍后重试。"}`;
}

export function ProjectResizeForm({ opening, session, readScope, disabled, close }: {
  opening: ResizeOpening;
  session: Session;
  readScope: ReadResizeScope;
  disabled: boolean;
  close: () => void;
}) {
  const { handle, project, setNotice } = session;
  const [draft, setDraft] = useState<SizingDraft>(() => ({
    width: String(opening.size.width), height: String(opening.size.height), length: String(opening.size.length),
  }));
  const [error, setError] = useState("");
  const [invalidated, setInvalidated] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const matchesOpening = handle?.id === opening.sessionId && project?.generation === opening.generation;
  const stale = invalidated || (!submitting && !matchesOpening);
  useLayoutEffect(() => {
    if (!submitting && !matchesOpening) setInvalidated(true);
  }, [submitting, matchesOpening]);
  const [enableGrowth, setEnableGrowth] = useState(false);
  const parsed = parseDraft(draft, opening.size);
  const target = parsed.size;
  const blocked = disabled || stale || submitting;
  const unchanged = !enableGrowth && !!target && sameProjectSize(target, opening.size);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (blocked || unchanged || !target || !handle) return;
    const verifyCurrent = () => {
      if (handle.id !== opening.sessionId || handle.readProject()?.generation !== opening.generation) {
        throw editError("stale_guards", staleMessage);
      }
    };
    setError("");
    setSubmitting(true);
    try {
      verifyCurrent();
      const operation = handle.beginOperation("正在调整工程尺寸", { saving: true });
      try {
        const result = await operation.resize({ target, verifyCurrent, readScope: () => readScope(handle.id, true), origin: { kind: "user", enableGrowth } });
        if (result.status === "superseded") {
          setInvalidated(true);
          setError("尺寸已保存。工程随后又更新了，请关闭后重新打开尺寸调整。");
          return;
        }
        setNotice(enableGrowth ? `已启用自动扩展，当前尺寸为 ${sizeText(result.size)}。` : `工程尺寸已调整为 ${sizeText(result.size)}。`);
      } finally {
        operation.release();
      }
      close();
    } catch (failure) {
      if (failure instanceof EditOperationError && failure.code === "stale_guards") setInvalidated(true);
      setError(resizeError(failure));
    } finally {
      setSubmitting(false);
    }
  }

  return <form onSubmit={submit} noValidate aria-busy={submitting}>
    <p className="subtle">原点和方块坐标保持不变。缩小后必须容纳所有历史版本和原始蓝图。尺寸不参与撤销，可再次调整。</p>
    <div className="resize-fields">
      {projectDimensions.map((dimension, index) => <label key={dimension} className="form-label">{labels[dimension]}
        <input type="text" inputMode="numeric" autoComplete="off" data-dialog-autofocus={index === 0 ? "" : undefined}
          aria-invalid={parsed.invalid.includes(dimension)} aria-describedby="resize-limits" disabled={blocked}
          value={draft[dimension]} onChange={event => {
            setDraft({ ...draft, [dimension]: event.target.value });
            setError("");
          }} />
      </label>)}
    </div>
    <dl className="import-meta">
      <div><dt>当前尺寸与体积</dt><dd>{sizeText(opening.size)} · {cellCount(volume(opening.size))} 格</dd></div>
      <div><dt>目标体积</dt><dd>{parsed.volume === undefined ? "—" : `${cellCount(parsed.volume)} 格`}</dd></div>
      {opening.sourceSize && <div><dt>原始蓝图最小尺寸</dt><dd>{sizeText(opening.sourceSize)}</dd></div>}
    </dl>
    <p id="resize-limits" className="subtle">每边 1–{maxPlotAxis}，超长的原轴可保留。稀疏工程按实际方块计量。</p>
    {!project?.expandable && <label><input type="checkbox" checked={enableGrowth} disabled={blocked}
      onChange={event => setEnableGrowth(event.target.checked)} />允许放置方块时沿正方向自动扩展</label>}
    {(stale || error || parsed.error) && <p role="alert" className="inline-error">{error || (stale ? staleMessage : parsed.error)}</p>}
    <div className="modal-actions modal-footer">
      <button type="button" disabled={submitting || Boolean(session.busy)} onClick={close}>取消</button>
      <button type="submit" className="primary" disabled={blocked || unchanged || !target}>{submitting ? "正在应用…" : "应用尺寸"}</button>
    </div>
  </form>;
}
