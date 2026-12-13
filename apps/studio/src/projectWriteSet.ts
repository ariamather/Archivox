import { matchesActiveHead, sameProjectScene } from "./project/confirmedHead.ts";
export { sameProjectScene } from "./project/confirmedHead.ts";
export { preparedDigest } from "./projectReplayGuard.ts";
import { bindPreparedGuards, preparedDigest, projectReceiptResult } from "./projectReplayGuard.ts";
import { preparePersistenceBytes, recoveryFields } from "./projectPersistenceWorker.ts";
import type { ProjectDomainWrite } from "./projectPersistenceRows.ts";
import { tracePersistence } from "./project/sessionPerformance.ts";
import { SceneOverlay, exportPatchEdit, type SceneEditSnapshot, type SceneHistory, type ScenePatch } from "../../../packages/core/src/index.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { libraryStorage } from "./libraryStorage.ts";
import {
  encodeProjectCommit, projectMutationFromPatch, projectHeadToken,
  replayProjectHistory, type ProjectCommitInput, type ProjectCommitReceipt, type ProjectCommitResult, type ProjectHead,
  type ProjectPayload, type ProjectRefs, type ProjectSummaryFields,
} from "./projectPersistenceProtocol.ts";

type Winner = Extract<ProjectCommitResult, { status: "conflict" }>["current"];

export class ProjectConflictError extends Error {
  readonly code = "project_conflict";

  constructor(readonly current: Winner, message = "另一个窗口已更新该工程。请重新载入，或将未保存改动另存为副本。") {
    super(message);
  }
}

export function projectConflict(row: ProjectHead | undefined, message?: string) {
  return new ProjectConflictError(row ? projectHeadToken(row) : null, message);
}

/** A file adapter must still target the captured scene after the receipt CAS. */
export async function verifySavedHead(head: ProjectHead) {
  const current = await libraryStorage().projectHead(head.id);
  if (!matchesActiveHead(current, head)) throw projectConflict(current);
}

export function requireGeneration(row: ProjectHead | undefined, generation?: number): ProjectHead {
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
}

export function projectHeadAfterWrite(head: ProjectHead, receipt: ProjectCommitReceipt, options: {
  updated: number;
  patch?: ScenePatch;
  summary?: Partial<Omit<ProjectSummaryFields, "updated">>;
  refs?: Partial<ProjectRefs>;
  moveTitle?: string;
}): ProjectHead {
  const { patch, updated, summary, moveTitle, refs } = options;
  if (!receipt.before || !receipt.after || receipt.projectId !== head.id ||
      receipt.before.generation !== head.generation || !sameProjectScene(receipt.before, head)) throw projectConflict(head);
  if (receipt.before.generation === receipt.after.generation) return head;
  const title = patch?.kind === "move" ? moveTitle ?? head.summary.title :
    patch?.edit.meta?.title?.after ?? summary?.title ?? head.summary.title;
  return { ...head, ...refs, ...receipt.after, summary: { ...head.summary, ...summary, title, updated },
    cursor: patch?.to.cursor ?? head.cursor, blockRevision: patch?.to.blockRevision ?? head.blockRevision,
    latestEditId: patch?.kind === "append" ? receipt.after.headEditId : head.latestEditId };
}

export function stageProjectPatch(overlay: SceneOverlay, patch: ScenePatch) {
  const edit = exportPatchEdit(patch);
  return edit ? overlay.stageEdit({
    ...edit, blocks: edit.blocks.map(({ entity, ...block }) => entity === undefined ? block : { ...block, entity: Uint8Array.from(entity) }),
  }) : overlay.stageMove(patch.to.cursor);
}

/** Applies a matching committed domain patch to the caller's confirmed history without reloading the base. */
export function confirmProjectPatch(current: ConfirmedProjectScene, write: ConfirmedSceneWrite): boolean {
  const { history, head } = current;
  if (head.id !== write.head.id || !write.receipt.before || head.generation !== write.receipt.before.generation ||
      !sameProjectScene(head, write.receipt.before) || !sameWorkflowValue(history.head, write.patch.from)) return false;
  const overlay = new SceneOverlay(history);
  const staged = stageProjectPatch(overlay, write.patch);
  if (!staged || !sameWorkflowValue(staged, write.patch)) return false;
  overlay.confirm(staged);
  return true;
}

export function matchingProjectHistory(head: ProjectHead, cached: ConfirmedProjectScene) {
  const { history } = cached;
  if (head.id !== cached.head.id || !sameProjectScene(head, cached.head) ||
      history.revision !== head.revision || history.version !== head.cursor || history.blockRevision !== head.blockRevision) throw projectConflict(head);
  return history;
}

export async function confirmedProjectHistory(head: ProjectHead, cached?: ConfirmedProjectScene): Promise<SceneHistory> {
  if (cached) return matchingProjectHistory(head, cached);
  const rows = await libraryStorage().projectHistory({ projectHistory: head.id });
  if (!rows || rows.head.generation !== head.generation || !sameProjectScene(rows.head, head)) throw projectConflict(rows?.head);
  return replayProjectHistory(rows);
}

