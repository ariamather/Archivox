import { confirmedMarkers } from "./confirmedHistory.ts";
import { projectSceneCapacity, selectedLineageUsage } from "./capacity.ts";
import { matchesWorkflowHead } from "./confirmedHead.ts";
import { workflowStamp } from "../workflowPublishedCandidate.ts";
import type { SceneHistory, ScenePageRoot, ScenePatch } from "../../../../packages/core/src/index.ts";
import { confirmedPageScene, confirmedPatchScene } from "../projectSceneProjection.ts";
import type { ProjectHead } from "../projectPersistenceProtocol.ts";
import type { ProjectRecord } from "../storage.ts";
import type { ConfirmedReadLease, ConfirmedReadSnapshot, SaveState } from "./confirmedRead.ts";
import type { ExecutionRow } from "../workflowExecutionStorage.ts";
import type { WorkflowRunRead } from "../workflow/workflowBoardState.ts";

type Programs = ProjectRecord["programState"];

function freezeData<T>(value: T): T {
  // Object.isFrozen also returns true for primitives.
  if (!Object.isFrozen(value)) {
    Object.values(value as object).forEach(freezeData);
    Object.freeze(value);
  }
  return value;
}

function recipeRegions(history: SceneHistory, records: Programs): ConfirmedReadSnapshot["regions"] {
  if (records?.length) {
    for (let i = history.version; i > 0; i--) {
      const marker = history.entryMeta(i)?.marker;
      if (marker?.startsWith("program-")) return structuredClone([...records].reverse().find(record => record.marker === marker)?.recipe.parts ?? []);
    }
  }
  return [];
}

function confirmedValue<T>(previous: T | undefined, changed: boolean, read: () => T): T {
  if (previous !== undefined && !changed) return previous;
  return freezeData(read());
}

function sceneSnapshot(sessionEpoch: string, head: ProjectHead, history: SceneHistory, records: Programs,
  previous?: ConfirmedReadSnapshot, patch?: ScenePatch): ConfirmedReadSnapshot {
  const { id: projectId, cursor, revision: historyRevision, blockRevision, generation } = head;
  const token = { projectId, cursor, blockRevision, confirmedRevision: historyRevision, confirmedGeneration: generation, draftRevision: historyRevision };
  const pageScene = previous ? confirmedPatchScene(previous.pageScene, patch, token) : confirmedPageScene(history, token);
  const marker = history.entryMeta(cursor)?.marker ?? `checkpoint:${historyRevision}:${cursor}`;
  const regionsChanged = previous?.head.programStateId !== head.programStateId || patch?.kind === "move" || marker.startsWith("program-");
  const pinnedHead = freezeData({ ...structuredClone(head), storageRevision: generation });
  return Object.freeze({ sessionEpoch, projectId, head: pinnedHead, cursor, latestVersion: history.latestVersion, marker,
    markers: confirmedMarkers(history, previous?.markers, patch), selectedUsage: selectedLineageUsage(history),
    capacity: projectSceneCapacity(history, undefined, head.summary).report, historyRevision, blockRevision, size: pinnedHead.summary.size, pageScene, pageRoot: pageScene.pageRoot,
    parts: confirmedValue(previous?.parts, Boolean(patch?.parts.length), () => history.parts()),
    workflowState: confirmedValue(previous?.workflowState, Boolean(patch?.workflow), () => history.workflowState()),
    regions: confirmedValue(previous?.regions, regionsChanged, () => recipeRegions(history, records)), saveState: "idle" });
}

function sameWorkflowPublication(previous: ConfirmedReadSnapshot, row?: ExecutionRow) {
  return Boolean(previous.runRead) && previous.workflow?.runId === row?.run.runId && previous.workflow?.runVersion === row?.run.runVersion;
}

/** Only the session writer feeds accept(). React promotes its exact accepted model on layout commit. */
export class ConfirmedReadPublication {
  #accepted: ConfirmedReadSnapshot;
  #published: ConfirmedReadSnapshot;
  #epoch = 0;
  readonly #retired = new WeakSet<ScenePageRoot>();
  readonly #current: () => boolean;
  readonly #saveState: () => SaveState;

  constructor(session: string, head: ProjectHead, history: SceneHistory, records: Programs, current: () => boolean, saveState: () => SaveState) {
    this.#accepted = this.#published = sceneSnapshot(session, head, history, records);
    this.#current = current;
    this.#saveState = saveState;
  }

  load(head: ProjectHead, history: SceneHistory, records: Programs, sameScene = false) {
    this.#accepted = sceneSnapshot(this.#accepted.sessionEpoch, head, history, records, sameScene ? this.#accepted : undefined);
    return this;
  }

  accept(head: ProjectHead, history: SceneHistory, records: Programs, patch?: ScenePatch) {
    this.#accepted = sceneSnapshot(this.#accepted.sessionEpoch, head, history, records, this.#accepted, patch);
  }

  /** The session validates the exact rendered project object and its queue/head before promotion. */
  present(ready: boolean, workflow?: WorkflowRunRead) {
    if (ready) this.#published = this.#accepted;
    this.publishWorkflow(workflow);
    if (ready) return this.#published;
  }

  publishWorkflow(read: WorkflowRunRead | undefined) {
    if (read?.status !== "ready") return;
    const previous = this.#published;
    const row = read.row;
    if (!matchesWorkflowHead(read, previous.head)) return;
    if (sameWorkflowPublication(previous, row)) return;
    const workflow = row && Object.freeze(workflowStamp(row, previous));
    this.#published = Object.freeze({ ...previous, workflow, runRead: { row } });
    if (this.#accepted === previous) this.#accepted = this.#published;
  }

  revoke() {
    this.#epoch++;
    this.#retired.add(this.#published.pageRoot);
    this.#retired.add(this.#accepted.pageRoot);
  }

  acquireConfirmedRead(): ConfirmedReadLease {
    const epoch = this.#epoch;
    const root = this.#published.pageRoot;
    const isCurrentSession = () => epoch === this.#epoch && !this.#retired.has(root) && this.#current();
    if (!isCurrentSession()) throw new Error("工程已切换，请重新读取。");
    const saveState = this.#saveState();
    const snapshot = saveState === this.#published.saveState ? this.#published : Object.freeze({ ...this.#published, saveState });
    return { snapshot, isCurrentSession };
  }
}
