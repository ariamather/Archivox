import {
  isOwnerInsideClip, measureBatchBytes, scenePageCoordsFromKey, SCENE_PAGE_SIZE, SCENE_PAGE_VOLUME,
  type Batch, type Layout, type MeshSummary, type Packed, type MeshResult, type ScenePageKey,
} from "../../../packages/core/src/renderProtocol.ts";
import type { MeshInput } from "./meshInput.ts";
import { isVoxelFaceOccluded } from "./voxelOcclusion.ts";
import { VOXEL_DIRECTIONS } from "./voxelFaces.ts";

export interface Quad {
  positions: readonly number[];
  uvs: readonly number[];
  shade: number;
  color?: readonly number[];
  tile: number;
  direction: number;
  customUV?: boolean;
  repeat?: boolean;
}

type Face = { quad: Quad; cell: number; width: number; height: number };
const axes = ["x", "y", "z"] as const;
const local = (cell: number) => [cell & 15, cell >> 8, (cell >> 4) & 15];
const tangents = [[1, 2], [0, 2], [0, 1]];
const quantize = (value: number) => Math.round(value * 2048);
const compact = (value: number) => {
  const q = quantize(value);
  return q >= 0 && q <= 65535 && q / 2048 === value;
};

function layoutOf({ quad, cell }: Face, origin: number[]): Layout {
  const { color, tile, customUV, positions, uvs } = quad;
  if (tile > 65535 || customUV || color && (color[0] !== color[1] || color[0] !== color[2])) return "E32";
  if (quad.repeat && origin.every(n => Math.abs(n) < 0x1000000)) return "P16";
  for (const uv of uvs) if (!compact(Math.fround(uv))) return "E32";
  const owner = local(cell);
  for (let i = 0; i < 12; i++) {
    const axis = i % 3;
    const world = Math.fround(positions[i] + (owner[axis] + origin[axis]));
    if (!compact(world - origin[axis] + 8)) return "E32";
  }
  return "P16";
}

function pack(faces: Face[], layout: Layout, key: ScenePageKey, bucket: Batch["bucket"], ordinal: number, origin: number[]): Batch {
  const quadCount = faces.length;
  const n = quadCount * 4;
  const packed: Packed = layout === "P16"
    ? { layout, a: new Uint16Array(n * 4), b: new Uint16Array(n * 4) }
    : { layout, xyzuv: new Float32Array(n * 5), tileColor: new Uint32Array(n * 2), metaFlags: new Uint16Array(n * 2) };
  const indices = new Uint16Array(quadCount * 6);
  const centers = bucket === "transparent" ? new Float32Array(quadCount * 3) : undefined;
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < quadCount; i++) {
    const { cell, quad, width, height } = faces[i];
    const { direction, tile, shade, color, positions, uvs } = quad;
    const owner = local(cell);
    const normal = direction >> 1;
    const [a, b] = tangents[normal];
    const meta = (color?.[0] ?? shade) | (width - 1) << 8 | (height - 1) << 12;
    const flags = cell | direction << 12 | (width === 1 && height === 1 ? 0x8000 : 0);
    const rgba = color ? color[0] | color[1] << 8 | color[2] << 16 | 0xff000000 : shade * 0x010101 | 0xff000000;
    const first = i * 4;
    const j = i * 6;
    indices[j] = indices[j + 3] = first;
    indices[j + 1] = first + 1;
    indices[j + 2] = indices[j + 4] = first + 2;
    indices[j + 5] = first + 3;
    for (let k = 0; k < 4; k++) {
      const v = first + k;
      for (let axis = 0; axis < 3; axis++) {
        const scale = axis === a ? width : axis === b ? height : 1;
        const value = Math.fround(positions[k * 3 + axis] * scale + (owner[axis] + origin[axis]));
        min[axis] = Math.min(min[axis], value);
        max[axis] = Math.max(max[axis], value);
        if (centers) centers[i * 3 + axis] += value * 0.25;
        if (packed.layout === "P16") packed.a[v * 4 + axis] = quantize(value - origin[axis] + 8);
        else packed.xyzuv[v * 5 + axis] = value;
      }
      // Canonical procedural UVs run along Z/Y for X faces, X/Z for Y, X/Y for Z.
      const u = Math.fround(uvs[k * 2] * (normal === 0 ? height : width));
      const t = Math.fround(uvs[k * 2 + 1] * (normal === 0 ? width : height));
      if (packed.layout === "P16") {
        packed.a[v * 4 + 3] = quantize(u);
        packed.b[v * 4] = quantize(t);
        packed.b[v * 4 + 1] = tile;
        packed.b[v * 4 + 2] = meta;
        packed.b[v * 4 + 3] = flags;
      } else {
        packed.xyzuv[v * 5 + 3] = u;
        packed.xyzuv[v * 5 + 4] = t;
        packed.tileColor[v * 2] = tile;
        packed.tileColor[v * 2 + 1] = rgba;
        packed.metaFlags[v * 2] = meta;
        packed.metaFlags[v * 2 + 1] = flags;
      }
    }
  }
  const bounds = { min: { x: min[0], y: min[1], z: min[2] }, max: { x: max[0], y: max[1], z: max[2] } };
  const data = { ...packed, indices, centers };
  return { ...data, key, bucket, ordinal, bounds, quadCount, byteLength: measureBatchBytes(data) };
}

