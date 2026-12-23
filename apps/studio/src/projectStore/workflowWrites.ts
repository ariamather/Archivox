import {
  type ProjectLiveScope, projectDocumentScope, checkProjectLiveScope, type StudioProjectWriteFacts,
  type WorkflowLiveWriteScope, workflowLiveReceiptScope, type StudioProjectReceiptScope,
  workflowLiveWriteScope, agentOperationRequestKey,
} from "./scope.ts";
import {
  type ConfirmedProjectScene, matchesSavedHead, requireProjectCommit, type ProjectSceneBinding,
  matchingProjectHistory, type ConfirmedSceneWrite, projectConflict, ProjectConflictError, ProjectWriteUnconfirmedError, ProjectOperationReuseError,
} from "../projectWriteSet.ts";
import {
  type ProjectHead, captureWorkflowExecution, sameProjectGuard, workflowReceiptRowDigest,
  stageProjectReferenceAppend, sameProjectExpected,
} from "./records.ts";
import { type StudioProjectEdit, studioEditMutation, type PreparedProjectLiveWrite } from "./prepareEdit.ts";
import { type HistoryStep, sameWorkflowRef, freezeHistoryValue } from "../../../../packages/core/src/historySteps.ts";
import {
  type ExecutionRow, type WorkflowExecutionAgent, type WorkflowAttempt, type ExecutionReceipt,
  workflowExecutionReceiptKey, workflowConflict, captureWorkflowExecutionActor, workflowExecutionOpId,
  verifyWorkflowHost, checkedWorkflowReceipt, readWorkflowExecutionState, workflowCreationReceiptId,
  executionReceipt, type ApprovalSize, type WorkflowProject, readWorkflowExecutionReceipt,
  announceWorkflowUpdate,
} from "../workflowExecutionStorage.ts";
import type { SceneOverlay, ScenePatch } from "../../../../packages/core/src/index.ts";
import { isPlainWorkflowRecord, sameWorkflowValue } from "../../../../packages/core/src/workflowGeometry.ts";
import { getProjectStorageOperations } from "./binding.ts";
import { submitWorkflowLiveEdit } from "./writeRecovery.ts";
import { WorkflowStorageError, type WorkflowStorageDetails, type WorkflowToolName, type WorkflowCaller,
  type WorkflowHost, type WorkflowAgentMutation } from "../workflowEndpoint.ts";
import type { AgentAuthority } from "../agentOperations.ts";
import type { BuildContext } from "../buildContext.ts";
import type { ConfirmedBuildContext } from "../agent/buildSnapshot.ts";
import type { WorkflowStep } from "../workflowCommandDispatcher.ts";
import { nextWorkflowVersion, workflowDigest } from "../workflowRunState.ts";
import { projectCommitDigest, type ActiveWorkflowGuard, toProjectJson } from "../projectPersistenceProtocol.ts";
import { recordWorkflowGuidance } from "../workflowGuidanceBinding.ts";
import { integerInRange } from "../../../../packages/core/src/workflowNumbers.ts";
import { programLimits } from "@voxel/workflow-kernel/agentProgramsModel";
import { workflowInstanceFor } from "../../../../packages/core/src/workflowGraph.ts";
import { assertFreePlotScope } from "../workflowFreePlot.ts";
import { buildProjectBounds } from "../../../../packages/agent-tools/src/build-edit.ts";
import { assertWorkflowWrite } from "@voxel/workflow-kernel/agentProgramsV2Model";
import { workflowUsesFreePlot } from "../workflowBuildScope.ts";
import { type ProjectWorkflowGuard, type WorkflowReferenceState, requireCurrentReferenceProject } from "../workflowReferenceStorage.ts";
import type { AgentOperationResult } from "./agentWrites.ts";
import {
  type ReferenceAssetMetadata, type ReferenceAsset, isReferenceIdentifier, referenceSha256,
  referenceAssetMetadata, type ProjectWorkflowMode, isProjectWorkflowMode,
} from "../../../../packages/project-file/src/referenceAssets.ts";
import type { ProjectLivePreparationSession } from "./session.ts";
import { projectAttachmentStage, referenceProjectChanged as changed, readLastReferenceMetadata } from "./assets.ts";
import { readOpId } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import { parseCanonicalJson } from "../../../../packages/project-file/src/v6Records.ts";
import { verifyPublishedRun } from "../workflowReadRows.ts";
import {
  type WorkflowReferenceInput, readWorkflowReferenceInput, prepareWorkflowReferenceImage,
} from "../workflowReferenceImages.ts";
import { libraryStorage } from "../libraryStorage.ts";
import { workflowReferenceFor } from "../../../../packages/core/src/workflow.ts";

/** Bound by the actual writer lock before dispatching a workflow mutation. */
export type WorkflowServiceRoute = Readonly<{
  scope: ProjectLiveScope; settlementScope: ProjectLiveScope; scene: ConfirmedProjectScene;
}>;

