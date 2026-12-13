import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, PointerEvent, ReactNode } from "react";
import { isWorkflowFeedbackEdge, isWorkflowInstance, workflowEdgeKey, workflowGraphMembers, type WorkflowGraph,
  type WorkflowGraphEdge, type WorkflowPortType } from "../../../packages/core/src/workflowGraph.ts";
import { graphAnchor, graphDraftPath, graphFit, graphLayout, graphNodeWidth, graphPortSpacing, graphSocketKey,
  graphWirePath, graphZoom, type GraphAnchor, type GraphCamera, type GraphPoint, type GraphPositions,
  type GraphSocket } from "./workflowGraphLayout.ts";
import { errorText, stageTitle } from "./workflowBoardModel.ts";
import { edgeStyle, layoutFeedbackStyle, portStyles, socketStyle, canvasInputSocket, canvasOutputSocket, canvasSockets, graphWithConnection, graphWithoutConnection, referenceCanvasPorts } from "./workflowCanvasGraph.ts";
import "./workflow-graph-canvas.css";

type WorkflowGraphCanvasProps = {
  projectId: string;
  runId?: string;
  active?: string | null;
  graph: WorkflowGraph;
  enabled: Partial<Record<string, boolean>>;
  status?: Partial<Record<string, string>>;
  onGraphChange(next: WorkflowGraph): void;
  renderNode(id: string): ReactNode;
  disabled?: boolean;
  connectedPortsOnly?: boolean;
  draftReady?: boolean;
  focusRequest?: { nodeId: string; sequence: number };
  strict: boolean;
  referenceMode?: "free" | "strict";
};

type Viewport = { width: number; height: number };
type SavedLayout = { positions?: GraphPositions; camera?: GraphCamera };
type Selection = { kind: "socket"; socket: GraphSocket } | { kind: "edge"; key: string };
type Gesture = { pointerId: number; screen: GraphPoint; moved: boolean } & (
  { kind: "pan"; scroll: GraphPoint } | { kind: "move"; nodeId: string; start: GraphPoint }
  | { kind: "wire"; socket: GraphSocket }
);

const emptyViewport = { width: 0, height: 0 };
const hasPoint = (point?: GraphPoint) => Number.isFinite(point?.x) && Number.isFinite(point?.y);
const colorStyle = (color: string) => ({ "--graph-port-color": color }) as CSSProperties;
const portDirection = { input: "输入", output: "输出" };
const oppositeDirection = { input: "输出", output: "输入" };
const socketSelector = "[data-workflow-socket]";
const editorSelector = "input, textarea, select, [contenteditable='true']";
const deleteKeys = new Set(["Delete", "Backspace"]);
const clickKeys = new Set(["Enter", " "]);

function readLayout(key: string): SavedLayout | undefined {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? "null") as (SavedLayout & { version?: number }) | null;
    if (stored?.version === 2) return {
      positions: Object.fromEntries(Object.keys(stored.positions ?? {}).filter(isWorkflowInstance).filter(id => hasPoint(stored.positions?.[id]))
        .map(id => [id, stored.positions?.[id]])),
      camera: stored.camera && hasPoint(stored.camera) && Number.isFinite(stored.camera.zoom)
        ? { ...stored.camera, zoom: graphZoom(stored.camera.zoom) } : undefined,
    };
  } catch { /* The canvas can still be used with a fresh layout. */ }
}

