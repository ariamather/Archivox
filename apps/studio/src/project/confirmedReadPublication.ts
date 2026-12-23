import { projectSceneCapacity } from "./capacity.ts";
import { confirmedRecipeRegions, type ConfirmedLiveSelection } from "../projectStore/session.ts";
import { matchesWorkflowHead } from "./confirmedHead.ts";
import { matchesConfirmedHistory } from "./confirmedRead.ts";
import { workflowStamp } from "../workflowPublishedCandidate.ts";
import { coldMovePageKeys, type SceneHistory, type ScenePageRoot, type ScenePatch } from "../../../../packages/core/src/index.ts";
import { sceneHistoryAccess } from "../../../../packages/core/src/sceneOverlay.ts";
import { sameSceneHead } from "../../../../packages/core/src/renderProtocol.ts";
import { confirmedPageScene, confirmedPatchScene, pageSceneFromRoot } from "../projectSceneProjection.ts";
import type { ProjectHead } from "../projectStore/records.ts";
import { sameProjectScene } from "../projectWriteSet.ts";
import type { ConfirmedReadLease, ConfirmedReadSnapshot, SaveState } from "./confirmedRead.ts";
import type { ExecutionRow } from "../workflowExecutionStorage.ts";
import type { WorkflowRunRead } from "../workflow/workflowBoardState.ts";

function freezeData<T>(value: T): T {
  // Object.isFrozen also returns true for primitives.
  if (!Object.isFrozen(value)) {
    Object.values(value as object).forEach(freezeData);
    Object.freeze(value);
  }
  return value;
}

function confirmedValue<T>(previous: T | undefined, changed: boolean, read: () => T): T {
  if (previous !== undefined && !changed) return previous;
  return freezeData(read());
}

function recipeRegions(head: ProjectHead, entry: ConfirmedReadSnapshot["entry"], selection?: ConfirmedLiveSelection,
  previous?: ConfirmedReadSnapshot, patch?: ScenePatch) {
  const verified = selection && confirmedRecipeRegions(selection, head, patch?.kind === "move" ? previous?.head : undefined);
  if (previous && patch?.kind !== "move" && !(patch?.kind === "append" && entry?.marker?.startsWith("program-")) &&
      previous.head.refs.attachments?.hash === head.refs.attachments?.hash) return previous.regions;
  if (verified) return freezeData(verified);
  throw new RangeError("工程配方需要与已确认的历史位置一起读取。");
}

function sceneSnapshot(sessionEpoch: string, head: ProjectHead, history: SceneHistory, selection?: ConfirmedLiveSelection,
  previous?: ConfirmedReadSnapshot, patch?: ScenePatch): ConfirmedReadSnapshot {
  if (!matchesConfirmedHistory(history, head)) throw new RangeError("工程历史已改变，请重新读取。");
  if (previous) verifyTransition(previous.head, head, patch);
  const { id: projectId, cursor, revision: historyRevision, blockRevision, generation } = head;
  const token = { projectId, cursor, blockRevision, confirmedRevision: historyRevision, confirmedGeneration: generation, draftRevision: historyRevision };
  const entry = history[sceneHistoryAccess]().point().metadata.entry;
  const marker = entry?.marker ?? `checkpoint:${historyRevision}:${cursor}`;
  const regions = recipeRegions(head, entry, selection, previous, patch);
  const changedPages = patch && coldMovePageKeys(patch);
  const pageScene = !previous ? confirmedPageScene(history, token) : changedPages
    ? pageSceneFromRoot(history.capture(token), previous.pageScene, changedPages)
    : confirmedPatchScene(previous.pageScene, patch, token, history);
  const pinnedHead = freezeData(structuredClone(head));
  return Object.freeze({ sessionEpoch, projectId, head: pinnedHead, cursor, latestVersion: head.latestVersion, marker, entry,
    capacity: projectSceneCapacity(history, undefined, head.summary).report, historyRevision, blockRevision, size: pinnedHead.summary.size, pageScene, pageRoot: pageScene.pageRoot,
    parts: confirmedValue(previous?.parts, previous?.head.refs.parts?.hash !== head.refs.parts?.hash, () => history.parts()),
    workflowState: confirmedValue(previous?.workflowState, previous?.head.refs.workflow?.hash !== head.refs.workflow?.hash, () => history.workflowState()),
    regions, saveState: "idle" });
}

function verifyTransition(before: ProjectHead, after: ProjectHead, patch?: ScenePatch) {
  const matches = patch ? before.id === after.id && before.baseId === after.baseId && before.lineage === after.lineage &&
    after.generation > before.generation && sameSceneHead(before, patch.from) && sameSceneHead(after, patch.to)
    : after.generation >= before.generation && sameProjectScene(before, after);
  if (!matches) throw new RangeError("工程发布与已确认的改动不匹配。");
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

  constructor(session: string, head: ProjectHead, history: SceneHistory, selection: ConfirmedLiveSelection, current: () => boolean, saveState: () => SaveState) {
    this.#accepted = this.#published = sceneSnapshot(session, head, history, selection);
    this.#current = current;
    this.#saveState = saveState;
  }

  load(head: ProjectHead, history: SceneHistory, selection: ConfirmedLiveSelection, sameScene = false) {
    this.#accepted = sceneSnapshot(this.#accepted.sessionEpoch, head, history, selection, sameScene ? this.#accepted : undefined);
    return this;
  }

  accept(head: ProjectHead, history: SceneHistory, patch?: ScenePatch, selection?: ConfirmedLiveSelection) {
    this.#accepted = sceneSnapshot(this.#accepted.sessionEpoch, head, history, selection, this.#accepted, patch);
  }

  /** The session validates the exact rendered project object and its queue/head before promotion. */
  present(ready: boolean, workflow?: WorkflowRunRead) {
    const scene = ready ? this.#accepted : this.#published;
    if (!this.#current() || this.#retired.has(scene.pageRoot)) return;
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
    this.#published = Object.freeze({ ...previous, workflow, runRead: Object.freeze({ row }) });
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
