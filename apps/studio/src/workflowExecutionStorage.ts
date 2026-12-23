import type { AgentOperationResult } from "./projectStore/agentWrites.ts";
import {
  type StudioProjectWriteFacts, type StudioProjectReceiptScope, type ProjectLiveScope, workflowLiveReceiptScope,
  projectDocumentScope, checkProjectLiveScope,
} from "./projectStore/scope.ts";
import { projectCommitDigest } from "./projectPersistenceProtocol.ts";
import { workflowDigest, type StoredWorkflowRun, type StoredWorkflowReceipt } from "./workflowRunState.ts";
import type { StudioProjectOperations } from "./projectStore/operations.ts";
import { type ProjectCommitReceipt, workflowExecutionResult, type ProjectHead } from "./projectStore/records.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowGeometry.ts";
import { parseCanonicalJson } from "../../../packages/project-file/src/v6Records.ts";
import { getProjectStorageOperations } from "./projectStore/binding.ts";
import type { WorkflowHost } from "./workflowEndpoint.ts";
import type { BuildContext } from "./buildContext.ts";
import { type ConfirmedSceneWrite, projectConflict } from "./projectWriteSet.ts";
import type { WorkflowNodeId, WorkflowCommitNode, WorkflowRun } from "../../../packages/core/src/workflow.ts";
import type { WorkflowAutomaticApproval } from "./workflowApprovalAuthority.ts";
import type { WorkflowUnitCandidates } from "./workflowUnitCandidates.ts";
import type { SceneHistory } from "../../../packages/core/src/index.ts";
import { libraryStorage } from "./libraryStorage.ts";

export type WorkflowExecutionAgent = NonNullable<StudioProjectWriteFacts["agent"]>;

const digestPattern = /^[a-f0-9]{64}$/u;

const namespacedOperation = /^op:[a-f0-9]{64}$/u;

export function workflowExecutionReceiptKey(projectId: string, id: string) {
  const parts: unknown = JSON.parse(id);
  if (!Array.isArray(parts) || parts.length !== 2 || parts[0] !== projectId || typeof parts[1] !== "string" ||
      id !== JSON.stringify(parts) || !/^workflow-(?:create|start|final):.+$/u.test(parts[1])) throw new Error("Invalid workflow receipt key.");
  return parts[1];
}

export async function workflowExecutionOpId(projectId: string, id: string, digest: string) {
  const key = workflowExecutionReceiptKey(projectId, id);
  if (!digestPattern.test(digest)) throw new Error("Invalid workflow receipt digest.");
  return key.startsWith("workflow-create:") ? "workflow-opening:" + digest : "workflow-execution:" + await projectCommitDigest(id);
}

export function captureWorkflowExecutionActor(projectId: string, agent?: WorkflowExecutionAgent): WorkflowExecutionAgent | undefined {
  if (!agent) return;
  const { initiatingProjectId, operationId, requestDigest, windowSessionId } = agent;
  if (initiatingProjectId !== projectId || !namespacedOperation.test(operationId) || !windowSessionId ||
      !requestDigest || !digestPattern.test(requestDigest)) {
    throw new Error("This workflow operation has no matching authenticated Agent binding.");
  }
  return Object.freeze({ initiatingProjectId, operationId, requestDigest, windowSessionId, receiptOnly: true });
}

export async function checkWorkflowExecutionActor(projectId: string, row: ExecutionReceipt, agent?: WorkflowExecutionAgent) {
  const key = workflowExecutionReceiptKey(projectId, row.id);
  const { operation } = row;
  if (!operation && !agent) return;
  const denied = () => { throw new Error("The workflow receipt is outside the authenticated Agent scope."); };
  if (!agent) return denied();
  const opening = key.startsWith("workflow-create:");
  const claimed = key.startsWith("workflow-start:");
  const expectedKey = opening ? "workflow-create:" + agent.operationId :
    (claimed ? "workflow-start:" : "workflow-final:") + await workflowDigest(agent.operationId);
  if (key !== expectedKey) return denied();
  if (claimed && !operation) return;
  const receipt = operation?.receipt;
  if (claimed || !receipt || operation?.digest !== agent.requestDigest || receipt.projectId !== projectId) return denied();
}

