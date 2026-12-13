import { replicationStages } from "./workflowReplicationStages.ts";
import { workflowCurrentInstance } from "../../../packages/core/src/workflowRunProjection.ts";
import { inspectionRules, workflowReferenceFor, type InspectionRule, type WorkflowCandidate } from "../../../packages/core/src/workflow.ts";
import { integer, invalid, uniqueBy } from "../../../packages/core/src/workflowGeometry.ts";
import { inspectReplicationLayout, previewReplicationLayoutChecks,
  reviewReplicationBuild, validateReplicationBox,
  validateReplicationReferencePack, type PreparedReplicationEvidence,
  type ReplicationCheckResult, type ReplicationCriticReview, type ReplicationReceipt,
  type ReplicationWaiver, type ReplicationWaiverAudit,
  type WorkflowReplicationState } from "../../../packages/core/src/workflowReplication.ts";
import { entries, readHashes, readId, readObserved, record, replicationCheckLimit } from "../../../packages/core/src/workflowReplicationValidation.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { readReferenceMetadata } from "../../../packages/project-file/src/referenceAssets.ts";
import type { ReplicationAuthority } from "./workflowReplicationContract.ts";
import { replicationInspectionRepair } from "./workflowReplicationInspectionRepair.ts";
import { buildReviewContext, getLayoutDraft, layoutReviewContext, lockedReference,
  replicationCameraForReference, replicationState, requireRoot, scopeId } from "./workflowReplicationPolicyAuthority.ts";
import { currentWaivers } from "./workflowReplicationPolicyWaivers.ts";
import { workflowDigest } from "./workflowRunState.ts";
import { replicationWholePanel } from "./workflowReplicationInputs.ts";

function currentReview<T extends { scopeId: string; hashes: PreparedReplicationEvidence["hashes"] }>(
  context: PreparedReplicationEvidence, review: T | undefined,
) {
  if (review?.scopeId === scopeId && sameWorkflowValue(review.hashes, context.hashes)) return review;
}

export const currentCritic = (context: PreparedReplicationEvidence, state: WorkflowReplicationState) =>
  currentReview(context, state.critic);

export const currentEvidenceReceipt = (context: PreparedReplicationEvidence, state: WorkflowReplicationState) =>
  currentReview(context, state.evidence?.receipt);

export const failedReplicationCheck = ({ verdict, disposition }: ReplicationCheckResult) =>
  verdict !== "pass" && disposition === "checked";

/** Use the complete bounded checklist, with explicit provenance for any fallback panel. */
export function completeBuildReceipt(context: PreparedReplicationEvidence, state: WorkflowReplicationState,
  critic: ReplicationCriticReview | undefined, automatic = false): ReplicationReceipt {
  const saved = currentEvidenceReceipt(context, state);
  const savedById = new Map(saved?.items.map(entry => [entry.checkId, entry]));
  const criticById = new Map(critic?.items.map(entry => [entry.checkId, entry]));
  return { version: 1, scopeId, hashes: context.hashes,
    items: context.layout.checks.map(({ item, expected }) => {
      const submitted = savedById.get(item.checkId);
      const independent = criticById.get(item.checkId);
      const candBoxSource = independent ? undefined : submitted ? submitted.candBoxSource : "full-panel";
      return { checkId: item.checkId, expected, refBox: item.refBox,
        observed: (!automatic && submitted?.observed) || { kind: "unknown" },
        candBox: independent?.candBox ?? submitted?.candBox ?? replicationWholePanel,
        ...(candBoxSource && { candBoxSource }),
        verdict: "unknown", route: { kind: "Human" } };
    }) };
}

