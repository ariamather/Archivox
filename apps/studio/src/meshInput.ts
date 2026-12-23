import {
  isBlockVisibleInFilter, isOwnerInsideClip, sameSceneRevision, scenePageCoordsFromKey,
  SCENE_PAGE_SIZE, SCENE_PAGE_VOLUME,
  type ClipBounds, type FilterSpec, type JobKey, type ReadonlyScenePage, type SceneQueryHandle,
} from "../../../packages/core/src/renderProtocol.ts";
import type { SceneBlock } from "../../../packages/core/src/index.ts";
import type { TemplateAppearance } from "../../../packages/mod-resources/src/block-templates.ts";
import type { BlockPreviewResource } from "../../../packages/mod-resources/src/models.ts";
import {
  emitVoxelFaceQuad, isVoxelAir, isVoxelFaceVisible, matchesSectionState, resolveVoxelFaceDirection,
  resolveVoxelShape, resolveVoxelTemplateShape, resolveVoxelTileSpec, voxelFaceNeighborDirection, VOXEL_DIRECTIONS,
  type VoxelBox, type VoxelShape, type VoxelTileSpec,
} from "./voxelFaces.ts";
import { prepareMesh, type Quad } from "./meshBuffers.ts";

export interface ChunkMeshOptions {
  readonly greedy?: boolean;
  /** Stable IDs within the lifetime of this builder's atlas lineage. */
  readonly resolveTileId: (spec: VoxelTileSpec) => number;
  readonly previews?: ReadonlyMap<string, BlockPreviewResource>;
  readonly resolveTemplate?: (block: SceneBlock) => TemplateAppearance | undefined;
  readonly mayHaveTemplate?: (state: string) => boolean;
  /** A fixed template snapshot can look up a page slot before copying its entity. */
  readonly resolvePageTemplate?: (page: ReadonlyScenePage, index: number, state: string) => TemplateAppearance | undefined;
}

type Occluder = Pick<VoxelShape, "id" | "transparent" | "full" | "octants" | "opaqueOctants" | "octantMaterials" | "extendsCell">;
export type BakedFace = {
  quad: Quad;
  part: Pick<VoxelBox, "min" | "max"> & { material?: Pick<NonNullable<VoxelBox["material"]>, "id" | "transparent"> };
  direction: number;
  neighbor?: number;
  hiddenByFullNeighbor: boolean;
  authored: boolean;
  transparent: boolean;
};
type BakedVoxel = { shape: Occluder; faces?: readonly BakedFace[]; enclosedByFullNeighbors?: boolean };

export interface MeshInput {
  readonly job: JobKey;
  readonly maxQuads?: number;
  /** 4096 center IDs followed by six 256-ID slices in VOXEL_DIRECTIONS order. */
  readonly ids: Int16Array<ArrayBuffer>;
  readonly special?: Uint8Array<ArrayBuffer>;
  /** Zero is air. Negative IDs refer to the same dictionary and flag full opaque shapes. */
  readonly voxels: readonly (BakedVoxel | undefined)[];
  readonly clip?: ClipBounds;
  readonly byteLength: number;
}

const size = SCENE_PAGE_SIZE, last = size - 1, area = size * size;
const axes = ["x", "y", "z"] as const;
const zero = { x: 0, y: 0, z: 0 };
const opaqueFull: VoxelShape = { id: "", transparent: false, full: true, boxes: [] };
const bakeCaches = new WeakMap<ChunkMeshOptions, MeshBaker>();

function bakeFaces(state: string, shape: VoxelShape, resolveTileId: ChunkMeshOptions["resolveTileId"], greedy = true): BakedFace[] {
  const faces: BakedFace[] = [];
  for (const part of shape.boxes) {
    for (let index = 0; index < VOXEL_DIRECTIONS.length; index++) {
      if (!isVoxelFaceVisible(shape, part, index)) continue;
      const neighbor = voxelFaceNeighborDirection(part, index);
      const positions: number[] = [], uvs: number[] = [];
      let shade = 0;
      emitVoxelFaceQuad(shape, part, index, zero, (x, y, z, light, u, v) => {
        positions.push(x, y, z);
        uvs.push(u, v);
        shade = light;
      });
      const repeat = greedy && !!shape.full && !shape.transparent && shape.axis === undefined && shape.boxes.length === 1
        && !part.material && !part.faces && !part.complex && !part.uvOffset && !part.faceMask && !shape.extendsCell
        && part.min.every(v => v === 0) && part.max.every(v => v === 1) && !state.includes("copycat");
      const { min, max, material } = part;
      const { axis, sign } = resolveVoxelFaceDirection(part, index);
      let tile: number | undefined;
      faces.push({ part: { min: [...min], max: [...max], material: material && { id: material.id, transparent: material.transparent } },
        direction: index, neighbor,
        hiddenByFullNeighbor: neighbor !== undefined && !isVoxelFaceVisible(shape, part, index, opaqueFull),
        authored: Boolean(part.faces?.[index] && !material), transparent: material?.transparent ?? shape.transparent,
        quad: { positions, uvs, shade, direction: axis * 2 + Number(sign < 0), customUV: !!part.faces, repeat,
          get tile() {
            if (tile !== undefined) return tile;
            const id = resolveTileId(resolveVoxelTileSpec(state, shape, part, index));
            if ((id >>> 0) !== id) throw new RangeError("Logical tile ID must fit in uint32");
            return tile = id;
          } } });
    }
  }
  return faces;
}

