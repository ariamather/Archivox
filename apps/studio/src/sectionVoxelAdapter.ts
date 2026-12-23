import {
  emitVoxelFaceQuad, isVoxelAir, isVoxelFaceVisible, resolveVoxelFaceDirection, resolveVoxelShape, resolveVoxelTemplateShape,
  resolveVoxelTileSpec, voxelFaceNeighborDirection, VOXEL_DIRECTIONS, type VoxelBox, type VoxelShape,
} from "./voxelFaces.ts";
import type { BuildHit } from "./buildGeometry.ts";
import type { ChunkMeshOptions } from "./chunkMeshBuilder.ts";
import { buildPositionKey, type BuildPosition } from "@voxel/workflow-kernel/buildInspection";
import { decodeBlockState } from "@voxel/workflow-kernel/blockGeometry";
import { vanillaCollision } from "@voxel/workflow-kernel/blockCollision";
import { voxelBox } from "./fallbackVoxelGeometry.ts";
import { standardFaceVisible, boxContainsPickOrigin, sectionNeighborPosition, type SectionFaceGeometry, type SectionFaceIndex, type SectionFaceMaterial,
  type SectionPoint, type SectionVoxel, type SectionVoxelResolver } from "./voxelFaces.ts";
import type { Size } from "./scene.ts";

const origin = { x: 0, y: 0, z: 0 };

type Quad<T> = [T, T, T, T];

export function createSectionVoxelAdapter({ previews, resolveTemplate, mayHaveTemplate, resolveTileId }: ChunkMeshOptions): SectionVoxelResolver<VoxelShape> {
  const shapes = new Map<string, VoxelShape>();
  const emitted = new WeakMap<SectionFaceGeometry, Pick<SectionFaceMaterial, "color" | "uvs">>();
  const shapeFor = (state: string) => {
    let shape = shapes.get(state);
    if (!shape) {
      shape = resolveVoxelShape(state, previews);
      if (shapes.size >= 4096) shapes.clear();
      shapes.set(state, shape);
    }
    return shape;
  };
  return {
    resolve(block) {
      if (isVoxelAir(block.state)) return undefined;
      const base = shapeFor(block.state);
      const template = (!mayHaveTemplate || mayHaveTemplate(block.state)) && resolveTemplate?.(block);
      return template ? resolveVoxelTemplateShape(base, template, shapeFor) : base;
    },
    containsPoint: (shape, index, point) => boxContainsPickOrigin(shape.boxes[index], point),
    isFaceVisible({ shape }, boxIndex, faceIndex, neighbor) {
      return standardFaceVisible(shape, shape.boxes[boxIndex], faceIndex, neighbor);
    },
    faceGeometry({ shape }, boxIndex, faceIndex) {
      const part = shape.boxes[boxIndex];
      const { axis, sign } = resolveVoxelFaceDirection(part, faceIndex);
      const plane = (sign > 0 ? part.max : part.min)[axis];
      const vertices = new Array<SectionPoint>(4) as Quad<SectionPoint>;
      const uvs = new Array<readonly [number, number]>(4) as Quad<readonly [number, number]>;
      let corner = 0;
      let light = 0;
      emitVoxelFaceQuad(shape, part, faceIndex, origin, (x, y, z, shade, u, v) => {
        vertices[corner] = [x, y, z];
        uvs[corner++] = [u, v];
        light = shade;
      });
      const geometry = { axis, sign, plane, vertices };
      emitted.set(geometry, { color: [light, light, light], uvs });
      return geometry;
    },
    faceMaterial({ shape, block }, boxIndex, faceIndex, geometry) {
      return { ...emitted.get(geometry)!, transparent: shape.boxes[boxIndex].material?.transparent ?? shape.transparent,
        tileId: resolveTileId(resolveVoxelTileSpec(block.state, shape, shape.boxes[boxIndex], faceIndex)) };
    },
  };
}

const epsilon = 1e-7;
type VoxelAt = (position: BuildPosition) => SectionVoxel<VoxelShape> | undefined;

