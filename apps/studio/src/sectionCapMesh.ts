import type { VoxelBox, VoxelShape } from "./buildVoxelFaces.ts";
import type { Position, SceneBlock } from "../../../packages/core/src/index.ts";
import {
  clipKey, filterKey, filterVersion, isBlockVisibleInFilter, isOwnerInsideClip, measureMeshResultBytes,
  type ClipBounds, type FilterSpec, type MeshBucketBuffers, type MeshResult,
  type RenderStateToken, type SceneQueryHandle, type SceneQueryRevision,
} from "../../../packages/core/src/renderProtocol.ts";
import type { TemplateAppearance } from "../../../packages/mod-resources/src/block-templates.ts";
import { blockPreviewGeometry, type BlockPreviewResource, type PreviewFace } from "../../../packages/mod-resources/src/models.ts";
import { isVoxelFaceOccluded, templateOctantMaterials } from "./voxelOcclusion.ts";
import { blockAxis, blockTint } from "./blockColors.ts";

export type SectionAxis = 0 | 1 | 2;
export type SectionSign = -1 | 1;
export type SectionPoint = readonly [number, number, number];
export type SectionFaceIndex = 0 | 1 | 2 | 3 | 4 | 5;
type Triplet = [number, number, number];
type Quad<T> = readonly [T, T, T, T];
type UV = readonly [number, number];

export const sectionFaceIndices = [0, 1, 2, 3, 4, 5] as const;
export const sectionFaceDirections = [
  { axis: 0, sign: 1, u: 1, v: 2, light: 0.62 },
  { axis: 0, sign: -1, u: 2, v: 1, light: 0.73 },
  { axis: 1, sign: 1, u: 2, v: 0, light: 1 },
  { axis: 1, sign: -1, u: 0, v: 2, light: 0.44 },
  { axis: 2, sign: 1, u: 0, v: 1, light: 0.83 },
  { axis: 2, sign: -1, u: 1, v: 0, light: 0.55 },
] as const;

export interface SectionVoxelShape {
  readonly boxes: readonly unknown[];
  readonly extendsCell?: boolean;
}

export interface SectionVoxel<Shape extends SectionVoxelShape = SectionVoxelShape> {
  readonly block: SceneBlock;
  readonly shape: Shape;
}

export interface SectionFaceGeometry {
  readonly axis: SectionAxis;
  readonly sign: SectionSign;
  /** The owner-local plane used by editing tools. Rotated models use the box edge along the dominant normal. */
  readonly plane: number;
  /** Owner-local vertices in mesh winding order. */
  readonly vertices: Quad<SectionPoint>;
}

export interface SectionFaceMaterial {
  readonly transparent: boolean;
  readonly tileId: number;
  /** RGB bytes, including directional lighting and emission. */
  readonly color: SectionPoint;
  /** Tile-local UVs, with V increasing down. */
  readonly uvs: Quad<UV>;
}

/** Face indices and neighbor directions use the same +X, -X, +Y, -Y, +Z, -Z order. */
export interface SectionVoxelResolver<Shape extends SectionVoxelShape = SectionVoxelShape> {
  resolve(block: SceneBlock): Shape | undefined;
  /** True when an internal ray may select the exit face of this box. */
  containsPoint?(shape: Shape, boxIndex: number, point: SectionPoint): boolean;
  /** Resolve visibility using only the supplied axis-adjacent lookup. Missing or disabled faces return false. */
  isFaceVisible(voxel: SectionVoxel<Shape>, boxIndex: number, faceIndex: SectionFaceIndex,
    neighbor: (direction: SectionFaceIndex) => Shape | undefined): boolean;
  faceGeometry(voxel: SectionVoxel<Shape>, boxIndex: number, faceIndex: SectionFaceIndex): SectionFaceGeometry;
  faceMaterial(voxel: SectionVoxel<Shape>, boxIndex: number, faceIndex: SectionFaceIndex,
    geometry: SectionFaceGeometry): SectionFaceMaterial;
}

export interface SectionTileSpec {
  readonly id: string;
  readonly variant: string;
  readonly texture?: Uint8Array;
  readonly tint?: number;
}