class MeshBaker {
  readonly #options: ChunkMeshOptions;
  readonly #states = new Map<string, VoxelShape | undefined>();
  #templates = new WeakMap<TemplateAppearance, Map<string, VoxelShape | undefined>>();
  #faces = new WeakMap<VoxelShape, readonly BakedFace[]>();
  #token?: JobKey["token"];

  constructor(options: ChunkMeshOptions) { this.#options = options; }

  #shape = (state: string) => {
    let shape = this.#states.get(state);
    if (shape || this.#states.has(state)) return shape;
    shape = isVoxelAir(state) ? undefined : resolveVoxelShape(state, this.#options.previews);
    this.#states.set(state, shape);
    return shape;
  };

  #withTemplate(shape: VoxelShape, state: string, appearance: TemplateAppearance) {
    let states = this.#templates.get(appearance);
    if (!states) this.#templates.set(appearance, states = new Map());
    if (states.has(state)) return states.get(state);
    const result = resolveVoxelTemplateShape(shape, appearance, material => this.#shape(material) ?? resolveVoxelShape(material));
    states.set(state, result);
    return result;
  }

  snapshot(handle: SceneQueryHandle, job: JobKey, filter?: FilterSpec, sceneBounds?: ClipBounds, eager = true): MeshInput {
    const { token, kind } = job;
    if (!sameSceneRevision(handle.token, token) || kind === "section-cap" && (!filter || !matchesSectionState(handle.token, filter, token))) {
      throw new Error("Mesh job does not match the scene query revision or section filter");
    }
    if (token.projectId !== this.#token?.projectId || token.materialVersion !== this.#token.materialVersion || this.#states.size > 4096) {
      this.#states.clear();
      this.#templates = new WeakMap();
      this.#faces = new WeakMap();
      this.#token = token;
    }
    const { px, py, pz } = scenePageCoordsFromKey(job.key);
    const page = handle.pageAt(px, py, pz);
    const clip = kind === "section-cap" ? filter?.clipBounds ?? undefined : undefined;
    const hasWork = page && (kind === "chunk-base" || clip);
    const ids = new Int16Array(hasWork ? SCENE_PAGE_VOLUME + 6 * area : 0);
    const voxels: (BakedVoxel | undefined)[] = [undefined];
    const codes = new Map<VoxelShape, number>();
    let special: MeshInput["special"];
    // Charge the clone's arrays and conservative space for its small objects, strings and numbers.
    let byteLength = ids.byteLength + 512 + 2 * (job.jobId.length + job.key.length + token.projectId.length +
      token.filterKey.length + token.clipKey.length + (job.contentId?.length ?? 0));
    const { resolveTileId, mayHaveTemplate, resolveTemplate, resolvePageTemplate } = this.#options;
    const world = { x: px * size, y: py * size, z: pz * size };
    const mask = filter && (filter.include.length || filter.exclude.length) ? { ...filter, clipBounds: null } : undefined;
    const limit = clip && sceneBounds;
    const codeFor = (shape: VoxelShape, state: string, center: boolean) => {
      let code = codes.get(shape);
      if (code !== undefined) return code;
      code = voxels.length * (shape.full && !shape.transparent ? -1 : 1);
      const { id, transparent, full, octants, opaqueOctants, octantMaterials, extendsCell } = shape;
      let faces: readonly BakedFace[] | undefined;
      if (center) {
        faces = this.#faces.get(shape);
        if (!faces) this.#faces.set(shape, faces = bakeFaces(state, shape, resolveTileId, this.#options.greedy));
        if (eager) faces = faces.map(face => ({ ...face, quad: { ...face.quad } }));
      }
      byteLength += 192 + 2 * id.length + (octantMaterials?.reduce((sum, id) => sum + 16 + 2 * (id?.length ?? 0), 0) ?? 0);
      if (faces) for (const { part } of faces) byteLength += 672 + 2 * (part.material?.id.length ?? 0);
      voxels.push({ shape: { id, transparent, full, octants, opaqueOctants, octantMaterials: octantMaterials?.slice(), extendsCell }, faces,
        enclosedByFullNeighbors: faces?.every(face => face.hiddenByFullNeighbor) });
      codes.set(shape, code);
      return code;
    };

    const load = (source: ReadonlyScenePage, direction?: number) => {
      const face = direction === undefined ? undefined : VOXEL_DIRECTIONS[direction];
      const center = direction === undefined;
      const checkEntities = center && source.hasEntities !== false;
      const sx = (source.px - px) * size, sy = (source.py - py) * size, sz = (source.pz - pz) * size;
      const edge = face?.sign === -1 ? last : 0;
      const copied = source.copyStateIds?.(face && axes[face.axis], face && (face.sign === 1 ? -1 : 1));
      const fixed = [0, 0, 0];
      if (face) fixed[face.axis] = edge;
      const end = [last, last, last];
      if (face) end[face.axis] = edge;
      const palette: (number | undefined)[] = [0];
      const states: (string | undefined)[] = [];
      const templates: (boolean | undefined)[] = [];
      let read = 0, dst = direction === undefined ? 0 : SCENE_PAGE_VOLUME + direction * area;
      for (let y = fixed[1]; y <= end[1]; y++) for (let z = fixed[2]; z <= end[2]; z++) {
        for (let x = fixed[0]; x <= end[0]; x++, read++, dst++) {
          const cell = (y * size + z) * size + x;
          const id = copied?.[read] ?? source.stateIdAt(cell);
          let code = palette[id];
          if (code === undefined) {
            const state = states[id] ??= source.stateForId(id)!;
            const block = { x: world.x + sx + x, y: world.y + sy + y, z: world.z + sz + z, state };
            if ((limit && !isOwnerInsideClip(block, limit)) || (mask && !isBlockVisibleInFilter(block, mask))) continue;
            let shape = this.#shape(state);
            const needsTemplate = templates[id] ??= Boolean((resolveTemplate || resolvePageTemplate) && mayHaveTemplate?.(state) !== false);
            if (shape && needsTemplate) {
              const appearance = resolvePageTemplate ? resolvePageTemplate(source, cell, state) : resolveTemplate!(source.blockAt(cell)!);
              if (appearance) shape = this.#withTemplate(shape, state, appearance);
            }
            code = shape ? codeFor(shape, state, center) : 0;
            if (!needsTemplate && !mask && !limit) palette[id] = code;
          }
          ids[dst] = code;
          if (checkEntities && code && source.entityByteLengthAt?.(cell)) {
            special ??= new Uint8Array(SCENE_PAGE_VOLUME);
            special[cell] = 1;
          }
        }
      }
    };

    if (hasWork) {
      if (world.x !== (world.x | 0) || world.y !== (world.y | 0) || world.z !== (world.z | 0)) {
        throw new RangeError("Chunk owners must fit in signed int32");
      }
      load(page);
      VOXEL_DIRECTIONS.forEach(({ axis, sign }, direction) => {
        const neighbor = handle.pageAt(px + (axis === 0 ? sign : 0), py + (axis === 1 ? sign : 0), pz + (axis === 2 ? sign : 0));
        if (neighbor) load(neighbor, direction);
      });
      if (!sameSceneRevision(handle.token, token)) throw new Error("Scene query changed during mesh snapshot");
    }
    return { job: { ...job, token: { ...token } }, ids, special, voxels, clip, byteLength: byteLength + (special?.byteLength ?? 0) };
  }
}

function bakerFor(options: ChunkMeshOptions) {
  let baker = bakeCaches.get(options);
  if (!baker) bakeCaches.set(options, baker = new MeshBaker(options));
  return baker;
}

/** Read the fixed query on the caller and transfer only newly owned IDs and baked appearance. */
export function snapshot(handle: SceneQueryHandle, job: JobKey, options: ChunkMeshOptions, filter?: FilterSpec, sceneBounds?: ClipBounds): MeshInput {
  return bakerFor(options).snapshot(handle, job, filter, sceneBounds);
}

/** Retain the historic first-visible tile allocation order for synchronous callers. */
export function buildChunk(handle: SceneQueryHandle, job: JobKey, options: ChunkMeshOptions, filter?: FilterSpec) {
  return prepareMesh(bakerFor(options).snapshot(handle, job, filter, undefined, false)).finish();
}
