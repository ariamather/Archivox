import { workflowArtifactWith } from "../../../packages/core/src/workflowRunArtifacts.ts";
import { replicationStages } from "./workflowReplicationStages.ts";
import { workflowReferenceFor, type MacroSpatialSpec, type WorkflowRun } from "../../../packages/core/src/workflow.ts";
import { prepareReplicationEvidence, prepareReplicationLayout, replicationWaiverDigests, replicationWaiverLayoutDigest,
  replicationWaiverReferenceDigest, validateReplicationReferencePack, type PreparedReplicationEvidence,
  type PreparedReplicationLayout, type ReplicationWaiver, type ReplicationWaiverAudit, type StrictReplicationPack,
  type WorkflowReplicationState } from "../../../packages/core/src/workflowReplication.ts";
import { replicationCheckLimit } from "../../../packages/core/src/workflowReplicationValidation.ts";
import { scopeId } from "./workflowReplicationPolicyAuthority.ts";

type CheckContext = PreparedReplicationLayout | PreparedReplicationEvidence;
type Retirement = ReplicationWaiverAudit["reason"];

async function reconcileWaivers(state: WorkflowReplicationState, runVersion: number,
  inspect: (waiver: ReplicationWaiver) => Retirement | ReplicationWaiver | Promise<Retirement | ReplicationWaiver>): Promise<WorkflowReplicationState> {
  const existing = state.waivers;
  if (!existing?.length) return state;
  const waivers: ReplicationWaiver[] = [], expired: ReplicationWaiverAudit[] = [];
  const decisions = await Promise.all(existing.map(waiver => waiver.scopeId === scopeId ? inspect(waiver) : waiver));
  for (const [index, decision] of decisions.entries()) {
    if (typeof decision === "string") expired.push({ waiver: existing[index], reason: decision, runVersion });
    else waivers.push(decision);
  }
  if (!expired.length && waivers.every((waiver, index) => waiver === existing[index])) return state;
  return { ...state, waivers, ...(expired.length && {
    waiverAudit: [...state.waiverAudit ?? [], ...expired].slice(-2 * replicationCheckLimit),
  }) };
}

export function refreshReferenceWaivers(state: WorkflowReplicationState, runVersion: number, pack: StrictReplicationPack) {
  return reconcileWaivers(state, runVersion, async waiver =>
    await replicationWaiverReferenceDigest(pack, state.budgets, waiver.checkId) === waiver.referenceDigest ? waiver : "reference_changed");
}

function readStrictPack(run: WorkflowRun) {
  const reference = workflowReferenceFor(run, scopeId);
  if (!reference) return;
  const pack = validateReplicationReferencePack(reference.reference);
  return pack.mode === "strict" ? pack : undefined;
}

export async function refreshLayoutWaivers(run: WorkflowRun, state: WorkflowReplicationState,
  previous: MacroSpatialSpec | undefined, draft: MacroSpatialSpec | undefined) {
  if (!state.waivers?.length || !previous && !draft) return state;
  const pack = readStrictPack(run);
  if (!pack) return state;
  const checks = new Map(pack.checklist.map(item => [item.checkId, item]));
  return reconcileWaivers(state, run.runVersion, async waiver => {
    const item = checks.get(waiver.checkId);
    if (!item) return "reference_changed";
    const approvedDigest = waiver.layoutDigest ?? (waiver.stage === "G1" ? waiver.relatedPartsDigest :
      previous && await replicationWaiverLayoutDigest(previous, item));
    if (draft && approvedDigest !== await replicationWaiverLayoutDigest(draft, item)) return "layout_changed";
    // Remember the old geometry baseline when a rollback removes a draft before its replacement arrives.
    return !waiver.layoutDigest && approvedDigest ? { ...waiver, layoutDigest: approvedDigest } : waiver;
  });
}

async function inspectWaiver(context: CheckContext, waiver: ReplicationWaiver): Promise<Retirement | ReplicationWaiver> {
  const layout = context.stage === "G1" ? context : context.layout;
  if (!layout.checks.some(check => check.item.checkId === waiver.checkId)) return "reference_changed";
  const current = await replicationWaiverDigests(context, waiver.checkId);
  if (waiver.referenceDigest !== current.referenceDigest) return "reference_changed";
  if (waiver.layoutDigest && waiver.layoutDigest !== current.layoutDigest) return "layout_changed";
  if (waiver.relatedPartsDigest !== current.relatedPartsDigest) return context.stage === "G1" ? "layout_changed" : "candidate_changed";
  return waiver.layoutDigest ? waiver : { ...waiver, layoutDigest: current.layoutDigest };
}

export async function currentWaivers(context: CheckContext, state: WorkflowReplicationState) {
  const matching = state.waivers?.filter(waiver => waiver.scopeId === scopeId && waiver.stage === context.stage) ?? [];
  const current = await Promise.all(matching.map(waiver => inspectWaiver(context, waiver)));
  return current.filter(waiver => typeof waiver !== "string");
}

export function refreshReviewWaivers(context: CheckContext, state: WorkflowReplicationState, runVersion: number) {
  return reconcileWaivers(state, runVersion, waiver => waiver.stage === context.stage ? inspectWaiver(context, waiver) : waiver);
}

/** Evaluate a build submission before the shell review opens an inspection. */
export async function refreshCandidateWaivers(run: WorkflowRun, state: WorkflowReplicationState) {
  const { camera, additionalCameras, layoutApproval } = state;
  if (!camera || !layoutApproval || !state.waivers?.some(waiver => waiver.stage === "Check-2")) return state;
  const stages = replicationStages(run);
  const layout = workflowArtifactWith(run, stages.layout, "macro", scopeId), build = workflowArtifactWith(run, stages.build, "candidate", scopeId);
  if (!layout?.requiredBounds || !build) return state;
  const pack = readStrictPack(run);
  if (!pack) return state;
  const prepared = await prepareReplicationLayout({ scopeId, size: layout.requiredBounds, pack,
    layout: { macro: layout.macro, camera, additionalCameras, budgets: state.budgets } });
  const { candidateId, baseMarker, baseGeneration, ownership } = build.candidate;
  const evidence = await prepareReplicationEvidence(prepared, layoutApproval, { candidateId, baseMarker, baseGeneration,
    source: { kind: "ownership", ownership, size: layout.requiredBounds } });
  return refreshReviewWaivers(evidence, state, run.runVersion);
}

export async function saveWaiver(state: WorkflowReplicationState, runVersion: number, waiver: ReplicationWaiver) {
  const next = await reconcileWaivers(state, runVersion, old => old.stage === waiver.stage && old.checkId === waiver.checkId ? "replaced" : old);
  return { ...next, waivers: [...next.waivers ?? [], waiver] };
}
