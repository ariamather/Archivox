import type { HistoryEntryMeta } from "../../../packages/core/src/index.ts";
import type { ProjectEdit, ProjectHead, ProjectMutation } from "./projectPersistenceProtocol.ts";

export type CursorTarget = { position?: number; blocksChanged?: boolean };
export type CursorEntry = { nodeId: string; parent: string | null; position: number; touched: boolean; title?: HistoryEntryMeta["title"] };

export function cursorTarget(mutation: ProjectMutation): CursorTarget | undefined {
  if (mutation.kind === "move") return { position: mutation.cursor, blocksChanged: mutation.blocksChanged };
  if ((mutation.kind === "append" && mutation.branchId !== undefined) || (mutation.kind === "copy" && mutation.at === "latest")) return {};
}

export function cursorEntry(edit: ProjectEdit): CursorEntry {
  const title = edit.meta?.title;
  return { nodeId: edit.nodeId, parent: edit.parent, position: edit.position, touched: edit.blocks.length > 0,
    title: title && { ...title } };
}

/** Entries span the crossed interval in ascending position order, on the selected tip's lineage. */
export function moveAcross(head: ProjectHead, cursor: number, crossed: readonly CursorEntry[], blocksChanged?: boolean): ProjectHead {
  const distance = Math.abs(cursor - head.cursor);
  if (crossed.length !== distance) throw new Error("Invalid project target cursor.");
  if (!distance) return head;
  const forward = cursor > head.cursor;
  let title = head.summary.title, touched = false;
  for (let i = 0; i < distance; i++) {
    const edit = crossed[forward ? i : distance - i - 1];
    touched ||= edit.touched;
    title = edit.title?.[forward ? "after" : "before"] ?? title;
  }
  if (blocksChanged === true && !touched || blocksChanged === false && touched && distance === 1) {
    throw new Error("Invalid project move block effects.");
  }
  const headEditId = forward ? crossed[distance - 1].nodeId : crossed[0].parent;
  return { ...head, summary: { ...head.summary, title }, cursor, headEditId, revision: head.revision + 1,
    blockRevision: head.blockRevision + Number(blocksChanged ?? touched) };
}

export function moveAlongPath(head: ProjectHead, path: readonly CursorEntry[], target: CursorTarget) {
  const cursor = target.position ?? path.length;
  const crossed = path.slice(Math.min(cursor, head.cursor), Math.max(cursor, head.cursor));
  return moveAcross(head, cursor, crossed, target.blocksChanged);
}
