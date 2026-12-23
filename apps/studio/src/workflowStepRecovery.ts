import type { AvailableCommand, WorkflowStep } from "./workflowCommandDispatcher.ts";
import type { WorkflowStepError, WorkflowStorageFailure } from "./workflowEndpoint.ts";

type StopReason = { code: string; message: string };
type RecoveryFacts = {
  runVersion: number;
  currentInstance: string | null;
  availableCommands: readonly AvailableCommand[];
  stopReason?: StopReason;
  pendingHumanApproval?: boolean;
};

function studioAction(step: WorkflowStep, stop: StopReason) {
  if (stop.code === "shell_conflict") return "Decide the current shell difference in Studio.";
  if (stop.code === "retry_exhausted") return "Review the candidate and retry policy in Studio.";
  if (step.input.operation === "mode") return "Change the project workflow mode in Studio.";
  if (step.action === "configure") return "Configure the workflow node in Studio.";
  if (step.action === "waive") return "Review and record the inspection waiver in Studio.";
  if (step.action === "rollback") return "Roll back workflow history in Studio.";
  if (step.action === "approve" || step.action === "execute") return "Review and decide the pending approval in Studio.";
  return "Use the Studio controls for this action.";
}

function requiredStudioDecision(error: WorkflowStepError, facts: RecoveryFacts) {
  const source = error.details && "reason" in error.details ? error.details.reason : undefined;
  const knownStop = facts.stopReason;
  if (knownStop?.code === "shell_conflict" || knownStop?.code === "retry_exhausted") return knownStop;
  if (source === "human_gate" || source === "shell_conflict" || source === "retry_exhausted") {
    return { code: source, message: error.message };
  }
  if (facts.pendingHumanApproval && source === "stage_not_ready") {
    return { code: "human_gate", message: "This stage is waiting for a Studio user decision." };
  }
}

export function workflowStepRecovery(error: WorkflowStepError, step: WorkflowStep, facts: RecoveryFacts, committed: boolean) {
  const { runVersion: expectedRunVersion, availableCommands, currentInstance } = facts;
  const stopReason = requiredStudioDecision(error, facts);
  if (stopReason) {
    return { stopReason, recovery: { retryable: false, next: "studio", expectedRunVersion, studioAction: studioAction(step, stopReason) } };
  }
  const reason = error.details && "reason" in error.details ? error.details.reason : undefined;
  const diagnosticNode = error.details && "nodeId" in error.details ? error.details.nodeId : undefined;
  const nodeId = diagnosticNode ?? step.nodeId;
  const rerun = availableCommands.some(command => command.action === "rerun" &&
    (command.nodeId === nodeId || !committed && command.nodeId === currentInstance));
  const repair = reason === "inspection_blocked" || reason === "repair_unavailable" || facts.stopReason?.code === "repair_unavailable";
  const canCorrect = availableCommands.some(command => command.nodeId === step.nodeId &&
    (command.action === step.action || reason === "invalid_operation"));
  const next = nextStep({ committed, rerun, repair, canCorrect, notReady: reason === "stage_not_ready" });
  const retryable = next !== "review_commands";
  return { recovery: { retryable, next, expectedRunVersion, ...(retryable && { opId: "new" }) } };
}

function nextStep({ committed, rerun, repair, canCorrect, notReady }:
  { committed: boolean; rerun: boolean; repair: boolean; canCorrect: boolean; notReady: boolean }) {
  if (committed) return rerun ? "rerun_then_execute" : "review_commands";
  if (repair) return rerun ? "repair_then_reinspect" : "review_commands";
  if (notReady && rerun) return "rerun_then_execute";
  return canCorrect ? "correct_input" : "review_commands";
}

const encode = new TextEncoder();

export function boundedWorkflowMessage(message: string, bytes: number) {
  if (encode.encode(JSON.stringify(message)).byteLength <= bytes) return message;
  let prefix = "", size = 5; // Opening and closing quotes and an ellipsis.
  for (const character of message) {
    size += encode.encode(JSON.stringify(character)).byteLength - 2;
    if (size > bytes) break;
    prefix += character;
  }
  return prefix + "…";
}

export function workflowStorageRefusal(failure: WorkflowStorageFailure) {
  return { error: { ...failure, recovery: { retryable: false, next: "review_commands" } } };
}

export function workflowStorageStopReason(failure: WorkflowStorageFailure, expectedRunVersion: number) {
  const { code, message, details, nodeId } = failure;
  return { code, message: boundedWorkflowMessage(message, 4096), details, ...(nodeId !== undefined && { nodeId }),
    recovery: { retryable: false, next: "review_commands", expectedRunVersion } };
}

export function workflowStepFailure(code: string, message: string) {
  if (code === "result_unknown") {
    return { error: { code, message,
      recovery: { retryable: false, next: "edit_receipt", opId: "original", arguments: "original" } } };
  }
  if (code === "project_conflict" || code === "stale_guards") {
    return { error: { code, message, recovery: { retryable: false, next: "refresh" } } };
  }
}
