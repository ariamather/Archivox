import type { PreparedProjectLiveWrite } from "./prepareEdit.ts";
import {
  type ProjectLiveScope, checkProjectLiveScope, type StudioProjectReceiptScope, type StudioProjectWriteScope,
} from "./scope.ts";
import type { WithSuccessor, ProjectRecordSubmission } from "./commit.ts";
import { type Commit, type ProjectHead, sameProjectExpected, projectHeadToken } from "./records.ts";
import type { StudioProjectOperations } from "./operations.ts";
import { ProjectConflictError, requireProjectCommit, ProjectWriteUnconfirmedError } from "../projectWriteSet.ts";

type ReceiptRecovery = Pick<StudioProjectOperations, "recover">;

/** Every route submits once. Only an ambiguous acknowledgement consults the operation ledger. */
export async function submitOrRecover(write: PreparedProjectLiveWrite, scope: ProjectLiveScope,
  recover: (input: Commit) => Promise<WithSuccessor<ProjectRecordSubmission>>, retain = false) {
  try { checkProjectLiveScope(scope); }
  catch (error) {
    await write.cancel();
    throw error;
  }
  let result;
  try {
    result = await write.submit();
    if (!retain) checkProjectLiveScope(scope);
    if (result.status !== "unknown" && (!("receipt" in result) || result.receipt.digest === write.input.digest)) return result;
  } catch {
    // Delivery can fail after publication. Do not submit the operation again.
  }
  await result?.successor?.release().catch(() => {});
  return recover(write.input);
}

export async function replayWrite(input: Commit, scope: StudioProjectReceiptScope,
  receipts: ReceiptRecovery, retain?: ProjectLiveScope): Promise<WithSuccessor<ProjectRecordSubmission>> {
  const result = await receipts.recover(input, scope, retain);
  try {
    checkProjectLiveScope(scope);
    return result.status === "confirmed" ? { ...result, status: "replayed" } : result;
  } catch (error) {
    await result.successor?.release().catch(() => {});
    throw error;
  }
}

export function submitWorkflowLiveEdit(write: PreparedProjectLiveWrite, scope: StudioProjectReceiptScope, receipts: ReceiptRecovery) {
  return submitOrRecover(write, scope, input => replayWrite(input, scope, receipts));
}

export type ProjectStorageWriteScope = StudioProjectWriteScope & Readonly<{
  recoveryScope?(input: Commit): StudioProjectReceiptScope | Promise<StudioProjectReceiptScope>;
}>;

export class ProjectStorageWriteUnconfirmedError extends Error {
  readonly code = "result_unknown";

  readonly input: Commit;
  constructor(input: Commit, cause?: unknown) {
    super("工程提交结果尚未确认。", { cause });
    this.input = input;
  }
}

export function requireStorageWriteHead(head: ProjectHead, scope: ProjectStorageWriteScope) {
  scope.signal.throwIfAborted();
  const { facts } = scope;
  if (facts.projectId !== head.id || !sameProjectExpected(facts.expected, projectHeadToken(head)) ||
      facts.refsDigest !== head.refsDigest) throw new ProjectConflictError(projectHeadToken(head));
}

export async function submitStorageWrite(ops: ReceiptRecovery, write: PreparedProjectLiveWrite, scope: ProjectStorageWriteScope) {
  const { input } = write;
  try {
    const result = await submitOrRecover(write, scope, async input => {
      const receiptScope = await scope.recoveryScope?.(input);
      return receiptScope ? replayWrite(input, receiptScope, ops) : { status: "unknown" };
    });
    if (result.status === "uncommitted") throw new Error("工程提交未完成。");
    return requireProjectCommit(result, input);
  } catch (error) {
    if (error instanceof ProjectWriteUnconfirmedError) throw new ProjectStorageWriteUnconfirmedError(input, error);
    throw error;
  }
}
