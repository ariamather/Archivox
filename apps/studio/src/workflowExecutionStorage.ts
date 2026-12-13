import { sameWorkflowValue } from "../../../packages/core/src/workflowGeometry.ts";
import { integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import type { SceneHistory, ScenePatch } from "../../../packages/core/src/index.ts";
import { workflowInstanceFor } from "../../../packages/core/src/workflowGraph.ts";
import type { WorkflowCommitNode, WorkflowNodeId, WorkflowRun } from "../../../packages/core/src/workflow.ts";
import type { BuildContext } from "./buildContext.ts";
import { assertWorkflowWrite } from "@voxel/workflow-kernel/agentProgramsV2Model";
import { programLimits } from "@voxel/workflow-kernel/agentProgramsModel";
import { buildProjectBounds } from "../../../packages/agent-tools/src/build-edit.ts";
import { libraryStorage } from "./libraryStorage.ts";
import { projectCommitDigest, projectHeadToken, type ProjectHead } from "./projectPersistenceProtocol.ts";
import { admitProjectEdit } from "./projectPersistenceAdmission.ts";
import { confirmedProjectHistory, patchMutation, prepareProjectWriteAsync, projectConflict, projectHeadAfterWrite, requireProjectCommit,
  sameProjectScene, submitProjectWrite, type ConfirmedSceneWrite, type ProjectSceneBinding } from "./projectWriteSet.ts";
import { workflowUsesFreePlot } from "./workflowBuildScope.ts";
import { assertFreePlotScope } from "./workflowFreePlot.ts";
import type { WorkflowHost } from "./workflowEndpoint.ts";
import type { WorkflowAutomaticApproval } from "./workflowApprovalAuthority.ts";
import { recordWorkflowGuidance } from "./workflowGuidanceBinding.ts";
import type { StoredWorkflowReceipt, StoredWorkflowRun } from "./workflowRunState.ts";

export type WorkflowProject = ProjectHead;
export type PersistentWorkflowHost = WorkflowHost & {
  refresh(projectId: string, change?: ConfirmedSceneWrite): Promise<void>;
};

export interface WorkflowAttempt {
  operation: string;
  caller: string;
  nodeId: WorkflowNodeId;
}

export interface WorkflowAcceptance {
  candidateId: string;
  marker: string;
  generation: number;
  verdict: "pass";
  approval?: WorkflowAutomaticApproval;
}

export interface WorkflowExecutionState {
  generation: number;
  attempt?: WorkflowAttempt;
  feedback?: Partial<Record<WorkflowNodeId, string>>;
  accepted?: Partial<Record<WorkflowCommitNode, WorkflowAcceptance>>;
  /** Workflow-owned scene edits retained at or below the current cursor. */
  history?: { nodeId: WorkflowNodeId; marker: string; position: number; reverted?: true; approval?: WorkflowAutomaticApproval }[];
}

export type ExecutionRow = StoredWorkflowRun & { execution?: WorkflowExecutionState };
export type ExecutionReceipt = StoredWorkflowReceipt & { result?: Record<string, unknown>;
  operation?: import("./storage.ts").AgentOperationResult };

export function checkedWorkflowReceipt<T extends Pick<ExecutionReceipt, "digest"> | undefined>(receipt: T, digest: string): T {
  if (receipt && receipt.digest !== digest) throw new Error("Workflow operation ID has already been used with different arguments.");
  return receipt;
}

const conflictMessage = "Workflow or project changed. Read the current run and build context before retrying.";
export const workflowConflict = (project?: ProjectHead) => projectConflict(project, conflictMessage);
export const workflowMarker = (history: Pick<SceneHistory, "entryMeta" | "version" | "revision">) =>
  history.entryMeta(history.version)?.marker ?? `checkpoint:${history.revision}:${history.version}`;

/** A renovation can inherit the lock from a committed scene, including one with an archived workflow. */
export function workflowExistingShell(history: SceneHistory): string | null {
  const { macro, shellLock, ownership } = history.workflowState();
  if (!macro || !shellLock?.partIds.length) return null;
  const guides = new Set(macro.guides.map(guide => guide.guideId));
  const locked = new Set(shellLock.partIds);
  const exterior = new Set(ownership.filter(part => locked.has(part.partId) && guides.has(part.guideId)).map(part => part.partId));
  if (exterior.size !== locked.size) return null;
  for (const part of ownership) for (const { start, length, state, under } of part.spans) {
    const ownsShell = exterior.has(part.partId) || under.some(layer => layer.partId && exterior.has(layer.partId) && layer.state !== "minecraft:air");
    if (!ownsShell || state === "minecraft:air") continue;
    for (let x = start.x; x < start.x + length; x++) {
      if (history.blockAt({ x, y: start.y, z: start.z })?.state === state) return shellLock.baseMarker;
    }
  }
  return null;
}

export function verifyWorkflowHost(host: WorkflowHost, context: BuildContext, signal?: AbortSignal, checkCanvas = false) {
  signal?.throwIfAborted();
  const active = host.read();
  if (active.finished) throw new Error("The workflow requires a live, writable project.");
  const bindings = ["projectId", "revision", "contextRevision", "blockCatalog", "writeRange", "writeMask"] as const;
  const canvas = ["canvasRange", "canvasMask", "sharedSelection"] as const;
  const keys = checkCanvas ? [...bindings, ...canvas] : bindings;
  if (keys.some(key => active[key] !== context[key])) throw workflowConflict();
  host.verify(context);
}

export async function readWorkflowExecutionState(projectId: string, receiptId?: string, viewId?: string) {
  return libraryStorage().workflowProjectState(projectId, receiptId, viewId);
}

export function loadWorkflowProject(saved: Awaited<ReturnType<typeof readWorkflowExecutionState>>, projectId: string): WorkflowProject {
  if (!saved.project || saved.project.summary.archived || saved.project.id !== projectId) throw new Error("Workflow project is unavailable or archived.");
  return saved.project;
}

let updates: BroadcastChannel | undefined;
export function announceWorkflowUpdate(projectId: string) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("voxel-workflow-update", { detail: { projectId } }));
  if (typeof BroadcastChannel !== "undefined") {
    updates ??= new BroadcastChannel("voxel-workflow-update");
    updates.postMessage({ projectId });
  }
}

