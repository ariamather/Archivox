import {
  confirmedToken, decodeProjectCommit, equalJson, projectCommitDigest, projectHeadToken, workflowGuardOf,
  type ActiveWorkflowState, type ProjectCommitContext, type ProjectCommitReceipt, type ProjectHead, type ProjectCommitInput, type ProjectCommitResult,
} from "./projectPersistenceProtocol.ts";

export function receiptContext(current: ProjectHead | null = null, receipt?: ProjectCommitReceipt, activeWorkflow?: ActiveWorkflowState): ProjectCommitContext {
  return { current, receipt, activeWorkflow };
}

type ReplayGuards = { expected: ActiveWorkflowState | null; after: ActiveWorkflowState | null };
export function commitReplayGuards(request: Pick<ProjectCommitInput, "expectedWorkflow" | "writes">): ReplayGuards | undefined {
  const guard = request.expectedWorkflow;
  if (guard === undefined) return;
  const expected = guard && { runId: guard.runId, runVersion: guard.runVersion };
  const run = request.writes?.find(write => write.store === "workflowRuns");
  return { expected, after: workflowGuardOf(run?.value) ?? expected };
}

export async function decodeRecoveryFields(encoded: string) {
  return { guards: commitReplayGuards(decodeProjectCommit(encoded)), digest: await projectCommitDigest(encoded) };
}

export function projectReceiptResult(guards: ReturnType<typeof commitReplayGuards>, digest: string,
  { current, receipt, activeWorkflow }: ProjectCommitContext): Exclude<ProjectCommitResult, { status: "committed" }> | undefined {
  const replay = receipt?.requestDigest === digest;
  if (guards) {
    const expected = replay ? guards.after : guards.expected;
    const matches = expected === null ? !activeWorkflow || activeWorkflow.archived :
      !!activeWorkflow && expected.runId === activeWorkflow.runId && expected.runVersion === activeWorkflow.runVersion &&
      Boolean(expected.archived) === Boolean(activeWorkflow.archived);
    if (!matches || !current || current.summary.archived || replay && !equalJson(receipt.after, projectHeadToken(current))) {
      return { status: "conflict", current: confirmedToken(current) };
    }
  }
  if (receipt) return replay ? { status: "replayed", receipt } : { status: "opIdReused" };
}

export type Recovery = Awaited<ReturnType<typeof decodeRecoveryFields>>;
type PreparedProof = { encoded: string; guards: Recovery["guards"]; digest?: string };
const verifiedBytes = new WeakMap<object, PreparedProof>();

export function bindPreparedBytes<T extends { encoded: string }>(prepared: T, proof: PreparedProof) {
  verifiedBytes.set(prepared, proof);
  return prepared;
}

export function bindPreparedGuards<T extends { encoded: string }>(prepared: T, request: Pick<ProjectCommitInput, "expectedWorkflow" | "writes">) {
  return bindPreparedBytes(prepared, { encoded: prepared.encoded, guards: commitReplayGuards(request) });
}

function verifiedPreparation(write: { readonly encoded: string }) {
  const bound = verifiedBytes.get(write);
  return bound?.encoded === write.encoded ? bound : undefined;
}

export function preparedDigest(write: { readonly encoded: string }) {
  return verifiedPreparation(write)?.digest ?? projectCommitDigest(write.encoded);
}

export function recoverPreparedBytes(write: { encoded: string }, decode: (encoded: string) => Promise<Recovery>) {
  return verifiedPreparation(write) ?? decode(write.encoded);
}