export function bindWorkflowExecutionRoute(scene: ConfirmedProjectScene, contextScene: ConfirmedProjectScene | undefined,
  lock: ProjectLiveScope, writerSignal: AbortSignal, requestSignal: AbortSignal, verifyContext: () => void): WorkflowServiceRoute {
  if (scene.head !== contextScene?.head || scene.history !== contextScene.history) throw new Error("工程已更新，请重新读取工作流。");
  const signal = AbortSignal.any([lock.signal, writerSignal]);
  const settlementScope = projectDocumentScope({ signal, verifyCurrent: lock.verifyCurrent.bind(lock) });
  const scope = projectDocumentScope({ signal: AbortSignal.any([signal, requestSignal]), verifyCurrent() {
    settlementScope.signal.throwIfAborted();
    verifyContext();
  } });
  scope.signal.throwIfAborted();
  return Object.freeze({ scope, settlementScope, scene: Object.freeze({ ...scene }) });
}

/** An intentional refresh can retire its predecessor writer before the response is delivered. */
export function verifyWorkflowDelivery(result: Record<string, unknown>, request: AbortSignal | undefined,
  writer: ProjectLiveScope, readHead: () => ProjectHead, refreshed?: ProjectHead) {
  request?.throwIfAborted();
  if (!refreshed) return checkProjectLiveScope(writer);
  if (!matchesSavedHead(readHead(), refreshed) || result.revision !== refreshed.generation) throw new Error("工程已更新，请重新读取工作流。");
}

type ExecutionWriteEditAuthority = NonNullable<StudioProjectWriteFacts["edit"]>;

type ExecutionWriteAppend = Extract<StudioProjectEdit, { kind: "append" }>;

type ExecutionScope = WorkflowLiveWriteScope;

export type WorkflowExecutionAppendAuthority = Readonly<{
  change: HistoryStep["metadata"]["workflow"]; next: ExecutionRow; expansion: ProjectHead["summary"]["size"] | null;
}>;

export type WorkflowExecutionWriteScope = WorkflowLiveWriteScope & Readonly<{
  agent?: WorkflowExecutionAgent;
  scene?: Readonly<{
    overlay: SceneOverlay;
    authorizeEdit(request: WorkflowExecutionAppendAuthority, scope: ProjectLiveScope): ExecutionWriteEditAuthority | Promise<ExecutionWriteEditAuthority>;
  }>;
  failure?: Readonly<{
    scope: WorkflowLiveWriteScope;
    verifyAttempt(attempt: WorkflowAttempt, head: ProjectHead, row: ExecutionRow): void;
  }>;
}>;

export function checkedWorkflowWriteScope(scope: WorkflowExecutionWriteScope | undefined): WorkflowExecutionWriteScope {
  if (!scope?.signal || typeof scope.verifyCurrent !== "function") throw new Error("A live workflow write requires its authorized writer scope.");
  return scope;
}

export function workflowFailureScope(authority: WorkflowExecutionWriteScope, head: ProjectHead,
  before: ExecutionRow | undefined, after: ExecutionRow, receipt: ExecutionReceipt, patch?: ScenePatch): ExecutionScope {
  const { failure } = authority;
  const attempt = before?.execution?.attempt;
  if (!failure || !before || !attempt || patch || after.execution?.attempt ||
      before.run.nodes[attempt.nodeId]?.status !== "running" || after.run.nodes[attempt.nodeId]?.status !== "failed" ||
      workflowExecutionReceiptKey(head.id, receipt.id) !== "workflow-final:" + attempt.operation) throw workflowConflict(head);
  const frozenAttempt = Object.freeze({ ...attempt });
  return Object.freeze({ signal: failure.scope.signal,
    verifyCurrent() {
      failure.scope.signal.throwIfAborted();
      if (!sameWorkflowValue(before.execution?.attempt, frozenAttempt)) throw workflowConflict(head);
      failure.verifyAttempt(frozenAttempt, head, before);
    } });
}

function captureExecution(after: ExecutionRow, receipt: ExecutionReceipt, signal: AbortSignal) {
  try {
    const saved = captureWorkflowExecution(after, receipt, signal);
    return { saved, resultRecord: saved.receipt.result(signal) };
  } catch (error) {
    throwWorkflowStorage(error, "side_capture", signal);
  }
}

type StorageLimit = Extract<WorkflowStorageDetails, { metric: string }>;

function sideLimitDetails(error: unknown, stage: "side_capture" | "side_stage"): StorageLimit | undefined {
  if (!(error instanceof TypeError) || !("sideLimit" in error) || !isPlainWorkflowRecord(error.sideLimit)) return;
  const { metric, limit, actual, visited, atLeast, store, stage: origin } = error.sideLimit;
  if (typeof metric !== "string" || typeof limit !== "number" || typeof actual !== "number") return;
  return { stage: origin === "side_capture" || origin === "side_stage" ? origin : stage,
    store: store === "workflowRuns" || store === "workflowReceipts" || store === "workflowArchives" || store === "agentReceipts" ? store : "project",
    metric, limit, actual, ...(typeof visited === "number" && { visited }), ...(atLeast === true && { atLeast: true }) };
}

function storageCapacity(details: StorageLimit) {
  const { metric, actual, limit } = details;
  const hint = details.stage === "project_commit" ? "Check available storage space." :
    metric === "arrayLength" || metric?.startsWith("json") ? "Reduce the saved metadata before trying again." : "Reduce the complexity of the candidate.";
  const qualifier = "atLeast" in details && details.atLeast ? "at least " : "";
  return new WorkflowStorageError({ code: "tool_capacity", details,
    message: `Workflow storage reached the ${metric} limit (actual=${qualifier}${actual}, limit=${limit}). ${hint}` });
}

