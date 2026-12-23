import { projectRunToProtocol } from "../../../packages/core/src/workflowProtocolProjection.ts";
import type { WorkflowRun } from "../../../packages/core/src/workflow.ts";
import { libraryStorage } from "./libraryStorage.ts";
import {
  type ProjectLiveScope, checkProjectLiveScope, workflowLiveReceiptScope, type WorkflowLiveWriteScope, workflowLiveWriteScope,
} from "./projectStore/scope.ts";
import { getProjectStorageOperations } from "./projectStore/binding.ts";
import { submitWorkflowLiveEdit } from "./projectStore/writeRecovery.ts";
import {
  ProjectRecordMetadataReader, decodeProjectPathNode, validateProjectPathStep, openProjectRecordHistory,
  type ProjectHead,
} from "./projectStore/records.ts";
import { projectCommitDigest } from "./projectPersistenceProtocol.ts";
import { matchesSavedHead, projectConflict, requireProjectCommit } from "./projectWriteSet.ts";
import { announceWorkflowUpdate, loadWorkflowProject, readWorkflowExecutionState, type ExecutionRow } from "./workflowExecutionStorage.ts";
import { nextWorkflowVersion } from "./workflowRunState.ts";

const conflictMessage = "Workflow or project changed; reread the current state before retrying.";
type ArchivedWorkflowRow = ExecutionRow & { archiveHead?: { revision: number; baseMarker: string } };

async function archiveMarker(project: ProjectHead, scope: ProjectLiveScope) {
  const reader = await (await getProjectStorageOperations()).openReader(project, scope);
  const { signal } = scope;
  const checkpoint = `checkpoint:${project.revision}:${project.cursor}`;
  try {
    const { branch, endpoints, readNode } = await openProjectRecordHistory(reader, signal);
    const record = endpoints.cursor.record;
    if (!record) return checkpoint;
    const metadata = new ProjectRecordMetadataReader(project.summary.size, ref => reader.readRecord(ref, signal),
      hash => reader.readRecordByHash(hash, signal), { signal });
    const previous = record.node.previous;
    const [prior, step] = await Promise.all([
      previous && readNode(previous).then(raw => decodeProjectPathNode(previous, raw)), metadata.readStep(record.node.step),
    ]);
    validateProjectPathStep(branch.base, prior, record, step);
    return step.step.metadata.entry?.marker ?? checkpoint;
  } finally {
    await reader.release();
    checkProjectLiveScope(scope);
  }
}

/** Returns the saved run, including pending review. */
export async function readWorkflowRun(projectId: string, scope: ProjectLiveScope): Promise<WorkflowRun | null> {
  const { run: row } = await readWorkflowExecutionState(projectId, scope);
  return row && !row.archived ? row.run : null;
}

async function readArchiveRow(projectId: string, runId: string, scope: ProjectLiveScope): Promise<ArchivedWorkflowRow | undefined> {
  checkProjectLiveScope(scope);
  const row = await libraryStorage().get("workflowArchives", runId, scope, { projectId });
  if (row?.archived && row.run.projectId === projectId && row.run.runId === runId) return row;
}

/** Returns the archived run after closing the active slot at the given version. The saved project scene is retained. */
export async function archiveWorkflowRun(projectId: string, expectedRunVersion: number, scope: WorkflowLiveWriteScope,
  expected: ProjectHead, expectedRunId: string): Promise<WorkflowRun> {
  const saved = await readWorkflowExecutionState(projectId, scope);
  const project = loadWorkflowProject(saved, projectId);
  if (!expected || !matchesSavedHead(project, expected)) throw projectConflict(project, conflictMessage);
  const row: ExecutionRow | undefined = saved.run;
  if (!expectedRunId || row?.run.runId !== expectedRunId) throw projectConflict(project, conflictMessage);
  if (row?.archived && row.run.runVersion - 1 === expectedRunVersion) {
    const archive = await readArchiveRow(projectId, row.run.runId, scope);
    if (archive?.run.runVersion === row.run.runVersion) return archive.run;
  }
  if (row.archived || row.run.runVersion !== expectedRunVersion) throw projectConflict(project, conflictMessage);
  const run = { ...row.run, runVersion: nextWorkflowVersion(expectedRunVersion) };
  const archived = { ...row, run, archived: true };
  const archive: ArchivedWorkflowRow = { ...archived, id: run.runId,
    archiveHead: { revision: project.generation, baseMarker: await archiveMarker(project, scope) } };
  const opId = "workflow-archive:" + await projectCommitDigest(JSON.stringify([projectId, run.runId, expectedRunVersion]));
  const receiptScope = workflowLiveReceiptScope(scope, projectId, opId, "user");
  const ops = await getProjectStorageOperations();
  const operation = { kind: "none" } as const;
  const bound = workflowLiveWriteScope(scope, receiptScope, project, row, "none", {
    sides: {
      checks: [{ store: "workflowRuns", id: projectId, runVersion: expectedRunVersion },
        { store: "workflowArchives", id: run.runId, generation: null }],
      rows: [{ store: "workflowRuns", id: projectId, value: archived },
        { store: "workflowArchives", id: run.runId, value: archive }],
    },
  });
  const write = await ops.prepareEdit(project, operation,
    bound);
  const result = await submitWorkflowLiveEdit(write, receiptScope, ops);
  if (result.status === "conflict" || result.status === "opIdReused") {
    const ledger = await ops.receipt(receiptScope.operation, receiptScope);
    if (!ledger) throw projectConflict(project, conflictMessage);
    requireProjectCommit({ status: "replayed", receipt: ledger }, write.input, conflictMessage);
  } else {
    requireProjectCommit(result, write.input, conflictMessage);
  }
  checkProjectLiveScope(receiptScope);
  announceWorkflowUpdate(projectId);
  return run;
}

/** Returns the requested archived run if it belongs to the project, otherwise null. */
export async function readArchivedWorkflowRun(projectId: string, runId: string, scope: ProjectLiveScope): Promise<WorkflowRun | null> {
  return (await readArchiveRow(projectId, runId, scope))?.run ?? null;
}

/** Resolve the archive using its frozen run, execution receipts and head. */
export async function readArchivedWorkflowProjection(projectId: string, runId: string, scope: ProjectLiveScope, projectionNodeId?: string) {
  const row = await readArchiveRow(projectId, runId, scope);
  if (!row) return null;
  const run = row.run;
  const { archiveHead, execution } = row;
  return projectRunToProtocol(run, { revision: archiveHead?.revision ?? execution?.generation,
    baseMarker: archiveHead?.baseMarker ?? run.baseMarker, baseGeneration: execution?.generation, accepted: execution?.accepted },
  { archived: true, projectionNodeId });
}
