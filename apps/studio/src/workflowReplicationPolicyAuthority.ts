import { workflowArtifactWith } from "../../../packages/core/src/workflowRunArtifacts.ts";
import { workflowCurrentInstance } from "../../../packages/core/src/workflowRunProjection.ts";
import { workflowReferenceFor, workflowRootScope, workflowRunScope, type WorkflowRun } from "../../../packages/core/src/workflow.ts";
import { compareWorkflowText, invalid } from "../../../packages/core/src/workflowGeometry.ts";
import { prepareReplicationEvidence, prepareReplicationLayout, requireReplicationLayoutApproval, validateReplicationReferenceAssets,
  validateReplicationReferencePack, type PreparedReplicationLayout, type ReplicationReferencePack, type StrictReplicationPack,
  type WorkflowReplicationState } from "../../../packages/core/src/workflowReplication.ts";
import { readReplicationBudgets } from "../../../packages/core/src/workflowReplicationValidation.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { decodeReferenceBase64, readReferenceAssets } from "../../../packages/project-file/src/referenceAssets.ts";
import type { ReplicationAuthority } from "./workflowReplicationContract.ts";
import { referenceFronts, workflowReferenceFacing } from "./workflowReferenceFacing.ts";
import { sameReferenceRaster } from "./workflowReferenceImages.ts";
import { prepareWorkflowReferenceView, replicationReferenceCamera } from "./workflowReferenceCamera.ts";
import { planReplicationLayout, workflowDigest } from "./workflowRunState.ts";
import { workflowPixelBox } from "./workflowViewImages.ts";

import { replicationStages } from "./workflowReplicationStages.ts";

export const scopeId = workflowRootScope;
export { replicationCameraForReference } from "../../../packages/core/src/workflowReplication.ts";

export const replicationState = (run: WorkflowRun): WorkflowReplicationState => run.replication ?? { budgets: [] };

export function requireRoot(run: WorkflowRun) {
  if (workflowRunScope(run) !== scopeId) invalid("scopeId", "replication requires the root scope");
}

export function readBudgets(input: unknown, pack: ReplicationReferencePack): WorkflowReplicationState["budgets"] {
  const budgets = readReplicationBudgets(input, pack, "budgets");
  return budgets.filter(entry => entry.budget.mode !== "block-accurate")
    .sort((a, b) => compareWorkflowText(a.checkId, b.checkId));
}