function throwWorkflowStorage(error: unknown, stage: "side_capture" | "side_stage", signal: AbortSignal): never {
  signal.throwIfAborted();
  if (error instanceof ProjectConflictError || error instanceof ProjectWriteUnconfirmedError || error instanceof ProjectOperationReuseError ||
      error instanceof WorkflowStorageError || error instanceof DOMException) throw error;
  const limit = sideLimitDetails(error, stage);
  if (limit) throw storageCapacity(limit);
  throw new WorkflowStorageError({ code: "studio_tool_failed", details: { stage, store: "project" },
    message: stage === "side_capture" ? "Studio could not capture the workflow records." : "Studio could not prepare the workflow records for storage." });
}

export async function writeWorkflowExecution(head: ProjectHead, before: ExecutionRow | undefined, after: ExecutionRow,
  receipt: ExecutionReceipt, operation: ExecutionWriteAppend | Extract<StudioProjectEdit, { kind: "none" | "update" }>,
  scope: ExecutionScope, agent?: WorkflowExecutionAgent, edit?: ExecutionWriteEditAuthority) {
  scope.signal.throwIfAborted();
  const { saved, resultRecord } = captureExecution(after, receipt, scope.signal);
  const actor = captureWorkflowExecutionActor(head.id, agent);
  const opId = await workflowExecutionOpId(head.id, saved.receipt.id, saved.receipt.receiptDigest());
  const receiptScope = workflowLiveReceiptScope(scope, head.id, opId, "workflow", actor);
  const writeScope = workflowLiveWriteScope(scope, receiptScope, head, before, operation.kind === "update" ? "update" : "none", {
    sides: {
      checks: [{ store: "workflowRuns", id: head.id, runVersion: before?.run.runVersion ?? null },
        { store: "workflowReceipts", id: saved.receipt.id, generation: null }],
      rows: [saved.after, saved.receipt],
    },
    result: resultRecord,
  });
  const ops = await getProjectStorageOperations();
  const bound = { ...writeScope, facts: { ...writeScope.facts, mutation: studioEditMutation(operation), edit } };
  let write;
  try {
    write = await ops.prepareEdit(head, operation, bound);
  } catch (error) {
    const current = await ops.readFacts(head.id, scope);
    if (!matchesSavedHead(current.head, head) || !sameProjectGuard(current.activeWorkflow, bound.facts.activeWorkflow)) {
      throw workflowConflict(current.head ?? undefined, error);
    }
    throwWorkflowStorage(error, "side_stage", scope.signal);
  }
  const { input } = write;
  const result = await submitWorkflowLiveEdit(write, receiptScope, ops);
  const output = { result, input };
  let domain: ExecutionReceipt | undefined;
  const captured = () => domain ??= saved.receipt.domainReceipt(scope.signal);
  if (result.status === "conflict" || result.status === "opIdReused") return { ...output, get captured() { return captured(); } };
  if (result.status === "invalid") {
    const admission = "admission" in result && result.admission;
    if (isPlainWorkflowRecord(admission) && admission.code === "LOCAL_SPACE" &&
        typeof admission.metric === "string" && typeof admission.actual === "number" && typeof admission.limit === "number") {
      const { metric, actual, limit } = admission;
      throw storageCapacity({ stage: "project_commit", store: "project", metric, actual, limit });
    }
    throw new WorkflowStorageError({ code: "studio_tool_failed", message: "Studio rejected the workflow storage commit.",
      details: { stage: "project_commit", store: "project" } });
  }
  const durable = requireProjectCommit(result, input);
  if ("kind" in input.next) throw workflowConflict(head);
  // Publication includes both workflow rows and the result record. Only replay reads the ledger.
  return { ...output, durable, get captured() { return captured(); } };
}

export type WorkflowToolAction = Readonly<{
  kind: "tool"; name: Extract<WorkflowToolName, "workflow.create" | "workflow.step" | "workflow.attach_reference">;
  args: Readonly<Record<string, unknown>>;
}>;

export type WorkflowServiceActor = Readonly<{
  caller: WorkflowCaller; authority?: AgentAuthority; windowId?: string; agent?: StudioProjectWriteFacts["agent"];
}>;

type Capture = Readonly<{
  host: WorkflowHost; context: BuildContext & ProjectSceneBinding & Partial<Pick<ConfirmedBuildContext, "selectionRevision">>;
  route: WorkflowServiceRoute; overlay: SceneOverlay; plot: boolean;
}>;

