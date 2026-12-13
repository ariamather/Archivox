import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { inspectionRules, resolveInspectionSettings, type WorkflowRun, type WorkflowIssue, type InspectionReason, type WorkflowAssessment, type WorkflowInspectionReport, type WorkflowView } from "../../../packages/core/src/workflow.ts";
import { workflowInspectionDecision, workflowPendingWaivableFindings, workflowWaivableFindings } from "../../../packages/core/src/workflowAssessment.ts";
import { workflowInstanceFor } from "../../../packages/core/src/workflowGraph.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";
import type { WorkflowProjectionContext } from "../../../packages/core/src/workflowRunArtifacts.ts";
import type { PartBox } from "../../../packages/core/src/parts.ts";
import type { WorkflowCall } from "./workflowEndpoint.ts";
import { coordinates, errorText } from "./workflowBoardModel.ts";
import { storableWorkflowImage } from "./workflowSavedViews.ts";

export const inspectionRuleLabels = {
  floating_clusters: "悬空", door_clearance: "门净空", stair_headroom: "楼梯净高", enclosure_seal: "围护密封",
  facade_symmetry: "立面对称", circulation_reachability: "动线可达",
};
const inspectionMessages: Record<InspectionReason, string> = {
  empty_build: "作品中没有非空气方块", evidence_error: "未能取得体检证据", incomplete: "检查覆盖不完整",
  error_issue: "有错误级问题需要修复", required_unknown: "必检规则未得出结论",
  required_rule_off: "必检规则已关闭", delivery_mismatch: "目的地与已批准的规划不符",
  target_blocked: "有目的地无法到达", scene_report: "请重新体检当前施工候选",
};
export const inspectionReasonText = (reasons: InspectionReason[]) => reasons.map(reason => inspectionMessages[reason]).join("，");
const severity = { error: "阻断", warning: "警告", unknown: "待核查" };
const viewKinds: Record<WorkflowView["kind"], string> = { exterior: "外观", elevation: "立面", floor_plan: "平面",
  floor_oblique: "斜俯视", vertical_section: "纵剖", interior: "内景", fallback: "备选剖面" };
const projectionLabels = { orthographic: "正交投影", perspective: "透视投影" };
const diagnosticLabels = { no_valid_eye: "无安全机位", no_visible_target: "无遮挡目标不足" };
const issuePageSize = 12;
const thumbnailPageSize = 2;

function projectionLabel(view: WorkflowView) {
  return [viewKinds[view.kind], projectionLabels[view.projection], view.diagnostic && diagnosticLabels[view.diagnostic]]
    .filter(Boolean).join(" · ");
}

async function makeThumbnail(source: string, signal: AbortSignal) {
  const image = new Image();
  const clear = () => image.removeAttribute("src");
  signal.addEventListener("abort", clear, { once: true });
  try {
    signal.throwIfAborted();
    image.src = source;
    await image.decode();
    signal.throwIfAborted();
    const tile = document.createElement("canvas");
    tile.width = tile.height = 148;
    const context = tile.getContext("2d");
    if (!context) return source;
    context.imageSmoothingQuality = "medium";
    context.drawImage(image, 0, 0, tile.width, tile.height);
    return tile.toDataURL();
  } finally {
    signal.removeEventListener("abort", clear);
  }
}

type ViewJob = { controller: AbortController; image: Promise<string> };
type SelectedView = { view: WorkflowView; lightbox: boolean } & (
  { status: "loading" } | { status: "ready"; data: string } | { status: "error"; error: string });

function ViewImage({ selected, expand }: { selected: SelectedView; expand?: () => void }) {
  if (selected.status === "error") return <p className="workflow-problem" role="alert">{selected.error}</p>;
  if (selected.status === "loading") return null;
  const { view } = selected;
  const image = <img src={selected.data} alt={view.label} width={768} height={768} />;
  return <figure data-workflow-view={view.viewId}>
    {expand ? <button type="button" className="workflow-inline-image" aria-label="放大所选图像" onClick={expand}>{image}</button> : image}
    <figcaption>{projectionLabel(view)}</figcaption>
  </figure>;
}