export function executionReceipt(id: string, digest: string, run: WorkflowRun, result?: Record<string, unknown>): ExecutionReceipt {
  // Native storage verifies that the receipt and run describe the same transaction.
  return { id, digest, run, result };
}

/** Settle the opening receipt against the same project and run that supplied its snapshot. */
export async function commitWorkflowRunCreation(
  project: ProjectHead, previous: ExecutionRow | undefined, row: ExecutionRow,
  capture: (row: ExecutionRow, project: ProjectHead, receipt: ExecutionReceipt) => Promise<ExecutionReceipt>,
  verifyCurrent: () => void,
) {
  const strict = project.summary.workflowMode === "strict_replication";
  if (strict && row.run.preset !== "replication") throw new Error("Switch the project to free mode before opening a free workflow.");
  const activate = row.run.preset === "replication" && !strict;
  const finalProject = activate ? { ...project, generation: project.generation + 1,
    summary: { ...project.summary, workflowMode: "strict_replication" as const } } : project;
  row = { ...row, execution: { generation: finalProject.generation } };
  const captureId = workflowCreationReceiptId(project.id, row.run.runId);
  const receipt = executionReceipt(captureId, await projectCommitDigest(captureId), row.run);
  await recordWorkflowGuidance(row, receipt);
  const captured = await capture(row, finalProject, receipt);
  const write = await prepareProjectWriteAsync({
    projectId: project.id, opId: "workflow-opening:" + receipt.digest, expected: projectHeadToken(project),
    writeOrigin: "workflow", expectedWorkflow: null,
    mutation: activate ? { kind: "update", updated: Date.now(), summary: { workflowMode: "strict_replication" } } : { kind: "none" },
    checks: [{ store: "workflowRuns", id: project.id, runVersion: previous?.run.runVersion ?? null },
      { store: "workflowReceipts", id: receipt.id, generation: null }],
  }, [{ store: "workflowRuns", id: project.id, value: row }, { store: "workflowReceipts", id: receipt.id, value: captured }]);
  const result = await submitProjectWrite(write, verifyCurrent);
  return { result, captured };
}

