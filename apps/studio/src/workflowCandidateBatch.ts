export * from "@voxel/workflow-kernel/workflowCandidateBatch";
import { compileWorkflowBatch as compileBatch, type WorkflowBatchRequest } from "@voxel/workflow-kernel/workflowCandidateBatch";
import { runWorkflowCandidateWorker } from "./agentProgramsV2.ts";

export function compileWorkflowBatch<Id extends string>(input: WorkflowBatchRequest<Id>, signal?: AbortSignal,
  compileJob = runWorkflowCandidateWorker, batchTimeoutMs?: number) {
  return compileBatch(input, signal, compileJob, batchTimeoutMs);
}
