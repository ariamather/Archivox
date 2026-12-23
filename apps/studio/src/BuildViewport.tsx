import { bindViewportCapture, bindViewportFrame, encodeViewportFrame } from "./viewportFrame.ts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Vector3 } from "three";
import { clipBoundsFromBox, clipKey, filterKey, summarizeScenePatches, type FilterSpec } from "../../../packages/core/src/index";
import { blockTemplate } from "../../../packages/mod-resources/src/block-templates.ts";
import type { BlockPreviewResource } from "../../../packages/mod-resources/src/models";
import type { SavedTourStop } from "../../../packages/project-file/src/inspection";
import type { ReadPin } from "./confirmedReadPin.ts";
import type { AgentStructureView, AgentViewCommand, StructureMarkTool } from "./agentStructure";
import { authoredTourMotion, checkAgentTour, type AgentNavigationCommand, type TourGeometry, type TourMotion } from "./agentNavigation";
import { BuildCameraControls } from "./BuildCameraControls";
import { BuildCutControls } from "./BuildCutControls";
import { inBuild, type BuildHit } from "./buildGeometry";
import { applyViewClip, blockVisibleInView, buildPositionKey, buildVolume, captureRequirements, renderStateToken, wholeBuild, type BuildPosition, type BuildSelection,
  type BuildVolume, type TourWaypoint } from "@voxel/workflow-kernel/buildInspection";
import { checkTourRoute, type NavigationMode } from "./buildNavigation";
import { BuildRenderer, viewAxes, withCaptureRenderer, type BuildPalette, type BuildSceneOptions, type ViewFace, type ViewMode } from "./buildRenderer";
import { awaitCapture } from "./agentCapture";
import { perf } from "./perf.ts";
import { createPageScene, type PageScene } from "./projectSceneProjection.ts";
import { prepareQueryTemplates, useTemplateAppearances } from "./templateAppearances.ts";
import { cameraSession } from "./buildCamera";
import { useBuildCamera } from "./useBuildCamera";
import type { Tool } from "./Canvas";
import type { Size } from "./scene";
import { WorkflowGuideOverlay, type WorkflowOverlayItem, type WalkOverlay } from "./workflowGuideOverlay.ts";
import "./build-viewport.css";

export type { BuildHit } from "./buildGeometry";

type CaptureFrame = ReturnType<BuildRenderer["captureFrame"]>;
export type ViewportSnapshot = { frame: CaptureFrame; blob: Blob; signal?: AbortSignal };
export type ViewportFraming = { frame?: CaptureFrame; filter: FilterSpec };
export type AgentViewportMemory = {
  frame?: (session: string, filter: FilterSpec, size: Size) => ViewportFraming | undefined;
  current: { key: string; frame: CaptureFrame; command: string | null } | null;
};
export type AgentViewportCapture = { current: null | ((signal?: AbortSignal, pin?: ReadPin) => Promise<ViewportSnapshot | undefined>) };
export type AgentViewportNavigation = { current: null | ((command: AgentNavigationCommand) => void) };

type ViewportScene = {
  siteLod?: BuildSceneOptions["siteLod"];
  page: PageScene;
  size: Size;
  filter: FilterSpec;
  resetKey: string;
};

export type ViewportMaterials = {
  blockCatalog?: import("./buildContext.ts").BuildContext["blockCatalog"];
  previews?: ReadonlyMap<string, BlockPreviewResource>;
  templateDataVersion?: number;
  ready?: boolean;
  settle?: (signal?: AbortSignal) => Promise<{ previews: ReadonlyMap<string, BlockPreviewResource> }>;
};

type ViewportInteraction = {
  tool: Tool;
  selected?: BuildPosition | null;
  selection?: BuildSelection | null;
  disabled?: boolean;
  resolveSmartCells?: (position: BuildPosition, group: boolean) => readonly BuildPosition[];
  onSelectionChange?: (selection: BuildSelection | null) => void;
  /** Clicks on the ground have y=-1 and the placement cell in adjacent. */
  onHit?: (hit: BuildHit) => void;
  onBlockedEdit?: (action: "place" | "erase") => void;
};

type Props = {
  scene: ViewportScene;
  interaction?: ViewportInteraction;
  materials?: ViewportMaterials;
  cut?: {
    bounds?: BuildVolume;
    onChange: (cut: BuildVolume | undefined) => void;
  };
  camera?: {
    command?: AgentViewCommand;
    settings?: AgentStructureView;
    onFreeViewChange?: (active: boolean) => void;
  };
  agent?: {
    capture?: AgentViewportCapture;
    memory?: AgentViewportMemory;
    navigation?: AgentViewportNavigation;
  };
  tour?: {
    route?: readonly SavedTourStop[];
    waypoints?: readonly TourWaypoint[];
    onWaypointsChange?: (waypoints: TourWaypoint[]) => void;
    onWalkUse?: (position: BuildPosition) => void;
    onWalkStep?: (position?: BuildPosition) => void;
  };
  overlays?: {
    guides?: readonly WorkflowOverlayItem[];
    selectedGuide?: string;
    onGuide?: (id: string) => void;
    floor?: WalkOverlay;
    onFloorHit?: (hit: BuildHit | null) => void;
  };
  onExportMedia?: (format: "png" | "mp4", blob: Blob) => Promise<void> | void;
  mediaToolsDisabled?: boolean;
  suspended?: boolean;
  observePalette?: (element: Element, onChange: (palette: BuildPalette) => void) => () => void;
};

type Contact = { x: number; y: number };
type SelectionMode = "box" | "sphere" | "surface" | "smart";
type MarkEdit = "replace" | "add" | "remove";
type Drag = {
  start: Contact;
  last: Contact;
  moved: boolean;
  mode: "orbit" | "pan" | "look" | SelectionMode;
  canClick: boolean;
  anchor?: BuildPosition;
  end?: BuildPosition;
  brush?: Map<string, BuildPosition>;
};
type Orientation = { direction: Vector3; right: Vector3; up: Vector3 };
const selectionCommands: Partial<Record<StructureMarkTool, [SelectionMode, MarkEdit]>> = {
  select: ["box", "replace"], mask: ["sphere", "add"], unmask: ["sphere", "remove"],
  surface: ["surface", "add"], unsurface: ["surface", "remove"], smart: ["smart", "add"], unsmart: ["smart", "remove"],
};
const editingRegion = (drag: Drag | null) => Boolean(drag?.anchor || drag?.brush);
const emptyWaypoints: readonly TourWaypoint[] = [];

function snapshotViewport(view: BuildRenderer, signal?: AbortSignal): Promise<ViewportSnapshot> {
  return view.captureReadback(canvas => encodeViewportFrame(view, canvas, signal), signal);
}

function releasePointerLock(area: HTMLElement | null) {
  if (!area || area.ownerDocument.pointerLockElement !== area) return false;
  area.ownerDocument.exitPointerLock();
  return true;
}

function hasCommandModifier(event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean }) {
  return event.altKey || event.ctrlKey || event.metaKey;
}

