import { WorkflowInputError } from "./workflowEndpoint.ts";
import { analyzeWorkflowRunGraph, workflowCurrentInstance } from "../../../packages/core/src/workflowRunProjection.ts";
import { approvedArtifact, workflowHistoricalReviewPair } from "../../../packages/core/src/workflowRunArtifacts.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";
import { workflowReferenceFor, type WorkflowNodeId,
  type WorkflowNodeState, type WorkflowRun, type WorkflowStyleContext } from "../../../packages/core/src/workflow.ts";
import { isInteriorLayout, isWorkflowShellAction, workflowFeedbackConnected, workflowPlansBeforeShell, workflowShellSource, workflowShellSourceFor,
  workflowInstanceFor, type WorkflowInstanceId,
  type WorkflowPortType } from "../../../packages/core/src/workflowGraph.ts";
import { workflowModuleRegistry } from "../../../packages/core/src/workflowModules/registry.ts";
import type { NodeConfigMap, NodeInstance, WorkflowTypeId } from "../../../packages/core/src/workflowModules/types.ts";
import { validateReplicationReferencePack } from "../../../packages/core/src/workflowReplicationValidation.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { workflowBuildPlot } from "./workflowBuildScope.ts";
import { replicationStages } from "./workflowReplicationStages.ts";

export function workflowInstanceState(run: WorkflowRun, id: WorkflowInstanceId) {
  if (Object.hasOwn(run.nodes, id)) return run.nodes[id];
}

export function workflowInstanceInRun(run: WorkflowRun, id: WorkflowInstanceId, analysis?: WorkflowGraphAnalysis) {
  return analysis?.instance(id) ?? workflowInstanceFor(run.graph, id);
}

export const workflowIsReference = (run: WorkflowRun, id: WorkflowInstanceId, analysis?: WorkflowGraphAnalysis) =>
  workflowInstanceInRun(run, id, analysis).typeId === "reference";

export const workflowHasRunningStage = (run: WorkflowRun, ids: readonly WorkflowInstanceId[] = Object.keys(run.nodes)) =>
  ids.some(id => run.nodes[id]?.status === "running");

export const workflowUsesReviewBudget = (run: WorkflowRun, id: WorkflowNodeId, analysis?: WorkflowGraphAnalysis) =>
  run.preset === "replication" && ["layout", "build", "review"].includes(workflowInstanceInRun(run, id, analysis).typeId) &&
  !workflowIsInterior(run, id, analysis);

export function workflowRunConfig<K extends WorkflowTypeId>(run: WorkflowRun, id: WorkflowInstanceId, type: K,
  analysis?: WorkflowGraphAnalysis): NodeConfigMap[K] | undefined {
  const instance = workflowInstanceInRun(run, id, analysis);
  if (instance.typeId === type) return (instance as NodeInstance<K>).config;
}

export function workflowRunCapabilities(run: WorkflowRun, id: WorkflowInstanceId, analysis?: WorkflowGraphAnalysis) {
  return instanceCapabilities(workflowInstanceInRun(run, id, analysis));
}

function instanceCapabilities<K extends WorkflowTypeId>(instance: NodeInstance<K>) {
  return workflowModuleRegistry[instance.typeId].commands(instance.config);
}

export function workflowIsInterior(run: WorkflowRun, id: WorkflowInstanceId, analysis?: WorkflowGraphAnalysis) {
  const instance = workflowInstanceInRun(run, id, analysis);
  if (isInteriorLayout(instance)) return true;
  if (instance.typeId === "build") return instance.config.phase === "interior";
  if (instance.typeId !== "review") return false;
  const source = workflowCandidateSource(run, id, analysis);
  return source !== undefined && workflowRunConfig(run, source, "build", analysis)?.phase === "interior";
}

export const workflowAttemptCountIsSafe = ({ attempt }: Pick<WorkflowNodeState, "attempt">) => Number.isSafeInteger(attempt + 1);
export const workflowHasAttempted = (node: WorkflowNodeState | undefined): node is WorkflowNodeState =>
  node?.enabled === true && node.attempt > 0;
export const workflowReadyToStart = (node: Pick<WorkflowNodeState, "status"> | undefined) =>
  node?.status === "ready" || node?.status === "stale";

