import { workflowArtifactForNode, workflowHumanApproval, type WorkflowArtifact, type WorkflowPreset, type WorkflowRun }
  from "../../../packages/core/src/workflow.ts";
import type { WorkflowInstanceId } from "../../../packages/core/src/workflowGraph.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";
import { moduleApproval, workflowModuleGate, type NodeInstance, type WorkflowNodeCommand }
  from "../../../packages/core/src/workflowModules/index.ts";
import { workflowCurrentInstance } from "../../../packages/core/src/workflowRunProjection.ts";
import { WorkflowInputError, type WorkflowCaller } from "./workflowEndpoint.ts";
import { isWorkflowCaller } from "./workflowApprovalAuthority.ts";
import { analyzeWorkflowRunGraph } from "../../../packages/core/src/workflowRunProjection.ts";
import { workflowInstanceInRun, workflowInstanceState, workflowIsInterior } from "./workflowRunGraph.ts";

export const workflowApprovalCommands: readonly WorkflowNodeCommand[] = ["approve", "G0", "G1", "G2"];

export function workflowInitialBreakpoint(instance: NodeInstance, preset: WorkflowPreset, humanApproval = false) {
  if (!humanApproval) return false;
  const gate = workflowModuleGate(instance);
  return gate?.kind === "reference" || needsHumanApproval(gate, moduleApproval(gate, { strict: preset === "replication" }));
}

export function workflowNeedsCheckedLayout(artifact?: WorkflowArtifact) {
  return !!artifact && "macro" in artifact && (artifact.requiredBounds !== undefined || artifact.delivery !== undefined);
}

function needsHumanApproval(gate: ReturnType<typeof workflowModuleGate>, approval: ReturnType<typeof moduleApproval>) {
  return approval === "approve" ? gate?.kind === "layout" : approval !== null;
}

export function workflowEffectiveGate(run: WorkflowRun, id: WorkflowInstanceId, current?: WorkflowInstanceId | null,
  analysis?: WorkflowGraphAnalysis) {
  if (current === undefined) analysis ??= analyzeWorkflowRunGraph(run);
  const cursor = current === undefined ? workflowCurrentInstance(run, analysis) : current;
  const node = workflowInstanceState(run, id);
  const gate = workflowModuleGate(workflowInstanceInRun(run, id, analysis));
  const checked = gate?.kind === "layout" && workflowNeedsCheckedLayout(workflowArtifactForNode(run, id));
  const humanApproval = workflowHumanApproval(run);
  const approval = moduleApproval(gate, {
    strict: run.preset === "replication" && !workflowIsInterior(run, id, analysis),
    breakpoint: run.nodes[id]?.breakpoint,
    checked,
    humanApproval,
  });
  return { approval, humanApproval, requiresHuman: humanApproval && needsHumanApproval(gate, approval),
    awaitingReview: id === cursor && node?.status === "awaiting_review" };
}

export function workflowCommandNeedsHuman(gate: ReturnType<typeof workflowEffectiveGate>, command: WorkflowNodeCommand,
  humanCommands: readonly WorkflowNodeCommand[]) {
  return workflowApprovalCommands.includes(command) ? gate.approval === command && gate.requiresHuman
    : humanCommands.includes(command);
}

export function assertWorkflowGateCommand(gate: ReturnType<typeof workflowEffectiveGate>, command: WorkflowNodeCommand,
  caller: WorkflowCaller, humanCommands: readonly WorkflowNodeCommand[] = []) {
  if (workflowApprovalCommands.includes(command) && gate.approval !== command) {
    throw new WorkflowInputError(gate.approval ? "Approval requires the named workflow operation." :
      "Unknown workflow operation for this node and action.", undefined, { reason: "invalid_operation", path: "input.operation" });
  }
  if (!gate.humanApproval && gate.approval === command && !isWorkflowCaller(caller)) {
    throw new Error("Automatic approval requires an authenticated workflow caller.");
  }
  if (caller === "user" || !workflowCommandNeedsHuman(gate, command, humanCommands)) return;
  throw new WorkflowInputError(command === "approve" ? "Only the Studio user can approve this guide breakpoint."
    : `${command}: a trusted human decision is required.`, undefined, { reason: "human_gate" });
}
