import { sameWorkflowValue } from "../../../packages/core/src/workflowGeometry.ts";
import { isProjectWorkflowMode, type ProjectWorkflowMode } from "../../../packages/project-file/src/referenceAssets.ts";
import type { BuildContext } from "./buildContext.ts";
import { libraryStorage } from "./libraryStorage.ts";
import type { StudioProjectEdit, PreparedProjectLiveWrite } from "./projectStore/prepareEdit.ts";
import {
  type StudioProjectReceiptScope, checkProjectLiveScope, workflowLiveReceiptScope,
  type WorkflowLiveWriteScope, workflowLiveWriteScope,
} from "./projectStore/scope.ts";
import { getProjectStorageOperations } from "./projectStore/binding.ts";
import { verifyWorkflowExecutionResult } from "./workflowExecutionStorage.ts";
import { workflowExecutionResult } from "./projectStore/records.ts";
import { submitWorkflowLiveEdit } from "./projectStore/writeRecovery.ts";
import { projectCommitDigest } from "./projectPersistenceProtocol.ts";
import { sameProjectExpected, sameProjectGuard, type ProjectHead } from "./projectStore/records.ts";
import { matchesSavedHead, requireProjectCommit } from "./projectWriteSet.ts";
import { fields, integer, record, string } from "./workflowArtifacts.ts";
import { announceWorkflowUpdate, checkedWorkflowReceipt, verifyWorkflowHost, workflowConflict,
  type ExecutionReceipt, type ExecutionRow, type PersistentWorkflowHost } from "./workflowExecutionStorage.ts";
import { verifyPublishedRun } from "./workflowReadRows.ts";
import {
  attachWorkflowReference, switchProjectWorkflowMode, type ReferenceAgentOperation,
} from "./projectStore/workflowWrites.ts";
import type { WorkflowReferenceInput } from "./workflowReferenceImages.ts";
import { nextWorkflowVersion } from "./workflowRunState.ts";

export const workflowGuards = ["expectedProjectId", "expectedRevision", "expectedContextRevision"] as const;

type ModeReceipt = ExecutionReceipt & { result: Record<string, unknown> };
type State = Awaited<ReturnType<ReturnType<typeof libraryStorage>["workflowProjectState"]>>;

async function modeResult(saved: State, project: ProjectHead, scope: StudioProjectReceiptScope, mode: ProjectWorkflowMode, requested: ModeReceipt) {
  const { projectReceipt: durable, receipt, run, project: published } = saved;
  if (!durable || !receipt) return;
  const { opId } = scope.operation;
  const resolved = checkedWorkflowReceipt<ExecutionReceipt>(receipt, requested.digest);
  const guard = { runId: requested.run.runId, runVersion: requested.run.runVersion };
  if (!published || published.summary.archived || !run || run.archived || run.run.projectId !== project.id ||
      published.id !== project.id || (published.summary.workflowMode ?? "free") !== mode ||
      durable.projectId !== project.id || durable.opId !== opId || durable.id !== JSON.stringify([project.id, opId]) ||
      !sameProjectExpected(durable.before, project) || !sameProjectExpected(durable.after, published) ||
      !sameProjectGuard(durable.replayGuard, guard) || resolved.id !== requested.id ||
      !sameWorkflowValue(resolved.run, run.run) || !resolved.result || resolved.operation) throw workflowConflict(published);
  const ops = await getProjectStorageOperations();
  await verifyWorkflowExecutionResult(ops, durable, scope, await workflowExecutionResult(resolved));
  await verifyPublishedRun(published, guard.runVersion, scope, () => workflowConflict(published));
  return resolved.result;
}

