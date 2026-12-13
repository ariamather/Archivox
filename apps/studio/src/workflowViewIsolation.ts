import type { SceneBlock } from "../../../packages/core/src/index.ts";
import type { PartOwnershipRecord, WorkflowGuide } from "../../../packages/core/src/workflow.ts";
import { maxPlacedBlocks } from "../../../packages/agent-tools/src/build-limits.ts";
import { appendIndexed } from "../../../packages/core/src/workflowGeometry.ts";
import { isVoxelAir } from "./buildVoxelFaces.ts";
import { buildPositionKey } from "@voxel/workflow-kernel/buildInspection";

type GuideIdentity = Pick<WorkflowGuide, "guideId" | "parentId">;

export function workflowSubtreeGuideIds(guides: readonly GuideIdentity[], subtreeGuideId: string): ReadonlySet<string> {
  const children = new Map<string, string[]>();
  if (!guides.some(guide => guide.guideId === subtreeGuideId)) throw new TypeError(`Unknown workflow subtree ${subtreeGuideId}.`);
  for (const { guideId, parentId } of guides) {
    if (parentId === undefined) continue;
    appendIndexed(children, parentId, guideId);
  }
  const selected = new Set<string>();
  const pending = [subtreeGuideId];
  while (pending.length) {
    const id = pending.pop()!;
    if (selected.has(id)) continue;
    selected.add(id);
    children.get(id)?.forEach(child => pending.push(child));
  }
  return selected;
}

type OwnershipLedger = { ownership: readonly PartOwnershipRecord[] };
export type WorkflowIsolationScene = OwnershipLedger & { guides: readonly GuideIdentity[]; blocks?: readonly SceneBlock[] };
export type WorkflowIsolationCandidate = OwnershipLedger & { changes?: readonly SceneBlock[] };

/** Render the highest selected owner at each cell. An omitted root selects the entire supplied guide registry. */
export function isolateWorkflowSubtree(scene: WorkflowIsolationScene, subtreeGuideId?: string,
  candidate?: WorkflowIsolationCandidate): SceneBlock[] {
  const guideIds = subtreeGuideId === undefined ? new Set(scene.guides.map(guide => guide.guideId)) : workflowSubtreeGuideIds(scene.guides, subtreeGuideId);
  const ownership = candidate?.ownership ?? scene.ownership;
  const partIds = new Set(ownership.filter(owner => guideIds.has(owner.guideId)).map(owner => owner.partId));
  const buriedState = (layers: PartOwnershipRecord["spans"][number]["under"]) => {
    for (let index = layers.length - 1; index >= 0; index--) {
      const layer = layers[index];
      if (layer.partId !== undefined && partIds.has(layer.partId)) return layer.state;
    }
  };
  // Ownership spans store states only. Visible cells can also retain their current block entity data.
  const entities = new Map<string, SceneBlock>();
  const keepEntity = (block: SceneBlock) => {
    if (block.entity) entities.set(buildPositionKey(block), block);
    else if (entities.size) entities.delete(buildPositionKey(block));
  };
  // A scene snapshot can repeat coordinates. Only candidate changes may clear a saved entity.
  scene.blocks?.forEach(block => { if (block.entity) keepEntity(block); });
  candidate?.changes?.forEach(keepEntity);
  const blocks: SceneBlock[] = [];
  for (const { partId, spans } of ownership) for (const { start, length, state, under } of spans) {
    const visible = partIds.has(partId);
    const selected = visible ? state : buriedState(under);
    // An owned air layer masks lower selected layers, including when the air itself is buried.
    if (selected === undefined || isVoxelAir(selected)) continue;
    if (length > maxPlacedBlocks - blocks.length) throw new RangeError("Workflow isolation exceeds the scene block limit.");
    const { x, y, z } = start;
    for (let dx = 0; dx < length; dx++) {
      const block: SceneBlock = { x: x + dx, y, z, state: selected };
      const current = visible && entities.size ? entities.get(buildPositionKey(block)) : undefined;
      if (current?.state === selected && current.entity) block.entity = current.entity.slice();
      blocks.push(block);
    }
  }
  return blocks;
}
