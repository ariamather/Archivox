import type { Position } from "../../core/src/parts.ts";
import { formatSortedBlockState, parseBlockState } from "./blockstates.ts";
import { horizontalDirections, horizontalOffsets, isHorizontalDirection, rotateHorizontal, type HorizontalDirection } from "./state-rotation.ts";

type State = NonNullable<ReturnType<typeof parseBlockState>>;
type Family = "stairs" | "wood_fence" | "nether_fence" | "gate" | "pane" | "wall";

export type ConnectionReader = (position: Position) => string | undefined;
export type FullCubeCheck = (blockId: string) => boolean;

function family(state: State | null): Family | undefined {
  if (!state) return;
  const { id, properties } = state;
  if (id.endsWith("_stairs") && "half" in properties && "facing" in properties) return "stairs";
  if (!id.startsWith("minecraft:")) return;
  if (id.endsWith("_fence_gate")) return "gate";
  if (id === "minecraft:nether_brick_fence") return "nether_fence";
  if (id.endsWith("_fence")) return "wood_fence";
  if (id === "minecraft:glass_pane" || id.endsWith("_stained_glass_pane") || id === "minecraft:iron_bars") return "pane";
  if (id.endsWith("_wall") && "up" in properties) return "wall";
}

const opposite = (direction: HorizontalDirection) => rotateHorizontal(direction, 2);
const perpendicular = (direction: HorizontalDirection, axis: HorizontalDirection) =>
  direction !== axis && direction !== opposite(axis);

function stairShape(state: State, side: (dir: HorizontalDirection) => State | null): string {
  const { facing, half } = state.properties;
  if (!isHorizontalDirection(facing)) return state.properties.shape;
  const stair = (dir: HorizontalDirection) => {
    const other = side(dir);
    return other && family(other) === "stairs" && other.properties.half === half ? other.properties.facing : undefined;
  };
  const left = rotateHorizontal(facing, 3);
  const front = stair(facing);
  if (isHorizontalDirection(front) && perpendicular(front, facing) && stair(opposite(front)) !== facing) {
    return front === left ? "outer_left" : "outer_right";
  }
  const back = stair(opposite(facing));
  if (isHorizontalDirection(back) && perpendicular(back, facing) && stair(back) !== facing) {
    return back === left ? "inner_left" : "inner_right";
  }
  return "straight";
}

const innerStairTurns = new Map<string, 1 | 3>([["inner_left", 3], ["inner_right", 1]]);

function sturdySide(state: State, face: HorizontalDirection, fullCube: FullCubeCheck): boolean {
  if (state.id.endsWith("_slab")) return state.properties.type === "double";
  if (family(state) !== "stairs") return fullCube(state.id);
  const { facing, shape } = state.properties;
  if (!isHorizontalDirection(facing) || shape?.startsWith("outer_")) return false;
  return face === facing || face === rotateHorizontal(facing, innerStairTurns.get(shape) ?? 0);
}

function bottomCovers(state: State | null, fullCube: FullCubeCheck, direction?: HorizontalDirection): boolean {
  if (!state) return false;
  if (state.id.endsWith("_slab")) return ["bottom", "double"].includes(state.properties.type);
  const kind = family(state);
  if (kind === "wall") return direction ? (state.properties[direction] ?? "none") !== "none" : state.properties.up === "true";
  if (kind === "stairs") return state.properties.half === "bottom";
  return fullCube(state.id);
}

const connectionGroups: Readonly<Partial<Record<Family, readonly Family[]>>> = {
  pane: ["pane", "wall"], wall: ["pane", "wall"], wood_fence: ["wood_fence"], nether_fence: ["nether_fence"],
};
const oppositePairs = [["north", "south"], ["east", "west"]] as const;

function joins(kind: Family, side: State | null, dir: HorizontalDirection, fullCube: FullCubeCheck): boolean {
  if (!side) return false;
  const other = family(side);
  if (other && connectionGroups[kind]?.includes(other)) return true;
  if (kind !== "pane" && other === "gate") {
    const facing = side.properties.facing;
    return isHorizontalDirection(facing) && perpendicular(facing, dir);
  }
  return sturdySide(side, opposite(dir), fullCube);
}

/** Returns the derived world state, or undefined when the cell needs no connection update. */
export function connectedBlockState(position: Position, state: string, read: ConnectionReader, fullCube: FullCubeCheck): string | undefined {
  const current = parseBlockState(state);
  const kind = family(current);
  if (!current || !kind || kind === "gate") return;
  const { x, y, z } = position;
  const side = (dir: HorizontalDirection) => {
    const delta = horizontalOffsets[dir];
    return parseBlockState(read({ x: x + delta.x, y, z: z + delta.z }) ?? "");
  };
  const next = { ...current.properties };
  if (kind === "stairs") next.shape = stairShape(current, side);
  else {
    const top = kind === "wall" ? read({ x, y: y + 1, z }) : undefined;
    const above = parseBlockState(top ?? "");
    for (const dir of horizontalDirections) {
      const attached = joins(kind, side(dir), dir, fullCube);
      next[dir] = kind === "wall" ? attached ? bottomCovers(above, fullCube, dir) ? "tall" : "low" : "none" : String(attached);
    }
    if (kind === "wall") {
      const connected = (direction: HorizontalDirection) => next[direction] !== "none";
      const needsPost = !horizontalDirections.some(connected) || oppositePairs.some(([a, b]) => connected(a) !== connected(b));
      const tallOpposite = oppositePairs.some(pair => pair.every(direction => next[direction] === "tall"));
      next.up = String(family(above) === "wall" && above?.properties.up === "true" ||
        needsPost || !tallOpposite && bottomCovers(above, fullCube));
    }
  }
  return Object.entries(next).some(([key, value]) => current.properties[key] !== value)
    ? formatSortedBlockState(current.id, Object.entries(next))
    : undefined;
}
