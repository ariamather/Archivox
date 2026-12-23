import type { reportMetadata } from "./workflowArtifacts.ts";
import { readWorkflowReadStamp } from "./libraryStorage.ts";
import type { ProjectLiveWorkflowReadStamp } from "./projectStore/session.ts";
import { type ProjectLiveScope, checkProjectLiveScope } from "./projectStore/scope.ts";
import { matchesSavedHead } from "./projectWriteSet.ts";

export async function readBoardAssessmentStamp(head: { projectId: string; generation: number }, scope: ProjectLiveScope) {
  const stamp = await readWorkflowReadStamp(head.projectId, scope);
  checkProjectLiveScope(scope);
  if (stamp?.head.id === head.projectId && stamp.head.generation === head.generation && !stamp.head.summary.archived) return stamp;
}

/** The Board labels its result as a check of the saved project, including edits from a window whose notification is delayed. */
export async function savedAssessmentReport(response: Record<string, unknown>,
  marker: string, expected: ProjectLiveWorkflowReadStamp, scope: ProjectLiveScope) {
  const { id: projectId, generation } = expected.head;
  const report = response.report as ReturnType<typeof reportMetadata> | undefined;
  const snapshot = response.snapshot as { source: string; projectId: string; revision: number; marker: string } | undefined;
  if (response.status !== "ready" || report?.assessment?.source !== "scene" || response.revision !== generation ||
      snapshot?.source !== "scene" || snapshot.projectId !== projectId || snapshot.revision !== generation || snapshot.marker !== marker) return;
  const current = await readBoardAssessmentStamp({ projectId, generation }, scope);
  if (current && current.runVersion === expected.runVersion && matchesSavedHead(current.head, expected.head)) return report;
}