export async function readProjectPayload<K extends ProjectPayload["kind"]>(id: string, kind: K, head?: ProjectHead) {
  const storage = libraryStorage();
  const payload = await storage.projectPayload(id);
  if (!payload || payload.kind !== kind) {
    if (head) {
      const winner = await storage.projectHead(head.id);
      if (!winner || winner.generation !== head.generation || !sameProjectScene(winner, head)) throw projectConflict(winner);
    }
    throw new Error(`工程附件记录损坏：${id}`);
  }
  return payload as Extract<ProjectPayload, { kind: K }>;
}

export interface PreparedProjectWrite {
  readonly projectId: string;
  readonly opId: string;
  readonly encoded: string;
  readonly guarded?: boolean;
}

export class ProjectWriteUnconfirmedError extends Error {
  readonly code = "result_unknown";

  constructor(readonly write: PreparedProjectWrite, cause: unknown) {
    super(cause instanceof Error && cause.message ? `工程提交结果尚未确认。${cause.message}` : "工程提交结果尚未确认。", { cause });
  }
}

class ProjectOperationReuseError extends Error {
  constructor() { super("该操作 ID 已用于不同的改动请求。"); }
}

export function prepareProjectWrite(request: Omit<ProjectCommitInput, "formatVersion">): PreparedProjectWrite {
  return bindPreparedGuards({ projectId: request.projectId, opId: request.opId, encoded: encodeProjectCommit({ formatVersion: 2, ...request }),
    ...(request.expectedWorkflow !== undefined && { guarded: true }) }, request);
}

export async function prepareProjectWriteAsync(request: Omit<ProjectCommitInput, "formatVersion">, rows?: ProjectDomainWrite[]): Promise<PreparedProjectWrite> {
  const start = performance.now();
  const bytes = await preparePersistenceBytes({ formatVersion: 2, ...request }, rows);
  tracePersistence("prepare", request, start, bytes.encoded.length);
  return Object.assign(bytes, { projectId: request.projectId, opId: request.opId, guarded: request.expectedWorkflow !== undefined });
}

export async function recoverProjectWrite(prepared: PreparedProjectWrite | Promise<PreparedProjectWrite>): Promise<ProjectCommitReceipt | undefined> {
  const write = await prepared;
  const { guards, digest } = await recoveryFields(write);
  const storage = libraryStorage();
  const context = guards ? await storage.guardedReceipt(write.projectId, write.opId)
    : { current: null, receipt: await storage.projectCommitReceipt(write.projectId, write.opId) };
  if (!context.receipt) return;
  const result = projectReceiptResult(guards, digest ?? await preparedDigest(write), context);
  if (result?.status === "opIdReused") throw new ProjectOperationReuseError();
  return result?.status === "replayed" ? result.receipt : undefined;
}

/** After an unknown response, consult the durable receipt and use the original bytes on any resend. */
export async function submitProjectWrite(write: PreparedProjectWrite, verifyRetry?: () => void): Promise<ProjectCommitResult> {
  const storage = libraryStorage();
  const send = async () => {
    const start = performance.now();
    const result = await storage.commitProject(write.encoded);
    tracePersistence("receipt", write, start, write.encoded.length);
    return result;
  };
  try {
    return await send();
  } catch {
    try {
      // A guarded retry revalidates the original bytes in the write transaction.
      const receipt = write.guarded ? undefined : await recoverProjectWrite(write);
      if (receipt) return { status: "replayed", receipt };
    } catch (error) {
      if (error instanceof ProjectOperationReuseError) return { status: "opIdReused" };
      throw new ProjectWriteUnconfirmedError(write, error);
    }
    try {
      verifyRetry?.();
    } catch (error) {
      throw new ProjectWriteUnconfirmedError(write, error);
    }
    try {
      return await send();
    } catch (secondError) {
      try {
        const receipt = await recoverProjectWrite(write);
        if (receipt) return { status: "replayed", receipt };
      } catch (error) {
        if (error instanceof ProjectOperationReuseError) return { status: "opIdReused" };
        throw new ProjectWriteUnconfirmedError(write, error);
      }
      throw new ProjectWriteUnconfirmedError(write, secondError);
    }
  }
}

export function requireProjectCommit(result: ProjectCommitResult, message?: string) {
  if (result.status === "conflict") throw new ProjectConflictError(result.current, message);
  if (result.status === "opIdReused") throw new ProjectOperationReuseError();
  if (result.status === "invalid") throw new Error(result.message);
  return result.receipt;
}

export function patchMutation(
  head: ProjectHead, patch: ScenePatch, options: Parameters<typeof projectMutationFromPatch>[2],
) {
  return projectMutationFromPatch(head, patch, patch.kind === "move" ? { updated: options.updated } : {
    ...options, nodeId: options.nodeId ?? crypto.randomUUID(),
    branchId: patch.from.cursor < patch.from.latestVersion ? options.branchId ?? crypto.randomUUID() : undefined,
  }, immutableEditForWrite);
}

// ScenePatch freezes its serialized delta. The write path only reads it during
// encoding or structured clone. General protocol callers still receive an owned copy.
function immutableEditForWrite(patch: Extract<ScenePatch, { kind: "append" }>) {
  return patch.edit as SceneEditSnapshot;
}
