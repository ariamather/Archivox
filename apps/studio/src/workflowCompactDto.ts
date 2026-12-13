import type { runInspectionVerdict, WorkflowInspectionReport, WorkflowNodeState, WorkflowWaivableFinding } from "../../../packages/core/src/workflow.ts";
import type { NodeInstance, WorkflowNodeAgentContract } from "../../../packages/core/src/workflowModules/types.ts";
import { workflowViewLimit } from "@voxel/workflow-kernel/workflowViewLimit";
import type { AvailableCommand, WorkflowStep } from "./workflowCommandDispatcher.ts";
import { boundedWorkflowMessage } from "./workflowStepRecovery.ts";

export type WorkflowDeltaOrigin = {
  runVersion: number;
  graphFingerprint: string;
  nodes: { id: string; state: string; artifact?: string }[];
};

type DeltaNode = Pick<WorkflowNodeState, "status" | "attempt"> & { id: string };

export function workflowCompactDelta(step: WorkflowStep, before: WorkflowDeltaOrigin, after: WorkflowDeltaOrigin,
  displayNode: (id: string) => DeltaNode) {
  const oldNodes = new Map(before.nodes.map(node => [node.id, node]));
  const changedNodes: DeltaNode[] = [];
  const changedArtifactNodeIds: string[] = [], removedArtifactNodeIds: string[] = [];
  for (const { id, state, artifact } of after.nodes) {
    const old = oldNodes.get(id);
    if (old?.state !== state) changedNodes.push(displayNode(id));
    if (old?.artifact !== artifact) (artifact === undefined ? removedArtifactNodeIds : changedArtifactNodeIds).push(id);
    oldNodes.delete(id);
  }
  const removedNodeIds = [...oldNodes.keys()];
  for (const node of oldNodes.values()) if (node.artifact !== undefined) removedArtifactNodeIds.push(node.id);
  const { nodeId, action, input: { operation } } = step;
  return { nodeId, action, ...(typeof operation === "string" && { operation }),
    fromRunVersion: before.runVersion, toRunVersion: after.runVersion, changedNodes,
    ...(removedNodeIds.length > 0 && { removedNodeIds }),
    ...(changedArtifactNodeIds.length > 0 && { changedArtifactNodeIds }),
    ...(removedArtifactNodeIds.length > 0 && { removedArtifactNodeIds }),
    ...(before.graphFingerprint !== after.graphFingerprint && { graphChanged: true }) };
}

export function workflowCompactReview(report: WorkflowInspectionReport, findings: readonly WorkflowWaivableFinding[],
  verdict: ReturnType<typeof runInspectionVerdict>) {
  const findingIds = new Map(findings.map(({ issueIndex, findingId }) => [issueIndex, findingId]));
  const blocking: number[] = [], other: number[] = [];
  for (const [index, issue] of report.issues.entries()) {
    const selected = issue.severity === "error" ? blocking : other;
    if (selected.length < 3) selected.push(index);
    if (blocking.length === 3) break;
  }
  const issues = [...blocking, ...other]
    .slice(0, 3)
    .map(index => {
      const { rule, severity, repairNode, partId, bounds } = report.issues[index];
      const findingId = findingIds.get(index);
      return { rule, severity, repairNode, ...(partId !== undefined && { partId }),
        ...(bounds && { bounds }), ...(findingId && { findingId }) };
    });
  return { nodeId: report.nodeId, candidateId: report.candidateId, verdict, coverage: report.coverage, issues, issueCount: report.issues.length,
    viewIds: [...new Set(report.views.slice(0, workflowViewLimit).map(({ viewId }) => viewId))] };
}

type CompactNode = Pick<NodeInstance, "id" | "typeId"> & Pick<WorkflowNodeState, "status" | "attempt"> & {
  config?: Partial<NodeInstance["config"]>;
};
type CompactRun = {
  runId: string;
  runVersion: number;
  graphFingerprint: string;
  candidateId?: string;
  currentInstance: string | null;
  current: { instance: NodeInstance; state: WorkflowNodeState } | null;
  availableCommands: AvailableCommand[];
  nodeContract: WorkflowNodeAgentContract | null;
};

