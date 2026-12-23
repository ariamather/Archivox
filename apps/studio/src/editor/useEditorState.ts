import { acceptsStroke, activeSite } from "../site/session.ts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { clipBoundsFromBox, normalizeFilterSpec, type FilterSpec, type SceneBlock, type ScenePart } from "../../../../packages/core/src/index";
import { partMatcher } from "../../../../packages/core/src/parts";
import { sameBlock } from "../../../../packages/core/src/sceneValues.ts";
import { integerInRange } from "../../../../packages/core/src/workflowNumbers.ts";
import { planGrowth } from "../../../../packages/agent-tools/src/planGrowth.ts";
import { buildProjectBounds } from "../../../../packages/agent-tools/src/build-edit";
import { parseBlockState } from "../../../../packages/mod-resources/src/blockstates";
import type { TemplateEdit } from "../../../../packages/mod-resources/src/block-templates.ts";
import { emptyInspection, type InspectionSettings } from "../../../../packages/project-file/src/inspection";
import type { AgentStructureView, AgentViewCommand } from "../agentStructure";
import type { AgentViewportCapture, AgentViewportMemory, AgentViewportNavigation } from "../BuildViewport";
import { buildPositionKey, insideBuildGrid, type BuildSelection, type BuildVolume } from "@voxel/workflow-kernel/buildInspection";
import { buildSelectionBounds } from "../buildContext";
import { bounds, type Area, type Cell, type Tool } from "../Canvas";
import { useCircuit, redstoneState } from "../CircuitPanel";
import { partHierarchy } from "../partHierarchy";
import { paintBlock } from "../blockPaint";
import { perf } from "../perf.ts";
import { emptyScene } from "../projectSceneProjection.ts";
import { projectContainsBox, projectViewportKey } from "../projectSize.ts";
import { air, palette, type Size } from "../scene";
import type { Asset, AssetVersion } from "../projectStore/assets.ts";
import type { StudioSymbol } from "../StudioIcon";
import type { useProjectSession, StageProjectEdit } from "../project/useProjectSession.ts";
import type { useProjectFiles } from "../project/useProjectFiles.ts";
import { beginEdit, projectPerfToken, type EditMeasurement } from "../project/sessionPerformance.ts";
import { captureEditorGesture, cellBox, verifyTemplateGesture, type EditorBox } from "../projectStore/session.ts";
import { useEditorLivePolicy } from "./useEditorLivePolicy.ts";

export const tools: readonly [Tool, StudioSymbol, string, string][] = [
  ["place", "plus", "放置", "B"], ["erase", "erase", "擦除", "E"],
  ["inspect", "inspect", "检查", "I"], ["select", "select", "框选", "S"], ["pan", "pan", "平移", "H"],
];
export const writesBlocks = (tool: Tool) => tool === "place" || tool === "erase";
const emptyBlocks: SceneBlock[] = [];
type Position = Cell & { y: number };

function selectionFits(size: Size, layer: number, endLayer: number | undefined, selected: Cell | null, area: Area | null,
  marked: BuildSelection | null, shared: BuildVolume | null) {
  const inside = ({ x, y, z }: Position) => insideBuildGrid(size, x, y, z);
  if (selected && !inside({ ...selected, y: layer })) return false;
  if (endLayer !== undefined && (endLayer < 0 || endLayer >= size.height)) return false;
  if (area && (!inside({ ...area.from, y: layer }) || !inside({ ...area.to, y: layer }))) return false;
  const markedBounds = buildSelectionBounds(marked);
  return (!markedBounds || projectContainsBox(size, markedBounds)) && (!shared || projectContainsBox(size, shared));
}

function resizeStructureView(view: AgentStructureView, size: Size): AgentStructureView {
  const { maxLayer, focus, pose } = view;
  const nextLayer = maxLayer === undefined ? undefined : Math.max(0, Math.min(maxLayer, size.height - 1));
  const nextFocus = focus && !projectContainsBox(size, focus) ? undefined : focus;
  if (nextLayer === maxLayer && nextFocus === focus && pose === undefined) return view;
  return { ...view, maxLayer: nextLayer, focus: nextFocus, pose: undefined };
}