/** Entries share a Quad only when baked from the same state, face, tile and UV basis. */
function greedy(mask: (Face | undefined)[]) {
  for (let i = 0; i < 256; i++) {
    const face = mask[i];
    if (!face) continue;
    let w = 1, h = 1;
    while ((i & 15) + w < 16 && mask[i + w]?.quad === face.quad) w++;
    rows: while (i + h * 16 < 256) {
      for (let x = 0; x < w; x++) if (mask[i + h * 16 + x]?.quad !== face.quad) break rows;
      h++;
    }
    face.width = w;
    face.height = h;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (!x && !y) continue;
      const at = i + y * 16 + x;
      mask[at]!.width = 0;
      mask[at] = undefined;
    }
  }
}

export class MeshBuffers {
  readonly #faces = { opaque: [] as Face[], transparent: [] as Face[] };
  readonly #planes = new Map<number, (Face | undefined)[]>();
  readonly #key: ScenePageKey;

  readonly #origin: number[];
  constructor(key: ScenePageKey, pageLocal = false) {
    this.#key = key;
    const { px,py,pz } = scenePageCoordsFromKey(key);
    this.#origin = pageLocal ? [0,0,0] : [px*16,py*16,pz*16];
  }

  add(quad: Quad, cell: number, transparent: boolean) {
    if ((quad.tile >>> 0) !== quad.tile) throw new RangeError("Logical tile ID must fit in uint32");
    const face = { quad, cell, width: 1, height: 1 };
    this.#faces[transparent ? "transparent" : "opaque"].push(face);
    if (!quad.repeat || transparent) return;
    const xyz = local(cell);
    const axis = quad.direction >> 1;
    const [a, b] = tangents[axis];
    const plane = quad.direction * 16 + xyz[axis];
    let mask = this.#planes.get(plane);
    if (!mask) this.#planes.set(plane, mask = new Array(256));
    mask[xyz[a] + xyz[b] * 16] = face;
  }

  #merge() {
    for (const mask of this.#planes.values()) greedy(mask);
    this.#planes.clear();
  }

