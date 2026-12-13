import type { PartBox, Position, SceneBlock } from "../../core/src/index.ts";
import type { OwnedSpan, PartOwnershipRecord, ShellConflictCell, ShellConflictCluster, ShellSource, WorkflowCandidate, WorkflowSceneState } from "../../core/src/workflow.ts";
import { maxShellConflictCells } from "../../core/src/workflowShellConflict.ts";
import { appendIndexed, containsPoint } from "../../core/src/workflowGeometry.ts";
import { sameEntity } from "../../core/src/sceneOverlay.ts";
import { AIR } from "../../schematic/src/exchange-common.ts";
import { buildAxes, buildPositionKey, compareBuildPositions } from "./buildInspection.ts";
import { entityDigest, shellEntityDigest } from "./workflowTemplateEntities.ts";
import { digestWorkflowJson, digestWorkflowRows } from "./workflowDigest.ts";
import { expandBounds } from "./workflowGeometry.ts";
import { adjacentOwnershipSpans, lastMatchingLayer, ownershipIndex, spanEnd } from "./workflowOwnershipRanges.ts";
import { workflowBudget, type WorkflowBuildPhase, type WorkflowShellBaseline } from "./agentProgramsV2Model.ts";
import { programLimits } from "./agentProgramsModel.ts";

// Limit variable-length cell data before computing components and serializing their evidence.
const maxTextBytes = 16 * 1024 * 1024;
const airStates = new Set([AIR, "minecraft:cave_air", "minecraft:void_air", "air", "cave_air", "void_air"]);

/** Only parts of the accepted interior guides may freely edit their own imported cells. */
export function shellOwners(source: ShellSource, scene: WorkflowSceneState, active?: { partId: string; guideId: string }) {
  if (source === "shell_lock") {
    const locked = new Set<string | undefined>(scene.shellLock?.partIds);
    return (id: string | undefined, _position: Position) => locked.has(id);
  }
  const guides = new Map(scene.interior?.guides.map(guide => [guide.guideId, guide.boxes]));
  const parts = new Map(scene.ownership.map(part => [part.partId, guides.get(part.guideId)]));
  if (active) parts.set(active.partId, guides.get(active.guideId));
  return (id: string | undefined, p: Position) => !id || !parts.get(id)?.some(box => containsPoint(box, p));
}

function originalShell(source: ShellSource, isShell: ReturnType<typeof shellOwners>, before: SceneBlock, entry?: { partId: string; span: OwnedSpan }) {
  const { state } = before;
  if (airStates.has(state)) return;
  if (isShell(entry?.partId, before) || source === "imported_shell" && (entry?.span.state !== state || before.entity && !entry?.span.entityHash)) {
    return { partId: entry?.partId };
  }
  // Restoring the visible shell material through several overlays cannot give a part a freely writable shell cell.
  return lastMatchingLayer(entry?.span.under ?? [], layer => layer.state === state && isShell(layer.partId, before));
}

/** Classify original shell cells independently of review approvals and construction permits. */
export function protectedShellAt(source: ShellSource, scene: WorkflowSceneState): (before: SceneBlock) => boolean {
  const isShell = shellOwners(source, scene);
  const ownerAt = ownershipIndex(scene.ownership);
  return before => originalShell(source, isShell, before, ownerAt(before)) !== undefined;
}

export function assertShellReviewBase(phase: WorkflowBuildPhase, scene: WorkflowSceneState, { source, marker }: WorkflowShellBaseline) {
  const approved = source === "shell_lock" ? scene.shellLock?.partIds.length && scene.shellLock.baseMarker
    : source === "imported_shell" && !scene.shellLock && scene.importedShellMarker;
  if (phase !== "interior" || !approved || approved !== marker || marker !== scene.interior?.baseMarker) {
    throw new Error("Shell review source does not match the approved interior baseline.");
  }
}

