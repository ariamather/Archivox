import { analyzeWorkflowGraph, workflowGraphMembers, workflowInstanceFor, type CompiledWorkflowGraph,
  type WorkflowGraph, type WorkflowInstanceId, type WorkflowPortType } from "./workflowGraph.ts";
import type { NodeInstance } from "./workflowModules/types.ts";

type ReadonlyIndex<T> = Readonly<Partial<Record<WorkflowInstanceId, T>>>;

export interface WorkflowGraphAnalysis {
  readonly graph: Readonly<WorkflowGraph>;
  readonly compiled: {
    readonly order: readonly WorkflowInstanceId[];
    readonly inputs: ReadonlyIndex<Readonly<Partial<Record<WorkflowPortType, WorkflowInstanceId>>>>;
    readonly downstream: ReadonlyIndex<readonly WorkflowInstanceId[]>;
    readonly interiorBasis: ReadonlyIndex<Readonly<NonNullable<CompiledWorkflowGraph["interiorBasis"][string]>>>;
    readonly reviewFeedback: ReadonlyIndex<Readonly<NonNullable<CompiledWorkflowGraph["reviewFeedback"][string]>>>;
  };
  readonly members: readonly WorkflowInstanceId[];
  instance(id: WorkflowInstanceId): NodeInstance;
  candidateGate(build: WorkflowInstanceId): WorkflowInstanceId | undefined;
  hasFeedback(review: WorkflowInstanceId, target: WorkflowInstanceId): boolean;
}

function freezeSnapshot<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.values(value).forEach(freezeSnapshot);
    Object.freeze(value);
  }
  return value;
}

/** Analyze a detached canonical snapshot once and pass it through the operation that owns it. */
export function analyzeWorkflowGraphSnapshot(input: WorkflowGraph): WorkflowGraphAnalysis {
  const { graph, compiled } = analyzeWorkflowGraph(input);
  freezeSnapshot(graph);
  freezeSnapshot(compiled);
  const instances = new Map(graph.instances.map(instance => [instance.id, instance]));
  const gates = new Map<WorkflowInstanceId, WorkflowInstanceId>();
  for (const id of compiled.order) {
    const producer = compiled.inputs[id]?.CANDIDATE_SCENE;
    if (producer !== undefined && !gates.has(producer)) gates.set(producer, id);
  }
  const feedback = new Map<WorkflowInstanceId, Set<WorkflowInstanceId>>();
  for (const { from, to, type } of graph.edges) {
    if (type !== "INSPECTION_REPORT") continue;
    let targets = feedback.get(from);
    if (!targets) feedback.set(from, targets = new Set());
    targets.add(to);
  }
  return Object.freeze({
    graph, compiled, members: Object.freeze(workflowGraphMembers(graph)),
    instance: (id: WorkflowInstanceId) => instances.get(id) ?? workflowInstanceFor(graph, id),
    candidateGate: (build: WorkflowInstanceId) => gates.get(build),
    hasFeedback: (review: WorkflowInstanceId, target: WorkflowInstanceId) => feedback.get(review)?.has(target) ?? false,
  });
}