export async function verifyWorkflowExecutionResult(ops: StudioProjectOperations, receipt: ProjectCommitReceipt,
  scope: StudioProjectReceiptScope, expected: Awaited<ReturnType<typeof workflowExecutionResult>>) {
  const { projectId, opId } = scope.operation;
  if (receipt.projectId !== projectId || receipt.opId !== opId || receipt.id !== JSON.stringify([projectId, opId]) ||
      receipt.result?.type !== 10) throw workflowConflict();
  const raw = await ops.readReceiptResult(receipt, scope);
  scope.signal.throwIfAborted();
  if (!sameWorkflowValue(parseCanonicalJson(raw), expected)) throw new Error("Workflow receipt result does not match its committed side row.");
}

/** Return a durable domain receipt only after the ledger and original request authorize delivery. */
export async function readWorkflowExecutionReceipt(projectId: string, id: string, digest: string,
  scope: ProjectLiveScope, agent?: WorkflowExecutionAgent, origin: "workflow" | "user" = "workflow"): Promise<ExecutionReceipt | undefined> {
  scope.signal.throwIfAborted();
  const key = workflowExecutionReceiptKey(projectId, id);
  if (origin !== "workflow" && (origin !== "user" || agent || !key.startsWith("workflow-final:"))) throw workflowConflict();
  const actor = captureWorkflowExecutionActor(projectId, agent);
  const opId = await workflowExecutionOpId(projectId, id, digest);
  const receiptScope = workflowLiveReceiptScope(scope, projectId, opId, origin, actor);
  const ops = await getProjectStorageOperations();
  const saved = await ops.sides.workflowProjectState(projectId, scope, { receiptId: id, projectReceiptScope: receiptScope });
  receiptScope.signal.throwIfAborted();
  if (!saved.receipt && !saved.projectReceipt) return;
  if (!saved.projectReceipt || !saved.receipt || saved.receipt.id !== id || saved.receipt.run.projectId !== projectId) {
    throw workflowConflict(saved.project);
  }
  const row: ExecutionReceipt = saved.receipt;
  if (row.run.runId !== saved.projectReceipt.replayGuard?.runId || row.run.runVersion !== saved.projectReceipt.replayGuard?.runVersion ||
      saved.projectReceipt.replayGuard.archived) throw workflowConflict(saved.project);
  await checkWorkflowExecutionActor(projectId, row, actor);
  await verifyWorkflowExecutionResult(ops, saved.projectReceipt, receiptScope, await workflowExecutionResult(row));
  return checkedWorkflowReceipt(row, digest);
}

export function workflowReadScope(host: WorkflowHost, context: BuildContext, signal?: AbortSignal) {
  return projectDocumentScope({ signal: signal ?? new AbortController().signal, verifyCurrent: () => verifyWorkflowHost(host, context, signal) });
}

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
  unitCandidates?: WorkflowUnitCandidates;
  attempt?: WorkflowAttempt;
  feedback?: Partial<Record<WorkflowNodeId, string>>;
  accepted?: Partial<Record<WorkflowCommitNode, WorkflowAcceptance>>;
  /** Workflow-owned scene edits retained at or below the current cursor. */
  history?: { nodeId: WorkflowNodeId; marker: string; position: number; reverted?: true; approval?: WorkflowAutomaticApproval }[];
}

export type ExecutionRow = StoredWorkflowRun & { execution?: WorkflowExecutionState };

export type ExecutionReceipt = StoredWorkflowReceipt & { result?: Record<string, unknown>;
  operation?: import("./projectStore/agentWrites.ts").AgentOperationResult };

export function checkedWorkflowReceipt<T extends Pick<ExecutionReceipt, "digest"> | undefined>(receipt: T, digest: string): T {
  if (receipt && receipt.digest !== digest) throw new Error("Workflow operation ID has already been used with different arguments.");
  return receipt;
}

const conflictMessage = "Workflow or project changed. Read the current run and build context before retrying.";

export const workflowConflict = (project?: ProjectHead, cause?: unknown) => projectConflict(project, conflictMessage, cause);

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

export async function readWorkflowExecutionState(projectId: string, scope: ProjectLiveScope, receiptId?: string, viewId?: string) {
  checkProjectLiveScope(scope);
  return libraryStorage().workflowProjectState(projectId, scope, { receiptId, viewId });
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

export const workflowCreationReceiptId = (projectId: string, key: string) =>
  JSON.stringify([projectId, "workflow-create:" + key]);

export type ApprovalSize = ProjectHead["summary"]["size"];