function workflowCompactNode(instance: NodeInstance, state: WorkflowNodeState, capture: (node: CompactNode) => void): CompactNode {
  const { id, typeId, config } = instance;
  const { status, attempt } = state;
  const node = { id, typeId, config, status, attempt };
  capture(node);
  return node;
}

export function workflowCompactDto(projectId: string, revision: number, contextRevision: number, status: string, active: CompactRun | null,
  extra: { delta?: ReturnType<typeof workflowCompactDelta>; review?: Record<string, unknown>; stopReason?: Record<string, unknown>; error?: Record<string, unknown>; inputError?: Record<string, unknown> } = {},
  receipt?: object, requestedNodeId?: string) {
  let node: CompactNode | undefined;
  const capture = (current: CompactNode) => { node = current; };
  const run = active && {
    runId: active.runId, runVersion: active.runVersion, graphFingerprint: active.graphFingerprint,
    currentInstance: active.currentInstance, candidateId: active.candidateId,
    currentNode: active.current ? workflowCompactNode(active.current.instance, active.current.state, capture) : null,
    availableCommands: active.availableCommands, nodeContract: structuredClone(active.nodeContract),
  };
  return compactBudget({ status, revision, contextRevision, guards: { projectId, revision, contextRevision }, run, ...structuredClone(extra) },
    node, receipt, requestedNodeId);
}

const receiptBytes = 12_288;
const encoder = new TextEncoder();
type CompactReply = {
  run: { currentInstance: string | null; availableCommands: AvailableCommand[]; nodeContract: WorkflowNodeAgentContract | null } | null;
  delta?: ReturnType<typeof workflowCompactDelta>;
  review?: Record<string, unknown>; error?: Record<string, unknown>; inputError?: Record<string, unknown>; stopReason?: Record<string, unknown>;
  truncated?: true; counts?: Record<string, number>; details?: { tool: "workflow.get"; scope?: "snapshot"; args?: { compact: false }; instructions?: string };
};

function omitInputExamples(contract: WorkflowNodeAgentContract) {
  const requiredInput = <T extends Pick<WorkflowNodeAgentContract, "required" | "exampleInput" | "optional" | "source">>(input: T) => {
    const { exampleInput: _example, optional: _optional, source: _source, ...rules } = input;
    return rules;
  };
  const { hint: _hint, approve, rerun, shellReview, ...base } = contract;
  return { ...requiredInput(base), ...(approve && { approve: requiredInput(approve) }),
    ...(rerun && { rerun: requiredInput(rerun) }), ...(shellReview && { shellReview: requiredInput(shellReview) }) };
}

function trimDelta(value: CompactReply, counts: Record<string, number>) {
  if (!value.delta) return;
  const { changedNodes, removedNodeIds, changedArtifactNodeIds, removedArtifactNodeIds, ...transition } = value.delta;
  Object.assign(counts, { changedNodes: changedNodes.length, removedNodes: removedNodeIds?.length ?? 0,
    changedArtifacts: changedArtifactNodeIds?.length ?? 0, removedArtifacts: removedArtifactNodeIds?.length ?? 0 });
  value.delta = { ...transition, changedNodes: [] };
}

function trimEvidence(value: CompactReply, counts: Record<string, number>) {
  if (!value.review) return;
  for (const name of ["checks", "refIds", "criticRefIds"]) {
    const items = value.review[name];
    if (!Array.isArray(items)) continue;
    counts[name] = items.length;
    value.review[name] = [];
  }
}

function trimReviewSamples(value: CompactReply, counts: Record<string, number>) {
  if (!value.review) return;
  for (const name of ["viewIds", "issues"]) {
    const items = value.review[name];
    if (!Array.isArray(items)) continue;
    counts[name] = items.length;
    value.review[name] = [];
  }
}

function trimOptionalContract(run: NonNullable<CompactReply["run"]>, counts: Record<string, number>) {
  const contract = run.nodeContract;
  if (!contract) return;
  const { styleReference, buildScope } = contract;
  if (styleReference) {
    counts.styleCues = styleReference.cues.length;
    counts.styleReferences = styleReference.references.length;
    contract.styleReference = { references: styleReference.references, cues: [] };
  }
  if (buildScope) {
    counts.guideRanges = buildScope.guides.length;
    const guide = buildScope.guides.find(item => item.guideId === buildScope.defaultGuideId);
    contract.buildScope = { defaultGuideId: buildScope.defaultGuideId, guides: guide ? [guide] : [] };
  }
}

