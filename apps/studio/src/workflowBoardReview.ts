import type { WorkflowRun, WorkflowSize } from "../../../packages/core/src/workflow.ts";
import { compareReplicationObservation, type ReplicationCheckResult,
  type ReplicationCriticReview } from "../../../packages/core/src/workflowReplicationEvidence.ts";
import type { ReplicationAcceptance, ReplicationBox, ReplicationBudget, ReplicationChecklistItem, ReplicationExpected, ReplicationHashes,
  ReplicationObserved, ReplicationReceipt, ReplicationReference, ReplicationReferencePack, ReplicationRepairRoute,
  ReplicationWaiver, ReplicationWaiverAudit, ReplicationLayout } from "../../../packages/core/src/workflowReplicationTypes.ts";
import type { ProjectWorkflowMode, ReferenceAssetMetadata } from "../../../packages/project-file/src/referenceAssets.ts";
import type { WorkflowCall } from "./workflowEndpoint.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowGeometry.ts";
import { finiteInRange, integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import { storableWorkflowImage } from "./workflowSavedViews.ts";
import { effectiveReplicationExpectation, validateReplicationBox } from "../../../packages/core/src/workflowReplicationValidation.ts";
export { assetReference } from "./workflowReplicationInputs.ts";

export type ReviewGate = "G0" | "G1" | "G2";
export type ReviewBudget = { checkId: string; budget: ReplicationBudget };
export type ReviewRow = {
  item: ReplicationChecklistItem;
  evidence?: Partial<ReplicationCheckResult>;
  waiver?: ReplicationWaiver;
  waiverAudit?: ReplicationWaiverAudit[];
  critic?: ReplicationCriticReview["items"][number];
};
export type ReviewCameras = Pick<ReplicationLayout, "camera" | "additionalCameras">;
export type ReviewData = Partial<ReviewCameras> & {
  scopeId: "root";
  gate?: ReviewGate | null;
  mode?: ProjectWorkflowMode;
  assets?: ReferenceAssetMetadata[];
  pack?: ReplicationReferencePack;
  budgets?: ReviewBudget[];
  acceptance?: ReplicationAcceptance;
  hashes?: ReplicationHashes;
  packetId?: string;
  views?: { refId: string; request: { runId: string; stage: "Check-2"; kind: "pair"; refId: string; packetId: string } }[];
  items: ReviewRow[];
  total: number;
  requiredBounds?: WorkflowSize;
  escalation?: { checkId: string; route: ReplicationRepairRoute; reason: string }[];
};

export type ReviewImage = { data: string; mimeType: "image/png"; baseline?: number };

export function assertWorkflowResult(result: Record<string, unknown>) {
  if (result.isError || result.ok === false || result.status === "error" || result.error) {
    const failure = result.error as { message?: string } | string | undefined;
    throw new Error(typeof result.message === "string" ? result.message : typeof failure === "string" ? failure :
      failure?.message ?? "工作流操作未完成，请重新读取运行状态。");
  }
}

export function readReviewImage(image: unknown, baseline?: unknown, panel?: unknown): ReviewImage {
  if (!storableWorkflowImage(image)) throw new Error("对照图必须是有效的 PNG。");
  const height = (panel as { height?: number } | undefined)?.height;
  const line = typeof baseline === "number" && typeof height === "number" && height > 0 ? baseline / height : undefined;
  return { mimeType: image.mimeType, data: image.data, ...(finiteInRange(line, 0, 1) && { baseline: line }) };
}

export async function readFullWorkflowReview(call: WorkflowCall, run: WorkflowRun, revision: number, signal: AbortSignal, critic = false) {
  const ids = new Set<string>();
  const items: ReviewRow[] = [];
  const views = new Map<string, NonNullable<ReviewData["views"]>[number]>();
  let first: ReviewData | undefined;
  let signature: string | undefined;
  let contextRevision: unknown;
  do {
    signal.throwIfAborted();
    const result = await call("workflow.get", { review: { scopeId: "root", offset: items.length, limit: 8,
      ...(critic && { critic: true }) } }, "user", signal);
    assertWorkflowResult(result);
    const page = (result.review ?? result) as ReviewData;
    const pageRun = result.run as Partial<WorkflowRun> | undefined;
    const version = result.runVersion ?? pageRun?.runVersion;
    const runId = result.runId ?? pageRun?.runId;
    const nextSignature = JSON.stringify([page.scopeId, page.gate, page.mode, page.total, page.hashes, page.pack, page.camera,
      page.additionalCameras, page.packetId, page.acceptance]);
    if (runId !== undefined && runId !== run.runId || version !== undefined && version !== run.runVersion ||
        result.revision !== undefined && result.revision !== revision || first && (nextSignature !== signature ||
          result.contextRevision !== contextRevision)) {
      throw new Error("审图数据已更新，请重新读取。");
    }
    if (page.scopeId !== "root" || !Array.isArray(page.items) || !integerInRange(page.total, items.length + page.items.length, 128) ||
        page.items.length === 0 && items.length < page.total) {
      throw new Error("审图分页不完整。");
    }
    for (const row of page.items) {
      if (!row.item?.checkId || ids.has(row.item.checkId)) throw new Error("审图分页包含重复或无效的检查项。");
      ids.add(row.item.checkId);
      items.push(row);
    }
    for (const view of page.views ?? []) {
      if (view.request.runId !== run.runId || view.request.stage !== "Check-2" || view.request.kind !== "pair" ||
          view.request.refId !== view.refId || view.request.packetId !== page.packetId) throw new Error("独立审图图像与审图包不匹配。");
      views.set(view.refId, view);
    }
    if (!first) {
      first = page;
      signature = nextSignature;
      contextRevision = result.contextRevision;
    }
  } while (items.length < first.total);
  return { ...first, items, ...(views.size && { views: [...views.values()] }) };
}

export const wholePanel: ReplicationBox = { x: 0, y: 0, width: 1, height: 1 };

export function validReviewBox(box: ReplicationBox | undefined): box is ReplicationBox {
  try { validateReplicationBox(box); return true; }
  catch { return false; }
}

export function reviewExpected(data: ReviewData, row: ReviewRow): ReplicationExpected {
  const budget = data.budgets?.find(entry => entry.checkId === row.item.checkId)?.budget;
  const override = data.pack?.mode !== "none" ? data.pack?.overrides.find(item => item.checkId === row.item.checkId) : undefined;
  return effectiveReplicationExpectation(row.item, budget, override?.expected);
}

export type ReviewSelection = { candBox: ReplicationBox; observed: ReplicationObserved };

/** Manually reviewed and explicitly adopted selections belong to a single snapshot. */
export function assembleWorkflowReview(data: ReviewData, selections: ReadonlyMap<string, ReviewSelection>): ReplicationReceipt | undefined {
  if (!data.hashes || data.total !== data.items.length || !data.items.length) return;
  const items: ReplicationReceipt["items"] = [];
  for (const row of data.items) {
    const selection = selections.get(row.item.checkId);
    if (!selection || !validReviewBox(selection.candBox)) return;
    const expected = reviewExpected(data, row);
    const { observed, candBox } = selection;
    const authority = row.item.geometry ? row.evidence?.observed : row.critic?.observed;
    if (authority && !sameWorkflowValue(authority, observed)) return;
    if (row.critic && !sameWorkflowValue(row.critic.candBox, candBox)) return;
    const verdict = compareReplicationObservation(expected, observed);
    const route = verdict === "pass" ? { kind: "none" as const } :
      row.evidence?.route && row.evidence.route.kind !== "none" ? row.evidence.route : { kind: "Human" as const };
    items.push({ checkId: row.item.checkId, expected, observed, refBox: row.item.refBox, candBox, verdict, route });
  }
  return { version: 1, scopeId: data.scopeId, hashes: data.hashes, items };
}