export interface StandardSectionVoxelOptions {
  readonly previews?: ReadonlyMap<string, BlockPreviewResource>;
  readonly templateFor?: (block: SceneBlock) => TemplateAppearance | undefined;
  /** Return a stable unsigned logical tile ID in the same atlas lineage as the base mesh. */
  readonly resolveTileId?: (tile: SectionTileSpec) => number;
}

interface StandardMaterial {
  readonly id: string;
  readonly axis?: SectionAxis;
  readonly transparent?: boolean;
  readonly state?: string;
}

interface StandardBox {
  readonly min: SectionPoint;
  readonly max: SectionPoint;
  readonly tile?: string;
  readonly stretch?: boolean;
  readonly faces?: readonly (PreviewFace | undefined)[];
  readonly faceMask?: number;
  readonly uvOffset?: SectionPoint;
  readonly material?: StandardMaterial;
}

interface StandardShape extends SectionVoxelShape, StandardMaterial {
  readonly boxes: readonly StandardBox[];
  readonly transparent: boolean;
  readonly full?: boolean;
  readonly octants?: number;
  readonly opaqueOctants?: number;
  readonly octantMaterials?: readonly (string | undefined)[];
}

const cube = { min: [0, 0, 0], max: [1, 1, 1] } satisfies VoxelBox;
const air = /^(?:minecraft:)?(?:air|cave_air|void_air)$/;
const epsilon = 1e-7;
const axes = ["x", "y", "z"] as const;

function box(x: number, y: number, z: number, width: number, height: number, length: number,
  tile?: string, stretch?: boolean): VoxelBox {
  return { min: [x, y, z], max: [x + width, y + height, z + length], tile, stretch };
}

function extendsCell(boxes: readonly StandardBox[]) {
  return boxes.some(part => part.min.some(value => value < -epsilon) || part.max.some(value => value > 1 + epsilon));
}

export function standardVoxelShape(state: string, previews: StandardSectionVoxelOptions["previews"], useEmptyModel = false): VoxelShape {
  const segment = state.indexOf("[");
  const rawId = segment < 0 ? state : state.slice(0, segment);
  const id = rawId.includes(":") ? rawId : "minecraft:" + rawId;
  const transparent = /(?:glass|leaves|ice|water)/.test(id);
  const axisName = blockAxis(state);
  const axis = axisName === undefined ? undefined : axes.indexOf(axisName) as SectionAxis;
  const preview = blockPreviewGeometry(previews?.get(id), rawId === id ? state : "minecraft:" + state);
  if (preview && (useEmptyModel || preview.boxes.length)) {
    const [first] = preview.boxes;
    const full = preview.boxes.length === 1 && !first.complex && first.min.every(value => value === 0)
      && first.max.every(value => value === 1) && first.faces.filter(Boolean).length === 6;
    return { id, transparent: transparent || preview.cutout, boxes: preview.boxes, full, axis, extendsCell: extendsCell(preview.boxes) };
  }

  const name = id.split(":").at(-1)!;
  const properties = new URLSearchParams(segment < 0 ? "" : state.slice(segment + 1, -1).replaceAll(",", "&"));
  if (id === "minecraft:redstone_lamp") {
    const tile = properties.get("lit") === "true" ? "redstone-lamp-lit" : "redstone-lamp-unlit";
    return { id, transparent, full: true, boxes: [{ ...cube, tile }] };
  }
  if (id === "minecraft:redstone_wire") {
    const power = Math.min(15, Math.max(0, Number.parseInt(properties.get("power") ?? "0", 10) || 0));
    const tile = "redstone-wire-" + power;
    const dust = (x: number, z: number, width: number, length: number) =>
      ({ ...box(x, 0, z, width, 1 / 32, length, tile), faceMask: 1 << 2 });
    const boxes = [dust(0.3125, 0.3125, 0.375, 0.375)];
    const connects = (side: string) => /^(?:side|up)$/.test(properties.get(side) ?? "");
    if (connects("north")) boxes.push(dust(0.375, 0, 0.25, 0.3125));
    if (connects("south")) boxes.push(dust(0.375, 0.6875, 0.25, 0.3125));
    if (connects("west")) boxes.push(dust(0, 0.375, 0.3125, 0.25));
    if (connects("east")) boxes.push(dust(0.6875, 0.375, 0.3125, 0.25));
    return { id, transparent: true, boxes, passable: true };
  }
  if (name.endsWith("_slab") && properties.get("type") !== "double") {
    const lower = properties.get("type") === "top" ? 0.5 : 0;
    return { id, transparent, boxes: [box(0, lower, 0, 1, 0.5, 1)] };
  }
  if (name.endsWith("_stairs")) {
    const facing = properties.get("facing") ?? "north";
    const turn = properties.get("shape") ?? "straight";
    const top = properties.get("half") === "top";
    const boxes: VoxelBox[] = [];
    let octants = 0;
    for (let index = 0; index < 8; index++) {
      const x = index & 1, y = (index >> 1) & 1, z = (index >> 2) & 1;
      const high = facing === "east" ? x === 1 : facing === "west" ? x === 0 : facing === "south" ? z === 1 : z === 0;
      const left = facing === "east" ? z === 0 : facing === "west" ? z === 1 : facing === "south" ? x === 1 : x === 0;
      const inner = turn.endsWith("left") ? left : !left;
      const step = turn.startsWith("inner") ? high || inner : turn.startsWith("outer") ? high && inner : high;
      if (y !== Number(top) && !step) continue;
      octants |= 1 << index;
      boxes.push(box(x / 2, y / 2, z / 2, 0.5, 0.5, 0.5));
    }
    return { id, transparent, boxes, octants };
  }
  if (/^minecraft:(?:soul_)?lantern$/.test(id)) {
    const y = properties.get("hanging") === "true" ? 0.35 : 0;
    const boxes = [
      box(0.29, y, 0.29, 0.42, 0.09, 0.42, "lantern-metal", true),
      box(0.33, y + 0.09, 0.33, 0.34, 0.32, 0.34, "lantern-light", true),
      box(0.28, y + 0.41, 0.28, 0.44, 0.11, 0.44, "lantern-metal", true),
      box(0.43, y + 0.52, 0.46, 0.14, 0.12, 0.08, "lantern-metal", true),
    ];
    return { id, transparent: true, boxes };
  }
  return { id, transparent, full: true, boxes: [cube], axis };
}