function WorkflowViewGallery({ report, runId, call, enabled, revision }: {
  report: WorkflowInspectionReport; runId: string; call: WorkflowCall; enabled: boolean; revision: number;
}) {
  const [page, setPage] = useState(0);
  const [viewId, setViewId] = useState(report.views[0]?.viewId ?? "");
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<SelectedView>();
  const [inView, setInView] = useState(false);
  const gallery = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const jobs = useRef(new Map<string, ViewJob>());
  const activeView = useRef<ViewJob | null>(null);
  const { candidateId } = report;

  useEffect(() => {
    setThumbnails({});
    const pending = jobs.current;
    return () => {
      for (const { controller } of pending.values()) controller.abort();
      pending.clear();
      activeView.current = null;
    };
  }, [enabled, runId, candidateId]);

  useEffect(() => {
    if (!enabled) {
      setSelected(undefined);
      setInView(false);
      return;
    }
    const node = gallery.current;
    if (!node) return;
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting));
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled]);

  const getView = useCallback((id: string): ViewJob => {
    const cached = jobs.current.get(id);
    if (cached && !cached.controller.signal.aborted) return cached;
    const controller = new AbortController();
    const image = (async () => {
      const result = await call("workflow.view", { runId, candidateId, viewId: id }, "user", controller.signal);
      controller.signal.throwIfAborted();
      const png = result.image;
      if (!storableWorkflowImage(png)) {
        throw new Error(typeof result.message === "string" ? result.message : "无法读取候选视图。");
      }
      return "data:image/png;base64," + png.data;
    })();
    const job = { controller, image };
    jobs.current.set(id, job);
    function clear() { if (jobs.current.get(id) === job) jobs.current.delete(id); }
    void image.then(clear, clear);
    return job;
  }, [call, runId, candidateId]);

  useEffect(() => {
    if (!enabled || !inView) return;
    const work = new AbortController();
    const first = page * thumbnailPageSize;
    async function fetchPage() {
      for (const view of report.views.slice(first, first + thumbnailPageSize)) {
        if (work.signal.aborted) break;
        try {
          const job = getView(view.viewId);
          const source = await job.image;
          const thumbnail = await makeThumbnail(source, work.signal);
          if (!work.signal.aborted) setThumbnails(current => ({ ...current, [view.viewId]: thumbnail }));
        } catch {
          // Failed thumbnail reads remain selectable and can be retried on demand.
        }
      }
    }
    void fetchPage();
    return () => work.abort();
  }, [enabled, inView, page, report.views, getView, revision]);

  const visibleSelection = enabled ? selected : undefined;
  const lightboxOpen = visibleSelection?.lightbox;
  useEffect(() => {
    const modal = dialog.current;
    if (lightboxOpen && modal && !modal.open) modal.showModal();
  }, [lightboxOpen]);

  function choose(view: WorkflowView, lightbox: boolean) {
    if (!enabled) return;
    const job = getView(view.viewId);
    if (activeView.current && activeView.current !== job) activeView.current.controller.abort();
    activeView.current = job;
    setViewId(view.viewId);
    setSelected({ view, lightbox, status: "loading" });
    void job.image.then(data => {
      if (activeView.current === job) setSelected({ view, lightbox, data, status: "ready" });
    }, error => {
      if (activeView.current === job && !job.controller.signal.aborted) {
        setSelected({ view, lightbox, error: errorText(error), status: "error" });
      }
    });
  }

  function dismiss() {
    dialog.current?.close();
    activeView.current?.controller.abort();
    activeView.current = null;
    setSelected(undefined);
  }

  // The gallery is mounted only for reports with at least one view.
  const view = report.views.find(item => item.viewId === viewId) ?? report.views[0];
  const first = page * thumbnailPageSize;
  const visibleViews = report.views.slice(first, first + thumbnailPageSize);
  const waiting = selected?.status === "loading";
  function changePage(next: number) {
    setThumbnails({});
    setPage(next);
  }
  return <div className="workflow-gallery" role="group" aria-label="候选视图图集" ref={gallery}>
    <div className="workflow-thumbnail-grid">
      {visibleViews.map(item => {
        const thumbnail = enabled ? thumbnails[item.viewId] : undefined;
        return <button type="button" key={item.viewId} title={item.label} disabled={!enabled}
          aria-label={"放大候选视图 " + item.label} onClick={() => choose(item, true)}>
          <span className="workflow-thumbnail" aria-hidden="true" data-view-thumbnail={item.viewId}
            style={thumbnail ? { backgroundImage: "url(" + thumbnail + ")" } : undefined}>
            {!thumbnail && viewKinds[item.kind]}
          </span>
          <span className="workflow-thumbnail-label">{item.label}</span>
        </button>;
      })}
    </div>
    <div className="workflow-gallery-controls">
      <select aria-label="候选视图" value={view.viewId} onChange={event => setViewId(event.target.value)} disabled={!enabled}>
        {report.views.map(item => <option key={item.viewId} value={item.viewId}>{viewKinds[item.kind]} · {item.label}</option>)}
      </select>
      <button type="button" disabled={!enabled || waiting} onClick={() => choose(view, false)}>查看图像</button>
      <div className="workflow-gallery-nav">
        <button type="button" disabled={!enabled || page === 0} onClick={() => changePage(page - 1)} aria-label="上一组候选视图">‹</button>
        <span title={`第 ${first + 1} 至 ${first + visibleViews.length} 张，共 ${report.views.length} 张`}>{page + 1}/{Math.ceil(report.views.length / thumbnailPageSize)}</span>
        <button type="button" disabled={!enabled || first + visibleViews.length >= report.views.length}
          onClick={() => changePage(page + 1)} aria-label="下一组候选视图">›</button>
      </div>
    </div>
    {visibleSelection && (visibleSelection.lightbox ?
      <dialog className="workflow-view-dialog" ref={dialog} aria-label={visibleSelection.view.label}
        onCancel={event => { event.preventDefault(); dismiss(); }} onClick={event => { if (event.target === event.currentTarget) dismiss(); }}>
        <div>
          <header><strong>{visibleSelection.view.label}</strong><button type="button" onClick={dismiss} autoFocus>关闭图像</button></header>
          {waiting && <p role="status">正在读取图像…</p>}
          <ViewImage selected={visibleSelection} />
        </div>
      </dialog> : <>
        {waiting && <p role="status">正在读取 {visibleSelection.view.label}… <button type="button" onClick={dismiss}>取消取图</button></p>}
        <ViewImage selected={visibleSelection} expand={() => setSelected({ ...visibleSelection, lightbox: true })} />
      </>)}
  </div>;
}

