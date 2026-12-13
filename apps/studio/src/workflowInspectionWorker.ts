import type { WorkflowInspectionReport } from "../../../packages/core/src/workflow.ts";
import { inspectWorkflowCandidate, workflowSnapshotLimit, type WorkflowInspectionInput } from "@voxel/workflow-kernel/workflowInspection";
import type { WorkflowInspectionWorkerReply } from "./workflowInspection.worker.ts";
import type { InspectionCache } from "@voxel/workflow-kernel/workflowInspectionCache";

/** Includes state selection, multipart conditions, rotations and geometry. Pixel data has no collision semantics. */
export async function workflowInspectionResourceFingerprint(previews: WorkflowInspectionInput["previews"],
  dataVersion?: number, catalogHash?: string) {
  const models = Array.from(previews ?? []).sort(([a], [b]) => a.localeCompare(b));
  const geometry = JSON.stringify([dataVersion, catalogHash, models], (key, value) =>
    ["texture", "particle", "faces"].includes(key) ? undefined : value);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(geometry));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

// Cache only bounded local reads. Each inspection rebuilds its geometry index and searches its own snapshot.
let last: { key: string; cache: InspectionCache } | undefined;

function cacheKey(input: WorkflowInspectionInput) {
  if (!input.candidate.projectId || input.previews?.size && !input.resourceFingerprint) return;
  return JSON.stringify([input.source, input.candidate.projectId, input.snapshot, input.candidate.candidateId, input.delivery,
    input.nodeId, input.phase, input.repair, input.inspection, input.resourceFingerprint, input.templateDataVersion]);
}

export interface WorkflowInspectionWorkerOptions {
  signal?: AbortSignal;
  /** Published count allows the kernel to reject oversized inputs before requesting blocks. */
  baseRows?: number;
  /** Wall-clock deadline, including startup and result transfer. Defaults to 15 seconds. */
  timeoutMs?: number;
}

/** Resolves to the isolated candidate report or rejects on abort, deadline, clone or Worker failure. Always disposes the Worker. */
export async function inspectWorkflowCandidateInWorker<ReviewId extends string, RepairId extends string>(
  input: WorkflowInspectionInput<ReviewId, RepairId>,
  { signal, baseRows, timeoutMs = 15_000 }: WorkflowInspectionWorkerOptions = {}): Promise<WorkflowInspectionReport<ReviewId, RepairId>> {
  signal?.throwIfAborted();
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120_000) throw new RangeError("Workflow Worker timeout must be in (0, 120000] ms.");
  if (workflowSnapshotLimit(input, undefined, baseRows)) {
    // The index could not finish under this budget. Avoid cloning a snapshot the Worker cannot inspect.
    return inspectWorkflowCandidate(input, { signal, baseRows });
  }
  const key = cacheKey(input);
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./workflowInspection.worker.ts", import.meta.url), { type: "module" });
    const dispose = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      worker.terminate();
    };
    const fail = (reason: unknown) => {
      dispose();
      reject(reason);
    };
    const abort = () => fail(signal?.reason ?? new DOMException("Inspection cancelled.", "AbortError"));
    const timer = setTimeout(() => fail(new DOMException("Workflow inspection timed out.", "TimeoutError")), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    worker.onmessage = ({ data }: MessageEvent<WorkflowInspectionWorkerReply>) => {
      if ("error" in data) return fail(new Error(data.error));
      dispose();
      const { report, cache } = data;
      const repairs = new Map<string, RepairId>(Object.values(input.repair).map(id => [id, id]));
      if (report.nodeId !== input.nodeId || report.issues.some(issue => !repairs.has(issue.repairNode))) {
        return reject(new Error("The inspection worker returned another instance."));
      }
      if (key && cache) last = { key, cache };
      resolve({ ...report, nodeId: input.nodeId, issues: report.issues.map(issue => ({
        ...issue, repairNode: repairs.get(issue.repairNode)!,
      })) });
    };
    worker.onerror = event => fail(new Error(event.message || "Workflow inspection Worker failed."));
    worker.onmessageerror = () => fail(new Error("Workflow inspection Worker returned an unreadable message."));
    const previous = last?.key === key ? last?.cache : undefined;
    const { candidateId, projectId, ownership } = input.candidate;
    const geometryBlocks = (blocks: WorkflowInspectionInput["blocks"]) => blocks.some(block => block.entity !== undefined) ?
      blocks.map(({ x, y, z, state }) => ({ x, y, z, state })) : blocks;
    try { worker.postMessage({ input: { ...input, candidate: { candidateId, projectId, ownership },
      blocks: geometryBlocks(input.blocks), changes: input.changes && geometryBlocks(input.changes) }, previous }); }
    catch (error) { fail(error); }
  });
}
