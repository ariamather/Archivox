import { workflowArtifactWith } from "../../../packages/core/src/workflowRunArtifacts.ts";
import { analyzeWorkflowRunGraph, workflowCurrentInstance } from "../../../packages/core/src/workflowRunProjection.ts";
import { workflowReferenceFor, type WorkflowNodeId,
  type WorkflowRun } from "../../../packages/core/src/workflow.ts";
import type { WorkflowInstanceId } from "../../../packages/core/src/workflowGraph.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";
import type { ProjectWorkflowMode } from "../../../packages/project-file/src/referenceAssets.ts";
import { workflowCommandActions, type WorkflowApprovalCommand, type WorkflowNodeCommand }
  from "../../../packages/core/src/workflowModules/types.ts";
import { WorkflowInputError, type WorkflowCaller } from "./workflowEndpoint.ts";
import { isWorkflowCaller } from "./workflowApprovalAuthority.ts";
import { assertWorkflowGateCommand, workflowApprovalCommands, workflowCommandNeedsHuman, workflowEffectiveGate } from "./workflowHumanGate.ts";
import { workflowReviewVerdicts, type ContractProjection } from "./workflowNodeContract.ts";
import { workflowCanStart, workflowCandidateSource, workflowFailedReplicationRetry, workflowHasAttempted, workflowHasRunningStage, workflowInstanceState,
  workflowInteriorRouting, workflowIsInterior, workflowIsReference, workflowRunConfig, workflowMissingInput, workflowReadyToStart, workflowRunCapabilities, workflowShellReview }
  from "./workflowRunGraph.ts";
import { workflowCanReconcileLayout, workflowOrdinaryReviewRepairStop, workflowRerunAffectsReview, workflowReviewBuildRoute, workflowReviewFeedback,
  workflowShellReviewPending } from "./workflowServiceRouting.ts";

const stageActions = ["execute", "approve", "configure", "rerun", "rollback"] as const;
const shellActions = ["approveShellDiff", "rejectShellDiff"] as const;
export const workflowStepActions = [...stageActions, "waive"] as const;
export type WorkflowStep = {
  runId: string;
  version: number;
  opId: string;
  nodeId: WorkflowInstanceId;
  action: typeof workflowStepActions[number];
  input: Record<string, unknown>;
  caller: WorkflowCaller;
  compact?: boolean;
  owner?: string;
  windowId?: string;
};

type ShellDecision = typeof shellActions[number];
type StageAction = typeof stageActions[number];
export type WorkflowDomainCommand = Exclude<WorkflowNodeCommand, StageAction | ShellDecision>;
type ProjectCommand = { kind: "project"; name: "mode" | "nextGate" };
export type WorkflowDispatchedCommand =
  | { kind: "stage"; name: StageAction | "waive" }
  | { kind: "shell"; name: ShellDecision }
  | { kind: "domain"; name: WorkflowDomainCommand }
  | ProjectCommand;

export function projectWorkflowCommand({ action, input, caller, nodeId }: WorkflowStep): ProjectCommand | undefined {
  if (!isWorkflowCaller(caller)) throw new Error("Unknown workflow caller.");
  if (!Object.hasOwn(input, "operation")) return;
  if (input.operation === "mode") {
    if (action !== "configure" || caller !== "user") throw new WorkflowInputError("Only the Studio user can switch workflow mode.", undefined, { reason: "human_gate", nodeId });
    return { kind: "project", name: "mode" };
  }
  if (input.operation === "nextGate") {
    if (action !== "execute") throw new WorkflowInputError("Executing to the next gate requires workflow execute.", undefined,
      { reason: "invalid_operation", path: "input.operation", nodeId });
    return { kind: "project", name: "nextGate" };
  }
}

export function dispatchWorkflowCommand(step: WorkflowStep, run: WorkflowRun, analysis?: WorkflowGraphAnalysis): WorkflowDispatchedCommand {
  assertWorkflowStepNode(run, step.nodeId);
  const project = projectWorkflowCommand(step);
  if (project) return project;
  const { nodeId, action, caller } = step;
  const { commands, humanCommands } = workflowRunCapabilities(run, nodeId, analysis);
  if (action === "waive") {
    if (caller !== "user" || !workflowRunConfig(run, nodeId, "review", analysis)) {
      throw new WorkflowInputError("Inspection waivers require a Studio user at a review gate.", undefined, { reason: "human_gate", nodeId });
    }
    return { kind: "stage", name: action };
  }
  const command = resolveNodeCommand(step, commands);
  assertWorkflowGateCommand(workflowEffectiveGate(run, nodeId, undefined, analysis), command, caller, humanCommands);
  const shell = shellActions.find(candidate => candidate === command);
  if (shell) return { kind: "shell", name: shell };
  return command === action ? { kind: "stage", name: action } : { kind: "domain", name: command as WorkflowDomainCommand };
}