export async function checkReferencePack(authority: ReplicationAuthority, input: unknown) {
  const pack = validateReplicationReferencePack(input);
  const expectedMode = authority.run.preset === "replication" ? "strict" : "style";
  if (pack.mode !== expectedMode) invalid("pack.mode", `expected a ${expectedMode} reference pack for this preset`);
  const references = pack.references;
  const selected = references.map(({ refId }) => {
    const asset = authority.assets.find(asset => asset.refId === refId);
    if (!asset) invalid("pack.references", `missing attached reference ${refId}`);
    return asset;
  });
  const assets = readReferenceAssets(selected);
  const front = pack.datum?.front ?? referenceFronts.find(front => workflowReferenceFacing(front, assets[0].facing) === references[0].facing)!;
  for (const [index, ref] of references.entries()) {
    const asset = assets[index];
    if (!sameReferenceRaster(ref, asset) || ref.facing !== workflowReferenceFacing(front, asset.facing) ||
        (asset.sourceUrl !== undefined ? ref.source !== asset.sourceUrl : /https?:\/\//iu.test(ref.source))) {
      invalid("pack.references", `metadata does not match the stored attachment ${ref.refId}`);
    }
  }
  await validateReplicationReferenceAssets(pack, assets.map(asset => ({ refId: asset.refId, bytes: decodeReferenceBase64(asset.base64) })));
  return pack;
}

export function referenceDigest(run: WorkflowRun, pack: ReplicationReferencePack, budgets: WorkflowReplicationState["budgets"]) {
  return workflowDigest(["replication-g0-v1", run.runId, scopeId, pack, budgets]);
}

export async function lockedReference(authority: ReplicationAuthority): Promise<StrictReplicationPack> {
  const { run } = authority;
  const reference = workflowReferenceFor(run, scopeId), { budgets, referenceApproval } = replicationState(run);
  if (!reference?.approved || !referenceApproval) invalid("G0", "lock the current reference and budgets before continuing");
  const pack = await checkReferencePack(authority, reference.reference);
  if (pack.mode !== "strict" || await referenceDigest(run, pack, budgets) !== referenceApproval.digest) {
    invalid("G0", "the reference or budgets have changed, revise and re-lock G0");
  }
  return pack;
}

export function requirePhase(run: WorkflowRun, nodeId: string, statuses: readonly string[]) {
  if (workflowCurrentInstance(run) !== nodeId || !statuses.includes(run.nodes[nodeId].status)) {
    invalid(nodeId, "replication operation is unavailable in the current phase");
  }
}

export function getLayoutDraft(authority: ReplicationAuthority) {
  const artifact = workflowArtifactWith(authority.run, replicationStages(authority.run).layout, "macro", scopeId);
  if (!artifact?.requiredBounds) invalid("G1", "the current layout draft is missing");
  const draft = planReplicationLayout(artifact.macro, authority.size);
  if (!sameWorkflowValue(draft.requiredBounds, artifact.requiredBounds)) invalid("G1", "the layout bounds have expired");
  return draft;
}

export async function layoutReviewContext(authority: ReplicationAuthority, cameras: { camera?: unknown; additionalCameras?: unknown },
  pack?: StrictReplicationPack) {
  const { macro, requiredBounds } = getLayoutDraft(authority);
  const locked = pack ?? await lockedReference(authority);
  return prepareReplicationLayout({ scopeId, pack: locked, size: requiredBounds,
    layout: { macro, camera: cameras.camera, additionalCameras: cameras.additionalCameras, budgets: replicationState(authority.run).budgets } });
}

export function requireRenderableReplicationCameras({ layout, pack }: PreparedReplicationLayout) {
  for (const pose of [layout.camera, ...layout.additionalCameras ?? []]) {
    const reference = pack.references.find(ref => ref.refId === pose.refId)!;
    try {
      const crop = workflowPixelBox(reference, reference.crop);
      const camera = replicationReferenceCamera(pose, reference, crop, layout.macro, reference.facing);
      prepareWorkflowReferenceView(camera, reference, reference.crop);
    } catch (error) {
      invalid("camera", `${reference.refId} cannot render the frozen comparison: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function currentCandidate(run: WorkflowRun, pending: boolean) {
  const stages = replicationStages(run);
  const candidate = workflowArtifactWith(run, stages.build, "candidate", scopeId)?.candidate;
  const report = workflowArtifactWith(run, stages.review, "report", scopeId)?.report;
  if (run.nodes[stages.layout].status !== "succeeded" || run.nodes[stages.build].status !== "succeeded" ||
      report?.nodeId !== stages.review ||
      candidate?.nodeId !== stages.build || candidate.projectId !== run.projectId ||
      candidate.candidateId !== report.candidateId || pending && candidate.baseMarker !== run.baseMarker) {
    invalid("Check-2", "the candidate or inspection is stale");
  }
  return { candidate, report };
}

export async function requireFrozenReplicationLayout(authority: ReplicationAuthority) {
  const { camera, additionalCameras, layoutApproval } = replicationState(authority.run);
  if (!camera || !layoutApproval) invalid("G1", "approval of the frozen layout and camera is required");
  const layout = await layoutReviewContext(authority, { camera, additionalCameras });
  requireReplicationLayoutApproval(layout, layoutApproval);
  requireRenderableReplicationCameras(layout);
  return { layout, layoutApproval };
}

export async function buildReviewContext(authority: ReplicationAuthority, pending = true) {
  const { run } = authority;
  const { review } = replicationStages(run);
  if (pending) requirePhase(run, review, ["awaiting_review"]);
  else if (run.nodes[review].status !== "succeeded") invalid("Check-2", "the candidate has not been approved");
  const { candidate, report } = currentCandidate(run, pending);
  const { layout, layoutApproval } = await requireFrozenReplicationLayout(authority);
  const context = await prepareReplicationEvidence(layout, layoutApproval, { candidateId: candidate.candidateId,
    baseMarker: candidate.baseMarker, baseGeneration: candidate.baseGeneration,
    source: { kind: "ownership", ownership: candidate.ownership, size: authority.size } });
  return { context, candidate, report };
}
