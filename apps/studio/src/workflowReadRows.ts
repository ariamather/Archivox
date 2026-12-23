import { libraryStorage, readWorkflowReadStamp } from "./libraryStorage.ts";
import type { ProjectLiveWorkflowState } from "./projectStore/session.ts";
import { type ProjectLiveScope, checkProjectLiveScope } from "./projectStore/scope.ts";
import { sameProjectExpected, type ProjectHead } from "./projectStore/records.ts";
import type { ExecutionRow } from "./workflowExecutionStorage.ts";

type PublishedRead = { projectId: string; head: ProjectHead; runRead?: { row?: ExecutionRow } };

function activeRead({ project, run }: ProjectLiveWorkflowState) {
  const row: ExecutionRow | undefined = run?.archived ? undefined : run;
  return { status: "ready" as const, project, version: run?.run.runVersion, row };
}

type Saved = ReturnType<typeof activeRead>;
type PendingRead = { projectId: string; signal: AbortSignal; result: Promise<Saved> };

function matchesActiveHead(project: ProjectHead | undefined, head: ProjectHead) {
  return project?.id === head.id && !project.summary.archived && !head.summary.archived &&
    sameProjectExpected(project, head) && project.refsDigest === head.refsDigest &&
    project.lineage === head.lineage && project.latestVersion === head.latestVersion;
}

function matchesWorkflowHead({ project, row }: Saved, head: ProjectHead) {
  return matchesActiveHead(project, head) && (!row || row.run.projectId === head.id && (row.execution?.generation ?? 0) <= head.generation);
}

/** Versions increase across replacement and archive. The head and indexed version are read in one transaction. */
export async function verifyPublishedRun(head: ProjectHead, version: number | undefined, scope: ProjectLiveScope, mismatch: () => Error) {
  const stamp = await readWorkflowReadStamp(head.id, scope);
  scope.signal.throwIfAborted();
  if (!stamp || stamp.runVersion !== version || !matchesActiveHead(stamp.head, head)) throw mismatch();
}

/** The board refresh and a cold tool read share the atomic head/run fetch for their project.
 * Each caller verifies its own publication, session and permission. */
export class WorkflowReadRows {
  private latest?: PendingRead;

  private load(projectId: string, scope: ProjectLiveScope) {
    const result = libraryStorage().workflowProjectState(projectId, scope).then(activeRead);
    const read = { projectId, signal: scope.signal, result };
    this.latest = read;
    void result.catch(() => { if (this.latest === read) this.latest = undefined; });
    return result;
  }

  private async refreshed({ projectId, signal, result }: PendingRead, scope: ProjectLiveScope): Promise<Saved> {
    let saved: Saved;
    try { saved = await result; }
    catch (error) {
      checkProjectLiveScope(scope);
      if (!signal.aborted) throw error;
      return this.load(projectId, scope);
    }
    const stamp = await readWorkflowReadStamp(projectId, scope);
    scope.signal.throwIfAborted();
    const latest = this.latest;
    // Another refresh may have installed a newer read during either await.
    if (latest?.projectId === projectId && latest.result !== result) return this.refreshed(latest, scope);
    if (stamp && stamp.head.id === saved.project?.id && stamp.runVersion === saved.version) {
      if (matchesActiveHead(saved.project, stamp.head)) return saved;
      // Scene-only writes can advance the head while leaving the workflow row alone.
      const updated = { ...saved, project: stamp.head };
      this.latest = { projectId, signal: scope.signal, result: Promise.resolve(updated) };
      return updated;
    }
    return this.load(projectId, scope);
  }

  async refresh(projectId: string, scope: ProjectLiveScope) {
    checkProjectLiveScope(scope);
    const held = this.latest;
    return held?.projectId === projectId ? this.refreshed(held, scope) : this.load(projectId, scope);
  }

  async matching(snapshot: PublishedRead, scope: ProjectLiveScope, changed: () => Error) {
    checkProjectLiveScope(scope);
    if (snapshot.runRead) return snapshot.runRead.row;
    const saved = await this.refresh(snapshot.projectId, scope);
    checkProjectLiveScope(scope);
    if (!matchesWorkflowHead(saved, snapshot.head)) throw changed();
    return saved.row;
  }
}
