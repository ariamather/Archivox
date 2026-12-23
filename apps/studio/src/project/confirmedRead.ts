import type { ExecutionRow } from "../workflowExecutionStorage.ts";
import type { ProjectCapacity } from "./capacity.ts";
import type { HistoryEntryMeta, ReplaySource, SceneHistory, ScenePageRoot, ScenePart, WorkflowSceneState } from "../../../../packages/core/src/index.ts";
import type { PortableRecipe } from "../../../../packages/project-file/src/index.ts";
import { bindColdHistoryHead } from "../historyMove.ts";
import type { ImmutablePageScene } from "../projectSceneProjection.ts";
import type { ProjectHead } from "../projectStore/records.ts";

type SceneHead = { projectId: string; generation: number; revision: number };
export type ReadableHead = SceneHead & { session: string };

export function reachesConfirmedHead(readable: ReadableHead | undefined, session: string, head: SceneHead) {
  return readable?.session === session && readable.projectId === head.projectId &&
    (readable.generation > head.generation || readable.generation === head.generation && readable.revision === head.revision);
}

export function matchesConfirmedHead(readable: ReadableHead | undefined, session: string, head: SceneHead) {
  return reachesConfirmedHead(readable, session, head) && readable?.generation === head.generation;
}

function unexpectedReplay(): never {
  throw new Error("Checking the selected history must not read replay data.");
}

const selectedPointOnly: ReplaySource = {
  plan: unexpectedReplay, versionId: unexpectedReplay, readCheckpoint: unexpectedReplay, readStep: unexpectedReplay,
};
const selectionSignal = new AbortController().signal;

export function matchesConfirmedHistory(history: SceneHistory, head: ProjectHead) {
  if (!history.isColdBacked || head.formatVersion !== 3) return false;
  const cursor = { version: head.cursor, id: head.headEditId ?? head.baseId, root: head.root, path: head.refs.cursorNode?.hash ?? null };
  try {
    history.prepareColdMove({ head: bindColdHistoryHead(head), from: cursor, to: cursor }, selectedPointOnly, selectionSignal);
    return true;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return false;
  }
}

export type SaveState = "saving" | "dirty" | "idle";
type Region = PortableRecipe["recipe"]["parts"][number];

export interface ConfirmedReadSnapshot {
  readonly projectId: string;
  readonly sessionEpoch: string;
  readonly head: ProjectHead;
  readonly cursor: number;
  readonly latestVersion: number;
  readonly marker: string;
  readonly entry?: Readonly<HistoryEntryMeta>;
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
