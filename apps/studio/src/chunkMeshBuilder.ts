import type { SceneBlock } from "../../../packages/core/src/index.ts";
import {
  isBlockVisibleInFilter, isMeshResultCurrent, measureMeshResultBytes,
  SCENE_PAGE_SHIFT, SCENE_PAGE_SIZE, scenePageCoordsFromKey, scenePageKey,
  type FilterSpec, type MeshBounds, type MeshBucketBuffers, type MeshResult, type ReadonlyScenePage,
  type RenderStateToken, type ScenePageCoords, type ScenePageKey, type ScenePatchEffects, type SceneQueryHandle,
} from "../../../packages/core/src/renderProtocol.ts";
import type { TemplateAppearance } from "../../../packages/mod-resources/src/block-templates.ts";
import type { BlockPreviewResource } from "../../../packages/mod-resources/src/models.ts";
import {
  emitVoxelFaceQuad, isVoxelAir, isVoxelFaceVisible, resolveVoxelShape, resolveVoxelTemplateShape,
  resolveVoxelTileSpec, voxelFaceNeighborDirection, VOXEL_DIRECTIONS,
  type VoxelBox, type VoxelShape, type VoxelTileSpec,
} from "./buildVoxelFaces.ts";
import type { BuildPosition } from "@voxel/workflow-kernel/buildInspection";

const size = SCENE_PAGE_SIZE;
const shift = SCENE_PAGE_SHIFT;
const last = size - 1;
const row = size + 2;
const layer = row * row;
const offsets = [1, -1, layer, -layer, row, -row];
const maxCachedShapes = 4096;
const origin = { x: 0, y: 0, z: 0 };

export interface ChunkMeshOptions {
  /** Stable IDs within the lifetime of this builder's atlas lineage. */
  readonly resolveTileId: (spec: VoxelTileSpec) => number;
  readonly previews?: ReadonlyMap<string, BlockPreviewResource>;
  readonly resolveTemplate?: (block: SceneBlock) => TemplateAppearance | undefined;
  /** Optional state guard to avoid copying entity bytes for cells without a template. */
  readonly mayHaveTemplate?: (state: string) => boolean;
}

export interface ChunkMeshRequest {
  readonly handle: SceneQueryHandle;
  readonly chunk: ScenePageCoords;
  readonly token: RenderStateToken;
  readonly jobId: string;
  readonly filter?: FilterSpec;
}

export interface ChunkMeshBucket extends MeshBucketBuffers {
  readonly colors: Uint8Array;
  readonly quadCount: number;
  readonly vertexCount: number;
  readonly byteLength: number;
}

export type ChunkMeshResult = Extract<MeshResult, { kind: "chunk-base" }> & {
  readonly opaque: ChunkMeshBucket;
  readonly transparent: ChunkMeshBucket;
  readonly overhangs: readonly Readonly<BuildPosition>[];
};

type Face = {
  readonly part: VoxelBox;
  readonly index: number;
  readonly neighborOffset: number;
  quad?: Quad;
};
type Quad = {
  readonly positions: number[];
  readonly uvs: number[];
  readonly shade: number;
  readonly tile: number;
};
type PreparedVoxel = {
  readonly state: string;
  readonly shape: VoxelShape;
  readonly faces: Face[];
  readonly enclosedByFullNeighbors: boolean;
};

// Test the fast path against the same face rules used for real neighbors.
const opaqueFull: VoxelShape = { id: "", transparent: false, full: true, boxes: [] };

function prepareVoxel(state: string, shape: VoxelShape): PreparedVoxel {
  const faces: Face[] = [];
  for (const part of shape.boxes) {
    for (let index = 0; index < VOXEL_DIRECTIONS.length; index++) {
      if (!isVoxelFaceVisible(shape, part, index)) continue;
      const neighborIndex = voxelFaceNeighborDirection(part, index);
      faces.push({ part, index, neighborOffset: neighborIndex === undefined ? 0 : offsets[neighborIndex] });
    }
  }
  const enclosedByFullNeighbors = faces.every(({ part, index, neighborOffset }) =>
    neighborOffset !== 0 && !isVoxelFaceVisible(shape, part, index, opaqueFull));
  return { state, shape, faces, enclosedByFullNeighbors };
}