export const workflowCreationReceiptId = (projectId: string, key: string) =>
  JSON.stringify([projectId, "workflow-create:" + key]);

type ApprovalSize = ProjectHead["summary"]["size"];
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

function verifyPlotWrite(context: BuildContext, plotWrite: boolean) {
  if (plotWrite) assertFreePlotScope(context);
}

/** The service stores attempt ownership and the final receipt with the same CAS as the reducer and scene. */
export async function commitWorkflowExecution(host: WorkflowHost, context: BuildContext & ProjectSceneBinding, project: WorkflowProject,
  previous: ExecutionRow | undefined, next: ExecutionRow, receipt: ExecutionReceipt,
  patch?: ScenePatch, signal?: AbortSignal, settlingFailure = false,
  onCommitted?: (write: ConfirmedSceneWrite) => void, layoutApproval?: WorkflowLayoutWrite, plotWrite = false) {
  if (project.id !== context.projectId || project.generation !== context.revision || project.summary.archived ||
      context.projectScene && !sameProjectScene(context.projectScene.head, project)) throw workflowConflict(project);
  const size = layoutApproval && workflowApprovalSize(project, layoutApproval.size, layoutApproval.confirmExpansion);
  const summary = size && size !== project.summary.size ? { size } : undefined;
  if (layoutApproval) verifyLayoutWrite(previous, next, layoutApproval, patch, summary !== undefined);
  if (patch) {
    verifyPlotWrite(context, plotWrite);
    const scope = { ...context, expandable: false, ...(summary && { size: summary.size, projectBounds: buildProjectBounds(summary.size) }) };
    for (const { position } of patch.cells) assertWorkflowWrite(scope, position);
    await admitProjectEdit(project, await confirmedProjectHistory(project, context.projectScene), patch, { size });
  }
  if (next.execution && next.execution.generation !== project.generation + Number(!!patch)) throw workflowConflict(project);
  const updated = Date.now();
  const write = await prepareProjectWriteAsync({
    projectId: project.id, opId: "workflow-execution:" + await projectCommitDigest(receipt.id), expected: projectHeadToken(project),
    writeOrigin: "workflow", mutation: patch ? patchMutation(project, patch, { updated, summary }) : { kind: "none" },
    checks: [
      { store: "workflowRuns", id: project.id, runVersion: previous?.run.runVersion ?? null },
      { store: "workflowReceipts", id: receipt.id, generation: null },
    ],
  }, [{ store: "workflowRuns", id: project.id, value: next }, { store: "workflowReceipts", id: receipt.id, value: receipt }]);
  // This CAS can also release our exact attempt after the caller disconnects or changes scope.
  const verify = patch || !settlingFailure ? () => verifyWorkflowHost(host, context, signal, workflowUsesFreePlot(next.run.graph)) : undefined;
  verify?.();
  const result = await submitProjectWrite(write, verify);
  if (result.status === "conflict" || result.status === "opIdReused") {
    const winner = await libraryStorage().get("workflowReceipts", receipt.id);
    if (checkedWorkflowReceipt(winner, receipt.digest)) return false;
  }
  const durable = requireProjectCommit(result, conflictMessage);
  if (patch) onCommitted?.({ patch, receipt: durable, head: projectHeadAfterWrite(project, durable, { patch, summary, updated }) });
  announceWorkflowUpdate(project.id);
  return true;
}
