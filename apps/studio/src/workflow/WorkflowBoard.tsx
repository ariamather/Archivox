import { WorkflowShellConflictReview } from "../WorkflowShellConflictReview.tsx";
import { shellCandidateApproved } from "../../../../packages/core/src/workflowShellConflict.ts";
import { analyzeWorkflowRunGraph } from "../../../../packages/core/src/workflowRunProjection.ts";
import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { defaultInspectionLevels, inspectionRules, maxWorkflowRetries, resolveInspectionSettings, workflowHumanApproval, workflowReferenceFor, workflowReferenceNode, type InspectionLevel,
  type WorkflowInspectionReport, type WorkflowInspectionSettings, type WorkflowNodeId, type WorkflowNodeState, type WorkflowPreset,
  type WorkflowRun, type WorkflowSize } from "../../../../packages/core/src/workflow.ts";
import { workflowPolicyPreset,
  workflowGraphMembers, workflowInstanceFor, workflowUsesPlot,
  readWorkflowGraph, type WorkflowGraph } from "../../../../packages/core/src/workflowGraph.ts";
import type { WorkflowGraphAnalysis } from "../../../../packages/core/src/workflowGraphAnalysis.ts";
import { workflowModuleRegistry, type NodeInstance } from "../../../../packages/core/src/workflowModules/index.ts";
import { workflowReviewPair, type WorkflowProjectionContext } from "../../../../packages/core/src/workflowRunArtifacts.ts";
import { workflowInspectionDecision } from "../../../../packages/core/src/workflowAssessment.ts";
import { WorkflowProtocolSummary } from "../WorkflowProtocolSummary.tsx";
import { boardLayout, candidateAwaitingReview, compileWorkflowDraft, constructionTemplate, errorText, instanceCommands, needsPlotExpansion, pendingWorkflowDraft, workflowBoardCandidate, loneConstruction, workflowSeedFor, stageTitle, workflowLayoutItems,
  workflowCreationGraph, workflowSceneLabel, workflowTemplateChoice, workflowPreviewNode, workflowStatusLabels,
  type WorkflowSceneChoice, type WorkflowSeed,
  type WorkflowBoardStage, type WorkflowStageConfig } from "../workflowBoardModel.ts";
import { workflowUsesFreePlot } from "../workflowBuildScope.ts";
import { workflowInputSource, workflowReadyToStart, workflowShellReview, workflowSucceededArtifact } from "../workflowRunGraph.ts";
import { workflowEffectiveGate } from "../workflowHumanGate.ts";
import { workflowLayoutRepairOptions, workflowPlanningRestartIssue } from "../workflowLayoutRepairPolicy.ts";
import { workflowReviewFeedback } from "../workflowServiceRouting.ts";
import { WorkflowSceneWalk } from "../WorkflowBoardWalk.tsx";
import { inspectionReasonText, inspectionRuleLabels, WorkflowBoardReport } from "../WorkflowBoardReport.tsx";
import { WorkflowGraphCanvas } from "../WorkflowGraphCanvas.tsx";
import { WorkflowNodePreview } from "../WorkflowNodePreview.tsx";
import { programLimits } from "@voxel/workflow-kernel/agentProgramsModel";
import { WorkflowReplicationWorkbench } from "../WorkflowReplicationWorkbench.tsx";
import type { ReferenceUpload } from "../WorkflowReferenceForm.tsx";
import { WorkflowNodeCard } from "../WorkflowNodeCard.tsx";
import { ReferenceCard, WorkflowReviewDrawer, type ReferencePreview } from "../WorkflowReviewDrawer.tsx";
import { WorkflowModuleLibrary } from "../WorkflowModuleLibrary.tsx";
import { WorkflowNodeGuidancePanel } from "../WorkflowNodeGuidancePanel.tsx";
import { useWorkflowGuidance } from "../useWorkflowGuidance.ts";
import { SkillLibraryButton } from "../skills/SkillLibraryDialog.tsx";
import { requiredMacroBounds, validateMacroSpatialSpec } from "../../../../packages/core/src/workflowPlanning.ts";
import { assertWorkflowResult } from "../workflowBoardReview.ts";
import { FloorSceneContext } from "../WorkflowFloorPicker.tsx";
import { WorkflowPaletteStrip } from "../WorkflowPaletteStrip.tsx";
import type { WorkflowBoardProps } from "./workflowBoardState.ts";
import { bindWorkflowBoardAdvance, driveWorkflowBoard, workflowAdvanceNotice, type BoardPreparedInput, type BoardReferenceDraft } from "./workflowBoardAdvance.ts";
import { BoardFooter, BoardProgress, TemplateToolbar } from "./WorkflowBoardControls.tsx";
import { useWorkflowBoardProtocol } from "./useWorkflowBoardProtocol.ts";
import { useWorkflowBoardOperation } from "./useWorkflowBoardOperation.ts";
import "../workflow-board.css";

const WorkflowBoardInput = lazy(() => import("../WorkflowBoardInput.tsx").then(module => ({ default: module.WorkflowBoardInput })));
const guidanceEncoder = new TextEncoder();

type Action = "waive" | "execute" | "approve" | "configure" | "rerun" | "rollback";
type BoardModel = WorkflowBoardProps & { protocolContext: WorkflowProjectionContext };

function actionRun(result: Record<string, unknown>): WorkflowRun {
  assertWorkflowResult(result);
  if (!result.run) throw new Error("工作流操作未返回运行状态，请重新读取。");
  return result.run as WorkflowRun;
}

function interiorStage(instance: WorkflowBoardStage) {
  if (instance.typeId === "layout") return instance.config.scope === "interior";
  if (instance.typeId === "build") return instance.config.phase === "interior";
  return instance.typeId === "review" && instance.config.shellDiff === "review";
}

const enabledInspectionLevels = { ...defaultInspectionLevels, enclosure_seal: "error", facade_symmetry: "warning" } as const;

function InspectionOptions({ value, disabled, change }: {
  value?: WorkflowInspectionSettings; disabled: boolean; change: (settings: WorkflowInspectionSettings) => void;
}) {
  const settings = resolveInspectionSettings(value);
  return <fieldset disabled={disabled}>
    <legend>体检规则</legend>
    {inspectionRules.map(rule => {
      const level = settings.rules[rule], label = inspectionRuleLabels[rule];
      const initial = enabledInspectionLevels[rule];
      return <div className="workflow-inspection-option" key={rule}>
        <label><input type="checkbox" checked={level !== "off"}
          onChange={event => change({ rules: { [rule]: event.target.checked ? initial : "off" } })} /> {label}</label>
        <select aria-label={label + "级别"} value={level === "off" ? initial : level} disabled={level === "off"}
          onChange={event => change({ rules: { [rule]: event.target.value as InspectionLevel } })}>
          <option value="warning">警告</option><option value="error">阻断</option>
        </select>
      </div>;
    })}
    <label className="workflow-field"><span>门的两格扫掠</span>
      <select value={settings.doorSweep} disabled={settings.rules.door_clearance === "off"}
        onChange={event => change({ doorSweep: event.target.value as InspectionLevel })}>
        <option value="off">关闭</option><option value="warning">警告</option><option value="error">阻断</option>
      </select>
    </label>
  </fieldset>;
}