function verifyRevision(handle: SceneQueryHandle, token: RenderStateToken) {
  if (!isMeshResultCurrent(token, { kind: "chunk-base", token: { ...token, ...handle.token } })) {
    throw new Error("Chunk mesh token does not match the scene query revision");
  }
}

class Bucket {
  readonly faces: Quad[] = [];
  readonly cells: number[] = [];
  wideTiles = false;

  add(quad: Quad, cell: number) {
    this.faces.push(quad);
    this.cells.push(cell);
    this.wideTiles ||= quad.tile > 0xffff;
  }

  finish({ x, y, z }: BuildPosition, min: number[], max: number[]): ChunkMeshBucket {
    const quadCount = this.faces.length;
    const vertexCount = quadCount * 4;
    const positions = new Float32Array(vertexCount * 3);
    const colors = new Uint8Array(vertexCount * 3);
    const uvs = new Float32Array(vertexCount * 2);
    const tileIds = this.wideTiles ? new Uint32Array(vertexCount) : new Uint16Array(vertexCount);
    const ownerCoords = new Int32Array(vertexCount * 3);
    const indices = new Uint32Array(quadCount * 6);

    for (let face = 0; face < quadCount; face++) {
      const quad = this.faces[face];
      const cell = this.cells[face];
      const ox = x + (cell & last);
      const oy = y + (cell >> (2 * shift));
      const oz = z + ((cell >> shift) & last);
      const first = face * 4;
      const start = first * 3;
      const index = face * 6;
      indices[index] = first;
      indices[index + 1] = first + 1;
      indices[index + 2] = first + 2;
      indices[index + 3] = first;
      indices[index + 4] = first + 2;
      indices[index + 5] = first + 3;
      colors.fill(quad.shade, start, start + 12);
      tileIds.fill(quad.tile, first, first + 4);
      uvs.set(quad.uvs, first * 2);
      for (let p = 0; p < 12; p += 3) {
        const dest = start + p;
        ownerCoords[dest] = ox;
        ownerCoords[dest + 1] = oy;
        ownerCoords[dest + 2] = oz;
        const vx = positions[dest] = Math.fround(quad.positions[p] + ox);
        const vy = positions[dest + 1] = Math.fround(quad.positions[p + 1] + oy);
        const vz = positions[dest + 2] = Math.fround(quad.positions[p + 2] + oz);
        min[0] = Math.min(min[0], vx); max[0] = Math.max(max[0], vx);
        min[1] = Math.min(min[1], vy); max[1] = Math.max(max[1], vy);
        min[2] = Math.min(min[2], vz); max[2] = Math.max(max[2], vz);
      }
    }
    const byteLength = positions.byteLength + colors.byteLength + uvs.byteLength
      + tileIds.byteLength + ownerCoords.byteLength + indices.byteLength;
    return { positions, colors, uvs, tileIds, ownerCoords, indices, quadCount, vertexCount, byteLength };
  }
}

/** Builds one page and its six face-adjacent halo slices. All inputs are read synchronously. */
export class ChunkMeshBuilder {
  readonly #options: ChunkMeshOptions;
  readonly #shapes = new Map<string, VoxelShape>();
  readonly #prepared = new Map<string, PreparedVoxel | undefined>();
  #templates = new WeakMap<TemplateAppearance, Map<string, PreparedVoxel | undefined>>();
  #materialVersion?: number;
  #projectId?: string;

  constructor(options: ChunkMeshOptions) {
    this.#options = options;
  }

  readonly #shapeFor = (state: string) => {
    let shape = this.#shapes.get(state);
    if (!shape) {
      shape = resolveVoxelShape(state, this.#options.previews);
      this.#shapes.set(state, shape);
    }
    return shape;
  };

