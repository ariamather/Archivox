import { workflowEvidenceId } from "./workflowEvidenceId.ts";
import { workflowProjectedReviewDelivery, type WorkflowProjectionRun, workflowReviewPair, type WorkflowProjectionContext } from "./workflowRunArtifacts.ts";
import { axes, invalid, isNonBlankText, sameWorkflowValue } from "./workflowGeometry.ts";
import { workflowConnectedSource, workflowPolicyPreset } from "./workflowGraph.ts";
import { evaluateInspection, validateWorkflowAssessment, type InspectionRule } from "./workflowInspection.ts";
import type { WorkflowInspectionReport } from "./workflow.ts";
import type { NodeInstance } from "./workflowModules/types.ts";
import type { WorkflowGraphAnalysis } from "./workflowGraphAnalysis.ts";

type InstanceReport = WorkflowInspectionReport<string, string>;

export * from "./workflowInspection.ts";

function strictReview(run: WorkflowProjectionRun, gate: string, analysis?: WorkflowGraphAnalysis) {
  const reference = analysis ? analysis.compiled.inputs[gate]?.REFERENCE_PACK : workflowConnectedSource(run.graph.edges, gate, "REFERENCE_PACK");
  return strictReviewPolicy(run, gate, reference);
}

function strictReviewPolicy(run: WorkflowProjectionRun, gate: string, reference: string | undefined) {
  if (reference !== undefined) return true;
  if (workflowPolicyPreset(run.graph, run.preset) !== "replication") return false;
  const review = run.graph.instances.find(instance => instance.id === gate);
  return review?.typeId === "review" && review.config.lock === "shell";
}

function measuredVerdict(run: WorkflowProjectionRun, report: InstanceReport, context?: WorkflowProjectionContext, analysis?: WorkflowGraphAnalysis) {
  const delivery = workflowProjectedReviewDelivery(run, report.nodeId, context?.size, analysis);
  if (!delivery) {
    return { eligible: false, reasons: ["delivery_mismatch" as const], walkStatus: "unknown" as const };
  }
  const structuralGate = strictReview(run, report.nodeId, analysis) && delivery.kind !== "walkable";
  const gate = run.graph.instances.find((instance): instance is NodeInstance<"review"> =>
    instance.typeId === "review" && instance.id === report.nodeId);
  const policy = run.nodes[report.nodeId]?.inspection ?? gate?.config.inspection;
  return evaluateInspection({ ...report, delivery }, structuralGate ? "replicationStructuralGate" : policy, "candidate");
}

export interface WorkflowWaivableFinding {
  findingId: string;
  rule: InspectionRule;
  issueIndex?: number;
  targetId?: string;
}

export interface WorkflowWaiverReceipt {
  findingId: string;
  candidateId: string;
  rule: InspectionRule;
  actor: "user";
  reason: string;
  recordedAt: string;
}

export function workflowWaivableFindings(report: InstanceReport): WorkflowWaivableFinding[] {
  const assessment = report.assessment;
  if (assessment?.source !== "candidate" || !report.coverage.complete || report.emptyBuild || report.evidenceError !== undefined) return [];
  // A malformed or partial measurement must never be turned into a human exception.
  try { validateWorkflowAssessment(assessment); } catch { return []; }
  const findings: WorkflowWaivableFinding[] = [];
  const duplicates = new Map<string, number>();
  function add(rule: InspectionRule, evidence: unknown, location: Pick<WorkflowWaivableFinding, "issueIndex" | "targetId">) {
    const measured = assessment!.rules[rule];
    if (measured?.status !== "checked" || !measured.tested) return;
    const digest = workflowEvidenceId(["finding-v1", report.nodeId, report.candidateId, report.resourceFingerprint,
      assessment!.model, assessment!.entry, measured, evidence]);
    const ordinal = duplicates.get(digest) ?? 0;
    duplicates.set(digest, ordinal + 1);
    findings.push({ findingId: digest + "." + ordinal, rule, ...location });
  }
  report.issues.forEach((issue, issueIndex) => {
    if (issue.severity !== "error" || !isNonBlankText(issue.message)) return;
    const extent = issue.bounds;
    const located = axes.every(axis => Number.isSafeInteger(extent?.min?.[axis]) &&
      Number.isSafeInteger(extent?.max?.[axis]) && extent.min[axis] <= extent.max[axis]);
    if (located) add(issue.rule, issue, { issueIndex });
  });
  for (const target of assessment.targets) {
    if (target.status === "blocked") add("circulation_reachability", target, { targetId: target.id });
  }
  return findings;
}

function validReason(reason: string) {
  return isNonBlankText(reason, 1024);
}