function StageSettings({ node, instance, preset, humanApproval, disabled, expanded, change }: {
  node: WorkflowNodeState; instance: WorkflowBoardStage; preset: WorkflowPreset; humanApproval: boolean; disabled: boolean; expanded?: boolean;
  change: (id: WorkflowNodeId, action: Action, input: Record<string, unknown>) => Promise<boolean>;
}) {
  const { nodeId } = node;
  if (!instanceCommands(instance).includes("configure")) return null;
  const exterior = !interiorStage(instance);
  const replication = preset === "replication";
  const settingsLocked = disabled || replication && (exterior || !node.enabled) || node.status === "running";
  const breakpoint = exterior ? "BP1" : "BP2";
  return (<details className="workflow-node-options" open={expanded}>
        <summary>阶段设置</summary>
        <fieldset disabled={settingsLocked || node.status === "awaiting_review"}>
          {instance.typeId === "layout" && <label><input type="checkbox" checked={node.breakpoint} disabled={!humanApproval || replication || instance.config.guides === "plot"}
            onChange={event => void change(nodeId, "configure", { breakpoint: event.target.checked })} /> {breakpoint} 人工断点</label>}
          <label className="workflow-field"><span>最大重试次数</span><select value={node.maxRetries}
            onChange={event => void change(nodeId, "configure", { maxRetries: Number(event.target.value) })}>
            {Array.from({ length: maxWorkflowRetries + 1 }, (_, value) => <option key={value}>{value}</option>)}
          </select></label>
        </fieldset>
        {instance.typeId === "review" && <InspectionOptions value={node.inspection} disabled={settingsLocked}
          change={inspection => void change(nodeId, "configure", { inspection })} />}
      </details>);
}

function inspectionReview(board: BoardModel, run: WorkflowRun, report: WorkflowInspectionReport, analysis?: WorkflowGraphAnalysis) {
  const pair = workflowReviewPair(run, report.nodeId, board.protocolContext, analysis);
  return { report, run, candidate: pair?.candidate, stale: board.snapshot.stale || pair?.report !== report,
    decision: workflowInspectionDecision(run, report, board.protocolContext, analysis) };
}

function BoardInspection({ board, review, busy, change, visible, analysis }: {
  board: BoardModel; busy: boolean; visible: boolean;
  review: ReturnType<typeof inspectionReview>; analysis?: WorkflowGraphAnalysis;
  change: ComponentProps<typeof WorkflowBoardReport>["change"];
}) {
  const { stale, candidate, report, run, decision } = review;
  const checkViews = board.actions.canReadApprovedViews;
  const needsProof = !board.snapshot.stale && stale && visible && !busy;
  const [approved, setApproved] = useState<{ report: WorkflowInspectionReport; checkViews: typeof checkViews }>();
  useEffect(() => {
    if (!needsProof) return;
    const controller = new AbortController();
    void checkViews(report, controller.signal).then(available => {
      if (!controller.signal.aborted) setApproved(available ? { report, checkViews } : undefined);
    }, () => { if (!controller.signal.aborted) setApproved(undefined); });
    return () => controller.abort();
  }, [checkViews, needsProof, report]);
  const viewsAvailable = !board.snapshot.stale && (!stale || approved?.report === report && approved.checkViews === checkViews);
  return <WorkflowBoardReport key={report.candidateId} report={report} run={run} decision={decision} context={board.protocolContext} analysis={analysis}
    call={board.actions.call} stale={stale} viewsAvailable={viewsAvailable} visible={visible} revision={board.snapshot.head.generation}
    candidateParts={candidate?.affectedPartIds ?? []} busy={busy} change={change}
    focus={(bounds, candidateId) => board.stage.showBuilding({ candidateId, focus: bounds })} />;
}

type StageCardProps = {
  node: WorkflowNodeState; run: WorkflowRun | null; preset: WorkflowPreset; graph: WorkflowGraph; active: boolean; board: BoardModel;
  working: boolean; goToCurrent: (id: WorkflowNodeId) => void; onFocus: (id: WorkflowNodeId) => void;
  allowExecute: boolean; humanApproval: boolean; advanceBoard: (input: BoardPreparedInput) => void; openReview: (id: string) => void; configuration: ReactNode;
  analysis?: WorkflowGraphAnalysis; visibleCandidateId?: string;
  change: (id: WorkflowNodeId, action: Action, payload?: Record<string, unknown>) => Promise<boolean>;
};

function stageCardState({ node, run, preset, graph, active, board, allowExecute, analysis, visibleCandidateId, humanApproval }: StageCardProps) {
  const { nodeId, status: stageStatus } = node;
  const instance = workflowInstanceFor(graph, nodeId);
  const exterior = !interiorStage(instance);
  const strict = preset === "replication" && exterior;
  const pending = stageStatus === "awaiting_review";
  const running = stageStatus === "running";
  const succeeded = stageStatus === "succeeded";
  const activeReview = active && pending;
  const commands = instanceCommands(instance);
  const planned = instance.typeId === "layout";
  const builds = instance.typeId === "build";
  const inspects = instance.typeId === "review";
  const supportsPartRetry = builds || inspects || planned && !exterior;
  const budget = 1 + node.maxRetries;
  const hasAttemptsLeft = node.attempt < budget;
  const pendingPlan = planned && pending;
  const gate = run && pending ? workflowEffectiveGate(run, nodeId, nodeId, analysis) : undefined;
  const canApprovePlan = humanApproval || board.snapshot.stale;
  const canContinue = allowExecute && active && node.enabled &&
    (!board.snapshot.stale || pendingPlan && !node.staleGuideIds) &&
    (pending ? !strict && gate?.approval === "approve" && (!planned || canApprovePlan) : commands.includes("execute") && hasAttemptsLeft && workflowReadyToStart(node));
  const artifact = run?.artifacts[nodeId];
  const plan = run && workflowSucceededArtifact(run, workflowInputSource(run, nodeId, "SEMANTIC_PLAN", analysis));
  const feedbackRoute = run && workflowReviewFeedback(run, nodeId, analysis);
  const repair = boardRepairOptions(board, nodeId, !strict && activeReview &&
    !!feedbackRoute?.layout, commands.includes("rerun") && node.attempt > 0, analysis);
  const review = run && artifact && "report" in artifact ? inspectionReview(board, run, artifact.report, analysis) : undefined;
  const pendingReport = pending ? review?.report : undefined;
  const shellDiff = inspects && instance.config.shellDiff === "review" && review?.candidate?.shellConflictDiff;
  const pendingShellDiff = shellDiff && !shellCandidateApproved(review?.candidate, run!);
  const reportStale = Boolean(review?.stale);
  const built = builds && succeeded;
  const pendingCandidate = built && run && candidateAwaitingReview(run, nodeId, analysis);
  const candidate = artifact && "candidate" in artifact ? artifact.candidate : undefined;
  const candidateId = candidate?.candidateId === visibleCandidateId ? visibleCandidateId : undefined;
  const verdict = pending ? review?.decision.verdict : undefined;
  const breakpoint = exterior ? "BP1" : "BP2";
  const status = !node.enabled ? "disabled" : run ? stageStatus : "preview";
  const label = !node.enabled ? "已停用" : !run ? "创建前预览" :
    pendingCandidate ? "候选待验收" : !active && stageStatus === "ready" ? "等待前置阶段" : workflowStatusLabels[stageStatus];
  const previewVisible = !board.snapshot.stale && (planned && Boolean(artifact) && (pending || succeeded) ||
    built && (!pendingCandidate || Boolean(candidateId)));
  const plotLayout = planned && instance.config.guides === "plot";
  const authored = Boolean(workflowModuleRegistry[instance.typeId].inputEditor);
  const inlineInput = plotLayout || builds && instance.config.phase === "whole";
  const primaryLabel = pendingReport ? "批准" : pending && plotLayout ? "确认地块规划" : "继续";
  const hasFeedback = !strict && node.enabled && node.attempt > 0;

  return { instance, nodeId, strict, pending, running, activeReview, commands, planned, builds, inspects, supportsPartRetry,
    budget, hasAttemptsLeft, pendingPlan, canContinue, artifact, plan, repair, feedbackBuild: feedbackRoute?.build, pendingReport, review, pendingShellDiff,
    reportStale, candidateId, verdict, breakpoint, status, label, previewVisible, plotLayout, authored, inlineInput, primaryLabel, hasFeedback };
}

