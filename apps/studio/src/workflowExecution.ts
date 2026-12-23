import type { SceneBlock, SceneHistory } from "../../../packages/core/src/index.ts";
import { workflowInstanceFor } from "../../../packages/core/src/workflowGraph.ts";
import { workflowModuleRegistry } from "../../../packages/core/src/workflowModules/registry.ts";
import type { NodeInstance, WorkflowTypeId } from "../../../packages/core/src/workflowModules/types.ts";
import type { WorkflowBuildNode, WorkflowNodeId, WorkflowRun, WorkflowSceneState } from "../../../packages/core/src/workflow.ts";
import { runWorkflowCandidateWorker } from "./agentProgramsV2.ts";
import type { BuildContext } from "./buildContext.ts";
import type { WorkflowHost } from "./workflowEndpoint.ts";
import { baseRunner } from "./workflowRunners/base.ts";
import { workflowNodeContract } from "./workflowNodeContract.ts";
import { briefRunner } from "./workflowRunners/brief.ts";
import { workflowBuildScopeAt } from "./workflowExecutionInterior.ts";
import { buildRunner, executeConstructionWithCompiler } from "./workflowRunners/build.ts";
import { layoutRunner } from "./workflowRunners/layout.ts";
import { paletteRunner } from "./workflowRunners/palette.ts";
import { reviewRunner } from "./workflowRunners/review.ts";
import { inspectWorkflowCandidateInWorker } from "./workflowInspectionWorker.ts";
import type { PreparedWorkflowDraft, WorkflowHistoryReader, WorkflowRunner, WorkflowRunnerContext } from "./workflowRunners/types.ts";
import { captureToolScene, forEachToolGeometry, readForTool, sceneToolBudget } from "./sceneToolRead.ts";

export { executeConstructionWithCompiler, exteriorProgramJob, getCandidate } from "./workflowRunners/build.ts";
export { assertStrictInteriorScene } from "./workflowRunners/interior.ts";
export { prepareWorkflowLayoutApproval, prepareReplicationLayoutApproval } from "./workflowRunners/layout.ts";
export { activePalette } from "./workflowRunners/palette.ts";
export type { WorkflowDraft, WorkflowRunnerContext } from "./workflowRunners/types.ts";
export { workflowStyleContext } from "./workflowRunGraph.ts";

type RunnableType = Exclude<WorkflowTypeId, "reference">;

const runners: { [K in RunnableType]: WorkflowRunner<K, WorkflowNodeId> } = {
  base: baseRunner, brief: briefRunner, palette: paletteRunner, layout: layoutRunner, build: buildRunner, review: reviewRunner,
};

export function prepareWorkflowDraft<K extends RunnableType>(request: WorkflowRunnerContext<WorkflowNodeId>, instance: NodeInstance<K>) {
  const { typeId, config } = instance;
  if (!workflowModuleRegistry[typeId].commands(config).commands.includes("execute")) {
    throw new Error(`${request.node} does not support execution.`);
  }
  return runners[typeId].prepare(request, config);
}

interface PreparedWorkflowInput {
  node: WorkflowNodeId;
  runId: string;
  draft: PreparedWorkflowDraft;
}

/** Pass data from the build host without forwarding its persistence binding or live history. */
function runnerScope(scope: BuildContext, history: ReturnType<typeof historyReader>): BuildContext {
  const { projectId, title, revision, contextRevision, reference, writeRange, writeMask, projectBounds,
    size, view, timeline, expandable, sharedSelection, canvasRange, canvasMask, blockCatalog, templateDataVersion } = scope;
  const context = { projectId, title, revision, contextRevision, reference, writeRange, writeMask, projectBounds,
    size, view, timeline, expandable, sharedSelection, canvasRange, canvasMask, blockCatalog, templateDataVersion,
    get query() { return history.query; }, get blocks() { return history.blocks(); } };
  return Object.defineProperties(context, { query: { enumerable: false }, blocks: { enumerable: false } });
}

function historyReader(history: SceneHistory, context: BuildContext): WorkflowHistoryReader & { query: NonNullable<BuildContext["query"]> } {
  const { revision, blockRevision, blockCount } = history;
  const pinned = captureToolScene(history, context.projectId, context.revision);
  function snapshot() {
    if (history.revision !== revision) throw new Error("The workflow scene changed after preparing the draft.");
    return history;
  }
  return {
    get query() { snapshot(); return pinned; },
    get pinnedRoot() { snapshot(); return pinned; },
    workflowState: () => snapshot().workflowState(),
    blocks: () => { snapshot(); return [...readForTool(pinned, null, sceneToolBudget("workflow execution"))]; },
    blockCount, blockRevision,
    forEachBlock: visit => { snapshot(); forEachToolGeometry(pinned, visit, sceneToolBudget("workflow shell geometry")); },
  };
}

function authoredBuildScope(instance: NodeInstance, run: WorkflowRun, context: BuildContext, history: WorkflowHistoryReader) {
  if (instance.typeId === "build") return workflowBuildScopeAt(run, instance.id, history.workflowState(), context, history);
}

/** Prepare recoverable authored input before the service starts a durable attempt. */
export async function validateAuthoredInput(node: WorkflowNodeId, input: Record<string, unknown>, run: WorkflowRun,
  context: BuildContext, history: SceneHistory): Promise<PreparedWorkflowInput> {
  const instance = workflowInstanceFor(run.graph, node);
  if (instance.typeId === "reference") throw new Error("Use the reference configuration and approval commands.");
  const reader = historyReader(history, context);
  const buildScope = await authoredBuildScope(instance, run, context, reader);
  const contract = () => workflowNodeContract(node, run, reader.workflowState, { start: context.writeRange?.min, buildScope,
    baseline: { marker: run.baseMarker, generation: context.revision } });
  if (input.useExample === true) {
    if (Object.keys(input).length !== 1) throw new Error("input.useExample must be sent on its own.");
    input = contract().exampleInput ?? {};
  } else {
    const supplied = ["plan", "bindings", "code", "jobs", "macro", "interior"].some(key => Object.hasOwn(input, key));
    if (!supplied && contract().required.length) {
      throw new Error("Supply the module input or select 使用示例.");
    }
  }
  const draft = await prepareWorkflowDraft({ node, input, run, context: runnerScope(context, reader), history: reader, buildScope }, instance);
  return { node, runId: run.runId, draft };
}

export async function executeWorkflowNode(host: WorkflowHost, context: BuildContext, history: SceneHistory, run: WorkflowRun,
  node: WorkflowNodeId, input: Record<string, unknown>, signal?: AbortSignal, prepared?: PreparedWorkflowInput) {
  signal?.throwIfAborted();
  const plan = prepared ?? await validateAuthoredInput(node, input, run, context, history);
  if (plan.node !== node || plan.runId !== run.runId) throw new Error("The prepared inputs belong to another workflow instance.");
  // Bind browser workers only when executing a browser draft. Native preflight only prepares it.
  return plan.draft({ run, readPreviews: host.previews?.bind(host), signal,
    compileConstruction: runWorkflowCandidateWorker, inspectCandidate: inspectWorkflowCandidateInWorker });
}

export async function executeConstruction(node: WorkflowBuildNode, input: Record<string, unknown>, run: WorkflowRun,
  context: BuildContext, scene: WorkflowSceneState, blocks: readonly SceneBlock[], signal?: AbortSignal,
  compile = runWorkflowCandidateWorker) {
  return executeConstructionWithCompiler(node, input, run, context, scene, blocks, signal, compile);
}
