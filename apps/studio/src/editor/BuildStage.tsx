import { useMemo, type ReactNode } from "react";
import { blockTemplate, templateBrushState } from "../../../../packages/mod-resources/src/block-templates";
import { buildPositionKey } from "@voxel/workflow-kernel/buildInspection";
import { BlockStateEditor } from "../BlockStateEditor";
import { Plan } from "../Canvas";
import { CircuitPanel } from "../CircuitPanel";
import { ModResources } from "../ModResources";
import { perf } from "../perf.ts";
import type { PageScene } from "../projectSceneProjection.ts";
import { air, material, palette } from "../scene";
import { Icon } from "../StudioIcon";
import { TemplateBlockEditor } from "../TemplateBlockEditor";
import type { useModCatalog } from "../modCatalog";
import type { useProjectDialogState } from "../project/ProjectDialogs";
import type { Project } from "../project/useProjectSession.ts";
import type { WorkflowOverlayItem } from "../workflowGuideOverlay.ts";
import type { ViewportMaterials } from "../BuildViewport";
import { MaterialLedger } from "./MaterialLedger";
import { PartTree } from "./PartTree";
import { tools, writesBlocks, type useEditorState } from "./useEditorState";
import { useViewportModule } from "./viewportModel";

type Editor = ReturnType<typeof useEditorState>;
type MaterialLibrary = ReturnType<typeof useModCatalog>;
type Materials = {
  catalog: MaterialLibrary["catalog"];
  libraryActions: Omit<MaterialLibrary, "catalog" | "initialMaterialsReady" | "readSettledCatalog">;
  baseReady: boolean;
  baseLoading: boolean;
  viewport: ViewportMaterials;
};
type Overlays = {
  items: readonly WorkflowOverlayItem[];
  guides?: readonly WorkflowOverlayItem[];
  selected?: string;
  select: (id: string) => void;
  onViewportGuide?: (id: string) => void;
};
type Controls = {
  showDetails: () => void;
  presentDialog: ReturnType<typeof useProjectDialogState>["presentDialog"];
};
type Props = {
  project: Project;
  editor: Editor;
  scene: PageScene;
  materials: Materials;
  overlays: Overlays;
  layout: string;
  detailsVisible: boolean;
  suspended: boolean;
  readOnlyPreview: boolean;
  controls: Controls;
  toast: ReactNode;
  children: ReactNode;
};

