import { isWorkflowFeedbackEdge, type WorkflowGraphEdge, type WorkflowGraph } from "../../../packages/core/src/workflowGraph.ts";
import { isLayoutFeedback, type CanvasSocket } from "./workflowCanvasGraph.ts";

export type GraphPoint = { x: number; y: number };
type GraphSize = { width: number; height: number };
export type GraphPositions = Partial<Record<string, GraphPoint>>;
export type GraphCamera = GraphPoint & { zoom: number };
export type GraphSocket = CanvasSocket;
export type GraphAnchor = GraphPoint & { side: -1 | 1 };

const columnGap = 55;
const rowGap = 61;
export const graphNodeWidth = 300;
export const graphPortSpacing = 17;
export const graphZoom = (zoom: number) => Math.max(.5, Math.min(1.5, zoom));
export const graphSocketKey = ({ nodeId, direction, type, target }: GraphSocket) =>
  `${nodeId}-${direction}-${type}${target ? "-" + target : ""}`;

export function graphLayout(positions: GraphPositions, heights: Partial<Record<string, number>>,
  order: readonly string[]) {
  const columns = Math.ceil(order.length / 2);
  const slots = Object.fromEntries(order.map((id, index) => [id, { row: Math.floor(index / columns), column: index % columns }]));
  const topHeight = Math.max(0, ...order.filter(id => slots[id].row === 0).map(id => heights[id] ?? 146));
  const nodes = Object.fromEntries(order.map(id => {
    const { row, column } = slots[id];
    const point = positions[id] ?? { x: column * (graphNodeWidth + columnGap), y: row * (topHeight + rowGap) };
    return [id, { ...point, width: graphNodeWidth, height: heights[id] ?? 146 }];
  })) as Record<string, GraphPoint & GraphSize>;
  const cards = Object.values(nodes);
  if (!cards.length) return { nodes, slots, top: 0, bottom: 0, middle: 0, bounds: { x: 0, y: 0, width: graphNodeWidth, height: 146 } };
  const left = Math.min(...cards.map(node => node.x));
  const right = Math.max(...cards.map(node => node.x + node.width));
  const top = Math.min(...cards.map(node => node.y));
  const bottom = Math.max(...cards.map(node => node.y + node.height));
  return {
    nodes, slots, top, bottom, middle: topHeight + rowGap / 2,
    bounds: { x: left - 39, y: top - 36, width: right - left + 78, height: bottom - top + 54 },
  };
}

export function graphAnchor(socket: GraphSocket, index: number, layout: ReturnType<typeof graphLayout>): GraphAnchor {
  const { nodeId, direction } = socket;
  const node = layout.nodes[nodeId];
  const side = direction === "input" ? -1 : 1;
  return { x: node.x + (side > 0 ? node.width : 0), y: node.y + 42 + index * graphPortSpacing, side };
}

function roundedPath(points: GraphPoint[]) {
  let path = `M ${points[0].x} ${points[0].y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const before = points[i - 1];
    const at = points[i];
    const after = points[i + 1];
    const first = Math.hypot(at.x - before.x, at.y - before.y);
    const second = Math.hypot(after.x - at.x, after.y - at.y);
    const radius = Math.min(13, first / 2, second / 2);
    if (radius === 0) continue;
    const start = { x: at.x + (before.x - at.x) * radius / first, y: at.y + (before.y - at.y) * radius / first };
    const end = { x: at.x + (after.x - at.x) * radius / second, y: at.y + (after.y - at.y) * radius / second };
    path += ` L ${start.x} ${start.y} C ${at.x} ${at.y} ${at.x} ${at.y} ${end.x} ${end.y}`;
  }
  const end = points[points.length - 1];
  return `${path} L ${end.x} ${end.y}`;
}

export function graphDraftPath(from: GraphAnchor, to: GraphPoint, targetSide?: -1 | 1, arc = 0) {
  const bend = Math.max(17, Math.min(120, Math.abs(to.x - from.x) * .52));
  return `M ${from.x} ${from.y} C ${from.x + bend * from.side} ${from.y + arc} ${to.x + bend * (targetSide ?? -from.side)} ${to.y + arc} ${to.x} ${to.y}`;
}

export function graphWirePath(graph: WorkflowGraph, edge: WorkflowGraphEdge, from: GraphAnchor, to: GraphAnchor,
  layout: ReturnType<typeof graphLayout>, lane: number) {
  const start = layout.slots[edge.from];
  const end = layout.slots[edge.to];
  const sameRow = start.row === end.row;
  const adjacent = end.column - start.column === 1;
  const tip = { ...to, x: to.x + to.side * 8 };
  const facing = tip.x > from.x;
  if (adjacent && facing && (sameRow || tip.x - from.x <= columnGap + 12)) {
    const arc = from.y === tip.y ? (start.row ? 4 : -4) : 0;
    return graphDraftPath(from, tip, tip.side, arc);
  }

  const spacing = (lane % 4) * 4;
  const startX = from.x + from.side * (13 + spacing);
  const endX = tip.x + tip.side * (8 + spacing);
  const offset = edge.type === "REFERENCE_PACK" ? -38 : isLayoutFeedback(graph, edge) ? -12 : 0;
  const channel = offset + (sameRow
    ? start.row ? layout.middle + (isWorkflowFeedbackEdge(edge) ? 4 : 15) : layout.top - 23
    : layout.middle + (isWorkflowFeedbackEdge(edge) ? 4 : edge.type === "CANDIDATE_SCENE" ? -17 : 16));
  return roundedPath([from, { x: startX, y: from.y }, { x: startX, y: channel },
    { x: endX, y: channel }, { x: endX, y: tip.y }, tip]);
}

export function graphFit(bounds: ReturnType<typeof graphLayout>["bounds"], viewport: GraphSize): GraphCamera {
  return {
    x: bounds.x + bounds.width / 2,
    y: bounds.y + bounds.height / 2,
    zoom: graphZoom(Math.min(1.12, (viewport.width - 24) / bounds.width, (viewport.height - 16) / bounds.height)),
  };
}