function doesOcclude(owner: StandardShape, neighbor: StandardShape | undefined): neighbor is StandardShape {
  return !!neighbor && (!neighbor.transparent || neighbor.id === owner.id);
}

export function boxContainsPickOrigin(box: Pick<StandardBox, "min" | "max" | "faces"> & { complex?: boolean }, point: SectionPoint) {
  if (!point.every((value, axis) => value > box.min[axis] && value < box.max[axis])) return false;
  if (!box.complex) return true;
  // For a rotated box, the bounding box alone includes empty corners. Open authored surfaces stay one-sided.
  return sectionFaceIndices.every(index => {
    const face = box.faces?.[index];
    if (!face) return false;
    const [a, b, , d] = face.vertices;
    const u = b.map((v, i) => v - a[i]), v = d.map((n, i) => n - a[i]);
    return (point[0] - a[0]) * (u[1] * v[2] - u[2] * v[1]) +
      (point[1] - a[1]) * (u[2] * v[0] - u[0] * v[2]) +
      (point[2] - a[2]) * (u[0] * v[1] - u[1] * v[0]) <= 0;
  });
}

export function standardFaceVisible(shape: StandardShape, part: StandardBox, index: number,
  neighborAt: (direction: SectionFaceIndex) => StandardShape | undefined) {
  if (part.faceMask !== undefined && !(part.faceMask & (1 << index))) return false;
  const face = part.faces?.[index];
  if (part.faces && !face) return false;
  if (face && !part.material) {
    const cull = face.cullDirection;
    if (cull === undefined) return true;
    const neighbor = neighborAt(cull as SectionFaceIndex);
    return !doesOcclude(shape, neighbor) || !neighbor.full;
  }
  if (face?.cull === false) return true;

  const { axis, sign } = sectionFaceDirections[index];
  const edge = (sign > 0 ? part.max : part.min)[axis];
  const neighbor = edge === (sign > 0 ? 1 : 0) ? neighborAt(index as SectionFaceIndex) : undefined;
  return !isVoxelFaceOccluded(shape, part, sectionFaceDirections[index], neighbor);
}

