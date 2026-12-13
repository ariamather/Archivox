import type { ProjectHead, ProjectHeadToken } from "../projectPersistenceProtocol.ts";
import type { ExecutionRow } from "../workflowExecutionStorage.ts";

export function sameProjectScene(a: ProjectHeadToken, b: ProjectHeadToken) {
  return a.baseId === b.baseId && a.headEditId === b.headEditId && a.revision === b.revision;
}

export function matchesActiveHead(project: ProjectHead | null | undefined, head: ProjectHead) {
  return project?.id === head.id && !project.summary.archived && project.generation === head.generation &&
    project.cursor === head.cursor && sameProjectScene(project, head);
}

/** Both a row and an observed absence belong to the head returned by the atomic read.
 * A scene-only edit may legitimately leave the execution generation behind that head. */
export function matchesWorkflowHead(read: { project?: ProjectHead; row?: ExecutionRow }, head: ProjectHead) {
  const { project, row } = read;
  return matchesActiveHead(project, head) && (!row || row.run.projectId === head.id && (row.execution?.generation ?? 0) <= head.generation);
}
