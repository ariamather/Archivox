import { replicationStages } from "./workflowReplicationStages.ts";
import type { SceneBlock, SceneHistory, SceneQueryHandle } from "../../../packages/core/src/index.ts";
import type { MacroSpatialSpec, PartOwnershipRecord } from "../../../packages/core/src/workflow.ts";
import { validateReplicationBox, type ReplicationBox, type ReplicationChecklistItem, type StrictReplicationPack } from "../../../packages/core/src/workflowReplication.ts";
import { fields, string } from "./workflowArtifacts.ts";
import { workflowMarker, type ExecutionRow, type PersistentWorkflowHost, type WorkflowProject } from "./workflowExecutionStorage.ts";
import type { ReplicationAuthority } from "./workflowReplicationContract.ts";
import { buildReviewContext, getLayoutDraft, lockedReference, replicationCameraForReference, replicationState } from "./workflowReplicationPolicyAuthority.ts";
import { inspectBuild, resolveReplicationCriticView } from "./workflowReplicationPolicyReview.ts";
import { renderReplicationToolView, replicationViewMode } from "./workflowReplicationView.ts";
import { workflowViewPosition, workflowReview } from "./workflowSavedViews.ts";
import { workflowSubtreeGuideIds } from "./workflowViewIsolation.ts";
import { isVoxelAir } from "./voxelFaces.ts";
import { preflightSceneTool, preflightToolRows, sceneToolBudget, SceneToolMeter } from "./sceneToolRead.ts";
import { projectWorkflowReviewHistory, readWorkflowHistoryScene, type WorkflowHistoryRead } from "./workflowHistoryRead.ts";

export type WorkflowServiceHost = PersistentWorkflowHost & { replicationDataVersion?(): number | undefined };

/** A pending candidate must target this exact head. An accepted one must remain in this history. */
export function verifyReplicationReviewCandidate(row: ExecutionRow, project: WorkflowProject,
  history: Pick<SceneHistory, "revision" | "version" | "entryMeta">) {
  const gate = replicationStages(row.run).review;
  const review = workflowReview(row, gate);
  const position = workflowViewPosition(row, gate, review, history, project.generation, workflowMarker(history));
  if (position !== undefined) return { position, pending: !review?.approval };
  throw new Error("The replication candidate or inspection has expired.");
}

function evidenceFor(item: ReplicationChecklistItem | undefined, refId: string, candBox?: ReplicationBox) {
  if (!item || item.refId !== refId) throw new Error("The check does not belong to this reference image.");
  return { checkId: item.checkId, refId, refBox: item.refBox, guideIds: item.guideIds, candBox };
}

function approvedReference(pack: StrictReplicationPack, refId: string) {
  const reference = pack.references.find(reference => reference.refId === refId);
  if (!reference) throw new Error("The reference image is outside the approved G0 pack.");
  return reference;
}

type ReplicationCandidateScene = { ownership: readonly PartOwnershipRecord[]; changes?: readonly SceneBlock[] };

function selectedUnderlay(under: PartOwnershipRecord["spans"][number]["under"], parts: ReadonlySet<string>) {
  for (let index = under.length - 1; index >= 0; index--) {
    const { partId, state } = under[index];
    if (partId !== undefined && parts.has(partId)) return state;
  }
}

function* visibleSpans(ownership: readonly PartOwnershipRecord[], parts: ReadonlySet<string>) {
  for (const { partId, spans } of ownership) for (const span of spans) {
    const visible = parts.has(partId);
    const state = visible ? span.state : selectedUnderlay(span.under, parts);
    if (state !== undefined && !isVoxelAir(state)) yield { ...span, state, visible };
  }
}

function spanBounds({ start: { x, y, z }, length }: Pick<PartOwnershipRecord["spans"][number], "start" | "length">) {
  return { minX: x, maxX: x + length - 1, minY: y, maxY: y, minZ: z, maxZ: z };
}

/** G2 gets states from the ownership ledger. The scene supplies only visible, current entity payloads. */
function replicationRenderScene(query: SceneQueryHandle, ownership: readonly PartOwnershipRecord[], macro: MacroSpatialSpec,
  guideId: string | undefined, candidate: ReplicationCandidateScene | undefined, signal?: AbortSignal) {
  const guides = guideId === undefined ? new Set(macro.guides.map(guide => guide.guideId)) : workflowSubtreeGuideIds(macro.guides, guideId);
  const ledger = candidate?.ownership ?? ownership;
  const parts = new Set(ledger.filter(part => guides.has(part.guideId)).map(part => part.partId));
  const budget = sceneToolBudget("workflow.view Check-2", { signal });
  const rows = new SceneToolMeter(budget), source = new SceneToolMeter(budget);
  if (candidate?.changes) preflightToolRows(candidate.changes, budget, source);
  for (const span of visibleSpans(ledger, parts)) {
    rows.visit(span.length);
    rows.rows(span.state, span.length);
    if (span.visible) preflightSceneTool(query, spanBounds(span), budget, source);
  }
  const blocks: SceneBlock[] = [];
  for (const span of visibleSpans(ledger, parts)) {
    signal?.throwIfAborted();
    if (span.visible) query.forEachInBounds(spanBounds(span), block => { if (block.entity) blocks.push(block); });
  }
  return { ownership, blocks };
}

