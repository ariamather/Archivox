import type { WorkflowPreset } from "./workflow.ts";
import { appendIndexed, compareWorkflowText, invalid, label, list, record } from "./workflowGeometry.ts";
import { workflowModuleRegistry } from "./workflowModules/registry.ts";
import { isWorkflowModuleInstanceId } from "./workflowModules/shared.ts";
import type { NodeConfigMap, NodeInstance, SceneWriteDomain, WorkflowInputPort, WorkflowInstanceId, WorkflowInteriorBasis, WorkflowTypeId } from "./workflowModules/types.ts";
export type { WorkflowInstanceId } from "./workflowModules/types.ts";

export type WorkflowPortType = "REFERENCE_PACK" | "STYLE_REFERENCE" | "SEMANTIC_PLAN" | "ROLE_PALETTE" |
  "MACRO_GUIDES" | "CANDIDATE_SCENE" | "INSPECTION_REPORT" | "SHELL_LOCK" | "INTERIOR_GUIDES";
export type WorkflowGraphEdge<Id extends WorkflowInstanceId = WorkflowInstanceId> = { from: Id; to: Id; type: WorkflowPortType };
export type WorkflowGraph = {
  instances: readonly NodeInstance[];
  edges: readonly WorkflowGraphEdge[];
};
export type WorkflowReviewFeedback<Id extends WorkflowInstanceId = WorkflowInstanceId> = {
  build?: Id;
  layout?: Id;
};
export type CompiledWorkflowGraph<Id extends WorkflowInstanceId = WorkflowInstanceId> = {
  order: Id[];
  inputs: Partial<Record<Id, Partial<Record<WorkflowPortType, Id>>>>;
  downstream: Partial<Record<Id, Id[]>>;
  interiorBasis: Partial<Record<Id, { basis: WorkflowInteriorBasis; producerId: Id }>>;
  reviewFeedback: Partial<Record<Id, WorkflowReviewFeedback<Id>>>;
};

// The transitive downstream index can contain a quadratic number of entries.
const explicitInstanceLimit = 256;
export function workflowInstanceFor(graph: WorkflowGraph, id: WorkflowInstanceId): NodeInstance {
  const instance = graph.instances.find(member => member.id === id);
  if (!instance) throw new Error("Unknown workflow instance " + id);
  return instance;
}

export const workflowUsesPlot = (graph: WorkflowGraph) =>
  graph.instances.some(member => member.typeId === "layout" && member.config.guides === "plot");

export const isWorkflowInstance = isWorkflowModuleInstanceId;
export const isWorkflowFeedbackEdge = (edge: WorkflowGraphEdge) => edge.type === "INSPECTION_REPORT";
export const isInteriorLayout = (instance: NodeInstance): instance is NodeInstance<"layout"> & { config: { scope: "interior" } } =>
  instance.typeId === "layout" && instance.config.scope === "interior";
export const isInteriorBasisPort = (port: WorkflowPortType) => ["MACRO_GUIDES", "SHELL_LOCK"].includes(port);
export const isWorkflowShellAction = (action: string) => ["start", "execute", "submit", "approve"].includes(action);
export const workflowEdgeKey = ({ from, to, type }: WorkflowGraphEdge) =>
  `${from}:${to}:${type}`;
/** Return the producer selected for this input. Graph validation enforces its uniqueness. */
export function workflowConnectedSource<Id extends string>(edges: readonly WorkflowGraphEdge<Id>[], id: string, port: WorkflowPortType) {
  return edges.find(edge => edge.to === id && edge.type === port)?.from;
}
export const workflowPlansBeforeShell = (graph: WorkflowGraph) =>
  graph.instances.some(instance => isInteriorLayout(instance) && instance.config.basis === "macro");

