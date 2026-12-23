import { CanvasBuildRenderer, groundLevel } from "./canvasBuildRenderer.ts";
import {
  Box3, BoxGeometry, BufferGeometry, CanvasTexture, Color, EdgesGeometry, Float32BufferAttribute, Fog, Frustum, LinearFilter, LineBasicMaterial, LineSegments,
  Matrix4, Mesh, MeshBasicMaterial, OrthographicCamera, PerspectiveCamera, PlaneGeometry, Raycaster, Scene, Sphere,
  Vector2, Vector3, WebGLRenderer, type Object3D,
} from "three";
import { ScenePageRoot } from "../../../packages/core/src/scenePageRoot.ts";
import { DirtyPages } from "./dirtyPages.ts";
import { buildChunk, snapshot } from "./meshInput.ts";
import { MeshQueue } from "./meshQueue.ts";
import { MeshBudgetError, MeshResidency } from "./meshResidency.ts";
import { SiteLodJobs, type SiteLodView } from "./siteLodJobs.ts";
import {
  clipBoundsFromBox, clipKey, filterKey, filterVersion, isBlockVisibleInFilter, isMeshResultCurrent, isOwnerInsideClip, isPresentedReady,
  normalizeFilterSpec, SCENE_PAGE_SIZE, scenePageCoords, scenePageCoordsFromKey, scenePageKey,
  type ClipBounds, type FilterSpec, type MeshResult, type JobKey, type Batch,
  type PresentationRequirements, type PresentedToken, type RenderStateToken, type ScenePageKey,
  type ScenePatchEffects, type SceneQueryHandle,
} from "../../../packages/core/src/renderProtocol.ts";
import { createAtlasUniforms, setAtlasColor, setAtlasTextures, setOwnerClip } from "./buildAtlasShader.ts";
import type { ChunkMeshOptions, ChunkMeshResult, ChunkMeshUpdate } from "./chunkMeshBuilder.ts";
import {
  buildSectionCapMesh, intersectSectionBounds, isEmptySectionBounds, matchesSectionState, SectionCapBuildSession,
  type SectionCapMeshResult, type SectionVoxelResolver,
} from "./sectionCapMesh.ts";
import { createSectionVoxelAdapter, sceneCollides, selectSceneSurface } from "./sectionVoxelAdapter.ts";
import { pickPresentedScene, type SectionRay, type SectionSceneLookup } from "./sectionPicking.ts";
import { boxCorners, boxSpan, cellFaceBounds, mapPosition } from "../../../packages/core/src/workflowGeometry.ts";
import { selectVoxelSphere, type BuildHit } from "./buildGeometry";
import { isVoxelAir, type VoxelShape } from "./voxelFaces.ts";
import { boxFromClip, captureRequirements, renderStateToken, wholeBuild, type BuildPosition, type BuildSelection,
  type BuildVolume, type CameraPose } from "@voxel/workflow-kernel/buildInspection";
import { poseDirection } from "./buildNavigation";
import { initialFocus } from "./buildCamera.ts";
import { BuildTextures } from "./buildTextures";
import { RendererCaptureQueue } from "./buildRendererCapture.ts";
import { GroundShadowCache } from "./groundShadowCache.ts";
import { perf, type PerfSceneToken } from "./perf.ts";
import type { Size } from "./scene";
import type { StructureLighting } from "./agentStructure";
import type { WorkflowGuideOverlay } from "./workflowGuideOverlay.ts";

type RendererPose = CameraPose & { perspectiveZoom?: number };

export type ViewFace = "right" | "left" | "top" | "bottom" | "front" | "back";
export type ViewMode = "webgl" | "canvas" | "unavailable";
export const viewAxes: Record<ViewFace, [number, number, number]> = {
  right: [1, 0, 0], left: [-1, 0, 0], top: [0, 1, 0], bottom: [0, -1, 0], front: [0, 0, 1], back: [0, 0, -1],
};
const viewFaces = Object.keys(viewAxes) as ViewFace[];

function axisFace(direction: Vector3) {
  return viewFaces.find(face => direction.dot(new Vector3(...viewAxes[face])) > 0.999999);
}

export function buildBoxCenter({ min, max }: BuildVolume) {
  return mapPosition(axis => (min[axis] + max[axis] + 1) / 2);
}

export function buildBoxCorners(bounds: BuildVolume) {
  return boxCorners(cellFaceBounds(bounds)).map(({ x, y, z }) => new Vector3(x, y, z));
}
export const sceneBackground = "#eff1f4";
const groundColor = "#dde0e3";
const shadowLevel = -0.012;
const selectionColor = "#3879cf";
const hoverColor = "#4483cd";
const gridColor = "#8994a1";
const shadeColor = "#000";
const degree = Math.PI / 180;
const fov = 36;
const lightingColors = {
  studio: { background: sceneBackground, ground: groundColor, blocks: "#ffffff", shade: 1 },
  sunset: { background: "#edc6a6", ground: "#c8a68d", blocks: "#ffd3a1", shade: 0.88 },
  night: { background: "#171d37", ground: "#31394b", blocks: "#8a9ec2", shade: 0.48 },
};
export type BuildPalette = Readonly<Record<"background" | "ground" | "blocks" | "grid" | "selection" | "hover" | "shadow" | "shade", string>>;
const defaultYaw = 36 * degree;
const defaultPitch = 29 * degree;
const worldUp = new Vector3(0, 1, 0);
const viewportPoint = new Vector2();
const vector = new Vector3();
let nextMeasuredRendererId = 0;
export interface BuildSceneOptions extends Omit<ChunkMeshOptions, "resolveTileId"> {
  readonly filter?: FilterSpec;
  readonly size?: Size;
  readonly sceneBounds?: ClipBounds;
  readonly siteLod?: SiteLodView;
  readonly sitePages?: ReadonlyMap<ScenePageKey, string>;
  readonly templatesReady?: boolean;
  readonly materialReady?: boolean;
  readonly templateCount?: number;
  readonly templateDataVersion?: number;
  readonly templateVersion?: number;
  /** Complete incremental changes since the last submission, including neighboring pages. */
  readonly templateDirtyPages?: readonly ScenePageKey[];
  readonly refit?: boolean;
}

export interface BuildShadowRequest {
  readonly handle: SceneQueryHandle;
  readonly filter: FilterSpec;
  readonly token: RenderStateToken;
  readonly size: Size;
  readonly dragging: boolean;
  readonly previews?: ChunkMeshOptions["previews"];
  readonly resolveTemplate?: ChunkMeshOptions["resolveTemplate"];
  readonly mayHaveTemplate?: ChunkMeshOptions["mayHaveTemplate"];
  /** Returns false when this request has been superseded. */
  publish(result: { version: number; ready: boolean; canvas?: HTMLCanvasElement }): boolean;
}

export interface BuildShadowController {
  update(request: BuildShadowRequest): void;
  setClipDragging?(dragging: boolean): void;
}

type ScenePhase = {
  handle: SceneQueryHandle;
  token: RenderStateToken;
  options: BuildSceneOptions;
  filter: FilterSpec;
  size: Size;
  bounds: ClipBounds;
  root: ScenePageRoot;
  resources: ChunkMeshOptions;
  contentId: string;
  pending: Map<ScenePageKey, JobKey>;
  capJobs: Map<ScenePageKey, JobKey>;
  deferred: boolean;
  resolver: SectionVoxelResolver<VoxelShape>;
  pages: Map<ScenePageKey, { result: ChunkMeshResult }>;
  overhangs: Map<ScenePageKey, ChunkMeshResult["overhangs"]>;
  overhangList?: readonly BuildPosition[];
  cap?: SectionCapMeshResult;
  capPages?: Map<ScenePageKey, MeshResult>;
  capSession?: SectionCapBuildSession<VoxelShape>;
  capJobId?: string;
  capReady: boolean;
};

type SceneFrame = {
  token: PresentedToken;
  filter: FilterSpec;
  lookup: SectionSceneLookup;
  resolver: ScenePhase["resolver"];
  overhangs: readonly BuildPosition[];
  size: Size;
  bounds: ClipBounds;
  width: number;
  height: number;
  camera: PerspectiveCamera | OrthographicCamera;
};

type ReadyWaiter = {
  requirements?: PresentationRequirements;
  resolve(token: PresentedToken): void;
  reject(reason: unknown): void;
};

const defaultFilter = normalizeFilterSpec();
const sectionSyncMaxCells = 4096;
const sectionFrameBudget = { maxCells: 256, maxMs: 2 };
const noPageChanges: ScenePatchEffects = { cells: [], dirtyPages: [], added: 0, removed: 0, changed: 0, blockCountDelta: 0 };
const sectionAxes = [["minX", "maxX"], ["minY", "maxY"], ["minZ", "maxZ"]] as const;
function sameBaseMasks(a: FilterSpec, b: FilterSpec) {
  return a.include === b.include && a.exclude === b.exclude ||
    JSON.stringify([a.include, a.exclude]) === JSON.stringify([b.include, b.exclude]);
}

function sectionCandidateCells(clip: ClipBounds, bounds: ClipBounds) {
  const search = intersectSectionBounds(clip, bounds);
  if (isEmptySectionBounds(search)) return 0;
  const lengths = sectionAxes.map(([min, max]) => search[max] - search[min] + 1);
  return sectionAxes.reduce((count, [min, max], axis) =>
    count + (Number(clip[min] === search[min]) + Number(clip[max] === search[max])) *
      lengths[(axis + 1) % 3] * lengths[(axis + 2) % 3], 0);
}

function sizeFromPages(pages: Iterable<ScenePageKey>): Size {
  const size = { width: 1, height: 1, length: 1 };
  for (const key of pages) {
    const { px, py, pz } = scenePageCoordsFromKey(key);
    size.width = Math.max(size.width, (px + 1) * SCENE_PAGE_SIZE);
    size.height = Math.max(size.height, (py + 1) * SCENE_PAGE_SIZE);
    size.length = Math.max(size.length, (pz + 1) * SCENE_PAGE_SIZE);
  }
  return size;
}

function sameMeasuredScene(previous: PerfSceneToken | undefined, token: PerfSceneToken) {
  return previous?.projectId === token.projectId && previous.revision === token.revision &&
    previous.generation === token.generation && previous.editId === token.editId && previous.openId === token.openId;
}

