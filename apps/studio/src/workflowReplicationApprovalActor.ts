import { workflowHumanApproval, type WorkflowRun } from "../../../packages/core/src/workflow.ts";
import type { ReplicationApprovalActor } from "../../../packages/core/src/workflowReplicationTypes.ts";
import type { WorkflowCaller } from "./workflowEndpoint.ts";
import { isWorkflowCaller, workflowAutomaticActor } from "./workflowApprovalAuthority.ts";

export const replicationHumanActor = { kind: "human", actorId: "studio-user" } as const;
export function replicationApprovalActor(run: WorkflowRun, caller: WorkflowCaller | undefined, operation: string): ReplicationApprovalActor {
  if (!isWorkflowCaller(caller)) {
    throw new Error(`${operation}: an authenticated workflow caller is required.`);
  }
  if (!workflowHumanApproval(run)) return workflowAutomaticActor;
  if (caller === "user") return replicationHumanActor;
  throw new Error(`${operation}: a trusted human decision is required.`);
}
