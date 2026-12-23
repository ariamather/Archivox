import type { ScenePart } from "../../core/src/index.ts";
import type { HistoryPoint } from "../../core/src/historyReplay.ts";
import type { HistoryStep, WorkflowStateRef } from "../../core/src/historySteps.ts";
import type { ScenePageRoot } from "../../core/src/scenePageRoot.ts";
import type { PortableProject } from "./index.ts";
import type { PageResidentOptions } from "./pageCodec.ts";
import { V6_HISTORY_CHECKPOINT, V6_HISTORY_STEP, type V6HistoryReadOptions } from "./v6History.ts";
import type { V6ProjectManifest } from "./v6Manifest.ts";
import { derivePortableHistory } from "./v6PortableHistory.ts";
import type { V6ProjectHistoryOptions, VerifiedV6ProjectHistory } from "./v6ProjectHistory.ts";
import type { Hash, RecordRef } from "./v6Records.ts";
import { V6_SIDE_DATA_TYPE, writeV6SideRefsSync } from "./v6SideRecords.ts";
import { writeWorkflowIndexSync } from "./v6Workflow.ts";

type Size = PortableProject["size"];
type FullManifest = Extract<V6ProjectManifest, { mode: "full" }>;

export type MemoryIntern = (type: number, raw: Uint8Array) => RecordRef;
export type MemoryRead = (ref: RecordRef) => Uint8Array;
export type MemoryLookup = (hash: Hash) => { header: RecordRef; raw: Uint8Array };

export interface MemoryHistoryKernels {
  writeV6ProjectRootSync(root: ScenePageRoot, intern: MemoryIntern, options?: V6HistoryReadOptions): RecordRef;
  writeV6ProjectNamedPartsSync(parts: Iterable<ScenePart>,
    size: Size, intern: MemoryIntern, options?: V6ProjectHistoryOptions): RecordRef;
  writeV6HistoryStepSync(step: HistoryStep, intern: MemoryIntern, writeWorkflow: (state: WorkflowStateRef) => Hash,
    options?: PageResidentOptions): RecordRef;
  writeV6HistoryCheckpointSync(point: HistoryPoint, root: RecordRef, intern: MemoryIntern, writeWorkflow: (state: WorkflowStateRef) => Hash): RecordRef;
  verifyV6ProjectHistorySync(manifest: V6ProjectManifest, read: MemoryRead, lookup: MemoryLookup,
    options: V6ProjectHistoryOptions & {
      visitBase?(point: HistoryPoint): void;
      visitStep?(step: HistoryStep): void;
    }): VerifiedV6ProjectHistory & { readonly derivedBlockRevision: number };
}

/** Stage a v1 snapshot as authentic v6 points, steps and side records. */
export function writeMemoryHistory(project: PortableProject, intern: MemoryIntern, keys: MemoryHistoryKernels, maximum: number) {
  const { base, baseTitle, entries } = derivePortableHistory(project);
  const options = { maxExpandedBytes: maximum, maxResidentBytes: maximum, maxHistoryWorkingBytes: maximum, maxStateBytes: maximum };
  const workflowRefs = new Map<Hash, RecordRef>();
  const workflowCache = new WeakMap<WorkflowStateRef, RecordRef>();
  const checkpoints: RecordRef[] = [];
  const steps: RecordRef[] = [];
  const baseRoot = keys.writeV6ProjectRootSync(base.root, intern, options);
  const baseParts = writeParts(base);
  const baseWorkflowIndex = project.snapshot.baseWorkflow === undefined ? undefined : workflowIndex(base.metadata.workflow);
  const { cursor, revision } = project.snapshot;

  let next = entries.next();
  while (!next.done) {
    const { step, point, checkpointDue } = next.value;
    steps.push(keys.writeV6HistoryStepSync(step, intern, historicWorkflowHash, options));
    if (checkpointDue) {
      const root = keys.writeV6ProjectRootSync(point.root, intern, options);
      checkpoints.push(keys.writeV6HistoryCheckpointSync(point, root, intern, historicWorkflowHash));
    }
    next = entries.next();
  }

  const { current, latest, blockRevision } = next.value;
  const currentRoot = current.root === base.root ? baseRoot : keys.writeV6ProjectRootSync(current.root, intern, options);
  const parts = current.metadata.parts === base.metadata.parts ? baseParts : writeParts(current);
  const effectiveWorkflow = current.metadata.workflow === base.metadata.workflow ? baseWorkflowIndex : workflowIndex(current.metadata.workflow);
  const segments = steps.length ? writeRefs(steps, V6_HISTORY_STEP) : undefined;
  const checkpointRefs = checkpoints.length ? writeRefs(checkpoints, V6_HISTORY_CHECKPOINT) : undefined;
  const historicRefs = workflowRefs.size ? writeRefs(workflowRefs.values(), V6_SIDE_DATA_TYPE) : undefined;

  return {
    baseId: base.id, baseTitle, baseRoot, currentRoot, cursor, revision, blockRevision, latestVersion: latest.version,
    redo: latest.version - cursor, headEditId: cursor ? current.id : null, latestEditId: latest.version ? latest.id : null,
    ...(baseParts && { baseParts }), ...(parts && { parts }), ...(baseWorkflowIndex && { baseWorkflowIndex }),
    ...(effectiveWorkflow && { workflowIndex: effectiveWorkflow }), ...(segments && { segments }),
    ...(checkpointRefs && { checkpoints: checkpointRefs }), ...(historicRefs && { workflowRefs: historicRefs }),
  } satisfies Omit<FullManifest, "format" | "version" | "mode" | "sourceProjectId" | "sourceRevision" | "title" | "size" | "origin" | "expandable">;

  function writeParts(point: HistoryPoint) {
    return point.metadata.parts.size ? keys.writeV6ProjectNamedPartsSync(point.metadata.parts.values(), project.size, intern, options) : undefined;
  }

  function workflowIndex(state: WorkflowStateRef) {
    const prior = workflowCache.get(state);
    if (prior) return prior;
    const ref = writeWorkflowIndexSync(state, intern);
    workflowCache.set(state, ref);
    return ref;
  }

  function historicWorkflowHash(state: WorkflowStateRef) {
    const ref = workflowIndex(state);
    workflowRefs.set(ref.hash, ref);
    return ref.hash;
  }

  function writeRefs(refs: Iterable<RecordRef>, expectedType: number) {
    return writeV6SideRefsSync(refs, intern, { expectedType, maxExpandedBytes: BigInt(maximum) });
  }
}