/** Bind the original reducer output and already validated approval or rollback to its only S1 draft. */
export function workflowSceneAuthority(capture: Capture): NonNullable<WorkflowExecutionWriteScope["scene"]> {
  const { context, host, overlay, route, plot } = capture;
  const { head } = route.scene;
  const { selectionRevision } = context;
  const id = host.writeSessionId;
  if (!id || selectionRevision === undefined) throw workflowConflict(head);
  const session = Object.freeze({ id, selectionRevision, writeDomainRevision: context.contextRevision, protectionRevision: head.revision,
    selectionRequired: false, selection: plot ? context.canvasRange ?? context.sharedSelection ?? null : null,
    selectionMask: plot ? context.canvasMask : undefined, writeRange: context.writeRange, writeMask: context.writeMask });
  return Object.freeze({ overlay, authorizeEdit(request: WorkflowExecutionAppendAuthority, scope: ProjectLiveScope) {
    verifyWorkflowHost(host, context, scope.signal, plot);
    if (host.writeSessionId !== id || (host.read() as Capture["context"]).selectionRevision !== selectionRevision) throw workflowConflict(head);
    // The service validated the candidate or reversed the journal against this overlay.
    // prepareWorkflowAppend already checked the plot, expansion and write domain.
    const edit: NonNullable<StudioProjectWriteFacts["edit"]> = {
      session, manualTarget: null, workflow: { replication: request.next.run.preset === "replication", expansion: request.expansion },
      authorizeCell(cell, before) {
        return before?.entity !== undefined || cell.after?.entity !== undefined ? "allowEntity" : "allow";
      },
      authorizeWorkflowChange: ({ before, after }) => !!request.change &&
        sameWorkflowRef(before, request.change.before) && sameWorkflowRef(after, request.change.after),
    };
    return Object.freeze(edit);
  } });
}

export function requireWorkflowRoute(route: WorkflowServiceRoute | undefined, context: BuildContext & ProjectSceneBinding) {
  const { projectScene } = context;
  if (!route || !projectScene || route.scene.head !== projectScene.head || route.scene.history !== projectScene.history ||
      route.scene.head.id !== context.projectId || route.scene.head.generation !== context.revision ||
      route.scene.head.cursor !== context.timeline.position || route.scene.head.summary.archived) throw workflowConflict();
  route.scope.signal.throwIfAborted();
  return route;
}

export async function workflowServiceActor(caller: WorkflowCaller, action: WorkflowToolAction["name"], projectId: string,
  owner: string | undefined, windowId: string | undefined, scope: ProjectLiveScope, mutation?: WorkflowAgentMutation): Promise<WorkflowServiceActor> {
  if (!mutation) return Object.freeze({ caller, windowId });
  const { authority, key, operation } = mutation;
  const { receipt, digest } = operation;
  if (!authority || caller === "user" || caller !== authority.caller || authority.projectId !== projectId ||
      !authority.owner || authority.owner !== owner || !authority.windowId || authority.windowId !== windowId || receipt.projectId !== projectId ||
      receipt.action !== action || receipt.scope !== "durable" || receipt.status !== "committed" ||
      !/^[a-f0-9]{64}$/u.test(digest) || key !== agentOperationRequestKey({ windowSessionId: authority.owner, initiatingProjectId: projectId, logicalOpId: receipt.opId })) throw workflowConflict();
  authority.verify();
  scope.signal.throwIfAborted();
  const agent = Object.freeze({ initiatingProjectId: projectId, operationId: key, requestDigest: digest, windowSessionId: authority.owner, receiptOnly: true as const });
  return Object.freeze({ caller, authority, windowId, agent });
}

export function bindWorkflowToolScope(route: WorkflowServiceRoute, actor: WorkflowServiceActor,
  signal: AbortSignal = route.scope.signal) {
  return Object.freeze({ signal: AbortSignal.any([route.scope.signal, signal]), agent: actor.agent, verifyCurrent() {
    checkProjectLiveScope(route.scope);
    actor.authority?.verify();
  } });
}

export type WorkflowClaim = Readonly<{ id: string; operation: string; digest: string; step: WorkflowStep }>;

/** The selector and original caller-bound request must both match the exact active start. */
export function verifyWorkflowStart(saved: ExecutionReceipt | undefined, row: ExecutionRow, head: ProjectHead, claim: WorkflowClaim) {
  const { id, operation, digest, step } = claim;
  const start = checkedWorkflowReceipt(saved, digest);
  const attempt = row.execution?.attempt;
  if (!start || start.id !== id || id !== JSON.stringify([head.id, "workflow-start:" + operation]) ||
      step.action !== "execute" || start.operation || start.result || row.id !== head.id || row.archived ||
      row.run.projectId !== head.id || row.run.runId !== step.runId || row.execution?.generation !== head.generation ||
      row.run.runVersion !== nextWorkflowVersion(step.version) || row.run.nodes[step.nodeId]?.status !== "running" ||
      !attempt || attempt.operation !== operation || attempt.caller !== step.caller || attempt.nodeId !== step.nodeId ||
      !sameWorkflowValue(row.run, start.run) || (step.compact ? start.start?.runVersion !== step.version : start.start !== undefined)) {
    throw workflowConflict(head);
  }
  return start;
}