  #prepareState(state: string) {
    if (this.#prepared.has(state)) return this.#prepared.get(state);
    const prepared = isVoxelAir(state) ? undefined : prepareVoxel(state, this.#shapeFor(state));
    this.#prepared.set(state, prepared);
    return prepared;
  }

  #prepareTemplate(state: string, appearance: TemplateAppearance) {
    let states = this.#templates.get(appearance);
    if (!states) this.#templates.set(appearance, states = new Map());
    if (states.has(state)) return states.get(state);
    const shape = resolveVoxelTemplateShape(this.#shapeFor(state), appearance, this.#shapeFor);
    const prepared = shape && prepareVoxel(state, shape);
    states.set(state, prepared);
    return prepared;
  }

  #quad({ state, shape }: PreparedVoxel, face: Face): Quad {
    if (face.quad) return face.quad;
    const { part, index } = face;
    const tile = this.#options.resolveTileId(resolveVoxelTileSpec(state, shape, part, index));
    if (!Number.isInteger(tile) || tile < 0 || tile > 0xffffffff) throw new RangeError("Logical tile ID must fit in uint32");
    const positions: number[] = [];
    const uvs: number[] = [];
    let shade = 0;
    emitVoxelFaceQuad(shape, part, index, origin, (x, y, z, light, u, v) => {
      positions.push(x, y, z);
      uvs.push(u, v);
      shade = light;
    });
    return face.quad = { positions, uvs, shade, tile };
  }