function boardRepairOptions(board: BoardModel, id: WorkflowNodeId, review: boolean, rerun: boolean, analysis?: WorkflowGraphAnalysis) {
  const { scene, head: { generation, marker }, floor, read } = board.snapshot;
  const { row } = read;
  if (!row) return;
  const cursor = floor.scene.query.token.cursor;
  const authority = { scene, marker, cursor, generation };
  return { layout: review ? workflowLayoutRepairOptions(row, id, authority, analysis) : undefined,
    restartIssue: rerun ? workflowPlanningRestartIssue(row, id, authority, analysis) : undefined };
}

function StageCard(props: StageCardProps) {
  const { node, run, preset, graph, active, board, working, change, goToCurrent, onFocus, openReview, allowExecute, analysis } = props;
  const formId = useId();
  const card = useRef<HTMLElement>(null);
  const [editing, setEditing] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [partIds, setPartIds] = useState("");
  const [guideSelection, setGuideSelection] = useState<{ target: string; candidate: string; ids: string[] }>();
  const [expansion, setExpansion] = useState<{ size: WorkflowSize; input: Record<string, unknown>; version: number; revision: number }>();
  const stage = stageCardState(props);
  const { instance, nodeId, strict, pending, running, activeReview, commands, planned, builds, inspects, supportsPartRetry,
    budget, hasAttemptsLeft, pendingPlan, canContinue, artifact, plan, repair, feedbackBuild, pendingReport, review, pendingShellDiff,
    reportStale, candidateId, verdict, breakpoint, status, label, previewVisible, plotLayout, authored, inlineInput, primaryLabel, hasFeedback } = stage;
  const canAct = !working;
  const requestedExpansion = expansion?.version === run?.runVersion && expansion?.revision === board.snapshot.head.generation ? expansion : undefined;
  const repairTarget = repair?.layout?.target;
  const repairCandidate = pendingReport?.candidateId;
  const repairGuides = repair?.layout?.guides;
  const previousFeedback = board.snapshot.read.row?.execution?.feedback?.[nodeId];
  const guideIds = guideSelection?.target === repairTarget && guideSelection?.candidate === repairCandidate ? guideSelection?.ids ?? [] : [];
  const repairSelection = repairGuides?.filter(guide => guideIds.includes(guide.guideId)).map(guide => guide.guideId) ?? [];
  const editingInput = inlineInput || editing;
  const exampleAction = !pending && authored && !plotLayout;
  const canEdit = authored && !inlineInput;
  const canSubmit = canAct && canContinue && !requestedExpansion;

  useEffect(() => {
    const element = card.current;
    function scrollCard(event: WheelEvent) {
      if (!(event.target instanceof Element)) return;
      const container = event.target.closest("textarea, .workflow-preview-scroll, .workflow-node-options fieldset, .workflow-feedback, .workflow-input");
      if (container && container.scrollHeight > container.clientHeight) event.stopPropagation();
    }
    element?.addEventListener("wheel", scrollCard, { passive: true });
    return () => element?.removeEventListener("wheel", scrollCard);
  }, []);

  useEffect(() => {
    if (strict || !active || !pendingPlan || !board.stage.selection.request) return;
    const draft = pendingWorkflowDraft(run);
    if (draft && workflowLayoutItems(boardLayout(draft)).some(item => item.id === board.stage.selection.id)) {
      setEditing(true);
      onFocus(nodeId);
    }
  }, [board.stage.selection.request, active, pending]);

  async function advance(input?: Record<string, unknown>, confirmed = false) {
    const verdict = pendingReport ? { candidateId: pendingReport.candidateId, verdict: "pass" } : undefined;
    if ((props.humanApproval || board.snapshot.stale) && !strict && pending && instance.typeId === "layout" && instance.config.scope === "exterior" && !plotLayout && run && !confirmed) {
      const { maxPlotAxis } = programLimits;
      const raw = input?.macro ?? (artifact && "macro" in artifact ? artifact.macro : undefined);
      try {
        const macro = validateMacroSpatialSpec(raw, { width: maxPlotAxis, height: maxPlotAxis, length: maxPlotAxis });
        const size = requiredMacroBounds(macro, board.snapshot.floor.size);
        if (needsPlotExpansion(size, board.snapshot.floor.size)) {
          setExpansion({ size, input: input ?? {}, version: run.runVersion, revision: board.snapshot.head.generation });
          return;
        }
      } catch { /* The workflow command reports invalid drafts with the action error. */ }
    }
    if (await change(nodeId, pending ? "approve" : "execute", input ?? verdict)) {
      setExpansion(undefined);
      setEditing(false);
      if (planned) board.stage.showDraft();
    }
  }

  function retry(action: "rerun" | "rollback", issueParts: string[] = []) {
    const entries = partIds.split(/[,，\n]/u).map(value => value.trim()).filter(Boolean);
    const rerun = action === "rerun";
    const scoped = rerun && supportsPartRetry;
    const requested = [...new Set(entries.length ? entries : issueParts)];
    void change(nodeId, action, {
      ...(scoped && requested.length && { partIds: requested }),
      ...(rerun && feedback.trim() && { feedback: feedback.trim() }),
    }).then(ok => {
      if (ok && action === "rollback") {
        setEditing(false);
        setFeedback("");
        setPartIds("");
        if (planned) board.stage.showDraft();
      }
    });
  }

  return <WorkflowNodeCard cardRef={card} id={nodeId} title={stageTitle(graph, nodeId)} status={status}
    badge={label} active={active} onHeading={() => openReview(nodeId)}>
    <p className="workflow-node-meta">{run ? `尝试 ${node.attempt}/${budget}` : `重试上限 ${node.maxRetries}`}
      {planned && node.breakpoint && " · " + breakpoint}
      {builds && " · " + programLimits.timeoutMs / 1000 + " 秒/部件"}</p>
    {props.configuration}
    {Boolean(node.stalePartIds?.length) && <p className="workflow-node-meta" title={node.stalePartIds?.join("、")}>
      {node.stalePartIds?.length} 个部件待重跑</p>}
    {Boolean(node.staleGuideIds?.length) && <p className="workflow-node-meta" title={node.staleGuideIds?.join("、")}>
      {node.staleGuideIds?.length} 个导引待重跑</p>}
    {node.error && <p className="workflow-problem" role="alert">{node.error}</p>}
    {artifact && "macro" in artifact && artifact.delivery?.kind === "walkable" && <details open={pending}>
      <summary>通行交付 · {artifact.delivery.targets.length} 个目的地</summary>
      <p>入口（{artifact.delivery.entry.join(", ")}）</p>
      <ul>{artifact.delivery.targets.map(target => <li key={target.id}>{target.name}（{target.feet.join(", ")}）</li>)}</ul>
    </details>}
    {active && !hasAttemptsLeft && !pending && !running && <p>本阶段已用完尝试次数。</p>}
    <WorkflowNodePreview instance={instance} artifact={artifact} preset={preset} scene={board.snapshot.scene} size={board.snapshot.floor.size} catalog={board.snapshot.catalog}
      plan={plan && "plan" in plan ? plan.plan : undefined}
      selectedGuide={board.stage.selection.id} showBuilding={board.stage.showBuilding} pendingCandidateId={candidateId}
      availableIn3D={previewVisible} />
    {review && <BoardInspection board={board} review={review} busy={working} change={change} visible={board.stage.open} analysis={analysis} />}
    {active && editingInput && (canContinue || editing && !strict) &&
      <WorkflowBoardInput key={String(pending)} instance={instance} id={formId} run={run ?? undefined} preset={preset} scene={board.snapshot.scene} size={board.snapshot.floor.size}
        projectId={board.snapshot.head.projectId} revision={board.snapshot.head.generation} shellMarker={board.snapshot.read.row?.shellMarker}
        buildBounds={board.snapshot.buildBounds}
        disabled={!canSubmit} selected={board.stage.selection.id} select={board.stage.select} onDraft={board.stage.showDraft} submit={input => { if (!canSubmit) return;
          if (props.humanApproval || pending) void advance(input);
          else props.advanceBoard({ nodeId, input }); }} />}
    {verdict && !verdict.eligible && <p title={verdict.reasons.join(", ")}>暂时无法批准。{inspectionReasonText(verdict.reasons)}。</p>}
    <div className="workflow-node-controls">
      <StageActions node={node} active={active} strict={strict} allowExecute={allowExecute} canContinue={canContinue}
        canSubmit={canSubmit} reportBlocked={verdict?.eligible === false || reportStale || !!pendingShellDiff}
        working={working} exampleAction={exampleAction} editing={editing}
        editingInput={editingInput} canEdit={canEdit} formId={formId} primaryLabel={primaryLabel}
        hasAttemptsLeft={hasAttemptsLeft} hasFeedback={hasFeedback} reviewStage={inspects}
        draft={!run} pendingShellDiff={activeReview && Boolean(pendingShellDiff)}
        repairParts={pendingReport && feedbackBuild ? (() => pendingReport.issues.flatMap(issue =>
          issue.partId && issue.severity === "error" && review?.candidate?.affectedPartIds.includes(issue.partId) ? [issue.partId] : [])) : undefined}
        advance={advance} toggleEditing={() => { setEditing(!editing); setExpansion(undefined); if (editing && planned) board.stage.showDraft(); }}
        goToCurrent={() => goToCurrent(nodeId)} openReview={() => openReview(nodeId)} retry={retry}
        canRerun={commands.includes("rerun") && !repair?.restartIssue} canRollback={commands.includes("rollback")} />
      {requestedExpansion && canContinue && <div className="workflow-review-actions">
        <p>工程将从 {board.snapshot.floor.size.width} × {board.snapshot.floor.size.height} × {board.snapshot.floor.size.length} 扩展到 {requestedExpansion.size.width} × {requestedExpansion.size.height} × {requestedExpansion.size.length}。</p>
        <button type="button" disabled={!canAct} onClick={() => void advance({ ...requestedExpansion.input, confirmExpansion: true }, true)}>确认扩展并批准布局</button>
        <button type="button" onClick={() => setExpansion(undefined)}>取消扩展</button>
      </div>}
      {[repair?.layout?.issue, repair?.restartIssue].filter(Boolean).map(issue =>
        <p className="workflow-problem" key={issue}>{issue}</p>)}
      {repairTarget && repairCandidate && repairGuides && !board.snapshot.stale && !reportStale && <details className="workflow-feedback">
        <summary>布局返修</summary>
        <fieldset disabled={!canAct}>
          <legend>选择 {repairTarget} 的布局导引</legend>
          {repairGuides.map(guide => <label key={guide.guideId}><input type="checkbox" checked={guideIds.includes(guide.guideId)}
            onChange={event => setGuideSelection({ target: repairTarget, candidate: repairCandidate, ids: event.target.checked
              ? [...guideIds, guide.guideId] : guideIds.filter(id => id !== guide.guideId) })} /> {guide.name} · {guide.guideId}</label>)}
          <label className="workflow-field"><span>布局返修反馈</span><textarea rows={2} value={feedback} maxLength={2000}
            onChange={event => setFeedback(event.target.value)} /></label>
          <button type="button" disabled={!repairSelection.length} onClick={async () => {
            if (await change(nodeId, "rerun", { guideIds: repairSelection, ...(feedback.trim() && { feedback: feedback.trim() }) })) {
              setGuideSelection(undefined);
              setFeedback("");
            }
          }}>重跑布局</button>
        </fieldset>
      </details>}
      {hasFeedback && <details className="workflow-feedback">
        <summary>反馈与重跑范围</summary>
        {previousFeedback && <p>上次重跑反馈 · {previousFeedback}</p>}
        <label className="workflow-field"><span>反馈</span><textarea rows={2} maxLength={2000} value={feedback} onChange={event => setFeedback(event.target.value)} /></label>
        {supportsPartRetry && <label className="workflow-field"><span>{planned ? "房间或部件 ID（以逗号分隔）" : "部件 ID（以逗号分隔）"}</span>
          <input value={partIds} onChange={event => setPartIds(event.target.value)} /></label>}
        <button type="button" disabled={!feedback && !partIds} onClick={() => { setFeedback(""); setPartIds(""); }}>清空反馈与范围</button>
      </details>}
      <StageSettings node={node} instance={instance} preset={preset} humanApproval={props.humanApproval} disabled={!canAct} change={change} />
    </div>
  </WorkflowNodeCard>;
}