/** Retain the writer only for cleanup of the exact start and unchanged active slot. */
export function bindWorkflowFailure(route: WorkflowServiceRoute, claim: WorkflowClaim) {
  const scope = route.settlementScope;
  const head = route.scene.head;
  async function readClaim() {
    const { project, run: saved, receipt } = await readWorkflowExecutionState(head.id, scope, claim.id);
    const run: ExecutionRow | undefined = saved;
    scope.signal.throwIfAborted();
    if (!matchesSavedHead(project, head)) throw workflowConflict(project);
    if (!run || !receipt) return;
    verifyWorkflowStart(receipt, run, head, claim);
    return run;
  }
  async function capture(expected: ExecutionRow) {
    const row = await readClaim();
    if (!row || workflowReceiptRowDigest(row) !== workflowReceiptRowDigest(expected)) throw workflowConflict(head);
    const claimed = freezeHistoryValue(structuredClone(row));
    return Object.freeze({ scope, verifyAttempt(attempt: WorkflowAttempt, current: ProjectHead, running: ExecutionRow) {
      scope.signal.throwIfAborted();
      if (!matchesSavedHead(current, head) || running.archived || running.id !== claimed.id || running.run.runId !== claimed.run.runId ||
          running.run.runVersion !== claimed.run.runVersion || running.execution?.generation !== claimed.execution?.generation ||
          !sameWorkflowValue(claimed.execution?.attempt, attempt) || !sameWorkflowValue(running.execution?.attempt, attempt)) {
        throw workflowConflict(current);
      }
    } });
  }
  return Object.freeze({ readClaim, capture });
}

/** Settle the opening receipt against the same project and run that supplied its snapshot. */
export async function commitWorkflowRunCreation(
  project: ProjectHead, previous: ExecutionRow | undefined, row: ExecutionRow,
  capture: (row: ExecutionRow, project: ProjectHead, receipt: ExecutionReceipt) => Promise<ExecutionReceipt>,
  verifyCurrent: () => void,
  authority: WorkflowExecutionWriteScope,
) {
  authority = checkedWorkflowWriteScope(authority);
  const scope = bindWorkflowWriter(authority, verifyCurrent);
  checkProjectLiveScope(scope);
  const strict = project.summary.workflowMode === "strict_replication";
  if (strict && row.run.preset !== "replication") throw new Error("Switch the project to free mode before opening a free workflow.");
  const activate = row.run.preset === "replication" && !strict;
  const finalProject = activate ? { ...project, generation: project.generation + 1,
    summary: { ...project.summary, workflowMode: "strict_replication" as const } } : project;
  row = { ...row, execution: { generation: finalProject.generation } };
  const captureId = workflowCreationReceiptId(project.id, row.run.runId);
  const receipt = executionReceipt(captureId, await projectCommitDigest(captureId), row.run);
  await recordWorkflowGuidance(row, receipt, undefined, undefined, undefined, scope);
  const captured = await capture(row, finalProject, receipt);
  if (captured.id !== receipt.id || captured.digest !== receipt.digest ||
      !sameWorkflowValue(captured.guidanceBindings, receipt.guidanceBindings) ||
      !sameWorkflowValue(captured.guidanceCapture, receipt.guidanceCapture)) throw workflowConflict(project);
  const operation = activate ? { kind: "update", updated: Date.now(), size: { kind: "keep" },
    summary: { workflowMode: "strict_replication" } } as const : { kind: "none" } as const;
  return writeWorkflowExecution(project, previous, row, captured, operation, scope, authority.agent);
}

export type WorkflowLayoutWrite = { size: ApprovalSize; confirmExpansion: boolean };

export function workflowApprovalSize(project: ProjectHead, required: ApprovalSize, confirmExpansion: boolean): ApprovalSize {
  const size = project.summary.size;
  const axes = ["width", "height", "length"] as const;
  if (axes.some(axis => !integerInRange(required[axis], 1, Math.max(size[axis], programLimits.maxPlotAxis)))) throw new RangeError("Invalid workflow expansion size.");
  if (axes.every(axis => required[axis] <= size[axis])) return size;
  if (!confirmExpansion) throw new Error("Confirm the required expansion to approve G1.");
  const expanded = { width: Math.max(size.width, required.width), height: Math.max(size.height, required.height),
    length: Math.max(size.length, required.length) };
  if (expanded.width * expanded.height * expanded.length > programLimits.maxPlotCells) {
    throw new RangeError("The expanded project exceeds the supported build volume.");
  }
  return expanded;
}

function verifyLayoutWrite(previous: ExecutionRow | undefined, next: ExecutionRow, layoutApproval: WorkflowLayoutWrite,
  patch: ScenePatch | undefined, expanding: boolean) {
  const layout = previous?.run.currentInstance;
  if (!layout) throw new Error("Workflow layout approval requires a pending layout review.");
  const instance = workflowInstanceFor(previous.run.graph, layout);
  const auto = next.execution?.history?.at(-1)?.approval?.basis === "layout";
  const submitted = previous.run.artifacts[layout];
  const approved = next.run.artifacts[layout];
  const draft = next.run.preset === "replication" ? submitted : approved;
  if (instance.typeId !== "layout" || instance.config.scope !== "exterior" ||
      previous.run.nodes[layout].status !== "awaiting_review" || next.run.nodes[layout].status !== "succeeded" ||
      !draft || !("macro" in draft) || !sameWorkflowValue(draft.requiredBounds, layoutApproval.size) ||
      patch?.kind !== "append" || patch.edit.meta?.author !== (auto ? "agent" : "user") ||
      patch.cells.length || patch.parts.length || expanding && !patch.edit.workflow ||
      patch.edit.workflow && !sameWorkflowValue(patch.edit.workflow.macro, draft.macro) ||
      auto && !sameWorkflowValue(submitted, approved)) {
    throw new Error("Workflow expansion requires the approved exterior layout edit and its measured bounds.");
  }
}

