import { editError } from "../../../../../packages/agent-tools/src/edit-transaction.ts";
import {
  captureAgentResultRead, readAgentSideEvidence, type AgentOperationResult, type AgentReceipt,
} from "../../projectStore/agentWrites.ts";
import type { ProjectLiveScope } from "../../projectStore/scope.ts";
import type { AgentAuthority } from "../../agentOperations.ts";

/** Recover the signed store receipt for a publication that has no original patch. */
export async function readAgentSettlement(authority: AgentAuthority, writer: ProjectLiveScope,
  { operation, receipt }: { operation?: AgentOperationResult; receipt: AgentReceipt }) {
  const key = receipt.operationId;
  const read = operation && await captureAgentResultRead(authority, operation.receipt.opId, key, operation.digest, writer);
  const evidence = read && await readAgentSideEvidence(read, key);
  if (!evidence?.receipt.after) throw editError("result_unknown", "The durable Agent receipt is unavailable.");
  return { receipt: evidence.receipt, expected: evidence.receipt.after, superseded: evidence.superseded };
}