export function workflowAttemptIssue(run: WorkflowRun, node: WorkflowNodeState, analysis?: WorkflowGraphAnalysis) {
  if (node.attempt > node.maxRetries && !workflowUsesReviewBudget(run, node.nodeId, analysis)) return `${node.nodeId} retry limit reached.`;
  if (!workflowAttemptCountIsSafe(node)) return "Workflow attempt limit reached.";
}

export function workflowRequireAttempt(run: WorkflowRun, node: WorkflowNodeState, analysis?: WorkflowGraphAnalysis) {
  const issue = workflowAttemptIssue(run, node, analysis);
  if (issue) throw new WorkflowInputError(issue, undefined, { reason: "retry_exhausted", nodeId: node.nodeId });
}

export function workflowShellReview(run: WorkflowRun, analysis?: WorkflowGraphAnalysis) {
  return compiledRunGraph(run, analysis).order.find(id => workflowRunConfig(run, id, "review", analysis)?.lock === "shell");
}

/** A failed execution can reopen only its own cursor, before the shell is reviewed or committed. */
export function workflowFailedReplicationRetry(run: WorkflowRun, id: WorkflowInstanceId, analysis = analyzeWorkflowRunGraph(run)) {
  const node = workflowInstanceState(run, id);
  if (run.preset !== "replication" || !workflowHasAttempted(node) || node.status !== "failed" ||
      workflowCurrentInstance(run, analysis) !== id || workflowHasRunningStage(run)) return false;
  const { brief, layout, build, review } = replicationStages(run);
  const instance = analysis.instance(id);
  if (![brief, layout, build, review].includes(id) && instance.typeId !== "palette") return false;
  if (!workflowRunCapabilities(run, id, analysis).commands.includes("execute") ||
      workflowReferenceFor(run)?.approved !== true) return false;
  return ![layout, review].some(gate => run.nodes[gate].status === "awaiting_review") &&
    run.nodes[review].status !== "succeeded" && !workflowHistoricalReviewPair(run, review, analysis);
}

export function workflowInteriorRouting(run: WorkflowRun, graph = run.graph) {
  const earlyPlan = workflowPlansBeforeShell(graph);
  const shellSource = workflowShellSource(graph);
  const suffix = run.preset === "replication" && shellSource !== undefined && workflowRunConfig(run, shellSource, "review")?.lock === "shell";
  return { earlyPlan, suffix, connected: suffix || earlyPlan };
}

export function compiledRunGraph(run: WorkflowRun, analysis?: WorkflowGraphAnalysis): WorkflowGraphAnalysis["compiled"] {
  return (analysis ?? analyzeWorkflowRunGraph(run)).compiled;
}

export const workflowRunEdges = (run: WorkflowRun) => run.graph.edges;

export function workflowInputSource(run: WorkflowRun, id: WorkflowInstanceId, port: WorkflowPortType, analysis?: WorkflowGraphAnalysis) {
  return compiledRunGraph(run, analysis).inputs[id]?.[port];
}

export function workflowSucceededArtifact<Id extends WorkflowNodeId>(run: WorkflowRun, id?: Id) {
  if (id !== undefined) return approvedArtifact(run, id);
}

export function workflowInputArtifact(run: WorkflowRun, id: WorkflowNodeId, port: WorkflowPortType) {
  const source = workflowInputSource(run, id, port);
  return workflowSucceededArtifact(run, source);
}

// The compiler verifies that the connected module produces the requested port.
export function workflowCandidateSource(run: WorkflowRun, gate: WorkflowInstanceId, analysis?: WorkflowGraphAnalysis) {
  return workflowInputSource(run, gate, "CANDIDATE_SCENE", analysis);
}

export function workflowCandidateGate(run: WorkflowRun, producer: WorkflowNodeId, analysis?: WorkflowGraphAnalysis) {
  if (analysis) return analysis.candidateGate(producer);
  const { order, inputs } = compiledRunGraph(run, analysis);
  return order.find(id => inputs[id]?.CANDIDATE_SCENE === producer);
}

export function workflowMacroGuideSource(run: WorkflowRun, build?: WorkflowNodeId, analysis?: WorkflowGraphAnalysis) {
  return build ? workflowInputSource(run, build, "MACRO_GUIDES", analysis) : undefined;
}