function validTime(time: string) {
  return typeof time === "string" && Number.isFinite(Date.parse(time));
}

type Verdict = ReturnType<typeof evaluateInspection>;
function currentFindings(run: WorkflowProjectionRun, report: InstanceReport, verdict: Verdict, context?: WorkflowProjectionContext,
  analysis?: WorkflowGraphAnalysis) {
  if (!report.resourceFingerprint || strictReview(run, report.nodeId, analysis)) return [];
  if (verdict.reasons.some(reason => !["error_issue", "target_blocked"].includes(reason))) return [];
  const pair = workflowReviewPair(run, report.nodeId, context, analysis);
  const cursor = run.currentInstance;
  if (!pair || !sameWorkflowValue(pair.report, report) || !pair.accepted && cursor !== report.nodeId) return [];
  return workflowWaivableFindings(report);
}

export function createWorkflowWaiver(run: WorkflowProjectionRun, report: InstanceReport,
  input: Pick<WorkflowWaiverReceipt, "candidateId" | "findingId" | "reason">, caller: string, recordedAt: string): WorkflowWaiverReceipt {
  if (caller !== "user") invalid("waiver.actor", "only the user can waive a measured finding");
  if (!validReason(input.reason) || !validTime(recordedAt)) invalid("waiver", "expected a reason and recording time");
  const finding = workflowPendingWaivableFindings(run, report).find(row => row.findingId === input.findingId);
  if (!finding || input.candidateId !== report.candidateId) invalid("waiver.findingId", "finding does not belong to the current candidate inspection");
  return { findingId: finding.findingId, candidateId: report.candidateId, rule: finding.rule,
    actor: "user", reason: input.reason.trim(), recordedAt };
}

function resolveRunWaivers(run: WorkflowProjectionRun, report: InstanceReport, verdict: Verdict, context?: WorkflowProjectionContext,
  analysis?: WorkflowGraphAnalysis) {
  const pending = new Map(currentFindings(run, report, verdict, context, analysis).map(finding => [finding.findingId, finding]));
  const waivers: WorkflowWaiverReceipt[] = [];
  const issues = new Set<number>(), targets = new Set<string>();
  const receipts = Array.isArray(run.waivers) ? run.waivers : [];
  for (const receipt of receipts) {
    if (receipt?.actor !== "user" || receipt.candidateId !== report.candidateId ||
        !validReason(receipt.reason) || !validTime(receipt.recordedAt)) continue;
    const row = pending.get(receipt.findingId);
    if (!row || row.rule !== receipt.rule) continue;
    pending.delete(row.findingId);
    waivers.push({ ...receipt });
    if (row.issueIndex !== undefined) issues.add(row.issueIndex);
    if (row.targetId !== undefined) targets.add(row.targetId);
  }
  return { waivers, pending, issues, targets };
}

/** Decisions can only be issued while reviewing a complete inspection of this candidate. */
export function workflowPendingWaivableFindings(run: WorkflowProjectionRun, report: InstanceReport, context?: WorkflowProjectionContext,
  analysis?: WorkflowGraphAnalysis) {
  if (run.nodes[report.nodeId].status !== "awaiting_review") return [];
  return [...resolveRunWaivers(run, report, measuredVerdict(run, report, context, analysis), context, analysis).pending.values()];
}

/** Resolve each stored decision once against the full report, retaining the physical measurements. */
export function workflowInspectionDecision(run: WorkflowProjectionRun, report: InstanceReport, context?: WorkflowProjectionContext,
  analysis?: WorkflowGraphAnalysis) {
  const verdict = measuredVerdict(run, report, context, analysis);
  if (!run.waivers?.length) return { verdict, waivers: [] as WorkflowWaiverReceipt[] };
  const { waivers, issues, targets } = resolveRunWaivers(run, report, verdict, context, analysis);
  if (!waivers.length) return { verdict, waivers };
  const reasons = verdict.reasons.filter(reason => {
    if (reason === "error_issue") return report.issues.some((issue, i) => issue.severity === "error" && !issues.has(i));
    if (reason === "target_blocked") return report.assessment!.targets.some(target => target.status !== "reached" && !targets.has(target.id));
    return true;
  });
  return { verdict: { ...verdict, reasons, eligible: reasons.length === 0 }, waivers };
}

export function workflowEffectiveWaivers(run: WorkflowProjectionRun, report: InstanceReport, context?: WorkflowProjectionContext) {
  return workflowInspectionDecision(run, report, context).waivers;
}

export function runInspectionVerdict(run: WorkflowProjectionRun, report: InstanceReport, context?: WorkflowProjectionContext,
  analysis?: WorkflowGraphAnalysis) {
  return workflowInspectionDecision(run, report, context, analysis).verdict;
}
