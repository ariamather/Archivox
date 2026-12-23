import {
  SCENE_PAGE_SIZE, isBlockVisibleInFilter, scenePageCoordsFromKey,
  type FilterSpec, type ReadonlyScenePage, type SceneBlock, type SceneQueryHandle,
} from "../../../packages/core/src/index.ts";
import type { TemplateAppearance } from "../../../packages/mod-resources/src/block-templates.ts";
import type { BlockPreviewResource } from "../../../packages/mod-resources/src/models.ts";
import { castsVoxelShadow, isVoxelAir, resolveVoxelShape, resolveVoxelTemplateShape, type VoxelShape } from "./voxelFaces.ts";
import type { Size } from "./scene.ts";

export interface GroundShadowRequest {
  readonly handle: SceneQueryHandle;
  readonly contentId?: string;
  readonly templateVersion?: number;
  readonly filter: FilterSpec;
  readonly filterKey: string;
  readonly filterVersion: number;
  readonly clipKey: string;
  readonly materialVersion: number;
  readonly size: Readonly<Size>;
  readonly canvasWidth?: number;
  readonly canvasHeight?: number;
  /** Logical projection origin. The legacy renderer uses 0, independently of plane placement. */
  readonly groundY?: number;
  readonly previews?: ReadonlyMap<string, BlockPreviewResource>;
  readonly resolveTemplate?: (block: SceneBlock) => TemplateAppearance | undefined;
  readonly mayHaveTemplate?: (state: string) => boolean;
}

export interface GroundShadowFrame {
  readonly width: number;
  readonly height: number;
  /** Lazily read back from Canvas. Shared with cache hits, so treat as read-only. */
  readonly pixels: Uint8ClampedArray;
  readonly shadowVersion: number;
}

type Identity = {
  projectId: string;
  key: string;
};

type PageState = { state: string; casts: boolean; template: boolean };
type ShadowPage = {
  page: ReadonlyScenePage;
  z: number;
  states: (PageState | undefined)[];
};

export function groundShadowDimensions({ width, length }: Readonly<Size>) {
  const scale = Math.min(12, 512 / Math.max(width, length));
  return {
    scale,
    width: Math.max(1, Math.ceil(width * scale)),
    height: Math.max(1, Math.ceil(length * scale)),
  };
}

export class GroundShadowCache {
  private readonly createCanvas: () => HTMLCanvasElement;
  private frame?: GroundShadowFrame;
  private canvas?: HTMLCanvasElement;
  private identity?: Identity;
  private readonly pageIds = new WeakMap<ReadonlyScenePage, number>();
  private nextPageId = 0;
  private pending?: GroundShadowRequest;
  private dragging = false;
  private stable = false;
  private hits = 0;
  private misses = 0;
  private deferredDuringDrag = 0;
  private lastRecalcMs = 0;
  private maxRecalcMs = 0;
  private totalRecalcMs = 0;

  constructor(createCanvas: () => HTMLCanvasElement = () => document.createElement("canvas")) {
    this.createCanvas = createCanvas;
  }

  get shadowVersion() { return this.frame?.shadowVersion ?? 0; }
  get isStable() { return this.stable && !this.dragging; }
  get pendingClipUpdate() { return this.pending !== undefined; }
  get current() { return this.frame; }

  get metrics() {
    const { hits, misses, deferredDuringDrag, lastRecalcMs, maxRecalcMs, totalRecalcMs } = this;
    return { shadowVersion: this.shadowVersion, hits, misses, hitRate: hits / (hits + misses || 1),
      deferredDuringDrag, lastRecalcMs, maxRecalcMs, totalRecalcMs };
  }

  resetMetrics() {
    this.hits = this.misses = this.deferredDuringDrag = 0;
    this.lastRecalcMs = this.maxRecalcMs = this.totalRecalcMs = 0;
  }

  beginClipDrag() { this.dragging = true; }

  setClipDragging(dragging: boolean) {
    if (dragging) {
      this.beginClipDrag();
      return this.frame;
    }
    return this.endClipDrag();
  }

  /** Supply the final request when the scene handle may have changed since the last drag update. */
  endClipDrag(finalRequest = this.pending) {
    this.dragging = false;
    return finalRequest ? this.update(finalRequest) : this.frame;
  }

  private contentId(handle: SceneQueryHandle) {
    const pages = [];
    for (const key of handle.pageKeys()) {
      const { px, py, pz } = scenePageCoordsFromKey(key);
      const page = handle.pageAt(px, py, pz)!;
      if (!this.pageIds.has(page)) this.pageIds.set(page, ++this.nextPageId);
      pages.push(this.pageIds.get(page));
    }
    return pages;
  }

  update(request: GroundShadowRequest): GroundShadowFrame {
    const work = this.frames(request);
    let step = work.next();
    while (!step.done) step = work.next();
    return step.value;
  }

