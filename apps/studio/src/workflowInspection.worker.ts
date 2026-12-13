import type { WorkflowInspectionReport } from "../../../packages/core/src/workflow.ts";
import { inspectWorkflowCandidate, type WorkflowInspectionInput } from "@voxel/workflow-kernel/workflowInspection";
import type { InspectionCache } from "@voxel/workflow-kernel/workflowInspectionCache";

export type WorkflowInspectionWorkerReply = { report: WorkflowInspectionReport<string, string>; cache?: InspectionCache } | { error: string };
const worker = globalThis as unknown as {
  onmessage: ((event: MessageEvent<{ input: WorkflowInspectionInput; previous?: InspectionCache }>) => void) | null;
  postMessage(value: WorkflowInspectionWorkerReply): void;
};

worker.onmessage = ({ data: { input, previous } }) => {
  try {
    let cache: InspectionCache | undefined;
    const report = inspectWorkflowCandidate(input, input.candidate.projectId ? { previous, saveCache: value => { cache = value; } } : {});
    worker.postMessage({ report, cache });
  } catch (error) {
    worker.postMessage({ error: (error instanceof Error ? error.message : String(error)).slice(0, 1000) });
  }
};