export function selectSceneSurface(voxelAt: VoxelAt, hit: BuildHit,
  axisFaceVisible?: (voxel: SectionVoxel<VoxelShape>, part: VoxelBox, index: number) => boolean) {
  if (!hit.face) return [];
  const { axis, sign, plane } = hit.face;
  const direction = VOXEL_DIRECTIONS[axis * 2 + Number(sign < 0)];
  const start = voxelAt(hit);
  if (!start) return [];
  const exposedBoxes = (voxel: SectionVoxel<VoxelShape>) => voxel.shape.boxes.filter(part => {
    const edge = (sign > 0 ? part.max : part.min)[axis];
    if (Math.abs(edge - plane) >= epsilon) return false;
    if (axisFaceVisible) return axisFaceVisible(voxel, part, axis * 2 + Number(sign < 0));
    return VOXEL_DIRECTIONS.some((_, face) => {
      const normal = resolveVoxelFaceDirection(part, face);
      if (normal.axis !== axis || normal.sign !== sign) return false;
      const neighbor = voxelFaceNeighborDirection(part, face);
      const block = neighbor === undefined ? undefined : sectionNeighborPosition(voxel.block, neighbor as SectionFaceIndex);
      return isVoxelFaceVisible(voxel.shape, part, face, block && voxelAt(block)?.shape);
    });
  });
  const queue = [{ block: start.block, boxes: exposedBoxes(start) }];
  const visited = new Set([buildPositionKey(start.block)]);
  for (const { block, boxes } of queue) {
    for (const tangent of [direction.u, direction.v]) for (const offset of [-1, 1]) {
      const next = sectionNeighborPosition(block, (tangent * 2 + Number(offset < 0)) as SectionFaceIndex);
      const key = buildPositionKey(next);
      if (visited.has(key)) continue;
      const voxel = voxelAt(next);
      if (!voxel) continue;
      const adjacent = exposedBoxes(voxel);
      const along = tangent === direction.u ? direction.v : direction.u;
      if (boxes.some(from => adjacent.some(to => {
        const edge = offset === 1 ? from.max[tangent] - to.min[tangent] : to.max[tangent] - from.min[tangent];
        return Math.abs(edge - 1) < epsilon &&
          Math.min(from.max[along], to.max[along]) > Math.max(from.min[along], to.min[along]) + epsilon;
      }))) {
        visited.add(key);
        queue.push({ block: voxel.block, boxes: adjacent });
      }
    }
  }
  return queue.map(({ block }) => block);
}

const collisionByShape = new WeakMap<VoxelShape, { state: string; boxes: readonly VoxelBox[] }>();
const passableProxy = /^(?:minecraft:)?(?:water|lava|torch|wall_torch)$/;

function physicalBoxes({ shape, block }: SectionVoxel<VoxelShape>): readonly VoxelBox[] {
  const { state } = block;
  const cached = collisionByShape.get(shape);
  if (cached?.state === state) return cached.boxes;
  if (shape.boxes.some(part => part.material)) return shape.boxes;
  const collision = vanillaCollision(decodeBlockState(state));
  if (collision !== undefined) {
    const boxes = collision.map(voxelBox);
    collisionByShape.set(shape, { state, boxes });
    return boxes;
  }
  return shape.passable || passableProxy.test(shape.id) ? [] : shape.boxes;
}

export function sceneCollides(voxelAt: VoxelAt, { width, height, length }: Size, min: BuildPosition, max: BuildPosition) {
  if (min.y < -epsilon) return true;
  const lower = [min.x, min.y, min.z];
  const upper = [max.x, max.y, max.z];
  for (let y = Math.max(0, Math.floor(min.y) - 1); y < Math.min(height, Math.ceil(max.y) + 1); y++) {
    for (let z = Math.max(0, Math.floor(min.z) - 1); z < Math.min(length, Math.ceil(max.z) + 1); z++) {
      for (let x = Math.max(0, Math.floor(min.x) - 1); x < Math.min(width, Math.ceil(max.x) + 1); x++) {
        const voxel = voxelAt({ x, y, z });
        if (!voxel) continue;
        const origin = [x, y, z];
        if (physicalBoxes(voxel).some(part => origin.every((value, axis) =>
          lower[axis] < upper[axis] && part.min[axis] < part.max[axis] && upper[axis] > value + part.min[axis] + epsilon
          && lower[axis] < value + part.max[axis] - epsilon))) return true;
      }
    }
  }
  return false;
}
