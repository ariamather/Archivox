import { evaluateInspection } from "../../../packages/core/src/workflowAssessment.ts";
import { workflowArtifactWith } from "../../../packages/core/src/workflowRunArtifacts.ts";
import { inspectionRules, runInspectionVerdict, workflowHumanApproval, workflowReferenceFor,
  type WorkflowInspectionReport } from "../../../packages/core/src/workflow.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";
import type { SceneHistory } from "../../../packages/core/src/index.ts";
import type { BuildContext } from "./buildContext.ts";
import type { WorkflowStep } from "./workflowCommandDispatcher.ts";
import type { ExecutionRow, WorkflowProject } from "./workflowExecutionStorage.ts";
import { assertWorkflowPlanningRestart, type WorkflowRepairAuthority } from "./workflowLayoutRepairPolicy.ts";
import type { ContractProjection } from "./workflowNodeContract.ts";
import { layoutRepairProgress, requirePendingReplicationLayoutRepair, requireReplicationReinspection, requireReplicationRepairPartScope }
  from "./workflowReplicationAutomaticRepair.ts";
import type { ReplicationAuthority } from "./workflowReplicationContract.ts";
import { prepareReplicationReferenceInput } from "./workflowReplicationInputs.ts";
import { inspectionRepairFingerprint, replicationInspectionRepair } from "./workflowReplicationInspectionRepair.ts";
import { automaticLayoutReview, failedInspectionRepairProgress } from "./workflowReplicationPolicy.ts";
import { checkReferencePack, readBudgets, replicationState, requireFrozenReplicationLayout, scopeId } from "./workflowReplicationPolicyAuthority.ts";
import { verifyReplicationReviewCandidate } from "./workflowReplicationServiceView.ts";
import { replicationStages } from "./workflowReplicationStages.ts";
import { workflowAttemptIssue } from "./workflowRunGraph.ts";
import { workflowDigest } from "./workflowRunState.ts";
import { workflowReviewFeedback, workflowShellReviewPending } from "./workflowServiceRouting.ts";
import { prepareWorkflowLayoutApproval } from "./workflowExecution.ts";
import { verifyCandidateScope } from "./workflowArtifacts.ts";

export type ReplicationProgress = {
  nodeId: string;
  gate: "G0" | "G1" | "G2";
  next?: Pick<WorkflowStep, "action" | "input">;
  reason?: { code: string; message: string };
};

export function replicationReinspectionReason(report: WorkflowInspectionReport, resourcesMatch: boolean) {
  if (!resourcesMatch) return { code: "inspection_resources_changed", message: "Reinspect the current candidate with the available resources." };
  if (!report.coverage.complete) return { code: "inspection_incomplete", message: "Reinspect the current candidate to obtain complete structural coverage." };
}

type ProgressContext = {
  row: ExecutionRow;
  project: WorkflowProject;
  history: Pick<SceneHistory, "revision" | "version" | "entryMeta">;
  context: BuildContext;
  readAuthority: () => Promise<ReplicationAuthority>;
  repairAuthority: WorkflowRepairAuthority;
  analysis: WorkflowGraphAnalysis;
  projection?: ContractProjection;
  catalogHash?: string;
};

