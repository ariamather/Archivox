import type { Publication } from "../confirmedReadPin.ts";
import type { RegisterWorkflowInput, WorkflowInputResolver } from "../workflowAdvance.ts";
import { useCallback, useMemo, useRef, useState } from "react";
import type { WorkflowInspectionReport, WorkflowSceneState } from "../../../../packages/core/src/workflow.ts";
import { workflowUsesFreePlot } from "../workflowBuildScope.ts";
import type { Project } from "../project/useProjectSession.ts";
import { defaultWorkflowSeed, type WorkflowSeed } from "../workflowBoardModel.ts";
import { workflowMarker, type ExecutionRow } from "../workflowExecutionStorage.ts";
import { freePlotCreationIssue } from "../workflowFreePlot.ts";
import { approvedViewPosition, workflowReview } from "../workflowSavedViews.ts";
import { projectWorkflowReviewHistory, workflowHistoryRead } from "../workflowHistoryRead.ts";
import { confirmedSummaryHistory } from "../project/confirmedHistory.ts";
import type { WorkflowBoardBounds, WorkflowBoardProps, WorkflowBoardSnapshot } from "./workflowBoardState.ts";
import { useWorkflowRun, type ReadWorkflowBuild, type WorkflowSession } from "./useWorkflowRun.ts";
import { useWorkflowStage, type WorkflowStageIntents } from "./useWorkflowStage.ts";

const emptyWorkflowScene: WorkflowSceneState = { guides: [], ownership: [] };
type WorkflowProject = Pick<Project, "id" | "generation" | "size" | "workflowMode" | "history" | "document">;
type ResourceInputs = Pick<WorkflowBoardSnapshot, "catalog"> & {
  blockPreviews: WorkflowBoardSnapshot["floor"]["blockPreviews"];
};

type BoundBoardScope = WorkflowBoardBounds & { projectId: string; revision: number; contextRevision: number };

function sameBoardScope(previous: BoundBoardScope | undefined, current: BoundBoardScope) {
  return previous?.projectId === current.projectId && previous.revision === current.revision &&
    previous.contextRevision === current.contextRevision;
}

function readBoardScope(read: ReadWorkflowBuild, handle: WorkflowSession | undefined, open: boolean, active: boolean) {
  if (!handle?.isCurrent() || !open || !active) return;
  try {
    const { projectId, revision, contextRevision, projectBounds, writeRange, writeMask } = read(handle.id, true);
    return { projectId, revision, contextRevision, projectBounds, writeRange, writeMask };
  } catch {
    // The committed write scope is unavailable while the project is opening or switching.
  }
}

function matchingBoardScope(bounds: BoundBoardScope | undefined, project: WorkflowProject) {
  if (bounds?.projectId === project.id && bounds.revision === project.generation) return bounds;
}

