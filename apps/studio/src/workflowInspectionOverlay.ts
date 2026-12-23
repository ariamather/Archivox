import {
  SCENE_PAGE_SIZE, scenePageCoordsFromKey, scenePagePosition, type SceneBlock, type ScenePageRoot,
} from "../../../packages/core/src/index.ts";
import { AIR } from "../../../packages/core/src/sceneValues.ts";
import type { WorkflowSize } from "../../../packages/core/src/workflow.ts";
import { maxSnapshotRows, maxOwnershipSpans } from "@voxel/workflow-kernel/workflowInspection";
import { preflightToolRows, sceneToolBudget, SceneToolMeter } from "./sceneToolRead.ts";
import { isVoxelAir } from "./voxelFaces.ts";

export function usesInspectionOverlay(baseRows: number, changes: number, spans: number) {
  return baseRows + changes > maxSnapshotRows && spans <= maxOwnershipSpans;
}

function inInspectionBounds({ x, y, z }: Pick<SceneBlock, "x" | "y" | "z">, size: WorkflowSize) {
  return Number.isInteger(x) && x >= 0 && x < size.width && Number.isInteger(y) && y >= 0 && y < size.height &&
    Number.isInteger(z) && z >= 0 && z < size.length;
}

function* discardedInspectionCells(root: ScenePageRoot, size: WorkflowSize, signal?: AbortSignal, meter?: SceneToolMeter) {
  for (const key of root.pageKeys()) {
    signal?.throwIfAborted();
    const coords = scenePageCoordsFromKey(key);
    const page = root.pageAt(coords.px, coords.py, coords.pz)!;
    const first = scenePagePosition(page, 0);
    const last = scenePagePosition(page, SCENE_PAGE_SIZE ** 3 - 1);
    const inside = inInspectionBounds(first, size) && inInspectionBounds(last, size);
    const match = inside ? isVoxelAir : () => true;
    for (const index of root.matchingIndices(coords, match)) {
      meter?.visit(1);
      const point = scenePagePosition(page, index);
      if (inside || !inInspectionBounds(point, size) || isVoxelAir(page.stateForId(page.stateIdAt(index))!)) yield point;
    }
  }
}

export function inspectionGeometryRows(root: ScenePageRoot, size: WorkflowSize, signal?: AbortSignal) {
  let count = root.blockCount;
  for (const _ of discardedInspectionCells(root, size, signal)) count--;
  return count;
}

/** Apply the inspector's ordered geometry semantics to the pinned page tree before collecting rows. */
export function reviewInspectionRoot(base: ScenePageRoot, changes: readonly SceneBlock[], size: WorkflowSize, signal?: AbortSignal) {
  const budget = sceneToolBudget("workflow review overlay", { signal });
  const meter = new SceneToolMeter(budget);
  preflightToolRows(changes, budget, meter);
  function* geometryChanges() {
    for (const point of discardedInspectionCells(base, size, signal, meter)) yield { ...point, state: AIR };
    for (const block of changes) {
      signal?.throwIfAborted();
      if (!inInspectionBounds(block, size)) continue;
      const { x, y, z, state, entity } = block;
      if (isVoxelAir(state)) yield { x, y, z, state: AIR };
      else yield entity === undefined ? block : { x, y, z, state };
    }
  }
  // The page tree derives the net count from touched pages and shares all other pages.
  return base.withChanges(geometryChanges(), base.token, signal);
}
