import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { isBlockVisibleInFilter, type FilterSpec, type SceneBlock, type SceneQueryHandle } from "../../../packages/core/src/index";
import type { Size } from "./scene";
import { blockSurfaceColor } from "./blockColors";

export type Cell = { x: number; z: number };
export type Area = { from: Cell; to: Cell };
export type Tool = "place" | "erase" | "inspect" | "select" | "pan";

export function bounds(area: Area) {
  return {
    minX: Math.min(area.from.x, area.to.x), maxX: Math.max(area.from.x, area.to.x),
    minZ: Math.min(area.from.z, area.to.z), maxZ: Math.max(area.from.z, area.to.z),
  };
}

function useCanvas() {
  const ref = useRef<HTMLCanvasElement>(null);
  const [view, setView] = useState({ w: 0, h: 0, scale: 1 });
  useLayoutEffect(() => {
    const canvas = ref.current!;
    const observer = new ResizeObserver(([entry]) => {
      const { width: w, height: h } = entry.contentRect;
      setView({ w, h, scale: Math.min(window.devicePixelRatio || 1, 2) });
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);
  return { ref, ...view };
}

type PlanProps = {
  size: Size; layer: number; ghost: boolean; filter?: FilterSpec;
  query?: SceneQueryHandle; current?: SceneBlock[]; previous?: SceneBlock[];
  grid?: boolean;
  selected: Cell | null; area: Area | null; tool: Tool; disabled: boolean;
  label?: string; canvasTestId?: string;
  observePalette?: (element: Element, onChange: (palette: PlanPalette) => void) => () => void;
  isReadOnlyBlock?: (block: SceneBlock) => boolean;
  onCanvasKeyDown?: (event: KeyboardEvent<HTMLCanvasElement>) => void;
  onBlockedEdit?: (action: "place" | "erase") => void;
  onCell: (cell: Cell) => void; onArea: (area: Area) => void;
  onHover: (cell: Cell | null) => void;
};

const buildingPlanColors = {
  background: "#eff1f4",
  cell: "#f8f9fa",
  alternateCell: "#f4f5f7",
  grid: "#dce0e4",
  edge: "#b9c0c8",
  coordinate: "#606872",
  selection: "#3b75a5",
  selectionFill: "#87bbed38",
  bevelLight: "#ffffff22",
  bevelShadow: "#00000024",
  direction: "#20170fbb",
  entity: "#eeca79",
};
export type PlanPalette = Readonly<typeof buildingPlanColors>;

export function Plan({ size, layer, query, filter, current, previous, ghost, grid = true, selected, area, tool, disabled,
  label, canvasTestId, observePalette, isReadOnlyBlock, onCanvasKeyDown, onBlockedEdit, onCell, onArea, onHover }: PlanProps) {
  const { ref, w, h, scale } = useCanvas();
  const [palette, setPalette] = useState<PlanPalette>();
  const paint = observePalette && palette ? palette : buildingPlanColors;
  const [camera, setCamera] = useState(() => ({
    zoom: size.width === 100 && size.length === 100 && size.height === 100 && query?.blockCount === 0 ? 5 : 1, dx: 0, dy: 0,
  }));
  const [dragArea, setDragArea] = useState<Area | null>(null);
  const drag = useRef<{ cell: Cell } | { px: number; py: number; dx: number; dy: number } | null>(null);
  const lastHover = useRef<Cell | null>(null);
  const tile = Math.max(0.25, Math.min(120, Math.min(38, (w - 56) / size.width, (h - 56) / size.length) * camera.zoom));
  const left = (w - size.width * tile) / 2 + camera.dx;
  const top = (h - size.length * tile) / 2 + camera.dy;
  const startX = Math.max(0, Math.floor(-left / tile));
  const endX = Math.min(size.width - 1, Math.floor((w - left) / tile));
  const startZ = Math.max(0, Math.floor(-top / tile));
  const endZ = Math.min(size.length - 1, Math.floor((h - top) / tile));
  const visibleCells = Math.max(0, endX - startX + 1) * Math.max(0, endZ - startZ + 1);
  const layerMaps = useMemo(() => {
    const map = (y: number, blocks?: SceneBlock[]) => {
      const count = query?.layerCount(y);
      // Point-look up the viewport if zooming hides most of a dense layer.
      if (count !== undefined && count > visibleCells * 2) return;
      const cells = new Map<number, SceneBlock>();
      const add = (block: SceneBlock) => {
        if (!filter || isBlockVisibleInFilter(block, filter)) cells.set(block.x + block.z * size.width, block);
      };
      if (count && startX <= endX && startZ <= endZ) {
        query!.forEachInBounds({ minX: startX, maxX: endX, minY: y, maxY: y, minZ: startZ, maxZ: endZ }, add);
      }
      else blocks?.forEach(add);
      return cells;
    };
    return { current: map(layer, current), previous: ghost ? map(layer - 1, previous) : undefined };
  }, [size.width, query, filter, layer, current, previous, ghost, visibleCells, startX, endX, startZ, endZ]);

  useLayoutEffect(() => { lastHover.current = null; }, [layer]);

  useLayoutEffect(() => {
    if (observePalette && ref.current) return observePalette(ref.current, setPalette);
  }, [ref, observePalette]);

  useLayoutEffect(() => {
    const canvas = ref.current!;
    const context = canvas.getContext("2d");
    if (!context || !w || !h) return;
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    context.scale(scale, scale);
    context.fillStyle = paint.background;
    context.fillRect(0, 0, w, h);

    const at = (x: number, y: number, z: number, cells?: ReadonlyMap<number, SceneBlock>) => {
      if (cells) return cells.get(x + z * size.width);
      const block = query?.blockAt(x, y, z);
      return block && (!filter || isBlockVisibleInFilter(block, filter)) ? block : undefined;
    };
    context.font = "10px ui-monospace, monospace";
    context.textAlign = "center";
    context.textBaseline = "middle";
    for (let z = startZ; z <= endZ; z++) {
      for (let x = startX; x <= endX; x++) {
        const px = left + x * tile;
        const py = top + z * tile;
        const block = at(x, layer, z, layerMaps.current);
        const lower = ghost && !block ? at(x, layer - 1, z, layerMaps.previous) : undefined;
        context.fillStyle = !grid || (x + z) % 2 === 0 ? paint.cell : paint.alternateCell;
        context.fillRect(px, py, tile, tile);
        if (block || lower) {
          context.save();
          context.globalAlpha = block ? isReadOnlyBlock?.(block) ? 0.65 : 1 : 0.23;
          const state = (block ?? lower)!.state;
          context.fillStyle = blockSurfaceColor(state, "y");
          const inset = tile >= 8 ? 1 : 0;
          context.fillRect(px + inset, py + inset, tile - inset * 2, tile - inset * 2);
          if (tile > 12) {
            context.fillStyle = paint.bevelLight;
            context.fillRect(px + 2, py + 2, tile - 4, 1);
            context.fillStyle = paint.bevelShadow;
            context.fillRect(px + 2, py + tile - 3, tile - 4, 1);
          }
          if (tile > 17 && state.includes("_stairs")) {
            const facing = /facing=(east|south|west|north)/.exec(state)?.[1];
            const arrow = facing === "east" ? "→" : facing === "west" ? "←" : facing === "north" ? "↑" : facing === "south" ? "↓" : "";
            context.fillStyle = paint.direction;
            context.fillText(arrow, px + tile / 2, py + tile / 2, tile - 4);
          }
          if (block?.entity && tile > 14) {
            context.fillStyle = paint.entity;
            context.fillRect(px + tile - 7, py + 3, 4, 4);
          }
          context.restore();
        } else if (tile >= 8 && grid) {
          context.strokeStyle = paint.grid;
          context.strokeRect(px + 0.5, py + 0.5, tile, tile);
        }
      }
    }
    context.strokeStyle = paint.edge;
    context.strokeRect(left + 0.5, top + 0.5, size.width * tile, size.length * tile);
    if (tile >= 15 && grid) {
      context.fillStyle = paint.coordinate;
      for (let x = startX; x <= endX; x++) {
        if (tile < 29 && x % 5 !== 0) continue;
        context.fillText(String(x), left + (x + 0.5) * tile, top - 12);
      }
      context.textAlign = "right";
      for (let z = startZ; z <= endZ; z++) {
        if (tile < 29 && z % 5 !== 0) continue;
        context.fillText(String(z), left - 8, top + (z + 0.5) * tile);
      }
    }

    const drawSelection = (minX: number, minZ: number, width: number, length: number, fill: boolean) => {
      context.strokeStyle = paint.selection;
      context.lineWidth = 2;
      if (fill) {
        context.fillStyle = paint.selectionFill;
        context.fillRect(left + minX * tile, top + minZ * tile, width * tile, length * tile);
      }
      context.strokeRect(left + minX * tile + 1, top + minZ * tile + 1, width * tile - 2, length * tile - 2);
    };
    const activeArea = dragArea ?? area;
    if (activeArea) {
      const { minX, maxX, minZ, maxZ } = bounds(activeArea);
      drawSelection(minX, minZ, maxX - minX + 1, maxZ - minZ + 1, true);
    } else if (selected) drawSelection(selected.x, selected.z, 1, 1, false);
  }, [w, h, scale, tile, left, top, size, startX, endX, startZ, endZ, layer, layerMaps, query, filter, ghost, grid,
    selected, area, dragArea, isReadOnlyBlock, ref, paint]);

  function cellAt(event: PointerEvent<HTMLCanvasElement>, clamp = false): Cell | null {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = Math.floor((event.clientX - rect.left - left) / tile);
    const z = Math.floor((event.clientY - rect.top - top) / tile);
    if (clamp) return { x: Math.min(size.width - 1, Math.max(0, x)), z: Math.min(size.length - 1, Math.max(0, z)) };
    return x >= 0 && x < size.width && z >= 0 && z < size.length ? { x, z } : null;
  }

  return <div className="plan">
    <canvas ref={ref} className={`plan-canvas tool-${tool}`} data-testid={canvasTestId} tabIndex={0}
      aria-label={label ?? `Y=${layer} 方块平面，可通过检查面板输入坐标操作`} onKeyDown={event => {
        if (event.key === "Home" && !event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          setCamera({ zoom: 1, dx: 0, dy: 0 });
        } else onCanvasKeyDown?.(event);
      }}
      onPointerDown={(event) => {
        if (disabled) {
          if (onBlockedEdit && event.isTrusted && event.isPrimary && event.button === 0 && !drag.current &&
              (tool === "place" || tool === "erase") && cellAt(event)) onBlockedEdit(tool);
          return;
        }
        if (event.button !== 0 && event.button !== 1) return;
        if (tool === "pan" || event.button === 1) {
          event.preventDefault();
          drag.current = { px: event.clientX, py: event.clientY, dx: camera.dx, dy: camera.dy };
          event.currentTarget.setPointerCapture(event.pointerId);
          return;
        }
        const cell = cellAt(event);
        if (!cell) return;
        if (tool !== "select") {
          onCell(cell);
          return;
        }
        drag.current = { cell };
        setDragArea({ from: cell, to: cell });
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const dragging = drag.current;
        if (dragging && "px" in dragging) {
          setCamera({ ...camera, dx: dragging.dx + event.clientX - dragging.px, dy: dragging.dy + event.clientY - dragging.py });
          return;
        }
        const cell = cellAt(event, Boolean(dragging));
        if (dragging && cell) setDragArea({ from: dragging.cell, to: cell });
        const previousHover = lastHover.current;
        if (previousHover?.x === cell?.x && previousHover?.z === cell?.z) return;
        lastHover.current = cell;
        onHover(cell);
      }}
      onPointerLeave={() => { lastHover.current = null; onHover(null); }}
      onPointerUp={(event) => {
        const dragging = drag.current;
        drag.current = null;
        setDragArea(null);
        if (dragging && "cell" in dragging) onArea({ from: dragging.cell, to: cellAt(event, true)! });
      }}
      onPointerCancel={() => { drag.current = null; setDragArea(null); }}
    />
    <div className="orientation" aria-hidden="true"><span>↑<b> −Z</b></span><span>+X →</span></div>
    <div className="zoom"><button type="button" aria-label="缩小" onClick={() => setCamera({ ...camera, zoom: Math.max(0.25, camera.zoom / 1.3) })}>−</button>
      <button type="button" title="重置视图" onClick={() => setCamera({ zoom: 1, dx: 0, dy: 0 })}>{Math.round(camera.zoom * 100)}%</button>
      <button type="button" aria-label="放大" onClick={() => setCamera({ ...camera, zoom: Math.min(30, camera.zoom * 1.3) })}>+</button></div>
  </div>;
}

export function Preview({ blocks }: { blocks: SceneBlock[] }) {
  const { ref, w, h, scale } = useCanvas();
  useLayoutEffect(() => {
    const context = ref.current!.getContext("2d");
    if (!context || !w || !h) return;
    ref.current!.width = Math.round(w * scale);
    ref.current!.height = Math.round(h * scale);
    context.scale(scale, scale);
    if (blocks.length > 12000 || blocks.length === 0) return;
    const project = (x: number, y: number, z: number) => [x - z, (x + z) * 0.48 - y * 1.12];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const occupied = new Set<string>();
    for (const block of blocks) {
      const { x, y, z } = block;
      const [px, py] = project(x, y, z);
      minX = Math.min(minX, px - 1);
      maxX = Math.max(maxX, px + 1);
      minY = Math.min(minY, py - 1.12);
      maxY = Math.max(maxY, py + 0.96);
      occupied.add(`${x},${y},${z}`);
    }
    const unit = Math.min((w - 14) / (maxX - minX), (h - 18) / (maxY - minY), 14);
    context.translate((w - (maxX + minX) * unit) / 2, (h - (maxY + minY) * unit) / 2);
    context.scale(unit, unit);
    const polygon = (points: number[][], color: string) => {
      context.beginPath();
      for (const [index, [x, y]] of points.entries()) {
        if (index === 0) context.moveTo(x, y);
        else context.lineTo(x, y);
      }
      context.closePath();
      context.fillStyle = color;
      context.fill();
    };
    const sorted = [...blocks].sort((a, b) => (a.x + a.y + a.z) - (b.x + b.y + b.z));
    for (const { x, y, z, state } of sorted) {
      const a = project(x, y + 1, z), b = project(x + 1, y + 1, z);
      const c = project(x + 1, y + 1, z + 1), d = project(x, y + 1, z + 1);
      const f = project(x + 1, y, z), g = project(x + 1, y, z + 1), j = project(x, y, z + 1);
      if (!occupied.has(`${x + 1},${y},${z}`)) {
        polygon([b, c, g, f], blockSurfaceColor(state, "x"));
        polygon([b, c, g, f], "#10191450");
      }
      if (!occupied.has(`${x},${y},${z + 1}`)) {
        polygon([d, c, g, j], blockSurfaceColor(state, "z"));
        polygon([d, c, g, j], "#10191430");
      }
      if (!occupied.has(`${x},${y + 1},${z}`)) {
        polygon([a, b, c, d], blockSurfaceColor(state, "y"));
        polygon([a, b, c, d], "#ffffff13");
      }
    }
  }, [blocks, ref, w, h, scale]);
  return <div className="preview-canvas"><canvas ref={ref} aria-label="方块等距预览" role="img" />
    {blocks.length > 12000 && <p>此工程使用分层视图检查</p>}
    {blocks.length === 0 && <p>场景内还没有方块</p>}
  </div>;
}
