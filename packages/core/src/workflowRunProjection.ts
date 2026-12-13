import type { WorkflowArtifact, WorkflowReferenceArtifact, WorkflowRole, WorkflowRun } from "./workflow.ts";
import { analyzeWorkflowGraphSnapshot } from "./workflowGraphAnalysis.ts";
import type { WorkflowInstanceId, WorkflowTypeId } from "./workflowModules/types.ts";
import { workflowArtifactForNode, workflowArtifactWith } from "./workflowRunArtifacts.ts";
import { workflowRunScope } from "./workflowScope.ts";

export { projectRunToProtocol } from "./workflowProtocolProjection.ts";

const instanceRoles: Partial<Record<WorkflowTypeId, WorkflowRole>> = {
  reference: "reference", brief: "plan", palette: "plan", layout: "layout", build: "build", review: "commit",
};

function referenceId(run: WorkflowRun) {
  const graph = run.graph;
  return graph.edges.find(edge => edge.type === "REFERENCE_PACK")?.from ??
    graph.instances.find(instance => instance.typeId === "reference")?.id;
}

export function workflowReferenceFor(run: WorkflowRun, scopeId = workflowRunScope(run), id = referenceId(run)): WorkflowReferenceArtifact | undefined {
  const instance = run.graph.instances.find(instance => instance.id === id && instance.typeId === "reference");
  if (!instance) return;
  return workflowArtifactWith(run, instance.id, "reference", scopeId);
}

export function workflowReferenceNode(run: WorkflowRun, id = referenceId(run)) {
  return id ? run.nodes[id] : undefined;
}

export function analyzeWorkflowRunGraph(run: WorkflowRun) {
  return analyzeWorkflowGraphSnapshot(run.graph);
}

export function workflowCurrentInstance(run: WorkflowRun, analysis = analyzeWorkflowRunGraph(run)): WorkflowInstanceId | null {
  return analysis.compiled.order.find(id => run.nodes[id]?.enabled && run.nodes[id].status !== "succeeded") ?? null;
}

export function workflowArtifactsFor(run: WorkflowRun, role: WorkflowRole,
  scopeId = workflowRunScope(run)): (WorkflowArtifact | WorkflowReferenceArtifact)[] {
  if (role === "reference") {
    const reference = workflowReferenceFor(run, scopeId);
    return reference ? [reference] : [];
  }
  const ids = run.graph.instances.filter(instance => instanceRoles[instance.typeId] === role).map(instance => instance.id);
  return ids.flatMap(id => workflowArtifactForNode(run, id, scopeId) ?? []);
}

export function workflowReceiptsFor(run: WorkflowRun, role: WorkflowRole, scopeId = workflowRunScope(run)) {
  const roles = new Map(run.graph.instances.map(({ id, typeId }) => [id, instanceRoles[typeId]]));
  return (run.checkReceipts ?? []).filter(receipt => receipt.scopeId === scopeId && roles.get(receipt.nodeId) === role);
}
