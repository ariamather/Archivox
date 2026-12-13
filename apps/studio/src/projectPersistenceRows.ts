import { indexWorkflowRow } from "./projectWorkflowStamp.ts";
import type { SceneBlock } from "../../../packages/core/src/index.ts";
import type { WorkflowArtifact, WorkflowCandidate, WorkflowNodeId, WorkflowRun } from "../../../packages/core/src/workflow.ts";
import type { StoredAgentReceipt } from "./storage.ts";
import type { StoredWorkflowReceipt, StoredWorkflowRun } from "./workflowRunState.ts";
import { workflowViewKeys } from "./workflowSavedViews.ts";
import { deleteProjectIdbRows, workflowStores, type IdBWork } from "./projectIdb.ts";
import type { PersistenceTrace } from "./project/sessionPerformance.ts";
import { commitReplayGuards } from "./projectReplayGuard.ts";
import { encodeProjectCommit, projectCommitDigest, type ProjectCommitInput, toProjectJson, type ProjectSideWrite } from "./projectPersistenceProtocol.ts";

type DomainValues = {
  agentReceipts: StoredAgentReceipt;
  workflowRuns: StoredWorkflowRun;
  workflowReceipts: StoredWorkflowReceipt;
  workflowArchives: StoredWorkflowRun;
};
export type ProjectDomainWrite = { [K in keyof DomainValues]: { store: K; id: string; value: DomainValues[K] } }[keyof DomainValues];

/** Convert a domain row to the project commit wire representation. */
export function encodeProjectSideWrite(write: ProjectDomainWrite): ProjectSideWrite {
  const [row] = projectSideRows([write]);
  return { ...row, value: toProjectJson(row.value) };
}

/** Run and receipt commonly share one immutable run in the structured-cloned request. */
export function projectSideRows(writes: ProjectDomainWrite[]) {
  const runs = new Map<WorkflowRun, RunWithEntities<number[]>>();
  return writes.map(({ store, id, value }) => {
    if (!("run" in value)) return { store, id, value };
    let run = runs.get(value.run);
    if (!run) {
      run = mapCandidateEntities(value.run, bytes => Array.from(bytes));
      runs.set(value.run, run);
    }
    return { store, id, value: { ...value, run } };
  });
}

export async function prepareCommitBytes(request: ProjectCommitInput, rows?: ProjectDomainWrite[], trace?: PersistenceTrace) {
  const start = performance.now();
  const input = rows ? { ...request, writes: projectSideRows(rows) } : request;
  const encoded = encodeProjectCommit(input);
  trace?.("encode", request, start, encoded.length);
  return { encoded, guards: commitReplayGuards(input), digest: await projectCommitDigest(encoded) };
}

type RunWithEntities<Bytes> = Omit<WorkflowRun, "artifacts"> & {
  artifacts: Partial<Record<WorkflowNodeId,
    Exclude<WorkflowArtifact, { candidate: unknown }> | {
      nodeId: WorkflowNodeId;
      candidate: Omit<WorkflowCandidate, "changes"> & { changes: (Omit<SceneBlock, "entity"> & { entity?: Bytes })[] };
    }>>;
};

function mapCandidateEntities<From, To>(run: RunWithEntities<From>, convert: (bytes: From) => To): RunWithEntities<To> {
  if (!run.artifacts) return run as RunWithEntities<To>;
  const artifacts: RunWithEntities<To>["artifacts"] = {};
  for (const nodeId of Object.keys(run.artifacts) as WorkflowNodeId[]) {
    const saved = run.artifacts[nodeId];
    if (!saved) continue;
    if ("candidate" in saved) {
      const { candidate } = saved;
      artifacts[nodeId] = {
        ...saved,
        candidate: { ...candidate, changes: candidate.changes.map(block => {
          if (block.entity === undefined) return block as Omit<SceneBlock, "entity">;
          return { ...block, entity: convert(block.entity) };
        }) },
      };
    } else artifacts[nodeId] = saved;
  }
  return { ...run, artifacts };
}

export function isWorkflowRunStore(store: string) {
  return workflowStores.some(name => name === store);
}

export function decodePersistenceRow(store: string, value: unknown) {
  if (isWorkflowRunStore(store)) {
    const row = value as Omit<StoredWorkflowRun | StoredWorkflowReceipt, "run"> & { run: RunWithEntities<number[]> };
    return { ...row, run: mapCandidateEntities(row.run, (bytes) => Uint8Array.from(bytes)) };
  }
  return value;
}

export function prepareSideRows(writes: readonly ProjectSideWrite[] = []) {
  function prepare({ store, id, value }: ProjectSideWrite) {
    const row = indexWorkflowRow(store, decodePersistenceRow(store, value));
    if (store !== "workflowRuns") return (work: IdBWork) => work.transaction.objectStore(store).add(row);
    const retained = workflowViewKeys(value, id);
    return (work: IdBWork) => {
      deleteProjectIdbRows(work, "workflowViews", id, retained);
      work.transaction.objectStore(store).put(row);
    };
  }
  try {
    const actions = writes.map(prepare);
    return (work: IdBWork) => actions.forEach(apply => apply(work));
  } catch (error) {
    // A replay or stale CAS takes precedence over side-row validation.
    return () => { throw error; };
  }
}