  *frames(request: GroundShadowRequest, dragging = this.dragging): Generator<void, GroundShadowFrame> {
    this.dragging = dragging;
    const { handle, size, filter, filterKey, filterVersion, clipKey, materialVersion, groundY = 0 } = request;
    const { projectId, blockRevision } = handle.token;
    const { showShadow, showGround } = filter.display;
    const dimensions = groundShadowDimensions(size);
    const { canvasWidth = dimensions.width, canvasHeight = dimensions.height } = request;
    const enabled = showShadow && showGround && handle.blockCount !== 0;
    const contentId = request.contentId ?? (enabled ? this.contentId(handle) : null);
    const key = JSON.stringify([projectId, contentId, blockRevision, filterKey, filterVersion, clipKey, materialVersion, request.templateVersion,
      size.width, size.height, size.length, canvasWidth, canvasHeight, groundY, showShadow, showGround]);
    if (this.frame && this.identity?.key === key) {
      this.pending = undefined;
      this.stable = true;
      this.hits++;
      return this.frame;
    }
    if (this.dragging && handle.blockCount !== 0 && this.frame && this.identity?.projectId === projectId) {
      this.pending = request;
      this.deferredDuringDrag++;
      return this.frame;
    }

    this.stable = false;
    let start = performance.now();
    let elapsed = 0;
    let canvas: HTMLCanvasElement | undefined;
    if (enabled) {
      // Finish a single page in the first draw even when creating the canvases
      // consumed the slice. Larger plots still yield between bands.
      const sliced = Math.max(size.width, size.height, size.length) > SCENE_PAGE_SIZE;
      for (const part of projectShadow(request, canvasWidth, canvasHeight, dimensions.scale, groundY, this.createCanvas)) {
        if (part) canvas = part;
        else if (sliced && performance.now() - start >= 2) {
          elapsed += performance.now() - start;
          yield;
          start = performance.now();
        }
      }
    }
    let pixels: Uint8ClampedArray | undefined;
    const shadowVersion = this.shadowVersion + 1;
    elapsed += performance.now() - start;
    this.frame = { width: canvasWidth, height: canvasHeight, shadowVersion,
      get pixels() {
        return pixels ??= canvas?.getContext("2d")?.getImageData(0, 0, canvasWidth, canvasHeight).data
          ?? new Uint8ClampedArray(canvasWidth * canvasHeight * 4);
      },
    };
    this.canvas = canvas;
    this.identity = { projectId, key };
    this.pending = undefined;
    this.misses++;
    this.lastRecalcMs = elapsed;
    this.maxRecalcMs = Math.max(this.maxRecalcMs, elapsed);
    this.totalRecalcMs += elapsed;
    this.stable = true;
    return this.frame;
  }

  drawToCanvas(canvas: HTMLCanvasElement): boolean {
    const frame = this.frame;
    if (!frame) return false;
    const context = canvas.getContext("2d");
    if (!context) return false;
    canvas.width = frame.width;
    canvas.height = frame.height;
    if (this.canvas) context.drawImage(this.canvas, 0, 0);
    return true;
  }
}