function assertWorkflowStepNode(run: WorkflowRun, nodeId: string) {
  if (!Object.hasOwn(run.nodes, nodeId)) throw new WorkflowInputError("Unknown workflow instance.", undefined,
    { reason: "invalid_node", path: "nodeId", nodeId });
}

function resolveNodeCommand({ nodeId, action, input }: WorkflowStep, commands: readonly WorkflowNodeCommand[]) {
  const named = Object.hasOwn(input, "operation");
  const command = named
    ? commands.find(command => command === input.operation && command !== action)
    : commands.find(command => command === action);
  if (!command || workflowCommandActions[command] !== action) {
    throw new WorkflowInputError("Unknown workflow operation for this node and action.", undefined,
      { reason: "invalid_operation", path: named ? "input.operation" : "action", nodeId });
  }
  return command;
}

export type AvailableCommand = { nodeId: WorkflowInstanceId; action: WorkflowStep["action"]; operation?: string };
export type DiscoveryOptions = { stale: boolean; projectMode?: ProjectWorkflowMode; hasAttempt?: boolean; waivableGate?: WorkflowNodeId;
  reviewProjection?: ContractProjection;
  /** Binds an automatic named approval to eligibility proven from the current review. */
  automaticReplicationApproval?: (id: WorkflowInstanceId, operation: Exclude<WorkflowApprovalCommand, "approve">) => boolean;
  automaticReplicationRepair?: (id: WorkflowInstanceId, operation: "repair" | "rerun") => boolean;
  layoutRepair: (id: WorkflowNodeId) => boolean; layoutRestart: (id: WorkflowNodeId) => boolean };

function canRerun(run: WorkflowRun, id: WorkflowNodeId, options: DiscoveryOptions, analysis: WorkflowGraphAnalysis) {
  const node = run.nodes[id];
  const { stale, layoutRepair, layoutRestart: planningRestart } = options;
  if (!workflowHasAttempted(node)) return false;
  if (!workflowRunConfig(run, id, "review", analysis) || node.status === "failed" && !stale) {
    return workflowCanStart(run, id, analysis) && planningRestart(id);
  }
  const producer = workflowReviewFeedback(run, id, analysis)?.build;
  if (producer && workflowCanStart(run, producer, analysis)) return true;
  return !stale && run.preset !== "replication" && node.status === "awaiting_review" && layoutRepair(id);
}

function stageEligibility(run: WorkflowRun, analysis: WorkflowGraphAnalysis, id: WorkflowInstanceId, current: WorkflowInstanceId | null,
  options: DiscoveryOptions, human: boolean, currentReady: boolean, routing: ReturnType<typeof workflowInteriorRouting>,
  { awaitingReview, humanApproval }: ReturnType<typeof workflowEffectiveGate>, reviewRepairBlocked: boolean) {
  const { stale } = options;
  const node = workflowInstanceState(run, id);
  const instance = analysis.instance(id);
  const replication = run.preset === "replication";
  const interior = workflowIsInterior(run, id, analysis);
  const strictExterior = replication && !interior;
  const freshReview = awaitingReview && !stale;
  const producer = workflowCandidateSource(run, id, analysis);
  const candidate = workflowArtifactWith(run, producer, "candidate")?.candidate;
  const shellDecision = freshReview && workflowShellReviewPending(run, candidate);
  const editable = human && !stale;
  const namedApproval = (operation: Exclude<WorkflowApprovalCommand, "approve">) =>
    freshReview && (humanApproval || options.automaticReplicationApproval?.(id, operation) === true);
  return {
    reference: () => !stale && options.layoutRestart(id) && (replication ? current === id || human && !routing.suffix &&
      !analysis.members.some(stage => {
        const type = analysis.instance(stage).typeId;
        return (type === "layout" || type === "review") &&
          !workflowIsInterior(run, stage, analysis) && run.nodes[stage].status === "succeeded";
      }) : node?.enabled === true),
    G0: () => workflowReferenceFor(run)?.approved === false && namedApproval("G0"),
    G1: () => namedApproval("G1"),
    G2: () => namedApproval("G2"),
    execute: () => id === current && currentReady,
    configure: () => editable && (!replication || (strictExterior ? instance.typeId === "review" :
      routing.connected && node?.enabled === true && (node.status !== "awaiting_review" || instance.typeId === "review"))),
    approveShellDiff: () => shellDecision,
    rejectShellDiff: () => shellDecision && !workflowReviewBuildRoute(run, id, analysis).issue,
    approve: () => awaitingReview &&
      (instance.typeId !== "review" || workflowReviewVerdicts(run, id, candidate, analysis, options.reviewProjection).length > 0) &&
      (!stale || human && workflowCanReconcileLayout(run, id, analysis)),
    repair: () => strictExterior && freshReview && (humanApproval && instance.typeId === "review" ||
      options.automaticReplicationRepair?.(id, "repair") === true),
    rerun: () => {
      if (strictExterior && freshReview) return options.automaticReplicationRepair?.(id, "rerun") === true;
      if (replication && (stale || (strictExterior ? !workflowFailedReplicationRetry(run, id, analysis) : !routing.connected))) {
        return false;
      }
      return (!reviewRepairBlocked || !workflowRerunAffectsReview(run, id, current, analysis)) && canRerun(run, id, options, analysis);
    },
    rollback: () => editable && workflowHasAttempted(node) && workflowMissingInput(run, id, analysis) === undefined &&
      !(routing.suffix && strictExterior),
    domain: () => replication && freshReview,
  };
}