type Inputs = {
  session: ReturnType<typeof useProjectSession>;
  title: string;
  dismissDialog: () => void;
  isKeyboardBlocked: () => boolean;
  saveExport: ReturnType<typeof useProjectFiles>["saveExport"];
};

function useViewportState(size: Size | undefined, maxLayer: number, projectSession: string, sessionHandle: Inputs["session"]["handle"]) {
  const [storedEndLayer, setEndLayer] = useState<number>();
  const [storedPartId, setPartId] = useState<string>();
  const [storedLayer, setLayer] = useState(0);
  const [storedSelected, setSelected] = useState<Cell | null>(null);
  const [storedArea, setArea] = useState<Area | null>(null);
  const [storedHover, setHover] = useState<Cell | null>(null);
  const [storedClip, setClip] = useState(false);
  const [storedMarked, setMarked] = useState<BuildSelection | null>(null);
  const [storedCut, setCut] = useState<BuildVolume>();
  const [storedSharedSelection, setSharedSelection] = useState<BuildVolume | null>(null);
  const [storedStructureView, setStructureView] = useState<AgentStructureView>({});
  const [storedAgentViewCommand, setAgentViewCommand] = useState<AgentViewCommand>();
  const viewportKey = size ? projectViewportKey(projectSession, size) : projectSession;
  const agentViewportMemory = useMemo<AgentViewportMemory>(() => ({ current: null }), [viewportKey]);
  const committedViewport = useRef(agentViewportMemory);
  const viewportChanged = committedViewport.current !== agentViewportMemory;
  const layer = size ? Math.max(0, Math.min(storedLayer, viewportChanged ? size.height - 1 : maxLayer)) : storedLayer;
  const clearSelection = viewportChanged && size && !selectionFits(size, storedLayer, storedEndLayer, storedSelected,
    storedArea, storedMarked, storedSharedSelection);
  const endLayer = clearSelection ? undefined : storedEndLayer;
  const partId = clearSelection ? undefined : storedPartId;
  const selected = clearSelection ? null : storedSelected;
  const area = clearSelection ? null : storedArea;
  const marked = clearSelection ? null : storedMarked;
  const sharedSelection = clearSelection ? null : storedSharedSelection;
  const hover = viewportChanged ? null : storedHover;
  const clearCut = viewportChanged && size && storedCut && !projectContainsBox(size, storedCut);
  const cut = clearCut ? undefined : storedCut;
  const clip = clearCut ? false : storedClip;
  const structureView = viewportChanged && size ? resizeStructureView(storedStructureView, size) : storedStructureView;
  const agentViewCommand = viewportChanged ? undefined : storedAgentViewCommand;

  useLayoutEffect(() => {
    committedViewport.current = agentViewportMemory;
    if (layer !== storedLayer) setLayer(layer);
    if (clearSelection) { setSelected(null); clearRegion(); }
    if (clearCut) { setCut(undefined); setClip(false); }
    if (viewportChanged) {
      setHover(null);
      setAgentViewCommand(undefined);
      if (structureView !== storedStructureView) setStructureView(structureView);
    }
  });

  function viewportIsCurrent() {
    const live = sessionHandle?.readProject();
    return live && committedViewport.current === agentViewportMemory && projectViewportKey(projectSession, live.size) === viewportKey;
  }

  function clearRegion() {
    setArea(null);
    setMarked(null);
    setSharedSelection(null);
    setEndLayer(undefined);
    setPartId(undefined);
  }

  return { viewportKey, agentViewportMemory, viewportIsCurrent, layer, endLayer, partId, selected, area, marked, sharedSelection,
    hover, cut, clip, structureView, agentViewCommand, setLayer, setEndLayer, setPartId, setSelected, setArea, setMarked, setSharedSelection,
    setHover, setCut, setClip, setStructureView, setAgentViewCommand, clearRegion };
}