const ruleStatus = { checked: "已检查", not_applicable: "无适用项", missing_input: "缺少输入", off: "关闭", unknown: "待核查" };
const targetStatus = { reached: "已达", blocked: "受阻", unknown: "待核查" };
const reasons: Record<string, string> = {
  no_route: "没有可达路径", no_entry_stance: "入口无法站立", no_target_stance: "目的地无法站立",
  approximate_geometry: "路径依赖近似碰撞模型", no_interior: "缺少室内规划或具名目的地", no_targets: "缺少目标",
  no_stair_guide: "缺少楼梯导引", no_macro: "缺少主体布局", no_envelope: "缺少围护边界",
  no_occupied_pairs: "没有可比较的立面方块", no_protected_seed: "无法定位需保护的室内方格",
};
const reasonLabel = (reason = "") => reasons[reason] ?? reason;


export function WorkflowWalkReport({ assessment }: { assessment?: WorkflowAssessment }) {
  if (!assessment) return <p>历史报告，通行覆盖未记录。</p>;
  const { total, reached, targets, rules } = assessment;
  return <section className="workflow-assessment" aria-label="通行与专项覆盖">
    <strong>{total ? `通行已达 ${reached}/${total}` : "具名目的地未评"}</strong>
    {inspectionRules.filter(rule => ["missing_input", "unknown"].includes(rules[rule].status)).map(rule =>
      <p key={rule}>⚪ {inspectionRuleLabels[rule]}未评估 · {reasonLabel(rules[rule].reason) || "缺少输入"}</p>)}
    <p>{assessment.source === "scene" ? "已保存场景" : "施工候选"} · 静态地面移动模型 v1
      {assessment.entry && ` · 入口（${assessment.entry.join(", ")}）`}</p>
    <ul>{targets.map(target => <li key={target.id}><strong>{target.name} · {targetStatus[target.status]}</strong>
      <span>（{target.feet.join(", ")}）</span> {reasonLabel(target.reason)} {target.blockingPartIds?.join("、")}</li>)}</ul>
    {targets.length < total && <p>已列出 {targets.length}/{total} 个目的地。</p>}
    <details><summary>逐项检查覆盖</summary>
      <ul>{inspectionRules.map(rule => <li key={rule}>{inspectionRuleLabels[rule]} · {ruleStatus[rules[rule].status]}
        {" · "}{rules[rule].tested}/{rules[rule].eligible} {reasonLabel(rules[rule].reason)}</li>)}</ul>
    </details>
  </section>;
}

