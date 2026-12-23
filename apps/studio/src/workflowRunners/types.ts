import type { WorkflowArtifact, WorkflowNodeId, WorkflowRun, WorkflowSceneState } from "../../../../packages/core/src/workflow.ts";
import type { NodeConfigMap } from "../../../../packages/core/src/workflowModules/types.ts";
import type { SceneHistory, ScenePageRoot } from "../../../../packages/core/src/index.ts";
import type { BuildContext } from "../buildContext.ts";
import type { workflowBuildScopeAt } from "../workflowExecutionInterior.ts";
import type { WorkflowHost } from "../workflowEndpoint.ts";
import type { runWorkflowCandidateWorker } from "../agentProgramsV2.ts";
import type { inspectWorkflowCandidateInWorker } from "../workflowInspectionWorker.ts";

export interface WorkflowDraft {
  artifact: WorkflowArtifact;
  state?: WorkflowSceneState;
}

export type WorkflowHistoryReader = Pick<SceneHistory, "workflowState" | "blocks" | "blockCount" | "blockRevision" | "forEachBlock"> & {
  readonly pinnedRoot: ScenePageRoot;
};

export interface WorkflowExecutionSnapshot {
  run: WorkflowRun;
  readPreviews?: WorkflowHost["previews"];
  signal?: AbortSignal;
  compileConstruction?: typeof runWorkflowCandidateWorker;
  inspectCandidate?: typeof inspectWorkflowCandidateInWorker;
}

export interface WorkflowRunnerContext<Id extends WorkflowNodeId> {
  run: WorkflowRun;
  node: Id;
  input: Record<string, unknown>;
  context: BuildContext;
  history: WorkflowHistoryReader;
  buildScope?: Awaited<ReturnType<typeof workflowBuildScopeAt>>;
}

export type PreparedWorkflowDraft = (snapshot: WorkflowExecutionSnapshot) => Promise<WorkflowDraft>;

export interface WorkflowRunner<K extends keyof NodeConfigMap, Id extends WorkflowNodeId> {
  prepare(request: WorkflowRunnerContext<Id>, config: NodeConfigMap[K]): PreparedWorkflowDraft | Promise<PreparedWorkflowDraft>;
}
