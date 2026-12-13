import { workflowArtifactWith } from "../../../packages/core/src/workflowRunArtifacts.ts";
import { replicationStages } from "./workflowReplicationStages.ts";
import { workflowInstanceFor } from "../../../packages/core/src/workflowGraph.ts";
import { workflowCurrentInstance } from "../../../packages/core/src/workflowRunProjection.ts";
import { inspectionRules, runInspectionVerdict, workflowArtifactForNode, workflowHumanApproval, workflowReferenceFor, type InspectionRule,
  type WorkflowCheckReceipt, type WorkflowRun } from "../../../packages/core/src/workflow.ts";
import { choice, invalid, label } from "../../../packages/core/src/workflowGeometry.ts";
import { advanceReplicationRetryLedger, advanceReplicationRetryProgress, approveReplicationLayout, inspectReplicationLayout, issueReplicationWaiver,
  reopenReplicationRetryIssue, replicationAcceptanceEligible, reviewReplicationBuild, validateReplicationCameras,
  type PreparedReplicationEvidence, type ReplicationAcceptance, type ReplicationApprovalActor, type ReplicationCheckResult,
  type ReplicationCriticReview, type ReplicationReceipt, type ReplicationWaiver, type WorkflowReplicationState } from "../../../packages/core/src/workflowReplication.ts";
import { readId, record } from "../../../packages/core/src/workflowReplicationValidation.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import type { WorkflowDomainCommand, WorkflowStep } from "./workflowCommandDispatcher.ts";
import type { WorkflowCaller } from "./workflowEndpoint.ts";
import type { ReplicationAuthority, ReplicationDecision } from "./workflowReplicationContract.ts";
import { inspectionRepairFingerprint, replicationInspectionRepair } from "./workflowReplicationInspectionRepair.ts";
import { buildReviewContext, checkReferencePack, getLayoutDraft, layoutReviewContext, lockedReference, readBudgets,
  referenceDigest, replicationState, requirePhase, requireRenderableReplicationCameras, requireRoot, scopeId } from "./workflowReplicationPolicyAuthority.ts";
import { completeBuildReceipt, currentCritic, currentEvidenceReceipt, currentRepairRoute, failedReplicationCheck,
  inspectBuild, readCriticReview } from "./workflowReplicationPolicyReview.ts";
import { currentWaivers, refreshCandidateWaivers, refreshLayoutWaivers, refreshReferenceWaivers,
  refreshReviewWaivers, saveWaiver } from "./workflowReplicationPolicyWaivers.ts";
import { workflowDigest } from "./workflowRunState.ts";
import { workflowHasRunningStage } from "./workflowRunGraph.ts";
import { workflowCommandActions } from "../../../packages/core/src/workflowModules/types.ts";
import { automaticReplicationCameras } from "./workflowReplicationCameras.ts";
import { prepareReplicationReferenceInput } from "./workflowReplicationInputs.ts";
import { replicationApprovalActor, replicationHumanActor as humanActor } from "./workflowReplicationApprovalActor.ts";
import { layoutRepairProgress } from "./workflowReplicationAutomaticRepair.ts";
import { isWorkflowCaller } from "./workflowApprovalAuthority.ts";

export { replicationReviewPage, resolveReplicationCriticView } from "./workflowReplicationPolicyReview.ts";
export type { ReplicationCriticSubmission } from "./workflowReplicationPolicyReview.ts";

function requireHuman(caller: WorkflowCaller, operation: string) {
  if (caller !== "user") invalid(operation, "a trusted human decision is required");
  return humanActor;
}

function replaceReceipt(run: WorkflowRun, nodeId: WorkflowCheckReceipt["nodeId"], receipt?: unknown): WorkflowRun {
  const checkReceipts = (run.checkReceipts ?? []).filter(entry => entry.scopeId !== scopeId || entry.nodeId !== nodeId);
  if (receipt !== undefined) checkReceipts.push({ scopeId, nodeId, receipt });
  return { ...run, checkReceipts };
}