function bindWorkflowWriter(scope: WorkflowLiveWriteScope, verifyCurrent: () => void, signal?: AbortSignal): WorkflowLiveWriteScope {
  return Object.freeze({ signal: signal ? AbortSignal.any([scope.signal, signal]) : scope.signal,
    verifyCurrent() { checkProjectLiveScope(scope); verifyCurrent(); } });
}

type Append = Extract<StudioProjectEdit, { kind: "append" }>;

async function readExactWorkflowSlot(project: ProjectHead, previous: ExecutionRow, scope: ProjectLiveScope) {
  const saved = await readWorkflowExecutionState(project.id, scope);
  const row: ExecutionRow | undefined = saved.run;
  if (!matchesSavedHead(saved.project, project) || !row || row.archived ||
      !sameProjectGuard(row.run, previous.run) || !sameWorkflowValue(row.execution?.attempt, previous.execution?.attempt)) {
    throw workflowConflict(saved.project);
  }
  return row;
}

async function prepareWorkflowAppend(context: BuildContext & ProjectSceneBinding, project: ProjectHead, previous: ExecutionRow | undefined,
  next: ExecutionRow, receipt: ExecutionReceipt, patch: ScenePatch, authority: WorkflowExecutionWriteScope, scope: ProjectLiveScope,
  layoutApproval: WorkflowLayoutWrite | undefined, plotWrite: boolean) {
  const { projectScene } = context;
  const scene = authority.scene;
  if (!projectScene || !scene || !previous || patch.kind !== "append" || !scene.overlay.belongsTo(matchingProjectHistory(project, projectScene)) ||
      scene.overlay.nextPending !== patch) throw workflowConflict(project);
  if (plotWrite) assertFreePlotScope(context);
  const size = layoutApproval && workflowApprovalSize(project, layoutApproval.size, layoutApproval.confirmExpansion);
  const expansion = size && size !== project.summary.size ? size : null;
  const durable = await readExactWorkflowSlot(project, previous, scope);
  if (layoutApproval) verifyLayoutWrite(durable, next, layoutApproval, patch, expansion !== null);
  const domain = { ...context, expandable: false, ...(expansion && { size: expansion, projectBounds: buildProjectBounds(expansion) }) };
  for (const { position } of patch.cells) assertWorkflowWrite(domain, position);
  const draft = scene.overlay.capturePendingAppend(patch);
  const edit = await scene.authorizeEdit({ change: draft.step.metadata.workflow, next, expansion }, scope);
  checkProjectLiveScope(scope);
  const operation: Append = { kind: "append", draft, updated: Date.now(),
    size: expansion ? { kind: "resize", before: project.summary.size, after: expansion } : { kind: "keep" },
    ...(project.cursor < project.latestVersion && { branchId: crypto.randomUUID() }) };
  return { operation, edit, overlay: scene.overlay };
}

/** The service stores attempt ownership and the final receipt with the same CAS as the reducer and scene. */
export async function commitWorkflowExecution(host: WorkflowHost, context: BuildContext & ProjectSceneBinding, project: WorkflowProject,
  previous: ExecutionRow | undefined, next: ExecutionRow, receipt: ExecutionReceipt,
  patch?: ScenePatch, signal?: AbortSignal, settlingFailure = false,
  onCommitted?: (write: ConfirmedSceneWrite) => void, layoutApproval?: WorkflowLayoutWrite, plotWrite = false,
  protectedScope?: WorkflowExecutionWriteScope) {
  const authority = checkedWorkflowWriteScope(protectedScope);
  if (project.id !== context.projectId || project.generation !== context.revision || project.summary.archived ||
      context.projectScene && !matchesSavedHead(context.projectScene.head, project) || layoutApproval && !patch) throw workflowConflict(project);
  const scope = settlingFailure ? workflowFailureScope(authority, project, previous, next, receipt, patch) :
    bindWorkflowWriter(authority, () => verifyWorkflowHost(host, context, signal, workflowUsesFreePlot(next.run.graph)), signal);
  checkProjectLiveScope(scope);
  if (settlingFailure && previous) await readExactWorkflowSlot(project, previous, scope);
  const append = patch && await prepareWorkflowAppend(context, project, previous, next, receipt, patch, authority, scope, layoutApproval, plotWrite);
  const settled = await writeWorkflowExecution(project, previous, next, receipt, append?.operation ?? { kind: "none" }, scope, authority.agent, append?.edit);
  if (!("durable" in settled)) {
    // A disconnected cleanup has no result-delivery authority on the original request.
    if (!settlingFailure && await readWorkflowExecutionReceipt(project.id, receipt.id, receipt.digest, scope, authority.agent)) return false;
    throw workflowConflict(project);
  }
  announceWorkflowUpdate(project.id);
  if (settlingFailure) checkProjectLiveScope(authority);
  checkProjectLiveScope(scope);
  const head = settled.input.next;
  if (patch && append && !("kind" in head)) onCommitted?.({ patch, receipt: settled.durable, head, overlay: append.overlay });
  return true;
}

export type ReferenceWriteGuard = Omit<ProjectWorkflowGuard, "expectedWorkflow"> & { expectedWorkflow: ActiveWorkflowGuard };

