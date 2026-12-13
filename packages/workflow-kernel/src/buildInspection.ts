import { containsPoint, mapPosition } from "../../core/src/workflowGeometry.ts";
import { clipBoundsFromBox, clipKey, filterKey, filterVersion, isBlockVisibleInFilter, normalizeFilterSpec,
  type ClipBounds, type FilterSpec, type RenderStateToken, type SceneQueryHandle } from "../../core/src/index.ts";
import type { WorkflowSize as Size } from "../../core/src/workflow.ts";

export type BuildPosition = { x: number; y: number; z: number };
export type BuildVolume = { min: BuildPosition; max: BuildPosition };
export type BuildSelection = ({ kind: "box" } & BuildVolume) | { kind: "blocks"; positions: readonly BuildPosition[] };
export type BuildViewFilter = { cut?: BuildVolume; isolatedPart?: BuildVolume; hiddenParts?: readonly BuildVolume[];
  visiblePart?: (position: BuildPosition & { state?: string }) => boolean };

export type CameraPose = {
  eye: BuildPosition;
  target: BuildPosition;
  projection: "perspective" | "orthographic";
  fov?: number;
  /** Half-height of the orthographic view in blocks. */
  scale: number;
};
export type TourWaypoint = CameraPose & { id: string; name: string };

export { axes as buildAxes, compareRowPositions as compareBuildPositions } from "../../core/src/workflowGeometry.ts";

export function buildVolume(a: BuildPosition, b: BuildPosition): BuildVolume {
  return {
    min: mapPosition(axis => Math.min(a[axis], b[axis])),
    max: mapPosition(axis => Math.max(a[axis], b[axis])),
  };
}

export function wholeBuild({ width, height, length }: Size): BuildVolume {
  return { min: { x: 0, y: 0, z: 0 }, max: { x: width - 1, y: height - 1, z: length - 1 } };
}

export const containsBuildPosition = containsPoint;

/** Half-open grid dimensions. Upper layers can be clipped during viewport picking. */
export function insideBuildGrid(size: Size, x: number, y: number, z: number, height = size.height) {
  return insideGridAxis(x, size.width) && insideGridAxis(y, height) && insideGridAxis(z, size.length);
}

const insideGridAxis = (coordinate: number, length: number) => 0 <= coordinate && coordinate < length;

export function blockVisibleInView(position: BuildPosition & { state?: string }, filter?: BuildViewFilter | FilterSpec) {
  if (filter && "clipBounds" in filter) return isBlockVisibleInFilter(position, filter);
  return (!filter?.cut || containsBuildPosition(filter.cut, position))
    && (!filter?.isolatedPart || containsBuildPosition(filter.isolatedPart, position))
    && !filter?.hiddenParts?.some(volume => containsBuildPosition(volume, position))
    && (filter?.visiblePart?.(position) ?? true);
}

export { coordinateKey as buildPositionKey } from "../../core/src/sceneOverlay.ts";

export function boxFromClip(clip: ClipBounds | null): BuildVolume | undefined {
  return clip ? { min: { x: clip.minX, y: clip.minY, z: clip.minZ }, max: { x: clip.maxX, y: clip.maxY, z: clip.maxZ } } : undefined;
}

export function applyViewClip(filter: FilterSpec, cut?: BuildVolume, maxLayer?: number): FilterSpec {
  const { clipBounds } = normalizeFilterSpec({ visibleBounds: filter.clipBounds, cut: cut && clipBoundsFromBox(cut), maxLayer });
  return { ...filter, clipBounds };
}

export function renderStateToken(query: SceneQueryHandle, filter: FilterSpec, materialVersion = 0): RenderStateToken {
  return { ...query.token, materialVersion, filterKey: filterKey(filter), filterVersion: filterVersion(filter),
    clipKey: clipKey(filter.clipBounds), atlasVersion: 0, shadowVersion: 0 };
}

export const captureRequirements = { geometry: true, clip: true, material: true, shadow: true } as const;
