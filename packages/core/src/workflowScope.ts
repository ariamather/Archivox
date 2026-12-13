import type { WorkflowRun } from "./workflow.ts";

export const workflowRootScope = "root";
export const workflowRunScope = (run: Pick<WorkflowRun, "scopeId">) => run.scopeId ?? workflowRootScope;
