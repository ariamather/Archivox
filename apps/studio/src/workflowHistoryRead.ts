import { exportWorkflowState } from "../../../packages/core/src/historySteps.ts";
import type { SceneHistory, SceneQueryHandle } from "../../../packages/core/src/index.ts";
import type { WorkflowSceneState } from "../../../packages/core/src/workflow.ts";
import { readV6HistoryStepEntry } from "../../../packages/project-file/src/v6History.ts";
import { type ProjectLiveScope, checkProjectLiveScope } from "./projectStore/scope.ts";
import { getProjectStorageOperations } from "./projectStore/binding.ts";
import {
  ProjectRecordMetadataReader, decodeProjectPathNode, moveProjectPath, validateProjectPathStep, openProjectRecordHistory,
  readProjectRecordRoot, type ProjectPathRecord, type ProjectRecordReader, type ProjectHead,
} from "./projectStore/records.ts";
import { matchesSavedHead, projectConflict } from "./projectWriteSet.ts";
import { captureToolScene } from "./sceneToolRead.ts";
import type { ExecutionRow } from "./workflowExecutionStorage.ts";
import { workflowReviewHistoryPositions } from "./workflowSavedViews.ts";

const historicalSize = Object.freeze({ width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER, length: Number.MAX_SAFE_INTEGER });

/** An operation pins its durable predecessor even when projecting a staged workflow append. */
export function workflowHistoryRead(head: ProjectHead, scope: ProjectLiveScope) {
  return async <T>(read: (reader: ProjectRecordReader, signal: AbortSignal) => Promise<T>) => {
    checkProjectLiveScope(scope);
    const ops = await getProjectStorageOperations();
    const reader = await ops.openReader(head, scope);
    let result: T;
    try {
      if (!matchesSavedHead(reader.head, head)) throw projectConflict(head);
      result = await read(reader, scope.signal);
      await reader.renew(scope.signal);
    } finally { await reader.release(); }
    checkProjectLiveScope(scope);
    return result;
  };
}

export type WorkflowHistoryRead = ReturnType<typeof workflowHistoryRead>;

/** Project only the retained entries required to classify the selected reports. */
export async function projectWorkflowReviewHistory(row: ExecutionRow | undefined,
  history: Pick<SceneHistory, "version" | "entryMeta" | "revision" | "workflowState">,
  generation: number, read: WorkflowHistoryRead, gate?: string) {
  const { revision, version } = history;
  const positions = workflowReviewHistoryPositions(row, version, generation, gate);
  if (!positions.size) return history;
  const entries = await read(async (reader, signal) => {
    const pinned = await openWorkflowHistory(reader, signal);
    const found = new Map<number, ReturnType<SceneHistory["entryMeta"]>>();
    for (const position of positions) found.set(position, await pinned.entry(position));
    return found;
  });
  if (history.revision !== revision || history.version !== version) throw new Error("The workflow history changed while reading its reviews.");
  return { version, revision, workflowState: () => history.workflowState(), entryMeta(position: number) {
    if (position === version) return history.entryMeta(position);
    if (!entries.has(position)) throw new RangeError("Workflow history position was not projected.");
    return entries.get(position);
  } };
}

export async function openWorkflowHistory(reader: ProjectRecordReader, signal: AbortSignal) {
  const { branch, endpoints, path, baseMetadata } = await openProjectRecordHistory(reader, signal);
  const read: ProjectRecordReader["readRecord"] = ref => reader.readRecord(ref, signal);
  const metadata = () => new ProjectRecordMetadataReader(historicalSize, read, hash => reader.readRecordByHash(hash, signal), { signal });
  const at = async (position: number) => (await path(moveProjectPath(branch, position))).to;
  async function parent({ node }: ProjectPathRecord) {
    if (!node.previous) return null;
    const previous = decodeProjectPathNode(node.previous, await read(node.previous));
    if (previous.node.baseId !== branch.base.baseId || previous.node.nodeId !== node.parentId ||
        previous.node.position !== node.position - 1) throw new RangeError("Invalid pinned workflow history parent");
    return previous;
  }
  async function readStep(record: ProjectPathRecord, previous: ProjectPathRecord | null) {
    const decoded = await metadata().readStep(record.node.step);
    validateProjectPathStep(branch.base, previous, record, decoded);
    return decoded.step;
  }
  async function entryAtRecord({ node }: ProjectPathRecord) {
    const step = await readV6HistoryStepEntry(node.step, read, { signal });
    if (step.id !== node.nodeId || step.parentId !== node.parentId || step.version !== node.position ||
        step.entry?.title && step.entry.title.after !== node.title) {
      throw new RangeError("Invalid pinned workflow history entry binding");
    }
    return step.entry;
  }
  async function entry(position: number) {
    const { record } = await at(position);
    if (record) return entryAtRecord(record);
  }
  return { endpoints, at, parent, readStep, entry, entryAtRecord,
    async workflow(position: number) {
      return exportWorkflowState((await metadata().replay(baseMetadata, branch, position)).metadata.workflow);
    } };
}

export function readWorkflowHistoryScene(read: WorkflowHistoryRead, history: SceneHistory, position: number,
  needsWorkflow: true): Promise<{ query: SceneQueryHandle; workflow: WorkflowSceneState }>;
export function readWorkflowHistoryScene(read: WorkflowHistoryRead, history: SceneHistory, position: number): Promise<{ query: SceneQueryHandle }>;
export async function readWorkflowHistoryScene(read: WorkflowHistoryRead, history: SceneHistory, position: number,
  needsWorkflow = false): Promise<{ query: SceneQueryHandle; workflow?: WorkflowSceneState }> {
  const { version, revision } = history;
  if (position === version) {
    return { query: captureToolScene(history, "workflow-history", revision),
      workflow: needsWorkflow ? history.workflowState() : undefined };
  }
  const result = await read(async (reader, signal) => {
    const pinned = await openWorkflowHistory(reader, signal);
    const point = await pinned.at(position);
    const query = await readProjectRecordRoot(reader, point.root, position, historicalSize, signal);
    return { query, workflow: needsWorkflow ? await pinned.workflow(position) : undefined };
  });
  if (history.revision !== revision || history.version !== version) throw new Error("The workflow history changed while reading its scene.");
  return result;
}
