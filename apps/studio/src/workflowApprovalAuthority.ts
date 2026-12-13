import type { WorkflowCaller } from "./workflowEndpoint.ts";

export const workflowAutomaticActor = { kind: "system", actorId: "workflow-auto" } as const;

export function isWorkflowCaller(caller: unknown): caller is WorkflowCaller {
  return caller === "user" || caller === "mcp" || caller === "provider";
}

/** Service-issued provenance. The tool input never carries this decision. */
export type WorkflowAutomaticApproval = { actor: typeof workflowAutomaticActor; caller: WorkflowCaller } & (
  { basis: "layout" } | { basis: "structural" | "visual"; candidateId: string; resourceFingerprint: string }
);

export function isWorkflowAutomaticApproval(approval: WorkflowAutomaticApproval | undefined, caller: unknown) {
  return !!approval && isWorkflowCaller(caller) && approval.caller === caller &&
    approval.actor?.kind === workflowAutomaticActor.kind && approval.actor.actorId === workflowAutomaticActor.actorId;
}