export function useEditorState({ session, title, dismissDialog, isKeyboardBlocked, saveExport }: Inputs) {
  const { actions: projectActions, project, handle: sessionHandle, busy, dirty, setError, setNotice } = session;
  const { recordEditRejection } = projectActions;
  const projectSession = sessionHandle?.id ?? "";
  const history = project?.history;
  const query = history?.query ?? emptyScene.query;
  const [tool, setTool] = useState<Tool>("inspect");
  const [brush, setBrush] = useState<string>(palette[0][0]);
  const [ghost, setGhost] = useState(true);
  const [side, setSide] = useState<"structure" | "materials">("structure");
  const [view, setView] = useState<"3d" | "plan">("3d");
  const [freeView, setFreeView] = useState(false);
  const [isolated, setIsolated] = useState<string>();
  const [agentIsolated, setAgentIsolated] = useState<string[]>([]);
  const [hidden, setHidden] = useState<string[]>([]);
  const [wholeLedger, setWholeLedger] = useState(false);
  const agentCapture: AgentViewportCapture = useRef(null);
  const agentNavigation: AgentViewportNavigation = useRef(null);
  const canvasArea = useRef<HTMLDivElement>(null);
  const height = project?.size.height ?? 1;
  const virtualLayer = !!project?.expandable && planGrowth(project.size, true,
    [{ x: 0, y: height, z: 0, state: brush }]).ok;
  const maxLayer = virtualLayer ? height : height - 1;
  const { viewportKey, agentViewportMemory, viewportIsCurrent, layer, endLayer, partId, selected, area, marked, sharedSelection,
    hover, cut, clip, structureView, agentViewCommand, setLayer, setEndLayer, setPartId, setSelected, setArea, setMarked, setSharedSelection,
    setHover, setCut, setClip, setStructureView, setAgentViewCommand, clearRegion } = useViewportState(project?.size, maxLayer, projectSession, sessionHandle);
  const historySelection = useMemo(() => ({}), [viewportKey, layer, endLayer, partId, selected, area, marked, sharedSelection, freeView]);
  const committedHistorySelection = useRef(historySelection);
  useLayoutEffect(() => { committedHistorySelection.current = historySelection; }, [historySelection]);

  // BuildViewport resets the current pointer gesture when this callback changes.
  const onViewportFreeView = useCallback((active: boolean) => setFreeView(active), [viewportKey]);

  const lighting = structureView.lighting;
  const perfToken = project && projectPerfToken(project);
  const circuit = useCircuit(query, project?.size, Boolean(project && view === "3d"),
    lighting === "night" ? 0 : lighting === "sunset" ? 7 : 15, history?.hasCircuitCandidates, history?.patchMode === "cold", perfToken);

  function reset(initial: number) {
    circuit.enable(false);
    setLayer(initial);
    setSelected(null);
    setArea(null);
    setMarked(null);
    setEndLayer(undefined);
    setPartId(undefined);
    setHover(null);
    setView("3d");
    setClip(false);
    setCut(undefined); setHidden([]); setIsolated(undefined); setWholeLedger(false);
    setAgentIsolated([]); setSharedSelection(null); setStructureView({}); setAgentViewCommand(undefined);
    setTool("inspect");
    setSide("structure");
  }

  function editLocked() {
    const blocked = projectActions.readBlocked();
    return !sessionHandle?.isCurrent() || freeView || blocked.busy || Boolean(blocked.edit);
  }

  function edit(action: string, stage: StageProjectEdit, title?: string, measurement?: EditMeasurement) {
    if (freeView) { recordEditRejection(action, "handler", measurement); return; }
    return projectActions.edit(sessionHandle, action, stage, title, measurement);
  }

  function editBlocks(action: string, footprint: EditorBox, blocks: SceneBlock[],
    part?: ScenePart, measurement?: EditMeasurement, mask?: ReadonlySet<string>) {
    const policy = livePolicy.read();
    const live = sessionHandle?.readProject();
    if (!policy || !live) { recordEditRejection(action, "handler", measurement); return; }
    if (!acceptsStroke(activeSite(), footprint, mask)) {
      setError("笔刷跨出当前单元领地，整次操作已取消。请切换单元或提议扩地。");
      return;
    }
    const capture = captureEditorGesture(footprint, blocks, position => live.history.blockAt(position), mask);
    return policy.withGesture(capture, () => edit(action, history => history.stageEdit({
      blocks, ...(part && { partChanges: [part] }),
    }), undefined, measurement));
  }

  function moveHistory(action: string, destination: (cursor: number, latest: number) => number) {
    if (freeView) { recordEditRejection(action, "handler"); return; }
    return projectActions.moveHistory(sessionHandle, action, destination, () => committedHistorySelection.current === historySelection);
  }

  const listedLayers = useMemo(() => {
    const elevations = new Set([layer]);
    query.forEachLayer(y => elevations.add(y));
    return [...elevations].sort((a, b) => a - b);
  }, [query, layer]);
  const selectedX = selected?.x;
  const selectedZ = selected?.z;
  const selectedPosition = useMemo(() => selected ? { ...selected, y: layer } : null, [selected, layer]);
  // blockAt copies its result. Keep the expected block stable for the editor's async load and apply.
  const focused = useMemo(() => selectedX === undefined || selectedZ === undefined ? undefined
    : history?.blockAt({ x: selectedX, y: layer, z: selectedZ }), [history, selectedX, selectedZ, layer]);
  const templateFocus = useRef<{ block: SceneBlock | undefined; freeView: boolean }>(null);
  const templateApply = useRef<(next: SceneBlock, expected: SceneBlock, prepared: TemplateEdit) => void | Promise<void>>(null);
  useLayoutEffect(() => {
    templateFocus.current = { block: focused, freeView };
    templateApply.current = async (next, expected, prepared) => {
      const blockId = parseBlockState(expected.state)?.id;
      if (!sessionHandle?.isCurrent() || !blockId || templateFocus.current?.block !== expected || templateFocus.current.freeView) return;
      const writer = sessionHandle.bindWriter();
      const edit = structuredClone(prepared);
      const dataVersion = project?.document?.dataVersion;
      const verified = await verifyTemplateGesture(expected, next, edit, dataVersion);
      if (!writer.isCurrent() || templateFocus.current?.block !== expected || templateFocus.current.freeView || editLocked() ||
          !sameBlock(sessionHandle?.readProject()?.history.blockAt(expected), expected)) return;
      await editBlocks("blockTemplate", cellBox(expected), [verified]);
    };
    return () => { templateApply.current = null; templateFocus.current = null; };
  });
  const applyFocusedTemplate = useCallback((next: SceneBlock, expected: SceneBlock, prepared: TemplateEdit) =>
    templateApply.current?.(next, expected, prepared), []);
  const toolsDisabled = Boolean(busy) || dirty;
  const editingDisabled = Boolean(busy) || Boolean(projectActions.readBlocked().edit) || freeView;

  const onKey = useRef<(event: KeyboardEvent) => void>(null);
  useLayoutEffect(() => {
    onKey.current = event => {
      const target = event.target;
      if (isKeyboardBlocked() || !project || event.altKey ||
          (target instanceof HTMLElement && target.closest("input, textarea, select, [contenteditable], #workflow-board"))) return;
      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && (key === "z" || key === "y")) {
        event.preventDefault();
        const redoing = key === "y" || event.shiftKey;
        if (editLocked()) {
          recordEditRejection(redoing ? "redo" : "undo", "keyboard");
        } else if (redoing) redo();
        else undo();
      } else if (!freeView && !event.metaKey && !event.ctrlKey) {
        const match = tools.find(([, , , letter]) => letter.toLowerCase() === key);
        if (match) {
          event.preventDefault();
          chooseTool(match[0]);
        }
        if (key === "c" && view === "3d" && !event.repeat) setClip((active) => !active);
        if (key === "escape" && !event.repeat) { setSelected(null); clearRegion(); }
      }
    };
  });
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => onKey.current?.(event);
    window.addEventListener("keydown", keydown);
    // Disabled buttons suppress click. Capture the primary physical pointer attempt before control dispatch.
    const onDisabledEdit = (event: PointerEvent) => {
      if (!event.isTrusted || !event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return;
      const control = event.target.closest<HTMLButtonElement>("button:disabled");
      const action = control?.dataset.perfEdit ??
        (control?.closest(".history-restore") ? "restoreVersion" : undefined) ??
        (control?.closest(".asset-place") ? "placeAsset" : undefined) ??
        (control?.matches(".project-title") ? "rename" : undefined) ??
        (control?.matches(".block-detail .mod-state-commit") ?
          control.closest(".template-editor") ? "blockTemplate" : "blockProperties" : undefined);
      if (action) recordEditRejection(action, "disabledControl");
    };
    document.addEventListener("pointerdown", onDisabledEdit, true);
    return () => {
      window.removeEventListener("keydown", keydown);
      document.removeEventListener("pointerdown", onDisabledEdit, true);
    };
  }, [recordEditRejection]);

  function undo() {
    void moveHistory("undo", cursor => Math.max(0, cursor - 1));
  }

  function redo() {
    void moveHistory("redo", (cursor, latest) => Math.min(latest, cursor + 1));
  }

  function restoreVersion(version: number) {
    if (editLocked()) { recordEditRejection("restoreVersion", "handler"); return; }
    if (version === sessionHandle?.readProject()?.history.version) return;
    dismissDialog();
    void moveHistory("restoreVersion", () => version);
  }

  function changeLayer(next: number) {
    if (!project || !Number.isInteger(next)) return;
    setLayer(Math.max(0, Math.min(maxLayer, next)));
    clearRegion();
    setHover(null);
  }

  function setCell(cell: Cell, action: Tool = tool, elevation = layer) {
    const project = sessionHandle?.readProject();
    if (!project || ![cell.x, cell.z, elevation].every(Number.isSafeInteger)) return;
    const position = { x: cell.x, y: elevation, z: cell.z };
    if (writesBlocks(action) && !acceptsStroke(activeSite(), cellBox(position))) {
      setError("邻接单元只读，请先切换聚焦单元。");
      return;
    }
    if (Math.min(cell.x, cell.z, elevation) < 0) return;
    if (!insideBuildGrid(project.size, cell.x, elevation, cell.z)) {
      const preview = planGrowth(project.size, !!project.expandable, [{ ...position, state: brush }]);
      if (!preview.ok) {
        if (action === "place") setError("无法在此处扩展，请先调整工程尺寸。");
        return;
      }
      if (action !== "place" && (elevation !== maxLayer || cell.x >= project.size.width || cell.z >= project.size.length)) return;
    }
    const changesBlocks = writesBlocks(action);
    if (freeView || changesBlocks && editLocked()) {
      if (changesBlocks) recordEditRejection(action, "handler");
      return;
    }
    const measurement = perf && changesBlocks ? beginEdit(action, project) : undefined;
    if (!changesBlocks || !region) {
      setLayer(elevation);
      setSelected({ x: cell.x, z: cell.z });
    }
    if (!changesBlocks) { clearRegion(); return; }
    const state = action === "place" ? brush : air;
    const existing = project.history.blockAt({ ...cell, y: elevation });
    const next = paintBlock({ x: cell.x, y: elevation, z: cell.z }, state, existing);
    if (existing?.state === next.state) {
      if (measurement) perf?.mark("inputNoop", measurement);
      return;
    }
    void editBlocks(action, cellBox(next), [next], undefined, measurement);
  }

  function applyFocusedProperties(state: string, expected: string) {
    if (!focused || focused.state !== expected || state === expected) return;
    if (editLocked()) {
      recordEditRejection("blockProperties", "handler");
      return;
    }
    const previous = parseBlockState(expected);
    if (!previous || parseBlockState(state)?.id !== previous.id) return;
    void editBlocks("blockProperties", cellBox(focused), [{ ...focused, state }]);
  }

  function chooseTool(next: Tool) {
    if (freeView || writesBlocks(next) && editLocked()) return;
    setTool(next);
    setStructureView(view => view.marking ? { ...view, marking: undefined } : view);
    if (next === "place") setSide("materials");
    if (next === "inspect" || next === "select") setSide("structure");
  }

  function changeView(next: "3d" | "plan") {
    setView(next);
    setHover(null);
  }

  const parts = useMemo(() => history?.parts() ?? [], [history]);
  const selectedPart = parts.find((part) => part.id === partId);
  const hierarchy = useMemo(() => partHierarchy(parts), [parts]);
  const filter = useMemo<FilterSpec>(() => {
    function affected(ids: readonly string[]) {
      const set = new Set(ids);
      return parts.filter(part => {
        for (let item: ScenePart | undefined = part; item; item = hierarchy.parentOf(item)) {
          if (set.has(item.id)) return true;
        }
        return false;
      });
    }
    const only = affected(isolated ? [isolated, ...agentIsolated] : agentIsolated);
    const excluded = affected(hidden);
    const section = clip ? cut : undefined;
    return normalizeFilterSpec({
      cut: section && clipBoundsFromBox(section),
      visibleBounds: structureView.maxLayer !== undefined && project ? clipBoundsFromBox(buildProjectBounds(project.size)) : undefined,
      maxLayer: structureView.maxLayer, includeParts: only, excludeParts: excluded,
      display: { showGrid: structureView.grid ?? false, showPreview: structureView.showPreview },
    });
  }, [parts, hierarchy, isolated, agentIsolated, hidden, cut, clip, structureView.maxLayer, structureView.grid, structureView.showPreview, project?.size]);
  const mask = useMemo(() => marked?.kind === "blocks" ? new Set(marked.positions.map(buildPositionKey)) : undefined,[marked]);
  const region = useMemo(() => {
    const markedBounds = buildSelectionBounds(marked);
    if (markedBounds) return markedBounds;
    if (!area) return;
    const { minX, maxX, minZ, maxZ } = bounds(area);
    return { min: { x: minX, y: Math.min(layer, endLayer ?? layer), z: minZ },
      max: { x: maxX, y: Math.max(layer, endLayer ?? layer), z: maxZ } };
  }, [area, layer, endLayer, marked]);
  const chosenBlocks = useMemo(() => {
    if (!region) return emptyBlocks;
    const chosen: SceneBlock[] = [];
    if (marked?.kind === "blocks") {
      for (const { x, y, z } of marked.positions) {
        const block = query.blockAt(x, y, z);
        if (block) chosen.push(block);
      }
    } else query.forEachInBounds(clipBoundsFromBox(region), block => chosen.push(block));
    return chosen;
  }, [query, region, marked]);
  const selection = useMemo(() => {
    if (!region) return;
    const { min, max } = region;
    const chosen = chosenBlocks
      .map((block) => ({ ...block, x: block.x - min.x, y: block.y - min.y, z: block.z - min.z }));
    return { title: selectedPart?.name, size: { width: max.x - min.x + 1, height: max.y - min.y + 1, length: max.z - min.z + 1 }, blocks: chosen };
  }, [chosenBlocks, region, selectedPart?.name]);

  const agentRange = useMemo(() => {
    if (region) return region;
    if (!selected) return null;
    const point = { ...selected, y: layer };
    return { min: point, max: point };
  }, [region, selected, layer]);
  const selectionKind = marked?.kind ?? (area ? "area" : selected ? "cell" : null);
  const rangeKey = useMemo(() => JSON.stringify([viewportKey, layer === height, selectionKind, partId, agentRange,
    mask ? Array.from(mask).sort() : null]), [viewportKey, layer, height, selectionKind, partId, agentRange, mask]);
  const currentBuildSelection: BuildSelection | null = marked?.kind === "blocks" && marked.positions.length ? marked
    : agentRange ? { kind: "box", ...agentRange } : null;
  const livePolicy = useEditorLivePolicy(sessionHandle, { selection: region ?? null, selectionMask: mask });

  function selectPart(part: ScenePart) {
    if (freeView) return;
    setSharedSelection(null);
    if (part.manual) {
      applyViewportSelection({ kind: "blocks", positions: componentCells(part) });
      setPartId(part.id);
      return;
    }
    setMarked(null);
    setArea({ from: { x: part.min.x, z: part.min.z }, to: { x: part.max.x, z: part.max.z } });
    setLayer(part.min.y);
    setEndLayer(part.max.y);
    setPartId(part.id);
    setSelected({ x: part.min.x, z: part.min.z });
    setView("plan");
  }

  function componentCells(part: ScenePart) {
    const match = partMatcher(part);
    const positions = new Map<string, Position>();
    query.forEachInBounds(clipBoundsFromBox(part), block => {
      if (match(block)) positions.set(buildPositionKey(block), { x: block.x, y: block.y, z: block.z });
    });
    if (!part.blocks) for (const cell of part.cells ?? []) positions.set(buildPositionKey(cell), cell);
    return [...positions.values()];
  }

  function smartComponentCells(position: Position, group: boolean) {
    const block = project?.history.blockAt(position);
    if (!block) return [];
    const picked = [...hierarchy.ordered].reverse().find(part => partMatcher(part)(block));
    if (!picked) return [];
    if (!group || !picked.group) return componentCells(picked);
    const parentId = hierarchy.parentOf(picked)?.id;
    const related = parts.filter(part => part.group === picked.group && hierarchy.parentOf(part)?.id === parentId);
    return [...new Map(related.flatMap(part => componentCells(part)).map(cell => [buildPositionKey(cell), cell])).values()];
  }

  function updateViewportSelection(update: () => void) {
    if (viewportIsCurrent()) update();
  }

  function applyViewportSelection(value: BuildSelection | null) {
    if (freeView) return;
    updateViewportSelection(() => {
      setSharedSelection(null); setMarked(value); setArea(null); setSelected(null);
      setEndLayer(undefined); setPartId(undefined); setSide("structure");
    });
  }

  function currentRegion() {
    return region && viewportIsCurrent() ? region : undefined;
  }

  function namePart(event: FormEvent) {
    event.preventDefault();
    if (editLocked()) { recordEditRejection("namePart", "handler"); return; }
    const bounds = currentRegion();
    if (!bounds || !title.trim()) return;
    const part = { ...(selectedPart?.manual ? selectedPart : bounds), id: selectedPart?.id ?? crypto.randomUUID(), name: title.trim() };
    void edit("namePart", history => history.stageEdit({ partChanges: [part] }));
    setPartId(part.id);
    dismissDialog();
  }

  function fillArea() {
    if (editLocked()) {
      recordEditRejection("fill", "handler");
      return;
    }
    const bounds = currentRegion();
    if (!bounds || !selection) return;
    const { min, max } = bounds;
    const { width, height, length } = selection.size;
    if ((mask?.size ?? width * height * length) > 100000) {
      setError("每次最多可填充 100,000 格。请缩小选区。");
      return;
    }
    const latest = sessionHandle?.readProject();
    const measurement = latest && beginEdit("fill", latest);
    const changes: SceneBlock[] = [];
    function fill({x,y,z}: Position) {
      const previous = latest?.history.blockAt({ x, y, z });
      const next = paintBlock({ x, y, z }, brush, previous);
      if (next.state !== previous?.state) changes.push(next);
    }
    if (marked?.kind === "blocks") marked.positions.forEach(fill);
    else for (let y = min.y; y <= max.y; y++) for (let z = min.z; z <= max.z; z++) for (let x = min.x; x <= max.x; x++) fill({x,y,z});
    void editBlocks("fill", bounds, changes, undefined, measurement, mask);
  }

  function updateInspection(inspection: InspectionSettings) {
    if (freeView) { recordEditRejection("inspection", "handler"); return; }
    projectActions.updateInspection(sessionHandle, inspection);
  }

  function placeAsset(asset: Asset, version: AssetVersion) {
    if (!project || !viewportIsCurrent() || asset.projectId !== project.id || !asset.versions.includes(version) || !selected || editLocked()) {
      recordEditRejection("placeAsset", "handler");
      return;
    }
    const min = { ...selected, y: layer };
    const max = { x: min.x + version.size.width - 1, y: min.y + version.size.height - 1, z: min.z + version.size.length - 1 };
    const part = { id: crypto.randomUUID(), name: asset.title, min, max };
    const blocks = version.blocks.map((block) => ({
      ...block, x: min.x + block.x, y: min.y + block.y, z: min.z + block.z,
    }));
    const preview = planGrowth(project.size, !!project.expandable, blocks);
    if (!preview.ok || !projectContainsBox(preview.plan.size, part)) {
      setError(preview.ok ? "素材部件包含越界空气，请先调整工程尺寸或缩小素材范围。" : "素材超出工程边界，请先调整工程尺寸。");
      return;
    }
    dismissDialog();
    void editBlocks("placeAsset", { min, max }, blocks, part);
  }

  const settings = project?.inspection ?? emptyInspection;
  const viewSelection = useMemo<BuildSelection | null>(() => marked ?? (region ? { kind: "box", ...region } : null), [marked, region]);
  function selectArea(next: Area) {
    updateViewportSelection(() => {
      clearRegion();
      setArea(next);
      setSelected(next.from);
      setSide("structure");
    });
  }

  function selectForAgent(box: BuildVolume | null) {
    clearRegion();
    setSelected(null);
    setSharedSelection(box);
    setMarked(box ? { kind: "box", ...box } : null);
  }

  function changeEndLayer(next: number) {
    if (!project || !integerInRange(next, 0, maxLayer)) return;
    setEndLayer(next);
    setPartId(undefined);
  }

  function togglePart(id: string) {
    setHidden(old => old.includes(id) ? old.filter(value => value !== id) : [...old, id]);
  }

  function isolatePart(id?: string) {
    setIsolated(id);
    setAgentIsolated([]);
    if (id) setHidden(old => old.filter(value => value !== id));
  }

  function pruneParts(remaining: ReadonlySet<string>) {
    setHidden(ids => ids.filter(id => remaining.has(id)));
    setAgentIsolated(ids => ids.filter(id => remaining.has(id)));
    setIsolated(id => id && !remaining.has(id) ? undefined : id);
    setPartId(id => id && !remaining.has(id) ? undefined : id);
  }

  function chooseBrush(state: string) {
    if (editLocked()) return;
    setBrush(state);
    chooseTool("place");
  }

  function removePart(part: ScenePart) {
    void edit("removePart", history => history.stageEdit({ partChanges: [{ id: part.id, removed: true }] }));
  }

  function saveNote(pitch: number) {
    if (!focused || !integerInRange(pitch, 0, 24)) return;
    const state = redstoneState(focused.state, "note", String(pitch));
    void editBlocks("notePitch", cellBox(focused), [{ ...focused, state }]);
  }

  function exportLedger(csv: string, scope: string) {
    if (!project || projectActions.readBlocked().dirty) return;
    void projectActions.run("正在导出材料表", async () => {
      await saveExport(project, "csv", project.title + "-材料", new TextEncoder().encode("\uFEFF" + csv), { scope });
    });
  }

  function copyLedger(csv: string) {
    if (projectActions.readBlocked().dirty) return;
    void projectActions.run("正在复制材料表", async () => {
      await navigator.clipboard.writeText(csv);
      setNotice("材料表已复制。");
    });
  }

  async function exportMedia(format: "png" | "mp4", blob: Blob) {
    if (project) await saveExport(project, format, project.title, new Uint8Array(await blob.arrayBuffer()));
  }

  return {
    query, circuit, perfToken, projectSession, toolsDisabled, editingDisabled, livePolicy,
    selection: { selected, selectedPosition, area, hover, marked, sharedSelection, endLayer, focused, region, mask, asset: selection,
      viewSelection, agentRange, rangeKey, currentBuildSelection },
    view: { mode: view, layer, maxLayer, tool, brush, ghost, side, freeView, clip, cut, structureView,
      filter, listedLayers, wholeLedger, settings },
    parts: { all: parts, selected: selectedPart, id: partId, hidden, isolated, agentIsolated },
    viewport: { viewportKey, canvasArea, agentCapture, agentViewportMemory, agentNavigation, agentViewCommand, onViewportFreeView },
    actions: { reset, changeView, changeLayer, changeEndLayer, setSide, chooseTool, undo, redo, restoreVersion,
      selectPart, selectArea, setCell, setHover, namePart, updateInspection, fillArea, placeAsset, removePart,
      applyFocusedProperties, applyFocusedTemplate, applyViewportSelection, smartComponentCells, saveNote,
      isolatePart, togglePart, chooseBrush, setClip, setCut, setGhost, setWholeLedger, recordEditRejection,
      exportLedger, copyLedger, exportMedia },
    agent: { setStructureView, setAgentViewCommand, setTool, setBrush, setHidden, setIsolated, setAgentIsolated,
      setView, selectForAgent, pruneParts },
  };
}
