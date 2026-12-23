import type { BuildContext } from "../buildContext.ts";
import type { WorkflowInputResolver } from "../workflowAdvance.ts";
import type { PartBox } from "../../../../packages/core/src/parts.ts";
import type { WorkflowInspectionReport, WorkflowSceneState } from "../../../../packages/core/src/workflow.ts";
import type { ProjectWorkflowMode } from "../../../../packages/project-file/src/referenceAssets.ts";
import type { WorkflowBoardDraft, WorkflowSeed } from "../workflowBoardModel.ts";
import type { WorkflowCall } from "../workflowEndpoint.ts";
import type { ProjectHead } from "../projectStore/records.ts";
import type { ProjectLiveScope } from "../projectStore/scope.ts";
import type { ExecutionRow } from "../workflowExecutionStorage.ts";
import type { FloorScene } from "../WorkflowFloorPicker.tsx";
import type { PaletteCatalog } from "../WorkflowPaletteStrip.tsx";

export type WorkflowRunRead = { status: "loading"; row?: undefined }
  | { status: "ready"; project: ProjectHead | undefined; row?: ExecutionRow }
  | { status: "error"; row?: ExecutionRow; message: string };

export type WorkflowBoardBounds = Pick<BuildContext, "projectBounds" | "writeRange" | "writeMask">;

export type WorkflowBoardSnapshot = {
  head: { projectId: string; generation: number; marker: string; mode?: ProjectWorkflowMode };
  read: WorkflowRunRead;
  stale: boolean;
  blocked: boolean;
  setup: { seed: WorkflowSeed; freePlotIssue?: string; nonempty: boolean };
  scene: WorkflowSceneState;
  buildBounds?: WorkflowBoardBounds;
  floor: FloorScene;
  catalog?: PaletteCatalog;
};

export type WorkflowGuards = { expectedProjectId: string; expectedRevision: number; expectedContextRevision: number };

export type WorkflowBoardActions = {
  call: WorkflowCall;
  guards: () => WorkflowGuards;
  readAdvanceScope: () => { projectId: string; contextRevision: number; selectionKey: string };
  bindReadScope: (signal?: AbortSignal) => ProjectLiveScope;
  readModelInput: () => WorkflowInputResolver | undefined;
  setSeed: (seed: WorkflowSeed) => void;
  canReadApprovedViews: (report: WorkflowInspectionReport, signal: AbortSignal) => Promise<boolean>;
  reload: (signal: AbortSignal) => Promise<boolean>;
  archive: () => Promise<void>;
  unlock?: () => Promise<void>;
};

export type WorkflowBuildingTarget = { guideId: string } | { candidateId?: string; focus?: PartBox };
export type WorkflowOverlayVisibility = { guides: boolean; permits: boolean; candidate: boolean };

export type WorkflowBoardStageLink = {
  open: boolean;
  split: boolean;
  selection: { id?: string; request: number };
  visibility: WorkflowOverlayVisibility;
  setVisible: (kind: keyof WorkflowOverlayVisibility, visible: boolean) => void;
  select: (id: string) => void;
  showDraft: (draft?: WorkflowBoardDraft) => void;
  setSplit: (split: boolean) => void;
  showBuilding: (target?: WorkflowBuildingTarget) => void;
  close: () => void;
};

export type WorkflowBoardProps = {
  snapshot: WorkflowBoardSnapshot;
  actions: WorkflowBoardActions;
  stage: WorkflowBoardStageLink;
};