export class BuildRenderer {
  private readonly scene = new Scene();
  private readonly textures = new BuildTextures(() => {
    this.canvasRenderer?.resetAtlases();
    this.sceneNeedsDraw = true;
    this.renderSoon();
  });
  private readonly ground = new Mesh(new PlaneGeometry(), new MeshBasicMaterial({ color: groundColor }));
  private readonly sceneShadowCanvas = document.createElement("canvas");
  private readonly shadowTexture = new CanvasTexture(this.sceneShadowCanvas);
  private shadowSource = this.sceneShadowCanvas;
  private themedShadowCanvas?: HTMLCanvasElement;
  private readonly shadow = new Mesh(new PlaneGeometry(), new MeshBasicMaterial({ map: this.shadowTexture, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1 }));
  private readonly edgeGeometry = selectionGeometry();
  private readonly selection = new LineSegments(this.edgeGeometry, new LineBasicMaterial({ color: selectionColor, transparent: true, depthWrite: false }));
  private readonly region: LineSegments<BufferGeometry, LineBasicMaterial> = new LineSegments(this.edgeGeometry, this.selection.material);
  private readonly hover = new LineSegments(this.edgeGeometry, new LineBasicMaterial({ color: hoverColor, transparent: true, opacity: 0.74, depthWrite: false }));
  private readonly grid = new LineSegments(new BufferGeometry(), new LineBasicMaterial({ color: gridColor, transparent: true, opacity: 0.58 }));
  private readonly perspective = new PerspectiveCamera(fov);
  private readonly orthographic = new OrthographicCamera();
  private readonly target = new Vector3();
  private readonly raycaster = new Raycaster();
  private readonly gpu: WebGLRenderer | undefined;
  private readonly observer?: ResizeObserver;
  private canvasRenderer?: CanvasBuildRenderer;
  private readonly measuredRendererId = perf ? ++nextMeasuredRendererId : 0;
  private gpuGeometryBufferBytes = 0;
  private measuredGeometryToken?: PerfSceneToken;
  private readonly atlasUniforms = createAtlasUniforms();
  private epoch = 0;
  private nextJob = 0;
  private residency?: MeshResidency;
  private queue?: MeshQueue;
  private meshError?: Error;
  private maxQuads = 4096;
  private readonly dirty = new DirtyPages(keys => this.submitPages(keys));
  private readonly uploads = new Map<string, number>();
  private readonly installedPages = new Map<ScenePageKey, JobKey>();
  private siteLodJobs?: SiteLodJobs;
  private readonly installedCaps = new Map<ScenePageKey, JobKey>();
  private readonly sceneTiles = new Map<number, number>();
  private scenePhase?: ScenePhase;
  private measuredSceneFrame?: PresentedToken;
  private shadowSourceVersion = 0;
  private sceneNeedsDraw = false;
  private drawnAtlasVersion?: number;
  private sceneFrame?: SceneFrame;
  private readonly readyWaiters = new Set<ReadyWaiter>();
  private readonly captureQueue = new RendererCaptureQueue<{ canvas: HTMLCanvasElement; token: PresentedToken }>(
    () => { try { this.advanceCapture(); } catch (reason) { if (!this.retrySiteLod(reason)) this.failMesh(reason); } },
  );
  private sectionJob = 0;
  private readonly groundShadowCache = new GroundShadowCache();
  private cachedShadowCanvasVersion?: number;
  private shadowWork?: Generator<void>;
  private readonly defaultShadowController: BuildShadowController = { update: request => this.updateCachedSceneShadow(request) };
  private shadowController = this.defaultShadowController;
  private activeShadowRequest?: BuildShadowRequest;
  private sceneShadowReady = true;
  private sceneShadowTextureVersion?: number;
  private clipDragging = false;
  private disposed = false;

  private size: Size = { width: 1, height: 1, length: 1 };
  private camera: PerspectiveCamera | OrthographicCamera = this.perspective;
  private viewFace: ViewFace | undefined;
  private pose?: RendererPose;
  private section?: BuildVolume;
  private focus?: BuildVolume;
  private initialFitPending = false;
  private haze = 0;
  private viewFov = fov;
  private lighting: StructureLighting = "studio";
  private palette?: BuildPalette;
  private spaceMarks = false;
  private width = 0;
  private height = 0;
  private ratio = 1;
  private distance = 20;
  private fitDistance = 20;
  private yaw = defaultYaw;
  private pitch = defaultPitch;
  private mode: ViewMode;
  private frame = 0;
  private selected: BuildPosition | null = null;
  private selectedRegion: BuildSelection | null = null;
  private workflowOverlay?: WorkflowGuideOverlay;

  constructor(
    private readonly webglCanvas: HTMLCanvasElement,
    private readonly fallbackCanvas: HTMLCanvasElement,
    private readonly onMode: (mode: ViewMode) => void,
    private readonly onOrientation: (direction: Vector3, right: Vector3, up: Vector3) => void,
    captureSize?: { width: number; height: number },
    private readonly isPresenting?: () => boolean,
  ) {
    this.scene.background = new Color(sceneBackground);
    for (const plane of [this.ground, this.shadow]) plane.rotation.x = -Math.PI / 2;
    this.shadowTexture.minFilter = this.shadowTexture.magFilter = LinearFilter;
    this.shadowTexture.generateMipmaps = false;
    this.shadow.renderOrder = -20;
    this.grid.renderOrder = -10;
    this.selection.renderOrder = this.region.renderOrder = this.hover.renderOrder = 10;
    this.selection.visible = this.region.visible = this.hover.visible = this.grid.visible = false;
    this.scene.add(this.ground, this.shadow, this.grid, this.selection, this.region, this.hover);

    const context = webglCanvas.getContext("webgl2", { alpha: false, antialias: true, depth: true, powerPreference: "high-performance" });
    if (context) {
      try {
        this.gpu = new WebGLRenderer({ canvas: webglCanvas, context, alpha: false, antialias: true });
        this.textures.setMaxLogicalSize(Math.min(this.gpu.capabilities.maxTextureSize, 8192));
      } catch {
        // Keep the editable viewport available when WebGL initialization fails.
      }
    }
    if (!this.gpu) this.canvasRenderer = new CanvasBuildRenderer(fallbackCanvas);
    this.mode = this.gpu ? "webgl" : this.canvasRenderer?.available ? "canvas" : "unavailable";
    if (this.gpu) this.startResidency(this.gpu);
    onMode(this.mode);
    webglCanvas.addEventListener("webglcontextlost", this.onContextLoss);
    webglCanvas.addEventListener("webglcontextrestored", this.onContextRestore);
    if (captureSize) this.resizeTo(captureSize.width, captureSize.height, 1);
    else {
      this.observer = new ResizeObserver(this.resize);
      this.observer.observe(webglCanvas);
      window.addEventListener("resize", this.resize);
      this.resize();
    }
  }

  /** Install a new scene source and its active 16³ pages. */
  setSceneQuery(handle: SceneQueryHandle, token: RenderStateToken, options: BuildSceneOptions = {}) {
    return this.updateScene(handle, token, options);
  }

  setCaptureScene(handle: SceneQueryHandle, filter: FilterSpec, options: BuildSceneOptions) {
    return this.setSceneQuery(handle, renderStateToken(handle, filter, 1), { ...options, filter });
  }

  /** Publish a continuous index revision, rebuilding only dirty pages unless the base masks or material changed. */
  applyScenePatch(handle: SceneQueryHandle, effects: ScenePatchEffects, token: RenderStateToken, options: BuildSceneOptions = {}) {
    return this.updateScene(handle, token, options, effects);
  }

  setFilterSpec(filter: FilterSpec, token: RenderStateToken) {
    if (!this.scenePhase) return;
    return this.updateScene(this.scenePhase.handle, token, { filter }, noPageChanges);
  }

  setClipBounds(bounds: ClipBounds | null, token: RenderStateToken) {
    if (!this.scenePhase) return;
    return this.setFilterSpec({ ...this.scenePhase.filter, clipBounds: bounds && { ...bounds } }, token);
  }

  get lodTriangles() { return this.residency?.lodTriangles ?? 0; }
  get installedLod() { return this.siteLodJobs?.installed; }
  get backend() { return this.mode; }
  get presentedToken(): PresentedToken | undefined { return this.sceneFrame?.token; }
  get atlasVersion(): number { return this.textures.atlasVersion; }
  getShadowCacheMetrics() { return this.groundShadowCache.metrics; }

