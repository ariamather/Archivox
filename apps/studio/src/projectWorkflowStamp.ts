import { projectIdbTransaction, storedProjectHead } from "./projectIdb.ts";
import { receiptContext } from "./projectReplayGuard.ts";
import { projectReceiptId, type ProjectCommitContext, type ProjectHead } from "./projectPersistenceProtocol.ts";
import type { StoredWorkflowRun } from "./workflowRunState.ts";
import { versionIndex, guardIndex, indexedRunGuard, withIndexedRunGuard, readLegacyRunGuard, versionCursor } from "./projectIndexedRun.ts";

export function createWorkflowIndexes(runs: IDBObjectStore) {
  runs.createIndex(versionIndex, ["id", "run.runVersion"]);
  runs.createIndex(guardIndex, ["id", "run.runVersion", "run.runId", "archiveKey"]);
}

export function indexWorkflowRow(store: string, value: unknown) {
  if (store !== "workflowRuns") return value;
  const row = value as StoredWorkflowRun;
  return { ...row, archiveKey: Number(row.archived === true) };
}

/** archiveKey is an IndexedDB projection. Only return domain fields to readers. */
export function publicIdbRow<T>(store: string, row: T): T {
  if (store !== "workflowRuns" || !row) return row;
  const { archiveKey: _index, ...value } = row as T & { archiveKey?: number };
  return value as T;
}

export type WorkflowReadStamp = { head: ProjectHead; runVersion?: number };

export function readWorkflowReadStampIdb(id: string): Promise<WorkflowReadStamp | undefined> {
  return projectIdbTransaction(["projects", "workflowRuns"], "readonly", ({ transaction, after }, done) => {
    const project = transaction.objectStore("projects").get(id);
    const version = versionCursor(transaction.objectStore("workflowRuns"), id);
    after([project, version], () => {
      const head = storedProjectHead(project.result);
      if (!head || head.summary.archived) return done(undefined);
      const key = version.result?.key as [string, number] | undefined;
      done(key ? { head, runVersion: key[1] } : { head });
    });
  });
}

/** The head, receipt and live guard are checked in the same readonly transaction. */
export function readGuardedReceiptIdb(id: string, opId: string): Promise<ProjectCommitContext> {
  return withIndexedRunGuard(legacy => projectIdbTransaction(["projects", "workflowRuns", "projectCommitReceipts"], "readonly", (work, done) => {
    const project = work.transaction.objectStore("projects").get(id);
    const receipt = work.transaction.objectStore("projectCommitReceipts").get(projectReceiptId(id, opId));
    const guard = indexedRunGuard(work.transaction.objectStore("workflowRuns"), id, legacy);
    work.after([project, receipt, ...guard.requests], () => done(receiptContext(project.result, receipt.result, guard.value())));
  }), () => readLegacyRunGuard(id));
}