function withoutBuildReview(run: WorkflowRun, state: WorkflowReplicationState): WorkflowRun {
  const { evidence: _evidence, acceptance: _acceptance, critic: _critic, ...rest } = state;
  return { ...replaceReceipt(run, replicationStages(run).build), replication: rest };
}

function withoutLayoutReview(run: WorkflowRun, state: WorkflowReplicationState): WorkflowRun {
  const { layoutApproval: _approval, ...rest } = state;
  return withoutBuildReview(replaceReceipt(run, replicationStages(run).layout), rest);
}

/** Apply after generic run transitions so discarded build and layout inputs also discard their review data. */
export async function invalidateReplicationState(previous: WorkflowRun, next: WorkflowRun): Promise<WorkflowRun> {
  if (next.preset !== "replication" || !next.replication) return next;
  const state = replicationState(next);
  const stages = replicationStages(next);
  const beforeLayout = workflowArtifactWith(previous, stages.layout, "macro", scopeId), afterLayout = workflowArtifactWith(next, stages.layout, "macro", scopeId);
  if (!sameWorkflowValue(beforeLayout, afterLayout) ||
      previous.nodes[stages.layout].status === "succeeded" && next.nodes[stages.layout].status !== "succeeded") {
    return withoutLayoutReview(next, await refreshLayoutWaivers(next, state, beforeLayout?.macro, afterLayout?.macro));
  }
  const beforeBuild = workflowArtifactForNode(previous, stages.build, scopeId), afterBuild = workflowArtifactForNode(next, stages.build, scopeId);
  const buildChanged = !sameWorkflowValue(beforeBuild, afterBuild);
  function lostReview() {
    const before = previous.nodes[stages.review].status;
    return before === "succeeded" ? next.nodes[stages.review].status !== "succeeded"
      : before === "awaiting_review" && !["awaiting_review", "succeeded"].includes(next.nodes[stages.review].status);
  }
  if (!buildChanged && !sameWorkflowValue(previous.replication?.reinspection, state.reinspection) && state.reinspection &&
      next.nodes[stages.review].status === "ready") return next;
  if (buildChanged || lostReview()) {
    return withoutBuildReview(next, buildChanged && afterBuild ? await refreshCandidateWaivers(next, state) : state);
  }
  return next;
}

function toBuildState(run: WorkflowRun, state: WorkflowReplicationState, evidence: WorkflowReplicationState["evidence"],
  critic: ReplicationCriticReview | undefined): WorkflowRun {
  const failures = evidence?.results.filter(failedReplicationCheck);
  const escalation = state.escalation?.filter(entry => !failures ||
    failures.some(result => result.checkId === entry.checkId && (entry.route === "Human" || result.route.kind === entry.route)));
  return { ...replaceReceipt(run, replicationStages(run).build, evidence?.receipt), replication: { ...state, evidence, critic, escalation } };
}

async function recheckSavedReceipt(context: PreparedReplicationEvidence, state: WorkflowReplicationState,
  critic: ReplicationCriticReview | undefined, waivers: ReplicationWaiver[]) {
  const receipt = currentEvidenceReceipt(context, state);
  if (!receipt) return;
  const boxes = new Map(critic?.items.map(item => [item.checkId, item.candBox]));
  return reviewReplicationBuild(context, { ...receipt, items: receipt.items.map(item => ({ ...item, candBox: boxes.get(item.checkId) ?? item.candBox })) },
    { critic, waivers });
}