  build({ handle, chunk, filter, token, jobId }: ChunkMeshRequest): ChunkMeshResult {
    const start = performance.now();
    verifyRevision(handle, token);
    if (token.projectId !== this.#projectId || token.materialVersion !== this.#materialVersion || this.#shapes.size > maxCachedShapes) {
      this.#shapes.clear();
      this.#prepared.clear();
      this.#templates = new WeakMap();
      this.#projectId = token.projectId;
      this.#materialVersion = token.materialVersion;
    }
    const world = { x: chunk.px * size, y: chunk.py * size, z: chunk.pz * size };
    const page = handle.pageAt(chunk.px, chunk.py, chunk.pz);
    const opaque = new Bucket();
    const transparent = new Bucket();
    const overhangs: BuildPosition[] = [];

    if (page) {
      if (world.x !== (world.x | 0) || world.y !== (world.y | 0) || world.z !== (world.z | 0)) {
        throw new RangeError("Chunk owners must fit in signed int32");
      }
      const mask = filter && (filter.include.length || filter.exclude.length) ? { ...filter, clipBounds: null } : undefined;
      // Zero is air. Negative entries denote full opaque neighbors, whose ID still indexes the prepared voxel.
      const grid = new Int32Array(layer * row);
      const voxels: (PreparedVoxel | undefined)[] = [undefined];
      const codes = new Map<PreparedVoxel, number>();
      const { resolveTemplate, mayHaveTemplate } = this.#options;

      const load = (source: ReadonlyScenePage, dx: number, dy: number, dz: number) => {
        const palette: (number | undefined)[] = [0];
        const dynamic = new Map<number, PreparedVoxel>();
        const sx = dx * size, sy = dy * size, sz = dz * size;
        const x0 = dx < 0 ? last : 0, x1 = dx > 0 ? 0 : last;
        const y0 = dy < 0 ? last : 0, y1 = dy > 0 ? 0 : last;
        const z0 = dz < 0 ? last : 0, z1 = dz > 0 ? 0 : last;
        const codeFor = (voxel: PreparedVoxel) => {
          let code = codes.get(voxel);
          if (code === undefined) {
            code = voxels.length;
            if (voxel.shape.full && !voxel.shape.transparent) code = -code;
            voxels.push(voxel);
            codes.set(voxel, code);
          }
          return code;
        };
        for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) {
          const src = ((y * size) + z) * size;
          let dst = (sy + y + 1) * layer + (sz + z + 1) * row + sx + x0 + 1;
          for (let x = x0; x <= x1; x++, dst++) {
            const cell = src + x;
            const id = source.stateIdAt(cell);
            let code = palette[id];
            if (code === undefined) {
              let voxel = dynamic.get(id);
              if (!voxel) {
                const state = source.stateForId(id)!;
                voxel = this.#prepareState(state);
                if (!voxel || !mask && (!resolveTemplate || mayHaveTemplate?.(state) === false)) {
                  grid[dst] = palette[id] = voxel ? codeFor(voxel) : 0;
                  continue;
                }
                dynamic.set(id, voxel);
              }
              const block = { x: world.x + sx + x, y: world.y + sy + y, z: world.z + sz + z, state: voxel.state };
              if (mask && !isBlockVisibleInFilter(block, mask)) continue;
              if (resolveTemplate && mayHaveTemplate?.(voxel.state) !== false) {
                const appearance = resolveTemplate(source.blockAt(cell)!);
                if (appearance) voxel = this.#prepareTemplate(voxel.state, appearance);
              }
              code = voxel ? codeFor(voxel) : 0;
            }
            grid[dst] = code;
          }
        }
      };

      load(page, 0, 0, 0);
      for (const { axis, sign } of VOXEL_DIRECTIONS) {
        const dx = axis === 0 ? sign : 0, dy = axis === 1 ? sign : 0, dz = axis === 2 ? sign : 0;
        const neighbor = handle.pageAt(chunk.px + dx, chunk.py + dy, chunk.pz + dz);
        if (neighbor) load(neighbor, dx, dy, dz);
      }

      for (let y = 0; y < size; y++) for (let z = 0; z < size; z++) {
        const src = ((y * size) + z) * size;
        let at = (y + 1) * layer + (z + 1) * row + 1;
        for (let x = 0; x < size; x++, at++) {
          const code = grid[at];
          if (!code) continue;
          const voxel = voxels[Math.abs(code)]!;
          if (voxel.shape.extendsCell) overhangs.push({ x: world.x + x, y: world.y + y, z: world.z + z });
          if (voxel.enclosedByFullNeighbors && (
            grid[at + 1] & grid[at - 1] & grid[at + layer] & grid[at - layer] & grid[at + row] & grid[at - row]
          ) < 0) continue;
          for (const face of voxel.faces) {
            if (face.neighborOffset !== 0) {
              const neighbor = voxels[Math.abs(grid[at + face.neighborOffset])];
              if (neighbor && !isVoxelFaceVisible(voxel.shape, face.part, face.index, neighbor.shape)) continue;
            }
            const bucket = (face.part.material?.transparent ?? voxel.shape.transparent) ? transparent : opaque;
            bucket.add(this.#quad(voxel, face), src + x);
          }
        }
      }
    }

    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    const buckets = { opaque: opaque.finish(world, min, max), transparent: transparent.finish(world, min, max) };
    const bounds: MeshBounds | null = min[0] === Infinity ? null : {
      min: { x: min[0], y: min[1], z: min[2] }, max: { x: max[0], y: max[1], z: max[2] },
    };
    return {
      kind: "chunk-base", chunkKey: scenePageKey(chunk), token, jobId, ...buckets, bounds, overhangs,
      byteLength: measureMeshResultBytes(buckets), buildMs: performance.now() - start,
    };
  }
}

export interface ChunkMeshUpdate {
  /** Dirty or cold page keys considered, including pages removed from the cache. */
  readonly visitedPages: readonly ScenePageKey[];
  /** Actual nonempty source pages meshed, even if their visible output is empty. */
  readonly rebuiltPages: readonly ScenePageKey[];
  readonly removedPages: readonly ScenePageKey[];
}

