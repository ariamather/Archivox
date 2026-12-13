import { comparableBuildState, type BuildBlockCatalog } from "../../agent-tools/src/build-operations.ts";
import type { Position, SceneBlock } from "../../core/src/index.ts";
import type { PartOwnershipRecord, WorkflowCandidate } from "../../core/src/workflow.ts";
import { hashReplicationBytes } from "../../core/src/workflowReplicationEvidence.ts";
import { programLimits } from "./agentProgramsModel.ts";
import { changedOwnershipRanges, ownershipIndex, spanTouchesPart } from "./workflowOwnershipRanges.ts";
import { buildPositionKey } from "./buildInspection.ts";
import { blockTemplate } from "../../mod-resources/src/block-templates.ts";
import { shellDiffApproved, shellDiffMatchesCandidate, type ShellDiffApproval } from "../../core/src/workflowShellConflict.ts";
import { digestWorkflowJson } from "./workflowDigest.ts";

export function entityDigest(block?: SceneBlock) {
  return block?.entity === undefined ? undefined : hashReplicationBytes(block.entity);
}

export async function shellEntityDigest(before: SceneBlock, after: SceneBlock) {
  return digestWorkflowJson([await entityDigest(before), await entityDigest(after)]);
}

/** Only visible, identified spans can authorize an entity edit. Keep long runs compressed. */
export function templateOwners(parts: readonly PartOwnershipRecord[], touchingPart?: string) {
  return ownershipIndex(parts, undefined, (span, owner) => span.entityHash !== undefined &&
    (touchingPart === undefined || spanTouchesPart(span, owner, touchingPart)));
}

type Observations = NonNullable<WorkflowCandidate["baseTemplateEntities"]>;

async function matchesTemplate(block: SceneBlock | undefined, hash: string | undefined, dataVersion: number | undefined,
  matchesState: (block: SceneBlock) => boolean) {
  return !!block?.entity && !!blockTemplate(block.state, dataVersion) && matchesState(block) && await entityDigest(block) === hash;
}

function observedPosition(key: string): Position {
  const [x, y, z] = key.split(",").map(Number);
  const position = { x, y, z };
  if (![x, y, z].every(Number.isSafeInteger) || key !== buildPositionKey(position)) throw new Error("Invalid observed template position.");
  return position;
}

/** Observations describe the original scene even when the final delta contains only ownership metadata. */
export function netBaseTemplateEntities(ownership: PartOwnershipRecord[], observed: Observations,
  released: Record<string, string> = {}) {
  const entries = Object.entries(observed), provisional = Object.entries(released);
  if (!entries.length && !provisional.length) return {};
  if (entries.length + provisional.length > programLimits.maxChanges) throw new RangeError("Too many observed template cells.");
  const afterAt = templateOwners(ownership);
  const finalOwner = (key: string, partId: string) => {
    const after = afterAt(observedPosition(key));
    if (after && after.partId !== partId) throw new Error("Cannot transfer a template to another owner in the same commit.");
    return after;
  };
  for (const [key, { partId }] of entries) finalOwner(key, partId);
  // A provisional template created and then released has no original entity digest.
  // Remember its owner across subsequent repairs even if its net voxel delta is empty.
  const absent = provisional.filter(([key, partId]) => !finalOwner(key, partId));
  return { ...(entries.length && { baseTemplateEntities: observed }),
    ...(absent.length && { releasedDraftTemplates: Object.fromEntries(absent) }) };
}

/** Compare stored ownership with the live overlay before atomically staging the reviewed candidate. */
export async function verifyTemplateEntityChanges(parts: PartOwnershipRecord[], candidate: WorkflowCandidate<string>,
  blockAt: (p: Position) => SceneBlock | undefined, catalog?: BuildBlockCatalog, dataVersion?: number, approval?: ShellDiffApproval) {
  const beforeAt = templateOwners(parts), afterAt = templateOwners(candidate.ownership);
  const affected = new Set(candidate.affectedPartIds);
  const observations = candidate.baseTemplateEntities ?? {};
  const diff = candidate.shellConflictDiff;
  const signed = diff && shellDiffMatchesCandidate(candidate, diff) && shellDiffApproved(diff, approval);
  const reviewed = new Map(diff?.cells.filter(cell => cell.entityHash).map(cell => [buildPositionKey(cell.position), cell]));
  for (const [key, observed] of Object.entries(observations)) {
    const p = observedPosition(key), original = blockAt(p), before = beforeAt(p);
    if (!before || before.partId !== observed.partId || before.span.entityHash !== observed.entityHash ||
        !await matchesTemplate(original, observed.entityHash, dataVersion, block =>
          comparableBuildState(block, catalog) === comparableBuildState({ ...p, state: before.span.state }, catalog))) {
      throw new Error("The candidate would overwrite a protected block entity.");
    }
  }
  const writes = new Set<string>();
  for (const change of candidate.changes) {
    const key = buildPositionKey(change), before = beforeAt(change), after = afterAt(change);
    const original = blockAt(change);
    const cell = reviewed.get(key);
    const authorized = signed && cell && original && cell.before === original.state && cell.after === change.state &&
      cell.entityHash === await shellEntityDigest(original, change);
    if (cell && !authorized) throw new Error("The shell review does not authorize this protected block entity.");
    if (original?.entity !== undefined || before) {
      if (!authorized && !(before && affected.has(before.partId) && observations[key])) throw new Error("The candidate would overwrite a protected block entity.");
      if (authorized && before && await entityDigest(original) !== before.span.entityHash) throw new Error("The owned template contains an external edit.");
    }
    if (change.entity !== undefined || after) {
      if (!after || !affected.has(after.partId) || !authorized && before && before.partId !== after.partId ||
          !await matchesTemplate(change, after.span.entityHash, dataVersion, block => after.span.state === block.state)) {
        throw new Error("The candidate template entity does not match its owner or digest.");
      }
    }
    writes.add(key);
  }
  // Old persisted candidates may omit observations. Never accept a new, lost or transferred claim
  // merely because an unchanged voxel was elided from the net delta.
  for (const { min, max, before, after } of changedOwnershipRanges(parts, candidate.ownership)) {
    const beforeHash = before?.span.entityHash, afterHash = after?.span.entityHash;
    // Relinquishing plain stale ownership is legal, including when a user has since placed an entity.
    if (!beforeHash && !after) continue;
    for (let x = min.x; x <= max.x; x++) {
      const p = { x, y: min.y, z: min.z }, key = buildPositionKey(p);
      if (writes.has(key)) continue;
      if (beforeHash && afterHash && before.owner !== after.owner) throw new Error("Cannot transfer a template to another owner in the same commit.");
      if (beforeHash || afterHash) {
        if (!before || !after || !observations[key] || beforeHash !== afterHash || before.span.state !== after.span.state ||
            before.span.priority !== after.span.priority && !affected.has(before.owner)) {
          throw new Error("Template ownership changed without a matching observed entity.");
        }
      } else if (blockAt(p)?.entity !== undefined) throw new Error("The candidate would claim a protected block entity.");
    }
  }
}