function primaryClick(event: PointerEvent<HTMLDivElement>) {
  return event.button === 0 && !event.altKey;
}

function stationaryClick(active: Drag) {
  return active.canClick && !active.moved;
}

function contactDistance(a: Contact, b: Contact) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

type DetachedViewport = Pick<ViewportScene, "size" | "filter"> & {
  scene: PageScene;
  blockPreviews?: ViewportMaterials["previews"];
  templateDataVersion?: number;
  resolution: { width: number; height: number };
  remembered?: CaptureFrame;
  settings: AgentStructureView;
  signal?: AbortSignal;
};

export async function captureDetachedViewport({ scene, size, filter, blockPreviews, templateDataVersion,
  resolution, remembered, settings, signal }: DetachedViewport): Promise<ViewportSnapshot> {
  const templates = await awaitCapture(prepareQueryTemplates(scene, templateDataVersion, signal), signal);
  return withCaptureRenderer(resolution, signal, async view => {
    view.setCaptureScene(scene.query, filter, {
      ...templates, size, previews: blockPreviews, materialReady: true, templateDataVersion,
    });
    if (settings.lighting) view.setLighting(settings.lighting);
    if (settings.grid !== undefined) view.setGrid(settings.grid);
    if (remembered) view.restoreFrame(remembered);
    else {
      if (settings.fov !== undefined) view.setViewFov(settings.fov);
      view.fit(settings.camera === "perspective" ? undefined : settings.camera, settings.focus ?? undefined);
    }
    return snapshotViewport(view, signal);
  });
}

const noChanges = summarizeScenePatches([]);

function motionFilter(filter: FilterSpec, size: Size, geometry?: TourGeometry) {
  return geometry ? applyViewClip(filter, geometry.section ?? (geometry.layer === undefined ? undefined : wholeBuild(size)), geometry.layer) : filter;
}

type SceneSubmission = {
  scene: PageScene;
  size: Size;
  filter: FilterSpec;
  options: BuildSceneOptions;
  materialVersion: number;
  templates: ReturnType<typeof useTemplateAppearances>["snapshot"];
};

const initialViewportRequirements = { geometry: true, clip: true, material: true } as const;

