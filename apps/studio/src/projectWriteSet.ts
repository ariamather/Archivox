import { type SceneHistory, type ScenePatch, type SceneOverlay } from "../../../packages/core/src/index.ts";
import { sameSceneHead } from "../../../packages/core/src/renderProtocol.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { bindColdHistoryHead, hydrateProjectRecordHistory, preparedHistoryDraft } from "./historyMove.ts";
import { type ProjectLiveScope, checkProjectLiveScope } from "./projectStore/scope.ts";
import type { ProjectLiveReader } from "./projectStore/session.ts";
import { getProjectStorageOperations } from "./projectStore/binding.ts";
import { matchesProjectRecordReply, type ProjectRecordSubmission } from "./projectStore/commit.ts";
import {
  projectHeadToken, sameProjectExpected, type Commit, type Expected, type ProjectCommitReceipt, type ProjectHead,
} from "./projectStore/records.ts";

export class ProjectConflictError extends Error {
  readonly code = "project_conflict";

  readonly current: Expected | null;
  constructor(current: Expected | null, message = "另一个窗口已更新该工程。请重新载入，或将未保存改动另存为副本。", cause?: unknown) {
    super(message, { cause });
    this.current = current;
  }
}

export class ProjectWriteSupersededError extends ProjectConflictError {}

export class ProjectWriteUnconfirmedError extends Error {
  readonly code = "result_unknown";

  readonly write: Commit;
  constructor(write: Commit, cause?: unknown) {
    super("工程提交结果尚未确认。", { cause });
    this.write = write;
  }
}

export class ProjectOperationReuseError extends Error {
  constructor() { super("该操作 ID 已用于不同的改动请求。"); }
}

export function projectConflict(row: ProjectHead | null | undefined, message?: string, cause?: unknown) {
  return new ProjectConflictError(row ? projectHeadToken(row) : null, message, cause);
}

export function sameProjectScene(a: ProjectHead, b: ProjectHead) {
  return a.id === b.id && a.lineage === b.lineage && a.baseRoot === b.baseRoot &&
    sameProjectExpected({ ...a, generation: b.generation }, b) && a.latestVersion === b.latestVersion &&
    a.checkpoint?.hash === b.checkpoint?.hash &&
    a.refs.baseMetadata.hash === b.refs.baseMetadata.hash &&
    a.refs.cursorNode?.hash === b.refs.cursorNode?.hash && a.refs.tip?.hash === b.refs.tip?.hash &&
    a.refs.parts?.hash === b.refs.parts?.hash && a.refs.workflow?.hash === b.refs.workflow?.hash;
}

export function matchesSavedHead(current: ProjectHead | null | undefined, head: ProjectHead): boolean {
  return current?.id === head.id && sameWorkflowValue(current, head);
}

/** A file adapter must still target the captured scene after the receipt CAS. */
export async function verifySavedHead(head: ProjectHead, scope: ProjectLiveScope) {
  const ops = await getProjectStorageOperations();
  const current = await ops.readHead(head.id, scope);
  if (!matchesSavedHead(current, head)) throw projectConflict(current);
}

export function requireGeneration(row: ProjectHead | null | undefined, generation?: number): ProjectHead {
  if (generation !== undefined && row?.generation !== generation) throw projectConflict(row);
  if (!row) throw new Error("此工程已无法打开。");
  return row;
}

export interface ConfirmedProjectScene {
  head: ProjectHead;
  history: SceneHistory;
}

export interface ProjectSceneBinding {
  projectScene?: ConfirmedProjectScene;
}

export interface ConfirmedSceneWrite {
  head: ProjectHead;
  patch: ScenePatch;
  receipt: ProjectCommitReceipt;
  /** The producer's original staged overlay on the caller's confirmed history. */
  overlay: SceneOverlay;
  rebase?: Readonly<{ before: ProjectHead; successor: ProjectLiveReader }>;
}

/** Publish the replay object produced by the S1 history worker. */
export function stageProjectPatch(overlay: SceneOverlay, patch: ScenePatch, history: SceneHistory) {
  const prepared = preparedHistoryDraft(patch, history);
  if (patch.kind !== "move" || !prepared) throw new Error("The move does not have an authenticated replay.");
  return overlay.stagePreparedMove(patch, prepared.overlay);
}

export function projectPatchPredecessor(head: ProjectHead, write: ConfirmedSceneWrite): ProjectHead | undefined {
  const { receipt, rebase } = write;
  if (!rebase) return sameProjectExpected(head, receipt.before) ? head : undefined;
  const { before, successor } = rebase;
  if (before.generation > head.generation && before.generation + 1 === write.head.generation &&
      sameProjectScene(head, before) && sameProjectExpected(before, receipt.before) &&
      successor.committedOpId === receipt.opId && matchesSavedHead(successor.head, write.head)) return before;
}

export function confirmProjectPatch(current: ConfirmedProjectScene, write: ConfirmedSceneWrite): boolean {
  const { history, head } = current;
  const { overlay, patch, receipt } = write;
  const before = projectPatchPredecessor(head, write);
  if (!before || head.id !== write.head.id || receipt.projectId !== head.id ||
      !sameProjectExpected(write.head, receipt.after) || !sameSceneHead(history.head, patch.from) ||
      !overlay.belongsTo(history) || overlay.nextPending !== patch) return false;
  if (before !== head) history.adoptColdHead(bindColdHistoryHead(before));
  overlay.confirm(patch, bindColdHistoryHead(write.head));
  return true;
}

export function matchingProjectHistory(head: ProjectHead, cached: ConfirmedProjectScene) {
  if (!matchesSavedHead(cached.head, head) || !sameSceneHead(cached.history.head, head)) throw projectConflict(head);
  return cached.history;
}

export async function confirmedProjectHistory(head: ProjectHead, cached: ConfirmedProjectScene | undefined,
  scope: ProjectLiveScope): Promise<SceneHistory> {
  checkProjectLiveScope(scope);
  if (cached) return matchingProjectHistory(head, cached);
  const ops = await getProjectStorageOperations();
  const reader = await ops.openReader(head, scope);
  try {
    const history = await hydrateProjectRecordHistory(reader, scope.signal);
    checkProjectLiveScope(scope);
    return history;
  } finally {
    await reader.release();
  }
}

export function requireProjectCommit(result: ProjectRecordSubmission, input: Commit, message?: string): ProjectCommitReceipt {
  if (result.status === "conflict") throw new ProjectConflictError(result.current, message);
  if (result.status === "opIdReused") throw new ProjectOperationReuseError();
  if (result.status === "invalid") throw new Error(result.message);
  if (result.status === "superseded") throw new ProjectWriteSupersededError(null, message);
  if (!("receipt" in result) || !matchesProjectRecordReply(input, result.receipt)) throw new ProjectWriteUnconfirmedError(input);
  return result.receipt;
}