function explanation(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function referenceProgress(input: ProgressContext, nodeId: string): Promise<ReplicationProgress> {
  const gate = "G0";
  const base = { nodeId, gate } as const;
  const authority = await input.readAuthority();
  const draft = workflowReferenceFor(input.row.run, scopeId, nodeId);
  if (!draft && !authority.assets.length) return { ...base, reason: { code: "missing_reference",
    message: "Attach reference photos before advancing G0." } };
  try {
    assertWorkflowPlanningRestart(input.row, nodeId, input.repairAuthority, input.analysis);
    const data = draft ? { pack: draft.reference, budgets: replicationState(authority.run).budgets } :
      prepareReplicationReferenceInput(authority.assets);
    const pack = await checkReferencePack(authority, data.pack);
    readBudgets(data.budgets, pack);
    return { ...base, next: draft ? { action: "approve", input: { operation: gate } } :
      { action: "configure", input: { operation: "reference" } } };
  } catch (error) {
    return { ...base, reason: { code: "invalid_reference", message: explanation(error) } };
  }
}

async function layoutProgress(input: ProgressContext, nodeId: string): Promise<ReplicationProgress> {
  const { row, project, repairAuthority, analysis, context } = input;
  const base = { nodeId, gate: "G1" } as const;
  const authority = await input.readAuthority();
  try {
    const { checked } = await automaticLayoutReview(authority);
    const draft = workflowArtifactWith(row.run, nodeId, "macro", scopeId)!;
    const size = draft.requiredBounds!;
    if (checked.canApprove) {
      prepareWorkflowLayoutApproval({ ...draft, requiredBounds: size }, context, repairAuthority.scene, true);
      return { ...base, next: { action: "approve", input: { operation: "G1" } } };
    }
    const failures: NonNullable<ReplicationProgress["reason"]>[] = [];
    for (const blocker of checked.blockers) {
      const { checkId, route } = blocker;
      const { escalated } = layoutRepairProgress(row.run, blocker);
      if (route.kind !== "Layout" || escalated) {
        failures.push({ code: escalated ?? "unresolved_route", message: `G1 check ${checkId} needs a human decision.` });
        continue;
      }
      try {
        requirePendingReplicationLayoutRepair(row, nodeId, route.guideIds, project.generation, repairAuthority, size, analysis);
        return { ...base, next: { action: "rerun", input: { operation: "repair", checkId } },
          reason: { code: "layout_check_blocked", message: `Repair the selected guides for ${checkId} and resubmit the layout.` } };
      } catch (error) {
        failures.push({ code: "unresolved_route", message: explanation(error) });
      }
    }
    return { ...base, reason: failures[0] ?? { code: "layout_check_blocked", message: "Review the locked G1 constraints." } };
  } catch (error) {
    return { ...base, reason: { code: "layout_constraints", message: explanation(error) } };
  }
}

async function buildProgress(input: ProgressContext, nodeId: string): Promise<ReplicationProgress> {
  const { row, project, history, analysis, projection } = input;
  const { run } = row;
  const base = { nodeId, gate: "G2" } as const;
  const { layout, build } = replicationStages(run);
  const report = workflowArtifactWith(run, nodeId, "report")?.report;
  const candidate = workflowArtifactWith(run, build, "candidate")?.candidate;
  const macro = workflowArtifactWith(run, layout, "macro")?.macro;
  try {
    verifyReplicationReviewCandidate(row, project, history);
    if (!report || !candidate || !macro || !run.replication?.layoutApproval || !run.replication.camera) {
      throw new Error("G2 requires the saved candidate, inspection and frozen G1 layout.");
    }
  } catch (error) {
    return { ...base, reason: { code: "stale_candidate", message: explanation(error) } };
  }
  if (workflowShellReviewPending(run, candidate)) {
    return { ...base, reason: { code: "shell_conflict", message: "A human shell decision is required before approving G2." } };
  }
  if (input.catalogHash && candidate.catalogHash && candidate.catalogHash !== input.catalogHash) {
    return { ...base, reason: { code: "candidate_resources_changed", message: "The candidate material catalog has changed." } };
  }
  const authority = await input.readAuthority();
  try {
    await requireFrozenReplicationLayout(authority);
  } catch (error) {
    return { ...base, reason: { code: "frozen_layout", message: explanation(error) } };
  }
  const reinspection = replicationReinspectionReason(report, !!report.resourceFingerprint &&
    projection?.review?.report.candidateId === candidate.candidateId);
  if (reinspection) {
    try {
      requireReplicationReinspection(run, nodeId, candidate.candidateId, analysis);
      return { ...base, next: { action: "rerun", input: {} }, reason: reinspection };
    } catch (error) {
      return { ...base, reason: { code: "retry_limit", message: explanation(error) } };
    }
  }
  if (!report.emptyBuild && evaluateInspection(report, "replicationStructuralGate").eligible &&
      runInspectionVerdict(run, report, undefined, analysis).eligible) {
    try {
      const { context, repairAuthority } = input;
      // On an unrestricted root, the candidate's existing base and geometry checks already cover the write range.
      if (context.writeRange || context.writeMask) verifyCandidateScope(context, repairAuthority.scene, candidate);
      return { ...base, next: { action: "approve", input: { operation: "G2" } } };
    } catch (error) {
      return { ...base, reason: { code: "write_scope", message: explanation(error) } };
    }
  }
  const issue = workflowAttemptIssue(run, run.nodes[build], analysis);
  if (issue || workflowReviewFeedback(run, nodeId, analysis)?.build !== build) {
    return { ...base, reason: { code: "unresolved_route", message: issue ?? "The current review has no paired build feedback route." } };
  }
  let stopped: ReplicationProgress["reason"];
  for (const rule of inspectionRules) {
    const repair = replicationInspectionRepair(candidate, report, macro, rule);
    if (!repair?.partIds) continue;
    try {
      requireReplicationRepairPartScope(candidate, repair.partIds, input.repairAuthority.scope);
    } catch (error) {
      stopped ??= { code: "write_scope", message: explanation(error) };
      continue;
    }
    const fingerprint = await workflowDigest(inspectionRepairFingerprint(repair.issues));
    const { escalated } = failedInspectionRepairProgress(replicationState(run), rule, fingerprint);
    if (!escalated) return { ...base, next: { action: "rerun", input: { operation: "repair", rule } },
      reason: { code: "inspection_rule_blocked", message: `Repair ${rule} on the selected parts, then inspect the replacement candidate.` } };
    stopped ??= { code: escalated, message: `The ${rule} repair requires a human decision.` };
  }
  return { ...base, reason: stopped ?? { code: "unresolved_route", message: "G2 has blocking findings without exact editable parts." } };
}

/** Read-only advice for the live cursor. The mutating transaction verifies authority again. */
export function workflowReplicationProgress(input: ProgressContext, nodeId: string | null, stale: boolean) {
  const { run, execution } = input.row;
  if (!nodeId || run.preset !== "replication" || workflowHumanApproval(run) || stale || execution?.attempt) return;
  const stages = replicationStages(run);
  if (nodeId === stages.reference) return referenceProgress(input, nodeId);
  if (run.nodes[nodeId].status !== "awaiting_review") return;
  if (nodeId === stages.layout) return layoutProgress(input, nodeId);
  if (nodeId === stages.review) return buildProgress(input, nodeId);
}

export function replicationStopReason(progress: ReplicationProgress | undefined) {
  if (progress?.next || !progress?.reason) return;
  const { code, message } = progress.reason;
  if (progress.gate === "G0") return { code, message, required: ["reference photos and a valid reference pack"] };
  return { code: code === "retry_limit" ? "retry_exhausted" : code, message };
}
