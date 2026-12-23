import { MeshBuffers, summarizeBatches } from "./meshBuffers.ts";
import type { SceneBlock } from "../../../packages/core/src/index.ts";
import {
  isBlockVisibleInFilter, isOwnerInsideClip, scenePageCoords, scenePageKey, scenePageLocalIndex,
  type ClipBounds, type FilterSpec, type Batch, type MeshResult, type ScenePageKey, type RenderStateToken, type SceneQueryHandle,
} from "../../../packages/core/src/renderProtocol.ts";
import {
  intersectSectionBounds, isEmptySectionBounds, matchesSectionState, sectionFaceDirections, sectionFaceIndices,
  sectionNeighborPosition, sectionVoxelResolver, type SectionAxis, type SectionFaceGeometry, type SectionFaceIndex,
  type SectionFaceMaterial, type SectionVoxelResolver, type SectionVoxelShape,
} from "./voxelFaces.ts";
export * from "./voxelFaces.ts";

const axes = ["x", "y", "z"] as const;
const minKeys = ["minX", "minY", "minZ"] as const;
const maxKeys = ["maxX", "maxY", "maxZ"] as const;

type Boundary = { direction: SectionFaceIndex; bounds: ClipBounds; u: SectionAxis; v: SectionAxis };

function sectionBoundaries(clip: ClipBounds | null, sceneBounds: ClipBounds | undefined): Boundary[] {
  if (!clip || isEmptySectionBounds(clip)) return [];
  const search = sceneBounds ? intersectSectionBounds(clip, sceneBounds) : clip;
  if (isEmptySectionBounds(search)) return [];
  const boundaries: Boundary[] = [];
  for (const direction of sectionFaceIndices) {
    const { axis, sign, u, v } = sectionFaceDirections[direction];
    const plane = clip[(sign > 0 ? maxKeys : minKeys)[axis]];
    // An extreme safe-integer bound has no representable neighbor on its removed side.
    if (!Number.isSafeInteger(plane + sign) || plane < search[minKeys[axis]] || plane > search[maxKeys[axis]]) continue;
    boundaries.push({ direction, bounds: { ...search, [minKeys[axis]]: plane, [maxKeys[axis]]: plane }, u, v });
  }
  if (!sceneBounds && boundaries.some(({ bounds, u, v }) => [u, v].some(axis =>
    bounds[minKeys[axis]] === Number.MIN_SAFE_INTEGER || bounds[maxKeys[axis]] === Number.MAX_SAFE_INTEGER))) {
    throw new RangeError("Scene bounds are required for an unbounded section face");
  }
  return boundaries;
}

export interface SectionCapBuildOptions<Shape extends SectionVoxelShape = SectionVoxelShape> {
  readonly handle: SceneQueryHandle;
  readonly filter: FilterSpec;
  readonly token: RenderStateToken;
  readonly jobId: string;
  readonly resolver?: SectionVoxelResolver<Shape>;
  /** Finite base-mesh owner bounds. Supply for filters such as a standalone maxLayer. */
  readonly sceneBounds?: ClipBounds;
}

export type SectionCapMeshResult = MeshResult & { readonly kind: "section-cap"; readonly chunkKey: null };
export type SectionCapBudget = Readonly<{ maxCells?: number; maxMs?: number }>;
export type SectionCapProgress = Readonly<{ done: boolean; processedCells: number; emittedQuads: number; elapsedMs: number }>;

export class SectionCapBuildSession<Shape extends SectionVoxelShape = SectionVoxelShape> {
  readonly #handle: SceneQueryHandle;
  readonly #token: RenderStateToken;
  readonly #jobId: string;
  readonly #resolver: SectionVoxelResolver<Shape>;
  readonly #filter: FilterSpec;
  readonly #baseFilter: FilterSpec;
  readonly #sceneBounds: ClipBounds | undefined;
  readonly #boundaries: Boundary[];
  readonly #emitted = new Set<string>();
  #pages = new Map<ScenePageKey, MeshBuffers>();
  #boundary = 0;
  #u: number;
  #v: number;
  #quadCount = 0;
  #buildMs = 0;
  #cancelled = false;
  #result: SectionCapMeshResult | null = null;

  constructor({ handle, filter, token, jobId, resolver, sceneBounds }: SectionCapBuildOptions<Shape>) {
    if (!matchesSectionState(handle.token, filter, token)) throw new RangeError("Section cap state does not match its token");
    this.#handle = handle;
    this.#token = { ...token };
    this.#jobId = jobId;
    this.#resolver = sectionVoxelResolver(resolver);
    this.#filter = { ...filter, clipBounds: filter.clipBounds && { ...filter.clipBounds } };
    this.#baseFilter = { ...filter, clipBounds: null };
    this.#sceneBounds = sceneBounds && { ...sceneBounds };
    this.#boundaries = sectionBoundaries(this.#filter.clipBounds, this.#sceneBounds);
    const first = this.#boundaries[0];
    this.#u = first ? first.bounds[minKeys[first.u]] : 0;
    this.#v = first ? first.bounds[minKeys[first.v]] : 0;
  }