  emit(emit: (batch: Batch) => void, limit = 4096, stop: () => boolean = () => false) {
    const origin = this.#origin;
    this.#merge();
    let ordinal = 0;
    const capacity = Math.min(16383, Math.max(1, Math.floor(limit)));
    for (const bucket of ["opaque", "transparent"] as const) {
      let slice: Face[] = [];
      let layout: Layout = "P16";
      for (const face of this.#faces[bucket]) {
        if (!face.width) continue;
        const next = layoutOf(face, origin);
        if (slice.length && (slice.length >= capacity || layout !== next)) {
          emit(pack(slice, layout, this.#key, bucket, ordinal++, origin));
          if (stop()) return;
          slice = [];
        }
        layout = next;
        slice.push(face);
      }
      if (slice.length && !stop()) emit(pack(slice, layout, this.#key, bucket, ordinal++, origin));
    }
  }

  /** Exact transfer bytes after greedy merging, without allocating any output arrays. */
  measure(): number {
    const origin = this.#origin;
    this.#merge();
    let bytes = 0;
    for (const bucket of ["opaque", "transparent"] as const) {
      for (const face of this.#faces[bucket]) {
        if (face.width) bytes += (layoutOf(face, origin) === "P16" ? 76 : 140) + (bucket === "transparent" ? 12 : 0);
      }
    }
    return bytes;
  }
}

function batchSummary(overhangs: MeshSummary["overhangs"], start: number, localKey?: ScenePageKey) {
  const tiles = new Set<number>();
  const layoutQuads = { P16: 0, E32: 0 };
  let byteLength = 0;
  const min = { x: Infinity, y: Infinity, z: Infinity }, max = { x: -Infinity, y: -Infinity, z: -Infinity };
  function add(batch: Batch) {
    layoutQuads[batch.layout] += batch.quadCount;
    byteLength += batch.byteLength;
    for (const axis of axes) {
      min[axis] = Math.min(min[axis], batch.bounds.min[axis]);
      max[axis] = Math.max(max[axis], batch.bounds.max[axis]);
    }
    for (let i = 0; i < batch.quadCount; i++) tiles.add(batch.layout === "P16" ? batch.b[i * 16 + 1] : batch.tileColor[i * 8]);
  }
  function finish(complete = true): MeshSummary {
    if (localKey) {
      const { px,py,pz } = scenePageCoordsFromKey(localKey);
      for (const point of [min,max]) {
        point.x += px*16;
        point.y += py*16;
        point.z += pz*16;
      }
    }
    return { complete, bounds: byteLength ? { min, max } : null, tiles: [...tiles], overhangs,
      buildMs: performance.now() - start, byteLength, layoutQuads, quadCount: layoutQuads.P16 + layoutQuads.E32 };
  }
  return { add, finish };
}

export function summarizeBatches(batches: readonly Batch[], overhangs: MeshSummary["overhangs"], start: number): MeshSummary {
  const summary = batchSummary(overhangs, start);
  batches.forEach(summary.add);
  return summary.finish();
}

const size = SCENE_PAGE_SIZE, row = size + 2, layer = row * row;
const offsets = [1, -1, layer, -layer, row, -row];

/** Collect page faces before allocating output buffers. The Worker measures these against its grant. */
export function prepareMesh({ job, ids, special, voxels, clip, maxQuads }: MeshInput, stop = () => false) {
  const start = performance.now();
  // For Site draws the model matrix places the page. Even E32 must stay local until then.
  const pageLocal = job.kind === "chunk-base" && !!(job.unitId || job.lod);
  const buffers = new MeshBuffers(job.key,pageLocal);
  const overhangs: MeshSummary["overhangs"][number][] = [];
  const cap = job.kind === "section-cap";
  if (ids.length) {
    const { px, py, pz } = scenePageCoordsFromKey(job.key);
    const grid = new Int16Array(layer * row);
    let read = 0;
    for (let y = 1; y <= size; y++) for (let z = 1; z <= size; z++) {
      const at = y * layer + z * row + 1;
      grid.set(ids.subarray(read, read + size), at);
      read += size;
    }
    VOXEL_DIRECTIONS.forEach(({ axis, sign }, direction) => {
      const at = sign === 1 ? size + 1 : 0;
      const low = [1, 1, 1], high = [size, size, size];
      low[axis] = high[axis] = at;
      let from = SCENE_PAGE_VOLUME + direction * size * size;
      for (let y = low[1]; y <= high[1]; y++) for (let z = low[2]; z <= high[2]; z++) {
        for (let x = low[0]; x <= high[0]; x++) grid[y * layer + z * row + x] = ids[from++];
      }
    });
    for (let y = 0; y < size && !stop(); y++) for (let z = 0; z < size; z++) {
      let at = (y + 1) * layer + (z + 1) * row + 1;
      for (let x = 0; x < size; x++, at++) {
        const code = grid[at];
        if (!code) continue;
        const { shape, faces, enclosedByFullNeighbors } = voxels[Math.abs(code)]!;
        const cell = (y * size + z) * size + x;
        const owner = cap || shape.extendsCell ? { x: px * size + x, y: py * size + y, z: pz * size + z } : undefined;
        if (cap && !isOwnerInsideClip(owner!, clip ?? null)) continue;
        if (!cap && shape.extendsCell) overhangs.push(owner!);
        if (!cap && enclosedByFullNeighbors && (grid[at + 1] & grid[at - 1] & grid[at + layer] & grid[at - layer] & grid[at + row] & grid[at - row]) < 0) continue;
        for (const face of faces!) {
          const { part, direction, neighbor, hiddenByFullNeighbor, authored, quad, transparent } = face;
          const adjacent = neighbor === undefined ? 0 : grid[at + offsets[neighbor]];
          const target = voxels[Math.abs(adjacent)]?.shape;
          const hidden = adjacent < 0 ? hiddenByFullNeighbor : !!target && (authored
            ? target.full && (!target.transparent || target.id === shape.id)
            : isVoxelFaceOccluded(shape, part, VOXEL_DIRECTIONS[direction], target));
          if (cap) {
            if (!hidden) continue;
            const { axis, sign } = VOXEL_DIRECTIONS[neighbor!];
            const coord = axes[axis];
            if (isOwnerInsideClip({ ...owner!, [coord]: owner![coord] + sign }, clip ?? null)) continue;
          } else if (hidden) continue;
          const clamp = quad.repeat && (cap || special?.[cell]);
          buffers.add(clamp ? { ...quad, repeat: false } : quad, cell, transparent);
        }
      }
    }
  }
  let buildMs = performance.now() - start;
  function emit(write: (batch: Batch) => void) {
    const summary = batchSummary(overhangs, performance.now(), pageLocal ? job.key : undefined);
    if (!stop()) buffers.emit(batch => { summary.add(batch); write(batch); }, maxQuads, stop);
    const result = summary.finish(!stop());
    return { ...result, buildMs: buildMs + result.buildMs };
  }
  return {
    emit,
    measure() {
      const start = performance.now();
      const bytes = buffers.measure();
      buildMs += performance.now() - start;
      return bytes;
    },
    finish(): MeshResult {
      const batches: Batch[] = [];
      const summary = emit(batch => batches.push(batch));
      return { ...summary, batches, job, kind: job.kind,
        chunkKey: job.key, token: job.token, jobId: job.jobId };
    },
  };
}

/** Stream packed slices without retaining them once the caller consumes them. */
export function build(input: MeshInput, emit: (batch: Batch) => void, stop = () => false): MeshSummary {
  return prepareMesh(input, stop).emit(emit);
}