export function buildUsesPlot(run: WorkflowRun, build: WorkflowNodeId, analysis?: WorkflowGraphAnalysis) {
  return workflowBuildPlot(run.graph, build, workflowMacroGuideSource(run, build, analysis));
}

export function workflowHasFeedback(run: WorkflowRun, from: WorkflowNodeId, to: WorkflowNodeId, analysis?: WorkflowGraphAnalysis) {
  if (analysis) return analysis.hasFeedback(from, to);
  return workflowFeedbackConnected({ edges: workflowRunEdges(run) }, from, to);
}

function referenceSucceeded(node: WorkflowNodeState | undefined) {
  return node?.enabled === true && node.status === "succeeded";
}

export function workflowHasInput(run: WorkflowRun, id?: WorkflowInstanceId, analysis?: WorkflowGraphAnalysis): boolean {
  if (id !== undefined && workflowIsReference(run, id, analysis)) return referenceSucceeded(run.nodes[id]) && !!workflowReferenceFor(run, undefined, id);
  return workflowSucceededArtifact(run, id) !== undefined;
}

export function workflowStyleReference(run: WorkflowRun, id: WorkflowInstanceId) {
  const source = workflowInputSource(run, id, "STYLE_REFERENCE");
  if (!source || !workflowHasInput(run, source)) return;
  const reference = workflowReferenceFor(run, undefined, source)?.reference;
  if (reference?.mode !== "style") return;
  const pack = validateReplicationReferencePack(reference);
  if (pack.mode === "style") return pack;
}

export function workflowStyleContext(run: WorkflowRun, id: WorkflowInstanceId): WorkflowStyleContext | undefined {
  const pack = workflowStyleReference(run, id);
  if (pack) return {
    references: pack.references.map(({ refId, source, facing }) => ({ refId, source, facing })),
    cues: pack.checklist.map(({ label }) => label),
  };
}

export function workflowDependencies(run: WorkflowRun, id: WorkflowInstanceId, analysis?: WorkflowGraphAnalysis): readonly WorkflowInstanceId[] {
  return [...new Set(Object.values(compiledRunGraph(run, analysis).inputs[id] ?? {}))];
}

export const workflowMissingInput = (run: WorkflowRun, id: WorkflowNodeId, analysis?: WorkflowGraphAnalysis) =>
  workflowDependencies(run, id, analysis).find(source => !workflowHasInput(run, source, analysis));

export const workflowCanStart = (run: WorkflowRun, id: WorkflowNodeId, analysis?: WorkflowGraphAnalysis) =>
  !workflowAttemptIssue(run, run.nodes[id], analysis) && workflowMissingInput(run, id, analysis) === undefined;

export function workflowNeedsApprovedShell(run: WorkflowRun, id: WorkflowInstanceId, action: string) {
  return isWorkflowShellAction(action) && workflowIsInterior(run, id) && workflowShellSourceFor(run.graph, id) !== undefined;
}

/** Protect inputs using the history producer's ancestry on both sides of the edit. */
export function assertWorkflowWriteAncestry(before: WorkflowRun, after: WorkflowRun, writes: readonly WorkflowNodeId[],
  beforeAnalysis?: WorkflowGraphAnalysis, afterAnalysis?: WorkflowGraphAnalysis) {
  if (!writes.length) return;
  const beforeGraph = compiledRunGraph(before, beforeAnalysis), afterGraph = compiledRunGraph(after, afterAnalysis);
  const nextMembers = new Set(afterGraph.order);
  const members = new Set([...beforeGraph.order, ...afterGraph.order]);
  const changed = [...members].filter(id => !nextMembers.has(id) || !sameWorkflowValue(beforeGraph.inputs[id], afterGraph.inputs[id]) ||
    !sameWorkflowValue(before.graph.instances.find(instance => instance.id === id)?.config,
      after.graph.instances.find(instance => instance.id === id)?.config));
  for (const id of changed) {
    const affected = new Set([id, ...beforeGraph.downstream[id] ?? [], ...afterGraph.downstream[id] ?? []]);
    if (writes.some(write => affected.has(write))) {
      throw new Error("Roll back the applied workflow output before changing its upstream connections.");
    }
  }
}
