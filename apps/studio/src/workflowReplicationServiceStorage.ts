import { workflowReferenceFor } from "../../../packages/core/src/workflow.ts";
import type { ProjectWorkflowMode } from "../../../packages/project-file/src/referenceAssets.ts";
import type { BuildContext } from "./buildContext.ts";
import { libraryStorage } from "./libraryStorage.ts";
import { projectCommitDigest, projectHeadToken } from "./projectPersistenceProtocol.ts";
import { prepareProjectWriteAsync, requireProjectCommit, submitProjectWrite } from "./projectWriteSet.ts";
import { fields, integer, record, string } from "./workflowArtifacts.ts";
import { announceWorkflowUpdate, checkedWorkflowReceipt, readWorkflowExecutionState, verifyWorkflowHost, workflowConflict,
  type ExecutionReceipt, type ExecutionRow, type PersistentWorkflowHost, type WorkflowProject } from "./workflowExecutionStorage.ts";
import { attachWorkflowReference, readWorkflowReferenceAssets, switchProjectWorkflowMode, type WorkflowReferenceInput } from "./workflowReferenceStorage.ts";
import type { ReplicationAuthority } from "./workflowReplicationContract.ts";
import type { AgentOperationResult } from "./storage.ts";

export const workflowGuards = ["expectedProjectId", "expectedRevision", "expectedContextRevision"] as const;

export async function readReplicationAuthority(project: WorkflowProject, row: ExecutionRow, verify: () => void): Promise<ReplicationAuthority> {
  const { run } = row;
  const assets = await readWorkflowReferenceAssets({ projectId: project.id, expectedGeneration: project.generation,
    expectedWorkflow: { runId: run.runId, runVersion: run.runVersion } }, verify);
  return { run, size: project.summary.size, mode: project.summary.workflowMode ?? "free", assets };
}

export async function commitActiveWorkflowMode(project: WorkflowProject, previous: ExecutionRow, next: ExecutionRow,
  mode: ProjectWorkflowMode, receipt: ExecutionReceipt & { result: Record<string, unknown> }, verify: () => void) {
  const { id: projectId } = project;
  const { runId, runVersion } = previous.run;
  const modeChanged = (project.summary.workflowMode ?? "free") !== mode;
  const write = await prepareProjectWriteAsync({
    projectId, expected: projectHeadToken(project), expectedWorkflow: { runId, runVersion },
    opId: "workflow-execution:" + await projectCommitDigest(receipt.id), writeOrigin: "user",
    mutation: modeChanged ? { kind: "update", updated: Date.now(), summary: { workflowMode: mode } } : { kind: "none" },
    checks: [{ store: "workflowRuns", id: projectId, runVersion },
      { store: "workflowReceipts", id: receipt.id, generation: null }],
  }, [{ store: "workflowRuns", id: projectId, value: next }, { store: "workflowReceipts", id: receipt.id, value: receipt }]);
  verify();
  const result = await submitProjectWrite(write, verify);
  if (result.status === "conflict" || result.status === "opIdReused") {
    const winner: ExecutionReceipt | undefined = await libraryStorage().get("workflowReceipts", receipt.id);
    if (winner?.digest !== undefined) checkedWorkflowReceipt(winner, receipt.digest);
    if (winner?.result) return winner.result;
  }
  requireProjectCommit(result);
  announceWorkflowUpdate(projectId);
  return receipt.result;
}

export async function attachReplicationReference(host: PersistentWorkflowHost, context: BuildContext,
  args: Record<string, unknown>, signal?: AbortSignal, operation?: AgentOperationResult) {
  fields(args, [...workflowGuards, "runId", "expectedRunVersion", "opId", "image"]);
  const projectId = string(args.expectedProjectId, "expectedProjectId");
  const expectedGeneration = integer(args.expectedRevision, "expectedRevision");
  if (projectId !== context.projectId || integer(args.expectedContextRevision, "expectedContextRevision") !== context.contextRevision) {
    throw workflowConflict();
  }
  const runId = string(args.runId, "runId");
  const runVersion = integer(args.expectedRunVersion, "expectedRunVersion", 1);
  const opId = string(args.opId, "opId", 128);
  const image = record(args.image, "Reference image");
  fields(image, ["base64", "facing", "sourceUrl", "crop"]);
  const { run, project } = await readWorkflowExecutionState(projectId);
  const row: ExecutionRow | undefined = run;
  const verify = () => verifyWorkflowHost(host, context, signal);
  verify();
  const currentRun = row && !row.archived && row.run.runId === runId && row.run.runVersion === runVersion ? row : undefined;
  // Let storage resolve a replay when the original guards refer to the prior version.
  const matchesGeneration = project?.generation === expectedGeneration;
  if (matchesGeneration && currentRun?.run.preset === "replication" && workflowReferenceFor(currentRun.run)?.approved) {
    throw new Error("Photos are frozen by G0. Reopen the reference draft in the workflow to make corrections.");
  }
  if (currentRun?.execution?.attempt) {
    throw new Error("Settle the running workflow attempt before attaching a reference.");
  }
  if (expectedGeneration > context.revision) throw workflowConflict(project);
  // A replay may start from the original generation, but a fresh write must target the bound host.
  if (matchesGeneration && expectedGeneration !== context.revision) throw workflowConflict(project);
  const attached = await attachWorkflowReference({ projectId, expectedGeneration, expectedWorkflow: { runId, runVersion } },
    "reference", opId, image as WorkflowReferenceInput, verify, operation && { operation, contextRevision: context.contextRevision });
  announceWorkflowUpdate(projectId);
  if (attached.generation !== context.revision) await host.refresh(projectId);
  return { asset: attached.asset, revision: attached.generation, runVersion: attached.runVersion,
    contextRevision: context.contextRevision };
}

/** Called by the trusted Board when no active workflow can carry a guarded mode step. */
export async function unlockProjectWithoutWorkflow(context: BuildContext, verify: () => void) {
  const head = await switchProjectWorkflowMode({ projectId: context.projectId, expectedGeneration: context.revision,
    expectedWorkflow: null }, "free", verify);
  announceWorkflowUpdate(context.projectId);
  return head;
}