export async function commitActiveWorkflowMode(project: ProjectHead, previous: ExecutionRow, next: ExecutionRow,
  mode: ProjectWorkflowMode, receipt: ModeReceipt, scope: WorkflowLiveWriteScope) {
  checkProjectLiveScope(scope);
  const { id: projectId } = project;
  const { runId, runVersion } = previous.run;
  if (!isProjectWorkflowMode(mode) || receipt.operation || project.summary.archived || previous.archived || next.archived ||
      previous.run.projectId !== projectId || next.run.projectId !== projectId || next.run.runId !== runId ||
      next.run.preset !== previous.run.preset || next.run.runVersion !== nextWorkflowVersion(runVersion) ||
      !sameWorkflowValue(next.run, receipt.run)) throw workflowConflict(project);
  const modeChanged = (project.summary.workflowMode ?? "free") !== mode;
  const opId = "workflow-execution:" + await projectCommitDigest(receipt.id);
  const receiptScope = workflowLiveReceiptScope(scope, projectId, opId, "user");
  const storage = libraryStorage();
  const state = () => storage.workflowProjectState(projectId, scope, { receiptId: receipt.id, projectReceiptScope: receiptScope });
  const saved = await state();
  const prior = await modeResult(saved, project, receiptScope, mode, receipt);
  if (prior) return prior;
  if (!matchesSavedHead(saved.project, project) || !saved.run || saved.run.archived ||
      !sameProjectGuard(saved.run.run, { runId, runVersion })) throw workflowConflict(saved.project);
  const operation: StudioProjectEdit = modeChanged ?
    { kind: "update", updated: Date.now(), size: { kind: "keep" }, summary: { workflowMode: mode } } : { kind: "none" };
  const ops = await getProjectStorageOperations();
  const resultRecord = await workflowExecutionResult(receipt);
  const writeScope = workflowLiveWriteScope(scope, receiptScope, project, previous, operation.kind, {
    result: resultRecord, sides: {
      checks: [{ store: "workflowRuns", id: projectId, runVersion }, { store: "workflowReceipts", id: receipt.id, generation: null }],
      rows: [{ store: "workflowRuns", id: projectId, value: next }, { store: "workflowReceipts", id: receipt.id, value: receipt }],
    },
  });
  let write: PreparedProjectLiveWrite;
  try {
    write = await ops.prepareEdit(project, operation,
      writeScope);
  } catch (error) {
    const latest = await state();
    const winner = await modeResult(latest, project, receiptScope, mode, receipt);
    if (winner) return winner;
    if (!matchesSavedHead(latest.project, project) || latest.run?.run.runVersion !== runVersion) throw workflowConflict(latest.project);
    throw error;
  }
  const result = await submitWorkflowLiveEdit(write, receiptScope, ops);
  if (result.status === "conflict" || result.status === "opIdReused" || result.status === "unknown") {
    const winner = await modeResult(await state(), project, receiptScope, mode, receipt);
    if (winner) return winner;
  }
  requireProjectCommit(result, write.input);
  announceWorkflowUpdate(projectId);
  return receipt.result;
}

export async function attachReplicationReference(host: PersistentWorkflowHost, context: BuildContext,
  args: Record<string, unknown>, route: WorkflowLiveWriteScope, head: ProjectHead, agent?: ReferenceAgentOperation) {
  fields(args, [...workflowGuards, "runId", "expectedRunVersion", "opId", "image"]);
  const projectId = string(args.expectedProjectId, "expectedProjectId");
  const expectedGeneration = integer(args.expectedRevision, "expectedRevision");
  if (projectId !== context.projectId || integer(args.expectedContextRevision, "expectedContextRevision") !== context.contextRevision ||
      agent && agent.contextRevision !== context.contextRevision ||
      head.id !== projectId || head.generation !== context.revision || expectedGeneration > context.revision) throw workflowConflict(head);
  const runId = string(args.runId, "runId");
  const runVersion = integer(args.expectedRunVersion, "expectedRunVersion", 1);
  const opId = string(args.opId, "opId", 128);
  const image = record(args.image, "Reference image");
  fields(image, ["base64", "facing", "sourceUrl", "crop"]);
  const scope: WorkflowLiveWriteScope = {
    signal: route.signal,
    verifyCurrent() {
      checkProjectLiveScope(route);
      verifyWorkflowHost(host, context, route.signal);
    },
  };
  const attached = await attachWorkflowReference({ projectId, expectedGeneration, expectedWorkflow: { runId, runVersion } },
    "reference", opId, image as WorkflowReferenceInput, scope, head, agent);
  announceWorkflowUpdate(projectId);
  if (attached.generation !== context.revision) await host.refresh(projectId);
  return { asset: attached.asset, revision: attached.generation, runVersion: attached.runVersion, contextRevision: context.contextRevision };
}

/** Called by the trusted Board when no active workflow can carry a guarded mode step. */
export async function unlockProjectWithoutWorkflow(context: BuildContext, scope: WorkflowLiveWriteScope, expected: ProjectHead) {
  const head = await switchProjectWorkflowMode({ projectId: context.projectId, expectedGeneration: context.revision,
    expectedWorkflow: null }, "free", scope, expected);
  announceWorkflowUpdate(context.projectId);
  return head;
}