type ReportChange = (nodeId: WorkflowInspectionReport["nodeId"], action: "waive" | "rerun", input: Record<string, unknown>) => Promise<boolean>;

type Finding = Pick<WorkflowIssue, "rule" | "message" | "bounds" | "severity" | "positions"> & {
  findingId?: string;
  partIds: string[];
  blocking: boolean;
};

function reportFindings(run: WorkflowRun, report: WorkflowInspectionReport): Finding[] {
  const available = workflowWaivableFindings(report);
  const byIssue = new Map(available.map(item => [item.issueIndex, item.findingId]));
  const byTarget = new Map(available.map(item => [item.targetId, item.findingId]));
  const { rules } = resolveInspectionSettings(run.nodes[report.nodeId].inspection);
  const issues = report.issues.map((issue, index) => ({ ...issue, findingId: byIssue.get(index),
    partIds: issue.partId ? [issue.partId] : [], blocking: issue.severity === "error" ||
      issue.severity === "unknown" && rules[issue.rule] === "error" }));
  const targets = report.assessment?.targets.filter(target => target.status === "blocked") ?? [];
  return [...issues, ...targets.map(target => {
    const [x, y, z] = target.feet;
    const point = { x, y, z };
    return { rule: "circulation_reachability" as const, severity: "error" as const, message: target.name + " · " + reasonLabel(target.reason),
      findingId: byTarget.get(target.id), bounds: { min: point, max: point }, partIds: target.blockingPartIds ?? [], blocking: true };
  })];
}