export async function replicationToolView(args: Record<string, unknown>, authority: ReplicationAuthority, row: ExecutionRow,
  project: WorkflowProject, history: SceneHistory, host: WorkflowServiceHost, readHistory: WorkflowHistoryRead, signal?: AbortSignal) {
  fields(args, ["runId", "stage", "kind", "refId", "guideId", "checkId", "camera", "packetId"]);
  const { stage, kind } = replicationViewMode(args);
  const { packetId, ...request } = args;
  const criticRequest = Object.hasOwn(args, "packetId");
  if (stage === "Check-2" && Object.hasOwn(args, "camera")) throw new Error("Check-2 requires the frozen camera.");
  if (criticRequest && (stage !== "Check-2" || kind !== "pair" || args.guideId !== undefined)) {
    throw new Error("A critic packet is only valid for the pair declared for its reference.");
  }
  const refId = string(args.refId, "refId", 128);
  const asset = authority.assets.find(image => image.refId === refId);
  if (!asset) throw new Error("The reference image is unavailable.");
  const { run } = row;
  const resources = { size: authority.size, dataVersion: host.replicationDataVersion?.(), previews: host.previews?.() ?? new Map() };
  if (stage === "G1") {
    if (!["awaiting_review", "succeeded"].includes(run.nodes[replicationStages(run).layout].status)) {
      throw new Error("The current G1 layout is unavailable.");
    }
    const pack = await lockedReference(authority);
    const locked = approvedReference(pack, refId);
    const { macro, requiredBounds } = getLayoutDraft(authority);
    const state = replicationState(run);
    const calibratedCamera = pack.calibrations?.find(fit => fit.camera.refId === refId)?.camera;
    const camera = replicationCameraForReference(state, refId) ?? calibratedCamera;
    const evidence = kind === "crop" ? evidenceFor(pack.checklist.find(item => item.checkId === args.checkId), refId) : undefined;
    return renderReplicationToolView(request, { runId: run.runId, asset, macro, lockedReference: locked, calibratedCamera,
      ...(state.layoutApproval ? { lockedCamera: camera } : { draftCamera: camera }),
      resources: { ...resources, size: requiredBounds }, evidence }, signal);
  }

  const projected = await projectWorkflowReviewHistory(row, history, project.generation, readHistory, replicationStages(row.run).review);
  const { position, pending } = verifyReplicationReviewCandidate(row, project, projected);
  const { revision } = history;
  const readPosition = () => {
    if (history.revision !== revision) throw new Error("The replication candidate or inspection has expired.");
    return readWorkflowHistoryScene(readHistory, history, position, true);
  };
  if (criticRequest) {
    if (!pending) throw new Error("The critic packet has expired.");
    const { reference: lockedReference, camera: lockedCamera, candidate } = await resolveReplicationCriticView(authority, packetId, refId);
    const { macro } = getLayoutDraft(authority);
    const pinned = await readPosition();
    const scene = replicationRenderScene(pinned.query, pinned.workflow.ownership, macro, undefined, candidate, signal);
    return renderReplicationToolView(request, { runId: run.runId, asset, macro, lockedReference, lockedCamera, resources, scene, candidate }, signal);
  }
  const decision = kind === "crop" ? await inspectBuild(authority, replicationState(run), pending) : undefined;
  const { context, candidate } = decision ?? await buildReviewContext(authority, pending);
  const { pack, layout } = context.layout;
  const locked = approvedReference(pack, refId);
  let evidence;
  if (kind === "crop") {
    const check = context.layout.checks.find(({ item }) => item.checkId === args.checkId);
    const observed = decision?.results.find(result => result.checkId === args.checkId);
    if (!observed || !("candBox" in observed) || !observed.candBox) throw new Error("The check has no current paired evidence.");
    evidence = evidenceFor(check?.item, refId, validateReplicationBox(observed.candBox, "candidate crop"));
    if (args.guideId !== undefined) {
      const subtree = workflowSubtreeGuideIds(layout.macro.guides, string(args.guideId, "guideId", 128));
      if (!evidence.guideIds.length || evidence.guideIds.some(guideId => !subtree.has(guideId))) {
        throw new Error("The selected subtree does not contain this check's guides.");
      }
    }
  }
  const guideId = args.guideId === undefined ? undefined : string(args.guideId, "guideId", 128);
  const pinned = await readPosition();
  const proposed = pending ? candidate : undefined;
  const scene = replicationRenderScene(pinned.query, pinned.workflow.ownership, layout.macro, guideId, proposed, signal);
  // The pending ledger contains the candidate. Accepted geometry is rendered from its exact committed cursor.
  return renderReplicationToolView(request, { runId: run.runId, asset, macro: layout.macro, lockedReference: locked,
    lockedCamera: replicationCameraForReference(layout, refId), resources, evidence, scene, candidate: proposed }, signal);
}