export function BuildStage({ project, editor, scene, materials, overlays, layout, detailsVisible, suspended,
  readOnlyPreview, controls, toast, children }: Props) {
  const viewport = useViewportModule();
  const BuildViewport = viewport.module?.BuildViewport;
  const { query, circuit, toolsDisabled, editingDisabled } = editor;
  const { selected, selectedPosition, area, viewSelection } = editor.selection;
  const { mode, layer, tool, ghost, filter, clip, cut, structureView, settings } = editor.view;
  const { viewportKey, canvasArea, agentCapture, agentViewportMemory, agentNavigation, agentViewCommand, onViewportFreeView } = editor.viewport;
  const { setCut, applyViewportSelection, smartComponentCells, updateInspection, setCell,
    selectArea, setHover, recordEditRejection, exportMedia } = editor.actions;
  const canvasEditDisabled = editingDisabled && writesBlocks(tool);
  return <main className={layout}>
    <BuildDetails project={project} editor={editor} materials={materials} overlays={overlays} visible={detailsVisible}
      presentDialog={controls.presentDialog} />
    <div className="studio-stage">
      <section className="editor" aria-label="建筑画布" inert={suspended}>
        <div className="canvas-area" ref={canvasArea}>
          {mode === "3d" && !materials.baseReady && <span className="material-load-status" role="status">
            {materials.baseLoading ? "正在准备原版材质…" : "原版材质未就绪 · 可在材料面板导入"}
          </span>}
          {mode === "plan" ? <Plan key={viewportKey} size={project.size} layer={layer} query={query} filter={filter}
            ghost={ghost} grid={structureView.grid} selected={selected} area={area} tool={tool} disabled={canvasEditDisabled}
            onCell={setCell} onHover={setHover} onBlockedEdit={action => recordEditRejection(action, "plan")}
            onArea={next => { selectArea(next); controls.showDetails(); }} />
            : BuildViewport ? <BuildViewport
              scene={{ page: scene, size: project.size, filter, resetKey: viewportKey }} suspended={suspended}
              materials={materials.viewport}
              camera={{ command: agentViewCommand, settings: structureView, onFreeViewChange: onViewportFreeView }}
              agent={{ capture: agentCapture, memory: agentViewportMemory, navigation: agentNavigation }}
              cut={clip ? { bounds: cut, onChange: setCut } : undefined}
              overlays={{ guides: overlays.guides, selectedGuide: overlays.selected, onGuide: overlays.onViewportGuide }}
              tour={{ route: settings.route, waypoints: settings.waypoints,
                onWaypointsChange: editingDisabled ? undefined : waypoints => updateInspection({ ...settings, waypoints }),
                onWalkUse: circuit.useWalkCell, onWalkStep: circuit.walkOver }}
              onExportMedia={exportMedia} mediaToolsDisabled={toolsDisabled}
              interaction={{
                tool, selected: selectedPosition, selection: viewSelection,
                disabled: canvasEditDisabled, resolveSmartCells: smartComponentCells, onSelectionChange: applyViewportSelection,
                onBlockedEdit: action => recordEditRejection(action, "viewport"),
                onHit: hit => {
                  if (readOnlyPreview && writesBlocks(tool)) {
                    recordEditRejection(tool, "viewport");
                    return;
                  }
                  const position = tool === "place" || hit.y < 0 ? hit.adjacent : hit;
                  setCell(position, hit.y < 0 && tool === "erase" ? "inspect" : tool, position.y);
                },
              }} />
              : <ViewportLoading error={viewport.error} disabled={toolsDisabled} />}
        </div>
        {!suspended && toast}
      </section>
      {suspended && toast}
      <BuildTools project={project} editor={editor} presentDialog={controls.presentDialog} />
      {children}
    </div>
  </main>;
}

function ViewportLoading({ error, disabled }: { error?: string; disabled: boolean }) {
  if (error === undefined) return <p className="viewport-loading" role="status">正在加载三维视图…</p>;
  return <div className="viewport-loading"><div>
    <p role="alert">三维视图加载失败。{error}</p>
    <button type="button" disabled={disabled} onClick={() => window.location.reload()}>重新加载工作台</button>
  </div></div>;
}