type RestoredHash = { x: number; hash: string };
function restoreSpanHashes(span: OwnedSpan, restored?: RestoredHash[]): OwnedSpan[] {
  if (!restored) return [span];
  let x = span.start.x;
  const spans: OwnedSpan[] = [];
  const slice = (start: number, end: number) => ({ ...span, start: { ...span.start, x: start }, length: end - start });
  for (const cell of restored.sort((a, b) => a.x - b.x)) {
    if (x < cell.x) spans.push(slice(x, cell.x));
    spans.push({ ...slice(cell.x, cell.x + 1), entityHash: cell.hash });
    x = cell.x + 1;
  }
  if (x < spanEnd(span)) spans.push(slice(x, spanEnd(span)));
  return spans;
}

/** A released provisional cover exposes the original bytes and original owner's template digest. */
export function restoreShellUnderlays(original: Map<string, SceneBlock>, writes: Iterable<SceneBlock>, ownership: PartOwnershipRecord[],
  scene: WorkflowSceneState, source: ShellSource, restore: (key: string, before: SceneBlock) => void) {
  const budget = workflowBudget(Date.now() + programLimits.timeoutMs);
  const isShell = shellOwners(source, scene);
  let beforeAt: ReturnType<typeof ownershipIndex> | undefined, afterAt: typeof beforeAt;
  const restored = new Map<OwnedSpan, RestoredHash[]>();
  for (const next of writes) {
    budget.visit();
    const key = buildPositionKey(next);
    const before = original.get(key);
    if (!before?.entity || next.entity || next.state !== before.state) continue;
    beforeAt ??= ownershipIndex(scene.ownership, budget.visit);
    afterAt ??= ownershipIndex(ownership, budget.visit);
    const initial = beforeAt(before), after = afterAt(next);
    if (after?.partId !== initial?.partId || !originalShell(source, isShell, before, initial)) continue;
    restore(key, before);
    if (after && initial?.span.entityHash && !after.span.entityHash) {
      appendIndexed(restored, after.span, { x: next.x, hash: initial.span.entityHash });
    }
  }
  if (!restored.size) return ownership;
  return ownership.map(part => {
    if (!part.spans.some(span => restored.has(span))) return part;
    const spans: OwnedSpan[] = [];
    for (const span of part.spans.flatMap(span => restoreSpanHashes(span, restored.get(span)))) {
      const prior = spans.at(-1);
      if (adjacentOwnershipSpans(prior, span)) spans[spans.length - 1] = { ...prior, length: prior.length + span.length };
      else spans.push(span);
    }
    return { ...part, spans };
  });
}

/** Permits remain scoped to a live locked host and the approved plan's marker. */
export function permittedPositions(scene: WorkflowSceneState, visit: () => void) {
  const regions = new Map<string, PartBox[]>();
  const marker = scene.shellLock?.baseMarker;
  if (marker && scene.interior?.baseMarker === marker) {
    for (const permit of scene.interior.permits) {
      if (permit.baseMarker !== marker) continue;
      const boxes = regions.get(permit.hostPartId) ?? [];
      boxes.push(...permit.boxes);
      regions.set(permit.hostPartId, boxes);
    }
  }
  return (owner: string | undefined, p: Position) => owner !== undefined && regions.get(owner)?.some(box => {
    visit();
    return containsPoint(box, p);
  });
}

function clusterCells(cells: ShellConflictCell[], visit: () => void): ShellConflictCluster[] {
  const remaining = new Map(cells.map(cell => [buildPositionKey(cell.position), cell]));
  const clusters: ShellConflictCluster[] = [];
  for (const seed of cells) {
    const sample = seed.position, key = buildPositionKey(sample);
    if (!remaining.delete(key)) continue;
    const cluster = { id: "cluster:" + key, bounds: { min: { ...sample }, max: { ...sample } }, cellCount: 0,
      sampleCoord: { ...sample }, touchesEntity: false };
    const pending = [seed];
    while (pending.length) {
      visit();
      const cell = pending.pop()!;
      cell.clusterId = cluster.id;
      cluster.cellCount++;
      cluster.touchesEntity ||= cell.entityHash !== undefined;
      expandBounds(cluster.bounds, cell.position);
      for (const axis of buildAxes) {
        for (const offset of [-1, 1]) {
          const adjacent = buildPositionKey({ ...cell.position, [axis]: cell.position[axis] + offset });
          const neighbour = remaining.get(adjacent);
          if (neighbour) {
            remaining.delete(adjacent);
            pending.push(neighbour);
          }
        }
      }
    }
    clusters.push(cluster);
  }
  return clusters;
}

