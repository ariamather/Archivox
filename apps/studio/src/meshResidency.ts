import {
  BufferGeometry, Camera, Frustum, Group, InterleavedBufferAttribute, Matrix4, Mesh, Scene, ShaderMaterial, Vector3,
  WebGLRenderTarget, type WebGLRenderer,
} from "three";
import type { RenderItem } from "three/src/renderers/webgl/WebGLRenderLists.js";
import {
  isMeshResultCurrent, measureBatchBytes, scenePageCoordsFromKey, SCENE_PAGE_SIZE,
  type Batch, type ClipBounds, type JobKey, type ScenePageKey,
} from "../../../packages/core/src/renderProtocol.ts";
import { atlasBatchGeometry, bindAtlasBatch, createAtlasMaterial, type AtlasUniforms } from "./buildAtlasShader.ts";
import type { SiteLodPressure } from "./site/lodPolicy.ts";

const MiB = 1024 ** 2;
const maxFrameBytes = 4 * MiB;
const maxFrameMs = 3;
const maxLodTriangles = 2_000_000;
const emptyF32 = new Float32Array(0);
const emptyU16 = new Uint16Array(0);
const emptyU32 = new Uint32Array(0);

type AtlasMesh = Mesh<BufferGeometry, ShaderMaterial | ShaderMaterial[]>;
type TransparentGroup = BufferGeometry["groups"][number] & { depth: number; rank: number };
type TransparentPart = {
  centers: Float32Array;
  slots: Uint16Array;
  groups: TransparentGroup[];
  first: number;
  next: number;
};
type Part = { mesh: AtlasMesh; ordinal: number; bytes: number; uploaded: boolean; transparent?: TransparentPart };
type Page = {
  job: JobKey;
  slot: string;
  parts: Map<number, Part>;
  complete: boolean;
  notified: boolean;
  pending: number;
  cpu: number;
  gpu: number;
  sortBytes: number;
  pins: number;
  visible: boolean;
  distance: number;
};

export interface MeshResidencyOptions {
  /** The renderer owns the epoch, active job IDs, root content and template generations. */
  isCurrent(job: JobKey): boolean;
  onUploaded?(job: JobKey): void;
  onEvicted?(job: JobKey): void;
  /** Keep the previously displayed coverage intact through a Site group upload. */
  preserveInstalled?(): boolean;
  cpuBytes?: number;
  gpuBytes?: number;
  atlasBytes?(): number;
  peakBytes?: number;
}

export class MeshBudgetError extends Error {
  readonly pressure: SiteLodPressure;

  constructor(pressure: SiteLodPressure) {
    super("三维预览超出显存或代理三角形预算。");
    this.pressure = pressure;
  }
}

export interface UploadStats {
  uploadedBytes: number;
  indexBytes: number;
  uploadMs: number;
  batches: number;
  bufferCalls: number;
  blockingUploads: number;
  overruns: number;
  maxOverrunMs: number;
  recommendedMaxQuads: number;
}

type Frame = { start: number; bytes: number; ms: number; stats: UploadStats };

const pageSlot = ({ key, kind, unitId, lod }: JobKey) => `${lod ? "lod" : kind}:${unitId ?? ""}:${key}`;
const matches = (a: JobKey, b: JobKey) => a.jobId === b.jobId && a.epoch === b.epoch &&
  a.key === b.key && a.kind === b.kind && a.contentId === b.contentId && a.templateVersion === b.templateVersion &&
  isMeshResultCurrent(a.token, b);

function triangleCount(page: Page) {
  let count = 0;
  for (const part of page.parts.values()) count += part.mesh.geometry.getIndex()!.count / 3;
  return count;
}

function newPage(job: JobKey): Page {
  return { job, slot: pageSlot(job), parts: new Map(), complete: false, notified: false, pending: 0,
    cpu: 0, gpu: 0, sortBytes: 0, pins: 0, visible: true, distance: 0 };
}