async function decideReference(authority: ReplicationAuthority, id: string, caller: WorkflowCaller,
  input: Record<string, unknown>): Promise<WorkflowRun> {
  const { run } = authority;
  const value = record(input, "reference", ["operation", "pack", "budgets"]);
  if (workflowHasRunningStage(run)) invalid("reference", "settle the running attempt before revising the reference");
  if (value.pack && typeof value.pack === "object" && Object.getOwnPropertyDescriptor(value.pack, "mode")?.value === "none") {
    record(value.pack, "pack", ["mode"]);
    if (run.preset === "replication" || value.budgets !== undefined) invalid("pack.mode", "only a free style reference can be removed");
    if (run.graph.edges.some(edge => edge.from === id && edge.type === "STYLE_REFERENCE")) {
      invalid("reference", "disconnect the style reference edges before removing the reference");
    }
    const artifacts = { ...run.artifacts };
    delete artifacts[id];
    return { ...run, artifacts };
  }
  if (run.preset === "replication") {
    if (workflowReferenceFor(run, scopeId, id)?.approved === true) {
      requireHuman(caller, "revise G0");
      if (run.nodes[replicationStages(run).review].status === "succeeded") invalid("revise G0", "roll back the committed shell before revising the reference");
    } else if (workflowCurrentInstance(run) !== id) {
      invalid("reference", "the reference draft is unavailable in the current phase");
    }
  }
  const automatic = run.preset === "replication" && !workflowHumanApproval(run) &&
    !workflowReferenceFor(run, scopeId, id) && Object.keys(value).length === 1;
  const inputDraft = automatic ? prepareReplicationReferenceInput(authority.assets) : value;
  const pack = await checkReferencePack(authority, inputDraft.pack);
  const style = pack.mode === "style";
  const budgets = readBudgets(style ? inputDraft.budgets ?? [] : inputDraft.budgets, pack);
  const artifacts = { ...run.artifacts, [id]: { nodeId: id, scopeId, approved: false, reference: pack } };
  if (style) return { ...run, artifacts };
  const oldLayout = workflowArtifactWith(run, replicationStages(run).layout, "macro", scopeId);
  const { waivers, waiverAudit, retryLedger, inspectionRetries } = await refreshLayoutWaivers(run, replicationState(run),
    oldLayout?.macro, undefined);
  const revised = await refreshReferenceWaivers({ budgets, waivers, waiverAudit, retryLedger, inspectionRetries }, run.runVersion, pack);
  const next = withoutLayoutReview(run, revised);
  return { ...next, artifacts: { ...next.artifacts, [id]: artifacts[id] } };
}

async function approveReference(authority: ReplicationAuthority, id: string, actor: ReplicationApprovalActor, caller: WorkflowCaller) {
  const { run } = authority;
  const reference = workflowReferenceFor(run, scopeId, id);
  if (workflowCurrentInstance(run) !== id || !reference || reference.approved) {
    invalid("G0", "a current unapproved reference draft is required");
  }
  const pack = await checkReferencePack(authority, reference.reference);
  const { waivers, waiverAudit } = replicationState(run);
  const budgets = readBudgets(replicationState(run).budgets, pack);
  const digest = await referenceDigest(run, pack, budgets);
  return { ...run, artifacts: { ...run.artifacts, [id]: { nodeId: id, scopeId, approved: true, reference: pack } },
    replication: { ...replicationState(run), budgets, waivers, waiverAudit,
      referenceApproval: { digest, actorId: actor.actorId, ...(actor.kind === "system" && { actor, caller }) } } };
}

async function decideCamera(authority: ReplicationAuthority, input: Record<string, unknown>) {
  const { run } = authority;
  requirePhase(run, replicationStages(run).layout, ["awaiting_review"]);
  const value = record(input, "camera", ["operation", "camera", "additionalCameras"]);
  const cameras = validateReplicationCameras(value.camera, value.additionalCameras, await lockedReference(authority));
  getLayoutDraft(authority);
  const { layoutApproval: _approval, additionalCameras: _previous, ...state } = replicationState(run);
  return withoutBuildReview(replaceReceipt(run, replicationStages(run).layout), { ...state, ...cameras });
}

export async function automaticLayoutReview(authority: ReplicationAuthority) {
  const { run } = authority;
  requirePhase(run, replicationStages(run).layout, ["awaiting_review"]);
  const pack = await lockedReference(authority);
  const cameras = automaticReplicationCameras(pack, getLayoutDraft(authority).requiredBounds, replicationState(run));
  const context = await layoutReviewContext(authority, cameras, pack);
  requireRenderableReplicationCameras(context);
  return { cameras, ...await measureLayoutReview(authority, context) };
}

