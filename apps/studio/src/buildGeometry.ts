import type { SceneBlock } from "../../../packages/core/src/index.ts";
import { insideBuildGrid, type BuildPosition } from "@voxel/workflow-kernel/buildInspection";
import type { VoxelAxis, VoxelSign } from "./buildVoxelFaces.ts";
import type { Size } from "./scene.ts";

export type BuildHit = BuildPosition & { adjacent: BuildPosition; face?: { axis: VoxelAxis; sign: VoxelSign; plane: number } };

export function inBuild(position: BuildPosition, size: Size) {
  return insideBuildGrid(size, position.x, position.y, position.z);
}

export function selectVoxelSphere(center: BuildPosition, radius: number, includeSpace: boolean, size: Size,
  blockAt: (position: BuildPosition) => SceneBlock | undefined) {
  const selected: BuildPosition[] = [];
  const cells = Math.ceil(radius);
  for (let dy = -cells; dy <= cells; dy++) for (let dz = -cells; dz <= cells; dz++) for (let dx = -cells; dx <= cells; dx++) {
    if (dx * dx + dy * dy + dz * dz > radius * radius) continue;
    const position = { x: center.x + dx, y: center.y + dy, z: center.z + dz };
    const block = blockAt(position);
    if (block) selected.push(block);
    else if (includeSpace && inBuild(position, size)) selected.push(position);
  }
  return selected;
}
