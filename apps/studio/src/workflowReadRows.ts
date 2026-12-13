import type { ProjectHead } from "./projectPersistenceProtocol.ts";
import type { ConfirmedReadSnapshot } from "./project/confirmedRead.ts";
import { readWorkflowReadStamp } from "./libraryStorage.ts";
import { matchesActiveHead, matchesWorkflowHead } from "./project/confirmedHead.ts";
import { readWorkflowExecutionState } from "./workflowExecutionStorage.ts";

function activeRead({ project, run }: Awaited<ReturnType<typeof readWorkflowExecutionState>>) {
  return { status: "ready" as const, project, version: run?.run.runVersion, row: run?.archived ? undefined : run };
}

type Saved = ReturnType<typeof activeRead>;

/** Versions increase across replacement and archive. The head and indexed version are read in one transaction. */
export async function verifyPublishedRun(head: ProjectHead, version: number | undefined, verify: () => void, mismatch: () => Error) {
  const stamp = await readWorkflowReadStamp(head.id);
  verify();
  if (!stamp || stamp.runVersion !== version || !matchesActiveHead(stamp.head, head)) throw mismatch();
}

/** The board refresh and a cold tool read can share the single atomic head/run fetch.
 * Each caller still verifies its own publication, session and permission after the await. */
export class WorkflowReadRows {
  private latest?: Promise<Saved>;

  private load(projectId: string) {
    const loaded = readWorkflowExecutionState(projectId).then(activeRead);
    this.latest = loaded;
    void loaded.catch(() => { if (this.latest === loaded) this.latest = undefined; });
    return loaded;
  }

  private async refreshed(projectId: string, held: Promise<Saved>): Promise<Saved> {
    const saved = await held;
    const stamp = await readWorkflowReadStamp(projectId);
    // Another refresh may have installed a newer atomic read during either await.
    if (this.latest && this.latest !== held) return this.refreshed(projectId, this.latest);
    if (stamp && stamp.head.id === saved.project?.id && stamp.runVersion === saved.version) {
      if (matchesActiveHead(saved.project, stamp.head)) return saved;
      // A scene-only update can advance the head without changing any run bytes.
      this.latest = Promise.resolve({ ...saved, project: stamp.head });
      return this.latest;
    }
    return this.load(projectId);
  }

  async refresh(projectId: string) {
    const held = this.latest;
    return held ? this.refreshed(projectId, held) : this.load(projectId);
  }

  async matching(snapshot: ConfirmedReadSnapshot, changed: () => Error) {
    if (snapshot.runRead) return snapshot.runRead.row;
    const held = this.latest;
    let saved = await (held ?? this.load(snapshot.projectId));
    if (held && !matchesWorkflowHead(saved, snapshot.head)) saved = await this.refreshed(snapshot.projectId, held);
    if (!matchesWorkflowHead(saved, snapshot.head)) throw changed();
    return saved.row;
  }
}
