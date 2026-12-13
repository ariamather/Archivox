import { isWorkflowFeedbackEdge, isWorkflowGraphEdge, workflowGraphMembers,
  workflowEdgeKey, workflowInstanceFor, type WorkflowGraph, type WorkflowGraphEdge, type WorkflowPortType } from "../../../packages/core/src/workflowGraph.ts";
import { workflowModuleRegistry, type NodeInstance, type WorkflowTypeId } from "../../../packages/core/src/workflowModules/index.ts";

export type CanvasSocket = {
  nodeId: string;
  type: WorkflowPortType;
  direction: "input" | "output";
  target?: string;
};

export const isLayoutFeedback = (graph: WorkflowGraph, edge: WorkflowGraphEdge) =>
  isWorkflowFeedbackEdge(edge) && workflowInstanceFor(graph, edge.to).typeId === "layout";

export const modulePorts = <K extends WorkflowTypeId>(instance: NodeInstance<K>) =>
  workflowModuleRegistry[instance.typeId].ports(instance.config);

const referencePorts = new Set<WorkflowPortType>(["STYLE_REFERENCE", "REFERENCE_PACK"]);

export function canvasSockets(graph: WorkflowGraph, nodeId: string,
  members: readonly string[], referenceOutputs: ReadonlySet<WorkflowPortType>): CanvasSocket[] {
  const { inputs, outputs } = modulePorts(workflowInstanceFor(graph, nodeId));
  const sockets: CanvasSocket[] = inputs.filter(({ type }) => !referencePorts.has(type) || referenceOutputs.has(type))
    .map(({ type }) => ({ nodeId, type, direction: "input" }));
  for (const type of outputs) {
    if (type === "INSPECTION_REPORT") {
      for (const target of members.filter(to => modulePorts(workflowInstanceFor(graph, to)).inputs.some(port => port.type === type) &&
        isWorkflowGraphEdge({ from: nodeId, to, type }, graph))) {
        sockets.push({ nodeId, type, direction: "output", target });
      }
    } else sockets.push({ nodeId, type, direction: "output" });
  }
  return sockets;
}

export function canvasOutputSocket(edge: WorkflowGraphEdge): CanvasSocket {
  return { nodeId: edge.from, direction: "output", type: edge.type, ...(isWorkflowFeedbackEdge(edge) && { target: edge.to }) };
}

export function canvasInputSocket(edge: WorkflowGraphEdge): CanvasSocket {
  return { nodeId: edge.to, direction: "input", type: edge.type };
}

export function graphWithConnection(graph: WorkflowGraph, edge: WorkflowGraphEdge): WorkflowGraph {
  const members = workflowGraphMembers(graph);
  if (!members.includes(edge.from) || !members.includes(edge.to)) throw new Error("请先将两个模块加入画布。");
  if (!isWorkflowGraphEdge(edge, graph)) throw new Error("两个端口无法连接，请选择兼容的阶段和端口。");
  const edges = graph.edges.filter(item => item.to !== edge.to || item.type !== edge.type);
  return { ...graph, edges: [...edges, edge] };
}

export function referenceCanvasPorts(graph: WorkflowGraph, members: readonly string[]) {
  return new Set(members.flatMap(id => modulePorts(workflowInstanceFor(graph, id)).outputs.filter(type => referencePorts.has(type))));
}

export function graphWithoutConnection(graph: WorkflowGraph, key: string) {
  return { ...graph, edges: graph.edges.filter(edge => workflowEdgeKey(edge) !== key) };
}

export const portStyles: Record<WorkflowPortType, { short: string; label: string; color: string }> = {
  REFERENCE_PACK: { short: "参考包", label: "参考包", color: "#e9c988" },
  STYLE_REFERENCE: { short: "风格参考", label: "风格参考", color: "#e9c988" },
  SEMANTIC_PLAN: { short: "规划", label: "总体规划", color: "#8daafa" },
  ROLE_PALETTE: { short: "材料", label: "材料绑定", color: "#b9a0ff" },
  MACRO_GUIDES: { short: "主体导引", label: "主体空间导引", color: "#42d3bc" },
  CANDIDATE_SCENE: { short: "候选", label: "施工候选", color: "#6fd6f6" },
  INSPECTION_REPORT: { short: "返修", label: "体检报告 / 返修反馈", color: "#ffbc6c" },
  SHELL_LOCK: { short: "外壳", label: "已验收外壳", color: "#70dca1" },
  INTERIOR_GUIDES: { short: "室内导引", label: "室内与动线导引", color: "#efa6d3" },
};

export const layoutFeedbackStyle = { short: "布局返修", label: "布局返修", color: "#f2a991" };
const partFeedbackStyle = { ...portStyles.INSPECTION_REPORT, label: "部件返修" };
export function socketStyle(graph: WorkflowGraph, socket: CanvasSocket) {
  if (socket.type === "INSPECTION_REPORT") {
    const target = socket.target ?? socket.nodeId;
    return workflowInstanceFor(graph, target).typeId === "layout" ? layoutFeedbackStyle : partFeedbackStyle;
  }
  return portStyles[socket.type];
}
export function edgeStyle(graph: WorkflowGraph, edge: WorkflowGraphEdge) {
  return socketStyle(graph, canvasInputSocket(edge));
}
