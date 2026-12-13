import { cursorEntry, cursorTarget, moveAcross, moveAlongPath, type CursorEntry, type CursorTarget } from "./projectCursorNavigation.ts";
import { projectIdbTransaction, storedProjectHead } from "./projectIdb.ts";
import { equalJson, projectHeadToken, type ProjectCommit, type ProjectCommitResult, type ProjectEdit, type ProjectHead } from "./projectPersistenceProtocol.ts";

type Lineage = { baseId: string; tip: string | null; entries: CursorEntry[] };
let opened: Lineage | undefined;

/** Retain only navigation metadata from the selected immutable path already validated on open. */
export function rememberCursorPath(head: ProjectHead, path: ProjectEdit[]) {
  opened = { baseId: head.baseId, tip: head.latestEditId, entries: path.map(cursorEntry) };
}

export function rememberCommittedAppend(request: ProjectCommit, result: ProjectCommitResult) {
  const mutation = request.mutation;
  if (result.status !== "committed" || !opened || mutation.kind !== "append") return;
  const edit = mutation.edit;
  if (opened.baseId !== edit.baseId || (opened.entries[edit.position - 2]?.nodeId ?? null) !== edit.parent) return;
  opened.entries.length = edit.position - 1;
  opened.entries.push(cursorEntry(edit));
  opened.tip = edit.nodeId;
}

type ReadCursor = (head: ProjectHead, target: CursorTarget) => Promise<ProjectHead>;

function fromOpenedPath(head: ProjectHead, target: CursorTarget, readCold: ReadCursor) {
  const path = opened;
  if (path?.baseId === head.baseId && path.tip === head.latestEditId &&
      (path.entries[head.cursor - 1]?.nodeId ?? null) === head.headEditId &&
      Math.abs((target.position ?? path.entries.length) - head.cursor) <= 64) {
    return moveAlongPath(head, path.entries, target);
  }
  return readCold(head, target);
}

/** No transaction is held across the worker call. The live head and receipt still win at commit. */
export async function prepareCursorMove(request: ProjectCommit, readCold: ReadCursor) {
  const target = cursorTarget(request.mutation);
  if (!target) return;
  const head = await projectIdbTransaction<ProjectHead | undefined>("projects", "readonly", (work, done) => {
    const row = work.transaction.objectStore("projects").get(request.projectId);
    work.after([row], () => done(storedProjectHead(row.result)));
  });
  try {
    if (!head || !equalJson(projectHeadToken(head), request.expected)) throw new Error("Project cursor changed during preparation.");
    const moved = await fromOpenedPath(head, target, readCold);
    return (live: ProjectHead) => {
      if (!equalJson(head, live)) throw new Error("Project cursor changed during preparation.");
      return moved;
    };
  } catch (error) {
    // Replay, opId reuse and conflicts are resolved before the planner asks for a movement.
    return () => { throw error; };
  }
}

/** The worker keeps only navigation facts for one selected lineage. Cold reads release
 * their readonly transaction between batches so a long legacy redo cannot monopolize the store. */
type ColdLineage = { baseId: string; tip: string | null; entries: Map<number, CursorEntry> };
let cold: ColdLineage | undefined;

function coldLineage(head: ProjectHead) {
  if (cold?.baseId !== head.baseId || cold.tip !== head.latestEditId) {
    cold = { baseId: head.baseId, tip: head.latestEditId, entries: new Map() };
  }
  return cold;
}

type ParentLink = { id: string; position?: number };

function readParents(baseId: string, start: ParentLink, lowest: number) {
  return projectIdbTransaction<CursorEntry[]>("projectEdits", "readonly", (work, done) => {
    const edits = work.transaction.objectStore("projectEdits");
    const batch: CursorEntry[] = [];
    function visit(id: string, position?: number) {
      const row: IDBRequest<ProjectEdit> = edits.get(id);
      work.after([row], () => {
        const edit = row.result;
        if (!edit || edit.baseId !== baseId || edit.nodeId !== id || !Number.isSafeInteger(edit.position) ||
            edit.position < lowest || position !== undefined && edit.position !== position ||
            (edit.position === 1) !== (edit.parent === null)) throw new Error("Invalid stored edit path.");
        batch.push(cursorEntry(edit));
        if (batch.length === 32 || edit.position === lowest) done(batch);
        else visit(edit.parent!, edit.position - 1);
      });
    }
    visit(start.id, start.position);
  });
}

export async function readColdCursorMove(head: ProjectHead, target: CursorTarget): Promise<ProjectHead> {
  const forward = target.position === undefined || target.position > head.cursor;
  if (target.position === head.cursor || target.position === undefined && head.headEditId === head.latestEditId) return head;
  const lowest = forward ? head.cursor + 1 : target.position! + 1;
  const entries = coldLineage(head).entries;
  const known = target.position !== undefined && forward ? entries.get(target.position) : undefined;
  let id = forward ? known?.nodeId ?? head.latestEditId : head.headEditId;
  let position = forward ? known?.position : head.cursor;
  let cursor = target.position;
  const crossed: CursorEntry[] = [];
  while (id !== null) {
    const cached = position === undefined ? undefined : entries.get(position);
    const batch = cached?.nodeId === id ? [cached] : await readParents(head.baseId, { id, position }, lowest);
    cursor ??= batch[0].position;
    for (const edit of batch) {
      entries.set(edit.position, edit);
      if (edit.position <= Math.max(cursor, head.cursor)) crossed.push(edit);
    }
    const last = batch[batch.length - 1];
    if (last.position === lowest) {
      if (forward && last.parent !== head.headEditId) throw new Error("Invalid project cursor on edit path.");
      break;
    }
    id = last.parent;
    position = last.position - 1;
  }
  return moveAcross(head, cursor ?? 0, crossed.reverse(), target.blocksChanged);
}