type StageActionsProps = {
  node: WorkflowNodeState; active: boolean; strict: boolean; allowExecute: boolean;
  canContinue: boolean; canSubmit: boolean; reportBlocked: boolean; working: boolean;
  exampleAction: boolean; editing: boolean; editingInput: boolean; canEdit: boolean; formId: string; primaryLabel: string;
  hasAttemptsLeft: boolean; hasFeedback: boolean; reviewStage: boolean; draft: boolean; pendingShellDiff: boolean;
  repairParts?: () => string[]; canRerun: boolean; canRollback: boolean;
  advance: (input?: Record<string, unknown>) => Promise<void>; toggleEditing: () => void; goToCurrent: () => void;
  openReview: () => void; retry: (action: "rerun" | "rollback", partIds?: string[]) => void;
};

function StageActions({ node, active, strict, allowExecute, canContinue, canSubmit, reportBlocked, working,
  exampleAction, editing, editingInput, canEdit, formId, primaryLabel, hasAttemptsLeft, hasFeedback, reviewStage, draft,
  pendingShellDiff, repairParts, advance, toggleEditing, goToCurrent, openReview, retry, canRerun, canRollback }: StageActionsProps) {
  const { status } = node;
  const pending = status === "awaiting_review";
  const running = status === "running";
  const ready = workflowReadyToStart(node);
  const primary = editingInput ? { type: "submit" as const, form: formId } : { type: "button" as const, onClick: () => void advance() };
  const currentRetry = canRerun && active;
  const retryBudget = canRerun && hasAttemptsLeft;
  return <div className="workflow-node-actions">
    {canContinue && <>
      {(editingInput || !exampleAction) && <button className="workflow-primary" {...primary}
        disabled={!canSubmit || pending && reportBlocked}>{primaryLabel}</button>}
      {exampleAction && !editing && <button type="button" className={editingInput ? undefined : "workflow-primary"}
        disabled={!canSubmit} onClick={() => void advance({ useExample: true })}>使用示例</button>}
      {canEdit && <button type="button" disabled={working} aria-expanded={editing}
        onClick={toggleEditing}>{editing ? "取消编辑" : "编辑输入"}</button>}
    </>}
    {pendingShellDiff && <button type="button" onClick={openReview}>审查外壳改动</button>}
    {!canContinue && (draft || ready) && <button type="button" disabled={working}
      onClick={goToCurrent}>{!node.enabled ? "查看启用条件" : "查看前置阶段"}</button>}
    {currentRetry && strict && allowExecute && status === "failed" && !reviewStage && <button type="button" disabled={working}
      onClick={() => retry("rerun")}>重试当前阶段</button>}
    {currentRetry && !strict && repairParts && <button type="button" disabled={working}
      onClick={() => retry("rerun", repairParts())}>重跑施工</button>}
    {currentRetry && running && hasAttemptsLeft && !working && <button type="button"
      onClick={() => retry("rerun")}>中止并重跑</button>}
    {hasFeedback && !running && <>
      {retryBudget && !(reviewStage && (status === "succeeded" || pending)) && <button type="button" disabled={working}
        onClick={() => retry("rerun")}>{status === "failed" ? "重试" : "重跑"}</button>}
      {canRollback && status !== "ready" && <button type="button" disabled={working}
        title="清除本阶段进度并回退后续产物" onClick={() => retry("rollback")}>回退</button>}
    </>}
  </div>;
}