export async function inspectBuild(authority: ReplicationAuthority, state = replicationState(authority.run), pending = true) {
  const { context, candidate, report } = await buildReviewContext(authority, pending);
  const critic = currentCritic(context, state);
  const waivers = await currentWaivers(context, state);
  const review = await reviewReplicationBuild(context, completeBuildReceipt(context, state, critic), { critic, waivers });
  const results = review.results.map(result => {
    if (!result.candBoxSource) return result;
    const { candBox: _fullPanel, ...other } = result;
    return other;
  });
  return { context, candidate, report, results, critic, waivers };
}

function approvedAssets(authority: ReplicationAuthority) {
  return authority.assets.map(({ nodeId, refId, mimeType, width, height, byteLength, sha256, facing, crop, sourceUrl }) => ({
    nodeId, refId, mimeType, width, height, byteLength, sha256, ...readReferenceMetadata({ facing, crop, sourceUrl }),
  }));
}

function criticChecklist(context: PreparedReplicationEvidence) {
  return context.layout.checks.filter(({ item, budget }) => !item.geometry && budget.mode !== "omitted")
    .map(({ item: { checkId, label, priority, layer, refId, refBox }, expected }) =>
      ({ checkId, label, priority, layer, refId, refBox, expected }));
}

function criticPacketId(authority: ReplicationAuthority, context: PreparedReplicationEvidence) {
  return workflowDigest(["replication-critic-packet-v1", authority.run.projectId, authority.run.runId, scopeId, context.hashes]);
}

/** The bindings for the live review and its view requests, using the same packet as critic pagination. */
export async function replicationCompactEvidence(authority: ReplicationAuthority, stage: "G1" | "Check-2") {
  if (stage === "G1") {
    const pack = await lockedReference(authority);
    return { stage, refIds: pack.references.map(({ refId }) => refId),
      checks: pack.checklist.map(({ checkId, refId }) => ({ checkId, refId })) };
  }
  const { context } = await buildReviewContext(authority);
  const { checks, pack } = context.layout;
  const criticRefIds = [...new Set(criticChecklist(context).map(({ refId }) => refId))];
  return { stage, scopeId, hashes: context.hashes, refIds: pack.references.map(({ refId }) => refId),
    checks: checks.map(({ item: { checkId, refId } }) => ({ checkId, refId })),
    ...(criticRefIds.length > 0 && { packetId: await criticPacketId(authority, context), criticRefIds }) };
}

export type ReplicationCriticSubmission = Pick<ReplicationCriticReview, "scopeId" | "hashes" | "items"> & { packetId: string };

export async function readCriticReview(authority: ReplicationAuthority, context: PreparedReplicationEvidence, input: unknown,
  reviewer: ReplicationCriticReview["reviewer"]): Promise<ReplicationCriticReview> {
  const receipt = record(input, "critic receipt", ["packetId", "scopeId", "hashes", "items"]);
  const hashes = readHashes(receipt.hashes, "critic receipt.hashes");
  if (receipt.scopeId !== scopeId || !sameWorkflowValue(hashes, context.hashes) || receipt.packetId !== await criticPacketId(authority, context)) {
    invalid("critic receipt", "stale scope, packet or hashes");
  }
  const checks = new Map(criticChecklist(context).map(item => [item.checkId, item]));
  const items = entries(receipt.items, "critic receipt.items", replicationCheckLimit, (entry, path) => {
    const value = record(entry, path, ["checkId", "observed", "candBox"]);
    const checkId = readId(value.checkId, `${path}.checkId`), check = checks.get(checkId);
    if (!check) invalid(path, "independent review requires a semantic item in the critic packet");
    const observed = readObserved(value.observed, `${path}.observed`);
    if (observed.kind !== "unknown" && observed.kind !== check.expected.kind) invalid(path, "observed value must match the expected measurement kind");
    return { checkId, observed, candBox: validateReplicationBox(value.candBox, `${path}.candBox`) };
  }, 1);
  uniqueBy(items, item => item.checkId, "critic receipt.items");
  return { scopeId, hashes, items, reviewer };
}