function BuildDetails({ project, editor, materials, overlays, visible: detailsVisible, presentDialog }:
  Pick<Props, "project" | "editor" | "materials" | "overlays"> & { visible: boolean; presentDialog: Controls["presentDialog"] }) {
  const { query, circuit, projectSession, toolsDisabled, editingDisabled } = editor;
  const { selected, focused, marked, mask, region, endLayer, viewSelection, asset: selection } = editor.selection;
  const { mode: view, layer, side, brush, clip, filter, freeView, listedLayers, wholeLedger, settings } = editor.view;
  const { all: parts, id: partId, selected: selectedPart, hidden, isolated, agentIsolated } = editor.parts;
  const { applyFocusedProperties, applyFocusedTemplate, chooseBrush, setCell, selectPart, removePart, togglePart, isolatePart,
    changeLayer, changeEndLayer, changeView, setSide, updateInspection, fillArea, saveNote, setWholeLedger, exportLedger, copyLedger } = editor.actions;
  const { items: workflowItems, selected: workflowGuideId, select: selectWorkflowGuide } = overlays;
  const { catalog: modCatalog, libraryActions } = materials;
  const modBlocks = useMemo(() => new Map(modCatalog?.blocks.map(block => [block.id, block])), [modCatalog]);
  const materialName = (state: string) => modBlocks.get(state.split("[", 1)[0])?.name ?? material(state).name;
  const metadata = `${project.size.width} × ${project.size.height} × ${project.size.length}`;
  const ledgerUsesSelection = Boolean(region && !wholeLedger);
  const ledgerScope = wholeLedger ? "整个工程" : [ledgerUsesSelection ? selectedPart?.name ?? "当前选区" : "",
    isolated || agentIsolated.length ? "隔离部件" : "", filter.clipBounds ? "剖切范围" : "", hidden.length ? "可见部件" : ""].filter(Boolean).join(" · ") || "整个工程";
  const selectedBounds = region && { minX: region.min.x, maxX: region.max.x, minZ: region.min.z, maxZ: region.max.z };

  return <aside id="build-details" className="details-panel" aria-label="建筑详情" hidden={!detailsVisible}>
    <div className="side-tabs">
      <button type="button" aria-pressed={side === "structure"} onClick={() => setSide("structure")}>结构</button>
      <button type="button" aria-pressed={side === "materials"} onClick={() => setSide("materials")}>材料</button>
    </div>
    <div hidden={side !== "structure"} className="details-content">
      <div className="structure-card">
        <Icon name="layers" />
        <div>{query.blockCount > 0 ? <><strong>{project.title}</strong><p>{query.blockCount.toLocaleString()} 个方块 <span>·</span> {metadata}</p></> :
          <p>建筑为空。使用放置工具或导入蓝图开始建造。</p>}</div>
      </div>

      {(parts.length > 0 || workflowItems.length > 0) && <PartTree parts={parts} current={partId} selectionDisabled={freeView} hidden={hidden} isolated={isolated} select={selectPart}
        workflowGuides={workflowItems} workflowGuideId={workflowGuideId} selectWorkflowGuide={selectWorkflowGuide}
        toggle={togglePart} isolate={isolatePart} />}

      {selected && <section className="panel-section inspect-section">
        <div className="section-heading"><h2>当前方块</h2><span>X {selected.x} · Y {layer} · Z {selected.z}</span></div>
        <div className="block-detail">
          <strong>{focused ? materialName(focused.state) : "空格"}</strong>
          <code>{focused?.state ?? air}</code>
          {focused?.entity && <p className="subtle">方块实体 · {focused.entity.byteLength} 字节</p>}
          {focused && !blockTemplate(focused.state,project.document?.dataVersion) && modBlocks.has(focused.state.split("[", 1)[0]) && <BlockStateEditor
            key={JSON.stringify([project.id, focused.x, focused.y, focused.z])}
            state={focused.state} resource={modBlocks.get(focused.state.split("[", 1)[0])}
            disabled={editingDisabled} onApply={applyFocusedProperties} />}
          {focused && blockTemplate(focused.state,project.document?.dataVersion) && <TemplateBlockEditor key={projectSession + ":" + buildPositionKey(focused)} block={focused}
            disabled={editingDisabled} onApply={applyFocusedTemplate} />}
          {focused && <button type="button" disabled={editingDisabled} onClick={() => chooseBrush(focused.state)}>拾取此方块状态</button>}
          <div className="block-actions"><button type="button" data-perf-edit={perf && "place"} onClick={() => setCell(selected, "place")} disabled={editingDisabled}>放置</button>
            <button type="button" data-perf-edit={perf && "erase"} onClick={() => setCell(selected, "erase")} disabled={editingDisabled || !focused}>擦除</button></div>
        </div>
      </section>}

      {selectedBounds && <section className="panel-section area-section"><h2>{selectedPart?.name ?? "建筑选区"}</h2>
        <p className="subtle">X {selectedBounds.minX}–{selectedBounds.maxX} · Z {selectedBounds.minZ}–{selectedBounds.maxZ}</p>
        {marked ? <p className="subtle">Y {region?.min.y}–{region?.max.y}{mask ? ` · 已标记 ${mask.size} 格` : ""}</p> : <label className="region-height">从 Y {layer} 到 Y<input aria-label="选区结束层" disabled={freeView} type="number" min={0} max={editor.view.maxLayer} value={endLayer ?? layer} onChange={event => changeEndLayer(event.target.valueAsNumber)} /></label>}
        <button type="button" title={mask && !selectedPart ? "命名部件使用矩形范围" : undefined} onClick={() => presentDialog("part", selectedPart?.name)} disabled={editingDisabled || !!mask && !selectedPart}>{selectedPart ? "重命名部件" : "命名部件"}</button>
        {selectedPart && <button type="button" data-perf-edit="removePart" disabled={editingDisabled} onClick={() => removePart(selectedPart)}>解除命名</button>}
        <button type="button" data-perf-edit={perf && "fill"} onClick={fillArea} disabled={editingDisabled}>用{materialName(brush)}填充</button>
        <button type="button" onClick={() => presentDialog("saveAsset")} disabled={toolsDisabled || !selection?.blocks.length}>保存为素材</button>
      </section>}

      {(query.blockCount > 0 || view === "plan" || clip) && <details className="details-disclosure">
        <summary><Icon name="layers" /><span>建筑层</span><small>Y = {layer}</small><Icon name="chevron" /></summary>
        <ul className="layer-list">
          {listedLayers.map((elevation) => <li key={elevation}>
            <button type="button" aria-pressed={elevation === layer && view === "plan"} onClick={() => { changeLayer(elevation); changeView("plan"); }}>
              <span>Y = {elevation}</span><small>{query.layerCount(elevation).toLocaleString()} 方块</small>
            </button>
          </li>)}
        </ul>
      </details>}
      <CircuitPanel readOnly={editingDisabled} circuit={circuit} focused={focused} saveNote={saveNote} />
      <details className="details-disclosure">
        <summary><Icon name="locate" /><span>按坐标查看</span><Icon name="chevron" /></summary>
        <form className="coordinate-form" key={editor.viewport.viewportKey} onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          setCell({ x: Number(data.get("x")), z: Number(data.get("z")) }, "inspect", Number(data.get("y")));
        }}>
          <label>X<input name="x" type="number" min={0} max={project.size.width - 1} required defaultValue={0} /></label>
          <label>Y<input name="y" type="number" min={0} max={project.size.height - 1} required defaultValue={layer} /></label>
          <label>Z<input name="z" type="number" min={0} max={project.size.length - 1} required defaultValue={0} /></label>
          <button type="submit" disabled={freeView}>查看</button>
        </form>
      </details>
    </div>

    <div hidden={side !== "materials"} className="details-content">
      <section className="panel-section palette-section">
        <div className="section-heading"><h2>放置方块</h2><span>{materialName(brush)}</span></div>
        <div className="swatches">
          {palette.map(([state, label, color]) => <button type="button" key={state}
            disabled={editingDisabled} aria-pressed={brush === state} aria-label={label} title={label} onClick={() => chooseBrush(state)}>
            <span style={{ background: color }} />
          </button>)}
        </div>
      </section>
      <div className="resource-section"><ModResources catalog={modCatalog} {...libraryActions}
        brush={brush} onUseBrush={state => chooseBrush(templateBrushState(state, project.document?.dataVersion))} disabled={editingDisabled} /></div>
      <label className="subtle"><input type="checkbox" checked={wholeLedger} onChange={e=>setWholeLedger(e.target.checked)} /> 始终统计整个工程</label>
      <MaterialLedger active={detailsVisible && side === "materials"} query={query} filter={wholeLedger ? undefined : filter} selection={ledgerUsesSelection ? viewSelection : null} scope={ledgerScope} title={project.title} generation={project.generation}
        settings={settings} disabled={toolsDisabled} name={materialName} update={updateInspection}
        exportCsv={csv => exportLedger(csv, ledgerScope)} copyCsv={copyLedger} />

    </div>
  </aside>;
}