function enabledStageCommands(run: WorkflowRun, id: WorkflowInstanceId,
  eligibility: ReturnType<typeof stageEligibility>, gate: ReturnType<typeof workflowEffectiveGate>, human: boolean,
  analysis: WorkflowGraphAnalysis): AvailableCommand[] {
  const { commands, humanCommands } = workflowRunCapabilities(run, id, analysis);
  const result: AvailableCommand[] = [];
  for (const name of commands) {
    if (workflowApprovalCommands.includes(name) && name !== gate.approval) continue;
    if (!human && workflowCommandNeedsHuman(gate, name, humanCommands)) continue;
    const eligible = name in eligibility ? eligibility[name as keyof typeof eligibility] : eligibility.domain;
    if (!eligible()) continue;
    const action = workflowCommandActions[name];
    result.push({ nodeId: id, action, ...(name !== action && { operation: name }) });
  }
  return result;
}

export function workflowAvailableCommands(run: WorkflowRun, caller: WorkflowCaller, options: DiscoveryOptions,
  analysis = analyzeWorkflowRunGraph(run)): AvailableCommand[] {
  const { stale, projectMode, hasAttempt, waivableGate } = options;
  const { graph, members } = analysis;
  const current = workflowCurrentInstance(run, analysis);
  const human = caller === "user";
  const replication = run.preset === "replication";
  const strictProject = projectMode === "strict_replication";
  if (hasAttempt || workflowHasRunningStage(run)) return [];

  const result: AvailableCommand[] = [];
  const switchNode = [current, workflowShellReview(run, analysis), ...members].find(id => id && workflowInstanceState(run, id)?.enabled);
  if (switchNode && human) result.push({ nodeId: switchNode, action: "configure", operation: "mode" });
  if (!replication && strictProject) return result;
  if (human && !stale && waivableGate && current === waivableGate &&
      (!replication || workflowIsInterior(run, waivableGate, analysis))) {
    result.push({ nodeId: waivableGate, action: "waive" });
  }
  const atReference = current !== null && workflowIsReference(run, current, analysis);
  const currentReady = current !== null && !atReference && !stale &&
    workflowReadyToStart(run.nodes[current]) && workflowCanStart(run, current, analysis);
  if (current && replication && strictProject && !stale && (atReference ||
      currentReady && !workflowIsInterior(run, current, analysis))) {
    result.push({ nodeId: current, action: "execute", operation: "nextGate" });
  }
  const routing = workflowInteriorRouting(run, graph);
  const reviewRepairBlocked = !!workflowOrdinaryReviewRepairStop(run, current, analysis);
  return result.concat(members.flatMap(id => {
    const gate = workflowEffectiveGate(run, id, current, analysis);
    return enabledStageCommands(run, id,
      stageEligibility(run, analysis, id, current, options, human, currentReady, routing, gate, reviewRepairBlocked), gate, human, analysis);
  }));
}