/** Three caches type, size, count and the GL handle separately from the view's backing store. */
function releaseStaticArrays(part: Part) {
  for (const attribute of Object.values(part.mesh.geometry.attributes)) {
    if (attribute instanceof InterleavedBufferAttribute) attribute.data.array = emptyF32;
    else attribute.array = attribute.array instanceof Uint32Array ? emptyU32 : emptyU16;
  }
  if (!part.transparent) part.mesh.geometry.getIndex()!.array = emptyU16;
}

function limit(value: number | undefined, fallback: number) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("Invalid mesh residency budget");
  return Math.min(value, fallback);
}

export function isTransparentBatchVisible(frustum: Frustum, mesh: Mesh, key: ScenePageKey, clip: ClipBounds | null) {
  if (!mesh.visible || !frustum.intersectsObject(mesh)) return false;
  if (!clip) return true;
  const { px, py, pz } = scenePageCoordsFromKey(key);
  return px >= Math.floor(clip.minX / SCENE_PAGE_SIZE) && px <= Math.floor(clip.maxX / SCENE_PAGE_SIZE) &&
    py >= Math.floor(clip.minY / SCENE_PAGE_SIZE) && py <= Math.floor(clip.maxY / SCENE_PAGE_SIZE) &&
    pz >= Math.floor(clip.minZ / SCENE_PAGE_SIZE) && pz <= Math.floor(clip.maxZ / SCENE_PAGE_SIZE);
}