function BuildTools({ project, editor, presentDialog }:
  Pick<Props, "project" | "editor"> & { presentDialog: Controls["presentDialog"] }) {
  const { editingDisabled } = editor;
  const { mode: view, layer, maxLayer, ghost, tool, freeView, clip } = editor.view;
  const atTop = layer === project.size.height - 1 && maxLayer > layer;
  const { changeLayer, changeView, setGhost, chooseTool, setClip, undo, redo } = editor.actions;
  return <div className="editor-overlays">
    {view === "plan" && <div className="layer-control">
      <label htmlFor="layer-range">建筑层</label>
      <button type="button" className="layer-step" aria-label="上一层（较低）" onClick={() => changeLayer(layer - 1)} disabled={layer === 0}>−</button>
      <input id="layer-range" type="range" min={0} max={Math.max(layer, project.size.height - 1)} value={layer} onChange={(event) => changeLayer(Number(event.target.value))} />
      <button type="button" className="layer-step" aria-label="下一层（较高）"
        data-preview={atTop ? `预览 Y = ${maxLayer}，放置方块后才扩展工程` : undefined}
        onClick={() => changeLayer(layer + 1)} disabled={layer === maxLayer}>{atTop ? "+1 层" : "+"}</button>
      {layer === project.size.height && <span className="virtual-layer">预览层</span>}
      <input aria-label="建筑层坐标" type="number" min={0} max={Math.max(layer, project.size.height - 1)} value={layer} onChange={(event) => changeLayer(event.target.valueAsNumber)} />
      <label className="ghost"><input type="checkbox" checked={ghost} onChange={(event) => setGhost(event.target.checked)} />下层</label>
    </div>}
    <div className="canvas-toolbar" role="group" aria-label="画布操作">
      <div className="toolbar-group">
        <button type="button" data-perf-edit={perf && "undo"} title="撤销 · Ctrl/Cmd+Z" aria-label="撤销" onClick={undo} disabled={editingDisabled || !project.history.canUndo}><Icon name="undo" /></button>
        <button type="button" data-perf-edit={perf && "redo"} title="重做 · Ctrl/Cmd+Shift+Z" aria-label="重做" onClick={redo} disabled={editingDisabled || !project.history.canRedo}><Icon name="redo" /></button>
        <button type="button" title="工程历史" aria-label="工程历史" onClick={() => presentDialog("history")}><Icon name="history" /><span className="dock-label">历史</span></button>
      </div>
      <div className="toolbar-group">
        {tools.map(([mode, icon, label, shortcut]) => <button key={mode} type="button" aria-pressed={!freeView && mode === tool}
          aria-label={label} aria-keyshortcuts={shortcut} title={`${label} · ${shortcut}`} onClick={() => chooseTool(mode)} disabled={freeView || editingDisabled && writesBlocks(mode)}>
          <Icon name={icon} />{mode === "select" && <span className="dock-label">{label}</span>}
        </button>)}
      </div>
      <div className="toolbar-group">
        <button type="button" aria-label="三维视图" aria-pressed={view === "3d"} title="三维视图" onClick={() => changeView("3d")}><Icon name="asset" /><span className="dock-label">3D</span></button>
        <button type="button" aria-label="分层视图" aria-pressed={view === "plan"} title="分层视图" onClick={() => changeView("plan")}><Icon name="grid" /><span className="dock-label">分层</span></button>
        {view === "3d" && <button type="button" aria-label="切片" aria-keyshortcuts="C" aria-pressed={clip} title="切片 · C" onClick={() => setClip(!clip)}><Icon name="slice" /><span className="dock-label">切片</span></button>}
      </div>
    </div>
  </div>;
}
