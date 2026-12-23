import type { ActiveWorkflowGuard } from "./projectPersistenceProtocol.ts";
import { libraryStorage } from "./libraryStorage.ts";
import { type ProjectHead, sameProjectGuard } from "./projectStore/records.ts";
import { matchesSavedHead, projectConflict } from "./projectWriteSet.ts";
import { referenceProjectChanged as changed, readReferencePayload } from "./projectStore/assets.ts";
import type { ProjectLiveScope } from "./projectStore/scope.ts";
import type { ReferenceAsset } from "../../../packages/project-file/src/referenceAssets.ts";
import { verifyPublishedRun } from "./workflowReadRows.ts";
import { workflowConflict, type ExecutionRow } from "./workflowExecutionStorage.ts";
import type { ReplicationAuthority } from "./workflowReplicationContract.ts";

export type ProjectWorkflowGuard = { projectId: string; expectedGeneration: number; expectedWorkflow: ActiveWorkflowGuard | null };

export type WorkflowReferenceState = Awaited<ReturnType<ReturnType<typeof libraryStorage>["workflowProjectState"]>>;

export function requireCurrentReferenceProject({ project, run }: WorkflowReferenceState, guard: ProjectWorkflowGuard, expected?: ProjectHead) {
  const active = run && !run.archived ? { runId: run.run.runId, runVersion: run.run.runVersion } : null;
  if (!project || project.id !== guard.projectId || project.generation !== guard.expectedGeneration ||
      project.summary.archived || run && run.run.projectId !== project.id || !sameProjectGuard(active, guard.expectedWorkflow) ||
      expected && !matchesSavedHead(project, expected)) throw projectConflict(project, changed);
  return project;
}

/** Loads immutable offline copies and checks the exact active project/run again after reading. */
export async function readWorkflowReferenceAssets(guard: ProjectWorkflowGuard, scope: ProjectLiveScope): Promise<ReferenceAsset[]> {
  guard = structuredClone(guard);
  const saved = await libraryStorage().workflowProjectState(guard.projectId, scope);
  const head = requireCurrentReferenceProject(saved, guard);
  const assets = await readReferencePayload(head, scope);
  await verifyPublishedRun(head, saved.run?.run.runVersion, scope, () => projectConflict(head, changed));
  return assets;
}

export async function readReplicationAuthority(project: ProjectHead, row: ExecutionRow, scope: ProjectLiveScope): Promise<ReplicationAuthority> {
  const { run } = row;
  if (row.archived || project.summary.archived || run.projectId !== project.id) throw workflowConflict(project);
  const assets = await readReferencePayload(project, scope);
  await verifyPublishedRun(project, run.runVersion, scope, () => workflowConflict(project));
  return { run, size: project.summary.size, mode: project.summary.workflowMode ?? "free", assets };
}