function* projectShadow(request: GroundShadowRequest, width: number, height: number, scale: number, groundY: number,
  createCanvas: () => HTMLCanvasElement): Generator<HTMLCanvasElement | undefined> {
  const output = createCanvas();
  const mask = createCanvas();
  output.width = mask.width = width;
  output.height = mask.height = height;
  const ctx = output.getContext("2d");
  const ink = mask.getContext("2d");
  if (!ctx || !ink) return;

  const { size, filter } = request;
  const clip = filter.clipBounds;
  const bounds = {
    minX: Math.max(0, clip?.minX ?? 0), maxX: Math.min(size.width - 1, clip?.maxX ?? Infinity),
    minY: Math.max(0, clip?.minY ?? 0), maxY: Math.min(size.height - 1, clip?.maxY ?? Infinity),
    minZ: Math.max(0, clip?.minZ ?? 0), maxZ: Math.min(size.length - 1, clip?.maxZ ?? Infinity),
  };
  if (bounds.minX > bounds.maxX || bounds.minY > bounds.maxY || bounds.minZ > bounds.maxZ) {
    yield output;
    return;
  }

  const shapes = new Map<string, VoxelShape>();
  const shapeFor = (state: string) => {
    let shape = shapes.get(state);
    if (!shape) {
      shape = resolveVoxelShape(state, request.previews);
      shapes.set(state, shape);
    }
    return shape;
  };
  const { resolveTemplate, mayHaveTemplate } = request;
  const stateInfo = new Map<string, PageState>();
  const classify = (state: string) => {
    let info = stateInfo.get(state);
    if (!info) {
      const air = isVoxelAir(state);
      info = { state, casts: !air && castsVoxelShadow(shapeFor(state)),
        template: !air && !!resolveTemplate && (mayHaveTemplate?.(state) ?? true) };
      stateInfo.set(state, info);
    }
    return info;
  };
  const pageSize = SCENE_PAGE_SIZE;
  const solidPages: { x: number; y: number; z: number }[] = [];
  const masked = filter.include.length > 0 || filter.exclude.length > 0;
  // X-page columns contain Y bands, each with only the occupied Z pages.
  const columns = new Map<number, Map<number, ShadowPage[]>>();
  for (const key of request.handle.pageKeys()) {
    yield;
    const { px, py, pz } = scenePageCoordsFromKey(key);
    const x = px * pageSize, y = py * pageSize, z = pz * pageSize;
    if (x > bounds.maxX || x + pageSize <= bounds.minX || y > bounds.maxY || y + pageSize <= bounds.minY ||
      z > bounds.maxZ || z + pageSize <= bounds.minZ) continue;
    const page = request.handle.pageAt(px, py, pz);
    if (!page?.nonEmptyCount) continue;
    const states: ShadowPage["states"] = [];
    let anyCaster = false;
    let solid = page.nonEmptyCount === pageSize ** 3;
    for (let id = 1, count = page.paletteSize; id <= count; id++) {
      const state = page.stateForId(id);
      if (state === undefined) continue;
      const info = states[id] = classify(state);
      anyCaster ||= info.casts || info.template;
      solid &&= info.casts && !info.template;
    }
    if (!anyCaster) continue;
    if (solid && !masked) {
      solidPages.push({ x, y, z });
      continue;
    }
    let bands = columns.get(x);
    if (!bands) columns.set(x, bands = new Map());
    let pages = bands.get(y);
    if (!pages) bands.set(y, pages = []);
    pages.push({ page, z, states });
  }

  const ordered = [...columns].sort(([a], [b]) => a - b).map(([x, bands]) => ({
    x,
    bands: [...bands].sort(([a], [b]) => a - b).map(([y, pages]) => ({
      y, pages: pages.sort((a, b) => a.z - b.z),
    })),
  }));
  const xScale = width / size.width;
  const zScale = height / size.length;
  const rectWidth = xScale + 0.15;
  ink.fillStyle = "#263139";
  const draw = function* (contact: boolean) {
    const maxY = contact ? Math.min(bounds.maxY, Math.floor(groundY + 1)) : bounds.maxY;
    // Preserve the outer edge and overlap. Merging removes antialiased interior seams.
    for (const { x, y, z } of solidPages) {
      yield;
      const startX = Math.max(x, bounds.minX), startZ = Math.max(z, bounds.minZ);
      const cellsX = Math.min(x + pageSize - 1, bounds.maxX) - startX + 1;
      const cellsZ = Math.min(z + pageSize - 1, bounds.maxZ) - startZ + 1;
      for (let layer = Math.max(y, bounds.minY); layer <= Math.min(y + pageSize - 1, maxY); layer++) {
        const offset = contact ? 0 : layer - groundY;
        ink.fillRect((startX + 0.27 * offset) * xScale, (startZ + 0.17 * offset) * zScale,
          cellsX * xScale + 0.15, cellsZ * zScale + 0.15);
      }
    }
    for (const column of ordered) {
      for (let x = Math.max(column.x, bounds.minX); x <= Math.min(column.x + pageSize - 1, bounds.maxX); x++) {
        const lx = x - column.x;
        for (const band of column.bands) {
          yield;
          for (let y = Math.max(band.y, bounds.minY); y <= Math.min(band.y + pageSize - 1, maxY); y++) {
            const offset = contact ? 0 : y - groundY;
            const left = (x + 0.27 * offset) * xScale;
            if (left >= width || left + rectWidth <= 0) continue;
            const layer = lx + (y - band.y) * pageSize ** 2;
            for (const page of band.pages) {
              const startZ = Math.max(page.z, bounds.minZ);
              const endZ = Math.min(page.z + pageSize - 1, bounds.maxZ);
              let start = -1;
              for (let z = startZ; z <= endZ; z++) {
                const index = layer + (z - page.z) * pageSize;
                const info = page.states[page.page.stateIdAt(index)];
                const visible = info && (info.casts || info.template) &&
                  (!masked || isBlockVisibleInFilter({ x, y, z, state: info.state }, filter));
                let casts = visible && info.casts;
                if (visible && info.template) {
                  const block = page.page.blockAt(index);
                  const template = block && resolveTemplate?.(block);
                  if (template) {
                    const resolved = resolveVoxelTemplateShape(shapeFor(info.state), template, shapeFor);
                    casts = Boolean(resolved && castsVoxelShadow(resolved));
                  }
                }
                if (casts) {
                  if (start < 0) start = z;
                } else if (start >= 0) {
                  ink.fillRect(left, (start + 0.17 * offset) * zScale, rectWidth, (z - start) * zScale + 0.15);
                  start = -1;
                }
              }
              if (start >= 0) ink.fillRect(left, (start + 0.17 * offset) * zScale, rectWidth, (endZ + 1 - start) * zScale + 0.15);
            }
          }
        }
      }
    }
  };
  yield* draw(false);
  ctx.globalAlpha = 0.21;
  ctx.filter = `blur(${Math.max(0.65, scale * 0.7)}px)`;
  ctx.drawImage(mask, 0, 0);
  ink.clearRect(0, 0, width, height);
  yield* draw(true);
  ctx.globalAlpha = 0.17;
  ctx.filter = `blur(${Math.max(0.5, scale * 0.22)}px)`;
  ctx.drawImage(mask, 0, 0);
  yield output;
}
