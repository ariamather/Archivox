import type { reportMetadata } from "./workflowArtifacts.ts";
import { libraryStorage } from "./libraryStorage.ts";

/** The Board labels its result as a check of the saved project, including edits from a window whose notification is delayed. */
export async function savedAssessmentReport(response: Record<string, unknown>, revision: number) {
  const report = response.report as ReturnType<typeof reportMetadata> | undefined;
  const snapshot = response.snapshot as { projectId: string } | undefined;
  if (response.status !== "ready" || report?.assessment?.source !== "scene" || response.revision !== revision || !snapshot) return;
  const current = await libraryStorage().projectHead(snapshot.projectId);
  if (current?.generation === revision && !current.summary.archived) return report;
}