/** Authorize a packet's pair request only for its original frozen candidate, reference and camera. */
export async function resolveReplicationCriticView(authority: ReplicationAuthority, packetId: unknown, refId: unknown) {
  requireRoot(authority.run);
  const { context, candidate } = await buildReviewContext(authority);
  if (packetId !== await criticPacketId(authority, context) || !criticChecklist(context).some(item => item.refId === refId)) {
    invalid("critic packet", "stale packet or unknown reference");
  }
  const reference = context.layout.pack.references.find(ref => ref.refId === refId)!;
  const camera = replicationCameraForReference(context.layout.layout, reference.refId);
  if (!camera) invalid("critic packet", "no frozen camera for the reference");
  return { reference, camera, candidate };
}

/** Only return repair targets the workflow kernel can still edit on this candidate. */
export function currentRepairRoute(context: PreparedReplicationEvidence, candidate: WorkflowCandidate,
  result: ReplicationCheckResult, critic: ReplicationCriticReview | undefined): ReplicationCheckResult["route"] {
  const route = result.route;
  if (route.kind === "none" || route.kind === "Human") return route;
  const item = context.layout.checks.find(({ item }) => item.checkId === result.checkId)?.item;
  if (item && !item.geometry && item.priority === "P0" && !critic?.items.some(entry => entry.checkId === item.checkId)) {
    return { kind: "Human" };
  }
  const guides = new Set(context.layout.layout.macro.guides.map(guide => guide.guideId));
  if (route.kind === "Layout" && route.guideIds.every(id => guides.has(id))) return route;
  if (route.kind === "Build") {
    const affected = new Set(candidate.affectedPartIds);
    const editable = new Set(candidate.ownership.filter(part => guides.has(part.guideId) && affected.has(part.partId)).map(part => part.partId));
    if (route.partIds.every(id => editable.has(id))) return route;
  }
  return { kind: "Human" };
}

type InspectionRepairRow = { rule: InspectionRule; issueCount: number } & (
  | { route: { kind: "Build"; partIds: string[] }; reason?: "unchanged_issue" | "retry_limit" }
  | { route: { kind: "Human" }; reason: "unresolved_route" });

function reviewRows<T>(rows: T[], offset: number, limit: number, checklist = "checklist") {
  if (offset > rows.length) invalid("review.offset", `offset is beyond the ${checklist}`);
  return { items: rows.slice(offset, offset + limit), total: rows.length };
}

