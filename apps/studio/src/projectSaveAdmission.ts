import type { SceneHistory } from "../../../packages/core/src/index.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { afterStage } from "./projectPersistenceDraft.ts";
import { admitProjectEdit, attachOpenedScene, cachedHistory } from "./projectPersistenceAdmission.ts";
import type { ProjectHead } from "./projectPersistenceProtocol.ts";
import {
  confirmedProjectHistory, matchingProjectHistory, projectConflict, ProjectConflictError, recoverProjectWrite, requireGeneration, submitProjectWrite,
} from "./projectWriteSet.ts";
import { readProjectHead, type PreparedProjectSave, type ProjectSave } from "./storage.ts";

/** Own mutable metadata before the first await, including across a metadata-only rebase. */
export function captureSave(input: ProjectSave): ProjectSave {
  const head = structuredClone(input.head);
  attachOpenedScene(head, input.head);
  const summary = input.summary && structuredClone(Object.fromEntries(Object.entries(input.summary).filter(([, value]) => value !== undefined)));
  return { ...input, head, summary, inspection: structuredClone(input.inspection), agentOperation: structuredClone(input.agentOperation) };
}

async function loadAdmissionHistory(head: ProjectHead) {
  // A stale request needs only the winner token. Avoid materializing its entire replacement history.
  requireGeneration(await readProjectHead(head.id), head.generation);
  return confirmedProjectHistory(head);
}

export function admitSceneSave(input: ProjectSave) {
  const { head, patch, projectScene } = input;
  if (!patch && !input.summary && input.inspection === undefined) return;
  const history = projectScene ? matchingProjectHistory(head, projectScene) : cachedHistory(head);
  return history ? check(history) : loadAdmissionHistory(head).then(check);

  function check(history: SceneHistory) {
    if (patch && !sameWorkflowValue(patch.from, history.head)) throw projectConflict(head);
    // A FIFO patch may still carry its old draft frame after its parent was confirmed.
    const basePatch = patch && { ...patch, from: history.head };
    return admitProjectEdit(head, history, basePatch, { ...input.summary,
      title: input.moveTitle ?? (patch?.kind === "append" ? patch.edit.meta?.title?.after : undefined) ?? input.summary?.title,
      inspection: input.inspection });
  }
}

export function admissionFor(input: ProjectSave, accepted?: Awaited<ReturnType<typeof admitSceneSave>>) {
  return () => accepted ?? afterStage(admitSceneSave(input), decision => accepted = decision);
}

export async function submitAdmittedSave(write: PreparedProjectSave, verify?: () => void) {
  try {
    await write.admit();
  } catch (error) {
    if (!(error instanceof ProjectConflictError)) throw error;
    const receipt = await recoverProjectWrite(write);
    verify?.();
    return receipt ? { status: "replayed" as const, receipt } : { status: "conflict" as const, current: error.current };
  }
  verify?.();
  return submitProjectWrite(write, verify);
}