export class MeshResidency {
  readonly group = new Group();
  readonly materials;
  readonly limits: Readonly<{ cpu: number; gpu: number; peak: number }>;
  readonly limitedPages = new Set<ScenePageKey>();
  private readonly renderer: WebGLRenderer;
  private readonly options: MeshResidencyOptions;
  readonly #staged = new Map<string, Page>();
  readonly #rejected = new Map<string, string>();
  readonly #installed = new Map<string, Page>();
  readonly #retired = new Map<string, Page>();
  readonly #uploadScene = new Scene();
  readonly #uploadCamera = new Camera();
  readonly #uploadTarget = new WebGLRenderTarget(1, 1, { depthBuffer: false, stencilBuffer: false });
  readonly #uploadMaterial = new ShaderMaterial({
    vertexShader: "void main() { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); }",
    fragmentShader: "void main() { gl_FragColor = vec4(0.0); }",
    colorWrite: false, depthTest: false, depthWrite: false,
  });
  readonly #emptyGeometry = new BufferGeometry();
  readonly #uploadMesh = new Mesh(this.#emptyGeometry, this.#uploadMaterial);
  readonly #view = new Vector3();
  readonly #center = new Vector3();
  readonly #projection = new Matrix4();
  readonly #frustum = new Frustum();
  #order = new Uint32Array(0);
  #owners = new Uint32Array(0);
  #desired = new Uint16Array(0);
  #depths = new Float64Array(0);
  #frame?: Frame;
  #cpu = 0;
  #reservedSortBytes = 0;
  #gpu = 0;
  #installedBytes = 0;
  #lodTriangles = 0;
  get lodTriangles() { return this.#lodTriangles; }
  #lodLimited = false;
  #msPerByte = 0;
  #recommendedMaxQuads = 4096;
  #disposed = false;

  constructor(renderer: WebGLRenderer, uniforms: AtlasUniforms, options: MeshResidencyOptions) {
    this.renderer = renderer;
    this.options = options;
    const materialPair = (layout: Batch["layout"]) => ({
      opaque: createAtlasMaterial(uniforms, false, layout), transparent: createAtlasMaterial(uniforms, true, layout),
    });
    this.materials = { P16: materialPair("P16"), E32: materialPair("E32") };
    const memory = (globalThis.navigator as (Navigator & { deviceMemory?: number }) | undefined)?.deviceMemory;
    const factor = memory !== undefined && memory <= 4 ? 0.5 : 1;
    const peak = limit(options.peakBytes, 384 * MiB * factor);
    this.limits = { cpu: limit(options.cpuBytes, 128 * MiB * factor),
      gpu: Math.min(peak, limit(options.gpuBytes, 256 * MiB * factor)), peak };
    this.#uploadMesh.frustumCulled = false;
    this.#uploadScene.add(this.#uploadMesh);
    this.renderer.setTransparentSort(this.#compareTransparent);
  }

  get cpuBytes() { return this.#cpu + this.#sortBytes; }
  get gpuBytes() { return this.#gpu; }
  get atlasBytes() { return this.options.atlasBytes?.() ?? 0; }
  get overBudget() {
    const atlas = this.atlasBytes;
    return this.#gpu + atlas > this.limits.peak || this.#installedBytes + atlas > this.limits.gpu;
  }

  assertBudget() {
    if (this.#lodLimited) throw new MeshBudgetError("triangles");
    if (this.limitedPages.size || this.overBudget) throw new MeshBudgetError("memory");
  }

  resetPressure() {
    this.limitedPages.clear();
    this.#lodLimited = false;
  }
  get installedBytes() { return this.#installedBytes; }
  get pendingBytes() {
    let bytes = 0;
    for (const { pending } of this.#staged.values()) bytes += pending;
    return bytes;
  }
  get #sortBytes() { return this.#order.byteLength + this.#owners.byteLength + this.#desired.byteLength + this.#depths.byteLength; }

  #current(job: JobKey) { return !this.#disposed && this.options.isCurrent(job); }

  stage(job: JobKey, batch: Batch): boolean {
    if (!this.#current(job) || job.key !== batch.key || this.#installed.get(pageSlot(job))?.job.jobId === job.jobId) return false;
    const page = this.#staged.get(job.jobId) ?? newPage(job);
    if (!matches(page.job, job) || page.complete || page.parts.has(batch.ordinal) || this.#rejected.get(page.slot) === job.jobId) return false;
    if (batch.quadCount < 1 || batch.quadCount > 16383 || batch.quadCount * 6 !== batch.indices.length)
      throw new RangeError("Invalid packed mesh batch size");
    if (job.lod && batch.bucket === "transparent") throw new Error("Transparent LOD proxy");
    const centers = batch.bucket === "transparent" ? batch.centers : undefined;
    if (batch.bucket === "transparent" && centers?.length !== 3 * batch.quadCount) throw new RangeError("Missing transparent quad centers");
    const payload = measureBatchBytes(batch);
    const bytes = payload - (centers?.byteLength ?? 0);
    const cpu = payload + (centers ? batch.quadCount * 2 : 0);
    const scratch = centers ? batch.quadCount * 18 : 0;
    if (this.#cpu + cpu + this.#reservedSortBytes + scratch > this.limits.cpu ||
        bytes > this.limits.peak || bytes > maxFrameBytes) {
      this.limitedPages.add(job.key);
      this.cancel(job.jobId);
      this.#rejected.set(page.slot, job.jobId);
      return false;
    }
    this.#rejected.delete(page.slot);
    const geometry = atlasBatchGeometry(batch, !!centers);
    const material = this.materials[batch.layout][batch.bucket];
    const mesh: AtlasMesh = new Mesh(geometry, centers ? [material] : material);
    bindAtlasBatch(mesh, job);
    const part: Part = { mesh, ordinal: batch.ordinal, bytes, uploaded: false };
    if (centers) {
      const slots = Uint16Array.from({ length: batch.quadCount }, (_, i) => i);
      geometry.addGroup(0, batch.indices.length, 0);
      part.transparent = { centers, slots, groups: [], first: 0, next: 0 };
    }
    page.parts.set(batch.ordinal, part);
    page.pending += bytes;
    page.cpu += cpu;
    page.sortBytes += scratch;
    this.#cpu += cpu;
    this.#reservedSortBytes += scratch;
    this.#staged.set(job.jobId, page);
    return true;
  }

  /** Close the job's batch stream. Empty jobs are valid tombstones. */
  complete(job: JobKey): boolean {
    if (!this.#current(job) || this.#installed.get(pageSlot(job))?.job.jobId === job.jobId) return false;
    const page = this.#staged.get(job.jobId) ?? newPage(job);
    if (!matches(page.job, job) || this.#rejected.get(page.slot) === job.jobId) return false;
    page.complete = true;
    this.#staged.set(job.jobId, page);
    this.#notify(page);
    return true;
  }

  #notify(page: Page) {
    if (!page.complete || page.pending || page.notified || !this.#current(page.job)) return;
    page.notified = true;
    this.options.onUploaded?.(page.job);
  }

  stagedMeshes(job: JobKey): readonly AtlasMesh[] {
    const page = this.#staged.get(job.jobId);
    return page && matches(page.job, job) ? this.#meshes(page) : [];
  }

  installedMeshes(job: JobKey): readonly AtlasMesh[] {
    const page = this.#installed.get(pageSlot(job));
    const target = page && matches(page.job, job) ? page : this.#retired.get(job.jobId);
    return target && matches(target.job, job) ? this.#meshes(target) : [];
  }

  hasInstalled(job: JobKey) {
    return this.#installed.get(pageSlot(job))?.job.jobId === job.jobId;
  }

  #meshes(page: Page) {
    return [...page.parts.values()].sort((a, b) => a.ordinal - b.ordinal).map(part => part.mesh);
  }

  pump(frameStart: number, maxBytes = maxFrameBytes, maxMs = maxFrameMs): UploadStats {
    const stats: UploadStats = { uploadedBytes: 0, indexBytes: 0, uploadMs: 0, batches: 0, bufferCalls: 0,
      blockingUploads: 0, overruns: 0, maxOverrunMs: 0, recommendedMaxQuads: this.#recommendedMaxQuads };
    const frame = this.#frame = { start: frameStart, bytes: Math.min(maxBytes, maxFrameBytes), ms: Math.min(maxMs, maxFrameMs), stats };
    if (this.#disposed || this.renderer.getContext().isContextLost()) return stats;
    for (const { job } of this.#staged.values()) if (!this.#current(job)) this.cancel(job.jobId);
    for (const page of this.#staged.values()) {
      for (const part of page.parts.values()) {
        if (part.uploaded) continue;
        if (!this.#fitsFrame(frame, part.bytes)) return stats;
        const excess = this.#gpu + this.atlasBytes + part.bytes - this.limits.peak;
        if (excess > 0 && !this.options.preserveInstalled?.()) this.#evict(excess, true);
        if (this.#gpu + this.atlasBytes + part.bytes > this.limits.peak) {
          this.limitedPages.add(page.job.key);
          return stats;
        }
        if (this.#staged.get(page.job.jobId) !== page || !this.#current(page.job)) {
          if (this.#staged.get(page.job.jobId) === page) this.cancel(page.job.jobId);
          break;
        }
        try {
          this.#renderUpload(part, frame, true);
        } catch (error) {
          this.cancel(page.job.jobId);
          throw error;
        }
        if (this.renderer.getContext().isContextLost()) return stats;
        part.uploaded = true;
        page.pending -= part.bytes;
        page.gpu += part.bytes;
        this.#gpu += part.bytes;
        const freed = part.bytes - (part.transparent ? part.mesh.geometry.getIndex()!.array.byteLength : 0);
        page.cpu -= freed;
        this.#cpu -= freed;
        releaseStaticArrays(part);
        if (!this.#current(page.job)) { this.cancel(page.job.jobId); break; }
        this.#notify(page);
      }
    }
    return stats;
  }

  #fitsFrame(frame: Frame, bytes: number) {
    const remaining = frame.ms - (performance.now() - frame.start);
    return frame.stats.uploadedBytes + bytes <= frame.bytes && remaining > 0 &&
      (frame.stats.bufferCalls === 0 || bytes * this.#msPerByte <= remaining);
  }

  #renderUpload(part: Part, frame: Frame, initial: boolean) {
    const { renderer } = this;
    const gl = renderer.getContext();
    const target = renderer.getRenderTarget();
    const face = renderer.getActiveCubeFace(), level = renderer.getActiveMipmapLevel();
    const autoClear = renderer.autoClear;
    const { calls, triangles, points, lines } = renderer.info.render;
    const { bufferData, bufferSubData } = gl;
    const stats = frame.stats;
    const before = stats.uploadedBytes, beforeMs = stats.uploadMs;
    const start = performance.now();
    const track = (upload: typeof bufferData | typeof bufferSubData, sub: boolean) => (...args: unknown[]) => {
      const array = args[sub ? 2 : 1];
      const measured = performance.now();
      Reflect.apply(upload, gl, args);
      const elapsed = performance.now() - measured;
      if (!ArrayBuffer.isView(array)) return;
      const elementSize = (array as Uint8Array).BYTES_PER_ELEMENT;
      const bytes = Number(args[4]) > 0 ? Number(args[4]) * elementSize : array.byteLength - Number(args[3] ?? 0) * elementSize;
      stats.uploadedBytes += bytes;
      if (sub) stats.indexBytes += bytes;
      stats.uploadMs += elapsed;
      stats.bufferCalls++;
      if (elapsed > frame.ms) stats.blockingUploads++;
    };
    this.#uploadMesh.geometry = part.mesh.geometry;
    gl.bufferData = track(bufferData, false);
    gl.bufferSubData = track(bufferSubData, true);
    try {
      renderer.autoClear = false;
      renderer.setRenderTarget(this.#uploadTarget);
      renderer.render(this.#uploadScene, this.#uploadCamera);
    } finally {
      gl.bufferData = bufferData;
      gl.bufferSubData = bufferSubData;
      renderer.autoClear = autoClear;
      renderer.setRenderTarget(target, face, level);
      Object.assign(renderer.info.render, { calls, triangles, points, lines });
      this.#uploadMesh.geometry = this.#emptyGeometry;
    }
    const bytes = stats.uploadedBytes - before;
    if (gl.isContextLost()) return;
    const expected = initial ? part.bytes : part.mesh.geometry.getIndex()!.array.byteLength;
    if (bytes !== expected) throw new Error(`Mesh upload submitted ${bytes} bytes, expected ${expected}`);
    stats.batches += Number(initial);
    const elapsed = performance.now() - start;
    const measured = stats.uploadMs - beforeMs;
    this.#msPerByte = 0.75 * this.#msPerByte + 0.25 * measured / Math.max(1, bytes);
    const overrun = performance.now() - frame.start - frame.ms;
    if (overrun > 0) {
      stats.overruns++;
      stats.maxOverrunMs = Math.max(overrun, stats.maxOverrunMs);
      if (initial && elapsed > frame.ms) {
        const quads = part.mesh.geometry.getIndex()!.count / 6;
        this.#recommendedMaxQuads = Math.min(this.#recommendedMaxQuads, Math.max(1, Math.floor(quads * frame.ms / elapsed)));
        stats.recommendedMaxQuads = this.#recommendedMaxQuads;
      }
    }
  }

  /** Publish the group only after every complete job has actually uploaded and is still current. */
  swap(group: readonly JobKey[], replaces?: (job: JobKey) => JobKey | undefined): boolean {
    const pages: Page[] = [];
    const slots = new Set<string>();
    const prior = (page: Page) => this.#installed.get(pageSlot(replaces?.(page.job) ?? page.job));
    let nextBytes = this.#installedBytes + this.atlasBytes, triangles = this.#lodTriangles;
    this.#lodLimited = false;
    for (const job of group) {
      const page = this.#staged.get(job.jobId);
      if (!page?.notified || !matches(page.job, job) || !this.#current(page.job) || slots.has(page.slot)) return false;
      slots.add(page.slot);
      const previous = prior(page);
      if (previous) slots.add(previous.slot);
      nextBytes += page.gpu - (previous?.pins ? 0 : previous?.gpu ?? 0);
      if (job.lod) triangles += triangleCount(page) - (previous ? triangleCount(previous) : 0);
      pages.push(page);
    }
    if (triangles > maxLodTriangles) {
      this.#lodLimited = true;
      return false;
    }
    if (nextBytes > this.limits.gpu && !this.options.preserveInstalled?.()) nextBytes -= this.#evict(nextBytes - this.limits.gpu, true, slots);
    if (nextBytes > this.limits.gpu) {
      for (const page of pages) this.limitedPages.add(page.job.key);
      return false;
    }
    if (pages.some(page => this.#staged.get(page.job.jobId) !== page || !this.#current(page.job))) return false;
    for (const page of pages) {
      const previous = prior(page);
      if (previous) this.#removeInstalled(previous);
      this.#staged.delete(page.job.jobId);
      if (page.parts.size) {
        this.#installed.set(page.slot, page);
        this.#installedBytes += page.gpu;
        if (page.job.lod) this.#lodTriangles += triangleCount(page);
        this.group.add(...this.#meshes(page));
      }
      this.#rejected.delete(page.slot);
      this.limitedPages.delete(page.job.key);
    }
    return true;
  }

  cancel(jobId: string): boolean {
    for (const [slot, rejected] of this.#rejected) if (rejected === jobId) this.#rejected.delete(slot);
    const page = this.#staged.get(jobId);
    if (!page) return false;
    this.#staged.delete(jobId);
    this.#free(page);
    return true;
  }

  pin(jobs: readonly JobKey[]): () => void {
    const pages: Page[] = [];
    for (const job of jobs) {
      const page = this.#installed.get(pageSlot(job));
      const target = page && matches(page.job, job) ? page : this.#retired.get(job.jobId) ?? this.#staged.get(job.jobId);
      if (target && matches(target.job, job)) { target.pins++; pages.push(target); }
    }
    return () => {
      for (const page of pages.splice(0)) {
        if (--page.pins || this.#retired.get(page.job.jobId) !== page) continue;
        this.#retired.delete(page.job.jobId);
        this.#installedBytes -= page.gpu;
        this.#free(page);
      }
    };
  }

  setPagePriority(job: JobKey, visible: boolean, distance: number) {
    const page = this.#installed.get(pageSlot(job));
    if (page && matches(page.job, job)) Object.assign(page, { visible, distance });
  }

  evict(bytes: number): number { return this.#evict(bytes, false); }

  #evict(bytes: number, offscreenOnly: boolean, keepSlots?: ReadonlySet<string>): number {
    if (!(bytes > 0)) return 0;
    const candidates = [...this.#installed.values()].filter(page =>
      !page.pins && (!offscreenOnly || !page.visible) && !keepSlots?.has(page.slot));
    candidates.sort((a, b) => Number(a.visible) - Number(b.visible) || b.distance - a.distance || a.slot.localeCompare(b.slot));
    let removed = 0;
    for (const page of candidates) {
      if (this.#installed.get(page.slot) !== page || page.pins) continue;
      removed += page.gpu;
      this.#removeInstalled(page);
      this.limitedPages.add(page.job.key);
      this.options.onEvicted?.(page.job);
      if (removed >= bytes) break;
    }
    return removed;
  }

  #removeInstalled(page: Page) {
    this.#installed.delete(page.slot);
    if (page.job.lod) this.#lodTriangles -= triangleCount(page);
    for (const { mesh } of page.parts.values()) mesh.removeFromParent();
    if (page.pins) this.#retired.set(page.job.jobId, page);
    else {
      this.#installedBytes -= page.gpu;
      this.#free(page);
    }
  }

  #free(page: Page) {
    this.#gpu -= page.gpu;
    this.#cpu -= page.cpu;
    this.#reservedSortBytes -= page.sortBytes;
    for (const part of page.parts.values()) {
      part.mesh.geometry.dispose();
      releaseStaticArrays(part);
      part.mesh.geometry.getIndex()!.array = emptyU16;
    }
    page.parts.clear();
    if (this.#sortBytes > this.#reservedSortBytes) this.#resizeSortScratch(0);
  }

  #resizeSortScratch(quads: number) {
    this.#order = new Uint32Array(quads);
    this.#owners = new Uint32Array(quads);
    this.#desired = new Uint16Array(quads);
    this.#depths = new Float64Array(quads);
  }

  sortTransparent(camera: Camera, clip: ClipBounds | null = null) {
    if (this.#disposed || this.renderer.getContext().isContextLost()) return;
    camera.updateMatrixWorld();
    camera.getWorldDirection(this.#view);
    this.#frustum.setFromProjectionMatrix(this.#projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    this.group.updateWorldMatrix(true, true);
    const parts: (Part & { transparent: TransparentPart })[] = [];
    let quads = 0;
    const pages = [...this.#installed.values()].sort((a, b) => a.job.key.localeCompare(b.job.key) ||
      a.job.kind.localeCompare(b.job.kind));
    for (const page of pages) {
      const batches = [...page.parts.values()].sort((a, b) => a.ordinal - b.ordinal);
      for (const part of batches) {
        if (!part.transparent || !isTransparentBatchVisible(this.#frustum, part.mesh, page.job.key, clip)) continue;
        parts.push(part as Part & { transparent: TransparentPart });
        part.transparent.first = quads;
        part.transparent.next = 0;
        quads += part.transparent.slots.length;
      }
    }
    if (!quads) return;
    if (this.#order.length < quads) this.#resizeSortScratch(quads);
    const order = this.#order.subarray(0, quads);
    for (const [i, { transparent, mesh }] of parts.entries()) {
      const { first, centers, slots } = transparent;
      for (let q = 0; q < slots.length; q++) {
        const at = first + q;
        order[at] = at;
        this.#owners[at] = i;
        this.#depths[at] = this.#center.fromArray(centers, q * 3).applyMatrix4(mesh.matrixWorld).dot(this.#view);
      }
    }
    order.sort((a, b) => this.#depths[b] - this.#depths[a] || a - b);
    for (const at of order) this.#desired[at] = parts[this.#owners[at]].transparent.next++;
    const frame = this.#frame;
    for (const part of parts) {
      const { slots, first } = part.transparent;
      const desired = this.#desired.subarray(first, first + slots.length);
      const index = part.mesh.geometry.getIndex()!;
      if (frame && this.#fitsFrame(frame, index.array.byteLength) && slots.some((slot, q) => slot !== desired[q])) {
        const data = index.array;
        for (let q = 0; q < slots.length; q++) {
          const i = desired[q] * 6, v = q * 4;
          data[i] = data[i + 3] = v;
          data[i + 1] = v + 1;
          data[i + 2] = data[i + 4] = v + 2;
          data[i + 5] = v + 3;
        }
        index.needsUpdate = true;
        this.#renderUpload(part, frame, false);
        slots.set(desired);
      }
      part.mesh.geometry.clearGroups();
      part.transparent.next = 0;
    }
    let last: TransparentGroup | undefined;
    let lastPart = -1;
    let rank = 0;
    for (const at of order) {
      const i = this.#owners[at], part = parts[i];
      const { first, slots, groups } = part.transparent;
      const start = slots[at - first] * 6;
      if (i === lastPart && last && last.start + last.count === start) { last.count += 6; continue; }
      const n = part.transparent.next++;
      last = groups[n] ??= { start, count: 6, materialIndex: 0, depth: 0, rank: 0 };
      last.start = start;
      last.count = 6;
      last.depth = this.#depths[at];
      last.rank = rank++;
      part.mesh.geometry.groups.push(last);
      lastPart = i;
    }
  }

  #transparentDepth(item: RenderItem) {
    const depth = (item.group as unknown as TransparentGroup | null)?.depth;
    if (typeof depth === "number") return depth;
    const center = item.geometry?.boundingSphere?.center;
    if (center) this.#center.copy(center).applyMatrix4(item.object.matrixWorld);
    else this.#center.setFromMatrixPosition(item.object.matrixWorld);
    return this.#center.dot(this.#view);
  }

  #compareTransparent = (a: RenderItem, b: RenderItem) => a.groupOrder - b.groupOrder ||
    a.renderOrder - b.renderOrder || this.#transparentDepth(b) - this.#transparentDepth(a) ||
    ((a.group as unknown as TransparentGroup | null)?.rank ?? -1) -
      ((b.group as unknown as TransparentGroup | null)?.rank ?? -1) || a.id - b.id;

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.group.clear();
    for (const pages of [this.#staged, this.#installed, this.#retired]) {
      for (const page of pages.values()) this.#free(page);
      pages.clear();
    }
    this.#installedBytes = 0;
    this.#lodTriangles = 0;
    this.#resizeSortScratch(0);
    this.#rejected.clear();
    this.limitedPages.clear();
    this.#uploadTarget.dispose();
    this.#uploadMaterial.dispose();
    for (const pair of Object.values(this.materials)) for (const material of Object.values(pair)) material.dispose();
    this.renderer.setTransparentSort(null);
  }
}
