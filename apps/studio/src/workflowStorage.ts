import { projectRunToProtocol } from "../../../packages/core/src/workflowProtocolProjection.ts";
import type { WorkflowRun } from "../../../packages/core/src/workflow.ts";
import { libraryStorage } from "./libraryStorage.ts";
import { projectHeadToken, type ProjectHead } from "./projectPersistenceProtocol.ts";
import { confirmedProjectHistory, prepareProjectWriteAsync, projectConflict,
  requireProjectCommit, submitProjectWrite, requireGeneration } from "./projectWriteSet.ts";
import { workflowMarker, type ExecutionRow } from "./workflowExecutionStorage.ts";
import { nextWorkflowVersion } from "./workflowRunState.ts";

type Library = ReturnType<typeof libraryStorage>;
type Project = Awaited<ReturnType<Library["projectHead"]>>;
const conflictMessage = "Workflow or project changed; reread the current state before retrying.";
type ArchivedWorkflowRow = ExecutionRow & { archiveHead?: { revision: number; baseMarker: string } };
const writableProject = async (row: Project): Promise<ProjectHead> => {
  const head = requireGeneration(row);
  if (head.summary.archived) throw new Error("Workflow project is unavailable or archived.");
  return head;
};

/** Returns the saved run, including pending review. */
export async function readWorkflowRun(projectId: string): Promise<WorkflowRun | null> {
  const row = await libraryStorage().get("workflowRuns", projectId);
  return row && !row.archived ? row.run : null;
}

/** Returns the archived run after closing the active slot at the given version. The saved project scene is retained. */
export async function archiveWorkflowRun(projectId: string, expectedRunVersion: number): Promise<WorkflowRun> {
  const storage = libraryStorage();
  const saved = await storage.workflowProjectState(projectId);
  const project = await writableProject(saved.project);
  const row = saved.run;
  if (row?.archived && row.run.runVersion - 1 === expectedRunVersion) return row.run;
  if (!row || row.archived || row.run.runVersion !== expectedRunVersion) throw projectConflict(project, conflictMessage);
  const run = { ...row.run, runVersion: nextWorkflowVersion(expectedRunVersion) };
  const archived = { ...row, run, archived: true };
  const history = await confirmedProjectHistory(project);
  const archive: ArchivedWorkflowRow = { ...archived, id: run.runId,
    archiveHead: { revision: project.generation, baseMarker: workflowMarker(history) } };
  const result = await submitProjectWrite(await prepareProjectWriteAsync({
    projectId, opId: crypto.randomUUID(), expected: projectHeadToken(project), mutation: { kind: "none" },
    checks: [
      { store: "workflowRuns", id: projectId, runVersion: expectedRunVersion },
      { store: "workflowArchives", id: run.runId, generation: null },
    ],
  }, [
    { store: "workflowRuns", id: projectId, value: archived },
    { store: "workflowArchives", id: run.runId, value: archive },
  ]));
  if (result.status === "conflict") {
    const winner = await storage.get("workflowArchives", run.runId);
    if (winner?.run.runVersion === run.runVersion) return winner.run;
  }
  requireProjectCommit(result, conflictMessage);
  return run;
}

/** Returns the requested archived run if it belongs to the project, otherwise null. */
export async function readArchivedWorkflowRun(projectId: string, runId: string): Promise<WorkflowRun | null> {
  const row = await libraryStorage().get("workflowArchives", runId);
  return row?.run.projectId === projectId ? row.run : null;
}

/** Resolve the archive using its frozen run, execution receipts and head. */
export async function readArchivedWorkflowProjection(projectId: string, runId: string, projectionNodeId?: string) {
  const row: ArchivedWorkflowRow | undefined = await libraryStorage().get("workflowArchives", runId);
  if (!row || row.run.projectId !== projectId) return null;
  const run = row.run;
  const { archiveHead, execution } = row;
  return projectRunToProtocol(run, { revision: archiveHead?.revision ?? execution?.generation,
    baseMarker: archiveHead?.baseMarker ?? run.baseMarker, baseGeneration: execution?.generation, accepted: execution?.accepted },
  { archived: true, projectionNodeId });
}