  /** A completed result can be installed for the matching job. Clip is presented after the matching frame draws. */
  get result(): SectionCapMeshResult | null { return this.#result; }

  get cancelled(): boolean { return this.#cancelled; }

  cancel(): void {
    this.#cancelled = true;
    this.#result = null;
    this.#discardArrays();
  }

  /** Cells count candidate slots, including air and each visit of an edge or corner. Time is checked between short strips. */
  step({ maxCells = Infinity, maxMs = Infinity }: SectionCapBudget = {}): SectionCapProgress {
    if (this.#cancelled || this.#result) return { done: true, processedCells: 0, emittedQuads: 0, elapsedMs: 0 };
    const start = performance.now();
    const before = this.#quadCount;
    const cellLimit = Math.max(0, Math.floor(maxCells));
    let processedCells = 0;
    while (this.#boundary < this.#boundaries.length && processedCells < cellLimit && maxMs > 0
      && (processedCells === 0 || maxMs === Infinity || performance.now() - start < maxMs)) {
      const { direction, bounds, u, v } = this.#boundaries[this.#boundary];
      const endU = Math.min(bounds[maxKeys[u]], this.#u + Math.min(cellLimit - processedCells, maxMs === Infinity ? 256 : 32) - 1);
      const owners: SceneBlock[] = [];
      this.#handle.forEachInBounds({ ...bounds, [minKeys[u]]: this.#u, [maxKeys[u]]: endU,
        [minKeys[v]]: this.#v, [maxKeys[v]]: this.#v }, owner => owners.push(owner));
      owners.sort((a, b) => a[axes[u]] - b[axes[u]]);
      for (const owner of owners) this.#visit(owner, direction);

      processedCells += endU - this.#u + 1;
      if (endU < bounds[maxKeys[u]]) {
        this.#u = endU + 1;
      } else if (this.#v < bounds[maxKeys[v]]) {
        this.#u = bounds[minKeys[u]];
        this.#v++;
      } else {
        const next = this.#boundaries[++this.#boundary];
        if (next) {
          this.#u = next.bounds[minKeys[next.u]];
          this.#v = next.bounds[minKeys[next.v]];
        }
      }
    }
    if (this.#boundary === this.#boundaries.length) {
      const batches: Batch[] = [];
      for (const page of this.#pages.values()) page.emit(batch => batches.push(batch));
      const summary = summarizeBatches(batches, [], start);
      const job = { key: batches[0]?.key ?? "0,0,0", token: this.#token, jobId: this.#jobId, epoch: 0, kind: "section-cap" } as const;
      this.#result = { ...summary, job, kind: "section-cap", chunkKey: null, jobId: this.#jobId, token: this.#token,
        batches, buildMs: this.#buildMs + summary.buildMs };
      this.#discardArrays();
    }
    const elapsedMs = performance.now() - start;
    this.#buildMs += elapsedMs;
    return { done: this.#result !== null, processedCells, emittedQuads: this.#quadCount - before, elapsedMs };
  }

  #discardArrays() {
    this.#pages.clear();
    this.#emitted.clear();
  }

  #visit(block: SceneBlock, direction: SectionFaceIndex) {
    if (!isBlockVisibleInFilter(block, this.#filter)) return;
    const neighborFor = (index: SectionFaceIndex) => {
      const position = sectionNeighborPosition(block, index);
      if (!isOwnerInsideClip(position, this.#sceneBounds)) return undefined;
      const neighbor = this.#handle.blockAt(position.x, position.y, position.z);
      return neighbor && isBlockVisibleInFilter(neighbor, this.#baseFilter) ? this.#resolver.resolve(neighbor) : undefined;
    };
    const outside = neighborFor(direction);
    if (!outside) return;
    const shape = this.#resolver.resolve(block);
    if (!shape) return;
    const voxel = { block, shape };
    const neighbors = new Map<SectionFaceIndex, Shape | undefined>([[direction, outside]]);
    const baseNeighbor = (index: SectionFaceIndex) => {
      if (!neighbors.has(index)) neighbors.set(index, neighborFor(index));
      return neighbors.get(index);
    };
    const clippedNeighbor = (index: SectionFaceIndex) => isOwnerInsideClip(sectionNeighborPosition(block, index), this.#filter.clipBounds)
      ? baseNeighbor(index) : undefined;
    for (let boxIndex = 0; boxIndex < shape.boxes.length; boxIndex++) {
      for (const faceIndex of sectionFaceIndices) {
        let usesBoundary = false;
        const visibleInBase = this.#resolver.isFaceVisible(voxel, boxIndex, faceIndex, index => {
          if (index === direction) usesBoundary = true;
          return baseNeighbor(index);
        });
        if (visibleInBase || !usesBoundary || !this.#resolver.isFaceVisible(voxel, boxIndex, faceIndex, clippedNeighbor)) continue;
        const key = block.x + "," + block.y + "," + block.z + "," + boxIndex + "," + faceIndex;
        if (this.#emitted.has(key)) continue;
        this.#emitted.add(key);
        const geometry = this.#resolver.faceGeometry(voxel, boxIndex, faceIndex);
        this.#emit(block, geometry, this.#resolver.faceMaterial(voxel, boxIndex, faceIndex, geometry));
      }
    }
  }

  #emit({ x, y, z }: SceneBlock, { vertices, axis, sign }: SectionFaceGeometry, { transparent, tileId, color, uvs }: SectionFaceMaterial) {
    if ((x | 0) !== x || (y | 0) !== y || (z | 0) !== z) throw new RangeError("Section owner exceeds Int32 coordinates");
    if ((tileId >>> 0) !== tileId) throw new RangeError("Section tile ID must be an unsigned 32-bit integer");
    const key = scenePageKey(scenePageCoords(x, y, z));
    let buffers = this.#pages.get(key);
    if (!buffers) this.#pages.set(key, buffers = new MeshBuffers(key));
    buffers.add({ positions: vertices.flat(), uvs: uvs.flat(), direction: axis * 2 + Number(sign < 0),
      tile: tileId, shade: color[0], color }, scenePageLocalIndex(x, y, z), transparent);
    this.#quadCount++;
  }
}

export function buildSectionCapMesh<Shape extends SectionVoxelShape>(options: SectionCapBuildOptions<Shape>): SectionCapMeshResult {
  const session = new SectionCapBuildSession(options);
  session.step();
  return session.result!;
}