export function BuildViewport({ scene: viewportScene, interaction, materials, cut: cutControls, camera: cameraControls, agent,
  tour, overlays, onExportMedia, mediaToolsDisabled, suspended, observePalette }: Props) {
  const { page: scene, size, filter, resetKey } = viewportScene;
  const { tool: requestedTool = "inspect", selected = null, selection = null, disabled, resolveSmartCells, onSelectionChange,
    onHit, onBlockedEdit } = interaction ?? {};
  const tool = viewportScene.siteLod ? "inspect" : requestedTool;
  const { previews: blockPreviews, templateDataVersion, ready: materialReady, settle: captureMaterials } = materials ?? {};
  const { command: agentViewCommand, settings: agentViewSettings, onFreeViewChange } = cameraControls ?? {};
  const { capture: agentCapture, memory: agentViewportMemory, navigation: agentNavigation } = agent ?? {};
  const { route: agentRoute, waypoints = emptyWaypoints, onWaypointsChange, onWalkUse, onWalkStep } = tour ?? {};
  const { guides: workflowGuides, selectedGuide: workflowGuideId, onGuide: onWorkflowGuide,
    floor: walkOverlay, onFloorHit } = overlays ?? {};
  const showCuts = Boolean(cutControls);
  const { bounds: cut, onChange: onCutChange } = cutControls ?? {};
  const surface = useRef<HTMLDivElement>(null);
  const webgl = useRef<HTMLCanvasElement>(null);
  const fallback = useRef<HTMLCanvasElement>(null);
  const workflowCanvas = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<BuildRenderer | null>(null);
  const sceneLifetime = useRef<AbortController>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    sceneLifetime.current = controller;
    return () => controller.abort();
  }, [resetKey]);
  const awaitCaptureReady = useCallback(async (view: BuildRenderer, signal?: AbortSignal,
    requirements: Parameters<BuildRenderer["awaitReady"]>[0] = captureRequirements) => {
    await captureMaterials?.(signal);
    return view.awaitReady(requirements, signal);
  }, [captureMaterials]);
  const reset = useRef<string | undefined>(undefined);
  const viewportMemory = useRef(agentViewportMemory);
  const tourGeometry = useRef<TourGeometry | undefined>(undefined);
  // Capture supplies its pinned base filter. Only the active tour contributes a transient cut.
  const viewportFilter = useCallback((base: FilterSpec, size: Size) => motionFilter(base, size, tourGeometry.current), []);
  useLayoutEffect(() => {
    viewportMemory.current = agentViewportMemory;
    return bindViewportFrame(agentViewportMemory, () => reset.current, (base, size) => ({
      frame: renderer.current?.captureFrame(), filter: viewportFilter(base, size),
    }));
  }, [agentViewportMemory, viewportFilter]);
  const drag = useRef<Drag | null>(null);
  const contacts = useRef(new Map<number, Contact>());
  const anchor = useRef<BuildPosition | null>(null);
  const exportRun = useRef<AbortController | null>(null);
  const [moving, setMoving] = useState(false);
  const [mode, setMode] = useState<ViewMode>("webgl");
  const [initialFrameReady, setInitialFrameReady] = useState(false);
  const [orientation, setOrientation] = useState<Orientation | null>(null);
  const [selectMode, setSelectMode] = useState<SelectionMode>("box");
  const [markEdit, setMarkEdit] = useState<MarkEdit>("replace");
  const [brushSpace, setBrushSpace] = useState(false);
  const appliedAgentView = useRef<string | null>(null);
  const [radius, setRadius] = useState(2);
  const [boxPending, setBoxPending] = useState(false);
  const [showCamera, setShowCamera] = useState(false);
  const [recording, setRecording] = useState<number | null>(null);
  const [message, setMessage] = useState("");
  const { resolveTemplate, templatesReady, templateCount, templateFailedCount, snapshot: templates } =
    useTemplateAppearances(scene, templateDataVersion);
  const mayHaveTemplate = useCallback((state: string) => Boolean(blockTemplate(state, templateDataVersion)), [templateDataVersion]);
  const options = useMemo<BuildSceneOptions>(() => ({
    size, siteLod: viewportScene.siteLod, sitePages: scene.sitePages, previews: blockPreviews, resolveTemplate, mayHaveTemplate, templatesReady, materialReady,
    templateCount, templateDataVersion, templateVersion: templates.version, resolvePageTemplate: templates.resolvePageTemplate,
  }), [size, viewportScene.siteLod, scene.sitePages, blockPreviews, templates, resolveTemplate, mayHaveTemplate, templatesReady, materialReady, templateCount, templateDataVersion]);
  const previousSubmission = useRef<SceneSubmission>(undefined);
  useLayoutEffect(() => bindViewportCapture(agentCapture, { renderer, reset, sceneLifetime, previousSubmission, viewportFilter },
    captureMaterials), [agentCapture, captureMaterials, viewportFilter]);

  useEffect(() => {
    const view = renderer.current;
    if (initialFrameReady || mode === "unavailable" || !view) return;
    const controller = new AbortController();
    // Picking needs the drawn section cap. The first interactive frame can precede the ground shadow.
    void awaitCaptureReady(view, controller.signal, initialViewportRequirements).then(() => {
      if (!controller.signal.aborted) setInitialFrameReady(true);
    }, () => {});
    return () => controller.abort();
  }, [initialFrameReady, mode, awaitCaptureReady]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    let query: MediaQueryList | undefined;
    const watch = () => {
      query?.removeEventListener("change", onChange);
      query = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      query.addEventListener("change", onChange, { once: true });
    };
    const onChange = () => {
      renderer.current?.syncDisplayRatio();
      watch();
    };
    watch();
    return () => query?.removeEventListener("change", onChange);
  }, []);
  useLayoutEffect(() => {
    if (initialFrameReady) renderer.current?.renderNow();
  }, [initialFrameReady]);
  const clipRelease = useRef(0);
  const clipDragging = useRef(false);
  const currentGeometry = useRef({ scene, size, filter, options, templates });
  useLayoutEffect(() => { currentGeometry.current = { scene, size, filter, options, templates }; }, [scene, size, filter, options, templates]);
  const camera = useBuildCamera(renderer, size, cameraSession(resetKey));
  const liveCamera = useRef(camera);
  const presentationSuspended = useRef(suspended);
  useLayoutEffect(() => { liveCamera.current = camera; }, [camera]);
  useLayoutEffect(() => {
    if (perf) presentationSuspended.current = suspended;
    if (suspended) liveCamera.current.stop();
  }, [suspended]);
  const freeView = camera.mode === "free";
  const stepCallback = useRef(onWalkStep);
  useLayoutEffect(() => { stepCallback.current = onWalkStep; }, [onWalkStep]);
  const cameraActive = Boolean(camera.mode || camera.playing);

  useLayoutEffect(() => {
    drag.current = null;
    contacts.current.clear();
    setMoving(false);
    clearAnchor();
    renderer.current?.setHover(null);
    renderer.current?.setRegion(selection);
    if (!freeView) return;
    onFreeViewChange?.(true);
    return () => onFreeViewChange?.(false);
  }, [freeView, onFreeViewChange]);

  useLayoutEffect(() => {
    if (!freeView) return;
    const previewShortcut = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector("dialog[open]")) return;
      if (event.key === "Escape") liveCamera.current.stop();
      else if (event.key === "Home" && !hasCommandModifier(event) &&
        !(event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]"))) liveCamera.current.overview();
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    const releaseKeys = () => liveCamera.current.clearKeys();
    document.addEventListener("keydown", previewShortcut);
    window.addEventListener("blur", releaseKeys);
    return () => {
      document.removeEventListener("keydown", previewShortcut);
      window.removeEventListener("blur", releaseKeys);
    };
  }, [freeView]);

  useLayoutEffect(() => {
    if (!webgl.current || !fallback.current || !surface.current) return;
    const area = surface.current;
    const view = new BuildRenderer(webgl.current, fallback.current, setMode, (direction, right, up) => {
      setOrientation(previous => previous && previous.direction.distanceToSquared(direction) < 1e-12 && previous.up.distanceToSquared(up) < 1e-12
        ? previous : { direction, right, up });
    }, undefined, perf ? () => !presentationSuspended.current : undefined);
    renderer.current = view;
    reset.current = undefined;
    previousSubmission.current = undefined;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = area.getBoundingClientRect();
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
      const camera = liveCamera.current;
      if (camera.mode === "free") {
        camera.translateFree({ forward: -Math.max(-300, Math.min(300, event.deltaY * scale)) * 0.02 });
        return;
      }
      if (camera.mode || camera.playing) return;
      view.setHover(null);
      view.zoom(Math.exp(Math.max(-1.2, Math.min(1.2, event.deltaY * scale * 0.00125))), event.clientX - rect.left, event.clientY - rect.top);
    };
    area.addEventListener("wheel", wheel, { passive: false });
    const mouseLook = (event: MouseEvent) => {
      if (area.ownerDocument.pointerLockElement === area) liveCamera.current.look(event.movementX, event.movementY);
    };
    area.ownerDocument.addEventListener("mousemove", mouseLook);
    return () => {
      area.removeEventListener("wheel", wheel);
      area.ownerDocument.removeEventListener("mousemove", mouseLook);
      releasePointerLock(area);
      const frame = view.captureFrame();
      const memory = viewportMemory.current;
      if (memory && reset.current && frame.width && frame.height) {
        memory.current = { key: reset.current, frame, command: appliedAgentView.current };
      }
      renderer.current = null;
      view.dispose();
    };
  }, []);

  useLayoutEffect(() => {
    const view = renderer.current;
    if (!view) return;
    if (observePalette && surface.current) return observePalette(surface.current, palette => view.setPalette(palette));
    view.setPalette();
  }, [observePalette]);

  useLayoutEffect(() => {
    const canvas = workflowCanvas.current;
    renderer.current?.setWorkflowOverlay(canvas ? new WorkflowGuideOverlay(canvas, workflowGuides ?? [], workflowGuideId, walkOverlay) : undefined);
  }, [workflowGuides, workflowGuideId, walkOverlay]);

  const walkLocation = camera.mode === "walk" ? camera.location : undefined;
  useLayoutEffect(() => {
    if (camera.mode !== "walk") releasePointerLock(surface.current);
    stepCallback.current?.(walkLocation);
  }, [camera.mode, walkLocation]);

  function submitScene(view: BuildRenderer, next: typeof currentGeometry.current, fresh = false) {
    const previous = previousSubmission.current;
    const materialChanged = !previous || previous.options.previews !== next.options.previews ||
      previous.options.mayHaveTemplate !== next.options.mayHaveTemplate;
    const materialVersion = (previous?.materialVersion ?? 0) + Number(materialChanged);
    const { query } = next.scene;
    const token = renderStateToken(query, next.filter, materialVersion);
    const templateDirtyPages = previous && previous.templates !== next.templates ? next.templates.dirtyPagesSince(previous.templates) : undefined;
    const input = { ...next.options, templateDirtyPages, filter: next.filter, refit: fresh };
    const effects = previous && (previous.scene === next.scene ? noChanges : next.scene.effectsSince(previous.scene));
    if (!effects) view.setSceneQuery(query, token, input);
    else if (previous.scene !== next.scene || previous.options !== next.options || fresh) view.applyScenePatch(query, effects, token, input);
    else if (filterKey(previous.filter) !== token.filterKey) {
      if (clipKey(previous.filter.clipBounds) !== token.clipKey &&
          filterKey({ ...next.filter, clipBounds: previous.filter.clipBounds }) === filterKey(previous.filter)) {
        view.setClipBounds(next.filter.clipBounds, token);
      } else view.setFilterSpec(next.filter, token);
    }
    previousSubmission.current = { ...next, materialVersion };
  }

  useLayoutEffect(() => {
    const view = renderer.current;
    if (!view) return;
    const prior = previousSubmission.current?.options.size;
    const newSession = reset.current === undefined || cameraSession(reset.current) !== cameraSession(resetKey);
    const shrunk = prior && (size.width < prior.width || size.height < prior.height || size.length < prior.length);
    const fresh = newSession || shrunk;
    if (fresh) tourGeometry.current = undefined;
    submitScene(view, { ...currentGeometry.current, filter: viewportFilter(filter, size) }, newSession);
    const remembered = agentViewportMemory?.current;
    if (fresh && remembered?.key === resetKey) view.restoreFrame(remembered.frame);
    else if (shrunk && !newSession) view.fit();
    reset.current = resetKey;
    setMessage(previous => previous.startsWith("镜头路线") ? "" : previous);
  }, [scene, size, resetKey, filter, options, viewportFilter]);

  useLayoutEffect(() => {
    if (!showCuts) finishClipDrag();
    return () => {
      cancelAnimationFrame(clipRelease.current);
      clipRelease.current = 0;
    };
  }, [showCuts, resetKey]);

  function beginClipDrag() {
    cancelAnimationFrame(clipRelease.current);
    clipRelease.current = 0;
    clipDragging.current = true;
    renderer.current?.setClipDragging(true);
  }

  function finishClipDrag() {
    if (!clipDragging.current || clipRelease.current) return;
    const view = renderer.current;
    clipRelease.current = requestAnimationFrame(() => {
      clipRelease.current = 0;
      clipDragging.current = false;
      if (renderer.current === view) view?.setClipDragging(false);
    });
  }

  useLayoutEffect(() => {
    const view = renderer.current;
    if (!view || !agentViewCommand || appliedAgentView.current === agentViewCommand.id) return;
    const initial = appliedAgentView.current === null;
    appliedAgentView.current = agentViewCommand.id;
    const state = initial && agentViewSettings ? { ...agentViewSettings,
      ...Object.fromEntries(Object.entries(agentViewCommand).filter(([, value]) => value !== undefined)) } : agentViewCommand;
    const remembered = initial && agentViewportMemory?.current?.key === resetKey ? agentViewportMemory.current : undefined;
    const replayed = remembered?.command === agentViewCommand.id;
    const { camera: preset, fov, focus, pose } = remembered ? agentViewCommand : state;
    const fit = agentViewCommand.fit === true;
    const { lighting, marking, brushSize } = state;
    if (!replayed && fov !== undefined) view.setViewFov(fov);
    if (lighting) view.setLighting(lighting);
    if (state.brushSpace !== undefined) {
      setBrushSpace(state.brushSpace);
      view.setSpaceMarks(state.brushSpace);
    }
    if (brushSize !== undefined) setRadius(brushSize);
    const markCommand = marking && selectionCommands[marking];
    if (markCommand) changeMarkTool(...markCommand);
    if (!replayed && (preset || focus !== undefined || pose !== undefined || fit)) {
      camera.stop();
      if (preset) view.fit(preset === "perspective" ? undefined : preset, focus ?? undefined);
      else view.fitCurrent(focus ?? undefined);
      if (pose) {
        const { position: eye, target } = pose;
        const angle = fov ?? view.cameraPose().fov ?? 36;
        view.showPose({ eye, target, projection: "perspective", fov: angle,
          scale: Math.max(0.65, Math.hypot(eye.x - target.x, eye.y - target.y, eye.z - target.z)) * Math.tan(angle * Math.PI / 360),
        });
      }
    }
  }, [agentViewCommand, agentViewSettings]);

  useLayoutEffect(() => {
    renderer.current?.setSelected(selection ? null : selected);
    if (!editingRegion(drag.current)) renderer.current?.setRegion(selection);
    if (!selection) clearAnchor();
  }, [selected, selection]);

  useLayoutEffect(() => {
    renderer.current?.setHover(null);
    if (editingRegion(drag.current)) {
      drag.current = null;
      renderer.current?.setRegion(selection);
    }
    clearAnchor();
  }, [tool, selectMode, disabled]);

  useLayoutEffect(() => {
    setMessage("");
    setRecording(null);
    clearAnchor();
    return () => {
      exportRun.current?.abort();
      exportRun.current = null;
    };
  }, [resetKey]);

  useLayoutEffect(() => {
    if (!agentNavigation) return;
    agentNavigation.current = command => {
      if (!renderer.current || mode === "unavailable") throw new Error("3D viewport is not ready.");
      setShowCamera(true);
      const surfaceElement = surface.current;
      if (command.kind === "walk") {
        if (camera.mode === "walk") throw new Error("Walk mode is already active.");
        if (!camera.start("walk", command.walk)) throw new Error("Could not start walk mode.");
        surfaceElement?.focus({ preventScroll: true });
      } else if (command.record && command.offscreen) {
        if (exportRun.current || !onExportMedia) throw new Error("A recording is already running or export is unavailable.");
        void exportVideo(command.motion);
      } else {
        startMotion(command.motion, command.record);
      }
    };
    return () => { agentNavigation.current = null; };
  });

  function clearAnchor() {
    anchor.current = null;
    setBoxPending(false);
  }

  function point(event: PointerEvent<HTMLDivElement>): Contact {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function changeMarkTool(mode: SelectionMode, edit: MarkEdit = "replace") {
    setSelectMode(mode);
    setMarkEdit(edit);
  }

  function beginMarks() {
    const marks = new Map<string, BuildPosition>();
    if (markEdit === "replace" || !selection) return marks;
    const add = (position: BuildPosition) => {
      const { x, y, z } = position;
      marks.set(buildPositionKey(position), { x, y, z });
    };
    if (selection.kind === "blocks") selection.positions.forEach(add);
    else {
      const { min, max } = selection;
      const count = (max.x - min.x + 1) * (max.y - min.y + 1) * (max.z - min.z + 1);
      if (count <= 200_000) {
        for (let x = min.x; x <= max.x; x++) for (let y = min.y; y <= max.y; y++) for (let z = min.z; z <= max.z; z++) add({ x, y, z });
      } else scene.query.forEachInBounds(clipBoundsFromBox(selection), add);
    }
    return marks;
  }

  function brushMark(marks: Map<string, BuildPosition>, position: BuildPosition) {
    const key = buildPositionKey(position);
    if (markEdit === "remove") marks.delete(key);
    else marks.set(key, position);
  }

  function finishMarks(marks: Map<string, BuildPosition>) {
    onSelectionChange?.(marks.size ? { kind: "blocks", positions: [...marks.values()] } : null);
  }

  function selectionAt(at: Contact) {
    const hit = renderer.current?.pick(at.x, at.y);
    if (!hit) return null;
    const cell = hit.y < 0 ? hit.adjacent : hit;
    return blockVisibleInView(cell, filter) ? cell : null;
  }

  function updateBoxDrag(view: BuildRenderer, active: Drag, at: Contact) {
    const cell = selectionAt(at);
    if (!cell) return;
    active.anchor ??= anchor.current ?? cell;
    active.end = cell;
    view.setRegion({ kind: "box", ...buildVolume(active.anchor, cell) });
  }

  function guideHits(view: BuildRenderer, at: Contact, event: PointerEvent<HTMLDivElement>) {
    if (!onWorkflowGuide) return [];
    return view.workflowGuideHits(at.x, at.y, event.pointerType === "touch" ? 14 : 7);
  }

  function paintStroke(active: Drag, at: Contact) {
    if (!active.brush) return;
    const length = contactDistance(at, active.last);
    const steps = Math.max(1, Math.ceil(length / 5));
    const before = active.brush.size;
    for (let step = 1; step <= steps; step++) {
      const cell = selectionAt({ x: active.last.x + (at.x - active.last.x) * step / steps, y: active.last.y + (at.y - active.last.y) * step / steps });
      if (!cell) continue;
      for (const position of renderer.current?.sphere(cell, radius, brushSpace) ?? []) {
        if (!blockVisibleInView(position, filter)) continue;
        const { x, y, z } = position;
        brushMark(active.brush, { x, y, z });
      }
    }
    if (before !== active.brush.size) renderer.current?.setRegion({ kind: "blocks", positions: [...active.brush.values()] });
  }

  function start(event: PointerEvent<HTMLDivElement>) {
    const view = renderer.current;
    if (event.button > 2 || !view) return;
    if (camera.playing) { camera.stop(); event.preventDefault(); return; }
    if (camera.mode === "walk" && event.currentTarget.ownerDocument.pointerLockElement === event.currentTarget) {
      if (event.button === 0 || event.button === 2) useWalkCenter();
      event.preventDefault();
      return;
    }
    const at = point(event);
    contacts.current.set(event.pointerId, at);
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus({ preventScroll: true });
    event.preventDefault();
    view.setHover(null);
    if (freeView) {
      const pan = event.button > 0 || event.shiftKey;
      if (event.shiftKey) {
        camera.key("ShiftLeft", false);
        camera.key("ShiftRight", false);
      }
      drag.current = { start: at, last: at, moved: false, mode: pan ? "pan" : "look", canClick: false };
      return;
    }
    if (drag.current) {
      if (editingRegion(drag.current)) view.setRegion(selection);
      drag.current = { start: at, last: at, moved: true, mode: "orbit", canClick: false };
      setMoving(true);
      return;
    }
    const canClick = primaryClick(event);
    const aimingAtGuide = canClick && !event.shiftKey && guideHits(view, at, event).length > 0;
    const selecting = canClick && !aimingAtGuide && tool === "select" && onSelectionChange && !disabled &&
      (!event.shiftKey || selectMode === "smart");
    const mode = camera.mode ? "look" : selecting ? selectMode : tool === "pan" || event.button > 0 || event.shiftKey ? "pan" : "orbit";
    const active: Drag = { start: at, last: at, moved: false, mode, canClick };
    drag.current = active;
    if (mode === "box") updateBoxDrag(view, active, at);
    else if (mode === "sphere") {
      active.brush = beginMarks();
      paintStroke(active, at);
    }
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const view = renderer.current;
    if (!view || camera.playing) return;
    const at = point(event);
    const active = drag.current;
    const original = contacts.current.get(event.pointerId);
    if (active && original) {
      const other = [...contacts.current.entries()].find(([id]) => id !== event.pointerId)?.[1];
      contacts.current.set(event.pointerId, at);
      if (freeView) {
        const dx = at.x - original.x, dy = at.y - original.y;
        if (other) {
          const spread = contactDistance(at, other) - contactDistance(original, other);
          camera.translateFree({ right: -dx * 0.01, up: dy * 0.01, forward: spread * 0.03 });
        } else if (active.mode === "pan" || event.shiftKey) camera.translateFree({ right: -dx * 0.02, up: dy * 0.02 });
        else camera.look(dx, dy);
        setMoving(true);
        return;
      }
      if (other && !camera.mode) {
        const oldDistance = contactDistance(original, other);
        const distance = contactDistance(at, other);
        view.pan((at.x - original.x) / 2, (at.y - original.y) / 2);
        if (oldDistance > 2 && distance > 2) view.zoom(oldDistance / distance, (at.x + other.x) / 2, (at.y + other.y) / 2);
        return;
      }
      const dx = at.x - active.last.x;
      const dy = at.y - active.last.y;
      active.moved ||= contactDistance(at, active.start) > 4;
      if (active.mode === "box" && active.anchor) updateBoxDrag(view, active, at);
      else if (active.mode === "sphere") paintStroke(active, at);
      else if (active.mode === "look") camera.look(dx, dy);
      else if (active.moved) {
        if (active.mode === "pan") view.pan(dx, dy);
        if (active.mode === "orbit") view.orbit(dx, dy);
        if (active.mode !== "surface" && active.mode !== "smart") setMoving(true);
      } else return;
      active.last = at;
    } else if (!camera.mode && !disabled && tool !== "pan" && event.pointerType !== "touch") {
      const hit = view.pick(at.x, at.y);
      const position = hit ? tool === "place" || hit.y < 0 ? hit.adjacent : hit : null;
      view.setHover(position && inBuild(position, size) && blockVisibleInView(position, filter) ? position : null);
    }
  }

  function stop(event: PointerEvent<HTMLDivElement>, click: boolean) {
    if (!contacts.current.delete(event.pointerId)) return;
    renderer.current?.flushMeshes("stroke");
    const active = drag.current;
    if (contacts.current.size > 0) {
      if (active) active.last = contacts.current.values().next().value!;
      return;
    }
    drag.current = null;
    setMoving(false);
    const view = renderer.current;
    if (!active || !view || freeView) return;
    const at = point(event);
    const clicked = stationaryClick(active);
    if (!click || disabled) {
      if (click && clicked && perf && onBlockedEdit && primaryClick(event) && (tool === "place" || tool === "erase") && !cameraActive &&
          active.mode === "orbit" && !event.shiftKey && contactDistance(at, active.start) <= 4 && !guideHits(view, at, event).length) {
        const hit = view.pick(at.x, at.y);
        if (hit && (tool === "place" ? inBuild(hit.adjacent, size) && blockVisibleInView(hit.adjacent, filter) : inBuild(hit, size))) onBlockedEdit(tool);
      }
      view.setRegion(selection);
      return;
    }
    if ((active.mode === "orbit" || active.mode === "pan") && clicked && !event.shiftKey) {
      const hits = guideHits(view, at, event);
      if (hits.length) {
        onWorkflowGuide?.(hits[(hits.indexOf(workflowGuideId ?? "") + 1) % hits.length]);
        return;
      }
    }
    if (active.mode === "box" && active.anchor && active.end) {
      const first = anchor.current === null && !active.moved;
      anchor.current = first ? active.anchor : null;
      setBoxPending(first);
      onSelectionChange?.({ kind: "box", ...buildVolume(active.anchor, active.end) });
    } else if (active.mode === "sphere" && active.brush) {
      paintStroke(active, at);
      if (active.brush.size || markEdit === "remove") finishMarks(active.brush);
      else view.setRegion(selection);
    } else if (!active.moved && (active.mode === "surface" || active.mode === "smart")) {
      const hit = view.pick(at.x, at.y);
      const positions = hit && (active.mode === "surface" ? view.surface(hit).map(({ x, y, z }) => ({ x, y, z })) :
        resolveSmartCells?.(hit, event.shiftKey));
      if (positions?.length) {
        const marks = beginMarks();
        positions.forEach(position => brushMark(marks, position));
        finishMarks(marks);
      }
    } else if (active.mode === "look" && !active.moved && camera.mode === "walk") {
      if (event.button === 0 && event.currentTarget.requestPointerLock) {
        try { void Promise.resolve(event.currentTarget.requestPointerLock()).catch(() => {}); }
        catch { /* dragging remains available */ }
      } else if (event.button === 2) useWalkCenter();
    } else if (active.mode === "orbit" && clicked) {
      if (onFloorHit) {
        onFloorHit(view.presentedToken?.clipKey === clipKey(filter.clipBounds) ? view.pick(at.x, at.y, walkOverlay?.plane?.y) : null);
        return;
      }
      const hit = view.pick(at.x, at.y);
      if (hit && (tool !== "place" || blockVisibleInView(hit.adjacent, filter))) onHit?.(hit);
    }
  }

  function localKey(event: KeyboardEvent<HTMLDivElement>) {
    const view = renderer.current;
    if (!view || hasCommandModifier(event)) return;
    const directions: Record<string, Contact> = { ArrowLeft: { x: -18, y: 0 }, ArrowRight: { x: 18, y: 0 }, ArrowUp: { x: 0, y: -18 }, ArrowDown: { x: 0, y: 18 } };
    const direction = directions[event.key];
    if (freeView && event.shiftKey && drag.current && (event.code === "ShiftLeft" || event.code === "ShiftRight")) {
      // Shift is the pan modifier while a pointer is held.
    } else if (camera.key(event.code, true)) {
      // The camera owns movement keys while the viewport has focus.
    } else if (event.code === "KeyE" && camera.mode === "walk") useWalkCenter();
    else if (event.key === "Escape" && cameraActive) {
      if (!releasePointerLock(surface.current)) camera.stop();
    }
    else if (event.key === "Escape" && tool === "select" && !disabled && onSelectionChange) {
      if (!event.repeat) {
        if (editingRegion(drag.current)) drag.current = null;
        clearAnchor();
        onSelectionChange(null);
      }
    } else if (event.key === "Home") {
      camera.overview();
    } else if (camera.playing) return;
    else if (direction) {
      if (camera.mode) camera.look(direction.x, direction.y);
      else if (event.shiftKey) view.pan(direction.x, direction.y);
      else view.orbit(direction.x, direction.y);
    } else if (camera.mode) return;
    else if (event.key === "+" || event.key === "=") view.zoom(0.79);
    else if (event.key === "-") view.zoom(1.26);
    else return;
    view.setHover(null);
    event.preventDefault();
    event.stopPropagation();
  }

  function useWalkCenter() {
    const width = surface.current?.clientWidth ?? 0, height = surface.current?.clientHeight ?? 0;
    const hit = renderer.current?.pick(width / 2, height / 2);
    if (hit && hit.y >= 0) onWalkUse?.(hit);
  }

  function changeMode(mode?: NavigationMode) {
    if (mode) {
      camera.start(mode);
      surface.current?.focus({ preventScroll: true });
    } else camera.stop();
  }

  function saveWaypoint() {
    const view = renderer.current;
    if (!view || !onWaypointsChange) return;
    const existing = new Set(waypoints.map(point => point.name));
    let nextIndex = waypoints.length + 1;
    while (existing.has(`镜头 ${nextIndex}`)) nextIndex++;
    onWaypointsChange([...waypoints, { ...view.cameraPose(), id: crypto.randomUUID(), name: `镜头 ${nextIndex}` }]);
  }

  function testRoute() {
    if (!renderer.current) return;
    if (agentRoute) {
      const result = checkAgentTour({ query: scene.query, size }, agentRoute);
      setMessage(result.clear ? "镜头路线畅通。" : `镜头路线有 ${result.collisions.length} 处阻挡。`);
      return;
    }
    const result = checkTourRoute(waypoints, renderer.current.collides);
    setMessage(result.clear ? "镜头路线畅通。" : `镜头路线在「${result.from}」到「${result.to}」之间受到阻挡（X ${result.position.x.toFixed(1)}，Y ${result.position.y.toFixed(1)}，Z ${result.position.z.toFixed(1)}）。`);
  }

  async function exportSnapshot() {
    const view = renderer.current;
    if (!view || !onExportMedia) return;
    try {
      await awaitCaptureReady(view, sceneLifetime.current?.signal);
      const blob = await view.snapshot();
      if (renderer.current === view && reset.current === resetKey) await onExportMedia("png", blob);
    } catch (error) {
      if (reset.current === resetKey) setMessage(error instanceof Error ? error.message : "无法导出 PNG 快照。");
    }
  }

  async function exportVideo(motion?: TourMotion) {
    if (exportRun.current || !onExportMedia || !motion && waypoints.length < 2) return;
    const controller = new AbortController();
    exportRun.current = controller;
    setMessage("");
    setRecording(0);
    try {
      const [{ captureTourMP4, tourVideoSize }, materials] = await Promise.all([
        import("./buildMedia"), captureMaterials?.(controller.signal),
      ]);
      await withCaptureRenderer(tourVideoSize, controller.signal, async view => {
        const source = currentGeometry.current;
        const scene = createPageScene(source.scene.query, source.scene.query.token);
        const templates = await prepareQueryTemplates(scene, templateDataVersion, controller.signal);
        const videoFilter = motion?.geometryAt ? { ...source.filter, clipBounds: null } : source.filter;
        view.setCaptureScene(scene.query, videoFilter, {
          ...source.options, ...templates, refit: true,
          ...(materials && { previews: materials.previews, materialReady: true }),
        });
        let lastClip = clipKey(videoFilter.clipBounds);
        const applyGeometry = (geometry: TourGeometry) => {
          const frameFilter = motionFilter(videoFilter, source.size, geometry);
          const key = clipKey(frameFilter.clipBounds);
          if (key === lastClip) return;
          lastClip = key;
          view.setClipBounds(frameFilter.clipBounds, renderStateToken(scene.query, frameFilter, 1));
        };
        const blob = await captureTourMP4(view, waypoints, controller.signal, setRecording, motion, applyGeometry);
        if (!controller.signal.aborted) await onExportMedia("mp4", blob);
      });
    } catch (error) {
      if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : "无法导出 MP4。");
    } finally {
      if (finishRecording(controller) && controller.signal.aborted) setMessage("已取消 MP4 导出。");
    }
  }

  function finishRecording(controller: AbortController) {
    if (exportRun.current !== controller) return false;
    exportRun.current = null;
    setRecording(null);
    return true;
  }

  function startMotion(motion: TourMotion, record = false) {
    const view = renderer.current;
    if (!view) throw new Error("3D viewport is not ready.");
    camera.stop();
    const { geometryAt } = motion;
    const frame = geometryAt && ((time: number) => applyMotionGeometry(view, geometryAt.call(motion, time)));
    const stopGeometry = geometryAt && (() => applyMotionGeometry(view));
    frame?.(0);
    const play = (stopRecording?: () => void) => {
      liveCamera.current.playMotion(motion, () => {
        stopRecording?.();
        stopGeometry?.();
      }, frame);
      surface.current?.focus({ preventScroll: true });
    };
    if (record) {
      const signal = sceneLifetime.current?.signal;
      void awaitCaptureReady(view, signal).then(() => {
        if (renderer.current === view && !signal?.aborted) play(recordViewportMotion(view));
      }).catch(error => {
        if (signal?.aborted) return;
        stopGeometry?.();
        setMessage(error instanceof Error ? error.message : "无法录制导览。");
      });
    } else play();
  }

  function applyMotionGeometry(view: BuildRenderer, geometry?: TourGeometry) {
    if (renderer.current !== view) return;
    const previous = tourGeometry.current;
    if (previous?.section?.max.x === geometry?.section?.max.x && previous?.layer === geometry?.layer) return;
    tourGeometry.current = geometry;
    const source = currentGeometry.current;
    submitScene(view, { ...source, filter: viewportFilter(source.filter, source.size) });
  }

  function recordViewportMotion(view: BuildRenderer) {
    if (exportRun.current || typeof MediaRecorder !== "function") throw new Error("Viewport recording is unavailable.");
    const { width, height } = view.captureFrame();
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    const initialFrame = view.renderNow(false);
    if (!initialFrame || !width || !height || !context || !canvas.captureStream) throw new Error("Viewport recording is unavailable.");
    context.drawImage(initialFrame, 0, 0, width, height);
    const mimeType = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/mp4"].find(type => MediaRecorder.isTypeSupported(type));
    if (!mimeType) throw new Error("No supported viewport recording format.");
    const stream = canvas.captureStream(0);
    const track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
    const recorder = new MediaRecorder(stream, { mimeType });
    const controller = new AbortController();
    const chunks: Blob[] = [];
    let timer = 0;
    const stop = () => {
      cancelAnimationFrame(timer);
      if (recorder.state !== "inactive") recorder.stop();
    };
    const capture = async () => {
      try {
        await view.awaitReady(captureRequirements, controller.signal);
        if (controller.signal.aborted || recorder.state !== "recording") return;
        const frame = view.renderNow(false);
        if (!frame) throw new Error("Viewport recording is unavailable.");
        context.drawImage(frame, 0, 0, width, height);
        track.requestFrame();
        timer = requestAnimationFrame(() => { void capture(); });
      } catch (error) {
        if (!controller.signal.aborted) {
          setMessage(error instanceof Error ? error.message : "无法录制导览。");
          controller.abort();
        }
      }
    };
    exportRun.current = controller;
    setRecording(0);
    controller.signal.addEventListener("abort", stop, { once: true });
    recorder.addEventListener("dataavailable", event => { if (event.data.size) chunks.push(event.data); });
    recorder.addEventListener("stop", () => {
      for (const track of stream.getTracks()) track.stop();
      finishRecording(controller);
      if (controller.signal.aborted || !chunks.length) return;
      const video = new Blob(chunks, { type: mimeType });
      if (mimeType === "video/mp4" && onExportMedia) {
        void Promise.resolve(onExportMedia("mp4", video)).catch(error => setMessage(error.message));
        return;
      }
      const url = URL.createObjectURL(video);
      const download = document.createElement("a");
      download.href = url;
      download.download = "导览.webm";
      download.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, { once: true });
    try { recorder.start(); void capture(); }
    catch (error) {
      for (const track of stream.getTracks()) track.stop();
      finishRecording(controller);
      throw error;
    }
    return stop;
  }

  const marking = tool === "select" && !cameraActive && Boolean(onSelectionChange);
  const navigationHint = freeView ? "WASD / 方向键移动 · Space / E 上升 · Shift / Q 下降 · 左拖环顾 · 右拖或 Shift＋左拖平移 · 滚轮前后移动 · Home 全景 · Esc 退出"
    : camera.mode
    ? camera.mode === "walk" ? "WASD 移动 · 拖动环顾 · 空格跳跃 · Esc 退出" : "WASD 移动 · 拖动环顾 · 空格上升 · Shift 下降 · Esc 退出"
    : camera.playing ? "正在播放导览 · Esc 停止"
    : marking ? markTools[selectMode].hint(boxPending)
    : "拖动旋转 · 滚轮缩放 · 右键平移";
  const canvasStyle = initialFrameReady ? undefined : { visibility: "hidden" as const };

  return <div className="build-viewport" data-renderer={mode}>
    <div ref={surface} className={`build-surface build-tool-${freeView ? "pan" : tool}${moving ? " is-moving" : ""}`}
      role="region" tabIndex={0} aria-label="三维建筑画布" aria-describedby="build-navigation-help"
      onContextMenu={event => event.preventDefault()} onKeyDown={localKey}
      onKeyUp={event => { if (camera.key(event.code, false)) { event.preventDefault(); event.stopPropagation(); } }} onBlur={camera.clearKeys}
      onPointerDown={start} onPointerMove={move} onPointerUp={event => stop(event, true)}
      onPointerCancel={event => stop(event, false)} onLostPointerCapture={event => stop(event, false)}
      onPointerLeave={() => renderer.current?.setHover(null)}>
      <canvas ref={webgl} className="build-gl" style={canvasStyle} aria-hidden="true" />
      <canvas ref={fallback} className="build-fallback" style={canvasStyle} aria-hidden="true" />
      {Boolean(workflowGuides?.length || walkOverlay) && <canvas ref={workflowCanvas} className="workflow-guide-canvas"
        style={canvasStyle} aria-hidden="true" />}
    </div>
    {freeView && camera.location ? <div className="build-free-status">
      <div><strong>自由视角 · 只读</strong><output className="build-coordinates" aria-label="相机坐标" aria-live="off">X {camera.location.x.toFixed(2)} · Y {camera.location.y.toFixed(2)} · Z {camera.location.z.toFixed(2)}</output></div>
      <span id="build-navigation-help">{navigationHint} · 单指环顾，双指平移或捏合</span>
    </div> : <>
      <span id="build-navigation-help" className="build-sr-only">{navigationHint}。方向键调整视角，Home 查看全景。</span>
      {mode !== "unavailable" && <p className="build-navigation-hint" aria-hidden="true">
        <span>{navigationHint}</span><span>{marking || cameraActive ? navigationHint : "单指旋转 · 双指缩放和平移"}</span>
      </p>}
    </>}
    {mode !== "unavailable" && !onFloorHit && <div className="build-inspection-dock">
      <div className="build-control-actions">
        <button type="button" className="build-camera-toggle" aria-pressed={freeView} onClick={() => changeMode(freeView ? undefined : "free")}>{freeView ? "退出自由视角" : "自由视角"}</button>
        <button type="button" className="build-camera-toggle" aria-pressed={showCamera} onClick={() => setShowCamera(!showCamera)}>相机与导览</button>
      </div>
      {marking && <div className="build-control-panel build-selection-panel" role="group" aria-label="三维选区工具">
        <div className="build-control-actions">
          {markModes.map(mode => <button key={mode} type="button" aria-pressed={selectMode === mode}
            onClick={() => changeMarkTool(mode)}>{markTools[mode].label}</button>)}
          {selection && <button type="button" onClick={() => { clearAnchor(); onSelectionChange?.(null); }} disabled={disabled}>清空选区</button>}
        </div>
        {selectMode === "sphere" && <label className="build-brush-size">半径 <input type="range" aria-label="球形笔刷半径" min={1} max={24} value={radius}
          onChange={event => setRadius(event.target.valueAsNumber)} /> <output>{radius} 格</output></label>}
      </div>}
      {showCuts && onCutChange && <BuildCutControls size={size} cut={cut} onChange={onCutChange} onDragStart={beginClipDrag} onDragEnd={finishClipDrag} />}
      {showCamera && <BuildCameraControls waypoints={waypoints} mode={camera.mode} location={camera.location} playing={camera.playing}
        authored={Boolean(agentRoute)} playback={camera.playback} onPlayback={camera.updatePlayback}
        disabled={Boolean(disabled)} editing={Boolean(onWaypointsChange) && !freeView} recording={recording} message={message}
        onMode={changeMode} onSave={saveWaypoint} onGo={camera.goTo} onCheck={testRoute}
        onRename={(waypoint, name) => { setMessage(""); onWaypointsChange?.(waypoints.map(point => point.id === waypoint.id ? { ...point, name } : point)); }}
        onRemove={waypoint => { setMessage(""); onWaypointsChange?.(waypoints.filter(point => point.id !== waypoint.id)); }}
        onPlay={() => { if (camera.playing) camera.stop(); else if (agentRoute) startMotion(authoredTourMotion(agentRoute)); else { camera.play(waypoints); surface.current?.focus({ preventScroll: true }); } }}
        onSnapshot={onExportMedia && !mediaToolsDisabled ? exportSnapshot : undefined}
        onVideo={onExportMedia && !mediaToolsDisabled ? () => void exportVideo(agentRoute && authoredTourMotion(agentRoute)) : undefined}
        onCancel={() => exportRun.current?.abort()} />}
    </div>}
    {camera.mode && !freeView && <span className="build-crosshair" aria-hidden="true">+</span>}
    {orientation && mode !== "unavailable" && !cameraActive && <ViewCube orientation={orientation} onFace={face => {
      renderer.current?.setHover(null);
      renderer.current?.fit(face);
    }} />}
    {mode !== "unavailable" && !cameraActive && <div className="build-zoom" aria-label="视图缩放" role="group">
      <button type="button" aria-label="缩小三维视图" title="缩小" onClick={() => renderer.current?.zoom(1.26)}>−</button>
      <button type="button" aria-label="查看全景" title="查看全景（Home）" onClick={() => renderer.current?.fit()}><i aria-hidden="true" /></button>
      <button type="button" aria-label="放大三维视图" title="放大" onClick={() => renderer.current?.zoom(0.79)}>+</button>
    </div>}
    {mode === "unavailable" && <p className="build-unavailable">此浏览器无法显示三维画布。请切换到平面视图。</p>}
    {(mode === "canvas" || templateFailedCount > 0) && mode !== "unavailable" && <p className="build-status-notice" role="status">
      {[
        mode === "canvas" ? "当前为兼容模式渲染（WebGL 不可用或已降级）" : "",
        templateFailedCount > 0 ? `${templateFailedCount} 个模板方块外观解析失败，已按默认外形显示` : "",
      ].filter(Boolean).join(" · ")}
    </p>}
  </div>;
}