function standardFaceGeometry({ shape }: SectionVoxel<StandardShape>, boxIndex: number,
  index: SectionFaceIndex): SectionFaceGeometry {
  const part = shape.boxes[boxIndex];
  const authored = part.material ? undefined : part.faces?.[index];
  const { axis, sign, u, v } = sectionFaceDirections[authored?.direction ?? index];
  const plane = (sign > 0 ? part.max : part.min)[axis];
  if (authored) return { axis, sign, plane, vertices: authored.vertices };
  const corner = (highU: boolean, highV: boolean) => {
    const vertex: Triplet = [0, 0, 0];
    vertex[axis] = plane;
    vertex[u] = (highU ? part.max : part.min)[u];
    vertex[v] = (highV ? part.max : part.min)[v];
    return vertex;
  };
  return { axis, sign, plane, vertices: [corner(false, false), corner(true, false), corner(true, true), corner(false, true)] };
}

/** Resolve the tile using the authored dominant direction of rotated geometry. */
export function standardFaceTile(state: string, shape: StandardShape, part: StandardBox, index: number) {
  const face = part.faces?.[index];
  const authored = part.material ? undefined : face;
  const { axis, sign } = sectionFaceDirections[authored?.direction ?? index];
  const material = part.material ?? shape;
  const variant = part.tile ?? (material.axis !== undefined ? material.axis === axis ? "end" : "side"
    : axis === 1 ? sign === 1 ? "top" : "bottom" : "side");
  return face?.texture ? { kind: "model" as const, id: material.id, variant, texture: face.texture,
    tint: face.tinted ? blockTint(material.id, part.material?.state ?? state) : 0xffffff }
    : { kind: "procedural" as const, id: material.id, variant };
}

/** One sampler per face. Reuse the output pair when streaming a quad to a mesh buffer. */
export function standardFacePaint(shape: StandardShape, part: StandardBox, index: number) {
  const face = part.faces?.[index];
  const authored = part.material ? undefined : face;
  const direction = sectionFaceDirections[authored?.direction ?? index];
  const { axis, light } = direction;
  const material = part.material ?? shape;
  const glow = part.tile === "redstone-lamp-lit" ? 0.94 : part.tile === "lantern-light" ? 0.86 : 0;
  const shade = authored?.shade === false ? 255 : Math.round(Math.max(light, glow) * 255);
  let pixelX: SectionAxis = axis === 0 ? 2 : 0;
  let pixelY: SectionAxis = axis === 1 ? 2 : 1;
  if (material.axis !== undefined && material.axis !== axis) {
    pixelY = material.axis;
    pixelX = (3 - axis - material.axis) as SectionAxis;
  }
  const pixel = (source: SectionPoint, i: SectionAxis) => part.stretch ? (source[i] - part.min[i]) / (part.max[i] - part.min[i]) : source[i];
  const uv = (point: SectionPoint, output: [number, number] = [0, 0]): UV => {
    const source: SectionPoint = part.uvOffset
      ? [point[0] + part.uvOffset[0], point[1] + part.uvOffset[1], point[2] + part.uvOffset[2]] : point;
    if (face) return face.uv([source[0], source[1], source[2]]);
    output[0] = pixel(source, pixelX);
    const py = pixel(source, pixelY);
    output[1] = axis === 1 && material.axis === undefined ? py : 1 - py;
    return output;
  };
  return { authored, direction, shade, uv };
}

function standardFaceMaterial({ block, shape }: SectionVoxel<StandardShape>, boxIndex: number, index: SectionFaceIndex,
  geometry: SectionFaceGeometry, resolveTileId: (tile: SectionTileSpec) => number): SectionFaceMaterial {
  const part = shape.boxes[boxIndex];
  const { shade, uv } = standardFacePaint(shape, part, index);
  const { kind: _kind, ...tile } = standardFaceTile(block.state, shape, part, index);
  const [a, b, c, d] = geometry.vertices;
  return { transparent: part.material?.transparent ?? shape.transparent, tileId: resolveTileId(tile),
    color: [shade, shade, shade], uvs: [uv(a), uv(b), uv(c), uv(d)] };
}

