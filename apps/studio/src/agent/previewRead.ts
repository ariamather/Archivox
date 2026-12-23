import { editError } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import type { ActiveWorkflowGuard } from "../projectPersistenceProtocol.ts";
import { sameProjectGuard, type ProjectHead } from "../projectStore/records.ts";
import type { ProjectLiveScope } from "../projectStore/scope.ts";
import { getProjectStorageOperations } from "../projectStore/binding.ts";
import { matchesActiveHead } from "../project/confirmedHead.ts";

/** Verify the selected head and the exact run identity or inactive slot captured at staging. */
export async function verifyPreviewHead(head: ProjectHead, expected: ActiveWorkflowGuard | null | undefined,
  scope: ProjectLiveScope) {
  const storage = await getProjectStorageOperations();
  const facts = expected !== undefined ? await storage.readFacts(head.id, scope) : { head: await storage.readHead(head.id, scope), activeWorkflow: null };
  if (!matchesActiveHead(facts.head, head)) throw editError("stale_guards", "The saved project changed. Prepare a fresh preview.");
  const guard = facts.activeWorkflow?.archived ? null : facts.activeWorkflow;
  if (expected !== undefined && !sameProjectGuard(expected, guard)) {
    throw editError("stale_guards", "The project or workflow changed. Read workflow.get and prepare a fresh preview.");
  }
}
