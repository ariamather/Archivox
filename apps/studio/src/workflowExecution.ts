import type { SceneHistory } from "../../../packages/core/src/index.ts";
import { workflowInstanceFor } from "../../../packages/core/src/workflowGraph.ts";
import { workflowModuleRegistry } from "../../../packages/core/src/workflowModules/registry.ts";
import type { NodeInstance, WorkflowTypeId } from "../../../packages/core/src/workflowModules/types.ts";
import type { WorkflowNodeId, WorkflowRun } from "../../../packages/core/src/workflow.ts";
import type { BuildContext } from "./buildContext.ts";
import type { WorkflowHost } from "./workflowEndpoint.ts";
import { baseRunner } from "./workflowRunners/base.ts";
import { workflowNodeContract } from "./workflowNodeContract.ts";
import { briefRunner } from "./workflowRunners/brief.ts";
import { workflowBuildScopeAt } from "./workflowExecutionInterior.ts";
import { buildRunner } from "./workflowRunners/build.ts";
import { layoutRunner } from "./workflowRunners/layout.ts";
import { paletteRunner } from "./workflowRunners/palette.ts";
import { reviewRunner } from "./workflowRunners/review.ts";
import type { PreparedWorkflowDraft, WorkflowHistoryReader, WorkflowRunner, WorkflowRunnerContext } from "./workflowRunners/types.ts";

export { executeConstruction, exteriorProgramJob, getCandidate } from "./workflowRunners/build.ts";
export { prepareWorkflowLayoutApproval, prepareReplicationLayoutApproval } from "./workflowRunners/layout.ts";
export { activePalette } from "./workflowRunners/palette.ts";
export { workflowStyleContext } from "./workflowRunGraph.ts";

type RunnableType = Exclude<WorkflowTypeId, "reference">;

const runners: { [K in RunnableType]: WorkflowRunner<K, WorkflowNodeId> } = {
  base: baseRunner, brief: briefRunner, palette: paletteRunner, layout: layoutRunner, build: buildRunner, review: reviewRunner,
};

function prepare<K extends RunnableType>(request: WorkflowRunnerContext<WorkflowNodeId>, instance: NodeInstance<K>) {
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
function runnerScope(scope: BuildContext): BuildContext {
  const { projectId, title, revision, contextRevision, reference, writeRange, writeMask, projectBounds,
    size, view, timeline, expandable, sharedSelection, canvasRange, canvasMask, blockCatalog, templateDataVersion } = scope;
  return { projectId, title, revision, contextRevision, reference, writeRange, writeMask, projectBounds,
    size, view, timeline, expandable, sharedSelection, canvasRange, canvasMask, blockCatalog, templateDataVersion,
    get blocks() { return scope.blocks; } };
}

function historyReader(history: SceneHistory): WorkflowHistoryReader {
  const { revision, blockRevision, blockCount } = history;
  function snapshot() {
    if (history.revision !== revision) throw new Error("The workflow scene changed after preparing the draft.");
    return history;
  }
  return {
    workflowState: () => snapshot().workflowState(),
    blocks: () => snapshot().blocks(),
    blockCount, blockRevision,
    forEachBlock: visit => snapshot().forEachBlock(visit),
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
  const reader = historyReader(history);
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
  const draft = await prepare({ node, input, run, context: runnerScope(context), history: reader, buildScope }, instance);
  return { node, runId: run.runId, draft };
}

export async function executeWorkflowNode(host: WorkflowHost, context: BuildContext, history: SceneHistory, run: WorkflowRun,
  node: WorkflowNodeId, input: Record<string, unknown>, signal?: AbortSignal, prepared?: PreparedWorkflowInput) {
  signal?.throwIfAborted();
  const plan = prepared ?? await validateAuthoredInput(node, input, run, context, history);
  if (plan.node !== node || plan.runId !== run.runId) throw new Error("The prepared inputs belong to another workflow instance.");
  return plan.draft({ run, readPreviews: host.previews?.bind(host), signal });
}