async function measureLayoutReview({ run }: ReplicationAuthority, context: Awaited<ReturnType<typeof layoutReviewContext>>) {
  const updated = await refreshReviewWaivers(context, replicationState(run), run.runVersion);
  const waivers = await currentWaivers(context, updated);
  const confirmedApproximationCheckIds = updated.budgets.filter(entry => entry.budget.mode === "approximated").map(entry => entry.checkId);
  const checked = await inspectReplicationLayout(context, { confirmedApproximationCheckIds, waivers });
  return { context, updated, waivers, confirmedApproximationCheckIds, checked };
}

async function manualLayoutReview(authority: ReplicationAuthority, value: Record<string, unknown>) {
  const { run, size } = authority;
  requirePhase(run, replicationStages(run).layout, ["awaiting_review"]);
  if (typeof value.confirmExpansion !== "boolean") invalid("G1.confirmExpansion", "expected an explicit boolean");
  const pack = await lockedReference(authority);
  if (!sameWorkflowValue(readBudgets(value.budgets, pack), replicationState(run).budgets)) {
    invalid("G1.budgets", "the budgets differ from G0, revise and re-lock the reference to change them");
  }
  const cameras = validateReplicationCameras(value.camera, value.additionalCameras, pack);
  const context = await layoutReviewContext(authority, cameras, pack);
  if (!sameWorkflowValue(getLayoutDraft(authority).requiredBounds, size) && !value.confirmExpansion) {
    invalid("G1.confirmExpansion", "the proposed bounds require explicit expansion approval");
  }
  return { cameras, ...await measureLayoutReview(authority, context) };
}

async function decideG1(authority: ReplicationAuthority, input: Record<string, unknown>, actor: ReplicationApprovalActor): Promise<ReplicationDecision> {
  const { run } = authority;
  const automatic = actor.kind === "system";
  const value = record(input, "G1", automatic ? ["operation"] : ["operation", "camera", "additionalCameras", "budgets", "confirmExpansion"]);
  const { context, cameras, updated: { additionalCameras: _previous, ...updated }, waivers, confirmedApproximationCheckIds, checked } =
    automatic ? await automaticLayoutReview(authority) : await manualLayoutReview(authority, value);
  const layoutApproval = await approveReplicationLayout(context, { actor, confirmedApproximationCheckIds }, waivers);
  if (!automatic) requireRenderableReplicationCameras(context);
  const next = withoutBuildReview(run, { ...updated, ...cameras, layoutApproval });
  return { run: replaceReceipt(next, replicationStages(next).layout, checked),
    approvalActor: actor, transition: { gate: "G1", confirmExpansion: automatic || value.confirmExpansion === true } };
}

async function decideBuildReceipt(authority: ReplicationAuthority, input: Record<string, unknown>,
  actor?: ReplicationApprovalActor): Promise<ReplicationDecision> {
  const { run } = authority;
  const automatic = actor?.kind === "system";
  const value = record(input, actor ? "G2" : "evidence", automatic ? ["operation"] : ["operation", "receipt"]);
  const { context, candidate, report } = await buildReviewContext(authority);
  const state = await refreshReviewWaivers(context, replicationState(run), run.runVersion);
  const critic = currentCritic(context, state), waivers = await currentWaivers(context, state);
  const receipt = automatic ? completeBuildReceipt(context, state, critic, true) : value.receipt;
  const checked = await reviewReplicationBuild(context, receipt, { critic, waivers });
  if (!actor) return { run: toBuildState(run, state, checked, critic) };
  const acceptance: ReplicationAcceptance = { basis: automatic ? "structural" : "checklist", actor,
    candidateId: candidate.candidateId, hashes: checked.receipt.hashes };
  if (!replicationAcceptanceEligible(workflowHumanApproval(run), acceptance, candidate.candidateId, checked, report,
      runInspectionVerdict(run, report).eligible)) {
    invalid("G2", "resolve blocking checks or hard inspection findings before approving the candidate");
  }
  return { run: toBuildState(run, { ...state, acceptance }, checked, critic), approvalActor: actor, transition: { gate: "G2" } };
}

