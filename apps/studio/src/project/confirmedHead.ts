import { sameProjectExpected, type ProjectHead } from "../projectStore/records.ts";
import { sameProjectScene } from "../projectWriteSet.ts";
import type { ExecutionRow } from "../workflowExecutionStorage.ts";

export function matchesConfirmedProjectHead(project: ProjectHead | null | undefined, head: ProjectHead) {
  return project?.formatVersion === 3 && head.formatVersion === 3 &&
    project.summary.archived === head.summary.archived && sameProjectExpected(project, head) &&
    project.refsDigest === head.refsDigest && sameProjectScene(project, head);
}

export function matchesActiveHead(project: ProjectHead | null | undefined, head: ProjectHead) {
  return !head.summary.archived && matchesConfirmedProjectHead(project, head);
}

/** A scene-only write can advance the head without advancing the execution generation. */
export function matchesWorkflowHead(read: { project?: ProjectHead; row?: ExecutionRow }, head: ProjectHead) {
  const { project, row } = read;
  return matchesActiveHead(project, head) &&
    (!row || !row.archived && row.run.projectId === head.id && (row.execution?.generation ?? 0) <= head.generation);
}