export function useWorkflowHost({ project, handle, blocked, catalog, blockPreviews, acquireRead, readBoundBuild, stage: intents, setError }: {
  project?: WorkflowProject; handle?: WorkflowSession; blocked: boolean; acquireRead: (session: string) => Publication; readBoundBuild: ReadWorkflowBuild;
  stage: WorkflowStageIntents; setError: (message: string) => void;
} & ResourceInputs) {
  const service = useWorkflowRun({ projectId: project?.id, handle, acquireRead, readBoundBuild, blockPreviews, setError });
  const { read } = service;
  const modelInput = useRef<WorkflowInputResolver>(null);
  const registerAdvanceInput = useCallback<RegisterWorkflowInput>(resolve => {
    modelInput.current = resolve;
    return () => { if (modelInput.current === resolve) modelInput.current = null; };
  }, []);
  const readModelInput = useCallback(() => modelInput.current ?? undefined, []);
  const [bounds, setBounds] = useState<BoundBoardScope>();
  const [chosenSeed, setSeed] = useState<WorkflowSeed>();
  const [creationIssue, setCreationIssue] = useState<{ session: string; message?: string }>();
  const history = project?.history;
  const nonempty = (history?.query.blockCount ?? 0) > 0;
  const strict = project?.workflowMode === "strict_replication";
  const seed = useMemo(() => {
    if (chosenSeed && (!strict || chosenSeed.preset === "replication")) return chosenSeed;
    return { ...defaultWorkflowSeed(nonempty, strict), humanApproval: chosenSeed?.humanApproval ?? false };
  }, [chosenSeed, nonempty, strict]);

  const scene = useMemo(() => history?.workflowState() ?? emptyWorkflowScene, [history]);
  const run = read.row?.run ?? null;
  const activeStage = run?.currentInstance;
  const marker = history ? workflowMarker(history) : "";
  const stale = Boolean(run && (run.baseMarker !== marker ||
    read.row?.execution && read.row.execution.generation !== project?.generation));
  const { bindReadScope } = service;
  const canReadApprovedViews = useCallback(async (report: WorkflowInspectionReport, signal: AbortSignal) => {
    const row: ExecutionRow | undefined = read.row;
    if (!row || !handle || !history) return false;
    const review = workflowReview(row, report.nodeId);
    if (!review?.approval || review.report !== report) return false;
    const scope = bindReadScope(signal);
    const { snapshot } = acquireRead(handle.id);
    if (snapshot.workflow?.runVersion !== row.run.runVersion || snapshot.workflow?.runId !== row.run.runId ||
        snapshot.head.generation !== project?.generation || snapshot.cursor !== history.version ||
        snapshot.historyRevision !== history.revision) return false;
    const { head } = snapshot;
    const projected = await projectWorkflowReviewHistory(row, confirmedSummaryHistory(snapshot), head.generation,
      workflowHistoryRead(head, scope), report.nodeId);
    return approvedViewPosition(row, report.nodeId, review.approval, projected, head.generation, marker) !== undefined;
  }, [read.row, handle, history, bindReadScope, acquireRead, marker, project?.generation]);

  const stage = useWorkflowStage({ generation: project?.generation, scene, run, stale,
    intents, isCurrent: () => handle?.isCurrent() === true });
  const checkCreation = !run && (stage.link.open || workflowUsesFreePlot(seed.graph));
  const freePlotIssue = !checkCreation || !project ? undefined : strict ? "请先解锁严格复刻工程，再创建自由地块。" :
    creationIssue && creationIssue.session === handle?.id ? creationIssue.message : "正在读取工程。";

  /** Called after the App publishes its committed build context and confirmed scene. */
  function publishCommitted() {
    publishBoardScope();
    if (!checkCreation || strict || !handle?.isCurrent()) return;
    let context: ReturnType<ReadWorkflowBuild>;
    try {
      context = readBoundBuild(handle.id, true);
    } catch {
      // A pending write has no confirmed context. Recheck on its committed update.
      return;
    }
    const message = freePlotCreationIssue(context);
    if (creationIssue?.session !== handle.id || creationIssue.message !== message) setCreationIssue({ session: handle.id, message });
  }

  function publishBoardScope() {
    const current = readBoardScope(readBoundBuild, handle, stage.link.open, Boolean(run));
    if (current && !sameBoardScope(bounds, current)) setBounds(current);
  }

  const board: WorkflowBoardProps | undefined = project && {
    snapshot: {
      head: { projectId: project.id, generation: project.generation, marker, mode: project.workflowMode },
      read, stale, blocked, setup: { seed, freePlotIssue, nonempty }, scene, catalog, buildBounds: matchingBoardScope(bounds, project),
      floor: { scene: project.history, size: project.size, blockPreviews, templateDataVersion: project.document?.dataVersion },
    },
    actions: {
      call: service.call, guards: service.guards, readAdvanceScope: service.readAdvanceScope, bindReadScope: service.bindReadScope,
      readModelInput, setSeed,
      canReadApprovedViews,
      reload: service.refreshBoard,
      archive: service.archive,
      unlock: () => service.unlock(() => setSeed(undefined)),
    },
    stage: stage.link,
  };

  return {
    board, publishCommitted,
    workspace: {
      open: stage.link.open, split: stage.link.split, coversCanvas: stage.coversCanvas, launcher: stage.launcher,
      openBoard: stage.openBoard, dismissBoard: stage.dismissBoard, openBuilding: stage.openBuildingWorkspace,
    },
    stage: { overlays: stage.overlays, candidateChanges: stage.candidateChanges },
    agent: {
      seed, freePlotIssue, registerAdvanceInput, call: service.call, readStatus: read.status,
      pendingReview: !stale && Boolean(activeStage && run?.nodes[activeStage]?.status === "awaiting_review"),
    },
    reset() {
      setSeed(undefined);
      setCreationIssue(undefined);
      stage.reset();
    },
  };
}