/** Resolve the shell lock on a construction or layout input, following a review's paired construction. */
export function workflowShellSourceFor(graph: Pick<WorkflowGraph, "edges">, id: WorkflowInstanceId) {
  const build = workflowConnectedSource(graph.edges, id, "CANDIDATE_SCENE");
  return workflowConnectedSource(graph.edges, build ?? id, "SHELL_LOCK");
}

function isInteriorShellConsumer(instance: NodeInstance) {
  return isInteriorLayout(instance) || instance.typeId === "build" && instance.config.phase === "interior";
}

export function workflowShellSource(graph: WorkflowGraph) {
  const locks = new Map(graph.edges.filter(edge => edge.type === "SHELL_LOCK").map(edge => [edge.to, edge.from]));
  return graph.instances.filter(isInteriorShellConsumer).map(instance => locks.get(instance.id)).find(source => source !== undefined);
}

export const workflowGraphMembers = (graph: WorkflowGraph) => graph.instances.map(instance => instance.id);

/** A strict reference declares replication intent even before its required outputs are wired. */
export function workflowPolicyPreset(graph: WorkflowGraph, preset: WorkflowPreset): WorkflowPreset {
  if (graph.instances.some(isStrictReferenceInstance)) return "replication";
  return preset;
}

function isStrictReferenceInstance(instance: NodeInstance) {
  return instance.typeId === "reference" && instance.config.mode === "strict";
}

/** Checks port compatibility. The compiler also checks graph-wide pairing and feedback routing. */
export function isWorkflowGraphEdge(edge: WorkflowGraphEdge, graph: WorkflowGraph): boolean {
  const source = graph.instances.find(instance => instance.id === edge.from);
  const target = graph.instances.find(instance => instance.id === edge.to);
  return explicitEdgeIssue(edge, source, target) === undefined;
}

export function workflowInteriorBasisForProducer(producer: NodeInstance | undefined, port: WorkflowPortType): WorkflowInteriorBasis | undefined {
  if (port === "MACRO_GUIDES") {
    if (producer?.typeId === "layout" && producer.config.scope === "exterior") return "macro";
  } else if (port === "SHELL_LOCK") {
    if (producer?.typeId === "review" && producer.config.lock === "shell") return "shell";
    if (producer?.typeId === "base" && producer.config.source === "imported_shell") return "imported";
  }
}

function interiorBasisMismatch(edge: WorkflowGraphEdge, source: NodeInstance, target: NodeInstance) {
  if (!isInteriorLayout(target) || !isInteriorBasisPort(edge.type)) return;
  if (workflowInteriorBasisForProducer(source, edge.type) !== target.config.basis) {
    return `${edge.from} → ${edge.to} (${edge.type}) does not produce the declared ${target.config.basis} interior basis`;
  }
}

export function workflowFeedbackConnected(graph: Pick<WorkflowGraph, "edges">, source: WorkflowInstanceId, target: WorkflowInstanceId): boolean {
  return graph.edges.some(edge => edge.from === source && edge.to === target && isWorkflowFeedbackEdge(edge));
}

function modulePorts<K extends WorkflowTypeId>(instance: NodeInstance<K>): { inputs: readonly WorkflowInputPort[]; outputs: readonly WorkflowPortType[] } {
  return workflowModuleRegistry[instance.typeId].ports(instance.config);
}

function explicitEdgeIssue(edge: WorkflowGraphEdge, source: NodeInstance | undefined, target: NodeInstance | undefined,
  ports: (instance: NodeInstance) => ReturnType<typeof modulePorts> = modulePorts) {
  if (!source || !target) return "both endpoints must be workflow instances";
  const { outputs } = ports(source), { inputs } = ports(target);
  const mismatch = interiorBasisMismatch(edge, source, target);
  if (mismatch) return mismatch;
  if (!portsConnect(edge, outputs, inputs)) return "incompatible output and input ports";
}

