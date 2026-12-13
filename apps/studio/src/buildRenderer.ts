import {
  Box2, Box3, BoxGeometry, BufferGeometry, CanvasTexture, Color, EdgesGeometry, Float32BufferAttribute, Fog, Frustum, LinearFilter, LineBasicMaterial, LineSegments,
  Matrix4, Mesh, MeshBasicMaterial, OrthographicCamera, PerspectiveCamera, PlaneGeometry, Raycaster, Scene, Sphere,
  Vector2, Vector3, WebGLRenderer, type Object3D,
} from "three";
import type { RenderItem } from "three/src/renderers/webgl/WebGLRenderLists.js";
import {
  clipBoundsFromBox, clipKey, filterKey, filterVersion, isBlockVisibleInFilter, isMeshResultCurrent, isOwnerInsideClip, isPresentedReady,
  normalizeFilterSpec, SCENE_PAGE_SIZE, scenePageCoords, scenePageCoordsFromKey, scenePageKey,
  type AtlasLayout, type ClipBounds, type FilterSpec, type MeshBucketBuffers, type MeshResult,
  type PresentationRequirements, type PresentedToken, type RenderStateToken, type ScenePageKey,
  type ScenePatchEffects, type SceneQueryHandle,
} from "../../../packages/core/src/renderProtocol.ts";
import { atlasBufferGeometry, createAtlasMaterial, createAtlasUniforms, createTransparentQuadSort, setAtlasTextures, setOwnerClip } from "./buildAtlasShader.ts";
import { ChunkMeshBuilder, ChunkMeshStore, type ChunkMeshOptions, type ChunkMeshResult, type ChunkMeshUpdate } from "./chunkMeshBuilder.ts";
import {
  buildSectionCapMesh, intersectSectionBounds, isEmptySectionBounds, matchesSectionState, SectionCapBuildSession,
  type SectionCapMeshResult, type SectionVoxelResolver,
} from "./sectionCapMesh.ts";
import { createSectionVoxelAdapter, sceneCollides, selectSceneSurface } from "./sectionVoxelAdapter.ts";
import { createSectionSnapshotQuery, pickPresentedScene, type SectionRay, type SectionSceneLookup } from "./sectionPicking.ts";
import { boxCorners, boxSpan, cellFaceBounds, mapPosition } from "../../../packages/core/src/workflowGeometry.ts";
import { selectVoxelSphere, type BuildHit } from "./buildGeometry";
import { isVoxelAir, type VoxelShape } from "./buildVoxelFaces.ts";
import { boxFromClip, captureRequirements, renderStateToken, wholeBuild, type BuildPosition, type BuildSelection,
  type BuildVolume, type CameraPose } from "@voxel/workflow-kernel/buildInspection";
import { poseDirection } from "./buildNavigation";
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
const groundLevel = -0.025;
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
  readonly templatesReady?: boolean;
  readonly materialReady?: boolean;
  readonly templateCount?: number;
  readonly templateDataVersion?: number;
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

type InstalledMesh = {
  mesh: Mesh<BufferGeometry, MeshBasicMaterial>;
  kind: MeshResult["kind"];
  bytes: number;
  remaining: number;
};

type ScenePhase = {
  handle: SceneQueryHandle;
  token: RenderStateToken;
  options: BuildSceneOptions;
  filter: FilterSpec;
  size: Size;
  bounds: ClipBounds;
  store: ChunkMeshStore;
  resolver: SectionVoxelResolver<VoxelShape>;
  pages: Map<ScenePageKey, { result: ChunkMeshResult; meshes: InstalledMesh[] }>;
  queries: Map<ScenePageKey, SectionSceneLookup>;
  overhangs: Map<ScenePageKey, ChunkMeshResult["overhangs"]>;
  overhangList?: readonly BuildPosition[];
  cap?: SectionCapMeshResult;
  capMeshes: InstalledMesh[];
  capSession?: SectionCapBuildSession<VoxelShape>;
  capJobId?: string;
  capReady: boolean;
};

