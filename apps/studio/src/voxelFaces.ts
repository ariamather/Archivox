import { decodeBlockState } from "@voxel/workflow-kernel/blockGeometry";
import type { PreviewBox } from "../../../packages/mod-resources/src/models.ts";
import type { BuildPosition } from "@voxel/workflow-kernel/buildInspection";
import type { Position, SceneBlock } from "../../../packages/core/src/index.ts";
import {
  clipKey, filterKey, filterVersion,
  type ClipBounds, type FilterSpec,
  type RenderStateToken, type SceneQueryRevision,
} from "../../../packages/core/src/renderProtocol.ts";
import type { TemplateAppearance } from "../../../packages/mod-resources/src/block-templates.ts";
import { blockPreviewGeometry, type BlockPreviewResource, type PreviewFace } from "../../../packages/mod-resources/src/models.ts";
import { isVoxelFaceOccluded, templateOctantMaterials } from "./voxelOcclusion.ts";
import { blockAxis, blockTint } from "./blockColors.ts";
import { fallbackVoxelShape } from "./fallbackVoxelGeometry.ts";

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

function extendsCell(boxes: readonly StandardBox[]) {
  return boxes.some(part => part.min.some(value => value < -epsilon) || part.max.some(value => value > 1 + epsilon));
}

export function standardVoxelShape(state: string, previews: StandardSectionVoxelOptions["previews"]): VoxelShape {
  const rawId = state.split("[", 1)[0];
  const id = rawId.includes(":") ? rawId : "minecraft:" + rawId;
  const qualified = rawId === id ? state : "minecraft:" + state;
  const transparent = /(?:glass|leaves|ice|water)/.test(id);
  const axisName = blockAxis(state);
  const axis = axisName === undefined ? undefined : axes.indexOf(axisName) as SectionAxis;
  const preview = blockPreviewGeometry(previews?.get(id), qualified);
  if (preview?.boxes.length) {
    const [first] = preview.boxes;
    const full = preview.boxes.length === 1 && !first.complex && first.min.every(value => value === 0)
      && first.max.every(value => value === 1) && first.faces.filter(Boolean).length === 6;
    return { id, transparent: transparent || preview.cutout, boxes: preview.boxes, full, axis, extendsCell: extendsCell(preview.boxes) };
  }
  const fallback = fallbackVoxelShape(decodeBlockState(qualified), transparent, axis);
  return fallback ?? { id, transparent, full: true, boxes: [cube], axis };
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

export function intersectSectionBounds(a: ClipBounds, b: ClipBounds): ClipBounds {
  return {
    minX: Math.max(a.minX, b.minX), minY: Math.max(a.minY, b.minY), minZ: Math.max(a.minZ, b.minZ),
    maxX: Math.min(a.maxX, b.maxX), maxY: Math.min(a.maxY, b.maxY), maxZ: Math.min(a.maxZ, b.maxZ),
  };
}

export function isEmptySectionBounds(bounds: ClipBounds) {
  return bounds.minX > bounds.maxX || bounds.minY > bounds.maxY || bounds.minZ > bounds.maxZ;
}

export { isVoxelFaceOccluded };
export const VOXEL_DIRECTIONS = sectionFaceDirections;
export type VoxelPoint = [number, number, number];
export type VoxelAxis = 0 | 1 | 2;
export type VoxelSign = -1 | 1;
export type VoxelBox = { min: VoxelPoint; max: VoxelPoint; tile?: string; stretch?: boolean; faces?: PreviewBox["faces"];
  faceMask?: number; uvOffset?: VoxelPoint; material?: { id: string; axis?: VoxelAxis; transparent?: boolean; state?: string }; complex?: boolean };
export type VoxelShape = { id: string; transparent: boolean; boxes: VoxelBox[]; full?: boolean; octants?: number; opaqueOctants?: number;
  octantMaterials?: readonly (string | undefined)[]; axis?: VoxelAxis; passable?: boolean; extendsCell?: boolean };
export type VoxelDirection = (typeof VOXEL_DIRECTIONS)[number];


export function isVoxelAir(state: string) {
  return air.test(state);
}

export function resolveVoxelShape(state: string, previews?: ReadonlyMap<string, BlockPreviewResource>): VoxelShape {
  return standardVoxelShape(state, previews);
}

export function castsVoxelShadow(shape: VoxelShape) {
  return shape.boxes.length > 0 && (!shape.transparent || shape.boxes.some(part => part.material?.transparent === false));
}

/** Direction of the only neighbor that can affect this face. Authored cull faces can use a different axis. */
export function voxelFaceNeighborDirection(part: VoxelBox, index: number): number | undefined {
  if (part.faceMask !== undefined && !(part.faceMask & (1 << index))) return undefined;
  const face = part.faces?.[index];
  if (face && !part.material) return face.cullDirection;
  if (part.faces && !face || face?.cull === false) return undefined;
  const { axis, sign } = VOXEL_DIRECTIONS[index];
  return (sign > 0 ? part.max[axis] === 1 : part.min[axis] === 0) ? index : undefined;
}

/** The chunk cache has already resolved the neighbor specified by voxelFaceNeighborDirection. */
export function isVoxelFaceVisible(shape: VoxelShape, part: VoxelBox, index: number, neighbor?: VoxelShape) {
  return standardFaceVisible(shape, part, index, () => neighbor);
}

export type VoxelTileSpec =
  | Readonly<{ kind: "procedural"; id: string; variant: string }>
  | Readonly<{ kind: "model"; id: string; variant: string; texture: Uint8Array; tint: number }>;

export function resolveVoxelFaceDirection(part: VoxelBox, index: number): VoxelDirection {
  const authored = part.material ? undefined : part.faces?.[index];
  return VOXEL_DIRECTIONS[authored?.direction ?? index];
}

export function resolveVoxelTileSpec(state: string, shape: VoxelShape, part: VoxelBox, index: number): VoxelTileSpec {
  return standardFaceTile(state, shape, part, index);
}

export type VoxelVertexSink = (x: number, y: number, z: number, shade: number, u: number, v: number) => void;

/** Emits four winding-ordered vertices with byte RGB shade and tile-local, V-down UV. */
export function emitVoxelFaceQuad(
  shape: VoxelShape, part: VoxelBox, index: number, origin: Readonly<BuildPosition>, emit: VoxelVertexSink,
): void {
  const { authored, direction: { axis, sign, u, v }, shade, uv } = standardFacePaint(shape, part, index);
  const vertex: VoxelPoint = [0, 0, 0];
  const output: [number, number] = [0, 0];
  vertex[axis] = sign > 0 ? part.max[axis] : part.min[axis];
  for (let corner = 0; corner < 4; corner++) {
    vertex[u] = corner === 1 || corner === 2 ? part.max[u] : part.min[u];
    vertex[v] = corner >= 2 ? part.max[v] : part.min[v];
    const point = authored?.vertices[corner] ?? vertex;
    const [tx, ty] = uv(point, output);
    emit(point[0] + origin.x, point[1] + origin.y, point[2] + origin.z, shade, tx, ty);
  }
}