/** Reclassify the final net delta against original blocks and ownership, including after batch/draft folding. */
export async function finalizeShellConflict<Id extends string>(candidate: WorkflowCandidate<Id>, blocks: readonly SceneBlock[] | Map<string, SceneBlock>,
  scene: WorkflowSceneState, phase: WorkflowBuildPhase, baseline?: WorkflowShellBaseline,
  budget = workflowBudget(Date.now() + programLimits.timeoutMs)): Promise<WorkflowCandidate<Id>> {
  if (!baseline) return candidate;
  budget.check();
  assertShellReviewBase(phase, scene, baseline);
  const { source } = baseline;
  const { shellConflictDiff: _prior, ...result } = candidate;
  if (!candidate.changes.length) return result;
  const original = blocks instanceof Map ? blocks : touchedBlocks(blocks, candidate.changes, budget.visit);
  const isShell = shellOwners(source, scene);
  const beforeOwner = ownershipIndex(scene.ownership, budget.visit);
  const afterOwner = ownershipIndex(candidate.ownership, budget.visit);
  const permitted = permittedPositions(scene, budget.visit);
  const cells: ShellConflictCell[] = [];
  let textBytes = 0;
  for (const change of candidate.changes) {
    budget.visit();
    const before = original.get(buildPositionKey(change));
    if (!before) continue;
    const entry = beforeOwner(change);
    if (entry?.span.entityHash && await entityDigest(before) !== entry.span.entityHash) throw new Error("The owned template contains an external edit.");
    const shell = originalShell(source, isShell, before, entry);
    if (!shell || !before.entity && !change.entity && permitted(shell.partId, change)) continue;
    if (before.state === change.state && sameEntity(before.entity, change.entity)) continue;
    const next = afterOwner(change)?.partId;
    // Releasing an interior overlay reveals an older layer. The released part owns that repair.
    const released = entry && !isShell(entry.partId, before) &&
      entry.span.under.some(layer => layer.partId === next && layer.state === change.state);
    const partId = released ? entry.partId : next;
    if (!partId) throw new Error("A shell proposal requires a responsible interior part.");
    const { x, y, z, state: after } = change;
    textBytes += 2 * (before.state.length + after.length + partId.length) + 256;
    if (cells.length >= maxShellConflictCells || textBytes > maxTextBytes) throw new RangeError("Shell conflict evidence exceeds the review budget.");
    const cell: ShellConflictCell = { position: { x, y, z }, before: before.state, after, partId, clusterId: "" };
    if (before.entity || change.entity) cell.entityHash = await shellEntityDigest(before, change);
    cells.push(cell);
  }
  if (!cells.length) return result;
  cells.sort((a, b) => compareBuildPositions(a.position, b.position));
  const clusters = clusterCells(cells, budget.visit);
  const { candidateId, baseMarker, baseGeneration } = candidate;
  const hashes = await digestWorkflowRows(cells, 512, budget.check);
  // The receipt binds the candidate and base separately. Equivalent net evidence has a stable content digest.
  const diffDigest = await digestWorkflowJson(["shell-diff-v1", source, hashes]);
  budget.check();
  return { ...result, shellConflictDiff: { candidateId, baseMarker, baseGeneration, shellSource: source, diffDigest, cells, clusters } };
}

function touchedBlocks(blocks: readonly SceneBlock[], changes: readonly SceneBlock[], visit: () => void): Map<string, SceneBlock> {
  const touched = new Set(changes.map(change => {
    visit();
    return buildPositionKey(change);
  }));
  const original = new Map<string, SceneBlock>();
  for (const block of blocks) {
    visit();
    const key = buildPositionKey(block);
    if (touched.has(key)) original.set(key, block);
  }
  return original;
}