function trimNodeConfig(node: CompactNode | undefined, counts: Record<string, number>) {
  if (!node?.config) return;
  const config = Object.entries(node.config);
  const retained = config.filter(([, value]) => value === null || typeof value !== "object");
  for (const [field, value] of config) if (Array.isArray(value)) counts["config." + field] = value.length;
  counts.configFields = config.length - retained.length;
  node.config = Object.fromEntries(retained) as CompactNode["config"];
}

function trimProblemMessages(reply: CompactReply) {
  for (const problem of [reply.error, reply.inputError, reply.stopReason]) {
    if (typeof problem?.message === "string") problem.message = boundedWorkflowMessage(problem.message, 1024);
  }
}

function trimToRequiredFields(reply: CompactReply, node?: CompactNode) {
  if (node) delete node.config;
  const contract = reply.run?.nodeContract;
  if (contract) {
    delete contract.styleReference;
    contract.buildScope?.guides.splice(0);
  }
  const shell = reply.review?.shellConflictDiff as { samples?: unknown[] } | undefined;
  if (shell) delete shell.samples;
}

function trimCommands(run: NonNullable<CompactReply["run"]>, counts: Record<string, number>, requestedNodeId?: string) {
  const { currentInstance, availableCommands } = run;
  const selected = [currentInstance, requestedNodeId];
  const focused = (command: AvailableCommand) => selected.includes(command.nodeId);
  const current = availableCommands.filter(focused);
  const repair = availableCommands.find(command => command.action === "rerun" && !focused(command));
  counts.availableCommands = availableCommands.length;
  run.availableCommands = repair ? [...current, repair] : current;
}

function omitOversizedPartSelection(reply: CompactReply, counts: Record<string, number>, fits: () => boolean) {
  if (fits()) return true;
  const contract = reply.run?.nodeContract;
  if (!contract?.stalePartIds) return false;
  counts.stalePartIds = contract.stalePartIds.length;
  delete contract.stalePartIds;
  reply.details = { ...compactDetailsLink(reply), args: { compact: false },
    instructions: "Read all run.nodeContract.stalePartIds from the full current node before building. Verify the run version and submit only the complete selected jobs." };
  return fits();
}

function compactBudget<T extends CompactReply>(reply: T, node?: CompactNode, receipt?: object, requestedNodeId?: string):
  T & Pick<CompactReply, "truncated" | "counts" | "details"> {
  const fits = () => encoder.encode(JSON.stringify(receipt ? { ...reply, receipt } : reply)).byteLength <= receiptBytes;
  if (fits()) return reply;
  const counts: Record<string, number> = {};
  reply.counts = counts;
  reply.truncated = true;
  reply.details = compactDetailsLink(reply);
  trimDelta(reply, counts);
  if (fits()) return reply;
  const { run } = reply;
  trimNodeConfig(node, counts);
  if (fits()) return reply;
  trimEvidence(reply, counts);
  if (fits()) return reply;
  if (run?.nodeContract) run.nodeContract = omitInputExamples(run.nodeContract);
  for (const error of [reply.error, reply.inputError, reply.stopReason]) {
    if (!error) continue;
    delete error.exampleInput;
  }
  if (fits()) return reply;
  if (run) trimOptionalContract(run, counts);
  if (fits()) return reply;
  trimReviewSamples(reply, counts);
  if (fits()) return reply;
  if (run) trimCommands(run, counts, requestedNodeId);
  if (fits()) return reply;
  trimProblemMessages(reply);
  if (fits()) return reply;
  trimToRequiredFields(reply, node);
  if (!omitOversizedPartSelection(reply, counts, fits)) throw new Error("Required workflow receipt fields exceed 12 KiB.");
  return reply;
}

function compactDetailsLink(reply: CompactReply) {
  return { tool: "workflow.get" as const, ...(reply.error && { scope: "snapshot" as const }) };
}