function portsConnect(edge: WorkflowGraphEdge, outputs: readonly WorkflowPortType[], inputs: readonly WorkflowInputPort[]) {
  return edge.from !== edge.to && outputs.includes(edge.type) &&
    inputs.some(port => port.type === edge.type);
}

function readInstanceConfig<K extends WorkflowTypeId>(id: WorkflowInstanceId, typeId: K, raw: unknown, label?: string): NodeInstance<K> {
  const config = workflowModuleRegistry[typeId].readConfig(raw);
  return { id, typeId, ...(label !== undefined && { label }), config };
}

function readInstance(input: unknown, path: string): NodeInstance {
  const entry = record(input, path, ["id", "typeId", "label", "config"]);
  const { id, typeId } = entry;
  if (!isWorkflowModuleInstanceId(id)) invalid(`${path}.id`, "invalid workflow instance ID");
  if (typeof typeId !== "string" || !Object.hasOwn(workflowModuleRegistry, typeId)) invalid(`${path}.typeId`, "unknown workflow module");
  return readInstanceConfig(id, typeId as WorkflowTypeId, entry.config,
    entry.label === undefined ? undefined : label(entry.label, `${path}.label`));
}

function recordProducer(producers: Map<string, WorkflowInstanceId>, port: string, from: WorkflowInstanceId, duplicate: string,
  reject: (message: string) => never) {
  const producer = producers.get(port);
  if (producer === from) reject(duplicate);
  if (producer !== undefined) reject(`${port} requires a unique producer.`);
  producers.set(port, from);
}

function readGraphFields(source: Record<string, unknown>) {
  const instances = Array.from(list(source.instances, "graph.instances", explicitInstanceLimit),
    (item, index) => readInstance(item, `graph.instances[${index}]`));
  const byId = new Map(instances.map(instance => [instance.id, instance]));
  if (byId.size !== instances.length) invalid("graph.instances", "duplicate workflow instance ID");
  const ports = new Map(instances.map(instance => [instance.id, modulePorts(instance)]));
  const portsFor = (instance: NodeInstance) => ports.get(instance.id)!;
  const producers = new Map<string, WorkflowInstanceId>();
  const edges = Array.from(list(source.edges, "graph.edges", instances.length ** 2), (item, index) => {
    const path = `graph.edges[${index}]`;
    const { from, to, type } = record(item, path, ["from", "to", "type"]) as WorkflowGraphEdge;
    const edge = { from, to, type };
    const issue = explicitEdgeIssue(edge, byId.get(from), byId.get(to), portsFor);
    if (issue) invalid(path, issue);
    recordProducer(producers, `${to}:${type}`, from, "duplicate workflow connection", message => invalid(path, message));
    return edge;
  }).sort((a, b) => compareWorkflowText(workflowEdgeKey(a), workflowEdgeKey(b)));
  return { graph: { instances, edges }, byId, ports };
}

function missingRequiredPort(ports: readonly WorkflowInputPort[], sources: Partial<Record<WorkflowPortType, WorkflowInstanceId>>) {
  return ports.find(port => port.required && sources[port.type] === undefined);
}

function compileTopology<Id extends WorkflowInstanceId>(members: readonly Id[], edges: readonly WorkflowGraphEdge<Id>[]) {
  const inputs = new Map<Id, Partial<Record<WorkflowPortType, Id>>>();
  for (const edge of edges.filter(edge => !isWorkflowFeedbackEdge(edge))) {
    let ports = inputs.get(edge.to);
    if (!ports) inputs.set(edge.to, ports = {});
    ports[edge.type] = edge.from;
  }

  const sourcesOf = (id: Id) => Object.values(inputs.get(id) ?? {});
  const pending = [...members];
  const ordered = new Set<Id>();
  while (pending.length) {
    const index = pending.findIndex(id => sourcesOf(id).every(source => ordered.has(source)));
    if (index < 0) throw new Error("Workflow data connections must be acyclic.");
    const [id] = pending.splice(index, 1);
    ordered.add(id);
  }

  const order = [...ordered];
  const descendants = new Map(order.map(id => [id, new Set<Id>()]));
  for (const id of [...order].reverse()) {
    for (const source of sourcesOf(id)) {
      const branch = descendants.get(source)!;
      branch.add(id);
      for (const child of descendants.get(id)!) branch.add(child);
    }
  }
  const downstream = order.map(id => [id, order.filter(child => descendants.get(id)!.has(child))] as const);
  return { order, inputs, downstream, descendants };
}

