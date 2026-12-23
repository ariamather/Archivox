import { editError, type EditReceipt } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import { sameWorkflowValue } from "../../../../packages/core/src/workflowScene.ts";
import type { Hash } from "../../../../packages/project-file/src/v6Records.ts";
import type { AgentOperationResult, StoredAgentReceipt } from "./agentWrites.ts";
import type { RecordWork } from "./idbPrimitives.ts";
import type { ProjectRecordTransactionWrite } from "./commit.ts";
import { hasFields, isCounter, isHash, isIdentifier, workflowReceiptRowDigest, type Stage } from "./records.ts";

export const siteProposalAction = "site.propose";
export interface SiteProposalReceipt extends EditReceipt { siteRev: number }
export type SiteProposalResult = {
  siteId: string; baseRev: number; baseRoot: Hash; siteRev: number; root: Hash;
  units: Record<string, number>; changedFields: string[];
};
export type SiteProposalProof = Readonly<{
  eventId: string; opId: string; baseRoot: Hash; stageDigest: Hash;
  update: { id: string; expectedSiteRev: number; siteRev: number; root: Hash; lease: Stage; inactive: readonly string[] };
}>;
export type SiteProposalWrite = Readonly<{
  result: SiteProposalResult;
  verifyCurrent(): void;
  markSubmitted(): void;
} & ({ native: SiteProposalProof } | { enqueue(work: RecordWork, done: () => void): void })>;
export type SiteProposalCommit = Readonly<{
  baseRoot: Hash;
  opId: string;
  commit(write: SiteProposalWrite): Promise<{ saved: AgentOperationResult; replayed: boolean; wrote?: boolean }>;
}>;

export function proposalUnknown() {
  return editError("result_unknown", "Check the original layout receipt and load the published Site before making another request.");
}

export function checkedSiteProposalResult(saved: AgentOperationResult): SiteProposalResult {
  const { receipt, result } = saved;
  if (!hasFields(result, ["siteId", "baseRev", "baseRoot", "siteRev", "root", "units", "changedFields"]) ||
      !isIdentifier(result.siteId) || !isHash(result.baseRoot) || !isHash(result.root) ||
      !isCounter(result.baseRev) || !isCounter(result.siteRev) || result.siteRev !== result.baseRev + 1 ||
      !result.units || typeof result.units !== "object" || Array.isArray(result.units) ||
      !Object.values(result.units).every(value => isCounter(value)) || !Array.isArray(result.changedFields) ||
      !result.changedFields.length || !result.changedFields.every((field, index, list) =>
        typeof field === "string" && (!index || field > list[index - 1])) ||
      receipt.action !== siteProposalAction || receipt.scope !== "durable" || receipt.status !== "committed" ||
      receipt.resultRef !== result.siteId || (receipt as SiteProposalReceipt).siteRev !== result.siteRev ||
      !isCounter(receipt.before) || receipt.before !== receipt.after || receipt.changed !== 0) throw proposalUnknown();
  return result as SiteProposalResult;
}

export function verifySiteProposalWrite(transaction: ProjectRecordTransactionWrite, result: unknown, write: SiteProposalWrite | undefined) {
  const { durable: { original: input }, sides: rows } = transaction;
  const compact = result as { kind?: string; id?: string; rowDigest?: string; operation?: { digest?: string; receipt?: EditReceipt } } | undefined;
  const layout = (row: typeof rows[number]) => row.store === "agentReceipts" &&
    (row.value as Partial<StoredAgentReceipt>)?.operation?.receipt.action === siteProposalAction;
  if (!write && !rows.some(layout) && compact?.operation?.receipt?.action !== siteProposalAction) return;
  const row = rows[0];
  const saved = row?.value as StoredAgentReceipt | undefined;
  const [check] = input.sideChecks;
  if (!write || input.origin !== "agent" || input.mutation.kind !== "none" || input.guard || input.creation ||
      transaction.primary || transaction.secondary || rows.length !== 1 || !layout(row) ||
      input.sideChecks.length !== 1 || check.id !== row.id || check.store !== "agentReceipts" || check.generation !== null ||
      !saved?.operation || compact?.kind !== "agent-operation" || compact.id !== row.id ||
      compact.rowDigest !== workflowReceiptRowDigest(saved) ||
      !sameWorkflowValue(compact.operation, { digest: saved.operation.digest, receipt: saved.operation.receipt }) ||
      !sameWorkflowValue(checkedSiteProposalResult(saved.operation), write.result)) {
    throw editError("stale_guards", "The layout publication requires its authenticated stationary Agent receipt.");
  }
  write.verifyCurrent();
}
