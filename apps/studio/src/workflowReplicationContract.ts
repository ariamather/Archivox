import type { InspectionRule, WorkflowRun, WorkflowSize } from "../../../packages/core/src/workflow.ts";
import type { ReplicationApprovalActor } from "../../../packages/core/src/workflowReplicationTypes.ts";
import type { ReferenceAsset, ProjectWorkflowMode } from "../../../packages/project-file/src/referenceAssets.ts";

/** Authoritative inputs read at one active project/run version. */
export interface ReplicationAuthority {
  run: WorkflowRun;
  size: WorkflowSize;
  mode: ProjectWorkflowMode;
  assets: readonly ReferenceAsset[];
}

/** The service persists the returned run atomically with any requested transition. */
export interface ReplicationDecision {
  run: WorkflowRun;
  approvalActor?: ReplicationApprovalActor;
  repairPartIds?: readonly string[];
  transition?: { gate: "G1"; confirmExpansion: boolean } | { gate: "G2" } |
    { repair: { guideIds: string[] } | { partIds: string[] } | { rule: InspectionRule } };
}