export type ReferenceAgentOperation = Readonly<{
  binding: NonNullable<StudioProjectWriteFacts["agent"]>;
  operation: AgentOperationResult;
  contextRevision: number;
}>;

export type ReferenceAttachResult = {
  asset: ReferenceAssetMetadata;
  generation: number;
  runVersion: number;
  replayed: boolean;
};

function advanceRun(row: ExecutionRow, head: ProjectHead) {
  const runVersion = nextWorkflowVersion(row.run.runVersion);
  return { ...row, run: { ...row.run, runVersion },
    ...(row.execution?.generation === head.generation && { execution: { ...row.execution, generation: head.generation + 1 } }) };
}

async function stageReference(session: ProjectLivePreparationSession, asset: ReferenceAsset, signal: AbortSignal) {
  const { context, previous, read, intern, pin } = await projectAttachmentStage(session, { signal });
  if (!pin) throw new Error("Attaching a reference requires a pinned project.");
  return stageProjectReferenceAppend(context, previous, asset, read, intern, signal);
}

function captureReferenceAgent(agent: ReferenceAgentOperation | undefined, operationId: string, guard: ReferenceWriteGuard) {
  if (!agent) return;
  const { binding, contextRevision, operation } = structuredClone(agent);
  readOpId(operation.receipt.opId);
  if (!binding.windowSessionId || binding.operationId !== operationId || binding.initiatingProjectId !== guard.projectId ||
      !binding.requestDigest || binding.requestDigest !== operation.digest || operation.receipt.projectId !== guard.projectId ||
      operation.receipt.scope !== "durable" || operation.receipt.status !== "committed" ||
      operation.receipt.action !== "workflow.attach_reference" || operation.receipt.before !== guard.expectedGeneration ||
      !Number.isSafeInteger(contextRevision) || contextRevision < 0) {
    throw new Error("The reference request is outside the authenticated Agent scope.");
  }
  return { binding: { ...binding, receiptOnly: true as const }, operation, contextRevision };
}

function referenceResult(digest: string, asset: ReferenceAssetMetadata, revision: number, runVersion: number, agent?: ReferenceAgentOperation) {
  return toProjectJson({ digest, asset, ...(agent && { operation: { ...agent.operation, result: {
    asset, revision, runVersion, contextRevision: agent.contextRevision,
  } } }) });
}

async function replayReference(saved: WorkflowReferenceState, guard: ReferenceWriteGuard, nodeId: string, runVersion: number,
  digest: string, scope: StudioProjectReceiptScope, expected: ProjectHead, agent: ReferenceAgentOperation | undefined, replayed: boolean) {
  const { projectReceipt: receipt } = saved;
  if (!receipt) return;
  const { projectId, opId } = scope.operation;
  const expectedWorkflow = { runId: guard.expectedWorkflow.runId, runVersion };
  if (receipt.projectId !== projectId || receipt.opId !== opId || receipt.id !== JSON.stringify([projectId, opId]) ||
      receipt.before?.generation !== guard.expectedGeneration || receipt.after?.generation !== guard.expectedGeneration + 1 ||
      receipt.createdProjectId !== undefined || !sameProjectGuard(receipt.replayGuard, expectedWorkflow) || receipt.result?.type !== 10) {
    throw projectConflict(saved.project, changed);
  }
  const head = requireCurrentReferenceProject(saved, { projectId, expectedGeneration: receipt.after.generation, expectedWorkflow });
  if (!sameProjectExpected(head, receipt.after) || expected.id !== projectId ||
      !sameProjectExpected(expected, receipt.before) && !matchesSavedHead(head, expected)) throw projectConflict(head, changed);
  const ops = await getProjectStorageOperations();
  const result = parseCanonicalJson(await ops.readReceiptResult(receipt, scope));
  if (!result || typeof result !== "object" || !("digest" in result) || result.digest !== digest) {
    throw new Error("Reference operation ID has already been used with different arguments.");
  }
  const asset = await readLastReferenceMetadata(head, scope);
  if (!asset || asset.nodeId !== nodeId) throw new Error("The committed reference attachment is missing.");
  if (!sameWorkflowValue(result, referenceResult(digest, asset, head.generation, runVersion, agent))) {
    throw new Error("The reference result does not match the published attachment or Agent request.");
  }
  await verifyPublishedRun(head, runVersion, scope, () => projectConflict(head, changed));
  return { asset, generation: head.generation, runVersion, replayed };
}