function assertSerialWrites<Id extends WorkflowInstanceId>(order: readonly Id[], descendants: ReadonlyMap<Id, ReadonlySet<Id>>,
  writes: (id: Id) => readonly SceneWriteDomain[]) {
  const lastWriter = new Map<SceneWriteDomain, Id>();
  for (const id of order) {
    for (const domain of writes(id)) {
      const previous = lastWriter.get(domain);
      if (previous !== undefined && !descendants.get(previous)!.has(id)) {
        throw new Error(`${previous} and ${id} must write their shared scene domain (${domain}) in sequence.`);
      }
      lastWriter.set(domain, id);
    }
  }
}

function moduleWrites<K extends WorkflowTypeId>(instance: NodeInstance<K>) {
  return workflowModuleRegistry[instance.typeId].commands(instance.config).writes;
}

function requireExplicitInputs(topology: ReturnType<typeof compileTopology>, ports: ReadonlyMap<WorkflowInstanceId, ReturnType<typeof modulePorts>>) {
  for (const id of topology.order) {
    const missing = missingRequiredPort(ports.get(id)!.inputs, topology.inputs.get(id) ?? {});
    if (missing) invalid(`${id}.${missing.type}`, "required input is disconnected");
  }
}

function pairExplicitBuilds(graph: WorkflowGraph) {
  const reviews = new Map<WorkflowInstanceId, WorkflowInstanceId>();
  for (const { from, to } of graph.edges.filter(edge => edge.type === "CANDIDATE_SCENE")) {
    if (reviews.has(from)) invalid(from, "a build requires a unique review via CANDIDATE_SCENE");
    reviews.set(from, to);
  }
  for (const { id, typeId } of graph.instances) {
    if (typeId === "build" && !reviews.has(id)) invalid(id, "a build requires a review via CANDIDATE_SCENE");
  }
  return reviews;
}

function workflowAmbiguousFeedbackMessage(review: WorkflowInstanceId, layouts: readonly WorkflowInstanceId[]) {
  return `${review} has multiple layout feedback targets (${layouts.join(", ")}). Remove the extra INSPECTION_REPORT connections to keep one layout target, or use partIds for paired construction repair.`;
}

function compileReviewFeedback(graph: WorkflowGraph, topology: ReturnType<typeof compileTopology>,
  byId: ReadonlyMap<WorkflowInstanceId, NodeInstance>): CompiledWorkflowGraph["reviewFeedback"] {
  const feedback: CompiledWorkflowGraph["reviewFeedback"] = Object.create(null);
  const layouts = new Map<WorkflowInstanceId, WorkflowInstanceId[]>();
  for (const { from, to } of graph.edges.filter(isWorkflowFeedbackEdge)) {
    const build = topology.inputs.get(from)?.CANDIDATE_SCENE;
    if (to === build) {
      (feedback[from] ??= {}).build = to;
    } else if (build && byId.get(to)?.typeId === "layout" && topology.descendants.get(to)?.has(build)) {
      appendIndexed(layouts, from, to);
    } else {
      invalid(`${from} → ${to}`, "feedback must target the paired build or a layout upstream of that build");
    }
  }
  for (const [review, targets] of layouts) {
    const route = feedback[review] ??= {};
    if (targets.length === 1) route.layout = targets[0];
    else invalid(review, workflowAmbiguousFeedbackMessage(review, targets));
  }
  return feedback;
}

