import type { SceneQueryHandle } from "../../../packages/core/src/index.ts";
import type { AgentOperationResult } from "./projectStore/agentWrites.ts";
import type { ProjectSessionGesturePolicy } from "./projectStore/session.ts";
import { writeProjectResize, type ProjectSaveAuthority } from "./projectStore/edits.ts";
import { getProjectStorageOperations } from "./projectStore/binding.ts";
import type { ProjectCommitReceipt, ProjectHead } from "./projectStore/records.ts";
import type { ProjectResizeScope } from "./projectResize.ts";
import type { ConfirmedProjectScene } from "./projectWriteSet.ts";
import type { Size } from "./scene.ts";

type ResizeDimensions = { previousSize: Size; size: Size; changed: boolean };
export type ProjectResizeReply = ResizeDimensions & {
  projectId: string;
  name: string;
  revision: number;
  switched: false;
  history: { cursor: number; length: number };
};

export type ProjectResizeChange = ResizeDimensions & { head: ProjectHead; generation: number; historyLength: number };
type ResizeOrigin = { kind: "user"; enableGrowth?: boolean } | {
  kind: "agent";
  key: string;
  policy: ProjectSessionGesturePolicy;
  buildOperation(change: ProjectResizeChange): AgentOperationResult & { result: ProjectResizeReply };
};

export type ProjectResizeRequest = {
  scene: ConfirmedProjectScene;
  query: SceneQueryHandle;
  target: Readonly<Size>;
  source?: { attachments: NonNullable<ProjectHead["refs"]["attachments"]>; size: Size };
  readScope: () => ProjectResizeScope;
  /** The caller owns the session and saving lock through settlement. */
  verifyCurrent: () => void;
  origin: ResizeOrigin;
  authority: ProjectSaveAuthority;
};

type ResizeEvidence = ResizeDimensions & { receipt: ProjectCommitReceipt; agentResult?: ProjectResizeReply };
export type ProjectResizeCommit = ResizeEvidence & ({ status: "confirmed"; head: ProjectHead } | { status: "superseded" });

/** Commits a manual v3 size change. The session adopts a confirmed head under its own writer lock. */
export async function commitProjectResize(request: ProjectResizeRequest): Promise<ProjectResizeCommit> {
  return writeProjectResize(await getProjectStorageOperations(), request);
}
