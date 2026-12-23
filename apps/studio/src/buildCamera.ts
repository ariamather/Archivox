import type { MeshBounds } from "../../../packages/core/src/renderProtocol.ts";
import type { BuildVolume } from "@voxel/workflow-kernel/buildInspection";
import type { Size } from "./scene.ts";

/** Orbit boxes are closed. A geometry AABB already includes its outer faces. */
export function initialFocus({ width, height, length }: Size, bounds: MeshBounds | null): BuildVolume {
  if (bounds) {
    const { min, max } = bounds;
    return { min: { ...min }, max: { x: max.x - 1, y: max.y - 1, z: max.z - 1 } };
  }
  if (width === 100 && height === 100 && length === 100) {
    return { min: { x: 40, y: 0, z: 40 }, max: { x: 59, y: 5, z: 59 } };
  }
  return { min: { x: 0, y: 0, z: 0 }, max: { x: width - 1, y: height - 1, z: length - 1 } };
}

/** Project viewport keys include the current plot dimensions. */
export function cameraSession(key: string) {
  return key.replace(/:\d+×\d+×\d+$/u, "");
}
