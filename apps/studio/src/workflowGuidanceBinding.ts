import { builtinGuidanceSkills, resolveNodeGuidanceDraft } from "../../../packages/core/src/skills/builtins.ts";
import { assembleGuidance, guidanceDigest, type GuidancePackage } from "../../../packages/core/src/skills/guidance.ts";
import type { WorkflowRun } from "../../../packages/core/src/workflow.ts";
import { label, readSha256, record } from "../../../packages/core/src/workflowGeometry.ts";
import { workflowGraphMembers, workflowInstanceFor, type WorkflowInstanceId } from "../../../packages/core/src/workflowGraph.ts";
import { integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import { libraryStorage } from "./libraryStorage.ts";
import { type ProjectLiveScope, checkProjectLiveScope } from "./projectStore/scope.ts";
import { readGuidanceState } from "./skills/storage.ts";
import type { StoredWorkflowReceipt, StoredWorkflowRun } from "./workflowRunState.ts";

export type GuidanceBinding = { captureReceiptId: string; guidanceHash: string };
export type GuidanceBindings = Partial<Record<WorkflowInstanceId, GuidanceBinding>>;
export type GuidanceCapture = Partial<Record<WorkflowInstanceId, GuidancePackage>>;

function nodeEntry<T>(entries: Partial<Record<WorkflowInstanceId, T>> | undefined, id: WorkflowInstanceId): T | undefined {
  return Object.getOwnPropertyDescriptor(entries ?? {}, id)?.value as T | undefined;
}

function graphMembers(run: WorkflowRun) {
  return workflowGraphMembers(run.graph);
}

/** Capture new members and explicit restarts in the same CAS as the run that refers to them. */
export async function recordWorkflowGuidance(row: StoredWorkflowRun, receipt: StoredWorkflowReceipt,
  previous: StoredWorkflowRun | undefined, actingNode: WorkflowInstanceId | undefined, restartTarget: WorkflowInstanceId | undefined,
  scope: ProjectLiveScope) {
  checkProjectLiveScope(scope);
  const members = graphMembers(row.run);
  const before = previous && new Set(graphMembers(previous.run));
  const targets = new Set(members.filter(id => !before?.has(id)));
  if (restartTarget !== undefined) targets.add(restartTarget);
  if (row.guidanceBindings) {
    const active = new Set(members);
    row.guidanceBindings = Object.fromEntries(Object.entries(row.guidanceBindings).filter(([id]) => active.has(id)));
  }
  if (targets.size) {
    const { nodes, blobs } = await readGuidanceState(row.run.projectId, false, scope);
    scope.signal.throwIfAborted();
    const builtins = await builtinGuidanceSkills();
    checkProjectLiveScope(scope);
    const captured = await Promise.all(Array.from(targets, async id => {
      const { typeId } = workflowInstanceFor(row.run.graph, id);
      const guidance = assembleGuidance(id, resolveNodeGuidanceDraft(nodes, id, typeId, builtins), blobs);
      return { id, guidance, binding: { captureReceiptId: receipt.id, guidanceHash: await guidanceDigest(guidance) } };
    }));
    checkProjectLiveScope(scope);
    receipt.guidanceCapture = Object.fromEntries(captured.map(({ id, guidance }) => [id, guidance]));
    receipt.guidanceBindings = Object.fromEntries(captured.map(({ id, binding }) => [id, binding]));
    row.guidanceBindings = { ...row.guidanceBindings, ...receipt.guidanceBindings };
  }
  // Ordinary receipts carry the acting node's reference without copying its private guidance.
  if (actingNode === undefined || restartTarget !== undefined) return;
  const binding = nodeEntry(row.guidanceBindings, actingNode);
  if (binding !== undefined) receipt.guidanceBindings = { ...receipt.guidanceBindings, [actingNode]: binding };
}

export async function frozenNodeGuidance(projectId: string, runId: string, runVersion: number,
  nodeId: WorkflowInstanceId, binding: unknown, scope: ProjectLiveScope): Promise<GuidancePackage> {
  checkProjectLiveScope(scope);
  if (binding === undefined) return assembleGuidance(nodeId, undefined, {});
  const fields = record(binding, "guidanceBinding", ["captureReceiptId", "guidanceHash"]);
  const receiptId = label(fields.captureReceiptId, "guidanceBinding.captureReceiptId", 8192);
  const hash = readSha256(fields.guidanceHash, "guidanceBinding.guidanceHash");
  const receipt = await libraryStorage().get("workflowReceipts", receiptId, scope, { projectId });
  scope.signal.throwIfAborted();
  const capture = nodeEntry(receipt?.guidanceCapture, nodeId);
  const origin = receipt?.run;
  if (receipt?.id !== receiptId || origin?.projectId !== projectId || origin.runId !== runId ||
      !integerInRange(runVersion, 1) || !integerInRange(origin.runVersion, 1, runVersion) || capture?.nodeId !== nodeId) {
    throw new Error("找不到此节点在当前工作流中冻结的指令版本。");
  }
  if (await guidanceDigest(capture) !== hash) throw new Error("节点指令快照校验失败。");
  scope.signal.throwIfAborted();
  return capture;
}
