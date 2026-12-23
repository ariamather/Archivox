import type { SceneHistory, WorkflowCandidate, WorkflowInspectionReport } from "../../../packages/core/src/index.ts";
import { isPlainWorkflowRecord } from "../../../packages/core/src/workflowGeometry.ts";
import { integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import { isWorkflowModuleInstanceId } from "../../../packages/core/src/workflowModules/shared.ts";
import type { ExecutionRow, WorkflowAcceptance } from "./workflowExecutionStorage.ts";

import { workflowViewLimit } from "@voxel/workflow-kernel/workflowViewLimit";
export { workflowViewLimit };
export const maxWorkflowPngBytes = 3 * 1024 * 1024;

export type WorkflowViewImage = { mimeType: "image/png"; data: string };
export type WorkflowImageSize = { width: number; height: number };
export type WorkflowPngImage = WorkflowViewImage & WorkflowImageSize;
export type StoredWorkflowView = { id: string; projectId: string; image: WorkflowViewImage };

export function workflowViewKey(projectId: string, runId: string, candidateId: string, viewId: string) {
  return JSON.stringify([projectId, runId, candidateId, viewId]);
}

export function storableWorkflowImage(value: unknown): value is WorkflowViewImage {
  return isWorkflowPng(value, maxWorkflowPngBytes / 3 * 4);
}

export function isWorkflowPng(value: unknown, maxEncodedLength = Infinity): value is WorkflowViewImage {
  const image = value as Partial<WorkflowViewImage> | null;
  return image?.mimeType === "image/png" && typeof image.data === "string" &&
    image.data.length <= maxEncodedLength && image.data.length % 4 === 0 &&
    /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/u.test(image.data);
}

type JsonObject = Record<string, unknown>;
const encoder = new TextEncoder();
const statuses = new Set<unknown>(["ready", "running", "awaiting_review", "succeeded", "stale", "failed", "disabled"]);
const artifactPayloads = ["candidate", "report", "plan", "palette", "macro", "interior", "base", "reference"] as const;
const invalidReferences = () => new Error("Workflow view references are damaged or use an unsupported format.");

function object(value: unknown): JsonObject {
  if (!isPlainWorkflowRecord(value)) throw invalidReferences();
  return value;
}

function own(object: JsonObject, key: string) {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

function checkOwner(record: JsonObject, field: string, expected: string) {
  if (Object.hasOwn(record, field) && record[field] !== expected) throw invalidReferences();
}

function viewIdPart(value: unknown): string {
  if (typeof value !== "string" || !value || encoder.encode(value).length > 512 || /[\uD800-\uDFFF]/u.test(value)) {
    throw invalidReferences();
  }
  return value;
}

function generation(value: unknown): number {
  if (!integerInRange(value, 0)) throw invalidReferences();
  return value;
}

function nodeStatus(nodes: JsonObject, instance: string) {
  const status = object(own(nodes, instance)).status;
  if (!statuses.has(status)) throw invalidReferences();
  return status;
}

function explicitViewMembers(graph: unknown, nodes: JsonObject) {
  const { instances } = object(graph);
  if (!Array.isArray(instances)) throw invalidReferences();
  const members = new Set<string>();
  for (const instance of instances) {
    const { id } = object(instance);
    if (!isWorkflowModuleInstanceId(id) || members.has(id)) throw invalidReferences();
    nodeStatus(nodes, id);
    members.add(id);
  }
  if (members.size !== Object.keys(nodes).length) throw invalidReferences();
  return members;
}

function workflowViewState(rowValue: unknown, expectedProjectId?: string) {
  const row = object(rowValue), run = object(row.run);
  const projectId = viewIdPart(run.projectId), runId = viewIdPart(run.runId);
  const { schemaVersion, artifacts: storedArtifacts, nodes: storedNodes } = run;
  const { archived = false } = row;
  if (row.id !== projectId || projectId !== (expectedProjectId ?? projectId) ||
      schemaVersion !== 2 ||
      typeof archived !== "boolean") throw invalidReferences();
  const { execution = {} } = row;
  const { accepted: storedReceipts = {} } = object(execution);
  const accepted = object(storedReceipts);
  const nodes = object(storedNodes), artifacts = object(storedArtifacts);
  const members = explicitViewMembers(run.graph, nodes);
  const candidates = new Map<string, { producer: string; draft: JsonObject; baseGeneration: number; status: unknown }>();
  for (const [producer, value] of Object.entries(artifacts)) {
    const artifact = object(value);
    const payloads = artifactPayloads.filter(field => Object.hasOwn(artifact, field));
    if (!members.has(producer) || payloads.length !== 1) throw invalidReferences();
    const payload = object(artifact[payloads[0]]);
    checkOwner(artifact, "nodeId", producer);
    if (payloads[0] !== "candidate") continue;
    const draft = payload, id = viewIdPart(draft.candidateId);
    checkOwner(draft, "projectId", projectId);
    checkOwner(draft, "nodeId", producer);
    if (candidates.has(id)) throw invalidReferences();
    candidates.set(id, { producer, draft, baseGeneration: generation(draft.baseGeneration), status: nodeStatus(nodes, producer) });
  }
  for (const [gate, receipt] of Object.entries(accepted)) {
    object(receipt);
    object(object(own(artifacts, gate)).report);
  }
  return { projectId, runId, archived, nodes, artifacts, candidates, accepted };
}

function retainedReview({ nodes, artifacts, candidates, accepted }: ReturnType<typeof workflowViewState>, gate: string) {
  const artifact = own(artifacts, gate) as JsonObject | undefined;
  if (!artifact || !Object.hasOwn(artifact, "report")) return;
  const inspection = object(artifact.report);
  const candidateId = viewIdPart(inspection.candidateId);
  checkOwner(inspection, "nodeId", gate);
  const status = nodeStatus(nodes, gate);
  // A stale report can outlive its candidate during a rebuild or rollback.
  if (status !== "awaiting_review" && status !== "succeeded") return;
  const source = candidates.get(candidateId);
  if (!source || source.producer === gate) throw invalidReferences();
  if (source.status !== "succeeded") return;
  const candidate = source.draft as unknown as WorkflowCandidate<string>;
  const report = inspection as unknown as WorkflowInspectionReport<string, string>;
  const receipt = own(accepted, gate);
  if (status === "succeeded" && receipt === undefined) throw invalidReferences();
  if (!Array.isArray(report.views)) throw invalidReferences();
  if (status === "awaiting_review") return { candidate, report, approval: undefined };
  const approval = object(receipt);
  if (approval.verdict !== "pass" || approval.candidateId !== candidateId ||
      generation(approval.generation) !== source.baseGeneration + 1) throw invalidReferences();
  return { candidate, report, approval: approval as unknown as WorkflowAcceptance };
}

export function workflowReview(row: ExecutionRow, gate: string) {
  const state = workflowViewState(row);
  if (!state.archived) return retainedReview(state, gate);
}

function* retainedReviews(state: ReturnType<typeof workflowViewState>) {
  for (const gate of Object.keys(state.artifacts)) {
    const review = retainedReview(state, gate);
    if (review) yield { gate, ...review };
  }
}

export function* workflowReviews(row: ExecutionRow) {
  const state = workflowViewState(row);
  if (!state.archived) yield* retainedReviews(state);
}

function retainedApproval(row: ExecutionRow, gate: string, approval: WorkflowAcceptance, cursor: number, generation: number) {
  if (approval.generation >= generation) return;
  const entry = row.execution?.history?.find(item => item.nodeId === gate && item.marker === approval.marker);
  if (entry && entry.position <= cursor) return entry;
}

export function approvedViewPosition(row: ExecutionRow, gate: string, approval: WorkflowAcceptance,
  history: Pick<SceneHistory, "version" | "entryMeta">, generation: number, marker: string): number | undefined {
  if (approval.generation > generation) return;
  if (approval.generation === generation) return approval.marker === marker ? history.version : undefined;
  const entry = retainedApproval(row, gate, approval, history.version, generation);
  if (entry && history.entryMeta(entry.position)?.marker === approval.marker) return entry.position;
}

export function workflowReviewHistoryPositions(row: ExecutionRow | undefined, cursor: number, generation: number, gate?: string) {
  const positions = new Set<number>();
  if (!row || row.archived || !Object.keys(row.execution?.accepted ?? {}).length) return positions;
  for (const { gate: id, approval } of workflowReviews(row)) {
    if (gate !== undefined && gate !== id) continue;
    const entry = approval && retainedApproval(row, id, approval, cursor, generation);
    if (entry && entry.position !== cursor) positions.add(entry.position);
  }
  return positions;
}

/** Resolve a pending candidate at the head or an accepted candidate at its retained history entry. */
export function workflowViewPosition(row: ExecutionRow, gate: string, review: ReturnType<typeof workflowReview>,
  history: Pick<SceneHistory, "version" | "entryMeta">, generation: number, marker: string) {
  if (review?.approval) return approvedViewPosition(row, gate, review.approval, history, generation, marker);
  const candidate = review?.candidate;
  if (candidate?.baseGeneration === generation && candidate.baseMarker === marker) return history.version;
}

/** Each project retains the bounded view sets of its active reports. */
export function workflowViewKeys(row: unknown, expectedProjectId?: string) {
  const state = workflowViewState(row, expectedProjectId);
  const { projectId, runId, archived } = state;
  const keys = new Set<string>();
  for (const review of retainedReviews(state)) {
    for (const view of review.report.views.slice(0, workflowViewLimit)) {
      const viewId = viewIdPart(object(view).viewId);
      if (!archived) keys.add(workflowViewKey(projectId, runId, review.candidate.candidateId, viewId));
    }
  }
  return keys;
}