type SceneFrame = {
  token: PresentedToken;
  filter: FilterSpec;
  lookup: SectionSceneLookup;
  pageOverrides: Map<ScenePageKey, SectionSceneLookup | undefined>;
  source: ScenePhase["queries"];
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
    this.canvasRenderer.resetAtlases();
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
  private readonly canvasRenderer: CanvasBuildRenderer;
  private readonly measuredRendererId = perf ? ++nextMeasuredRendererId : 0;
  private gpuGeometryBufferBytes = 0;
  private measuredGeometryToken?: PerfSceneToken;
  private readonly atlasUniforms = createAtlasUniforms();
  private readonly atlasMaterials = [createAtlasMaterial(this.atlasUniforms, false), createAtlasMaterial(this.atlasUniforms, true)] as const;
  private transparentMeshes = 0;
  private readonly transparentQuadSorts = new Map<Mesh, { sort: ReturnType<typeof createTransparentQuadSort>; ownerPage?: ReturnType<typeof scenePageCoordsFromKey> }>();
  private readonly transparentView = new Vector3();
  private readonly transparentCenter = new Vector3();
  private readonly transparentFrustum = new Frustum();
  private readonly transparentProjScreen = new Matrix4();
  private readonly pendingGpuMeshes = new Set<InstalledMesh>();
  private readonly sceneTiles = new Map<number, number>();
  private scenePhase?: ScenePhase;
  private measuredSceneFrame?: PresentedToken;
  private shadowSourceVersion = 0;
  private sceneNeedsDraw = false;
  private drawnAtlasVersion?: number;
  private sceneFrame?: SceneFrame;
  private readonly readyWaiters = new Set<ReadyWaiter>();
  private readonly captureQueue = new RendererCaptureQueue<{ canvas: HTMLCanvasElement; token: PresentedToken }>(
    () => this.advanceCapture(),
  );
  private sectionJob = 0;
  private readonly groundShadowCache = new GroundShadowCache();
  private cachedShadowCanvasVersion?: number;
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
    this.canvasRenderer = new CanvasBuildRenderer(fallbackCanvas);
    this.mode = this.gpu ? "webgl" : this.canvasRenderer.available ? "canvas" : "unavailable";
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

  get presentedToken(): PresentedToken | undefined { return this.sceneFrame?.token; }
  get atlasVersion(): number { return this.textures.atlasVersion; }
  getShadowCacheMetrics() { return this.groundShadowCache.metrics; }

  awaitReady(requirements?: PresentationRequirements, signal?: AbortSignal): Promise<PresentedToken> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.disposed) return Promise.reject(new Error("The renderer is disposed"));
    if (this.mode === "unavailable") return Promise.reject(new Error("The renderer is unavailable"));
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
    const pending = this.captureQueue.request(({ canvas, token }) => this.readFrame(canvas, source => read(source, token)), signal);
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
    const previous = this.scenePhase;
    const started = perf ? performance.now() : 0;
    const previousBytes = perf && previous ? this.sceneMetrics(previous).cpuGeometryBufferBytes : 0;
    const previousGpuBytes = this.gpuGeometryBufferBytes;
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
      previous.options.mayHaveTemplate !== options.mayHaveTemplate;
    const cold = !effects || replaceStore || !sameBaseMasks(previous.filter, filter);
    const templateDirtyPages = !cold && dirtyTemplates?.length ? dirtyTemplates : undefined;
    if (replaceAtlas) {
      this.textures.resetLogical();
      this.drawnAtlasVersion = undefined;
      token.atlasVersion = this.textures.atlasVersion;
    }
    if (replaceStore || !effects || templateDirtyPages) this.shadowSourceVersion++;
    const resources: ChunkMeshOptions = { previews: options.previews, resolveTemplate: options.resolveTemplate,
      mayHaveTemplate: options.mayHaveTemplate, resolveTileId: spec => this.textures.resolveLogicalTile(spec) };
    const store = replaceStore || cold && lookupChanged ? new ChunkMeshStore(new ChunkMeshBuilder(resources)) : previous.store;
    const builder = !cold && lookupChanged ? new ChunkMeshBuilder(resources) : undefined;
    const resolver = replaceStore || lookupChanged ? createSectionVoxelAdapter(resources) : previous.resolver;
    const size = options.size ?? (cold ? sizeFromPages(handle.pageKeys()) : { ...previous.size });
    if (!options.size && !cold) for (const { position, after } of effects.cells) {
      if (!after) continue;
      size.width = Math.max(size.width, position.x + 1);
      size.height = Math.max(size.height, position.y + 1);
      size.length = Math.max(size.length, position.z + 1);
    }
    const bounds = options.sceneBounds ?? clipBoundsFromBox(wholeBuild(size));
    const update = cold ? store.coldLoad(handle, token, filter)
      : effects === noPageChanges && !templateDirtyPages && !builder ? { visitedPages: [], rebuiltPages: [], removedPages: [] }
      : store.applyPatch(handle, templateDirtyPages ? { ...effects, dirtyPages: [...effects.dirtyPages, ...templateDirtyPages] } : effects, token, builder);
    token.atlasVersion = this.textures.atlasVersion;
    store.updateView(token);

    const canContinueCapSession = previous?.capSession && !previous.capSession.cancelled && previous.handle === handle &&
      isMeshResultCurrent(token, { kind: "section-cap", token: previous.token });
    const keepCap = previous && !cold && !templateDirtyPages &&
      (previous.capReady ? !effects.cells.length && previous.token.clipKey === token.clipKey : canContinueCapSession) &&
      sectionAxes.every(([min, max]) => previous.bounds[min] === bounds[min] && previous.bounds[max] === bounds[max]) &&
      previous.options.templatesReady === options.templatesReady;
    if (previous && !keepCap) {
      this.cancelSectionCap(previous);
      this.removeSceneMeshes(previous.capMeshes);
      if (previous.cap) this.useSceneTiles(previous.cap, -1);
    }
    const phase: ScenePhase = { handle, token, options, filter, size, bounds, store, resolver,
      pages: previous?.pages ?? new Map(), queries: cold ? new Map() : previous.queries,
      overhangs: previous?.overhangs ?? new Map(), overhangList: previous?.overhangList, capMeshes: [], capReady: false };
    // A replacement store reports removals relative to itself. Dispose pages left by the previous source as well.
    if (cold) for (const key of phase.pages.keys()) if (!store.get(key)) this.removeScenePage(phase, key);
    this.scenePhase = phase;
    this.sceneNeedsDraw = true;
    this.installScenePages(phase, update);
    const queryKeys = cold ? update.rebuiltPages : new Set(effects.cells.map(({ position }) => scenePageKey(scenePageCoords(position.x, position.y, position.z))));
    for (const key of queryKeys) {
      const frame = this.sceneFrame;
      if (frame?.source === phase.queries && !frame.pageOverrides.has(key)) frame.pageOverrides.set(key, phase.queries.get(key));
      const { px, py, pz } = scenePageCoordsFromKey(key);
      const page = handle.pageAt(px, py, pz)?.exportSnapshot();
      if (page) phase.queries.set(key, createSectionSnapshotQuery({ token: handle.token, blockCount: page.nonEmptyCount, pages: [page] }));
      else phase.queries.delete(key);
    }

    if (this.size.width !== size.width || this.size.length !== size.length || !previous) this.setGroundGeometry(size);
    this.size = size;
    this.section = boxFromClip(filter.clipBounds);
    setOwnerClip(this.atlasUniforms, filter.clipBounds);
    this.ground.visible = filter.display.showGround;
    this.grid.visible = filter.display.showGrid;
    this.setSelected(this.selected);
    this.setRegion(this.selectedRegion);
    if (!filter.display.showSelection) this.hover.visible = false;

    // Preserve in-flight and installed caps through atlas and shadow version changes.
    if (keepCap) {
      phase.cap = previous.cap;
      phase.capMeshes = previous.capMeshes;
      phase.capReady = previous.capReady;
      phase.capSession = previous.capSession;
      phase.capJobId = previous.capJobId;
    } else this.scheduleSectionCap(phase);
    if (perf && (cold || update.rebuiltPages.length || update.removedPages.length)) {
      const metrics = this.sceneMetrics(phase);
      const vertices = update.rebuiltPages.reduce((count, key) => {
        const page = phase.pages.get(key)!.result;
        return count + page.opaque.positions.length / 3 + page.transparent.positions.length / 3;
      }, 0);
      perf.count("geometryBuild");
      perf.count("geometryVertices", vertices);
      perf.mark("geometryBuild", { ...perf.token(handle), ...this.rendererDetail(), ...metrics, vertices, durationMs: performance.now() - started,
        templateCount: options.templateCount ?? 0, cpuPreviousGeometryBufferBytes: previousBytes,
        cpuGeometryExchangeBufferBytes: previousBytes + metrics.cpuGeometryBufferBytes,
        gpuReleasedGeometryBufferBytes: previousGpuBytes - this.gpuGeometryBufferBytes });
    }
    this.requestSceneShadow();
    if (input.refit) this.fit();
    else this.renderSoon();
    return update;
  }

  private removeSceneMeshes(meshes: InstalledMesh[]) {
    for (const entry of meshes) {
      if (entry.mesh.material.transparent) {
        this.untrackTransparentMesh(entry.mesh);
      }
      this.scene.remove(entry.mesh);
      entry.mesh.geometry.dispose();
      this.pendingGpuMeshes.delete(entry);
      this.gpuGeometryBufferBytes -= entry.bytes - entry.remaining;
    }
  }

  private removeScenePage(phase: ScenePhase, key: ScenePageKey) {
    const page = phase.pages.get(key);
    if (!page) return;
    this.useSceneTiles(page.result, -1);
    this.removeSceneMeshes(page.meshes);
    phase.pages.delete(key);
    if (phase.overhangs.delete(key)) phase.overhangList = undefined;
  }

  private installScenePages(phase: ScenePhase, update: ChunkMeshUpdate) {
    for (const key of update.removedPages) this.removeScenePage(phase, key);
    for (const key of update.rebuiltPages) {
      this.removeScenePage(phase, key);
      const result = phase.store.get(key)!;
      phase.pages.set(key, { result, meshes: this.installSceneMeshes(result) });
      this.useSceneTiles(result, 1);
      if (result.overhangs.length) {
        phase.overhangs.set(key, result.overhangs);
        phase.overhangList = undefined;
      }
      perf?.count("chunkMeshBuild", 1, { ...this.rendererDetail(), chunkKey: key, jobId: result.jobId,
        ...result.token, durationMs: result.buildMs, cpuGeometryBufferBytes: result.byteLength });
    }
  }

  private useSceneTiles(result: MeshResult, amount: number) {
    const ids = new Set<number>();
    for (const bucket of [result.opaque, result.transparent]) {
      for (let at = 0; at < bucket.tileIds.length; at += 4) ids.add(bucket.tileIds[at]);
    }
    for (const id of ids) {
      const count = (this.sceneTiles.get(id) ?? 0) + amount;
      if (count) this.sceneTiles.set(id, count);
      else this.sceneTiles.delete(id);
    }
  }

  private installSceneMeshes(result: MeshResult): InstalledMesh[] {
    if (!this.gpu || !result.bounds) return [];
    const meshes: InstalledMesh[] = [];
    for (const [index, bucket] of [result.opaque, result.transparent].entries()) {
      if (!bucket.indices.length) continue;
      const sortQuads = index === 1 && bucket.indices.length > 6;
      const bytes = bucket.byteLength ?? bucket.positions.byteLength + bucket.colors.byteLength + bucket.uvs.byteLength +
        bucket.tileIds.byteLength + bucket.ownerCoords.byteLength + bucket.indices.byteLength;
      const geometry = atlasBufferGeometry(bucket, result.bounds, uploaded => {
        if (!entry.remaining) return; // A sorted index update reuses its existing buffer.
        this.gpuGeometryBufferBytes += uploaded;
        entry.remaining -= uploaded;
        if (!entry.remaining) {
          this.pendingGpuMeshes.delete(entry);
          entry.mesh.frustumCulled = true;
          perf?.mark(result.kind === "chunk-base" ? "chunkMeshUpload" : "sectionCapUpload",
            { ...this.rendererDetail(), chunkKey: result.chunkKey, jobId: result.jobId, gpuGeometryUploadedBytes: bytes });
        }
      }, sortQuads);
      const mesh = new Mesh(geometry, this.atlasMaterials[index]);
      // Upload once even if the page is offscreen so the presentation barrier can settle.
      mesh.frustumCulled = false;
      const entry: InstalledMesh = { mesh, kind: result.kind, bytes, remaining: bytes };
      this.pendingGpuMeshes.add(entry);
      if (mesh.material.transparent) {
        if (sortQuads) {
          const ownerPage = result.kind === "chunk-base" ? scenePageCoordsFromKey(result.chunkKey) : undefined;
          this.transparentQuadSorts.set(mesh, { sort: createTransparentQuadSort(bucket.positions, bucket.indices, geometry.getIndex()!),
            ownerPage });
        }
        this.trackTransparentMesh();
      }
      this.scene.add(mesh);
      meshes.push(entry);
    }
    return meshes;
  }

  private transparentDistance(item: RenderItem) {
    const center = item.geometry?.boundingSphere?.center;
    if (center) this.transparentCenter.copy(center).applyMatrix4(item.object.matrixWorld);
    else this.transparentCenter.setFromMatrixPosition(item.object.matrixWorld);
    return this.transparentCenter.sub(this.camera.position).dot(this.transparentView);
  }

  private sortTransparentMeshes = (a: RenderItem, b: RenderItem) =>
    a.groupOrder - b.groupOrder || a.renderOrder - b.renderOrder ||
    this.transparentDistance(b) - this.transparentDistance(a) || a.id - b.id;

  private trackTransparentMesh() {
    if (++this.transparentMeshes === 2) this.gpu?.setTransparentSort(this.sortTransparentMeshes);
  }

  private untrackTransparentMesh(mesh: Mesh) {
    this.transparentQuadSorts.delete(mesh);
    if (--this.transparentMeshes === 1) this.gpu?.setTransparentSort(null);
  }

  private scheduleSectionCap(phase: ScenePhase) {
    const { handle, filter, token, resolver, bounds } = phase;
    const clip = filter.clipBounds;
    const containsScene = clip && sectionAxes.every(([min, max]) => clip[min] <= bounds[min] && clip[max] >= bounds[max]);
    if (!clip || containsScene || !handle.blockCount || phase.options.templatesReady === false) {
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
    phase.cap = result;
    phase.capMeshes = this.installSceneMeshes(result);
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
    if (!phase) return;
    this.sceneNeedsDraw = true;
    const visible = phase.filter.display.showGround && phase.filter.display.showShadow;
    this.sceneShadowReady = !visible && !this.clipDragging;
    this.shadow.visible = false;
    if (!visible && controller !== this.defaultShadowController) return;
    const request: BuildShadowRequest = {
      handle: phase.handle, filter: phase.filter, token: phase.token, size: phase.size, dragging: this.clipDragging,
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
    const cache = this.groundShadowCache;
    const previousVersion = cache.shadowVersion;
    const { token, filter } = request;
    // Strip UI-only display toggles (showGrid/showSelection/showPreview) so toggling them reuses the cached ground shadow.
    const shadowFilterKey = JSON.stringify([filter.include, filter.exclude]);
    const input = { ...request, filterKey: shadowFilterKey, filterVersion: 0,
      clipKey: token.clipKey, materialVersion: this.shadowSourceVersion };
    if (request.dragging) cache.beginClipDrag();
    const frame = request.dragging ? cache.update(input) : cache.endClipDrag(input);
    if (!frame) return;
    const visible = filter.display.showGround && filter.display.showShadow;
    if (visible && frame.shadowVersion !== this.cachedShadowCanvasVersion && cache.drawToCanvas(this.sceneShadowCanvas)) {
      this.cachedShadowCanvasVersion = frame.shadowVersion;
    }
    const canvas = visible && this.cachedShadowCanvasVersion === frame.shadowVersion ? this.sceneShadowCanvas : undefined;
    if (perf && previousVersion !== frame.shadowVersion) {
      const { lastRecalcMs: durationMs } = cache.metrics;
      perf.count("shadowCpuMs", durationMs);
      perf.mark("shadowCpu", { ...token, ...perf.token(request.handle), ...this.rendererDetail(), shadowVersion: frame.shadowVersion, durationMs });
    }
    request.publish({ version: frame.shadowVersion, ready: cache.isStable, canvas });
  }

  private sceneReadiness(phase: ScenePhase, uploading: Iterable<InstalledMesh>): PresentedToken["ready"] {
    let geometry = phase.options.templatesReady !== false;
    let clip = phase.capReady;
    for (const mesh of uploading) {
      if (mesh.kind === "chunk-base") geometry = false;
      else clip = false;
    }
    const material = phase.options.templatesReady !== false && phase.options.materialReady !== false &&
      !Array.from(this.textures.pendingLogicalTileIds).some(id => this.sceneTiles.has(id));
    return { geometry, clip: geometry && clip, material, shadow: this.sceneShadowReady };
  }

  private publishSceneFrame(phase: ScenePhase) {
    const uploading = this.mode === "webgl" ? this.pendingGpuMeshes : [];
    const token: PresentedToken = { ...phase.token, ready: this.sceneReadiness(phase, uploading) };
    const source = phase.queries;
    const pageOverrides = new Map<ScenePageKey, SectionSceneLookup | undefined>();
    const lookup: SectionSceneLookup = { token, blockAt(x, y, z) {
      const key = scenePageKey(scenePageCoords(x, y, z));
      const page = pageOverrides.has(key) ? pageOverrides.get(key) : source.get(key);
      return page?.blockAt(x, y, z);
    } };
    this.sceneNeedsDraw = false;
    this.sceneFrame = { token, filter: phase.filter, lookup, pageOverrides, source, resolver: phase.resolver, size: phase.size,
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
      for (const key of phase.pages.keys()) this.removeScenePage(phase, key);
      this.removeSceneMeshes(phase.capMeshes);
      this.sceneTiles.clear();
      this.textures.resetLogical();
      this.drawnAtlasVersion = undefined;
    }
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
    this.grid.geometry = new BufferGeometry().setAttribute("position", new Float32BufferAttribute(lines, 3));
  }

  private get contextLost() { return this.gpu?.getContext().isContextLost(); }

  fit(face?: ViewFace, focus?: BuildVolume) {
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
    for (const material of this.atlasMaterials) material.color.set(colors.blocks);
    this.canvasRenderer.resetAtlases();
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
    const { eye, target } = this.cameraPose();
    const distance = Math.hypot(eye.x - target.x, eye.y - target.y, eye.z - target.z);
    const span = Math.max(this.size.width, this.size.height, this.size.length, distance);
    const near = Math.max(1, distance * (1 - 0.65 * amount));
    this.scene.fog = amount > 0 ? new Fog(this.getLightingColors().background, near, near + span * (3 - 2.4 * amount)) : null;
    this.canvasRenderer.resetAtlases();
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
    this.pose = pose;
    this.viewFace = undefined;
    this.setHover(null);
    this.updateCamera();
  }

  private resumeOrbit() {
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
    const block = phase.queries.get(scenePageKey(scenePageCoords(x, y, z)))?.blockAt(x, y, z);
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
      : offset + this.fitDistance * 4 + this.size.height;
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
    this.fitDistance = this.distanceForFrame();
    this.distance = this.fitDistance * zoom;
    this.gpu?.setPixelRatio(ratio);
    this.gpu?.setSize(width, height, false);
    this.canvasRenderer.resize(width, height, ratio);
    this.updateCamera();
  }

  private onContextLoss = (event: Event) => {
    event.preventDefault();
    if (perf && this.gpuGeometryBufferBytes) {
      perf.mark("geometryRelease", { ...this.rendererDetail(), reason: "contextLoss", gpuReleasedGeometryBufferBytes: this.gpuGeometryBufferBytes });
    }
    this.gpuGeometryBufferBytes = 0;
    this.sceneFrame = undefined;
    this.prepareSceneReupload();
    if (this.fallBackToCanvas()) this.renderSoon();
  };

  private fallBackToCanvas() {
    this.mode = this.canvasRenderer.available ? "canvas" : "unavailable";
    this.onMode(this.mode);
    if (this.mode === "canvas") return true;
    const error = new Error("The renderer is unavailable");
    this.rejectWaiters(error);
    this.captureQueue.reject(error);
    return false;
  }

  private prepareSceneReupload() {
    const phase = this.scenePhase;
    if (!phase) return;
    const meshes = [...Array.from(phase.pages.values(), page => page.meshes).flat(), ...phase.capMeshes];
    for (const entry of meshes) {
      entry.remaining = entry.bytes;
      entry.mesh.frustumCulled = false;
      this.pendingGpuMeshes.add(entry);
    }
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
    this.onMode(this.mode);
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

  private advanceCapture() {
    const phase = this.scenePhase;
    if (!phase || !this.canDraw) return;
    this.advanceSectionCap(phase);
    if (!this.captureQueue.waiting) return;
    if (phase.capSession) {
      this.captureQueue.schedule();
      return;
    }
    // The final draw submits pending WebGL uploads. All other stages can wait on their producers.
    const candidate = { ...phase.token, ready: this.sceneReadiness(phase, []) };
    if (!isPresentedReady(phase.token, candidate, captureRequirements)) return;
    try {
      this.readFrame(this.drawFrame(false), canvas => {
        const token = this.presentedToken;
        if (!token || !isPresentedReady(phase.token, token, captureRequirements)) {
          throw new Error("The final capture frame is incomplete");
        }
        this.captureQueue.deliver({ canvas, token });
      });
    } finally {
      if (this.observer) this.renderSoon();
    }
  }

  renderNow(overlays = true) {
    this.cancelDisplayFrame();
    if (!this.canDraw) return null;
    try {
      const phase = this.scenePhase;
      if (phase) this.advanceSectionCap(phase);
      const canvas = this.drawFrame(overlays);
      if (phase?.capSession) this.renderSoon();
      return overlays || this.isReadableFrame(canvas) ? canvas : null;
    } catch (reason) {
      this.captureQueue.reject(reason);
      throw reason;
    }
  }

  private drawFrame(overlays: boolean) {
    const phase = this.scenePhase;
    if (phase) {
      const layout = this.textures.atlasLayout;
      const atlasVersion = layout.atlasVersion;
      if (this.mode === "webgl" && this.gpu &&
          Math.max(layout.textureWidth, layout.textureHeight) > this.gpu.capabilities.maxTextureSize && !this.fallBackToCanvas()) return null;
      if (phase.token.atlasVersion !== atlasVersion) {
        phase.token = { ...phase.token, atlasVersion };
        phase.store.updateView(phase.token);
      }
      if (this.drawnAtlasVersion !== atlasVersion) {
        this.drawnAtlasVersion = atlasVersion;
        this.canvasRenderer.resetAtlases();
        setAtlasTextures(this.atlasUniforms, this.textures);
      }
    }
    if (overlays && phase?.filter.display.showPreview !== false) this.workflowOverlay?.draw(this.camera, this.width, this.height);
    const lines = [this.selection, this.region, this.hover];
    const gpu = this.gpu;
    if (this.mode === "webgl" && gpu) {
      if (this.transparentQuadSorts.size || this.transparentMeshes >= 2) {
        this.camera.getWorldDirection(this.transparentView);
      }
      if (this.transparentQuadSorts.size) {
        this.transparentProjScreen.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
        this.transparentFrustum.setFromProjectionMatrix(this.transparentProjScreen);
        const clip = boxFromClip(phase?.filter.clipBounds ?? null);
        const toPage = ({ x, y, z }: BuildPosition) => {
          const { px, py, pz } = scenePageCoords(x, y, z);
          return { x: px, y: py, z: pz };
        };
        const pageClip = clip && clipBoundsFromBox({ min: toPage(clip.min), max: toPage(clip.max) });
        for (const [mesh, { sort, ownerPage }] of this.transparentQuadSorts) {
          const box = mesh.geometry.boundingBox;
          if (box && !this.transparentFrustum.intersectsBox(box)) continue;
          if (ownerPage && !isOwnerInsideClip({ x: ownerPage.px, y: ownerPage.py, z: ownerPage.pz }, pageClip)) continue;
          sort(this.transparentView);
        }
      }
      const visibility = lines.map(line => line.visible);
      if (!overlays) lines.forEach(line => { line.visible = false; });
      const previousFrame = perf ? gpu.info.render.frame : undefined;
      const previousGpuGeometryBufferBytes = perf ? this.gpuGeometryBufferBytes : 0;
      try { gpu.render(this.scene, this.camera); }
      finally { lines.forEach((line, i) => { line.visible = visibility[i]; }); }
      if (this.contextLost) return null;
      const measurement = perf && gpu.info.render.frame !== previousFrame ? perf : undefined;
      if (measurement) {
        // Upload callbacks account for the byte lengths submitted to WebGL buffers.
        const gpuGeometryUploadedBytes = this.gpuGeometryBufferBytes - previousGpuGeometryBufferBytes;
        if (gpuGeometryUploadedBytes > 0) {
          measurement.count("gpuGeometryUploadedBytes", gpuGeometryUploadedBytes);
          measurement.mark("geometryUpload", { ...this.rendererDetail(), gpuGeometryUploadedBytes, gpuGeometryBufferBytes: this.gpuGeometryBufferBytes });
        }
      }
      if (phase) this.publishSceneFrame(phase);
      if (measurement) this.recordRender("webgl", gpu.info.render.calls, overlays);
      return this.webglCanvas;
    }
    if (!phase) return null;
    const measurement = perf ? { drawCalls: 0 } : undefined;
    const source = { size: phase.size, meshes: this.sceneMeshResults(phase), layout: this.textures.atlasLayout, bounds: phase.filter.clipBounds };
    this.canvasRenderer.draw(this.camera, source, this.textures.atlasCanvas,
      this.shadow.visible ? this.shadowTexture.image : null, overlays ? lines : [], this.grid, this.getLightingColors(),
      this.scene.fog instanceof Fog ? this.scene.fog : null, this.ground.visible, this.palette?.shade ?? shadeColor, measurement);
    this.publishSceneFrame(phase);
    if (measurement) this.recordRender("canvas", measurement.drawCalls, overlays);
    return this.fallbackCanvas;
  }

  private *sceneMeshResults(phase: ScenePhase) {
    for (const page of phase.pages.values()) yield page.result;
    if (phase.cap) yield phase.cap;
  }

  private sceneMetrics(phase: ScenePhase) {
    const metrics = { vertices: 0, cpuGeometryBufferBytes: 0, cpuGeometryPositionBytes: 0, cpuGeometryColorBytes: 0,
      cpuGeometryUvBytes: 0, cpuGeometryIndexBytes: 0, cpuGeometryTileIdBytes: 0, cpuGeometryOwnerBytes: 0 };
    for (const result of this.sceneMeshResults(phase)) {
      metrics.cpuGeometryBufferBytes += result.byteLength;
      for (const bucket of [result.opaque, result.transparent]) {
        metrics.vertices += bucket.positions.length / 3;
        metrics.cpuGeometryPositionBytes += bucket.positions.byteLength;
        metrics.cpuGeometryColorBytes += bucket.colors.byteLength;
        metrics.cpuGeometryUvBytes += bucket.uvs.byteLength;
        metrics.cpuGeometryIndexBytes += bucket.indices.byteLength;
        metrics.cpuGeometryTileIdBytes += bucket.tileIds.byteLength;
        metrics.cpuGeometryOwnerBytes += bucket.ownerCoords.byteLength;
      }
    }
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
    perf.mark("geometryFrame", { ...token, ...this.rendererDetail(), drawnAt: performance.now(), drawCalls,
      vertices: metrics.vertices, cpuGeometryBufferBytes: metrics.cpuGeometryBufferBytes,
      ...(renderer === "webgl" ? { gpuGeometryBufferBytes: this.gpuGeometryBufferBytes } : {}),
      templatesReady: true, templateCount: phase.options.templateCount ?? 0, templateDataVersion: phase.options.templateDataVersion });
  }

  visibleBounds(): BuildVolume | undefined {
    if (this.scenePhase) {
      const min = new Vector3(Infinity, Infinity, Infinity);
      const max = new Vector3(-Infinity, -Infinity, -Infinity);
      for (const { result: { bounds } } of this.scenePhase.pages.values()) {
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
    const canvas = this.renderNow(false);
    this.renderSoon();
    return this.readFrame(canvas, encodeCanvasPng, "当前视图无法生成快照。");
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
    for (const material of this.atlasMaterials) material.dispose();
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

type ScreenPoint = { x: number; y: number; depth: number };
type Project = (x: number, y: number, z: number) => ScreenPoint | null;
type CanvasTile = { tileX: number; tileY: number; spriteSize: number };
type CanvasFace = CanvasTile & { points: ScreenPoint[]; pixels: Vector2[]; shade: number; depth: number; transparent: boolean };
type CanvasRenderMetrics = { drawCalls: number };
type CanvasGeometrySource = { size: Size; meshes: Iterable<MeshResult>; layout: AtlasLayout; bounds: ClipBounds | null };

class CanvasBuildRenderer {
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly shadedTiles = new Map<string, HTMLCanvasElement>();
  private width = 0;
  private height = 0;
  private ratio = 1;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext("2d", { alpha: false });
  }

  get available() { return Boolean(this.ctx); }

  resize(width: number, height: number, ratio: number) {
    this.width = width;
    this.height = height;
    this.ratio = ratio;
    this.canvas.width = Math.round(width * ratio);
    this.canvas.height = Math.round(height * ratio);
  }

  resetAtlases() { this.shadedTiles.clear(); }

  draw(camera: PerspectiveCamera | OrthographicCamera, geometry: CanvasGeometrySource, atlas: HTMLCanvasElement, shadow: HTMLCanvasElement | null,
    lines: LineSegments[], grid: LineSegments, colors: (typeof lightingColors)[StructureLighting], fog: Fog | null, showGround: boolean,
    shadeInk: string, metrics?: CanvasRenderMetrics) {
    if (!this.ctx) return;
    const ctx = this.ctx;
    ctx.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    ctx.fillStyle = colors.background;
    ctx.fillRect(0, 0, this.width, this.height);
    if (metrics) metrics.drawCalls++;
    const projected = new Vector3();
    const fromCamera = new Vector3();
    const view = new Vector3().setFromMatrixColumn(camera.matrixWorld, 2);
    const project: Project = (x, y, z) => {
      fromCamera.set(x, y, z).sub(camera.position);
      const depth = -fromCamera.dot(view);
      if (depth <= camera.near) return null;
      projected.set(x, y, z).project(camera);
      return { x: this.width * (projected.x + 1) / 2, y: this.height * (1 - projected.y) / 2, depth };
    };
    const { width, length } = geometry.size;
    const ground = [project(0, groundLevel, 0), project(width, groundLevel, 0), project(width, groundLevel, length), project(0, groundLevel, length)];
    if (showGround && camera.position.y > groundLevel && ground.every(isPoint)) {
      polygon(ctx, ground);
      ctx.fillStyle = colors.ground;
      ctx.fill();
      if (metrics) metrics.drawCalls++;
      if (shadow) {
        const shades = [new Vector2(0, 0), new Vector2(shadow.width, 0), new Vector2(shadow.width, shadow.height), new Vector2(0, shadow.height)];
        drawProjectedQuad(ctx, shadow, ground, shades, true, metrics);
      }
    }
    this.drawEdges(grid, project, metrics);
    const faces: CanvasFace[] = [];
    const a = new Vector3();
    const b = new Vector3();
    const c = new Vector3();
    const toward = new Vector3();
    const corners = [0, 1, 2, 3];
    const normal = camera instanceof OrthographicCamera ? view : toward;
    const { bounds: clip, layout: { slots } } = geometry;
    const viewport = new Box2(new Vector2(0, 0), new Vector2(this.width, this.height));
    const faceBounds = new Box2();
    const screen = new Vector2();
    const collect = ({ positions, uvs, colors, tileIds, ownerCoords }: MeshBucketBuffers, transparent: boolean) => {
      const shadeScale = colors instanceof Uint8Array ? 1 / 255 : 1;
      for (let at = 0; at < positions.length / 3; at += 4) {
        const offset = at * 3;
        if (!isOwnerInsideClip({ x: ownerCoords[offset], y: ownerCoords[offset + 1], z: ownerCoords[offset + 2] }, clip)) continue;
        a.set(positions[offset], positions[offset + 1], positions[offset + 2]);
        b.set(positions[offset + 3], positions[offset + 4], positions[offset + 5]).sub(a);
        c.set(positions[offset + 9], positions[offset + 10], positions[offset + 11]).sub(a);
        toward.copy(camera.position).sub(a);
        if (b.cross(c).dot(normal) <= 1e-9) continue;
        const points = corners.map(corner => {
          const vertex = offset + corner * 3;
          return project(positions[vertex], positions[vertex + 1], positions[vertex + 2]);
        });
        if (!points.every(isPoint)) continue;
        faceBounds.makeEmpty();
        for (const { x, y } of points) faceBounds.expandByPoint(screen.set(x, y));
        if (!viewport.intersectsBox(faceBounds)) continue;
        const { x: tileX, y: tileY, width: spriteSize } = slots[tileIds[at]] ?? slots[0];
        const pixels = corners.map(corner => {
          const i = (at + corner) * 2;
          return new Vector2(spriteSize * Math.max(0, Math.min(1, uvs[i])), spriteSize * Math.max(0, Math.min(1, uvs[i + 1])));
        });
        faces.push({ points, pixels, tileX, tileY, spriteSize, shade: colors[offset] * shadeScale, transparent,
          depth: points.reduce((sum, point) => sum + point.depth, 0) / 4 });
      }
    };
    for (const { opaque, transparent } of geometry.meshes) {
      collect(opaque, false);
      collect(transparent, true);
    }
    faces.sort((a, b) => b.depth - a.depth || Number(a.transparent) - Number(b.transparent));
    for (const face of faces) {
      let haze = 0;
      if (fog) {
        const t = Math.min(1, Math.max(0, (face.depth - fog.near) / (fog.far - fog.near)));
        // Quantize the tint in the Canvas fallback to bound the number of cached atlases.
        haze = Math.round(4 * t * t * (3 - 2 * t)) / 4;
      }
      const shade = face.shade * colors.shade;
      const shaded = shade < 1 || haze > 0;
      const tile = shaded ? this.shadedTile(atlas, face, shade, haze, colors.background, shadeInk) : atlas;
      const { tileX, tileY } = shaded ? shadedTileOrigin : face;
      if (tile) drawProjectedQuad(ctx, tile, face.points, face.pixels, false, metrics, !face.transparent, face.spriteSize, tileX, tileY);
    }
    for (const line of lines) this.drawEdges(line, project, metrics);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  private shadedTile(atlas: HTMLCanvasElement, { tileX, tileY, spriteSize }: CanvasTile, shade: number, haze: number, fogColor: string, shadeInk: string) {
    const key = `${tileX}:${tileY}:${shade}:${haze}`;
    const cached = this.shadedTiles.get(key);
    if (cached) return cached;
    // Give Canvas a tile-local source so its nearest sampling is independent of atlas placement.
    const size = spriteSize + 2;
    const result = document.createElement("canvas");
    result.width = result.height = size;
    const ctx = result.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(atlas, tileX - 1, tileY - 1, size, size, 0, 0, size, size);
    ctx.globalCompositeOperation = "source-atop";
    if (shade < 1) {
      ctx.globalAlpha = 1 - shade ** 0.45;
      ctx.fillStyle = shadeInk;
      ctx.fillRect(0, 0, size, size);
    }
    if (haze) {
      ctx.globalAlpha = haze;
      ctx.fillStyle = fogColor;
      ctx.fillRect(0, 0, size, size);
    }
    if (this.shadedTiles.size >= 512) this.shadedTiles.delete(this.shadedTiles.keys().next().value!);
    this.shadedTiles.set(key, result);
    return result;
  }

  private drawEdges(edges: LineSegments, project: Project, metrics?: CanvasRenderMetrics) {
    if (!this.ctx || !edges.visible) return;
    const ctx = this.ctx;
    const { x, y, z } = edges.position;
    const vertices = edges.geometry.getAttribute("position");
    ctx.beginPath();
    for (let index = 0; index < vertices.count; index += 2) {
      const { x: sx, y: sy, z: sz } = edges.scale;
      const a = project(x + sx * vertices.getX(index), y + sy * vertices.getY(index), z + sz * vertices.getZ(index));
      const b = project(x + sx * vertices.getX(index + 1), y + sy * vertices.getY(index + 1), z + sz * vertices.getZ(index + 1));
      if (!a || !b) continue;
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
    }
    ctx.strokeStyle = `#${(edges.material as LineBasicMaterial).color.getHexString()}`;
    ctx.lineWidth = 1.3;
    ctx.stroke();
    if (metrics) metrics.drawCalls++;
  }
}

function isPoint(point: ScreenPoint | null): point is ScreenPoint { return point !== null; }
const shadedTileOrigin = { tileX: 1, tileY: 1 };

function polygon(ctx: CanvasRenderingContext2D, points: ScreenPoint[]) {
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (const point of points.slice(1)) ctx.lineTo(point.x, point.y);
  ctx.closePath();
}

function drawProjectedQuad(ctx: CanvasRenderingContext2D, source: HTMLCanvasElement, points: ScreenPoint[], pixels: Vector2[], smooth: boolean,
  metrics?: CanvasRenderMetrics, overlap = !smooth, spriteSize?: number, tileX = 0, tileY = 0) {
  // A collapsed UV span samples a single texel column or row. Canvas needs a nonzero area.
  const flatX = pixels.every(pixel => Math.abs(pixel.x - pixels[0].x) < 1e-6);
  const flatY = pixels.every(pixel => Math.abs(pixel.y - pixels[0].y) < 1e-6);
  if (flatX || flatY) {
    const x = Math.floor(pixels[0].x) + 0.25;
    const y = Math.floor(pixels[0].y) + 0.25;
    const xAcross = flatY || Math.abs(pixels[1].y - pixels[0].y) < 1e-6;
    const yAcross = !flatX && Math.abs(pixels[1].x - pixels[0].x) < 1e-6;
    pixels.forEach((pixel, i) => {
      const across = i === 1 || i === 2;
      if (flatX) pixel.x = x + 0.5 * Number(xAcross ? across : i >= 2);
      if (flatY) pixel.y = y + 0.5 * Number(yAcross ? across : i >= 2);
    });
  }
  drawTriangle(ctx, source, [points[0], points[1], points[2]], [pixels[0], pixels[1], pixels[2]], smooth, metrics, overlap, spriteSize, tileX, tileY);
  drawTriangle(ctx, source, [points[0], points[2], points[3]], [pixels[0], pixels[2], pixels[3]], smooth, metrics, overlap, spriteSize, tileX, tileY);
}

function drawTriangle(ctx: CanvasRenderingContext2D, source: HTMLCanvasElement, points: ScreenPoint[], pixels: Vector2[], smooth: boolean,
  metrics: CanvasRenderMetrics | undefined, overlap: boolean, spriteSize: number | undefined, tileX: number, tileY: number) {
  const [p0, p1, p2] = points;
  const [uv0, uv1, uv2] = pixels;
  const du1 = uv1.x - uv0.x;
  const dv1 = uv1.y - uv0.y;
  const du2 = uv2.x - uv0.x;
  const dv2 = uv2.y - uv0.y;
  const determinant = du1 * dv2 - du2 * dv1;
  if (Math.abs(determinant) < 1e-6) return;
  const dx1 = p1.x - p0.x;
  const dx2 = p2.x - p0.x;
  const dy1 = p1.y - p0.y;
  const dy2 = p2.y - p0.y;
  const a = (dx1 * dv2 - dx2 * dv1) / determinant;
  const c = (dx2 * du1 - dx1 * du2) / determinant;
  const b = (dy1 * dv2 - dy2 * dv1) / determinant;
  const d = (dy2 * du1 - dy1 * du2) / determinant;
  // Restrict sampling to the tile and its own one-texel gutter, even on rotated UV edges.
  const gutter = spriteSize === undefined ? 0 : 1;
  const minimum = -gutter;
  const sx = Math.max(minimum, Math.floor(Math.min(uv0.x, uv1.x, uv2.x) - 1));
  const sy = Math.max(minimum, Math.floor(Math.min(uv0.y, uv1.y, uv2.y) - 1));
  const tile = spriteSize === undefined ? source : { width: spriteSize + gutter, height: spriteSize + gutter };
  const sw = Math.min(tile.width, Math.ceil(Math.max(uv0.x, uv1.x, uv2.x) + 1)) - sx;
  const sh = Math.min(tile.height, Math.ceil(Math.max(uv0.y, uv1.y, uv2.y) + 1)) - sy;
  if (sw <= 0 || sh <= 0) return;
  ctx.save();
  // Overlap the antialiased edges by a fraction of a pixel to keep adjoining faces seamless.
  const centerX = (p0.x + p1.x + p2.x) / 3;
  const centerY = (p0.y + p1.y + p2.y) / 3;
  polygon(ctx, overlap ? points.map((point) => {
    const dx = point.x - centerX;
    const dy = point.y - centerY;
    const overlap = 0.85 / Math.max(0.1, Math.hypot(dx, dy));
    return { ...point, x: point.x + dx * overlap, y: point.y + dy * overlap };
  }) : points);
  ctx.clip();
  ctx.transform(a, b, c, d, p0.x - a * (uv0.x - sx) - c * (uv0.y - sy), p0.y - b * (uv0.x - sx) - d * (uv0.y - sy));
  ctx.imageSmoothingEnabled = smooth;
  ctx.drawImage(source, tileX + sx, tileY + sy, sw, sh, 0, 0, sw, sh);
  if (metrics) metrics.drawCalls++;
  ctx.restore();
}