export async function replicationReviewPage(authority: ReplicationAuthority, query: Record<string, unknown>): Promise<Record<string, unknown>> {
  const input = record(query, "review", ["scopeId", "offset", "limit", "critic"]);
  if (input.scopeId !== scopeId) invalid("review.scopeId", "replication requires the root scope");
  requireRoot(authority.run);
  if (input.critic !== undefined && typeof input.critic !== "boolean") invalid("review.critic", "expected a boolean");
  const { offset: start = 0, limit: length = 24 } = input;
  const offset = integer(start, "review.offset", 0, replicationCheckLimit);
  const limit = integer(length, "review.limit", 1, replicationCheckLimit);
  const { run, mode } = authority;
  if (input.critic === true) {
    const { context } = await buildReviewContext(authority);
    const { items: page, total } = reviewRows(criticChecklist(context), offset, limit, "critic checklist");
    const packetId = await criticPacketId(authority, context);
    const views = [...new Set(page.map(item => item.refId))].map(refId => ({ refId,
      reference: context.layout.pack.references.find(ref => ref.refId === refId),
      request: { runId: run.runId, stage: "Check-2", kind: "pair", refId, packetId },
    }));
    return structuredClone({ version: 1, packetId, scopeId, hashes: context.hashes,
      items: page.map(item => ({ item })), views, total });
  }

  const assets = approvedAssets(authority);
  const reference = workflowReferenceFor(run, scopeId);
  const pack = reference && validateReplicationReferencePack(reference.reference);
  const state = replicationState(run);
  let gate: "G0" | "G1" | "G2" | null = null;
  let requiredBounds, camera, additionalCameras, hashes;
  let inspectionRepairs: InspectionRepairRow[] | undefined;
  let results: ReplicationCheckResult[] = [], waivers: ReplicationWaiver[] = [], critic: ReplicationCriticReview | undefined;
  if (run.preset === "replication") {
    const stages = replicationStages(run);
    if (workflowCurrentInstance(run) === stages.reference && !reference?.approved) gate = "G0";
    if (run.currentInstance === stages.layout && run.nodes[stages.layout].status === "awaiting_review") {
      gate = "G1";
      const draft = getLayoutDraft(authority);
      ({ requiredBounds } = draft);
      ({ camera, additionalCameras } = state);
      const locked = await lockedReference(authority);
      if (camera && draft.macro.front === locked.datum.front) {
        const context = await layoutReviewContext(authority, state, locked);
        waivers = await currentWaivers(context, state);
        ({ results } = await inspectReplicationLayout(context, { waivers }));
      } else {
        results = previewReplicationLayoutChecks(locked, draft.macro, state.budgets);
      }
    }
    const pendingBuild = run.currentInstance === stages.review && run.nodes[stages.review].status === "awaiting_review";
    if (pendingBuild || run.nodes[stages.review].status === "succeeded") {
      if (pendingBuild) gate = "G2";
      const review = await inspectBuild(authority, state, pendingBuild);
      ({ results, critic, waivers } = review);
      results = results.map(entry => ({ ...entry, route: currentRepairRoute(review.context, review.candidate, entry, critic) }));
      if (pendingBuild) {
        inspectionRepairs = inspectionRules.flatMap((rule): InspectionRepairRow[] => {
          const repair = replicationInspectionRepair(review.candidate, review.report, review.context.layout.layout.macro, rule);
          if (!repair) return [];
          const issueCount = repair.issues.length;
          return repair.partIds ?
            [{ rule, issueCount, route: { kind: "Build", partIds: repair.partIds }, reason: state.inspectionRetries?.[rule]?.escalated }] :
            [{ rule, issueCount, route: { kind: "Human" }, reason: "unresolved_route" }];
        });
      }
      ({ hashes } = review.context);
      ({ camera, additionalCameras } = review.context.layout.layout);
    }
    if (state.layoutApproval && camera === undefined && run.nodes[stages.layout].status === "succeeded") ({ camera, additionalCameras } = state);
  }
  const evidenceById = new Map(results.map(entry => [entry.checkId, entry]));
  const waiverById = new Map(waivers.map(waiver => [waiver.checkId, waiver]));
  const auditById = new Map<string, ReplicationWaiverAudit[]>();
  for (const entry of state.waiverAudit ?? []) {
    if (entry.waiver.scopeId !== scopeId) continue;
    const entries = auditById.get(entry.waiver.checkId) ?? [];
    entries.push(entry);
    auditById.set(entry.waiver.checkId, entries);
  }
  const criticById = new Map(critic?.items.map(entry => [entry.checkId, entry]));
  const rows = pack?.mode === "strict" ? pack.checklist.map(item => ({ item, evidence: evidenceById.get(item.checkId),
    waiver: waiverById.get(item.checkId), critic: criticById.get(item.checkId),
    waiverAudit: auditById.get(item.checkId) })) : [];
  const escalation = gate === "G2" ? state.escalation?.flatMap(entry => {
    const route = evidenceById.get(entry.checkId)?.route;
    return route?.kind === entry.route ? [{ ...entry, route }] : [];
  }) : undefined;
  return structuredClone({ scopeId, gate, mode, assets, ...(pack && { pack }),
    budgets: state.budgets, camera, ...(additionalCameras && { additionalCameras }), hashes, requiredBounds, escalation,
    ...(state.acceptance && { acceptance: state.acceptance }),
    ...(inspectionRepairs && { inspectionRepairs }), ...reviewRows(rows, offset, limit) });
}
