import type { HistoryPoint } from "./historyReplay.ts";
import { exportWorkflowState, freezeHistoryValue, historyToken, nextHistoryHead, sameWorkflowRef,
  type HistoryMetadata } from "./historySteps.ts";
import { samePart } from "./parts.ts";
import { SCENE_PAGE_VOLUME, type SceneCellChange, type ScenePageKey } from "./renderProtocol.ts";
import type { SceneHead, ScenePatch } from "./sceneOverlay.ts";
import { sameHistoryPage, type PageReplacement, type ScenePageRoot, type Stop } from "./scenePageRoot.ts";
import { encodeBlock, sameBlock } from "./sceneValues.ts";

const pageChanges = new WeakMap<ScenePatch, readonly ScenePageKey[]>();

/** Exact changed pages of a replayed move, without materializing its compatibility cell delta. */
export function coldMovePageKeys(patch: ScenePatch): readonly ScenePageKey[] | undefined {
  return pageChanges.get(patch);
}

function changedPages(before: ScenePageRoot, after: ScenePageRoot, stop: Stop) {
  const pages: PageReplacement[] = [];
  for (const key of before.pageKeys()) {
    stop.throwIfAborted();
    const old = before.page(key)!, next = after.page(key) ?? null;
    if (!sameHistoryPage(old, next, stop)) pages.push({ key, before: old, after: next });
  }
  for (const key of after.pageKeys()) {
    stop.throwIfAborted();
    if (!before.page(key)) pages.push({ key, before: null, after: after.page(key)! });
  }
  return pages;
}

function cellChanges(pages: readonly PageReplacement[]) {
  const cells: SceneCellChange[] = [];
  for (const page of pages) {
    for (let i = 0; i < SCENE_PAGE_VOLUME; i++) {
      const before = page.before?.blockAt(i), after = page.after?.blockAt(i);
      if (sameBlock(before, after)) continue;
      const { x, y, z } = (after ?? before)!;
      cells.push(freezeHistoryValue({ position: { x, y, z }, before: before && encodeBlock(before), after: after && encodeBlock(after) }));
    }
  }
  return Object.freeze(cells.sort((a, b) => a.position.x - b.position.x || a.position.y - b.position.y || a.position.z - b.position.z));
}

function partChanges(before: HistoryMetadata, after: HistoryMetadata) {
  const ids = new Set([...before.parts.keys(), ...after.parts.keys()]);
  return Object.freeze(Array.from(ids, id => ({ id, before: before.parts.get(id), after: after.parts.get(id) }))
    .filter(part => !samePart(part.before, part.after)).map(part => Object.freeze(part)));
}

/** Compare selected endpoints. A canceled-out interval or metadata-only jump shares the live geometry. */
export function prepareColdRootMove(from: HistoryPoint, head: SceneHead, target: HistoryPoint, blocksChanged: boolean, stop: Stop) {
  stop.throwIfAborted();
  const pages = blocksChanged ? changedPages(from.root, target.root, stop) : [];
  if (blocksChanged !== (pages.length > 0) || !blocksChanged && from.root.blockCount !== target.root.blockCount) {
    throw new RangeError("Replay geometry disagrees with the authenticated history endpoints");
  }
  const to = nextHistoryHead(head, target.version, head.latestVersion, blocksChanged);
  const root = from.root.withPages(pages, historyToken(from.root.token.projectId, to), stop);
  const before = from.metadata, after = target.metadata;
  const patch: ScenePatch = {
    from: head, to, kind: "move",
    get cells() { return cellChanges(pages); },
    get parts() { return partChanges(before, after); },
  };
  if (!sameWorkflowRef(before.workflow, after.workflow)) Object.defineProperty(patch, "workflow", {
    enumerable: true,
    get: () => freezeHistoryValue({ before: exportWorkflowState(before.workflow), after: exportWorkflowState(after.workflow) }),
  });
  pageChanges.set(patch, Object.freeze(pages.map(page => page.key)));
  return { patch: Object.freeze(patch), point: Object.freeze({ ...target, root }), pages };
}