/** Publishes one reference and the advanced run atomically at the captured live head. */
export async function attachWorkflowReference(
  guard: ReferenceWriteGuard, nodeId: string, operationId: string, input: WorkflowReferenceInput,
  scope: WorkflowLiveWriteScope, expected: ProjectHead, agent?: ReferenceAgentOperation,
): Promise<ReferenceAttachResult> {
  checkProjectLiveScope(scope);
  guard = structuredClone(guard);
  if (!isReferenceIdentifier(nodeId) || typeof operationId !== "string" || !operationId.trim() ||
      new TextEncoder().encode(operationId).length > 512) throw new Error("Invalid reference attachment operation or node ID.");
  agent = captureReferenceAgent(agent, operationId, guard);
  const { bytes, metadata } = readWorkflowReferenceInput(input);
  const { projectId, expectedWorkflow, expectedGeneration } = guard;
  const runVersion = nextWorkflowVersion(expectedWorkflow.runVersion);
  const sourceDigest = referenceSha256(bytes);
  const digest = await workflowDigest({ nodeId, expectedWorkflow, expectedGeneration, metadata, source: sourceDigest });
  const opId = "workflow-reference:" + await projectCommitDigest(operationId);
  const receiptScope = workflowLiveReceiptScope(scope, projectId, opId, "workflow", agent?.binding);
  const storage = libraryStorage();
  const state = () => storage.workflowProjectState(projectId, scope, { projectReceiptScope: receiptScope });
  const replay = (saved: WorkflowReferenceState, replayed = true) => replayReference(saved, guard, nodeId, runVersion, digest, receiptScope, expected, agent, replayed);
  const saved = await state();
  const prior = await replay(saved);
  if (prior) return prior;
  const head = requireCurrentReferenceProject(saved, guard, expected);
  const row: ExecutionRow = saved.run!;
  if (row.execution?.attempt) throw new Error("Settle the running workflow attempt before attaching a reference.");
  if (row.run.preset === "replication" && workflowReferenceFor(row.run)?.approved) {
    throw new Error("Photos are frozen by G0. Reopen the reference draft in the workflow to make corrections.");
  }
  return publish(await prepareWorkflowReferenceImage(bytes, metadata, nodeId, crypto.randomUUID()));

  async function publish(asset: ReferenceAsset) {
    const ops = await getProjectStorageOperations();
    const operation: StudioProjectEdit = { kind: "update", updated: Date.now(), size: { kind: "keep" },
      stageAttachments: (session, signal) => stageReference(session, asset, signal) };
    const next = advanceRun(row, head);
    const writeScope = workflowLiveWriteScope(scope, receiptScope, head, row, "update", {
      result: referenceResult(digest, referenceAssetMetadata(asset), expectedGeneration + 1, runVersion, agent),
      sides: { checks: [{ store: "workflowRuns", id: projectId, runVersion: expectedWorkflow.runVersion }],
        rows: [{ store: "workflowRuns", id: projectId, value: next }] },
    });
    let write: PreparedProjectLiveWrite;
    try {
      write = await ops.prepareEdit(head, operation, writeScope);
    } catch (error) {
      const latest = await state();
      const winner = await replay(latest);
      if (winner) return winner;
      requireCurrentReferenceProject(latest, guard, head);
      throw error;
    }
    const result = await submitWorkflowLiveEdit(write, receiptScope, ops);
    if (result.status === "conflict" || result.status === "opIdReused" || result.status === "unknown") {
      const winner = await replay(await state());
      if (winner) return winner;
    }
    const receipt = requireProjectCommit(result, write.input, changed);
    const settled = await state();
    if (settled.projectReceipt?.digest !== receipt.digest) throw projectConflict(settled.project, changed);
    const attached = await replay(settled, result.status !== "committed");
    if (!attached) throw projectConflict(settled.project, changed);
    return attached;
  }
}

/** Human-only entrypoint for switching the durable project mode, including after archiving a run. */
export async function switchProjectWorkflowMode(
  guard: ProjectWorkflowGuard, mode: ProjectWorkflowMode, scope: WorkflowLiveWriteScope, expected: ProjectHead,
): Promise<ProjectHead> {
  checkProjectLiveScope(scope);
  guard = structuredClone(guard);
  if (!isProjectWorkflowMode(mode)) throw new Error("Unknown project workflow mode.");
  const { projectId, expectedWorkflow } = guard;
  const storage = libraryStorage();
  const saved = await storage.workflowProjectState(projectId, scope);
  const head = requireCurrentReferenceProject(saved, guard, expected);
  if ((head.summary.workflowMode ?? "free") === mode) return head;
  const row: ExecutionRow | undefined = saved.run;
  if (row?.execution?.attempt && expectedWorkflow) throw new Error("Settle the running workflow attempt before changing mode.");
  const receiptScope = workflowLiveReceiptScope(scope, projectId, crypto.randomUUID(), "user");
  const next = expectedWorkflow && advanceRun(row!, head);
  const ops = await getProjectStorageOperations();
  const operation: StudioProjectEdit = { kind: "update", updated: Date.now(), size: { kind: "keep" }, summary: { workflowMode: mode } };
  const writeScope = workflowLiveWriteScope(scope, receiptScope, head, row, "update", next ? { sides: {
    checks: [{ store: "workflowRuns", id: projectId, runVersion: expectedWorkflow!.runVersion }],
    rows: [{ store: "workflowRuns", id: projectId, value: next }],
  } } : {});
  const write = await ops.prepareEdit(head, operation, writeScope);
  const receipt = requireProjectCommit(await submitWorkflowLiveEdit(write, receiptScope, ops), write.input, changed);
  const published = await storage.workflowProjectState(projectId, scope);
  if (!published.project || !receipt.after || "kind" in write.input.next || !matchesSavedHead(published.project, write.input.next) ||
      published.project.summary.workflowMode !== mode || published.run?.run.runVersion !== (next || row)?.run.runVersion) {
    throw projectConflict(published.project, changed);
  }
  return published.project;
}
