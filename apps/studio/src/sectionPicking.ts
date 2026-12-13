import type { Position, SceneBlock } from "../../../packages/core/src/index.ts";
import {
  isBlockVisibleInFilter, isOwnerInsideClip, scenePageCoords, scenePageKey, scenePageLocalIndex,
  type ClipBounds, type FilterSpec, type PresentedToken, type ScenePageKey, type ScenePageSnapshot, type SceneQueryHandle, type SceneQuerySnapshot,
} from "../../../packages/core/src/renderProtocol.ts";
import type { Size } from "./scene.ts";
import {
  intersectSectionBounds, isEmptySectionBounds, matchesSectionState, sectionFaceIndices, sectionNeighborPosition, sectionVoxelResolver,
  type SectionAxis, type SectionFaceGeometry, type SectionFaceIndex, type SectionPoint, type SectionSign,
  type SectionVoxel, type SectionVoxelResolver, type SectionVoxelShape,
} from "./sectionCapMesh.ts";

export type SectionSceneLookup = Pick<SceneQueryHandle, "token" | "blockAt">;

/** Index once per retained frame snapshot. A point query only reads the relevant page and cell. */
export function createSectionSnapshotQuery(snapshot: SceneQuerySnapshot): SectionSceneLookup {
  const pages = new Map<ScenePageKey, { page: ScenePageSnapshot; entities?: Map<number, Uint8Array> }>();
  for (const page of snapshot.pages) {
    const entities = page.entities && new Map(page.entities.map(entry => [entry.index, entry.bytes]));
    pages.set(scenePageKey(page), { page, entities });
  }
  return {
    token: snapshot.token,
    blockAt(x, y, z) {
      if (![x, y, z].every(Number.isSafeInteger)) return undefined;
      const indexed = pages.get(scenePageKey(scenePageCoords(x, y, z)));
      if (!indexed) return undefined;
      const { page, entities } = indexed;
      const index = scenePageLocalIndex(x, y, z);
      const state = page.palette[page.stateIds[index] - 1];
      if (state === undefined) return undefined;
      const entity = entities?.get(index);
      return entity ? { x, y, z, state, entity: entity.slice() } : { x, y, z, state };
    },
  };
}

export type SectionRay = Readonly<{ origin: Readonly<Position>; direction: Readonly<Position> }>;

export interface SectionOverhangIndex {
  /** Include models whose authored geometry can intersect the ray, including outside the owner clip. */
  candidates(ray: SectionRay): Iterable<Readonly<Position>>;
}

export interface PresentedScenePickOptions<Shape extends SectionVoxelShape = SectionVoxelShape> {
  readonly handle: SectionSceneLookup;
  readonly presented: PresentedToken;
  readonly filter: FilterSpec;
  readonly size: Size;
  readonly ray: SectionRay;
  readonly ground: number;
  readonly resolver?: SectionVoxelResolver<Shape>;
  /** Owners of meshes that can extend beyond their cell. Use the list/index for the presented revision. */
  readonly overhangs?: readonly Readonly<Position>[] | SectionOverhangIndex;
  /** Optional explicit owner bounds (supports negative coordinates). Defaults to [0, size - 1]. */
  readonly sceneBounds?: ClipBounds;
  /** Optional near/far ray clipping distances to match the rendered camera frustum. */
  readonly near?: number;
  readonly far?: number;
}

export type PresentedSceneHit = Position & {
  adjacent: Position;
  face?: { axis: SectionAxis; sign: SectionSign; plane: number };
};

type Triplet = [number, number, number];
type FaceHit = { distance: number; hit: PresentedSceneHit };

const axes = [0, 1, 2] as const;
const tolerance = 1e-7;

