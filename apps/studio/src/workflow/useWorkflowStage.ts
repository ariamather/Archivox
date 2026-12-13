import { useMemo, useRef, useState } from "react";
import type { PartBox } from "../../../../packages/core/src/parts.ts";
import type { WorkflowRun, WorkflowSceneState } from "../../../../packages/core/src/workflow.ts";
import { pendingWorkflowDraft, workflowBoardCandidate, workflowBoardOverlays, workflowGuideKey,
  type WorkflowBoardDraft } from "../workflowBoardModel.ts";
import type { WorkflowOverlayItem } from "../workflowGuideOverlay.ts";
import type { WorkflowBoardStageLink, WorkflowBuildingTarget, WorkflowOverlayVisibility } from "./workflowBoardState.ts";

export type WorkflowStageIntents = {
  showPreview?: boolean;
  enter3D: () => void;
  focus: (bounds: PartBox, revealPreview?: boolean) => void;
};

function overlayBounds(boxes: WorkflowOverlayItem["boxes"]) {
  const [first] = boxes;
  if (!first) return;
  const focus = { min: { ...first.min }, max: { ...first.max } };
  for (const box of boxes) for (const axis of ["x", "y", "z"] as const) {
    focus.min[axis] = Math.min(focus.min[axis], box.min[axis]);
    focus.max[axis] = Math.max(focus.max[axis], box.max[axis]);
  }
  return focus;
}

export function useWorkflowStage({ generation, scene, run, stale, intents, isCurrent }: {
  generation?: number; scene: WorkflowSceneState;
  run: WorkflowRun | null; stale: boolean; intents: WorkflowStageIntents; isCurrent: () => boolean;
}) {
  const [open, setOpen] = useState(false);
  const [split, setSplit] = useState(false);
  const [inspectInBuilding, setInspectInBuilding] = useState(false);
  const [selection, setSelection] = useState<WorkflowBoardStageLink["selection"]>({ request: 0 });
  const [draft, setDraft] = useState<{ runId: string; version: number; value: WorkflowBoardDraft }>();
  const [visibility, setVisibility] = useState<WorkflowOverlayVisibility>({ guides: true, permits: true, candidate: false });
  const launcher = useRef<HTMLButtonElement>(null);

  const showOverlays = open || inspectInBuilding;
  const showPreview = showOverlays && intents.showPreview !== false;
  const savedDraft = useMemo(() => stale ? undefined : pendingWorkflowDraft(run), [run, stale]);
  const pending = !stale && draft?.runId === run?.runId && draft?.version === run?.runVersion ? draft?.value : savedDraft;
  const candidate = showPreview && visibility.candidate ? workflowBoardCandidate(run, generation ?? -1) : undefined;
  const items = useMemo(() => workflowBoardOverlays(scene, pending,
    candidate && new Set(candidate.ownership.filter(item => candidate.affectedPartIds.includes(item.partId)).map(item => item.guideId))),
  [scene, pending, candidate]);
  const guides = useMemo(() => showPreview ? items.filter(item => item.kind === "permit" ? visibility.permits : visibility.guides)
    : undefined, [items, showPreview, visibility.guides, visibility.permits]);

  function reset() {
    setOpen(false);
    setSplit(false);
    setInspectInBuilding(false);
    setSelection({ request: 0 });
    setDraft(undefined);
    setVisible("candidate", false);
  }

  function openBoard() {
    setInspectInBuilding(false);
    setOpen(true);
  }

  function dismissBoard() {
    setOpen(false);
  }

  function openBuildingWorkspace() {
    dismissBoard();
    setInspectInBuilding(false);
  }

  function close() {
    dismissBoard();
    launcher.current?.focus();
  }

  function select(id: string) {
    setSelection(previous => ({ ...previous, id }));
  }

  function selectInStage(id: string) {
    setOpen(true);
    setSelection(previous => ({ id, request: previous.request + 1 }));
  }

  function setVisible(kind: keyof WorkflowOverlayVisibility, visible: boolean) {
    setVisibility(previous => previous[kind] === visible ? previous : { ...previous, [kind]: visible });
  }

  function showDraft(value?: WorkflowBoardDraft) {
    if (isCurrent()) setDraft(value && run ? { runId: run.runId, version: run.runVersion, value } : undefined);
  }

  function showBuilding(target?: WorkflowBuildingTarget) {
    dismissBoard();
    intents.enter3D();
    if (target && "guideId" in target) {
      const guideId = target.guideId;
      const item = items.find(item => item.id === guideId || item.id === workflowGuideKey(guideId));
      const focus = item && overlayBounds(item.boxes);
      if (!item || !focus) return;
      setInspectInBuilding(true);
      select(item.id);
      setVisible(item.kind === "permit" ? "permits" : "guides", true);
      intents.focus(focus);
      return;
    }
    const saved = target?.candidateId && workflowBoardCandidate(run, generation ?? -1);
    const showCandidate = Boolean(saved && saved.candidateId === target?.candidateId);
    setVisible("candidate", showCandidate);
    setInspectInBuilding(showCandidate);
    if (target?.focus) intents.focus(target.focus, true);
  }

  const link: WorkflowBoardStageLink = { open, split, selection, visibility, setVisible, select, showDraft, showBuilding, close,
    setSplit(value) {
      if (value) intents.enter3D();
      setSplit(value);
    },
  };
  return { link, launcher, openBoard, dismissBoard, openBuildingWorkspace, reset, coversCanvas: open && !split,
    overlays: { items, guides, selected: selection.id, select: selectInStage, onViewportGuide: showOverlays ? selectInStage : undefined },
    candidateChanges: candidate?.changes };
}
