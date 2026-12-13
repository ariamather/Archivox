import {
  BufferGeometry, Float32BufferAttribute, Ray, Uint8BufferAttribute, Vector3,
} from "../../apps/studio/node_modules/three/build/three.module.js";
import type { SceneBlock } from "../../packages/core/src/index.ts";
import type { TemplateAppearance } from "../../packages/mod-resources/src/block-templates.ts";
import type { BlockPreviewResource } from "../../packages/mod-resources/src/models.ts";
import { insideBuildGrid, blockVisibleInView, type BuildViewFilter } from "../../packages/workflow-kernel/src/buildInspection.ts";
import { VOXEL_DIRECTIONS, emitVoxelFaceQuad, isVoxelAir, resolveVoxelShape, resolveVoxelTemplateShape,
  resolveVoxelTileSpec, type VoxelTileSpec, type VoxelAxis, type VoxelBox, type VoxelPoint, type VoxelShape, type VoxelSign } from "../../apps/studio/src/buildVoxelFaces.ts";
import { standardFaceVisible } from "../../apps/studio/src/sectionCapMesh.ts";
import { inBuild, type BuildHit } from "../../apps/studio/src/buildGeometry.ts";
import type { Size } from "../../apps/studio/src/scene.ts";

type Voxel = { block: SceneBlock; shape: VoxelShape };
type VoxelHit = { hit: BuildHit; distance: number };
type FaceObserver = (tile: VoxelTileSpec, owner: SceneBlock, transparent: boolean) => void;
type OracleOptions = {
  previews?: ReadonlyMap<string, BlockPreviewResource>;
  filter?: BuildViewFilter;
  templates?: ReadonlyMap<SceneBlock, TemplateAppearance>;
  observeFace?: FaceObserver;
};

const faceOffsets = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const;
const epsilon = 1e-7;
const localRay = new Ray();
const quad = [new Vector3(), new Vector3(), new Vector3(), new Vector3()] as const;
const intersection = new Vector3();

