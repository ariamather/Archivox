import type { ExecutionRow } from "../workflowExecutionStorage.ts";
import type { ProjectCapacity } from "./capacity.ts";
import type { confirmedMarkers } from "./confirmedHistory.ts";
import type { ScenePageRoot, ScenePart, WorkflowSceneState } from "../../../../packages/core/src/index.ts";
import type { ImmutablePageScene } from "../projectSceneProjection.ts";
import type { ProjectHead } from "../projectPersistenceProtocol.ts";
import type { ProjectRecord } from "../storage.ts";

type SceneHead = { projectId: string; generation: number; revision: number };
export type ReadableHead = SceneHead & { session: string };

export function reachesConfirmedHead(readable: ReadableHead | undefined, session: string, head: SceneHead) {
  return readable?.session === session && readable.projectId === head.projectId &&
    (readable.generation > head.generation || readable.generation === head.generation && readable.revision === head.revision);
}

export function matchesConfirmedHead(readable: ReadableHead | undefined, session: string, head: SceneHead) {
  return reachesConfirmedHead(readable, session, head) && readable?.generation === head.generation;
}

export type SaveState = "saving" | "dirty" | "idle";
type Region = NonNullable<ProjectRecord["programState"]>[number]["recipe"]["parts"][number];

export interface ConfirmedReadSnapshot {
  readonly projectId: string;
  readonly sessionEpoch: string;
  readonly head: ProjectHead & { readonly storageRevision: number };
  readonly cursor: number;
  readonly latestVersion: number;
  readonly marker: string;
  readonly historyRevision: number;
  readonly blockRevision: number;
  readonly size: ProjectHead["summary"]["size"];
  readonly parts: readonly ScenePart[];
  readonly regions: readonly Region[];
  readonly pageScene: ImmutablePageScene;
  readonly pageRoot: ScenePageRoot;
  readonly workflowState: Readonly<WorkflowSceneState>;
  readonly workflow?: Readonly<WorkflowReadStamp>;
  readonly capacity: ProjectCapacity;
  readonly markers: ReturnType<typeof confirmedMarkers>;
  readonly selectedUsage: { rows: number; steps: number };
  readonly runRead?: { row?: ExecutionRow };
  readonly saveState: SaveState;
}

export interface WorkflowReadStamp {
  runId: string;
  runVersion: number;
  scopeId: string;
  producerId?: string;
  producerAttempt?: number;
  baseMarker: string;
  candidateId?: string;
  candidateBaseMarker?: string;
  candidateBaseGeneration?: number;
}

export type ConfirmedReadLease = { readonly snapshot: ConfirmedReadSnapshot; isCurrentSession(): boolean };

export { ConfirmedReadPublication } from "./confirmedReadPublication.ts";