function FindingRow({ finding, editable, candidateParts, focus, repair, waive }: {
  finding: Finding; editable: boolean; candidateParts: readonly string[];
  focus: (bounds: PartBox) => void; repair: (parts: string[], feedback: string) => void; waive?: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  const [part, setPart] = useState("");
  const { bounds, message, positions } = finding;
  const parts = finding.partIds.filter(id => candidateParts.includes(id));
  const choosePart = !parts.length && candidateParts.length > 1;
  const scope = parts.length ? parts : [choosePart ? part : candidateParts[0]].filter(Boolean);
  return <li data-severity={finding.severity}>
    <strong>{severity[finding.severity]} · {inspectionRuleLabels[finding.rule]}</strong>
    <span>{message}</span>
    <code>({coordinates(bounds.min)}) → ({coordinates(bounds.max)})</code>
    {positions?.length ? <span>坐标 {positions.slice(0, 8).map(coordinates).join(" · ")}{positions.length > 8 && " …"}</span> : null}
    <span>{finding.partIds.join("、")}</span>
    {finding.blocking && <div className="workflow-finding-actions">
      <button type="button" onClick={() => focus(bounds)}>定位视角</button>
      {editable && <>
        {choosePart && <label>返修部件<select value={part} onChange={event => setPart(event.target.value)}>
          <option value="">选择部件</option>{candidateParts.map(id => <option key={id}>{id}</option>)}
        </select></label>}
        <button type="button" disabled={!scope.length}
          onClick={() => repair(scope, message)}>让 Agent 局部返修</button>
      </>}
    </div>}
    {waive && <details className="workflow-waiver">
      <summary>标记为有意设计并放行</summary>
      <label className="workflow-field">放行原因<textarea rows={2} value={reason} maxLength={1024}
        onChange={event => setReason(event.target.value)} /></label>
      <button type="button" disabled={!reason.trim()} onClick={() => waive(reason.trim())}>记录人工豁免</button>
    </details>}
  </li>;
}

export function WorkflowBoardReport({ report, run, decision, context, analysis, call, stale, viewsAvailable, visible, revision, candidateParts, busy, change, focus }: {
  report: WorkflowInspectionReport; run: WorkflowRun; call: WorkflowCall; stale: boolean; viewsAvailable: boolean; visible: boolean; revision: number;
  decision: ReturnType<typeof workflowInspectionDecision>; context?: WorkflowProjectionContext; analysis?: WorkflowGraphAnalysis;
  candidateParts: string[]; busy: boolean; change: ReportChange; focus: (bounds: PartBox, candidateId: string) => void;
}) {
  const [count, setCount] = useState(issuePageSize);
  const rows = useMemo(() => reportFindings(run, report), [run, report]);
  const { verdict, waivers: receipts } = decision;
  const waived = new Set(receipts.map(receipt => receipt.findingId));
  const outstanding = rows.filter(row => !waived.has(row.findingId ?? ""));
  const hard = outstanding.filter(row => row.blocking), hints = outstanding.filter(row => !row.blocking);
  const { candidateId, nodeId } = report;
  const baselineReasons = verdict.reasons.filter(reason => !["error_issue", "target_blocked"].includes(reason));
  const instance = workflowInstanceFor(run.graph, nodeId);
  const reviewConfig = instance.typeId === "review" ? instance.config : undefined;
  const editable = !stale && !busy && run.currentInstance === nodeId && run.nodes[nodeId].status === "awaiting_review" &&
    !(run.preset === "replication" && reviewConfig?.lock === "shell");
  const waivable = new Set(editable ? workflowPendingWaivableFindings(run, report, context, analysis).map(item => item.findingId) : []);
  const walk = <WorkflowWalkReport assessment={report.assessment} />;
  function list(findings: Finding[]) {
    return <><ol className="workflow-preview-scroll">{findings.slice(0, count).map((finding, index) => {
      const findingId = finding.findingId ?? "";
      return <FindingRow key={finding.findingId ?? index} finding={finding} editable={editable} candidateParts={candidateParts}
        focus={bounds => focus(bounds, candidateId)}
        repair={(partIds, feedback) => void change(nodeId, "rerun", { partIds, feedback })}
        waive={waivable.has(findingId) ?
          reason => void change(nodeId, "waive", { candidateId, findingId, reason }) : undefined} />;
    })}</ol>
      {count < findings.length && <button type="button" onClick={() => setCount(count + issuePageSize)}>显示更多问题</button>}</>;
  }
  return <div className="workflow-report">
    {stale ? <details><summary>历史通行报告 · 请重新体检</summary>{walk}</details> : walk}
    <p>检查覆盖{report.coverage.complete ? "完整" : "未完成"} · {report.coverage.visited.toLocaleString()} 次访问</p>
    {stale && <p>此报告已失效，请重新体检。</p>}
    <section className="workflow-issues" aria-label="硬伤与必验拦截">
      <strong>🔴 硬伤与必验拦截 · {hard.length + baselineReasons.length} 项</strong>
      {baselineReasons.map(reason => <p className="workflow-problem" key={reason}>{inspectionMessages[reason]}</p>)}{list(hard)}
    </section>
    <details className="workflow-issues"><summary>🟡 风格与结构提示 · {hints.length} 项</summary>{list(hints)}</details>
    {receipts.length > 0 && <details open><summary>⚪ 已人工豁免 {receipts.length} 项</summary>
      <ul>{receipts.map(receipt => <li key={receipt.findingId}>
        <strong>{inspectionRuleLabels[receipt.rule]}</strong> · {rows.find(row => row.findingId === receipt.findingId)?.message}
        <p>放行原因 · {receipt.reason}</p></li>)}</ul>
    </details>}
    {Boolean(report.views.length) && <WorkflowViewGallery report={report} runId={run.runId} call={call} enabled={visible && viewsAvailable}
      revision={revision} />}
  </div>;
}