/** Expands resolved template pieces with the material geometry used for texturing. */
export function resolveVoxelTemplateShape(
  base: VoxelShape, template: TemplateAppearance, shapeFor: (state: string) => VoxelShape,
): VoxelShape | undefined {
  const boxes = template.boxes.map(piece => {
    const resolved = shapeFor(piece.material);
    const material = { id: resolved.id, axis: resolved.axis, transparent: resolved.transparent, state: piece.material };
    const faces = resolved.full ? resolved.boxes[0]?.faces : undefined;
    return { ...piece, material, faces };
  });
  if (!boxes.length) return undefined;
  return {
    id: base.id, boxes, octants: template.octants, ...templateOctantMaterials(template.octants, boxes),
    transparent: boxes.some(part => Boolean(part.material.transparent)),
  };
}

/** Standalone shape/appearance adapter. Use the production atlas allocator when mixing with base meshes. */
export function createStandardSectionVoxelResolver(options: StandardSectionVoxelOptions = {}): SectionVoxelResolver<StandardShape> {
  const shapes = new Map<string, VoxelShape>();
  const shapeFor = (state: string) => {
    let shape = shapes.get(state);
    if (!shape) {
      shape = standardVoxelShape(state, options.previews);
      shapes.set(state, shape);
    }
    return shape;
  };
  let nextTileId = 1;
  const tiles = new Map<Uint8Array | undefined, Map<string, number>>();
  const resolveTileId = options.resolveTileId ?? (({ id, variant, texture, tint }: SectionTileSpec) => {
    let group = tiles.get(texture);
    if (!group) {
      group = new Map();
      tiles.set(texture, group);
    }
    const key = JSON.stringify([id, variant, tint]);
    let tileId = group.get(key);
    if (tileId === undefined) {
      tileId = nextTileId++;
      group.set(key, tileId);
    }
    return tileId;
  });
  return {
    resolve(block) {
      if (air.test(block.state)) return undefined;
      const shape = shapeFor(block.state);
      const template = options.templateFor?.(block);
      if (!template) return shape;
      const result = resolveVoxelTemplateShape(shape, template, shapeFor);
      return result && { ...result, extendsCell: extendsCell(result.boxes) };
    },
    containsPoint: (shape, index, point) => boxContainsPickOrigin(shape.boxes[index], point),
    isFaceVisible: ({ shape }, boxIndex, index, neighbor) => standardFaceVisible(shape, shape.boxes[boxIndex], index, neighbor),
    faceGeometry: standardFaceGeometry,
    faceMaterial: (voxel, boxIndex, faceIndex, geometry) => standardFaceMaterial(voxel, boxIndex, faceIndex, geometry, resolveTileId),
  };
}

const standardResolver = createStandardSectionVoxelResolver();

export function sectionVoxelResolver<Shape extends SectionVoxelShape>(
  resolver?: SectionVoxelResolver<Shape>,
): SectionVoxelResolver<Shape> {
  // Without an injected resolver, every shape is produced and consumed by the standard adapter.
  return resolver ?? standardResolver as SectionVoxelResolver<SectionVoxelShape> as SectionVoxelResolver<Shape>;
}

export function sectionNeighborPosition({ x, y, z }: Readonly<Position>, direction: SectionFaceIndex) {
  const { axis, sign } = sectionFaceDirections[direction];
  const neighbor = { x, y, z };
  neighbor[axes[axis]] += sign;
  return neighbor;
}

export function matchesSectionState(revision: SceneQueryRevision, filter: FilterSpec, token: RenderStateToken) {
  return revision.projectId === token.projectId && revision.confirmedGeneration === token.confirmedGeneration
    && revision.confirmedRevision === token.confirmedRevision && revision.draftRevision === token.draftRevision
    && revision.blockRevision === token.blockRevision && revision.cursor === token.cursor
    && token.clipKey === clipKey(filter.clipBounds) && token.filterKey === filterKey(filter)
    && token.filterVersion === filterVersion(filter);
}

type MeshArrays = {
  positions: number[];
  colors: number[];
  uvs: number[];
  tileIds: number[];
  ownerCoords: number[];
  indices: number[];
  wideTiles: boolean;
};

function meshArrays(): MeshArrays {
  return { positions: [], colors: [], uvs: [], tileIds: [], ownerCoords: [], indices: [], wideTiles: false };
}

