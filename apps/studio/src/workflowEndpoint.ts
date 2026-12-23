import { EditOperationError } from "../../../packages/agent-tools/src/edit-transaction.ts";
import { isPlainWorkflowRecord } from "../../../packages/core/src/workflowGeometry.ts";
import type { ReadPin } from "./agent/router/readBinding.ts";
import type { SceneBlock } from "../../../packages/core/src/index.ts";
import type { WorkflowView } from "../../../packages/core/src/workflow.ts";
import { PortalValidationError, type PortalValidationDetails } from "../../../packages/core/src/workflowPortalValidation.ts";
import type { BlockPreviewResource } from "../../../packages/mod-resources/src/models.ts";
import type { BuildContext } from "./buildContext.ts";
import type { AgentOperationResult } from "./projectStore/agentWrites.ts";
import type { AgentAuthority } from "./agentOperations.ts";
import type { WorkflowServiceRoute } from "./projectStore/workflowWrites.ts";
import type { ProjectHead } from "./projectStore/records.ts";
import { WorkflowCompileError, type WorkflowCompileDiagnostic } from "@voxel/workflow-kernel/agentProgramsV2Model";

import workflowHost from "../../relay/generated/workflow-host.json" with { type: "json" };

export type WorkflowToolName = keyof typeof workflowHost.tools;
export const workflowToolNames = Object.keys(workflowHost.tools) as WorkflowToolName[];
export const isWorkflowMutation = (name: string) => Object.hasOwn(workflowHost.tools, name) &&
  workflowHost.tools[name as WorkflowToolName] !== "read";

export function matchesWorkflowView(args: Record<string, unknown>, metadata: Record<string, unknown>): boolean {
  const binding = workflowHost.viewBinding.find(({ when }) => !when || Object.hasOwn(args, when.field) === when.present);
  return Boolean(binding && Object.entries(binding.fields).every(([input, output]) =>
    output === undefined || !Object.hasOwn(args, input) || metadata[output] === args[input]));
}
type StepDiagnostic = {
  reason: "invalid_operation" | "invalid_node" | "invalid_part" | "stage_not_ready" | "inspection_blocked" |
    "human_gate" | "shell_conflict" | "retry_exhausted" | "repair_unavailable";
  path?: "input.operation" | "input.partIds" | "input.guideIds" | "nodeId" | "action";
  nodeId?: string;
  partId?: string;
};

export type WorkflowDiagnostic = PortalValidationDetails | StepDiagnostic | WorkflowCompileDiagnostic;
export type WorkflowStepError = {
  code: "invalid_workflow_input";
  message: string;
  exampleInput?: unknown;
  details?: WorkflowDiagnostic;
  nodeId?: string;
};

type WorkflowStorageStage = "execution" | "side_capture" | "side_stage" | "project_commit";
type WorkflowStorageStore = "workflowRuns" | "workflowReceipts" | "workflowArchives" | "agentReceipts" | "project" | "scene";
export type WorkflowStorageDetails = Readonly<{ stage: WorkflowStorageStage; store: WorkflowStorageStore } &
  ({ metric?: never } | { metric: string; limit: number; actual: number; visited?: number; atLeast?: true; tool?: string })>;
export type WorkflowStorageFailure = Readonly<{
  code: "tool_capacity" | "studio_tool_failed";
  message: string;
  details: WorkflowStorageDetails;
  nodeId?: string;
}>;

export class WorkflowStorageError extends EditOperationError {
  readonly failure: WorkflowStorageFailure;
  constructor(failure: WorkflowStorageFailure) {
    super(failure.code, failure.message);
    this.failure = failure;
  }
}

export function workflowStorageStop(value: unknown): value is WorkflowStorageFailure {
  if (!isPlainWorkflowRecord(value) || (value.code !== "tool_capacity" && value.code !== "studio_tool_failed") ||
      typeof value.message !== "string" || !isPlainWorkflowRecord(value.details)) return false;
  const { stage, store } = value.details;
  return (stage === "execution" || stage === "side_capture" || stage === "side_stage" || stage === "project_commit") &&
    (store === "workflowRuns" || store === "workflowReceipts" || store === "workflowArchives" ||
      store === "agentReceipts" || store === "project" || store === "scene");
}

export class WorkflowInputError extends TypeError {
  readonly code = "invalid_workflow_input";
  readonly exampleInput: unknown;
  readonly details?: WorkflowDiagnostic;

  constructor(message: string, exampleInput?: unknown, details?: WorkflowDiagnostic) {
    super(message);
    this.exampleInput = exampleInput;
    this.details = details;
  }

  response(): { error: WorkflowStepError } {
    return { error: { code: this.code, message: this.message, exampleInput: this.exampleInput,
      ...(this.details && { details: this.details }) } };
  }
}

export function workflowInputErrorDetails(error: unknown): WorkflowDiagnostic | undefined {
  if (error instanceof PortalValidationError) return { ...error.details, path: "input." + error.details.path };
  return explicitWorkflowDiagnostic(error);
}

function explicitWorkflowDiagnostic(error: unknown) {
  if (error instanceof WorkflowCompileError || error instanceof WorkflowInputError) return error.details;
}

export type WorkflowCaller = "user" | "mcp" | "provider";
export type WorkflowAgentMutation = Readonly<{
  key: string;
  authority: AgentAuthority;
  operation: AgentOperationResult;
  settleOpening: (project: ProjectHead, run: { runId: string; runVersion: number }, result: Record<string, unknown>,
    route: WorkflowServiceRoute) => Promise<Record<string, unknown>>;
}>;
export type WorkflowCall = (name: WorkflowToolName, args: Record<string, unknown>, caller: WorkflowCaller,
  signal?: AbortSignal, owner?: string, mutation?: WorkflowAgentMutation, windowId?: string, pin?: ReadPin) => Promise<Record<string, unknown>>;

export interface WorkflowHost {
  pin?: ReadPin;
  /** The selected session whose actual writer lock covers a workflow scene append. */
  writeSessionId?: string;
  /** Read fresh state on each call, including the write mask and the active resource registry. */
  read(): BuildContext;
  previews?(): ReadonlyMap<string, BlockPreviewResource>;
  verify(context: BuildContext): void;
  /** Refresh the active project after an atomic scene write without resetting the interactive viewport. */
  refresh(projectId: string): Promise<void>;
  render(view: WorkflowView, blocks: readonly SceneBlock[], signal?: AbortSignal): Promise<{ mimeType: "image/png"; data: string }>;
}