async function decideCritic(authority: ReplicationAuthority, input: Record<string, unknown>, reviewer: ReplicationCriticReview["reviewer"]) {
  const value = record(input, "critic", ["operation", "receipt"]);
  const { context } = await buildReviewContext(authority);
  const state = await refreshReviewWaivers(context, replicationState(authority.run), authority.run.runVersion);
  const critic = await readCriticReview(authority, context, value.receipt, reviewer);
  const previous = currentCritic(context, state);
  const assessed = new Map(previous?.items.map(item => [item.checkId, item]));
  for (const item of critic.items) assessed.set(item.checkId, item);
  critic.items = [...assessed.values()];
  const waivers = await currentWaivers(context, state);
  const checked = await recheckSavedReceipt(context, state, critic, waivers);
  return toBuildState(authority.run, state, checked, critic);
}

async function decideWaiver(authority: ReplicationAuthority, nodeId: string, input: Record<string, unknown>, approvedBy: typeof humanActor) {
  const { run } = authority;
  requirePhase(run, nodeId, ["awaiting_review"]);
  const value = record(input, "waive", ["operation", "checkId", "name", "reason"]);
  const checkId = readId(value.checkId, "waive.checkId");
  const state = replicationState(run);
  const context = nodeId === replicationStages(run).layout ? await layoutReviewContext(authority, state) : (await buildReviewContext(authority)).context;
  const current = await refreshReviewWaivers(context, state, run.runVersion);
  const waiver = await issueReplicationWaiver(context, {
    waiverId: crypto.randomUUID(), checkId, name: label(value.name, "waive.name"), reason: label(value.reason, "waive.reason", 1024), approvedBy,
  });
  const updated = await saveWaiver(current, run.runVersion, waiver);
  if (context.stage === "G1") return { ...run, replication: updated };
  const critic = currentCritic(context, updated);
  const checked = await recheckSavedReceipt(context, updated, critic, await currentWaivers(context, updated));
  return toBuildState(run, updated, checked, critic);
}

function transitionForRepair(route: ReplicationCheckResult["route"]): ReplicationDecision["transition"] {
  if (route.kind === "Layout") return { repair: { guideIds: route.guideIds } };
  if (route.kind === "Build") return { repair: { partIds: route.partIds } };
}

async function decideCheckRepair(authority: ReplicationAuthority, checkId: string, caller: WorkflowCaller): Promise<ReplicationDecision> {
  const { run } = authority;
  const { context, candidate, results, critic, waivers } = await inspectBuild(authority);
  const selected = results.find(result => result.checkId === checkId);
  if (!selected || !failedReplicationCheck(selected)) invalid("repair.checkId", "select a current blocking or failed check");
  const route = currentRepairRoute(context, candidate, selected, critic);
  const state = await refreshReviewWaivers(context, replicationState(run), run.runVersion);
  const escalation = state.escalation ?? [];
  let ledger = state.retryLedger ?? { version: 1, scopes: [] };
  const automatic = route.kind === "Layout" || route.kind === "Build";
  const sameCheck = (entry: { checkId: string; route: string }) => entry.checkId === checkId && entry.route === route.kind;
  const previouslyEscalated = escalation.some(sameCheck);
  if (previouslyEscalated && !(workflowHumanApproval(run) && caller === "user")) {
    invalid("repair", "this check requires a human decision before retrying");
  }
  if (automatic && previouslyEscalated) ledger = reopenReplicationRetryIssue(ledger, scopeId, route.kind, checkId);
  const priorScope = ledger.scopes.find(scope => scope.scopeId === scopeId);
  const sequence = (priorScope?.sequence ?? 0) + 1;
  const advanced = advanceReplicationRetryLedger(ledger, scopeId, sequence, [{ ...selected, route }]);
  // Advancing a selected check must not erase the fingerprint of another still failing check.
  const active = new Map(results.filter(failedReplicationCheck)
    .map(result => [result.checkId, result.route.kind]));
  const priorFingerprints = new Map(priorScope?.issues.map(issue => [JSON.stringify([issue.route, issue.checkId]), issue.lastFingerprint]));
  for (const issue of advanced.ledger.scopes.find(scope => scope.scopeId === scopeId)!.issues) {
    if (sameCheck(issue) || active.get(issue.checkId) !== issue.route) continue;
    const previous = priorFingerprints.get(JSON.stringify([issue.route, issue.checkId]));
    if (previous) issue.lastFingerprint = previous;
  }
  const decision = advanced.decisions[0];
  const prior = escalation.filter(entry => !sameCheck(entry));
  const checked = await recheckSavedReceipt(context, state, critic, waivers);
  const nextState = { ...state, retryLedger: advanced.ledger, escalation: decision?.kind === "escalate"
    ? [...prior, { checkId, route: decision.route.kind, reason: decision.reason }] : prior };
  if (decision?.kind !== "retry") return { run: toBuildState(run, nextState, checked, critic) };
  const next = decision.route.kind === "Layout" ? withoutLayoutReview(run, nextState) : withoutBuildReview(run, nextState);
  return { run: next, transition: transitionForRepair(decision.route) };
}