function freezeBucket(arrays: MeshArrays): MeshBucketBuffers {
  const positions = new Float32Array(arrays.positions);
  const colors = new Uint8Array(arrays.colors);
  const uvs = new Float32Array(arrays.uvs);
  const tileIds = arrays.wideTiles ? new Uint32Array(arrays.tileIds) : new Uint16Array(arrays.tileIds);
  const ownerCoords = new Int32Array(arrays.ownerCoords);
  const indices = new Uint32Array(arrays.indices);
  return { positions, colors, uvs, tileIds, ownerCoords, indices,
    quadCount: indices.length / 6, vertexCount: positions.length / 3,
    byteLength: positions.byteLength + colors.byteLength + uvs.byteLength + tileIds.byteLength + ownerCoords.byteLength + indices.byteLength };
}

const minKeys = ["minX", "minY", "minZ"] as const;
const maxKeys = ["maxX", "maxY", "maxZ"] as const;

export function intersectSectionBounds(a: ClipBounds, b: ClipBounds): ClipBounds {
  return {
    minX: Math.max(a.minX, b.minX), minY: Math.max(a.minY, b.minY), minZ: Math.max(a.minZ, b.minZ),
    maxX: Math.min(a.maxX, b.maxX), maxY: Math.min(a.maxY, b.maxY), maxZ: Math.min(a.maxZ, b.maxZ),
  };
}

export function isEmptySectionBounds(bounds: ClipBounds) {
  return bounds.minX > bounds.maxX || bounds.minY > bounds.maxY || bounds.minZ > bounds.maxZ;
}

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
  #opaque = meshArrays();
  #transparent = meshArrays();
  #min = { x: Infinity, y: Infinity, z: Infinity };
  #max = { x: -Infinity, y: -Infinity, z: -Infinity };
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
      const opaque = freezeBucket(this.#opaque);
      const transparent = freezeBucket(this.#transparent);
      this.#result = { kind: "section-cap", chunkKey: null, jobId: this.#jobId, token: this.#token,
        opaque, transparent, bounds: this.#quadCount ? { min: this.#min, max: this.#max } : null,
        byteLength: measureMeshResultBytes({ opaque, transparent }), buildMs: this.#buildMs + performance.now() - start };
      this.#discardArrays();
    }
    const elapsedMs = performance.now() - start;
    this.#buildMs += elapsedMs;
    return { done: this.#result !== null, processedCells, emittedQuads: this.#quadCount - before, elapsedMs };
  }

  #discardArrays() {
    this.#opaque = meshArrays();
    this.#transparent = meshArrays();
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

  #emit({ x, y, z }: SceneBlock, { vertices }: SectionFaceGeometry, { transparent, tileId, color, uvs }: SectionFaceMaterial) {
    if ((x | 0) !== x || (y | 0) !== y || (z | 0) !== z) throw new RangeError("Section owner exceeds Int32 coordinates");
    if ((tileId >>> 0) !== tileId) throw new RangeError("Section tile ID must be an unsigned 32-bit integer");
    const bucket = transparent ? this.#transparent : this.#opaque;
    const first = bucket.positions.length / 3;
    if (tileId > 0xffff) bucket.wideTiles = true;
    for (let corner = 0; corner < 4; corner++) {
      const point = vertices[corner];
      const px = Math.fround(x + point[0]), py = Math.fround(y + point[1]), pz = Math.fround(z + point[2]);
      bucket.positions.push(px, py, pz);
      bucket.colors.push(...color);
      bucket.uvs.push(...uvs[corner]);
      bucket.tileIds.push(tileId);
      bucket.ownerCoords.push(x, y, z);
      this.#min.x = Math.min(this.#min.x, px);
      this.#min.y = Math.min(this.#min.y, py);
      this.#min.z = Math.min(this.#min.z, pz);
      this.#max.x = Math.max(this.#max.x, px);
      this.#max.y = Math.max(this.#max.y, py);
      this.#max.z = Math.max(this.#max.z, pz);
    }
    bucket.indices.push(first, first + 1, first + 2, first, first + 2, first + 3);
    this.#quadCount++;
  }
}

export function buildSectionCapMesh<Shape extends SectionVoxelShape>(options: SectionCapBuildOptions<Shape>): SectionCapMeshResult {
  const session = new SectionCapBuildSession(options);
  session.step();
  return session.result!;
}
