import type { HistoryPoint } from "./historyReplay.ts";
import { sameWorkflowRef, type HistoryMetadata } from "./historySteps.ts";
import { samePart } from "./parts.ts";
import { sameSceneHead } from "./renderProtocol.ts";
import type { SceneHead } from "./sceneOverlay.ts";
import type { Stop } from "./scenePageRoot.ts";
import { sameWorkflowValue } from "./workflowScene.ts";

/** The caller's authenticated persisted head and retained branch identities. */
export interface ColdHistoryHead extends SceneHead {
  readonly id: string;
  readonly generation: number;
  readonly lineage: string;
  readonly baseId: string;
  readonly headEditId: string | null;
  readonly latestEditId: string | null;
  readonly root: string;
  readonly cursorPath: string | null;
  readonly tipPath: string | null;
}

export interface ColdHistoryEndpoint {
  readonly version: number;
  /** At version zero the identity is baseId. */
  readonly id: string;
  readonly root: string;
  readonly path: string | null;
}

export interface ColdHistoryMoveBinding {
  readonly head: ColdHistoryHead;
  readonly from: ColdHistoryEndpoint;
  readonly to: ColdHistoryEndpoint;
}

const counterKeys = ["cursor", "latestVersion", "revision", "blockRevision"] as const;
const branchKeys = [...counterKeys, "id", "lineage", "baseId", "headEditId", "latestEditId", "root", "cursorPath", "tipPath"] as const;

export function sameColdHistoryHead(left: ColdHistoryHead, right: ColdHistoryHead): boolean {
  return left.generation === right.generation && branchKeys.every(key => left[key] === right[key]);
}

function nonEmpty(value: string | null): value is string {
  return typeof value === "string" && value.length > 0;
}

function validNode(at: number, id: string | null, path: string | null) {
  return at === 0 ? id === null && path === null : nonEmpty(id) && nonEmpty(path);
}

export function ownColdHistoryHead(head: ColdHistoryHead): ColdHistoryHead {
  if (![head.generation, ...counterKeys.map(key => head[key])].every(value => Number.isSafeInteger(value) && value >= 0) ||
      head.cursor > head.latestVersion || head.blockRevision > head.revision ||
      ![head.id, head.baseId, head.lineage, head.root].every(nonEmpty) ||
      !validNode(head.cursor, head.headEditId, head.cursorPath) || !validNode(head.latestVersion, head.latestEditId, head.tipPath) ||
      head.cursor === head.latestVersion && (head.headEditId !== head.latestEditId || head.cursorPath !== head.tipPath)) {
    throw new RangeError("Invalid cold history head");
  }
  const { id, generation, lineage, baseId, headEditId, latestEditId, root, cursorPath, tipPath,
    cursor, latestVersion, revision, blockRevision } = head;
  return Object.freeze({ id, generation, lineage, baseId, headEditId, latestEditId, root, cursorPath, tipPath,
    cursor, latestVersion, revision, blockRevision });
}

function matchesCursor(head: ColdHistoryHead, at: ColdHistoryEndpoint) {
  return at.version === head.cursor && at.id === (head.headEditId ?? head.baseId) && at.root === head.root && at.path === head.cursorPath;
}

export function checkHistorySelection(point: HistoryPoint, scene: SceneHead, head: ColdHistoryHead) {
  const token = point.root.token;
  if (!sameSceneHead(scene, head) || point.version !== head.cursor || point.id !== (head.headEditId ?? head.baseId) ||
      token.projectId !== head.lineage || token.cursor !== head.cursor || token.blockRevision !== head.blockRevision ||
      token.confirmedRevision !== head.revision || token.draftRevision !== head.revision) {
    throw new RangeError("Selected history point does not match its head");
  }
}

export function checkColdMove(head: ColdHistoryHead, binding: ColdHistoryMoveBinding) {
  const { from, to } = binding;
  if (!sameColdHistoryHead(head, binding.head) || !matchesCursor(head, from)) {
    throw new RangeError("Cold replay starts at a different history head");
  }
  if (!Number.isSafeInteger(to.version) || to.version < 0 || to.version > head.latestVersion || !nonEmpty(to.root) ||
      (to.version === 0 ? to.id !== head.baseId || to.path !== null : !nonEmpty(to.id) || to.id === head.baseId || !nonEmpty(to.path)) ||
      to.version === head.cursor && !matchesCursor(head, to) ||
      to.version === head.latestVersion && (to.id !== (head.latestEditId ?? head.baseId) || to.path !== head.tipPath)) {
    throw new RangeError("Cold replay target is outside the retained branch");
  }
}

export function checkColdConfirmation(before: ColdHistoryHead, after: ColdHistoryHead, scene: SceneHead, point: HistoryPoint,
  move?: ColdHistoryEndpoint) {
  if (after.id !== before.id || after.lineage !== before.lineage || after.baseId !== before.baseId ||
      after.generation !== before.generation + 1 || !sameSceneHead(scene, after) ||
      (after.headEditId ?? after.baseId) !== point.id || (before.root !== after.root) !== (before.blockRevision !== scene.blockRevision)) {
    throw new RangeError("Receipt does not match the cold history transition");
  }
  const matches = move ? matchesCursor(after, move) && after.latestEditId === before.latestEditId && after.tipPath === before.tipPath
    : after.cursor === after.latestVersion && after.headEditId === after.latestEditId && after.cursorPath === after.tipPath;
  if (!matches) throw new RangeError("Receipt does not match the cold history branch");
}

/** Side writes advance the generation without replacing the selected history or its redo tail. */
export function checkColdHeadAdoption(before: ColdHistoryHead, after: ColdHistoryHead) {
  if (after.generation < before.generation || !branchKeys.every(key => before[key] === after[key])) {
    throw new RangeError("Receipt does not match the selected cold history");
  }
}

/** Reverse insertion can change map order. Use the order authenticated by the record reader. */
export function orderedReplayPoint(point: HistoryPoint, ordered: HistoryMetadata, stop: Stop): HistoryPoint {
  const { metadata } = point;
  const mismatch = () => new RangeError("Ordered metadata disagrees with the replay target");
  if (metadata.title !== ordered.title || metadata.parts.size !== ordered.parts.size ||
      metadata.guideParents.size !== ordered.guideParents.size || !sameWorkflowValue(metadata.entry, ordered.entry) ||
      !sameWorkflowRef(metadata.workflow, ordered.workflow)) throw mismatch();
  for (const [id, part] of metadata.parts) {
    stop.throwIfAborted();
    const candidate = ordered.parts.get(id);
    if (candidate?.id !== part.id || !samePart(candidate, part)) throw mismatch();
  }
  for (const [id, parent] of metadata.guideParents) {
    stop.throwIfAborted();
    if (!ordered.guideParents.has(id) || ordered.guideParents.get(id) !== parent) throw mismatch();
  }
  return { ...point, metadata: ordered };
}
