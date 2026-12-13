import type { PartBox, Position } from "../../core/src/parts.ts";
import { axes, compareRowPositions } from "../../core/src/workflowGeometry.ts";
import { parseBlockState } from "../../mod-resources/src/blockstates.ts";

type FloatingState = { id: string; properties: Readonly<Record<string, string>> };
type FloatingVoxel = { position: Position; shape: FloatingState; partId?: string };
type VoxelAt<T> = (x: number, y: number, z: number) => T | undefined;

type FloatingComponent<T> = {
  blocks: number;
  bounds: PartBox;
  position: Position;
  positions: Position[];
  owner?: T;
};

type FloatingTraversal<T extends FloatingVoxel> = {
  seeds: Iterable<T>;
  voxelAt: VoxelAt<T>;
  claim: (voxel: T) => boolean;
  visit: () => void;
  anchor?: (voxel: T) => boolean;
  exempt?: (voxel: T) => boolean;
  sampleLimit?: number;
  complete: (component: FloatingComponent<T>, floating: boolean) => void;
};

// Keep this order for the workflow rule's first owner and position sample.
const neighbors = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]] as const;
const excluded = /^minecraft:(?:air|cave_air|void_air|water|lava)$/;

export function readFloatingState(state: string): FloatingState {
  const qualified = state.split("[", 1)[0].includes(":") ? state : `minecraft:${state}`;
  return parseBlockState(qualified) ?? { id: qualified, properties: {} };
}

export const floatingSolid = ({ shape }: FloatingVoxel) => !excluded.test(shape.id);

/** Decorations whose block state declares a side or overhead attachment may span intentional air. */
function attachmentDecoration({ shape: { id, properties } }: FloatingVoxel): boolean {
  if (properties.hanging === "true" && /(?:lantern|hanging_sign)$/.test(id)) return true;
  if (/^minecraft:(?:hanging_roots|spore_blossom|cave_vines(?:_plant)?|weeping_vines(?:_plant)?)$/.test(id)) return true;
  return ["minecraft:vine", "minecraft:glow_lichen"].includes(id)
    && ["up", "north", "south", "east", "west", "down"].some(side => properties[side] === "true");
}

function supportedWaterSurfaceBlock(voxel: FloatingVoxel, voxelAt: VoxelAt<FloatingVoxel>): boolean {
  const { id } = voxel.shape;
  if (id !== "minecraft:lily_pad" && id !== "minecraft:frogspawn") return false;
  const { x, y, z } = voxel.position;
  const below = voxelAt(x, y - 1, z)?.shape;
  return below?.id === "minecraft:water" && (below.properties.level ?? "0") === "0";
}

function observe<T extends FloatingVoxel>(component: FloatingComponent<T>, voxel: T, sampleLimit: number) {
  const { position } = voxel;
  component.blocks++;
  if (!component.owner && voxel.partId) component.owner = voxel;
  if (component.positions.length < sampleLimit) component.positions.push(position);
  if (compareRowPositions(position, component.position) < 0) component.position = position;
  for (const axis of axes) {
    component.bounds.min[axis] = Math.min(component.bounds.min[axis], position[axis]);
    component.bounds.max[axis] = Math.max(component.bounds.max[axis], position[axis]);
  }
}

/** Claims each occupied coordinate once, retaining only the current and next breadth-first layers. */
export function traverseFloating<T extends FloatingVoxel>(source: FloatingTraversal<T>): void {
  const { seeds, voxelAt, claim, visit, anchor, exempt, sampleLimit = 0, complete } = source;
  let layer: T[] = [], next: T[] = [];
  for (const seed of seeds) {
    if (!floatingSolid(seed) || !claim(seed)) continue;
    const { position } = seed;
    const component: FloatingComponent<T> = { blocks: 0, position, bounds: { min: { ...position }, max: { ...position } }, positions: [] };
    let anchored = false, allExempt = true;
    layer.push(seed);
    while (layer.length) {
      for (const voxel of layer) {
        visit();
        observe(component, voxel, sampleLimit);
        const { x, y, z } = voxel.position;
        anchored ||= y === 0 || !!anchor?.(voxel);
        const exemptCell = attachmentDecoration(voxel) || supportedWaterSurfaceBlock(voxel, voxelAt) || !!exempt?.(voxel);
        allExempt &&= exemptCell;
        for (const [dx, dy, dz] of neighbors) {
          const neighbor = voxelAt(x + dx, y + dy, z + dz);
          if (neighbor && floatingSolid(neighbor) && claim(neighbor)) next.push(neighbor);
        }
      }
      layer.length = 0;
      [layer, next] = [next, layer];
    }
    complete(component, !anchored && !allExempt);
  }
}