export function WorkflowGraphCanvas(props: WorkflowGraphCanvasProps) {
  const { projectId, runId, draftReady = !props.disabled } = props;
  const readyDraft = useRef<string>(undefined);
  const layoutKey = (run: string | null) => "voxel-studio:workflow-layout:" +
    JSON.stringify(props.strict ? [projectId, run, "replication"] : [projectId, run]);
  const storageKey = layoutKey(runId ?? null);
  const draftKey = layoutKey(null);
  const seedKey = runId && readyDraft.current === projectId ? draftKey : undefined;

  useLayoutEffect(() => {
    if (runId) {
      readyDraft.current = undefined;
      if (seedKey) {
        try { localStorage.removeItem(seedKey); } catch { /* The run layout remains isolated. */ }
      }
    } else if (draftReady) {
      readyDraft.current = projectId;
    }
  }, [projectId, runId, draftReady, seedKey]);

  return <GraphCanvas key={storageKey} storageKey={storageKey} seedKey={seedKey} {...props} />;
}

function GraphCanvas({ storageKey, seedKey, active, graph, enabled, status, onGraphChange, renderNode, disabled, focusRequest,
  referenceMode, connectedPortsOnly }: WorkflowGraphCanvasProps & { storageKey: string; seedKey?: string }) {
  const edges = useMemo(() => referenceMode === "strict" ?
    [...graph.edges.filter(edge => edge.type === "REFERENCE_PACK"), ...graph.edges.filter(edge => edge.type !== "REFERENCE_PACK")] : graph.edges,
  [graph.edges, referenceMode]);
  const id = useId();
  const [saved] = useState(() => readLayout(storageKey) ?? (seedKey ? readLayout(seedKey) : undefined) ?? {});
  const [positions, setPositions] = useState<GraphPositions>(saved.positions ?? {});
  const [camera, setCamera] = useState<GraphCamera | undefined>(saved.camera);
  const [manualCamera, setManualCamera] = useState(Boolean(saved.camera));
  const [size, setSize] = useState<Viewport>(emptyViewport);
  const [heights, setHeights] = useState<Partial<Record<string, number>>>({});
  const [selection, setSelection] = useState<Selection | null>(null);
  const [message, setMessage] = useState("");
  const [dragging, setDragging] = useState<Gesture["kind"]>();
  const [preview, setPreview] = useState<{ socket: GraphSocket; point: GraphPoint; target?: GraphSocket }>();
  const viewport = useRef<HTMLDivElement>(null);
  const nodes = useRef<Partial<Record<string, HTMLDivElement>>>({});
  const gesture = useRef<Gesture | null>(null);
  const autoFit = useRef(!saved.camera);
  const ignorePointerClick = useRef(false);
  const handledFocus = useRef<WorkflowGraphCanvasProps["focusRequest"]>(seedKey ? focusRequest : undefined);
  const order = useMemo(() => workflowGraphMembers(graph), [graph]);
  const layout = useMemo(() => graphLayout(positions, heights, order), [positions, heights, order]);
  const view = camera ?? graphFit(layout.bounds, size);
  const { zoom } = view;
  const bounds = layout.bounds;
  const padding = { x: Math.max(48, size.width * .8), y: Math.max(48, size.height * .8) };
  const origin = { x: padding.x - bounds.x * zoom, y: padding.y - bounds.y * zoom };
  const surfaceWidth = bounds.width * zoom + padding.x * 2;
  const surfaceHeight = bounds.height * zoom + padding.y * 2;
  const edgeByKey = useMemo(() => new Map(edges.map(edge => [workflowEdgeKey(edge), edge])), [edges]);
  const edgeByInput = useMemo(() => new Map(edges.map(edge => [graphSocketKey(canvasInputSocket(edge)), edge])), [edges]);
  const connectedSockets = useMemo(() => new Set(edges.flatMap(edge =>
    [graphSocketKey(canvasOutputSocket(edge)), graphSocketKey(canvasInputSocket(edge))])), [edges]);
  const sockets = useMemo(() => {
    const referenceOutputs = referenceCanvasPorts(graph, order);
    return new Map(order.flatMap(nodeId => {
      const indices = { input: 0, output: 0 };
      return canvasSockets(graph, nodeId, order, referenceOutputs)
        .filter(socket => !connectedPortsOnly || connectedSockets.has(graphSocketKey(socket)))
        .map(socket => [graphSocketKey(socket), { socket, anchor: graphAnchor(socket, indices[socket.direction]++, layout) }] as const);
    }));
  }, [layout, order, graph, connectedSockets, connectedPortsOnly]);
  const showLayoutFeedback = [...sockets.values()].some(({ socket }) => socketStyle(graph, socket) === layoutFeedbackStyle);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const measure = () => {
      if (!element.clientWidth || !element.clientHeight) return;
      const measuredSize = { width: element.clientWidth, height: element.clientHeight };
      setSize(prior => prior.width === measuredSize.width && prior.height === measuredSize.height ? prior : measuredSize);
      const measuredHeights = Object.fromEntries(order.map(nodeId => [nodeId, nodes.current[nodeId]?.offsetHeight]));
      setHeights(prior => order.every(nodeId => prior[nodeId] === measuredHeights[nodeId]) ? prior : measuredHeights);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    order.forEach(nodeId => {
      const node = nodes.current[nodeId];
      if (node) observer.observe(node);
    });
    measure();
    return () => observer.disconnect();
  }, [order]);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element || !element.clientWidth || !size.width) return;
    if (autoFit.current || !camera) {
      const fitted = graphFit(bounds, size);
      if (!camera || camera.x !== fitted.x || camera.y !== fitted.y || camera.zoom !== fitted.zoom) {
        setCamera(fitted);
        return;
      }
    }
    const left = origin.x + view.x * zoom - size.width / 2;
    const top = origin.y + view.y * zoom - size.height / 2;
    if (Math.abs(element.scrollLeft - left) > .99) element.scrollLeft = left;
    if (Math.abs(element.scrollTop - top) > .99) element.scrollTop = top;
  }, [camera, view.x, view.y, zoom, size.width, size.height, origin.x, origin.y, bounds]);

  useLayoutEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify({ version: 2, positions, camera: manualCamera ? camera : undefined }));
    } catch { /* Layout persistence is optional when storage is unavailable. */ }
  }, [positions, manualCamera ? camera : undefined, storageKey]);

  useLayoutEffect(() => {
    if (!focusRequest || !viewport.current?.clientWidth || !size.width ||
      handledFocus.current?.nodeId === focusRequest.nodeId && handledFocus.current.sequence === focusRequest.sequence) return;
    handledFocus.current = focusRequest;
    jumpTo(focusRequest.nodeId);
  }, [focusRequest, size.width]);

  function syncScroll() {
    const element = viewport.current;
    if (!element || !size.width || element.clientWidth !== size.width || element.clientHeight !== size.height) return;
    const x = (element.scrollLeft + size.width / 2 - origin.x) / zoom;
    const y = (element.scrollTop + size.height / 2 - origin.y) / zoom;
    if (Math.abs(view.x - x) * zoom < 1 && Math.abs(view.y - y) * zoom < 1) return;
    autoFit.current = false;
    setManualCamera(true);
    setCamera(prior => prior && prior.zoom !== zoom ? prior : { x, y, zoom });
  }

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      if (!event.deltaY) return;
      const rect = element.getBoundingClientRect();
      const x = event.clientX - rect.left - element.clientLeft - size.width / 2;
      const y = event.clientY - rect.top - element.clientTop - size.height / 2;
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? size.height : 1);
      event.preventDefault();
      autoFit.current = false;
      setManualCamera(true);
      setCamera(prior => {
        const before = prior ?? graphFit(bounds, size);
        const next = graphZoom(before.zoom * Math.exp(-delta * .0014));
        if (next === before.zoom) return before;
        return { x: before.x + x / before.zoom - x / next, y: before.y + y / before.zoom - y / next, zoom: next };
      });
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [bounds, size]);

  function jumpTo(nodeId: string) {
    if (!order.includes(nodeId)) return;
    autoFit.current = false;
    setManualCamera(true);
    const node = layout.nodes[nodeId];
    const visibleHeight = Math.max(1, (size.height - 26) / zoom);
    setCamera({ x: node.x + node.width / 2, y: node.y + Math.min(node.height, visibleHeight) / 2, zoom });
    nodes.current[nodeId]?.querySelector<HTMLElement>("[data-workflow-node]")?.focus({ preventScroll: true });
  }

  function fit() {
    autoFit.current = true;
    setManualCamera(false);
    setCamera(graphFit(bounds, size));
  }

  function resetPositions() {
    autoFit.current = true;
    setManualCamera(false);
    setPositions({});
    setCamera(graphFit(graphLayout({}, heights, order).bounds, size));
  }

  function changeZoom(amount: number) {
    autoFit.current = false;
    setManualCamera(true);
    setCamera({ ...view, zoom: graphZoom(Math.round((zoom + amount) * 100) / 100) });
  }

  function connection(first: GraphSocket, second: GraphSocket) {
    if (first.direction === second.direction || first.type !== second.type) {
      throw new Error("两个端口无法连接，请选择兼容的阶段和端口。");
    }
    const [output, input] = first.direction === "output" ? [first, second] : [second, first];
    const edge: WorkflowGraphEdge = { from: output.nodeId, to: input.nodeId, type: output.type };
    if (output.target && output.target !== input.nodeId) throw new Error("请选择此反馈输出对应的目标端口。");
    return { edge, next: edgeByKey.has(workflowEdgeKey(edge))
      ? graph : graphWithConnection(graph, edge) };
  }

  function compatible(first: GraphSocket, second: GraphSocket) {
    try { return Boolean(connection(first, second)); }
    catch { return false; }
  }

  function connect(first: GraphSocket, second?: GraphSocket) {
    if (disabled) return;
    if (!second) {
      setMessage("请将输出端口拖到兼容的输入端口。");
      return;
    }
    try {
      const { edge, next } = connection(first, second);
      setMessage("");
      if (next !== graph) onGraphChange(next);
      setSelection({ kind: "edge", key: workflowEdgeKey(edge) });
    } catch (error) {
      setMessage(errorText(error));
    }
  }

  const selectedSocket = selection?.kind === "socket" ? selection.socket : undefined;
  const selectedSocketKey = selectedSocket && graphSocketKey(selectedSocket);
  function selectSocket(socket: GraphSocket) {
    setMessage("");
    if (selectedSocket && selectedSocket.direction !== socket.direction) {
      connect(selectedSocket, socket);
      return;
    }
    setSelection(selectedSocketKey === graphSocketKey(socket) ? null : { kind: "socket", socket });
  }

  const selectedEdge = selection?.kind === "edge" ? edgeByKey.get(selection.key)
    : selectedSocketKey && edgeByInput.get(selectedSocketKey);
  const selectedKey = selectedEdge && workflowEdgeKey(selectedEdge);

  function selectEdge(edge: WorkflowGraphEdge) {
    if (disabled) return;
    setMessage("");
    setSelection({ kind: "edge", key: workflowEdgeKey(edge) });
  }

  let disconnectedGraph: WorkflowGraph | undefined;
  if (selectedKey) {
    try {
      disconnectedGraph = graphWithoutConnection(graph, selectedKey);
    } catch { /* Disconnecting must preserve ordered scene writes. */ }
  }
  function disconnect() {
    if (disabled || !disconnectedGraph) return;
    onGraphChange(disconnectedGraph);
    setSelection(null);
    setMessage("");
  }

  function socketFromElement(target: Element) {
    const key = target.closest<HTMLElement>(socketSelector)?.dataset.workflowSocket;
    return sockets.get(key ?? "");
  }

  function startPointer(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0 && event.button !== 1 || !(event.target instanceof Element)) return;
    ignorePointerClick.current = false;
    const target = event.target;
    const element = event.currentTarget;
    const start = { pointerId: event.pointerId, screen: { x: event.clientX, y: event.clientY }, moved: false };
    const socket = socketFromElement(target)?.socket;
    if (socket) {
      if (!disabled && event.button === 0 && socket.direction === "output") gesture.current = { ...start, kind: "wire", socket };
      return;
    }
    const card = target.closest<HTMLElement>("[data-graph-node]");
    if (card) {
      if (event.button === 0 && target.closest(".workflow-node-heading") && !target.closest("button, input, select, textarea, a")) {
        const nodeId = card.dataset.graphNode as string;
        gesture.current = { ...start, kind: "move", nodeId, start: layout.nodes[nodeId] };
      }
      return;
    }
    if (target.closest("[data-graph-wire]")) return;
    if (target !== element && !target.closest(".workflow-graph-surface")) return;
    setSelection(null);
    setMessage("");
    gesture.current = { ...start, kind: "pan", scroll: { x: element.scrollLeft, y: element.scrollTop } };
  }

  function pointAt(event: PointerEvent<HTMLDivElement>) {
    const element = event.currentTarget;
    const rect = element.getBoundingClientRect();
    return {
      x: (event.clientX - rect.left - element.clientLeft + element.scrollLeft - origin.x) / zoom,
      y: (event.clientY - rect.top - element.clientTop + element.scrollTop - origin.y) / zoom,
    };
  }

  function socketAt(event: PointerEvent<HTMLDivElement>) {
    const target = document.elementFromPoint(event.clientX, event.clientY);
    if (target && event.currentTarget.contains(target)) return socketFromElement(target);
  }

  function movePointer(event: PointerEvent<HTMLDivElement>) {
    const drag = gesture.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const x = event.clientX - drag.screen.x;
    const y = event.clientY - drag.screen.y;
    if (!drag.moved) {
      if (Math.hypot(x, y) < 5) return;
      autoFit.current = false;
      drag.moved = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(drag.kind);
      setMessage("");
    }
    if (drag.kind === "pan") {
      event.currentTarget.scrollLeft = drag.scroll.x - x;
      event.currentTarget.scrollTop = drag.scroll.y - y;
    } else if (drag.kind === "move") {
      setPositions(previous => ({ ...previous, [drag.nodeId]: { x: drag.start.x + x / zoom, y: drag.start.y + y / zoom } }));
    } else {
      const hit = socketAt(event);
      const input = hit?.socket.direction === "input" ? hit : undefined;
      setPreview({ socket: drag.socket, point: input?.anchor ?? pointAt(event), target: input?.socket });
    }
  }

  function endPointer(event: PointerEvent<HTMLDivElement>, commit: boolean) {
    const drag = gesture.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    gesture.current = null;
    ignorePointerClick.current = commit && drag.moved;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (commit && drag.kind === "wire" && drag.moved) {
      setSelection({ kind: "socket", socket: drag.socket });
      connect(drag.socket, socketAt(event)?.socket);
    }
    setPreview(undefined);
    setDragging(undefined);
  }

  function keyboard(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || (event.target instanceof HTMLElement && event.target.closest(editorSelector))) return;
    if (event.key === "Escape") {
      setSelection(null);
      setMessage("");
    }
    if (deleteKeys.has(event.key) && disconnectedGraph && !disabled) {
      event.preventDefault();
      disconnect();
    }
  }

  const portTypes = new Set([...sockets.values()].map(({ socket }) => socket.type));
  const chosenPort = preview?.socket ?? selectedSocket;
  const chosenKey = chosenPort && graphSocketKey(chosenPort);
  const drag = gesture.current;
  const movingNode = drag?.kind === "move" && drag.moved ? drag.nodeId : undefined;
  const draftFrom = preview && sockets.get(graphSocketKey(preview.socket))?.anchor;
  const draftTargetSide = preview?.target && sockets.get(graphSocketKey(preview.target))?.anchor.side;
  const hint = message || (selectedEdge
    ? `${selectedEdge.from} → ${selectedEdge.to} · ${edgeStyle(graph, selectedEdge).label}`
    : selectedSocket ? `${selectedSocket.nodeId} · ${socketStyle(graph, selectedSocket).label} · 请选择${oppositeDirection[selectedSocket.direction]}端口`
    : "");

  return <section className="workflow-graph-canvas" aria-label="阶段连接图" onKeyDown={keyboard}>
    <div className="workflow-graph-toolbar" role="group" aria-label="画布视图">
      <div className="workflow-graph-zoom">
        <button type="button" aria-label="缩小画布" title="缩小画布" disabled={zoom <= .5} onClick={() => changeZoom(-.1)}>−</button>
        <output aria-label="缩放比例">{Math.round(zoom * 100)}%</output>
        <button type="button" aria-label="放大画布" title="放大画布" disabled={zoom >= 1.5} onClick={() => changeZoom(.1)}>+</button>
      </div>
      <button type="button" onClick={fit}>适应画布</button>
      <button type="button" onClick={resetPositions}>重置布局</button>
      <button type="button" className="workflow-graph-current" disabled={!active} onClick={() => active && jumpTo(active)}>跳到当前阶段</button>
    </div>
    <div ref={viewport} className="workflow-graph-viewport" data-workflow-zoom={zoom} data-dragging={dragging}
      tabIndex={0} role="region" aria-label="工作流节点画布" onScroll={syncScroll}
      onPointerDown={startPointer} onPointerMove={movePointer} onPointerUp={event => endPointer(event, true)}
      onClickCapture={event => {
        if (!event.detail || !ignorePointerClick.current) return;
        ignorePointerClick.current = false;
        event.preventDefault();
        event.stopPropagation();
      }}
      onPointerCancel={event => endPointer(event, false)} onLostPointerCapture={event => endPointer(event, false)}>
      <div className="workflow-graph-surface" style={{ width: surfaceWidth, height: surfaceHeight,
        backgroundSize: `${22 * zoom}px ${22 * zoom}px`, backgroundPosition: `${origin.x}px ${origin.y}px` }}>
        <div className="workflow-graph-world" style={{ left: origin.x, top: origin.y, transform: `scale(${zoom})` }}>
          <svg className="workflow-graph-wires" style={{ left: bounds.x, top: bounds.y }} width={bounds.width} height={bounds.height}
            viewBox={`${bounds.x} ${bounds.y} ${bounds.width} ${bounds.height}`} role="group" aria-label="类型连接线">
            <defs>{Object.entries({ ...portStyles, "layout-repair": layoutFeedbackStyle }).map(([type, { color }]) =>
              <marker key={type} id={id + type} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7"
                markerUnits="userSpaceOnUse" orient="auto"><path d="M 0 0 L 10 5 L 0 10 Z" fill={color} /></marker>)}</defs>
            {edges.map((edge, index) => {
              const from = sockets.get(graphSocketKey(canvasOutputSocket(edge)))?.anchor;
              const to = sockets.get(graphSocketKey(canvasInputSocket(edge)))?.anchor;
              if (!from || !to) return null;
              const key = workflowEdgeKey(edge);
              const feedback = isWorkflowFeedbackEdge(edge);
              const path = graphWirePath(graph, edge, from, to, layout, index);
              const style = edgeStyle(graph, edge);
              const marker = style === layoutFeedbackStyle ? "layout-repair" : edge.type;
              const label = `${edge.from} → ${edge.to} · ${style.label}`;
              return <g key={key} data-graph-wire="" data-feedback={feedback} data-selected={selectedKey === key}
                data-inactive={!enabled[edge.from] || !enabled[edge.to]} style={colorStyle(style.color)}
                onClick={() => selectEdge(edge)}>
                <path className="workflow-graph-wire-outline" d={path} />
                <path className="workflow-graph-wire" d={path} markerEnd={`url(#${id + marker})`}
                  data-workflow-edge={key} role="button" tabIndex={disabled ? -1 : 0} aria-label={label}
                  aria-disabled={disabled} aria-pressed={selectedKey === key}
                  onKeyDown={event => {
                    if (clickKeys.has(event.key)) {
                      event.preventDefault();
                      selectEdge(edge);
                    }
                  }}><title>{label}</title></path>
                <path className="workflow-graph-wire-target" d={path} />
              </g>;
            })}
            {preview && draftFrom && <path className="workflow-graph-draft" style={colorStyle(socketStyle(graph, preview.socket).color)}
              data-invalid={Boolean(preview.target && !compatible(preview.socket, preview.target))}
              d={graphDraftPath(draftFrom, preview.point, draftTargetSide)} />}
          </svg>
          {order.map(nodeId => {
            const node = layout.nodes[nodeId];
            const nodeSockets = [...sockets.values()].filter(({ socket }) => socket.nodeId === nodeId);
            const inputs = nodeSockets.filter(({ socket }) => socket.direction === "input").length;
            const portBand = Math.max(inputs, nodeSockets.length - inputs) * graphPortSpacing + 3;
            return <div key={nodeId} ref={element => { if (element) nodes.current[nodeId] = element; }}
              className="workflow-graph-node" data-graph-node={nodeId} data-enabled={enabled[nodeId]} data-active={active === nodeId}
              data-moving={movingNode === nodeId} data-status={status?.[nodeId]}
              style={{ left: node.x, top: node.y, width: graphNodeWidth, "--graph-port-band": `${portBand}px` } as CSSProperties}>
              {renderNode(nodeId)}
              {nodeSockets.map(({ socket, anchor }) => {
                const key = graphSocketKey(socket);
                const connected = connectedSockets.has(key);
                const chosen = chosenKey === key;
                const canConnect = chosenPort && chosenPort.direction !== socket.direction && chosenPort.type === socket.type && compatible(chosenPort, socket);
                const port = socketStyle(graph, socket);
                const label = `${nodeId} ${stageTitle(graph, nodeId)} · ${portDirection[socket.direction]} · ${port.label}（${socket.type}）`;
                return <button type="button" key={key} className="workflow-graph-socket" data-workflow-socket={key} data-node-id={nodeId}
                  data-port-type={socket.type} data-port-direction={socket.direction} data-port-target={socket.target} data-connected={connected} data-compatible={canConnect || undefined}
                  aria-pressed={Boolean(chosen)} aria-label={label} title={label} disabled={disabled}
                  style={{ ...colorStyle(port.color), left: anchor.x - node.x, top: anchor.y - node.y }}
                  onClick={() => selectSocket(socket)}>
                  <span className="workflow-graph-socket-label" aria-hidden="true">{port.short}</span>
                </button>;
              })}
            </div>;
          })}
        </div>
      </div>
    </div>
    <div className="workflow-graph-footer">
      {hint && <div className="workflow-graph-connection">
        <span role="status">{hint}</span>
        {disconnectedGraph && <button type="button" disabled={disabled} onClick={disconnect}>断开连线</button>}
      </div>}
      <ul className="workflow-graph-legend" aria-label="端口类型">
        {Object.entries(portStyles).filter(([type]) => portTypes.has(type as WorkflowPortType)).map(([type, { label, color }]) =>
          type === "SEMANTIC_PLAN" && showLayoutFeedback ? <Fragment key={type}>
            <li data-feedback={true} style={colorStyle(layoutFeedbackStyle.color)}>{layoutFeedbackStyle.label}</li>
            <li style={colorStyle(color)}>{label}</li>
          </Fragment> : <li key={type} style={colorStyle(color)} data-feedback={type === "INSPECTION_REPORT"}>{label}</li>)}
      </ul>
    </div>
  </section>;
}