  awaitReady(requirements?: PresentationRequirements, signal?: AbortSignal): Promise<PresentedToken> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.disposed) return Promise.reject(new Error("The renderer is disposed"));
    if (this.mode === "unavailable") return Promise.reject(new Error("The renderer is unavailable"));
    if (this.meshError) return Promise.reject(this.meshError);
    this.flushMeshes();
    const target = this.scenePhase?.token;
    const frame = this.sceneFrame?.token;
    if (!this.sceneNeedsDraw && !this.frame && target && frame && isPresentedReady(target, frame, requirements)) return Promise.resolve(frame);
    return new Promise((resolve, reject) => {
      const finish = () => {
        this.readyWaiters.delete(waiter);
        signal?.removeEventListener("abort", abort);
        this.cancelUnneededDisplayFrame();
      };
      const waiter: ReadyWaiter = { requirements,
        resolve: token => { finish(); resolve(token); },
        reject: reason => { finish(); reject(reason); } };
      const abort = () => waiter.reject(signal?.reason);
      this.readyWaiters.add(waiter);
      signal?.addEventListener("abort", abort, { once: true });
      this.renderSoon();
    });
  }

  /** Wait for all capture stages. Start reading or encoding the overlay-free canvas before the callback returns. */
  captureReadback<T>(read: (canvas: HTMLCanvasElement, token: PresentedToken) => T | PromiseLike<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.mode === "unavailable") return Promise.reject(new Error("The renderer is unavailable"));
    if (this.meshError) return Promise.reject(this.meshError);
    const proxyError = this.proxyCaptureError();
    if (proxyError) return Promise.reject(proxyError);
    this.flushMeshes();
    const phase = this.scenePhase;
    const camera = this.camera.clone();
    const backend = this.mode;
    const pending = this.captureQueue.request(({ canvas, token }) => {
      const current = this.scenePhase;
      if (phase && !this.observer && (phase.contentId !== current?.contentId || phase.token.filterKey !== token.filterKey ||
          phase.token.clipKey !== token.clipKey || phase.token.materialVersion !== token.materialVersion ||
          phase.options.templateDataVersion !== current.options.templateDataVersion || phase.options.templateVersion !== current.options.templateVersion || backend !== this.mode ||
          !camera.matrixWorld.equals(this.camera.matrixWorld) || !camera.projectionMatrix.equals(this.camera.projectionMatrix))) {
        throw new Error("The requested capture scene or camera changed");
      }
      return this.readFrame(canvas, source => read(source, token));
    }, signal);
    this.cancelUnneededDisplayFrame();
    return pending;
  }

  pickPresentedRay(ray: SectionRay, near?: number, far?: number, ground = 0): BuildHit | null {
    const frame = this.sceneFrame;
    return frame ? pickPresentedScene({ handle: frame.lookup, presented: frame.token, filter: frame.filter,
      size: frame.size, sceneBounds: frame.bounds, near, far, ray, ground, resolver: frame.resolver, overhangs: frame.overhangs }) : null;
  }

  setShadowController(controller?: BuildShadowController) {
    this.shadowController = controller ?? this.defaultShadowController;
    this.shadowController.setClipDragging?.(this.clipDragging);
    this.requestSceneShadow();
    this.renderSoon();
  }

  setClipDragging(dragging: boolean) {
    if (this.clipDragging === dragging) return;
    this.clipDragging = dragging;
    this.shadowController?.setClipDragging?.(dragging);
    this.requestSceneShadow();
    this.renderSoon();
  }

  private updateScene(handle: SceneQueryHandle, inputToken: RenderStateToken, input: BuildSceneOptions, effects?: ScenePatchEffects) {
    if (this.disposed) throw new Error("The renderer is disposed");
    if (!this.residency && input.siteLod?.tiles.size) {
      this.failMesh(new Error("远场预览需要 WebGL2，请使用二维视图。"));
      return { visitedPages: [], rebuiltPages: [], removedPages: [] };
    }
    if (!this.residency && this.canvasRenderer?.available) {
      const mode = handle.blockCount > 100_000 ? "unavailable" : "canvas";
      if (this.mode !== mode) this.onMode(this.mode = mode);
      if (mode === "unavailable") {
        this.clearScenePhase();
        this.failMesh(new Error("场景超出软件渲染预算，请使用二维视图。"));
        return { visitedPages: [], rebuiltPages: [], removedPages: [] };
      }
    }
    const previous = this.scenePhase;
    const started = perf ? performance.now() : 0;
    const { templateDirtyPages: dirtyTemplates, ...settings } = input;
    const options = effects ? { ...previous?.options, ...settings } : settings;
    const filter: FilterSpec = options.filter ?? defaultFilter;
    const token = { ...inputToken, filterKey: filterKey(filter), filterVersion: filterVersion(filter),
      clipKey: clipKey(filter.clipBounds), atlasVersion: this.textures.atlasVersion };
    if (!matchesSectionState(handle.token, filter, token)) throw new Error("Render token does not match its scene query");
    const replaceAtlas = Boolean(previous && (previous.token.projectId !== token.projectId || previous.options.previews !== options.previews));
    const lookupChanged = previous?.options.resolveTemplate !== options.resolveTemplate;
    const replaceStore = !previous || previous.token.projectId !== token.projectId || previous.token.materialVersion !== token.materialVersion ||
      previous.options.previews !== options.previews || lookupChanged && !dirtyTemplates ||
      previous.options.mayHaveTemplate !== options.mayHaveTemplate || previous.options.greedy !== options.greedy;
    const cold = !effects || replaceStore || !sameBaseMasks(previous.filter, filter);
    const templateDirtyPages = !cold && dirtyTemplates?.length ? dirtyTemplates : undefined;
    if (replaceAtlas) {
      this.siteLodJobs?.invalidateAtlas();
      this.textures.resetLogical();
      this.drawnAtlasVersion = undefined;
      token.atlasVersion = this.textures.atlasVersion;
    }
    if (replaceStore || templateDirtyPages) this.shadowSourceVersion++;
    // The synchronous fallback draws per cell. Preserve its edge coverage and skip
    // the merge/expand round trip on Canvas. Worker meshes merge by default.
    const resources: ChunkMeshOptions = { greedy: !!this.queue && options.greedy !== false,
      previews: options.previews, resolveTemplate: options.resolveTemplate,
      mayHaveTemplate: options.mayHaveTemplate, resolvePageTemplate: options.resolvePageTemplate,
      resolveTileId: spec => this.textures.resolveLogicalTile(spec) };
    const root = handle instanceof ScenePageRoot ? handle :
      previous?.handle === handle ? previous.root : ScenePageRoot.from(handle, handle.token);
    const resolver = replaceStore || lookupChanged ? createSectionVoxelAdapter(resources) : previous.resolver;
    const size = options.size ?? (cold ? sizeFromPages(handle.pageKeys()) : { ...previous.size });
    if (!options.size && !cold) for (const { position, after } of effects.cells) {
      if (!after) continue;
      size.width = Math.max(size.width, position.x + 1);
      size.height = Math.max(size.height, position.y + 1);
      size.length = Math.max(size.length, position.z + 1);
    }
    const bounds = options.sceneBounds ?? clipBoundsFromBox(wholeBuild(size));
    const rebuild = replaceStore || !sameBaseMasks(previous.filter, filter) ||
      !!options.siteLod && this.meshError instanceof MeshBudgetError;
    const { defer, visitedPages, rebuilt, removed } = this.preparePages(root, effects, templateDirtyPages, cold, rebuild);
    const phase: ScenePhase = { handle, root, token, options, filter, size, bounds, resources, resolver,
      contentId: previous && (previous.root === root || previous.token.projectId === token.projectId &&
        previous.token.blockRevision === token.blockRevision && !visitedPages.size) ? previous.contentId : String(++this.nextJob),
      pages: previous?.pages ?? new Map(), pending: new Map(), capJobs: new Map(), deferred: defer,
      overhangs: previous?.overhangs ?? new Map(), overhangList: previous?.overhangList, capReady: false };
    this.scenePhase = phase;
    this.sceneNeedsDraw = true;
    const update: ChunkMeshUpdate = { visitedPages: [...visitedPages], rebuiltPages: rebuilt, removedPages: removed };
    if (this.size.width !== size.width || this.size.length !== size.length || !previous) this.setGroundGeometry(size);
    const resized = this.size.width !== size.width || this.size.length !== size.length || this.size.height !== size.height;
    this.size = size;
    this.section = boxFromClip(filter.clipBounds);
    setOwnerClip(this.atlasUniforms, filter.clipBounds);
    this.ground.visible = filter.display.showGround;
    this.grid.visible = filter.display.showGrid;
    this.setSelected(this.selected);
    this.setRegion(this.selectedRegion);
    if (!filter.display.showSelection) this.hover.visible = false;

    if (input.refit) this.initialFitPending = true;
    let capsStarted = false;
    try {
      // Synchronous meshes allocate logical tile IDs in submission order.
      if (options.siteLod && this.residency) this.siteLodJobs ??= this.createSiteLodJobs();
      this.siteLodJobs?.submit(options.siteLod?.tiles, this.meshJobContext(phase));
      if (!defer) this.submitPages(update.visitedPages, !cold);
      capsStarted = true;
      this.updateCaps(phase, previous, !cold && !templateDirtyPages && !effects?.cells.length);
    } catch (reason) {
      if (!(reason instanceof MeshBudgetError) || !options.siteLod) throw reason;
      if (!capsStarted) this.releaseSectionCaps(previous);
      if (!this.retrySiteLod(reason)) this.failMesh(reason);
      return update;
    }
    if (perf && (cold || rebuilt.length || removed.length)) {
      perf.count("geometryBuild");
      perf.mark("geometryBuild", { ...perf.token(handle), ...this.rendererDetail(), ...this.sceneMetrics(phase),
        durationMs: performance.now() - started, templateCount: options.templateCount ?? 0 });
    }
    this.requestSceneShadow();
    if (this.initialFitPending && (!this.queue || !(phase.pending.size || this.siteLodJobs?.pending))) this.fitInitialScene();
    else if (resized) this.updateCamera();
    this.renderSoon();
    return update;
  }

  private preparePages(root: ScenePageRoot, effects: ScenePatchEffects | undefined,
    templateDirtyPages: readonly ScenePageKey[] | undefined, cold: boolean, rebuild: boolean) {
    const previous = this.scenePhase, token = root.token;
    const waiting = [...previous?.pending.keys() ?? []];
    for (const job of [...previous?.pending.values() ?? [], ...previous?.capJobs.values() ?? []]) this.cancelMeshJob(job);
    this.uploads.clear();
    if (this.meshError && this.observer) this.onMode(this.mode);
    this.meshError = undefined;
    this.dirty.push(root, effects, templateDirtyPages);
    const defer = !!this.queue && !cold && !rebuild && !!effects && effects.cells.length > 1 &&
      token.cursor >= previous!.token.cursor && !this.captureQueue.waiting;
    const reason = rebuild ? "full" : previous && token.cursor < previous.token.cursor ? "undo" : "edit";
    const visitedPages = new Set<ScenePageKey>(defer ? effects!.dirtyPages : this.dirty.flush(reason));
    for (const key of waiting) visitedPages.add(key);
    if (rebuild && previous) for (const key of previous.pages.keys()) if (!root.page(key)) visitedPages.add(key);
    const rebuilt: ScenePageKey[] = [], removed: ScenePageKey[] = [];
    for (const key of visitedPages) {
      if (root.page(key)) rebuilt.push(key);
      else if (previous?.pages.has(key)) removed.push(key);
    }
    if (defer) this.dirty.push(root, noPageChanges, waiting);
    return { defer, visitedPages, rebuilt, removed };
  }

  private updateCaps(phase: ScenePhase, previous: ScenePhase | undefined, reusable: boolean) {
    const { token, handle, bounds, options } = phase;
    const canContinueCapSession = previous?.capSession && !previous.capSession.cancelled && previous.handle === handle &&
      isMeshResultCurrent(token, { kind: "section-cap", token: previous.token });
    const keepCap = previous && reusable && !previous.capJobs.size &&
      (previous.capReady ? previous.token.clipKey === token.clipKey : canContinueCapSession) &&
      sectionAxes.every(([min, max]) => previous.bounds[min] === bounds[min] && previous.bounds[max] === bounds[max]) &&
      previous.options.templatesReady === options.templatesReady;
    // Preserve in-flight and installed caps through atlas and shadow version changes.
    if (keepCap) {
      phase.cap = previous.cap;
      phase.capPages = previous.capPages;
      phase.capReady = previous.capReady;
      phase.capSession = previous.capSession;
      phase.capJobId = previous.capJobId;
    } else {
      this.releaseSectionCaps(previous);
      this.scheduleSectionCap(phase);
      if (phase.capReady && !phase.cap && !phase.capPages) this.stageCaps(phase, []);
    }
  }

  private releaseSectionCaps(phase: ScenePhase | undefined) {
    if (!phase) return;
    this.cancelSectionCap(phase);
    if (phase.cap) this.useSceneTiles(phase.cap, -1);
    for (const cap of phase.capPages?.values() ?? []) this.useSceneTiles(cap, -1);
  }

  private startResidency(renderer: WebGLRenderer) {
    this.residency = new MeshResidency(renderer, this.atlasUniforms, {
      atlasBytes: () => this.textures.logicalTextureBytes,
      isCurrent: job => this.isCurrent(job),
      preserveInstalled: () => !!(this.scenePhase?.options.siteLod || this.installedLod?.size),
      onUploaded: job => {
        const bytes = this.uploads.get(job.jobId) ?? 0;
        if (bytes) perf?.mark(job.kind === "chunk-base" ? "chunkMeshUpload" : "sectionCapUpload",
          { ...this.rendererDetail(), chunkKey: job.key, jobId: job.jobId, gpuGeometryUploadedBytes: bytes });
        this.queue?.release(job.jobId);
        this.uploads.delete(job.jobId);
      },
    });
    this.scene.add(this.residency.group);
    if (typeof Worker !== "undefined" && import.meta.url) {
      this.queue = new MeshQueue({
        snapshot: (job, queueWaitMs) => {
          const phase = this.scenePhase!;
          const start = performance.now();
          const input = job.lod
            ? this.siteLodJobs!.snapshot(job)
            : snapshot(phase.root, job, phase.resources, phase.filter, phase.bounds);
          perf?.mark("meshSnapshot", { ...this.rendererDetail(), jobId: job.jobId, chunkKey: job.key, queueWaitMs,
            snapshotMs: performance.now() - start, inputBytes: input.byteLength });
          return { ...input, maxQuads: this.maxQuads };
        },
        isCurrent: job => this.isCurrent(job),
        onReady: () => this.renderSoon(),
        onError: (reason, job) => { if (this.isCurrent(job)) this.failMesh(reason); },
      });
    }
  }

  private cancelMeshJob(job: JobKey) {
    this.queue?.cancel(job.jobId);
    this.residency?.cancel(job.jobId);
  }

  private createSiteLodJobs() {
    const queue = this.queue;
    return new SiteLodJobs({
      enqueue: queue && ((job, priority) => queue.submit(job, priority)),
      stage: (job, batches) => this.stageMesh(job, batches),
      cancel: job => this.cancelMeshJob(job),
    }, spec => this.textures.resolveLogicalTile(spec));
  }

  private retrySiteLod(reason: unknown) {
    if (!(reason instanceof MeshBudgetError) || !this.scenePhase?.options.siteLod?.onPressure?.(reason.pressure)) return false;
    this.failMesh(reason, true);
    this.residency?.resetPressure();
    return true;
  }

  private failMesh(reason: unknown, retrying = false) {
    if (this.meshError) return;
    this.siteLodJobs?.cancelPending();
    for (const jobs of [this.scenePhase?.pending, this.scenePhase?.capJobs]) {
      for (const job of jobs?.values() ?? []) this.cancelMeshJob(job);
    }
    this.uploads.clear();
    this.meshError = reason instanceof Error ? reason : new Error(String(reason));
    if (retrying) return;
    if (this.observer) this.onMode("unavailable");
    this.captureQueue.reject(this.meshError);
    this.rejectWaiters(this.meshError);
  }

  private isCurrent(job: JobKey) {
    const phase = this.scenePhase;
    if (!phase || this.disposed || job.epoch !== this.epoch || job.contentId !== phase.contentId ||
        job.templateVersion !== (phase.options.templateVersion ?? phase.options.templateDataVersion) || !isMeshResultCurrent(phase.token, job)) return false;
    if (job.lod) return !!this.siteLodJobs?.isCurrent(job);
    const jobs = job.kind === "chunk-base" ? phase.pending : phase.capJobs;
    return jobs.get(job.key)?.jobId === job.jobId;
  }

  private meshJobContext(phase: ScenePhase) {
    return { token: phase.token, epoch: this.epoch, contentId: phase.contentId,
      templateVersion: phase.options.templateVersion ?? phase.options.templateDataVersion };
  }

  private meshJob(phase: ScenePhase, key: ScenePageKey, kind: JobKey["kind"]): JobKey {
    const unitId = this.residency && phase.options.sitePages?.get(key);
    return { ...this.meshJobContext(phase), jobId: kind + "-" + ++this.nextJob, key, kind, ...(unitId && { unitId }) };
  }

  flushMeshes(reason: "capture" | "stroke" = "capture") {
    if (this.scenePhase?.deferred) this.submitPages(this.dirty.flush(reason), true);
  }

  private submitPages(keys: readonly ScenePageKey[], interactive = true) {
    const phase = this.scenePhase;
    if (!phase) return;
    phase.deferred = false;
    const { root, token, resources, filter } = phase;
    const frustum = new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse));
    for (const key of keys) {
      const chunk = scenePageCoordsFromKey(key);
      const empty = !root.page(key);
      if (empty && !phase.pages.has(key) && !this.installedPages.has(key)) continue;
      const job = this.meshJob(phase, key, "chunk-base");
      phase.pending.set(key, job);
      if (this.queue && !empty) {
        const center = new Vector3(chunk.px, chunk.py, chunk.pz).multiplyScalar(16).addScalar(8);
        const visible = frustum.intersectsSphere(new Sphere(center, 14));
        const priority = (interactive ? 1e6 : 0) + (visible ? 1e5 : 0) - this.camera.position.distanceTo(center);
        this.queue.submit(job, priority);
      } else if (empty) {
        this.removeScenePage(phase, key);
        this.stageMesh(job, []);
      } else {
        const result = buildChunk(root,job,resources,filter);
        if (result.kind === "chunk-base") this.installPage(phase,result);
      }
    }
    if (!this.residency) phase.pending.clear();
    this.renderSoon();
  }

  private removeScenePage(phase: ScenePhase, key: ScenePageKey) {
    const page = phase.pages.get(key);
    if (page) this.useSceneTiles(page.result, -1);
    phase.pages.delete(key);
    if (phase.overhangs.delete(key)) phase.overhangList = undefined;
  }

  private installPage(phase: ScenePhase, result: ChunkMeshResult) {
    const key = result.chunkKey;
    if (!result.complete || result.job.key !== key || !this.isCurrent(result.job)) return;
    this.stageMesh(result.job, result.batches);
    this.removeScenePage(phase, key);
    phase.pages.set(key, { result: this.residency ? { ...result, batches: [] } : result });
    this.useSceneTiles(result, 1);
    if (result.overhangs.length) {
      phase.overhangs.set(key, result.overhangs);
      phase.overhangList = undefined;
    }
    perf?.count("geometryVertices", result.quadCount * 4);
    perf?.count("chunkMeshBuild", 1, { ...this.rendererDetail(), chunkKey: key, jobId: result.jobId,
      ...result.token, durationMs: result.buildMs, cpuGeometryBufferBytes: result.byteLength });
  }

  private useSceneTiles(result: MeshResult, amount: number) {
    for (const id of result.tiles) {
      const count = (this.sceneTiles.get(id) ?? 0) + amount;
      if (count) this.sceneTiles.set(id, count);
      else this.sceneTiles.delete(id);
    }
  }

  private stageMesh(job: JobKey, batches: readonly Batch[]) {
    if (!this.residency) return;
    this.uploads.set(job.jobId, batches.reduce((sum, batch) => sum + batch.byteLength - (batch.centers?.byteLength ?? 0), 0));
    for (const batch of batches) {
      if (!this.residency.stage(job, batch)) {
        this.residency.assertBudget();
        throw new Error("三维页面拒绝网格批次。");
      }
    }
    if (!this.residency.complete(job)) throw new Error("三维页面未完整上传。");
  }

  private stageCaps(phase: ScenePhase, batches: readonly Batch[]) {
    if (!this.residency) return;
    const pages = new Map<ScenePageKey, Batch[]>();
    for (const batch of batches) {
      let parts = pages.get(batch.key);
      if (!parts) pages.set(batch.key, parts = []);
      parts.push(batch);
    }
    for (const key of new Set([...this.installedCaps.keys(), ...pages.keys()])) {
      const job = this.meshJob(phase, key, "section-cap");
      phase.capJobs.set(key, job);
      this.stageMesh(job, pages.get(key) ?? []);
    }
  }

  private advanceMeshes(phase: ScenePhase) {
    this.advanceShadow();
    const residency = this.residency;
    if (!residency) return true;
    if (phase.deferred || this.meshError) return false;
    for (let result = this.queue?.takeReady(); result; result = this.queue?.takeReady()) {
      if (!this.isCurrent(result.job)) this.queue!.release(result.jobId);
      else if (result.job.lod) this.stageMesh(result.job, result.batches);
      else if (result.kind === "chunk-base") this.installPage(phase, result);
      else {
        this.stageMesh(result.job, result.batches);
        phase.capPages!.set(result.job.key, { ...result, batches: [] });
        this.useSceneTiles(result, 1);
        perf?.count("sectionCapBuild", 1, { ...this.rendererDetail(), ...result.token, jobId: result.jobId,
          durationMs: result.buildMs, cpuGeometryBufferBytes: result.byteLength });
      }
    }
    const lodJobs = this.siteLodJobs;
    const jobs = [...phase.pending.values(), ...lodJobs?.jobs() ?? [], ...phase.capJobs.values()];
    const stats = residency.pump(performance.now());
    const gpuPeakBytes = residency.gpuBytes;
    if (lodJobs && (stats.uploadedBytes || jobs.length && !this.uploads.size)) {
      perf?.mark("siteLodResidency", { ...this.rendererDetail(), peakBytes: gpuPeakBytes + residency.atlasBytes });
    }
    if (stats.overruns) this.maxQuads = Math.max(Math.ceil(this.maxQuads / 2), stats.recommendedMaxQuads);
    if (this.uploads.size) this.renderSoon();
    // A rebased spatial page may now belong to a different Unit, or become empty after an edit.
    const installed = (job: JobKey) => job.kind === "section-cap" ? this.installedCaps : this.installedPages;
    const ready = !this.uploads.size && (!jobs.length || residency.swap(jobs, job =>
      (job.lod ? lodJobs!.installed : installed(job)).get(job.key)));
    residency.assertBudget();
    if (ready) {
      for (const job of [...phase.pending.values(), ...phase.capJobs.values()]) {
        if (residency.hasInstalled(job)) installed(job).set(job.key, job);
        else installed(job).delete(job.key);
      }
      if (lodJobs) {
        lodJobs.finishSwap(job => residency.hasInstalled(job));
        if (!phase.options.siteLod) this.siteLodJobs = undefined;
      }
      phase.pending.clear();
      phase.capJobs.clear();
      if (this.initialFitPending) this.fitInitialScene();
      const frustum = new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse));
      const sphere = new Sphere();
      for (const { result } of phase.pages.values()) {
        if (!result.bounds) continue;
        const { min, max } = result.bounds;
        sphere.center.set((min.x + max.x) / 2, (min.y + max.y) / 2, (min.z + max.z) / 2);
        sphere.radius = Math.hypot(max.x - min.x, max.y - min.y, max.z - min.z) / 2;
        residency.setPagePriority(result.job, !!phase.options.siteLod || frustum.intersectsSphere(sphere), sphere.center.distanceTo(this.camera.position));
      }
      residency.sortTransparent(this.camera, phase.filter.clipBounds);
    }
    if (perf && stats.uploadedBytes) {
      perf.count("gpuGeometryUploadedBytes", stats.uploadedBytes);
      perf.mark("geometryUpload", { ...this.rendererDetail(), ...stats, gpuPeakBytes, gpuGeometryUploadedBytes: stats.uploadedBytes,
        gpuGeometryBufferBytes: residency.gpuBytes });
    }
    if (!ready) return false;
    this.gpuGeometryBufferBytes = residency.gpuBytes;
    return true;
  }

  private scheduleSectionCap(phase: ScenePhase) {
    const { handle, filter, token, resolver, bounds } = phase;
    const clip = filter.clipBounds;
    const containsScene = clip && sectionAxes.every(([min, max]) => clip[min] <= bounds[min] && clip[max] >= bounds[max]);
    if (!clip || containsScene || !handle.blockCount || phase.options.templatesReady === false) {
      phase.capReady = true;
      return;
    }
    if (this.queue) {
      phase.capPages = new Map();
      const search = intersectSectionBounds(clip, bounds);
      const needed = new Set<ScenePageKey>();
      if (!isEmptySectionBounds(search)) for (const key of phase.root.pageKeys()) {
        const { px, py, pz } = scenePageCoordsFromKey(key);
        const origin = [px * 16, py * 16, pz * 16];
        if (sectionAxes.every(([min, max], i) => origin[i] <= search[max] && origin[i] + 15 >= search[min]) &&
            sectionAxes.some(([min, max], i) => [clip[min], clip[max]].some(v => v >= origin[i] && v < origin[i] + 16))) {
          needed.add(key);
        }
      }
      for (const key of new Set([...needed, ...this.installedCaps.keys()])) {
        const job = this.meshJob(phase, key, "section-cap");
        phase.capJobs.set(key, job);
        if (needed.has(key)) this.queue.submit(job, 1e6);
        else this.stageMesh(job, []);
      }
      phase.capReady = true;
      return;
    }
    const jobId = phase.capJobId = `section-${++this.sectionJob}`;
    const options = { handle, token, filter, resolver, jobId, sceneBounds: bounds };
    if (sectionCandidateCells(clip, bounds) <= sectionSyncMaxCells) {
      this.installSectionCap(phase, buildSectionCapMesh(options));
    } else {
      phase.capSession = new SectionCapBuildSession(options);
      perf?.mark("sectionCapSchedule", { ...this.rendererDetail(), ...token, jobId });
    }
  }

  private installSectionCap(phase: ScenePhase, result: SectionCapMeshResult) {
    if (this.scenePhase !== phase || result.jobId !== phase.capJobId || !isMeshResultCurrent(phase.token, result)) return;
    this.stageCaps(phase, result.batches);
    phase.cap = this.residency ? { ...result, batches: [] } : result;
    this.useSceneTiles(result, 1);
    phase.capReady = true;
    perf?.count("sectionCapBuild", 1, { ...this.rendererDetail(), ...result.token, jobId: result.jobId,
      durationMs: result.buildMs, cpuGeometryBufferBytes: result.byteLength });
  }

  private currentSectionCapSession(phase: ScenePhase) {
    const session = phase.capSession;
    if (!session && (this.observer || !this.captureQueue.waiting)) return;
    // A mutable index can invalidate the borrow before the caller forwards its next patch.
    try {
      void phase.handle.token;
      return session;
    } catch (reason) {
      this.cancelSectionCap(phase);
      // Ordinary presentation can still be satisfied by the replacement scene.
      if (!this.observer) this.captureQueue.reject(reason);
    }
  }

  private advanceSectionCap(phase: ScenePhase) {
    const session = this.currentSectionCapSession(phase);
    if (!session) return;
    const step = session.step(sectionFrameBudget);
    perf?.mark("sectionCapStep", { ...this.rendererDetail(), jobId: phase.capJobId, ...step });
    if (step.done) {
      phase.capSession = undefined;
      if (session.result) this.installSectionCap(phase, session.result);
    }
  }

  private cancelSectionCap(phase: ScenePhase) {
    if (!phase.capSession) return;
    phase.capSession.cancel();
    phase.capSession = undefined;
    perf?.count("sectionCapCancel", 1, { ...this.rendererDetail(), jobId: phase.capJobId });
  }

  private requestSceneShadow() {
    const phase = this.scenePhase;
    const controller = this.shadowController;
    this.activeShadowRequest = undefined;
    this.shadowWork = undefined;
    if (!phase) return;
    this.sceneNeedsDraw = true;
    const visible = phase.filter.display.showGround && phase.filter.display.showShadow;
    this.sceneShadowReady = !visible && !this.clipDragging;
    this.shadow.visible = false;
    if (!visible && (phase.options.siteLod || controller !== this.defaultShadowController)) return;
    const request: BuildShadowRequest = {
      handle: phase.root, filter: phase.filter, token: phase.token, size: phase.size, dragging: this.clipDragging,
      previews: phase.options.previews, resolveTemplate: phase.options.resolveTemplate, mayHaveTemplate: phase.options.mayHaveTemplate,
      publish: result => {
        if (this.activeShadowRequest !== request || this.scenePhase !== phase) return false;
        phase.token = { ...phase.token, shadowVersion: result.version };
        this.sceneShadowReady = result.ready && !this.clipDragging;
        this.shadow.visible = visible && Boolean(result.canvas);
        if (result.canvas && (result.version !== this.sceneShadowTextureVersion || result.canvas !== this.shadowSource)) {
          this.setShadowImage(result.canvas);
          this.sceneShadowTextureVersion = result.version;
        }
        this.sceneNeedsDraw = true;
        this.renderSoon();
        return true;
      },
    };
    this.activeShadowRequest = request;
    controller.update(request);
  }

  private updateCachedSceneShadow(request: BuildShadowRequest) {
    this.shadowWork = this.projectSceneShadow(request);
    this.advanceShadow();
  }

  private advanceShadow() {
    if (!this.shadowWork) return;
    if (this.shadowWork.next().done) this.shadowWork = undefined;
    else this.renderSoon();
  }

  private *projectSceneShadow(request: BuildShadowRequest) {
    const cache = this.groundShadowCache;
    const previousVersion = cache.shadowVersion;
    const { token, filter } = request;
    // Strip UI-only display toggles (showGrid/showSelection/showPreview) so toggling them reuses the cached ground shadow.
    const shadowFilterKey = JSON.stringify([filter.include, filter.exclude]);
    const input = { ...request, filterKey: shadowFilterKey, filterVersion: 0,
      contentId: this.scenePhase!.contentId, templateVersion: this.scenePhase!.options.templateVersion,
      clipKey: token.clipKey, materialVersion: this.shadowSourceVersion };
    const frame = yield* cache.frames(input, request.dragging);
    const visible = filter.display.showGround && filter.display.showShadow;
    if (visible && request.handle.blockCount && frame.shadowVersion !== this.cachedShadowCanvasVersion && cache.drawToCanvas(this.sceneShadowCanvas)) {
      this.cachedShadowCanvasVersion = frame.shadowVersion;
    }
    const canvas = visible && request.handle.blockCount && this.cachedShadowCanvasVersion === frame.shadowVersion ? this.sceneShadowCanvas : undefined;
    if (!request.handle.blockCount && this.sceneShadowTextureVersion !== undefined) {
      this.sceneShadowCanvas.width = 1;
      this.sceneShadowCanvas.height = 1;
      this.setShadowImage(this.sceneShadowCanvas);
      this.sceneShadowTextureVersion = undefined;
    }
    if (perf && previousVersion !== frame.shadowVersion) {
      const { lastRecalcMs: durationMs } = cache.metrics;
      perf.count("shadowCpuMs", durationMs);
      perf.mark("shadowCpu", { ...token, ...perf.token(request.handle), ...this.rendererDetail(), shadowVersion: frame.shadowVersion, durationMs });
    }
    request.publish({ version: frame.shadowVersion, ready: cache.isStable, canvas });
  }

  private sceneReadiness(phase: ScenePhase): PresentedToken["ready"] {
    const geometry = phase.options.templatesReady !== false && !phase.pending.size && !this.siteLodJobs?.pending && !phase.deferred && !this.meshError;
    const clip = phase.capReady && !phase.capJobs.size;
    const material = phase.options.templatesReady !== false && phase.options.materialReady !== false &&
      !Array.from(this.textures.pendingLogicalTileIds).some(id => this.sceneTiles.has(id));
    return { geometry, clip: geometry && clip, material, shadow: this.sceneShadowReady };
  }

  private publishSceneFrame(phase: ScenePhase) {
    const token: PresentedToken = { ...phase.token, ready: this.sceneReadiness(phase) };
    const lookup = phase.root;
    this.sceneNeedsDraw = false;
    this.sceneFrame = { token, filter: phase.filter, lookup, resolver: phase.resolver, size: phase.size,
      bounds: phase.bounds, overhangs: phase.overhangList ??= [...phase.overhangs.values()].flat(),
      camera: this.camera.clone(), width: this.width, height: this.height };
    for (const waiter of this.readyWaiters) if (isPresentedReady(phase.token, token, waiter.requirements)) waiter.resolve(token);
  }

  private rejectWaiters(reason: unknown) {
    for (const waiter of [...this.readyWaiters]) waiter.reject(reason);
  }

  private clearScenePhase() {
    const phase = this.scenePhase;
    if (phase) {
      this.cancelSectionCap(phase);

      this.sceneTiles.clear();
      this.textures.resetLogical();
      this.drawnAtlasVersion = undefined;
    }
    this.stopResidency();
    this.shadowWork = undefined;
    this.scenePhase = this.sceneFrame = this.activeShadowRequest = undefined;
    this.rejectWaiters(new Error("The scene presentation ended"));
  }

  private setGroundGeometry(size: Size) {
    this.ground.position.set(size.width / 2, groundLevel, size.length / 2);
    this.shadow.position.set(size.width / 2, shadowLevel, size.length / 2);
    this.ground.scale.set(size.width, size.length, 1);
    this.shadow.scale.set(size.width, size.length, 1);
    this.grid.geometry.dispose();
    const lines: number[] = [];
    const interval = Math.max(1, Math.ceil(Math.max(size.width, size.length) / 128));
    for (let x = 0; x <= size.width; x += interval) lines.push(x, shadowLevel + 0.002, 0, x, shadowLevel + 0.002, size.length);
    for (let z = 0; z <= size.length; z += interval) lines.push(0, shadowLevel + 0.002, z, size.width, shadowLevel + 0.002, z);
    if (size.width % interval) lines.push(size.width, shadowLevel + 0.002, 0, size.width, shadowLevel + 0.002, size.length);
    if (size.length % interval) lines.push(0, shadowLevel + 0.002, size.length, size.width, shadowLevel + 0.002, size.length);
    this.grid.geometry = new BufferGeometry().setAttribute("position", new Float32BufferAttribute(lines, 3));
  }

  private get contextLost() { return this.gpu?.getContext().isContextLost(); }

  private fitInitialScene() {
    const { width, height, length } = this.size;
    const bounds = this.visibleBounds();
    const useFocus = bounds || width === 100 && height === 100 && length === 100;
    this.fit(undefined, useFocus ? initialFocus(this.size, bounds ?? null) : undefined);
  }

  fit(face?: ViewFace, focus?: BuildVolume) {
    this.initialFitPending = false;
    this.pose = undefined;
    this.focus = focus;
    this.viewFace = face;
    this.camera = face ? this.orthographic : this.perspective;
    this.yaw = defaultYaw;
    this.pitch = defaultPitch;
    const { width, length } = this.size;
    const height = Math.max(0, this.visibleBounds()?.max.y ?? 0);
    const baseline = Math.min(width, length) * 0.14;
    this.target.set(width / 2, face ? height * 0.48 : Math.max(height * 0.41, baseline), length / 2);
    if (focus) this.target.copy(buildBoxCenter(focus));
    this.fitDistance = this.distanceForFrame(focus);
    this.distance = this.fitDistance;
    this.updateCamera();
  }

  fitCurrent(focus?: BuildVolume) { this.fit(this.viewFace, focus); }

  private get tanFov() {
    return Math.tan((this.pose?.fov ?? this.viewFov) * degree / 2);
  }

  setViewFov(value: number) {
    this.viewFov = value;
    if (this.pose) this.pose = { ...this.pose, fov: value };
    this.updateCamera();
  }

  private setDisplay(display: Partial<FilterSpec["display"]>, beforeScene: () => void) {
    const phase = this.scenePhase;
    if (phase) return this.setFilterSpec({ ...phase.filter, display: { ...phase.filter.display, ...display } }, phase.token);
    beforeScene();
    this.renderSoon();
  }

  setGrid(visible: boolean) {
    return this.setDisplay({ showGrid: visible }, () => { this.grid.visible = visible; });
  }

  setGround(visible: boolean) {
    return this.setDisplay({ showGround: visible, showShadow: visible }, () => {
      this.ground.visible = visible;
      this.shadow.visible = false;
    });
  }

  setWorkflowOverlay(overlay?: WorkflowGuideOverlay) {
    this.workflowOverlay = overlay;
    this.renderSoon();
  }

  workflowGuideHits(x: number, y: number, tolerance: number) {
    if (this.mode === "unavailable" || !this.width || !this.height || !this.workflowOverlay) return [];
    this.workflowOverlay.draw(this.camera, this.width, this.height);
    return this.workflowOverlay.hits(x, y, tolerance);
  }

  setLighting(lighting: StructureLighting) {
    this.lighting = lighting;
    const colors = this.getLightingColors();
    this.scene.background = new Color(colors.background);
    this.ground.material.color.set(colors.ground);
    setAtlasColor(this.atlasUniforms, colors.blocks);
    this.canvasRenderer?.resetAtlases();
    this.renderSoon();
  }

  setPalette(palette?: BuildPalette) {
    if (palette === this.palette) return;
    const shadowChanged = palette?.shadow !== this.palette?.shadow;
    this.palette = palette;
    this.selection.material.color.set(palette?.selection ?? selectionColor);
    this.hover.material.color.set(palette?.hover ?? hoverColor);
    this.grid.material.color.set(palette?.grid ?? gridColor);
    if (shadowChanged) this.setShadowImage(this.shadowSource);
    if (this.scene.fog instanceof Fog) this.scene.fog.color.set(this.getLightingColors().background);
    this.setLighting(this.lighting);
  }

  private getLightingColors() {
    const palette = this.palette;
    return palette ? {
      background: palette.background, ground: palette.ground, blocks: palette.blocks, shade: 1,
    } : lightingColors[this.lighting];
  }

  private setShadowImage(source: HTMLCanvasElement) {
    this.shadowSource = source;
    this.shadowTexture.image = source;
    const color = this.palette?.shadow;
    if (color) {
      const canvas = this.themedShadowCanvas ??= document.createElement("canvas");
      canvas.width = source.width;
      canvas.height = source.height;
      const context = canvas.getContext("2d");
      if (context) {
        context.drawImage(source, 0, 0);
        context.globalCompositeOperation = "source-in";
        context.fillStyle = color;
        context.fillRect(0, 0, canvas.width, canvas.height);
        this.shadowTexture.image = canvas;
      }
    }
    this.shadowTexture.needsUpdate = true;
  }

  setHaze(amount: number) {
    this.haze = amount;
    const { eye, target } = this.cameraPose();
    const distance = Math.hypot(eye.x - target.x, eye.y - target.y, eye.z - target.z);
    const span = Math.max(this.size.width, this.size.height, this.size.length, distance);
    const near = Math.max(1, distance * (1 - 0.65 * amount));
    this.scene.fog = amount > 0 ? new Fog(this.getLightingColors().background, near, near + span * (3 - 2.4 * amount)) : null;
    this.canvasRenderer?.resetAtlases();
    this.renderSoon();
  }

  setSpaceMarks(enabled: boolean) {
    if (this.spaceMarks === enabled) return;
    this.spaceMarks = enabled;
    this.setRegion(this.selectedRegion);
  }

  orbit(dx: number, dy: number) {
    this.resumeOrbit();
    if (this.viewFace) {
      const [x, y, z] = viewAxes[this.viewFace];
      this.yaw = x || z ? Math.atan2(x, z) : 0;
      this.pitch = Math.asin(y) * 0.97;
      this.viewFace = undefined;
      this.camera = this.perspective;
    }
    this.yaw -= dx * 0.008;
    this.pitch = Math.min(Math.PI / 2 - 0.025, Math.max(-Math.PI / 2 + 0.025, this.pitch + dy * 0.008));
    this.updateCamera();
  }

  pan(dx: number, dy: number) {
    this.resumeOrbit();
    const units = this.distance * this.tanFov * 2 / Math.max(1, this.height);
    this.target.addScaledVector(vector.setFromMatrixColumn(this.camera.matrixWorld, 0), -dx * units);
    this.target.addScaledVector(vector.setFromMatrixColumn(this.camera.matrixWorld, 1), dy * units);
    this.updateCamera();
  }

  zoom(factor: number, x = this.width / 2, y = this.height / 2) {
    if (!Number.isFinite(factor) || factor <= 0) return;
    this.resumeOrbit();
    const previous = this.distance;
    this.distance = Math.max(0.65, Math.min(this.fitDistance * 15, this.distance * factor));
    const difference = (previous - this.distance) * 2 * this.tanFov / Math.max(1, this.height);
    this.target.addScaledVector(vector.setFromMatrixColumn(this.camera.matrixWorld, 0), (x - this.width / 2) * difference);
    this.target.addScaledVector(vector.setFromMatrixColumn(this.camera.matrixWorld, 1), (this.height / 2 - y) * difference);
    this.updateCamera();
  }

  pick(x: number, y: number, ground?: number) {
    const frame = this.sceneFrame;
    if (this.mode === "unavailable" || !frame) return null;
    const ray = this.screenRay(x, y, frame.width, frame.height, frame.camera);
    // Three places both ray origins on the camera plane. Clip distances are measured along its forward axis.
    const cosine = ray.direction.dot(frame.camera.getWorldDirection(vector));
    return this.pickPresentedRay(ray, frame.camera.near / cosine, frame.camera.far / cosine, ground);
  }

  private screenRay(x: number, y: number, width: number, height: number, camera: BuildRenderer["camera"]) {
    viewportPoint.set(x / width * 2 - 1, 1 - y / height * 2);
    this.raycaster.setFromCamera(viewportPoint, camera);
    return this.raycaster.ray;
  }

  private presentedVoxel(frame: SceneFrame, position: BuildPosition) {
    const { x, y, z } = position;
    const block = frame.lookup.blockAt(x, y, z);
    if (!block || !isBlockVisibleInFilter(block, frame.filter)) return undefined;
    const shape = frame.resolver.resolve(block);
    return shape && { block, shape };
  }

  sphere(center: BuildPosition, radius: number, includeSpace = false) {
    const frame = this.sceneFrame;
    return frame ? selectVoxelSphere(center, radius, includeSpace, frame.size, position => this.presentedVoxel(frame, position)?.block) : [];
  }

  surface(hit: BuildHit) {
    const frame = this.sceneFrame;
    return frame ? selectSceneSurface(position => this.presentedVoxel(frame, position), hit) : [];
  }

  collides = (min: BuildPosition, max: BuildPosition) => {
    const frame = this.sceneFrame;
    return frame ? sceneCollides(position => this.presentedVoxel(frame, position), frame.size, min, max) : false;
  };

  cameraPose(): RendererPose {
    if (this.pose) return this.pose;
    return {
      eye: { x: this.camera.position.x, y: this.camera.position.y, z: this.camera.position.z },
      target: { x: this.target.x, y: this.target.y, z: this.target.z },
      projection: this.camera === this.orthographic ? "orthographic" : "perspective",
      scale: this.distance * this.tanFov,
      fov: this.viewFov,
    };
  }

  captureFrame() {
    const canvas = this.mode === "webgl" ? this.webglCanvas : this.fallbackCanvas;
    const cameraPose = this.cameraPose();
    const direction = cameraPose.projection === "orthographic" ? poseDirection(cameraPose).negate() : null;
    const face = direction === null ? undefined : axisFace(direction);
    const camera: ViewFace | "perspective" = this.viewFace ?? face ?? "perspective";
    const orbit = { target: { x: this.target.x, y: this.target.y, z: this.target.z }, viewFace: this.viewFace,
      yaw: this.yaw, pitch: this.pitch, distance: this.distance, fitDistance: this.fitDistance, viewFov: this.viewFov,
      hasPose: Boolean(this.pose) };
    return { cameraPose, camera, fov: this.perspective.fov,
      width: this.width ? canvas.width : 0, height: this.height ? canvas.height : 0,
      maxLayer: Math.min(this.size.height - 1, this.section?.max.y ?? Infinity),
      section: this.section, focus: this.focus, lighting: this.lighting, orbit };
  }

  restoreFrame(frame: Pick<ReturnType<BuildRenderer["captureFrame"]>, "orbit" | "cameraPose" | "focus">) {
    this.initialFitPending = false;
    const { target, viewFace, yaw, pitch, distance, fitDistance, viewFov, hasPose } = frame.orbit;
    this.target.set(target.x, target.y, target.z);
    this.viewFace = viewFace;
    this.yaw = yaw;
    this.pitch = pitch;
    this.distance = distance;
    this.fitDistance = fitDistance;
    this.viewFov = viewFov;
    this.focus = frame.focus;
    this.pose = hasPose ? frame.cameraPose : undefined;
    this.camera = viewFace ? this.orthographic : this.perspective;
    this.setHover(null);
    this.updateCamera();
  }

  showPose(pose: RendererPose) {
    this.initialFitPending = false;
    this.pose = pose;
    this.viewFace = undefined;
    this.setHover(null);
    this.updateCamera();
  }

  private resumeOrbit() {
    this.initialFitPending = false;
    if (!this.pose) return;
    const pose = this.pose;
    const direction = poseDirection(pose).negate();
    this.target.set(pose.target.x, pose.target.y, pose.target.z);
    this.yaw = Math.atan2(direction.x, direction.z);
    this.pitch = Math.asin(direction.y);
    this.distance = Math.max(0.65, Math.hypot(pose.eye.x - pose.target.x, pose.eye.y - pose.target.y, pose.eye.z - pose.target.z));
    const face = axisFace(direction);
    if (pose.projection === "orthographic" && face) {
      this.viewFace = face;
      this.distance = pose.scale / this.tanFov;
    }
    this.pose = undefined;
    this.camera = this.viewFace ? this.orthographic : this.perspective;
  }

  private hasVisibleVoxel(position: BuildPosition) {
    const { x, y, z } = position;
    const phase = this.scenePhase;
    if (!phase?.filter.display.showSelection) return false;
    const block = phase.root.blockAt(x, y, z);
    return Boolean(block && !isVoxelAir(block.state) && isBlockVisibleInFilter(block, phase.filter));
  }

  private setCellOutline(outline: LineSegments, position: BuildPosition | null, visible: boolean) {
    outline.visible = visible;
    if (position) outline.position.copy(buildBoxCenter({ min: position, max: position }));
    this.renderSoon();
  }

  setSelected(position: BuildPosition | null) {
    this.selected = position;
    this.setCellOutline(this.selection, position, Boolean(position && this.hasVisibleVoxel(position)));
  }

  setHover(position: BuildPosition | null) {
    this.setCellOutline(this.hover, position, Boolean(position && this.scenePhase?.filter.display.showSelection !== false));
  }

  setRegion(selection: BuildSelection | null) {
    this.selectedRegion = selection;
    if (this.region.geometry !== this.edgeGeometry) this.region.geometry.dispose();
    this.region.geometry = this.edgeGeometry;
    this.region.visible = Boolean(selection && this.scenePhase?.filter.display.showSelection !== false);
    if (selection?.kind === "box") {
      this.region.position.copy(buildBoxCenter(selection));
      this.region.scale.copy(mapPosition(axis => boxSpan(selection, axis)));
    }
    if (selection?.kind === "blocks") {
      this.region.position.set(0, 0, 0);
      this.region.scale.set(1, 1, 1);
      const edges = this.edgeGeometry.getAttribute("position");
      const visible = this.spaceMarks ? selection.positions : selection.positions.filter(position => this.hasVisibleVoxel(position));
      const coordinates = new Float32Array(visible.length * edges.count * 3);
      let index = 0;
      for (const { x, y, z } of visible) for (let vertex = 0; vertex < edges.count; vertex++) {
        coordinates[index++] = x + 0.5 + edges.getX(vertex);
        coordinates[index++] = y + 0.5 + edges.getY(vertex);
        coordinates[index++] = z + 0.5 + edges.getZ(vertex);
      }
      this.region.visible = visible.length > 0;
      this.region.geometry = new BufferGeometry().setAttribute("position", new Float32BufferAttribute(coordinates, 3));
    }
    this.renderSoon();
  }

  private direction() {
    if (this.viewFace) return new Vector3(...viewAxes[this.viewFace]);
    const elevation = Math.cos(this.pitch);
    return new Vector3(Math.sin(this.yaw) * elevation, Math.sin(this.pitch), Math.cos(this.yaw) * elevation);
  }

  private up() {
    return this.viewFace === "top" ? new Vector3(0, 0, -1) : this.viewFace === "bottom" ? new Vector3(0, 0, 1) : worldUp;
  }

  private distanceForFrame(focus?: BuildVolume) {
    const direction = this.direction();
    const right = this.up().clone().cross(direction).normalize();
    const up = direction.clone().cross(right).normalize();
    const aspect = this.width / Math.max(1, this.height) || 1;
    const { width, length } = this.size;
    const points = focus ? buildBoxCorners(focus) :
      [new Vector3(0, 0, 0), new Vector3(width, 0, 0), new Vector3(0, 0, length), new Vector3(width, 0, length)];
    const bounds = this.visibleBounds();
    if (bounds && !focus) {
      const { min, max } = bounds;
      for (const x of [min.x, max.x]) for (const z of [min.z, max.z]) points.push(new Vector3(x, max.y, z));
    }
    const padding = this.viewFace ? 0.81 : bounds ? 0.78 : 0.86;
    return Math.max(2, ...points.map((point) => {
      point.sub(this.target);
      const depth = this.viewFace ? 0 : point.dot(direction);
      return depth + Math.max(Math.abs(point.dot(right)) / aspect, Math.abs(point.dot(up))) / (this.tanFov * padding);
    }));
  }

  private updateCamera = () => {
    const pose = this.pose;
    const direction = pose ? poseDirection(pose).negate() : this.direction();
    const aspect = this.width / Math.max(1, this.height) || 1;
    const span = pose?.scale ?? this.distance * this.tanFov;
    const offset = this.viewFace ? Math.hypot(this.size.width, this.size.height, this.size.length) + this.distance : this.distance;
    if (pose) this.camera = pose.projection === "orthographic" ? this.orthographic : this.perspective;
    this.perspective.aspect = aspect;
    this.perspective.fov = pose?.fov ?? this.viewFov;
    this.perspective.zoom = pose?.perspectiveZoom ?? 1;
    this.perspective.near = pose ? 0.025 : Math.max(0.025, offset / 15000);
    const far = pose
      ? Math.hypot(pose.eye.x, pose.eye.y, pose.eye.z) + Math.hypot(this.size.width, this.size.height, this.size.length) + 1
      : offset + Math.max(this.fitDistance * 4 + this.size.height,
        Math.hypot(this.size.width, this.size.height, this.size.length) + this.target.length());
    this.perspective.far = far;
    this.orthographic.left = -span * aspect;
    this.orthographic.right = span * aspect;
    this.orthographic.top = span;
    this.orthographic.bottom = -span;
    this.orthographic.near = 0.025;
    this.orthographic.far = far;
    if (pose) {
      this.camera.position.set(pose.eye.x, pose.eye.y, pose.eye.z);
      this.camera.up.copy(Math.abs(direction.y) > 0.99999 ? new Vector3(0, 0, -Math.sign(direction.y)) : worldUp);
      this.camera.lookAt(this.camera.position.clone().sub(direction));
    } else {
      this.camera.position.copy(direction).multiplyScalar(offset).add(this.target);
      this.camera.up.copy(this.up());
      this.camera.lookAt(this.target);
    }
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
    if (this.haze) this.setHaze(this.haze);
    const target = pose ? pose.target : this.target;
    this.scenePhase?.options.siteLod?.onTarget?.([target.x,target.y,target.z]);
    this.onOrientation(direction, new Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0), new Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1));
    this.renderSoon();
  };

  syncDisplayRatio() {
    if (!this.observer || this.disposed) return;
    this.resize();
  }

  private resize = () => {
    this.resizeTo(this.webglCanvas.clientWidth, this.webglCanvas.clientHeight, Math.min(window.devicePixelRatio || 1, 2));
  };

  private resizeTo(width: number, height: number, ratio: number) {
    if (!width || !height || width === this.width && height === this.height && ratio === this.ratio) return;
    const zoom = this.distance / this.fitDistance;
    this.width = width;
    this.height = height;
    this.ratio = ratio;
    this.sceneFrame = undefined;
    this.fitDistance = this.distanceForFrame(this.focus);
    this.distance = this.fitDistance * zoom;
    this.gpu?.setPixelRatio(ratio);
    this.gpu?.setSize(width, height, false);
    this.canvasRenderer?.resize(width, height, ratio);
    this.updateCamera();
  }

  private onContextLoss = (event: Event) => {
    event.preventDefault();
    if (perf && this.gpuGeometryBufferBytes) {
      perf.mark("geometryRelease", { ...this.rendererDetail(), reason: "contextLoss", gpuReleasedGeometryBufferBytes: this.gpuGeometryBufferBytes });
    }
    this.gpuGeometryBufferBytes = 0;
    this.sceneFrame = undefined;
    const error = new Error("WebGL context unavailable after context loss");
    this.captureQueue.reject(error);
    this.rejectWaiters(error);
    this.stopResidency();
    this.canvasRenderer ??= new CanvasBuildRenderer(this.fallbackCanvas);
    this.canvasRenderer.resize(this.width, this.height, this.ratio);
    const software = !this.scenePhase?.options.siteLod?.tiles.size && this.canvasRenderer.available && (this.scenePhase?.root.blockCount ?? 0) <= 100_000;
    this.mode = software ? "canvas" : "unavailable";
    this.onMode(this.mode);
    if (software) this.rebuildAfterLoss();
  };

  private stopResidency() {
    this.epoch++;
    this.siteLodJobs?.dispose();
    this.siteLodJobs = undefined;
    this.queue?.dispose();
    this.queue = undefined;
    this.uploads.clear();
    this.installedPages.clear();
    this.installedCaps.clear();
    this.residency?.group.removeFromParent();
    this.residency?.dispose();
    this.residency = undefined;
    this.dirty.dispose();
  }

  private rebuildAfterLoss() {
    const phase = this.scenePhase;
    if (!phase) return;
    this.cancelSectionCap(phase);
    this.sceneTiles.clear();
    this.scenePhase = undefined;
    this.setSceneQuery(phase.root, phase.token, { ...phase.options, filter: phase.filter, refit: false });
  }

  private onContextRestore = () => {
    if (!this.gpu) return;
    this.textures.setMaxLogicalSize(Math.min(this.gpu.capabilities.maxTextureSize, 8192));
    this.textures.markLogicalNeedsUpdate();
    this.drawnAtlasVersion = undefined;
    this.sceneFrame = undefined;
    this.sceneNeedsDraw = true;
    this.shadowTexture.needsUpdate = true;
    this.mode = "webgl";
    this.startResidency(this.gpu);
    this.onMode(this.mode);
    this.rebuildAfterLoss();
    this.renderSoon();
  };

  private get wantsDisplayFrame() {
    return !this.disposed && (this.observer !== undefined || this.readyWaiters.size > 0 || !this.captureQueue.waiting);
  }

  private renderSoon() {
    this.sceneNeedsDraw = true;
    this.captureQueue.schedule();
    if (this.frame || !this.wantsDisplayFrame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.renderNow();
    });
  }

  private cancelUnneededDisplayFrame() {
    if (!this.wantsDisplayFrame) this.cancelDisplayFrame();
  }

  private cancelDisplayFrame() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  private get canDraw() {
    return !this.disposed && this.width > 0 && this.height > 0 && this.mode !== "unavailable";
  }

  private proxyCaptureError() {
    if (this.scenePhase?.options.siteLod?.tiles.size || this.installedLod?.size) {
      return new Error("代理页不能用于审批或截图，请切换到精确范围。");
    }
  }

  private advanceCapture() {
    const phase = this.scenePhase;
    if (!phase || !this.canDraw) return;
    this.advanceSectionCap(phase);
    if (!this.captureQueue.waiting) return;
    const proxyError = this.proxyCaptureError();
    if (proxyError) {
      this.captureQueue.reject(proxyError);
      return;
    }
    if (phase.capSession) {
      this.captureQueue.schedule();
      return;
    }
    // The final draw submits pending WebGL uploads. All other stages can wait on their producers.
    if (!this.advanceMeshes(phase)) return;
    const candidate = { ...phase.token, ready: this.sceneReadiness(phase) };
    if (!isPresentedReady(phase.token, candidate, captureRequirements)) return;
    const release = this.residency?.pin(Array.from(this.sceneMeshResults(phase), result => result.job));
    try {
      this.readFrame(this.drawFrame(false), canvas => {
        const token = this.presentedToken;
        if (!token || !isPresentedReady(phase.token, token, captureRequirements)) {
          throw new Error("The final capture frame is incomplete");
        }
        this.captureQueue.deliver({ canvas, token });
      });
    } finally {
      release?.();
      if (this.observer) this.renderSoon();
    }
  }

  renderNow(overlays = true) {
    const proxyError = !overlays && this.proxyCaptureError();
    if (proxyError) throw proxyError;
    this.cancelDisplayFrame();
    if (!this.canDraw) return null;
    try {
      const phase = this.scenePhase;
      if (phase) this.advanceSectionCap(phase);
      if (phase && !this.advanceMeshes(phase)) {
        if (phase.capSession) this.renderSoon();
        return null;
      }
      const canvas = this.drawFrame(overlays);
      if (phase?.capSession) this.renderSoon();
      return overlays || this.isReadableFrame(canvas) ? canvas : null;
    } catch (reason) {
      if (this.retrySiteLod(reason)) return null;
      this.failMesh(reason);
      throw reason;
    }
  }

  private drawFrame(overlays: boolean) {
    const phase = this.scenePhase;
    if (phase) {
      const layout = this.textures.atlasLayout;
      const atlasVersion = layout.atlasVersion;
      if (this.mode === "webgl" && this.gpu &&
          Math.max(layout.textureWidth, layout.textureHeight) > this.gpu.capabilities.maxTextureSize) throw new Error("图集超出显卡纹理尺寸限制。");
      if (phase.token.atlasVersion !== atlasVersion) {
        phase.token = { ...phase.token, atlasVersion };
      }
      if (this.drawnAtlasVersion !== atlasVersion) {
        this.drawnAtlasVersion = atlasVersion;
        this.canvasRenderer?.resetAtlases();
        setAtlasTextures(this.atlasUniforms, this.textures);
      }
    }
    if (overlays && phase?.filter.display.showPreview !== false) this.workflowOverlay?.draw(this.camera, this.width, this.height);
    const lines = [this.selection, this.region, this.hover];
    const gpu = this.gpu;
    if (this.mode === "webgl" && gpu) {
      const visibility = lines.map(line => line.visible);
      if (!overlays) lines.forEach(line => { line.visible = false; });
      const previousFrame = perf ? gpu.info.render.frame : undefined;
      try { gpu.render(this.scene, this.camera); }
      finally { lines.forEach((line, i) => { line.visible = visibility[i]; }); }
      if (this.contextLost) return null;
      const measurement = perf && gpu.info.render.frame !== previousFrame ? perf : undefined;
      if (phase) this.publishSceneFrame(phase);
      if (measurement) this.recordRender("webgl", gpu.info.render.calls, overlays);
      return this.webglCanvas;
    }
    if (!phase) return null;
    const measurement = perf ? { drawCalls: 0 } : undefined;
    const source = { capture: !overlays, size: phase.size, meshes: this.sceneMeshResults(phase), layout: this.textures.atlasLayout, bounds: phase.filter.clipBounds };
    this.canvasRenderer!.draw(this.camera, source, this.textures.atlasCanvas,
      this.shadow.visible ? this.shadowTexture.image : null, overlays ? lines : [], this.grid, this.getLightingColors(),
      this.scene.fog instanceof Fog ? this.scene.fog : null, this.ground.visible, this.palette?.shade ?? shadeColor, measurement);
    this.publishSceneFrame(phase);
    if (measurement) this.recordRender("canvas", measurement.drawCalls, overlays);
    return this.fallbackCanvas;
  }

  private *sceneMeshResults(phase: ScenePhase) {
    for (const page of phase.pages.values()) yield page.result;
    if (phase.cap) yield phase.cap;
    yield* phase.capPages?.values() ?? [];
  }

  private sceneMetrics(phase: ScenePhase) {
    const metrics = { vertices: 0, cpuGeometryBufferBytes: 0, cpuGeometryPositionBytes: 0, cpuGeometryColorBytes: 0,
      cpuGeometryUvBytes: 0, cpuGeometryIndexBytes: 0, cpuGeometryTileIdBytes: 0, cpuGeometryOwnerBytes: 0 };
    for (const result of this.sceneMeshResults(phase)) {
      metrics.vertices += result.quadCount * 4;
      for (const batch of result.batches) {
        const n = batch.quadCount * 4;
        metrics.cpuGeometryBufferBytes += batch.byteLength;
        metrics.cpuGeometryPositionBytes += n * (batch.layout === "P16" ? 6 : 12);
        metrics.cpuGeometryColorBytes += n * (batch.layout === "P16" ? 2 : 6);
        metrics.cpuGeometryUvBytes += n * (batch.layout === "P16" ? 4 : 8);
        metrics.cpuGeometryIndexBytes += batch.indices.byteLength;
        metrics.cpuGeometryTileIdBytes += n * (batch.layout === "P16" ? 2 : 4);
        metrics.cpuGeometryOwnerBytes += n * 2;
      }
    }
    if (this.residency) metrics.cpuGeometryBufferBytes = this.residency.cpuBytes;
    return metrics;
  }

  private rendererDetail() {
    return { rendererId: this.measuredRendererId, renderer: this.mode, renderTarget: this.observer ? "viewport" : "capture" } as const;
  }

  private recordRender(renderer: "webgl" | "canvas", drawCalls: number, overlays: boolean) {
    if (!perf) return;
    perf.count(renderer === "webgl" ? "webglFrames" : "canvasFrames");
    perf.count(renderer === "webgl" ? "webglDrawCalls" : "canvasDrawCalls", drawCalls);

    const phase = this.scenePhase;
    const frame = this.presentedToken;
    if (!phase || !frame) return;
    const previous = this.measuredSceneFrame;
    if (!previous || !isPresentedReady(frame, previous) || !isPresentedReady(previous, frame)) {
      const readyChanged = !previous || filterKey(phase.filter) !== previous.filterKey ||
        frame.atlasVersion !== previous.atlasVersion || frame.materialVersion !== previous.materialVersion ||
        frame.projectId !== previous.projectId || frame.confirmedGeneration !== previous.confirmedGeneration ||
        frame.confirmedRevision !== previous.confirmedRevision || frame.draftRevision !== previous.draftRevision ||
        frame.blockRevision !== previous.blockRevision || frame.shadowVersion !== previous.shadowVersion ||
        Object.keys(frame.ready).some(stage => frame.ready[stage as keyof typeof frame.ready] !== previous.ready[stage as keyof typeof frame.ready]);
      if (readyChanged) perf.mark("scenePresented", { ...phase.token, ...this.rendererDetail(),
        geometryReady: frame.ready.geometry, clipReady: frame.ready.clip, materialReady: frame.ready.material, shadowReady: frame.ready.shadow });
      this.measuredSceneFrame = frame;
    }
    const token = perf.token(phase.handle);
    const prior = this.measuredGeometryToken;
    if (!token || !overlays || !this.isPresenting?.() || !frame.ready.geometry || !frame.ready.clip || !frame.ready.material ||
        sameMeasuredScene(prior, token)) return;
    this.measuredGeometryToken = token;
    const metrics = this.sceneMetrics(phase);
    perf.mark("geometryFrame", { ...token, ...this.rendererDetail(), atlasBytes: this.textures.logicalTextureBytes,
      shadowBytes: this.shadow.visible ? this.shadowSource.width * this.shadowSource.height * 4 : 0, drawnAt: performance.now(), drawCalls,
      vertices: metrics.vertices, cpuGeometryBufferBytes: metrics.cpuGeometryBufferBytes,
      ...(renderer === "webgl" ? { gpuGeometryBufferBytes: this.gpuGeometryBufferBytes } : {}),
      templatesReady: true, templateCount: phase.options.templateCount ?? 0, templateDataVersion: phase.options.templateDataVersion });
  }

  visibleBounds(): BuildVolume | undefined {
    const phase = this.scenePhase;
    if (phase) {
      const min = new Vector3(Infinity, Infinity, Infinity);
      const max = new Vector3(-Infinity, -Infinity, -Infinity);
      for (const { origin, uCellScale } of phase.options.siteLod?.tiles.values() ?? []) {
        const p = new Vector3(...origin);
        min.min(p);
        max.max(p.addScalar(16*uCellScale));
      }
      // Detached camera fitting can ask for the bounds immediately after submission.
      // Read only the fixed root, without building a second mesh or allocating tiles.
      if (!this.observer && this.queue && phase.pending.size && !this.initialFitPending) {
        const mask = { ...phase.filter, clipBounds: null };
        phase.root.forEachBlock(block => {
          if (!isBlockVisibleInFilter(block, mask)) return;
          for (const box of phase.resolver.resolve(block)?.boxes ?? []) {
            min.x = Math.min(min.x, block.x + box.min[0]);
            min.y = Math.min(min.y, block.y + box.min[1]);
            min.z = Math.min(min.z, block.z + box.min[2]);
            max.x = Math.max(max.x, block.x + box.max[0]);
            max.y = Math.max(max.y, block.y + box.max[1]);
            max.z = Math.max(max.z, block.z + box.max[2]);
          }
        });
      } else for (const { result: { bounds } } of phase.pages.values()) {
        if (!bounds) continue;
        const a = bounds.min, b = bounds.max;
        min.set(Math.min(min.x, a.x), Math.min(min.y, a.y), Math.min(min.z, a.z));
        max.set(Math.max(max.x, b.x), Math.max(max.y, b.y), Math.max(max.z, b.z));
      }
      if (min.x !== Infinity) return { min: { x: min.x, y: min.y, z: min.z }, max: { x: max.x, y: max.y, z: max.z } };
    }
  }

  texturesReady() { return this.textures.logicalReady(); }

  private isReadableFrame(canvas: HTMLCanvasElement | null): canvas is HTMLCanvasElement {
    return canvas !== null && (canvas !== this.webglCanvas || !this.contextLost);
  }

  private readFrame<T>(canvas: HTMLCanvasElement | null, read: (source: HTMLCanvasElement) => T,
    message = "The renderer has no readable capture frame"): T {
    if (!this.isReadableFrame(canvas)) throw new Error(message);
    return read(canvas);
  }

  async snapshot() {
    if (this.mode === "webgl" && this.contextLost) throw new Error("当前视图无法生成快照。");
    if (this.scenePhase) return this.captureReadback(canvas => encodeCanvasPng(canvas));
    return this.readFrame(this.renderNow(false), encodeCanvasPng, "当前视图无法生成快照。");
  }

  /** Capture untextured layout geometry through the same camera as voxel review. */
  async snapshotModel(model: Object3D) {
    return this.renderModel(model, encodeCanvasPng);
  }

  /** Read a black-background layout mask at the exact raster size of the model capture. */
  readModelMask(model: Object3D): ImageData {
    return this.renderModel(model, canvas => {
      const scratch = document.createElement("canvas");
      scratch.width = canvas.width;
      scratch.height = canvas.height;
      const context = scratch.getContext("2d");
      if (!context) throw new Error("无法读取低模像素。");
      context.drawImage(canvas, 0, 0);
      return context.getImageData(0, 0, canvas.width, canvas.height);
    }, new Color(0));
  }

  private renderModel<T>(model: Object3D, capture: (canvas: HTMLCanvasElement) => T, background = this.scene.background): T {
    const proxyError = this.proxyCaptureError();
    if (proxyError) throw proxyError;
    if (this.disposed || this.mode !== "webgl" || !this.gpu || this.contextLost) throw new Error("低模预览需要 WebGL。");
    const scene = new Scene();
    scene.background = background;
    // A caller may supply a model already mounted in another scene.
    if (model.parent) {
      model.updateWorldMatrix(true, false);
      const copy = model.clone();
      copy.matrixAutoUpdate = false;
      copy.matrix.copy(model.matrixWorld);
      scene.add(copy);
    } else scene.add(model);
    const { far } = this.camera;
    try {
      const bounds = new Box3().setFromObject(scene).getBoundingSphere(new Sphere());
      if (bounds.radius >= 0) {
        this.camera.far = Math.max(far, this.camera.position.distanceTo(bounds.center) + bounds.radius + 1);
        this.camera.updateProjectionMatrix();
      }
      this.gpu.render(scene, this.camera);
      if (this.contextLost) throw new Error("低模预览的 WebGL 上下文已丢失。");
      return capture(this.webglCanvas);
    } finally {
      scene.clear();
      this.camera.far = far;
      this.camera.updateProjectionMatrix();
      this.renderSoon();
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.captureQueue.dispose();
    if (perf && this.scenePhase) {
      perf.mark("geometryRelease", { ...this.rendererDetail(), reason: "dispose",
        cpuReleasedGeometryBufferBytes: this.sceneMetrics(this.scenePhase).cpuGeometryBufferBytes,
        gpuReleasedGeometryBufferBytes: this.gpuGeometryBufferBytes });
    }
    this.clearScenePhase();
    this.observer?.disconnect();
    if (this.observer) window.removeEventListener("resize", this.resize);
    this.cancelDisplayFrame();
    this.webglCanvas.removeEventListener("webglcontextlost", this.onContextLoss);
    this.webglCanvas.removeEventListener("webglcontextrestored", this.onContextRestore);
    this.textures.dispose();
    this.shadowTexture.dispose();
    this.grid.geometry.dispose();
    this.grid.material.dispose();
    for (const plane of [this.ground, this.shadow]) {
      plane.geometry.dispose();
      plane.material.dispose();
    }
    this.edgeGeometry.dispose();
    if (this.region.geometry !== this.edgeGeometry) this.region.geometry.dispose();
    this.selection.material.dispose();
    this.hover.material.dispose();
    this.gpu?.dispose();
    if (!this.observer) this.gpu?.forceContextLoss();
  }
}

export function encodeCanvasPng(canvas: HTMLCanvasElement, errorMessage = "无法生成 PNG 快照。") {
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob);
    else reject(new Error(errorMessage));
  }, "image/png"));
}

export async function withCaptureRenderer<T>(size: { width: number; height: number }, signal: AbortSignal | undefined,
  capture: (renderer: BuildRenderer) => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const canvas = document.createElement("canvas");
  const fallback = document.createElement("canvas");
  let renderer: BuildRenderer | undefined;
  try {
    renderer = new BuildRenderer(canvas, fallback, () => {}, () => {}, size);
    return await capture(renderer);
  } finally {
    renderer?.dispose();
    canvas.width = canvas.height = fallback.width = fallback.height = 0;
  }
}

function selectionGeometry() {
  const cube = new BoxGeometry(1.011, 1.011, 1.011);
  const edges = new EdgesGeometry(cube);
  cube.dispose();
  return edges;
}