export function failedInspectionRepairProgress(state: WorkflowReplicationState, rule: InspectionRule,
  fingerprint: string, humanOverride = false) {
  const prior = state.inspectionRetries?.[rule];
  return advanceReplicationRetryProgress(humanOverride && prior?.escalated ? undefined : prior, fingerprint);
}

async function decideInspectionRepair(authority: ReplicationAuthority, rule: InspectionRule,
  caller: WorkflowCaller): Promise<ReplicationDecision> {
  const { run } = authority;
  const { context, candidate, report } = await buildReviewContext(authority);
  const selected = replicationInspectionRepair(candidate, report, context.layout.layout.macro, rule);
  if (!selected) invalid("repair.rule", "select a current hard inspection finding");
  if (!selected.partIds) invalid("repair.rule", "the current report does not identify exact editable construction parts");
  const state = replicationState(run);
  const prior = state.inspectionRetries?.[rule];
  const humanOverride = workflowHumanApproval(run) && caller === "user";
  if (prior?.escalated && !humanOverride) invalid("repair.rule", "this rule requires a human decision before retrying");
  const fingerprint = await workflowDigest(inspectionRepairFingerprint(selected.issues));
  const progress = failedInspectionRepairProgress(state, rule, fingerprint, humanOverride);
  const nextState = { ...state, inspectionRetries: { ...state.inspectionRetries, [rule]: progress } };
  if (progress.escalated) return { run: { ...run, replication: nextState } };
  return { run: withoutBuildReview(run, nextState), repairPartIds: selected.partIds, transition: { repair: { rule } } };
}

function decideRepair(authority: ReplicationAuthority, input: Record<string, unknown>, caller: WorkflowCaller) {
  const value = record(input, "repair", ["operation", "checkId", "rule"]);
  const selectsRule = Object.hasOwn(value, "rule");
  if (Object.hasOwn(value, "checkId") === selectsRule) invalid("repair", "submit exactly one checkId or rule");
  if (!selectsRule && !workflowHumanApproval(authority.run) && caller !== "user") {
    invalid("repair.checkId", "an automatic G2 repair requires a current hard inspection rule");
  }
  return selectsRule ?
    decideInspectionRepair(authority, choice(value.rule, "repair.rule", inspectionRules), caller) :
    decideCheckRepair(authority, readId(value.checkId, "repair.checkId"), caller);
}

