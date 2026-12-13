import { projectIdbTransaction } from "./projectIdb.ts";
import { projectSideKey, workflowGuardOf, type ActiveWorkflowState, type ProjectCommit, type ProjectSideCheck } from "./projectPersistenceProtocol.ts";

export const versionIndex = "byProjectVersion";
export const guardIndex = "byReplayGuard";

export function versionCursor(table: IDBObjectStore, id: string) {
  return table.index(versionIndex).openKeyCursor(IDBKeyRange.bound([id, -Infinity], [id, Infinity]));
}

function keyVersion(cursor: IDBCursor | null) {
  return (cursor?.key as [string, number] | undefined)?.[1];
}

class LegacyGuardNeeded extends Error {}

/** New rows expose the entire guard as key data. Older rows still have the monotonic version index. */
export function indexedRunGuard(table: IDBObjectStore, id: string, legacy?: ActiveWorkflowState) {
  const key = table.getKey(id);
  const version = versionCursor(table, id);
  const guard = table.indexNames.contains(guardIndex)
    ? table.index(guardIndex).openKeyCursor(IDBKeyRange.bound([id], [id, []])) : undefined;
  return { requests: [key, version, guard], value(): ActiveWorkflowState | undefined {
    if (key.result === undefined) return;
    if (guard?.result) {
      const [, runVersion, runId, archived] = guard.result.key as [string, number, string, number];
      return { runVersion, runId, archived: archived === 1 };
    }
    const liveVersion = keyVersion(version.result);
    if (liveVersion === undefined) throw new Error("Invalid stored workflow version.");
    if (legacy?.runVersion === liveVersion) return legacy;
    throw new LegacyGuardNeeded();
  } };
}

export function commitRunGuard(transaction: IDBTransaction, request: ProjectCommit, legacy?: ActiveWorkflowState) {
  if (request.expectedWorkflow === undefined) return { requests: [], value: () => undefined };
  return indexedRunGuard(transaction.objectStore("workflowRuns"), request.projectId, legacy);
}

/** Consult a legacy payload in a readonly worker transaction, then retry with its indexed version. */
export async function withIndexedRunGuard<T>(run: (legacy?: ActiveWorkflowState) => Promise<T>, load: () => Promise<ActiveWorkflowState | undefined>) {
  let legacy;
  for (;;) {
    try { return await run(legacy); }
    catch (error) {
      if (!(error instanceof LegacyGuardNeeded)) throw error;
      legacy = await load();
    }
  }
}

export function readLegacyRunGuard(id: string): Promise<ActiveWorkflowState | undefined> {
  return projectIdbTransaction("workflowRuns", "readonly", (work, done) => {
    const row = work.transaction.objectStore("workflowRuns").get(id);
    work.after([row], () => done(workflowGuardOf(row.result)));
  });
}

export function indexedSideVersions(transaction: IDBTransaction, checks: readonly ProjectSideCheck[]) {
  const rows = checks.map(check => {
    const table = transaction.objectStore(check.store);
    return { key: projectSideKey(check), presence: table.getKey(check.id),
      version: check.store === "workflowRuns" ? versionCursor(table, check.id) : undefined };
  });
  return { requests: rows.flatMap(row => [row.presence, row.version]), value() {
    const versions = new Map<string, number | null>();
    for (const row of rows) if (row.presence.result !== undefined) {
      versions.set(row.key, keyVersion(row.version?.result ?? null) ?? null);
    }
    return versions;
  } };
}