/** Tracks installed page results and promotes unchanged geometry to the current render token on read. */
export class ChunkMeshStore {
  #builder: ChunkMeshBuilder;
  #pages = new Map<ScenePageKey, ChunkMeshResult>();
  #token?: RenderStateToken;
  #filter?: FilterSpec;
  #job = 0;

  constructor(builder: ChunkMeshBuilder) {
    this.#builder = builder;
  }

  get token() { return this.#token; }
  get size() { return this.#pages.size; }

  get(key: ScenePageKey): ChunkMeshResult | undefined {
    const result = this.#pages.get(key);
    return result && (result.token === this.#token ? result : { ...result, token: this.#token! });
  }

  *entries(): IterableIterator<[ScenePageKey, ChunkMeshResult]> {
    for (const key of this.#pages.keys()) yield [key, this.get(key)!];
  }

  /** Use for a new source or whenever base masks or material resources change. */
  coldLoad(handle: SceneQueryHandle, token: RenderStateToken, filter?: FilterSpec): ChunkMeshUpdate {
    verifyRevision(handle, token);
    const pages = new Map<ScenePageKey, ChunkMeshResult>();
    for (const key of handle.pageKeys()) pages.set(key, this.#build(handle, key, token, filter));
    const removedPages = [...this.#pages.keys()].filter(key => !pages.has(key));
    this.#pages = pages;
    this.#token = token;
    this.#filter = filter;
    const rebuiltPages = [...pages.keys()];
    return { visitedPages: rebuiltPages, rebuiltPages, removedPages };
  }

  /** Publish a continuous page-index patch, including empty effects from metadata-only advances. */
  applyPatch(handle: SceneQueryHandle, effects: ScenePatchEffects, token: RenderStateToken, builder = this.#builder): ChunkMeshUpdate {
    verifyRevision(handle, token);
    this.#requireSameBase(token);
    const visitedPages = [...new Set(effects.dirtyPages)];
    const rebuilt: ChunkMeshResult[] = [];
    const removedPages: ScenePageKey[] = [];
    for (const key of visitedPages) {
      const { px, py, pz } = scenePageCoordsFromKey(key);
      if (handle.pageAt(px, py, pz)) rebuilt.push(this.#build(handle, key, token, this.#filter, builder));
      else if (this.#pages.has(key)) removedPages.push(key);
    }
    this.#builder = builder;
    for (const key of removedPages) this.#pages.delete(key);
    for (const result of rebuilt) this.#pages.set(result.chunkKey, result);
    this.#token = token;
    return { visitedPages, rebuiltPages: rebuilt.map(result => result.chunkKey), removedPages };
  }

  /** For clip, atlas, shadow, display or camera updates with the same scene revision and base masks. */
  updateView(token: RenderStateToken): void {
    const previous = this.#requireSameBase(token);
    const expected = { ...token, filterKey: previous.filterKey, filterVersion: previous.filterVersion };
    if (!isMeshResultCurrent(expected, { kind: "chunk-base", token: previous })) {
      throw new Error("Scene revision changed: publish its patch or cold-load the chunk store");
    }
    this.#token = token;
  }

  /** Use the current pending job ID for this page when installing a result from an external queue. */
  acceptResult(result: ChunkMeshResult, expectedJobId: string): boolean {
    if (!this.#token || result.jobId !== expectedJobId || !isMeshResultCurrent(this.#token, result)) return false;
    this.#pages.set(result.chunkKey, result);
    return true;
  }

  #requireSameBase(token: RenderStateToken) {
    const previous = this.#token;
    if (!previous || previous.projectId !== token.projectId || previous.materialVersion !== token.materialVersion) {
      throw new Error("Cold-load the chunk store for this project and material version");
    }
    return previous;
  }

  #build(handle: SceneQueryHandle, key: ScenePageKey, token: RenderStateToken, filter?: FilterSpec, builder = this.#builder) {
    return builder.build({ handle, chunk: scenePageCoordsFromKey(key), filter, token, jobId: `chunk-${++this.#job}` });
  }
}