function assertSerialBuilds(topology: ReturnType<typeof compileTopology>, byId: ReadonlyMap<WorkflowInstanceId, NodeInstance>,
  reviews: ReadonlyMap<WorkflowInstanceId, WorkflowInstanceId>) {
  const builds = topology.order.filter(id => reviews.has(id));
  for (const [index, build] of builds.slice(0, -1).entries()) {
    const review = reviews.get(build)!;
    const next = builds[index + 1];
    if (topology.descendants.get(review)!.has(next)) continue;
    const guides = (byId.get(build)!.config as NodeConfigMap["build"]).guideSelector;
    const nextGuides = (byId.get(next)!.config as NodeConfigMap["build"]).guideSelector;
    const overlaps = !guides || !nextGuides || guides.some(guide => nextGuides.includes(guide));
    const domain = overlaps ? "shared guides" : "shared scene";
    invalid(`${build} → ${next}`, `builds must use their ${domain} in sequence through review ${review}`);
  }
}

function compileInteriorBasis(graph: WorkflowGraph, topology: ReturnType<typeof compileTopology>) {
  const interiorBasis: CompiledWorkflowGraph["interiorBasis"] = Object.create(null);
  for (const { id, config } of graph.instances.filter(isInteriorLayout)) {
    const { basis } = config;
    const port = basis === "macro" ? "MACRO_GUIDES" : "SHELL_LOCK";
    interiorBasis[id] = { basis, producerId: topology.inputs.get(id)![port]! };
  }
  return interiorBasis;
}

function assertConsistentShellInputs(inputs: ReturnType<typeof compileTopology>["inputs"]) {
  for (const [id, { SHELL_LOCK: lock, INTERIOR_GUIDES: layout }] of inputs) {
    if (lock === undefined || layout === undefined) continue;
    const layoutLock = inputs.get(layout)?.SHELL_LOCK;
    if (layoutLock !== undefined && layoutLock !== lock) {
      invalid(`${id}.SHELL_LOCK`, `producer ${lock} conflicts with the shell ${layoutLock} used by ${layout}`);
    }
  }
}

function compileGraphTopology(graph: WorkflowGraph, byId: ReadonlyMap<WorkflowInstanceId, NodeInstance>,
  ports: ReadonlyMap<WorkflowInstanceId, ReturnType<typeof modulePorts>>): CompiledWorkflowGraph {
  const topology = compileTopology([...byId.keys()], graph.edges);
  requireExplicitInputs(topology, ports);
  assertConsistentShellInputs(topology.inputs);
  const reviews = pairExplicitBuilds(graph);
  const reviewFeedback = compileReviewFeedback(graph, topology, byId);
  assertSerialBuilds(topology, byId, reviews);
  assertSerialWrites(topology.order, topology.descendants, id => moduleWrites(byId.get(id)!));
  return {
    order: topology.order,
    inputs: Object.assign(Object.create(null), Object.fromEntries(topology.inputs)),
    downstream: Object.assign(Object.create(null), Object.fromEntries(topology.downstream)),
    interiorBasis: compileInteriorBasis(graph, topology), reviewFeedback,
  };
}

export function analyzeWorkflowGraph(input: unknown): { graph: WorkflowGraph; compiled: CompiledWorkflowGraph } {
  const source = record(input, "请提交包含连接线的工作流图。", ["instances", "edges"]);
  const { graph, byId, ports } = readGraphFields(source);
  return { graph, compiled: compileGraphTopology(graph, byId, ports) };
}

export function readWorkflowGraph(input: unknown): WorkflowGraph {
  return analyzeWorkflowGraph(input).graph;
}

/** Compiles data inputs and transitive downstream instances. Feedback does not affect scheduling. */
export function compileWorkflowGraph(graph: WorkflowGraph): CompiledWorkflowGraph {
  return analyzeWorkflowGraph(graph).compiled;
}
