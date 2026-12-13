import { editError } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import { libraryStorage } from "../libraryStorage.ts";
import type { ProjectHead, ActiveWorkflowGuard } from "../projectPersistenceProtocol.ts";
import { matchesActiveHead } from "../project/confirmedHead.ts";

/** The stage validated the active guard and recorded its atomic row version, including for an archived run. */
export async function verifyPreviewHead(head: ProjectHead, expected: ActiveWorkflowGuard | null | undefined,
  stagedVersion: number | undefined, opId: string) {
  const storage = libraryStorage();
  const stamp = await storage.readWorkflowReadStamp(head.id);
  if (!matchesActiveHead(stamp?.head, head)) throw editError("stale_guards", "The saved project changed. Prepare a fresh preview.");
  if (expected === undefined || stamp?.runVersion === stagedVersion) return;
  // A free preview remains valid across a replacement that has also been archived.
  if (expected === null) {
    const { current, activeWorkflow } = await storage.guardedReceipt(head.id, opId);
    if (matchesActiveHead(current, head) && (!activeWorkflow || activeWorkflow.archived)) return;
  }
  throw editError("stale_guards", "The project or workflow changed. Read workflow.get and prepare a fresh preview.");
}