const markTools = {
  box: { label: "三维框选", hint: (pending: boolean) => pending ? "点击第二个角点 · Alt 拖动换角度" : "拖动或依次点击两个角点 · Alt 拖动旋转" },
  sphere: { label: "球形笔刷", hint: () => "拖动涂选球形范围 · Alt 拖动旋转" },
  surface: { label: "连续表面", hint: () => "点击连续表面 · Alt 拖动旋转" },
  smart: { label: "部件拾取", hint: () => "点击拾取部件 · Shift 点击拾取同组" },
} satisfies Record<SelectionMode, { label: string; hint: (pending: boolean) => string }>;
const markModes = Object.keys(markTools) as SelectionMode[];

const cubeLabels: Record<ViewFace, [string, string]> = {
  front: ["F", "前视图"], back: ["B", "后视图"], right: ["R", "右视图"], left: ["L", "左视图"], top: ["T", "顶视图"], bottom: ["B", "底视图"],
};
const cubeFaces = Object.keys(viewAxes) as ViewFace[];

function ViewCube({ orientation, onFace }: { orientation: Orientation; onFace: (face: ViewFace) => void }) {
  const project = (point: Vector3) => ({ x: 42 + point.dot(orientation.right) * 23, y: 41 - point.dot(orientation.up) * 23 });
  return <div className="build-view-cube" aria-label="视图方向" role="group">
    {cubeFaces.map((face) => {
      const normal = new Vector3(...viewAxes[face]);
      if (normal.dot(orientation.direction) < 0.025) return null;
      const axis = viewAxes[face].findIndex((part) => part !== 0);
      const vertices = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => {
        return project(normal.clone().setComponent((axis + 1) % 3, a).setComponent((axis + 2) % 3, b));
      });
      const left = Math.min(...vertices.map(({ x }) => x));
      const top = Math.min(...vertices.map(({ y }) => y));
      const width = Math.max(...vertices.map(({ x }) => x)) - left;
      const height = Math.max(...vertices.map(({ y }) => y)) - top;
      const center = project(normal);
      return <button key={face} type="button" className={`build-cube-face build-cube-${face}`}
        title={cubeLabels[face][1]} aria-label={cubeLabels[face][1]} onClick={() => onFace(face)}
        style={{ left, top, width, height, clipPath: `polygon(${vertices.map(({ x, y }) => `${x - left}px ${y - top}px`).join(",")})` }}>
        <span style={{ left: center.x - left, top: center.y - top }}>{cubeLabels[face][0]}</span>
      </button>;
    })}
    {(["X", "Y", "Z"] as const).map((axis, index) => {
      const anchor = new Vector3(1, -0.17, 1);
      const origin = project(anchor);
      const end = project(anchor.clone().setComponent(index, index === 1 ? 1.74 : 1.8));
      const length = Math.hypot(end.x - origin.x, end.y - origin.y);
      if (length < 5) return null;
      return <span key={axis} className={`build-axis-${axis}`} aria-hidden="true">
        <span className="build-cube-axis" style={{ left: origin.x, top: origin.y, width: length, transform: `rotate(${Math.atan2(end.y - origin.y, end.x - origin.x)}rad)` }} />
        <span className="build-axis-letter" style={{ left: end.x + (origin.x - end.x) * 0.43, top: end.y + (axis === "Y" ? 7 : 9) }}>{axis}</span>
      </span>;
    })}
  </div>;
}
