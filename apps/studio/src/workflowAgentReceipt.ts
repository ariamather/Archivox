import type { ExecutionReceipt } from "./workflowExecutionStorage.ts";
import type { WorkflowAgentMutation } from "./workflowEndpoint.ts";

export function workflowAgentReceipt(receipt: ExecutionReceipt, result: Record<string, unknown>, mutation?: WorkflowAgentMutation) {
  const operation = mutation?.operation;
  const after = typeof result.revision === "number" ? result.revision : undefined;
  return { ...receipt, result, ...(operation && { operation: { ...operation,
    receipt: { ...operation.receipt, after, resultRef: receipt.run.runId },
  } }) };
}
