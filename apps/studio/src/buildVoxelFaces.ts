import type { BlockPreviewResource, PreviewBox } from "../../../packages/mod-resources/src/models.ts";
import type { BuildPosition } from "@voxel/workflow-kernel/buildInspection";
import { sectionFaceDirections as VOXEL_DIRECTIONS, standardVoxelShape, standardFacePaint, standardFaceTile, standardFaceVisible, resolveVoxelTemplateShape } from "./sectionCapMesh.ts";
import { isVoxelFaceOccluded } from "./voxelOcclusion.ts";

export { VOXEL_DIRECTIONS, isVoxelFaceOccluded, resolveVoxelTemplateShape };
export type VoxelPoint = [number, number, number];
export type VoxelAxis = 0 | 1 | 2;
export type VoxelSign = -1 | 1;
export type VoxelBox = { min: VoxelPoint; max: VoxelPoint; tile?: string; stretch?: boolean; faces?: PreviewBox["faces"];
  faceMask?: number; uvOffset?: VoxelPoint; material?: { id: string; axis?: VoxelAxis; transparent?: boolean; state?: string }; complex?: boolean };
export type VoxelShape = { id: string; transparent: boolean; boxes: VoxelBox[]; full?: boolean; octants?: number; opaqueOctants?: number;
  octantMaterials?: readonly (string | undefined)[]; axis?: VoxelAxis; passable?: boolean; extendsCell?: boolean };
export type VoxelDirection = (typeof VOXEL_DIRECTIONS)[number];
const air = /^(?:minecraft:)?(?:air|cave_air|void_air)$/;

export function isVoxelAir(state: string) {
  return air.test(state);
}

export function resolveVoxelShape(state: string, previews?: ReadonlyMap<string, BlockPreviewResource>): VoxelShape {
  return standardVoxelShape(state, previews, true);
}

export function castsVoxelShadow(shape: VoxelShape) {
  return !shape.transparent || shape.boxes.some(part => part.material?.transparent === false);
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