// The pre-paging reference walks a flat cell map and queries neighbors directly.
// Keep it independent of chunk meshing, section caps and presented-scene picking.
export class BuildGeometryOracle {
  readonly visible = new Map<number, Voxel>();
  readonly meshes: BufferGeometry[];
  readonly bounds = { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
  private readonly stride: number;
  private readonly overhangs: Voxel[] = [];

  readonly size: Size;

  constructor(size: Size, blocks: readonly SceneBlock[], { previews, filter, templates, observeFace }: OracleOptions = {}) {
    this.size = size;
    this.stride = size.width * size.length;
    const shapes = new Map<string, VoxelShape>();
    const shapeFor = (state: string) => {
      let shape = shapes.get(state);
      if (!shape) {
        shape = resolveVoxelShape(state, previews);
        shapes.set(state, shape);
      }
      return shape;
    };
    for (const block of blocks) {
      const { x, y, z, state } = block;
      if (!inBuild(block, size) || isVoxelAir(state) || !blockVisibleInView(block, filter)) continue;
      const base = shapeFor(state);
      const template = templates?.get(block);
      const shape = template ? resolveVoxelTemplateShape(base, template, shapeFor) : base;
      if (!shape) continue;
      const voxel = { block, shape };
      this.visible.set(this.key(x, y, z), voxel);
      if (shape.extendsCell) this.overhangs.push(voxel);
      this.bounds.minX = Math.min(this.bounds.minX, x);
      this.bounds.minY = Math.min(this.bounds.minY, y);
      this.bounds.minZ = Math.min(this.bounds.minZ, z);
      this.bounds.maxX = Math.max(this.bounds.maxX, x + 1);
      this.bounds.maxY = Math.max(this.bounds.maxY, y + 1);
      this.bounds.maxZ = Math.max(this.bounds.maxZ, z + 1);
    }
    this.meshes = this.createMeshes(observeFace);
  }

  private key(x: number, y: number, z: number) {
    return x + z * this.size.width + y * this.stride;
  }

  voxel(x: number, y: number, z: number) {
    if (!insideBuildGrid(this.size, x, y, z)) return undefined;
    return this.visible.get(this.key(x, y, z));
  }

  private faceVisible({ block, shape }: Voxel, part: VoxelBox, index: number) {
    return standardFaceVisible(shape, part, index, direction => {
      const [dx, dy, dz] = faceOffsets[direction];
      return this.voxel(block.x + dx, block.y + dy, block.z + dz)?.shape;
    });
  }

  private createMeshes(observeFace?: FaceObserver) {
    const meshes: BufferGeometry[] = [];
    let positions: number[] = [];
    let colors: number[] = [];
    let uv: number[] = [];
    let indices: number[] = [];
    const flush = () => {
      if (indices.length === 0) return;
      const geometry = new BufferGeometry();
      const position = new Float32BufferAttribute(positions, 3);
      const color = new Uint8BufferAttribute(colors, 3, true);
      const texcoord = new Float32BufferAttribute(uv, 2);
      geometry.setAttribute("position", position);
      geometry.setAttribute("color", color);
      geometry.setAttribute("uv", texcoord);
      geometry.setIndex(indices);
      meshes.push(geometry);
      positions = [];
      colors = [];
      uv = [];
      indices = [];
    };
    for (const voxel of this.visible.values()) {
      const { block, shape } = voxel;
      for (const part of shape.boxes) {
        for (let index = 0; index < VOXEL_DIRECTIONS.length; index++) {
          if (!this.faceVisible(voxel, part, index)) continue;
          observeFace?.(resolveVoxelTileSpec(block.state, shape, part, index), block, part.material?.transparent ?? shape.transparent);
          const first = positions.length / 3;
          emitVoxelFaceQuad(shape, part, index, block, (x, y, z, shade, u, v) => {
            positions.push(x, y, z);
            colors.push(shade, shade, shade);
            uv.push(u, v);
          });
          indices.push(first, first + 1, first + 2, first, first + 2, first + 3);
        }
      }
      if (positions.length / 3 >= 16300) flush();
    }
    flush();
    return meshes;
  }

  pick(ray: Ray, ground: number): BuildHit | null {
    const origin = ray.origin.toArray();
    const direction = ray.direction.toArray();
    let overhang: VoxelHit | null = null;
    for (const voxel of this.overhangs) {
      const { x, y, z } = voxel.block;
      const candidate = this.hitVoxel(voxel, [x, y, z], origin, direction, 0, overhang?.distance ?? Infinity);
      if (candidate) overhang = candidate;
    }
    const { minX, minY, minZ, maxX, maxY, maxZ } = this.bounds;
    if (this.visible.size) {
      const bounds = intersectBox(origin, direction, [minX, minY, minZ], [maxX, maxY, maxZ]);
      if (bounds) {
        const start = Math.max(0, bounds.enter) + epsilon;
        const cell = origin.map((value, axis) => Math.floor(value + direction[axis] * start)) as VoxelPoint;
        const step = direction.map((value) => Math.abs(value) < epsilon ? 0 : Math.sign(value));
        const delta = direction.map((value, axis) => step[axis] ? 1 / Math.abs(value) : Infinity);
        const crossing = direction.map((value, axis) => step[axis] ? (cell[axis] + (step[axis] > 0 ? 1 : 0) - origin[axis]) / value : Infinity);
        for (let distance = start; distance <= Math.min(bounds.exit, overhang?.distance ?? Infinity) + epsilon;) {
          const voxel = this.voxel(...cell);
          const nextDistance = Math.min(...crossing);
          if (voxel && !voxel.shape.extendsCell) {
            const result = this.hitVoxel(voxel, cell, origin, direction, distance, nextDistance);
            if (result) return overhang && overhang.distance < result.distance ? overhang.hit : result.hit;
          }
          if (!Number.isFinite(nextDistance)) break;
          distance = nextDistance;
          for (const axis of [0, 1, 2] as const) {
            if (crossing[axis] > nextDistance + epsilon) continue;
            cell[axis] += step[axis];
            crossing[axis] += delta[axis];
          }
        }
      }
    }
    if (overhang) return overhang.hit;
    const distance = (ground - origin[1]) / direction[1];
    if (distance < 0 || !Number.isFinite(distance)) return null;
    const x = Math.floor(origin[0] + direction[0] * distance);
    const z = Math.floor(origin[2] + direction[2] * distance);
    const adjacent = { x, y: ground, z };
    return inBuild(adjacent, this.size) ? { x, y: -1, z, adjacent } : null;
  }

  private hitVoxel(voxel: Voxel, cell: VoxelPoint, origin: VoxelPoint, direction: VoxelPoint, start: number, end: number): VoxelHit | null {
    const local = origin.map((value, axis) => value - cell[axis]) as VoxelPoint;
    let distance = Infinity;
    let normal: { axis: VoxelAxis; sign: VoxelSign } | undefined;
    let plane = 0;
    for (const part of voxel.shape.boxes) {
      if (part.complex) {
        localRay.origin.fromArray(local);
        localRay.direction.fromArray(direction);
        part.faces?.forEach((face, index) => {
          if (!face || !this.faceVisible(voxel, part, index)) return;
          quad.forEach((point, corner) => point.fromArray(face.vertices[corner]));
          const point = localRay.intersectTriangle(quad[0], quad[1], quad[2], false, intersection)
            ?? localRay.intersectTriangle(quad[0], quad[2], quad[3], false, intersection);
          if (!point) return;
          const at = localRay.origin.distanceTo(point);
          if (at < start - epsilon * 2 || at > end + epsilon || at >= distance) return;
          const { axis, sign } = VOXEL_DIRECTIONS[face.direction];
          distance = at;
          normal = { axis, sign };
          plane = (sign > 0 ? part.max : part.min)[axis];
        });
        continue;
      }
      const hit = intersectBox(local, direction, part.min, part.max);
      if (!hit) continue;
      for (const [at, side] of [[hit.enter, hit.enterNormal], [hit.exit, hit.exitNormal]] as const) {
        if (at < start - epsilon * 2 || at > end + epsilon || at >= distance) continue;
        const index = side.axis * 2 + Number(side.sign < 0);
        if (!this.faceVisible(voxel, part, index)) continue;
        distance = at;
        normal = side;
        plane = (side.sign > 0 ? part.max : part.min)[side.axis];
      }
    }
    if (!normal) return null;
    const side = [...cell];
    side[normal.axis] += normal.sign;
    const [x, y, z] = cell;
    return { distance, hit: { x, y, z, adjacent: { x: side[0], y: side[1], z: side[2] }, face: { ...normal, plane } } };
  }

  dispose() {
    for (const mesh of this.meshes) mesh.dispose();
  }
}

function intersectBox(origin: VoxelPoint, direction: VoxelPoint, min: VoxelPoint, max: VoxelPoint) {
  let enter = -Infinity;
  let exit = Infinity;
  let enterNormal = { axis: 0 as VoxelAxis, sign: -1 as VoxelSign };
  let exitNormal = { axis: 0 as VoxelAxis, sign: 1 as VoxelSign };
  for (const axis of [0, 1, 2] as const) {
    const speed = direction[axis];
    const value = origin[axis];
    if (Math.abs(speed) < epsilon) {
      if (value < min[axis] || value >= max[axis]) return null;
      continue;
    }
    const sign = speed > 0 ? -1 : 1;
    const near = ((sign < 0 ? min[axis] : max[axis]) - value) / speed;
    const far = ((sign < 0 ? max[axis] : min[axis]) - value) / speed;
    if (near > enter) {
      enter = near;
      enterNormal = { axis, sign };
    }
    if (far < exit) {
      exit = far;
      exitNormal = { axis, sign: sign > 0 ? -1 : 1 };
    }
    if (enter > exit || exit < 0) return null;
  }
  return { enter, exit, enterNormal, exitNormal };
}