async function decideG1Repair(authority: ReplicationAuthority, input: Record<string, unknown>): Promise<ReplicationDecision> {
  const { run } = authority;
  if (workflowHumanApproval(run)) invalid("G1 repair", "requires automatic approval mode");
  const value = record(input, "G1 repair", ["operation", "checkId"]);
  const checkId = readId(value.checkId, "G1 repair.checkId");
  const { checked, updated } = await automaticLayoutReview(authority);
  const blocker = checked.blockers.find(result => result.checkId === checkId);
  if (blocker?.route.kind !== "Layout") invalid("G1 repair", "select a blocking check with exact editable guides");
  const progress = layoutRepairProgress(run, blocker);
  if (progress.escalated) invalid("G1 repair", progress.escalated);
  const ledger = updated.retryLedger ?? { version: 1, scopes: [] };
  const prior = ledger.scopes.find(scope => scope.scopeId === scopeId);
  const { ledger: retryLedger } = advanceReplicationRetryLedger(ledger, scopeId, (prior?.sequence ?? 0) + 1, [blocker]);
  const fingerprints = new Map(prior?.issues.map(issue => [JSON.stringify([issue.route, issue.checkId]), issue.lastFingerprint]));
  for (const issue of retryLedger.scopes.find(scope => scope.scopeId === scopeId)!.issues) {
    if (issue.route === "Layout" && issue.checkId === checkId) continue;
    const fingerprint = fingerprints.get(JSON.stringify([issue.route, issue.checkId]));
    if (fingerprint) issue.lastFingerprint = fingerprint;
  }
  return { run: withoutLayoutReview(run, { ...updated, retryLedger }), transition: { repair: { guideIds: blocker.route.guideIds } } };
}

type DomainHandler = (authority: ReplicationAuthority, step: WorkflowStep) => Promise<ReplicationDecision>;
const domainHandlers = {
  reference: {
    reference: async (authority, { nodeId, caller, input }) => ({ run: await decideReference(authority, nodeId, caller, input) }),
    G0: async (authority, { nodeId, input, caller }) => {
      record(input, "G0", ["operation"]);
      const approvalActor = replicationApprovalActor(authority.run, caller, "G0");
      return { run: await approveReference(authority, nodeId, approvalActor, caller), approvalActor };
    },
  },
  layout: {
    camera: async (authority, { input }) => ({ run: await decideCamera(authority, input) }),
    G1: (authority, { input, caller }) => decideG1(authority, input, replicationApprovalActor(authority.run, caller, "G1")),
    repair: (authority, { input }) => decideG1Repair(authority, input),
    waive: async (authority, { input, nodeId, caller }) => ({ run: await decideWaiver(authority, nodeId, input, requireHuman(caller, "waive")) }),
  },
  review: {
    evidence: (authority, { input }) => decideBuildReceipt(authority, input),
    critic: async (authority, { input, caller }) => ({ run: await decideCritic(authority, input, requireHuman(caller, "critic")) }),
    waive: async (authority, { input, nodeId, caller }) => ({ run: await decideWaiver(authority, nodeId, input, requireHuman(caller, "waive")) }),
    repair: (authority, { caller, input }) => decideRepair(authority, input, caller),
    G2: (authority, { input, caller }) => decideBuildReceipt(authority, input, replicationApprovalActor(authority.run, caller, "G2")),
  },
} satisfies Partial<Record<string, Partial<Record<WorkflowDomainCommand, DomainHandler>>>>;

export function prepareWorkflowDomainCommand(authority: ReplicationAuthority, step: WorkflowStep,
  command: WorkflowDomainCommand): Promise<ReplicationDecision> {
  requireRoot(authority.run);
  if (!isWorkflowCaller(step.caller)) invalid("caller", "an authenticated workflow caller is required");
  if (step.input.operation !== command || step.action !== workflowCommandActions[command]) invalid("operation", "invalid workflow action");
  if (command !== "reference" && authority.run.preset !== "replication") {
    invalid("operation", "this operation requires the replication preset");
  }
  const handlers: Partial<Record<string, Partial<Record<WorkflowDomainCommand, DomainHandler>>>> = domainHandlers;
  const handler = handlers[workflowInstanceFor(authority.run.graph, step.nodeId).typeId]?.[command];
  if (!handler) invalid("operation", "unknown workflow operation for this node");
  return handler(authority, step);
}