function asPoint({ x, y, z }: Readonly<Position>): Triplet { return [x, y, z]; }
function subtract(a: SectionPoint, b: SectionPoint): Triplet { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function cross(a: SectionPoint, b: SectionPoint): Triplet {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function dot(a: SectionPoint, b: SectionPoint) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

function triangleDistance(origin: SectionPoint, direction: SectionPoint, a: SectionPoint, b: SectionPoint, c: SectionPoint, cullBackface: boolean) {
  const ab = subtract(b, a);
  const ac = subtract(c, a);
  const p = cross(direction, ac);
  const determinant = dot(ab, p);
  // Back-face culling matches WebGL2 FrontSide for external rays while allowing rays starting inside a voxel.
  if (cullBackface ? determinant < 1e-12 : Math.abs(determinant) < 1e-12) return Infinity;
  const fromA = subtract(origin, a);
  const u = dot(fromA, p) / determinant;
  if (u < -tolerance || u > 1 + tolerance) return Infinity;
  const q = cross(fromA, ab);
  const v = dot(direction, q) / determinant;
  return v < -tolerance || u + v > 1 + tolerance ? Infinity : dot(ac, q) / determinant;
}

function intersectVolume(origin: SectionPoint, direction: SectionPoint, min: SectionPoint, max: SectionPoint, minDistance = 0, maxDistance = Infinity) {
  let enter = minDistance;
  let exit = maxDistance;
  for (const axis of axes) {
    const speed = direction[axis];
    if (speed === 0) {
      if (origin[axis] < min[axis] || origin[axis] >= max[axis]) return null;
      continue;
    }
    const a = (min[axis] - origin[axis]) / speed;
    const b = (max[axis] - origin[axis]) / speed;
    enter = Math.max(enter, Math.min(a, b));
    exit = Math.min(exit, Math.max(a, b));
    if (enter > exit) return null;
  }
  return { enter, exit };
}

function hitVoxel<Shape extends SectionVoxelShape>(voxel: SectionVoxel<Shape>, resolver: SectionVoxelResolver<Shape>,
  neighbor: (direction: SectionFaceIndex) => Shape | undefined, origin: SectionPoint, direction: SectionPoint, start: number, end: number): FaceHit | null {
  const { x, y, z } = voxel.block;
  const local = subtract(origin, [x, y, z]);
  let distance = Infinity;
  let nearest: SectionFaceGeometry | undefined;
  const inside = resolver.containsPoint
    ? voxel.shape.boxes.some((_, i) => resolver.containsPoint!(voxel.shape, i, local))
    : local.every(value => value > 0 && value < 1);
  for (let boxIndex = 0; boxIndex < voxel.shape.boxes.length; boxIndex++) {
    for (const index of sectionFaceIndices) {
      if (!resolver.isFaceVisible(voxel, boxIndex, index, neighbor)) continue;
      const face = resolver.faceGeometry(voxel, boxIndex, index);
      const [a, b, c, d] = face.vertices;
      const at = Math.min(triangleDistance(local, direction, a, b, c, !inside), triangleDistance(local, direction, a, c, d, !inside));
      if (at >= distance || at < start - tolerance || at > end + tolerance) continue;
      distance = at;
      nearest = face;
    }
  }
  if (!nearest) return null;
  const { axis, sign, plane } = nearest;
  const adjacent = sectionNeighborPosition(voxel.block, (axis * 2 + Number(sign < 0)) as SectionFaceIndex);
  return { distance, hit: { x, y, z, adjacent, face: { axis, sign, plane } } };
}

/** Picks only from a coherent, drawn geometry and clip state. Faces use the same resolver as the cap builder. */
export function pickPresentedScene<Shape extends SectionVoxelShape>({
  handle, presented, filter, size, ray, ground, resolver: injected, overhangs, sceneBounds: explicitBounds, near = 0, far = Infinity,
}: PresentedScenePickOptions<Shape>): PresentedSceneHit | null {
  if (!presented.ready.geometry || !presented.ready.clip || !matchesSectionState(handle.token, filter, presented)) return null;
  const origin = asPoint(ray.origin);
  const vector = asPoint(ray.direction);
  const magnitude = Math.hypot(...vector);
  if (!origin.every(Number.isFinite) || !Number.isFinite(magnitude) || magnitude === 0) return null;
  const minDistance = Math.max(0, near);
  const maxDistance = far;
  if (!Number.isFinite(minDistance) || !(maxDistance >= minDistance)) return null;
  const direction: Triplet = [vector[0] / magnitude, vector[1] / magnitude, vector[2] / magnitude];
  const sceneBounds: ClipBounds = explicitBounds ?? { minX: 0, minY: 0, minZ: 0, maxX: size.width - 1, maxY: size.height - 1, maxZ: size.length - 1 };
  const bounds = filter.clipBounds ? intersectSectionBounds(filter.clipBounds, sceneBounds) : sceneBounds;
  const resolver = sectionVoxelResolver(injected);
  const visibleVoxel = (position: Readonly<Position>): SectionVoxel<Shape> | undefined => {
    if (!isOwnerInsideClip(position, bounds)) return undefined;
    const block: SceneBlock | undefined = handle.blockAt(position.x, position.y, position.z);
    if (!block || !isBlockVisibleInFilter(block, filter)) return undefined;
    const shape = resolver.resolve(block);
    return shape && { block, shape };
  };
  // Point queries for visibility are confined to retained neighbors. Air and clipped owners never reach the resolver.
  const hit = (voxel: SectionVoxel<Shape>, start: number, end: number) => {
    const neighbors = new Map<SectionFaceIndex, Shape | undefined>();
    return hitVoxel(voxel, resolver, index => {
      if (!neighbors.has(index)) neighbors.set(index, visibleVoxel(sectionNeighborPosition(voxel.block, index))?.shape);
      return neighbors.get(index);
    }, origin, direction, start, end);
  };

  let overhang: FaceHit | null = null;
  if (!isEmptySectionBounds(bounds)) {
    const candidates = overhangs && "candidates" in overhangs ? overhangs.candidates(ray) : overhangs ?? [];
    for (const owner of candidates) {
      const voxel = visibleVoxel(owner);
      if (!voxel?.shape.extendsCell) continue;
      const candidate = hit(voxel, minDistance, Math.min(maxDistance, overhang?.distance ?? Infinity));
      if (candidate && (!overhang || candidate.distance < overhang.distance)) overhang = candidate;
    }
    const min: Triplet = [bounds.minX, bounds.minY, bounds.minZ];
    const max: Triplet = [bounds.maxX + 1, bounds.maxY + 1, bounds.maxZ + 1];
    const interval = intersectVolume(origin, direction, min, max, minDistance, maxDistance);
    if (interval) {
      let distance = interval.enter;
      const cell: Triplet = [0, 0, 0];
      const crossing: Triplet = [Infinity, Infinity, Infinity];
      const step: Triplet = [0, 0, 0];
      const delta: Triplet = [Infinity, Infinity, Infinity];
      for (const axis of axes) {
        const start = origin[axis] + direction[axis] * distance;
        step[axis] = Math.sign(direction[axis]);
        const entered = step[axis] < 0 ? Math.ceil(start) - 1 : Math.floor(start);
        cell[axis] = Math.min(max[axis] - 1, Math.max(min[axis], entered));
        if (step[axis] === 0) continue;
        crossing[axis] = (cell[axis] + Number(step[axis] > 0) - origin[axis]) / direction[axis];
        delta[axis] = 1 / Math.abs(direction[axis]);
      }
      const end = Math.min(interval.exit, overhang?.distance ?? Infinity);
      while (distance <= end + tolerance) {
        const position = { x: cell[0], y: cell[1], z: cell[2] };
        if (!isOwnerInsideClip(position, bounds)) break;
        const next = Math.min(...crossing);
        const voxel = visibleVoxel(position);
        const candidate = voxel && (!voxel.shape.extendsCell || !overhangs) ? hit(voxel, distance, Math.min(next, end)) : null;
        if (candidate) return overhang && overhang.distance < candidate.distance ? overhang.hit : candidate.hit;
        if (!Number.isFinite(next)) break;
        distance = next;
        for (const axis of axes) {
          if (crossing[axis] > next + Number.EPSILON * Math.max(1, Math.abs(next)) * 4) continue;
          cell[axis] += step[axis];
          crossing[axis] += delta[axis];
        }
      }
    }
  }
  if (overhang) return overhang.hit;
  if (!filter.display.showGround || direction[1] >= 0) return null;
  const distance = (ground - origin[1]) / direction[1];
  if (!Number.isFinite(distance) || distance < minDistance || distance > maxDistance) return null;
  const x = Math.floor(origin[0] + direction[0] * distance);
  const z = Math.floor(origin[2] + direction[2] * distance);
  const adjacent = { x, y: ground, z };
  return x >= 0 && x < size.width && z >= 0 && z < size.length ? { x, y: -1, z, adjacent } : null;
}