function projectScenarioIssue(choice: WorkflowSceneChoice | undefined, preset: WorkflowPreset, board: BoardModel) {
  if (board.snapshot.head.mode === "strict_replication" && preset !== "replication") return "请选择照片复刻。";
  if (choice === "imported_fitout" && !board.snapshot.setup.nonempty) return "请先导入非空建筑。";
}

function referenceComplete(strict: boolean, node: WorkflowNodeState | undefined, locked: boolean) {
  return strict ? locked : node?.status === "succeeded";
}

function strictReferenceApproval(strict: boolean, humanApproval: boolean) {
  return strict && humanApproval;
}

function boardGraphState(board: BoardModel, draftSettings: Partial<Record<string, WorkflowStageConfig>>) {
  const { read, setup: { seed } } = board.snapshot;
  const run = read.row?.run ?? null;
  const { graph: draftGraph, preset: draftPreset } = seed;
  const humanApproval = run ? workflowHumanApproval(run) : seed.humanApproval ?? false;
  const preset = run?.preset ?? workflowPolicyPreset(draftGraph, draftPreset);
  const strict = preset === "replication";
  const graph = run?.graph ?? draftGraph;
  const usesPlot = workflowUsesPlot(graph);
  const referenceNode = run && workflowReferenceNode(run);
  const savedReference = run && workflowReferenceFor(run);
  const referenceLocked = Boolean(savedReference?.approved);
  const members = workflowGraphMembers(graph);
  const draft = run ? undefined : compileWorkflowDraft(draftGraph, board.snapshot.setup.freePlotIssue);
  const nodes = run?.nodes ?? Object.fromEntries(draftGraph.instances.map(instance =>
    [instance.id, workflowPreviewNode(instance, preset, draftSettings[instance.id], humanApproval)]));
  const selectedSeed = run ? workflowTemplateChoice(graph) : board.snapshot.setup.seed.choice;
  const loneBuild = run ? loneConstruction(graph) : draft?.loneBuild;
  const draftIssue = run ? undefined : projectScenarioIssue(board.snapshot.setup.seed.choice, preset, board) ?? draft?.issue;
  const referenceId = members.find(id => workflowInstanceFor(graph, id).typeId === "reference");
  const referenceConnected = graph.edges.some(edge => edge.from === referenceId) || Boolean(savedReference);
  const currentId = run ? run.currentInstance : draftIssue ? undefined : draft?.compiled?.order.find(id => nodes[id]?.enabled);
  const displayNode = (id: string) => id === referenceId ? referenceNode : nodes[id];
  const current = currentId ? displayNode(currentId) : undefined;
  const enabled = Object.fromEntries(members.map(id => [id, id === referenceId || nodes[id]?.enabled]));
  const statuses = Object.fromEntries(members.map(id => [id, displayNode(id)?.status]));
  const status = Object.fromEntries(members.map(id => [id, !enabled[id] ? "disabled" : run ? statuses[id] : "preview"]));
  const enabledStages = members.filter(id => enabled[id]);
  const finished = enabledStages.filter(id => statuses[id] === "succeeded").length;
  const total = enabledStages.length;


  return { preset, humanApproval, strict, graph, usesPlot, referenceNode, referenceLocked, members, nodes, selectedSeed, loneBuild,
    draftIssue, referenceId, referenceConnected, currentId, current, enabled, status,
    finished, total };
}

export function WorkflowBoard({ snapshot, actions, stage }: WorkflowBoardProps) {
  const { read, head } = snapshot;
  const { projectId, generation, mode } = head;
  const loading = read.status === "loading";
  const run = read.row?.run ?? null;
  const { call } = actions;
  const { open } = stage;
  const guidance = useWorkflowGuidance(projectId, open, actions.bindReadScope);
  const operation = useWorkflowBoardOperation(projectId, open, Boolean(read.status === "loading" || snapshot.blocked));
  const { action, problem, setProblem, notice, setNotice, archiving, setArchiving, runAction, cancel } = operation;
  const board: BoardModel = { snapshot, actions, stage, protocolContext: useWorkflowBoardProtocol(snapshot, open, setProblem) };
  const analysis = useMemo(() => open && run ? analyzeWorkflowRunGraph(run) : undefined, [open, run]);
  const [draftSettings, setDraftSettings] = useState<Partial<Record<WorkflowNodeId, WorkflowStageConfig>>>({});
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [drawer, setDrawer] = useState<{ key: string; open: boolean; selectedNodeId: string; configure?: boolean }>();
  const [referencePreview, setReferencePreview] = useState<ReferencePreview>();
  const referenceDraft = useRef<BoardReferenceDraft>(null);
  const [focusRequest, setFocusRequest] = useState<{ nodeId: string; sequence: number }>();
  useEffect(() => { if (!open) setFocusRequest(undefined); }, [open]);

  if (!open) return <aside id="workflow-board" className="workflow-board" aria-label="工作流画板" hidden />;

  const { preset, humanApproval, strict, graph, usesPlot, referenceNode, referenceLocked, members, nodes, selectedSeed, loneBuild,
    draftIssue, referenceId, referenceConnected, currentId, current, enabled, status,
    finished, total } = boardGraphState(board, draftSettings);
  const waiting = Boolean(action) || archiving || snapshot.blocked || loading;
  const graphDisabled = waiting || current?.status === "running";
  const fixedPlot = usesPlot && (Boolean(run) || selectedSeed === "whole_build");
  const fixedGraph = graphDisabled || fixedPlot;
  const allowExecute = !draftIssue && (strict ? referenceLocked : mode !== "strict_replication");
  const visibleCandidateId = snapshot.stale ? undefined : workflowBoardCandidate(run, generation, analysis)?.candidateId;
  const title = (id: string) => stageTitle(graph, id);

  const drawerKey = JSON.stringify([projectId, run?.runId ?? null]);
  const drawerChoice = drawer?.key === drawerKey ? drawer : undefined;
  const strictReview = strict && run ? workflowShellReview(run, analysis) : undefined;
  const choice = drawerChoice?.selectedNodeId ?? (strict ? currentId ?? strictReview : undefined);
  const selectedNodeId = choice && members.includes(choice) ? choice : undefined;
  const drawerOpen = !!selectedNodeId && (drawerChoice?.open ?? !!run);
  const configure = drawerChoice?.configure === true;
  const reviewVisible = drawerOpen && !configure;

  function showReview(selectedNodeId: string, configure = false) {
    setDrawer({ key: drawerKey, open: true, selectedNodeId, configure });
  }

  function configuration(id: string) {
    const draft = guidance.savedDraft(id, workflowInstanceFor(graph, id).typeId);
    const bytes = guidanceEncoder.encode(draft.additionalInstructions).length;
    return <button type="button" className="workflow-card-config" aria-label={`${id} 节点配置`} onClick={() => showReview(id, true)}>
      <span>配置</span>
      <small>草稿 · {bytes} B · 技能 {draft.skills.length}</small>
      {guidance.edits.has(id) && <small>未保存</small>}
    </button>;
  }

  function focus(nodeId: string) {
    setFocusRequest(prior => ({ nodeId, sequence: (prior?.sequence ?? 0) + 1 }));
  }

  function goToCurrent(nodeId: WorkflowNodeId) {
    if (referenceId && currentId === referenceId) {
      showReview(referenceId);
      focus(referenceId);
      return;
    }
    if (!nodes[nodeId]?.enabled) {
      setNotice(title(nodeId) + "已停用。请恢复所需的连接。");
      focus(nodeId);
      return;
    }
    if (!currentId) return;
    setNotice(currentId !== nodeId ? "请先完成 " + title(currentId) + "。" :
      snapshot.stale ? "工程历史已改变，请重跑当前阶段。" : "请在当前阶段继续。");
    focus(currentId);
  }

  function guards() {
    const expected = actions.guards();
    if (expected.expectedProjectId !== projectId) throw new Error("工程已切换，请重新打开工作流。");
    return expected;
  }

  async function step(state: WorkflowRun, nodeId: string, operation: Action, signal: AbortSignal,
    input?: Record<string, unknown>) {
    signal.throwIfAborted();
    const next = actionRun(await call("workflow.step", {
      ...guards(), runId: state.runId, expectedRunVersion: state.runVersion, opId: crypto.randomUUID(),
      nodeId, action: operation, ...(Object.keys(input ?? {}).length > 0 && { input }),
    }, "user", signal));
    signal.throwIfAborted();
    const failure = next.nodes[nodeId]?.error;
    if (operation === "execute" && failure) throw new Error(failure);
    return next;
  }

  function attach(image: ReferenceUpload) {
    if (!run) return Promise.resolve(false);
    return runAction("正在上传参考照片", async signal => {
      const result = await call("workflow.attach_reference", {
        ...guards(), runId: run.runId, expectedRunVersion: run.runVersion, opId: crypto.randomUUID(), image,
      }, "user", signal);
      assertWorkflowResult(result);
      if (!result.asset || !Number.isSafeInteger(result.runVersion)) throw new Error("未返回照片附件回执。");
    });
  }

  async function readPhotos(signal: AbortSignal) {
    if (!run) return [];
    const scope = actions.bindReadScope(signal);
    const { readWorkflowReferenceAssets } = await import("../workflowReferenceStorage.ts");
    return readWorkflowReferenceAssets({ projectId, expectedGeneration: generation,
      expectedWorkflow: { runId: run.runId, runVersion: run.runVersion } }, scope);
  }

  async function createRun(signal: AbortSignal) {
    const { seed } = snapshot.setup;
    let state = actionRun(await call("workflow.create", {
      ...guards(), graph: workflowCreationGraph(seed), humanApproval,
    }, "user", signal));
    for (const [id, settings] of Object.entries(draftSettings)) {
      if (!settings) continue;
      const { breakpoint, ...rest } = settings;
      const input = humanApproval ? settings : rest;
      if (Object.keys(input).length) state = await step(state, id, "configure", signal, input);
    }
    signal.throwIfAborted();
    setDraftSettings({});
    return state;
  }

  function advanceBoard(input?: BoardPreparedInput) {
    if (draftIssue) return;
    const selectedPhotos = referenceDraft.current ?? undefined;
    void runAction("正在推进工作流", async signal => {
      const binding = bindWorkflowBoardAdvance(actions);
      const state = run ?? await createRun(signal);
      const result = await driveWorkflowBoard(binding, state, signal, input, selectedPhotos);
      if (result.reason === "cancelled") return;
      setNotice(workflowAdvanceNotice(result));
      if (result.nodeId) {
        focus(result.nodeId);
        if (result.nodeId === referenceId || result.reason === "human") showReview(result.nodeId);
      }
    });
  }

  function createStage(target?: WorkflowNodeId, input?: Record<string, unknown>) {
    if (draftIssue) { setProblem(draftIssue); return Promise.resolve(false); }
    if (target && target !== currentId) {
      goToCurrent(target);
      return Promise.resolve(false);
    }
    return runAction(target ? "正在创建并执行 " + target : "正在创建工作流", async signal => {
      const state = await createRun(signal);
      if (!target) return;
      const current = state.currentInstance;
      if (current === target && state.nodes[target]?.enabled && state.nodes[target].status === "ready") {
        await step(state, target, "execute", signal, input);
      } else if (current) {
        setNotice("请先处理 " + title(current) + "。");
        focus(current);
      } else {
        setNotice("当前连接没有待执行阶段。");
      }
    });
  }

  function change(nodeId: string, operation: Action, input?: Record<string, unknown>) {
    if (!run) {
      if (nodeId === referenceId) return Promise.resolve(false);
      if (operation === "execute") return createStage(nodeId, input);
      if (operation !== "configure" || !input) return Promise.resolve(false);
      const settings = input as WorkflowStageConfig;
      setDraftSettings(prior => {
        const previous = prior[nodeId];
        const inspection = settings.inspection && { ...previous?.inspection, ...settings.inspection,
          rules: { ...previous?.inspection?.rules, ...settings.inspection.rules } };
        return { ...prior, [nodeId]: { ...previous, ...settings, ...(inspection && { inspection }) } };
      });
      return Promise.resolve(true);
    }
    const label = { waive: "正在记录人工豁免", execute: "正在执行", approve: "正在确认", configure: "正在保存设置", rerun: "正在准备重跑", rollback: "正在回退" };
    return runAction(label[operation] + " " + nodeId, async signal => { await step(run, nodeId, operation, signal, input); });
  }

  function saveDraft(seed: WorkflowSeed) {
    actions.setSeed(seed);
    setNotice("");
    setProblem("");
  }

  async function saveGraph(proposal: WorkflowGraph) {
    if (!run) {
      saveDraft({ ...snapshot.setup.seed, graph: proposal });
      return true;
    }
    try {
      const next = readWorkflowGraph(proposal);
      const canConfigure = (id: string) => id !== referenceId && instanceCommands(workflowInstanceFor(graph, id)).includes("configure");
      const target = strictReview ?? [currentId, ...members].find(id => id && canConfigure(id));
      if (!target) return false;
      return runAction("正在保存工作流连接", async signal => {
        await step(run, target, "configure", signal, { graph: next });
      });
    } catch (error) {
      setProblem(errorText(error));
      return false;
    }
  }

  async function addModule(instance: NodeInstance, present: boolean) {
    const { id: preferred } = instance;
    if (present) {
      setLibraryOpen(false);
      focus(preferred);
      showReview(preferred);
      return;
    }
    let id = preferred;
    for (let index = 2; members.includes(id); index++) id = preferred + "." + index;
    if (!await saveGraph({ ...graph, instances: [...graph.instances, { ...instance, id }] })) return;
    focus(id);
    setLibraryOpen(false);
  }

  function removeModule(id: string) {
    const next = { ...graph, instances: graph.instances.filter(instance => instance.id !== id),
      edges: graph.edges.filter(edge => edge.from !== id && edge.to !== id) };
    void saveGraph(next).then(ok => {
      if (!ok) return;
      if (selectedNodeId === id) closeReview();
      if (!run) setDraftSettings(prior => {
        const next = { ...prior };
        delete next[id];
        return next;
      });
    });
  }

  function lockedModule(id: string) {
    const node = run?.nodes[id];
    return fixedGraph || ["running", "awaiting_review"].includes(String(node?.status)) ||
      (id === referenceId ? referenceComplete(strict, node, referenceLocked) : node?.status === "succeeded");
  }

  function selectTemplate(choice: WorkflowSceneChoice) {
    setDraftSettings({});
    setLibraryOpen(false);
    setDrawer(undefined);
    saveDraft(workflowSeedFor(choice, humanApproval, mode === "strict_replication"));
  }

  function choiceDisabled(choice: WorkflowSceneChoice) {
    if (graphDisabled || run) return true;
    const seed = workflowSeedFor(choice, false, mode === "strict_replication");
    return Boolean(projectScenarioIssue(choice, seed.preset, board) ?? (workflowUsesFreePlot(seed.graph) ? snapshot.setup.freePlotIssue : undefined));
  }

  function closeReview() {
    if (selectedNodeId) setDrawer({ key: drawerKey, open: false, selectedNodeId });
  }

  const selectedStage = selectedNodeId && selectedNodeId !== referenceId ? workflowInstanceFor(graph, selectedNodeId) : undefined;
  const selectedArtifact = selectedStage && run?.artifacts[selectedStage.id];
  const selectedInspection = run && selectedStage && (!strict || interiorStage(selectedStage)) && selectedArtifact && "report" in selectedArtifact
    ? inspectionReview(board, run, selectedArtifact.report, analysis) : undefined;
  const repairChoice = !run && loneBuild && constructionTemplate(loneBuild, snapshot.setup.nonempty);
  const repair = repairChoice ? { disabled: choiceDisabled(repairChoice), select: () => selectTemplate(repairChoice) } : undefined;
  const review = run && referenceId && selectedNodeId && (strict || selectedNodeId === referenceId) &&
    <WorkflowReplicationWorkbench key={run.runId} run={run} revision={generation} call={call} size={snapshot.floor.size}
      selectedNodeId={selectedNodeId} selectNode={showReview}
      referenceIssue={boardRepairOptions(board, referenceId, false, true, analysis)?.restartIssue}
      lockReference={strictReferenceApproval(strict, humanApproval) ? input => runAction("正在锁定参考校准", async signal => {
        const saved = await step(run, referenceId, "configure", signal, input);
        await step(saved, referenceId, "approve", signal, { operation: "G0" });
      }) : undefined}
      onReferencePreview={setReferencePreview} referenceDraft={referenceDraft} disabled={waiting} mode={mode} change={change} attach={attach} readPhotos={readPhotos} />;

  return <FloorSceneContext.Provider value={snapshot.floor}><aside id="workflow-board" className="workflow-board" aria-labelledby="workflow-board-heading">
    <header className="workflow-board-header">
      <div><h2 id="workflow-board-heading">工作流画板</h2>
        {run && <WorkflowProtocolSummary run={run} context={board.protocolContext} stale={snapshot.stale}
          label={`${workflowSceneLabel(selectedSeed)} · 已完成 ${finished}/${total} · 版本 ${run.runVersion}`} />}</div>
      <div className="workflow-header-actions">
        <WorkflowSceneWalk key={JSON.stringify([projectId, generation, run?.runId, run?.runVersion])} call={call} disabled={waiting} runAction={runAction}
          head={head} bindReadScope={actions.bindReadScope} />
        <SkillLibraryButton label="技能库" library={guidance.state?.library} saveSkill={guidance.saveSkill}
          deleteSkill={guidance.deleteSkill} />
        <button type="button" aria-pressed={stage.split} onClick={() => stage.setSplit(!stage.split)}>并排预览</button>
        <button type="button" onClick={() => stage.showBuilding()}>查看建筑</button>
        <button type="button" aria-label="收起工作流画板" onClick={stage.close}>收起</button>
      </div>
    </header>
    {members.some(id => {
      const stage = workflowInstanceFor(graph, id);
      return stage.typeId === "build" && stage.config.materials === "catalog";
    }) && <WorkflowPaletteStrip catalog={snapshot.catalog} />}
    <div className="workflow-board-tools">
      <TemplateToolbar selected={selectedSeed} select={selectTemplate} choiceDisabled={choiceDisabled}
        runActive={Boolean(run)} createDisabled={waiting || Boolean(draftIssue)} create={createStage}
        humanApproval={humanApproval} choicesLocked={waiting} advanceDisabled={graphDisabled || Boolean(draftIssue) || !currentId}
        setHumanApproval={value => saveDraft({ ...snapshot.setup.seed, humanApproval: value })}
        advance={() => advanceBoard()} />
      <BoardProgress action={action} archiving={archiving} loading={loading} blocked={snapshot.blocked} stale={snapshot.stale} waiting={waiting}
        storageError={read.status === "error" ? read.message : undefined} onReload={() => void runAction("正在重新读取状态…", async signal => {
          const refreshed = await actions.reload(signal);
          if (refreshed === true && !signal.aborted) setNotice("已重新读取工程和工作流状态。");
        })} problem={problem} clearProblem={() => setProblem("")}
        notice={notice} currentId={currentId} current={current} currentTitle={currentId && title(currentId)} total={total}
        runActive={Boolean(run)} cancel={cancel}
        creationIssue={draftIssue} repair={repair} />
      <div className="workflow-module-picker">
        <button type="button" aria-expanded={libraryOpen} disabled={fixedGraph} onClick={() => setLibraryOpen(!libraryOpen)}>+ 加入画布</button>
        {libraryOpen && !fixedPlot && <WorkflowModuleLibrary graph={graph} select={addModule} close={() => setLibraryOpen(false)} />}
      </div>
    </div>
    <div className="workflow-board-canvas" data-review-open={drawerOpen}>
      <WorkflowGraphCanvas projectId={projectId} runId={run?.runId} draftReady={!loading && !run} active={currentId}
        graph={graph} enabled={enabled} status={status} disabled={fixedGraph} connectedPortsOnly={fixedPlot}
        strict={strict} referenceMode={referenceConnected ? strict ? "strict" : "free" : undefined}
        onGraphChange={saveGraph} focusRequest={focusRequest}
        renderNode={id => <>{id === referenceId ? <ReferenceCard id={id} title={title(id)} draft={!run} strict={strict} active={currentId === id} locked={referenceLocked}
          editorOpen={reviewVisible && selectedNodeId === id} status={referenceNode?.status} preview={run && referencePreview?.runId === run.runId ? referencePreview : undefined}
          configuration={configuration(id)} open={() => showReview(id)} /> :
          <Suspense key={id} fallback={<p role="status">正在加载输入表单…</p>}>
            <StageCard node={nodes[id]} run={run} preset={preset} graph={graph}
              active={id === currentId} board={board} working={waiting} analysis={analysis}
              allowExecute={allowExecute} humanApproval={humanApproval} advanceBoard={advanceBoard} visibleCandidateId={visibleCandidateId} openReview={showReview}
              configuration={configuration(id)} change={change} goToCurrent={goToCurrent} onFocus={focus} />
          </Suspense>}
          <button className="workflow-remove-module" type="button" disabled={lockedModule(id)} aria-label={`移除 ${id}`}
            title="移除模块及相邻连线" onClick={() => removeModule(id)}>移除</button></>} />
      {selectedNodeId && <WorkflowReviewDrawer open={drawerOpen} selectedNodeId={selectedNodeId} graph={graph} strict={strict}
        configure={configure} selectView={configure => showReview(selectedNodeId, configure)} close={closeReview}
        configuration={<WorkflowNodeGuidancePanel key={selectedNodeId} nodeId={selectedNodeId} typeId={selectedStage?.typeId ?? "reference"} model={guidance} />}>
        {drawerOpen && selectedStage?.typeId === "review" && selectedStage.config.shellDiff === "review" && run &&
          <WorkflowShellConflictReview nodeId={selectedStage.id} run={run} context={board.protocolContext}
            revision={generation} busy={waiting} stale={snapshot.stale} change={change} />}
        {selectedStage && <StageSettings key={selectedStage.id} node={nodes[selectedStage.id]} instance={selectedStage} preset={preset}
          humanApproval={humanApproval} disabled={waiting} expanded change={change} />}
        {selectedNodeId === referenceId && !referenceConnected &&
          <p>将 REFERENCE_PACK 连到规划与验收节点以启用严格复刻，或使用 STYLE_REFERENCE 提供风格参考。</p>}
        {selectedNodeId === referenceId && !run && <button type="button" disabled={waiting || !!draftIssue} onClick={() => void createStage()}>
          创建工作流并配置参考</button>}
        {selectedStage && <WorkflowNodePreview instance={selectedStage} artifact={selectedArtifact} preset={preset}
          scene={snapshot.scene} size={snapshot.floor.size} catalog={snapshot.catalog} showBuilding={stage.showBuilding}
          availableIn3D={!!selectedArtifact && !snapshot.stale} />}
        {selectedInspection && <BoardInspection board={board} review={selectedInspection} busy={waiting}
          change={change} visible={reviewVisible} analysis={analysis} />}
        {review}
      </WorkflowReviewDrawer>}
    </div>
    <BoardFooter runActive={Boolean(run)} mode={mode} waiting={waiting} actions={actions} stage={stage}
      confirmArchive={confirmArchive} archiving={archiving} graphDisabled={graphDisabled}
      setConfirmArchive={setConfirmArchive} setArchiving={setArchiving} setProblem={setProblem} runAction={runAction} />
  </aside></FloorSceneContext.Provider>;
}
