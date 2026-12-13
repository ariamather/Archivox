import {
  isProjectWorkflowMode, isReferenceIdentifier, referenceAssetMetadata, referenceSha256,
  type ProjectWorkflowMode, type ReferenceAsset, type ReferenceAssetMetadata,
} from "../../../packages/project-file/src/referenceAssets.ts";
import { verifyPublishedRun } from "./workflowReadRows.ts";
import { libraryStorage } from "./libraryStorage.ts";
import { projectCommitDigest, projectHeadToken, toProjectJson,
  type ActiveWorkflowGuard, type ProjectHead } from "./projectPersistenceProtocol.ts";
import { prepareProjectWriteAsync, projectConflict, readProjectPayload, requireProjectCommit, sameProjectScene,
  submitProjectWrite } from "./projectWriteSet.ts";
import { readWorkflowReferenceInput, prepareWorkflowReferenceImage, type WorkflowReferenceInput } from "./workflowReferenceImages.ts";
import { nextWorkflowVersion, workflowDigest } from "./workflowRunState.ts";
import { admitReferenceAppend, referenceBundleAt } from "./projectAttachmentAdmission.ts";
import type { AgentOperationResult } from "./storage.ts";

export type { WorkflowReferenceInput } from "./workflowReferenceImages.ts";
export type { ProjectWorkflowMode, ReferenceAsset, ReferenceAssetMetadata } from "../../../packages/project-file/src/referenceAssets.ts";

export type ProjectWorkflowGuard = { projectId: string; expectedGeneration: number; expectedWorkflow: ActiveWorkflowGuard | null };
export type ReferenceWriteGuard = Omit<ProjectWorkflowGuard, "expectedWorkflow"> & { expectedWorkflow: ActiveWorkflowGuard };
export type ReferenceAttachResult = {
  asset: ReferenceAssetMetadata;
  generation: number;
  runVersion: number;
  replayed: boolean;
};

type State = Awaited<ReturnType<ReturnType<typeof libraryStorage>["workflowProjectState"]>>;
type RunRow = NonNullable<State["run"]> & { execution?: { generation: number } };
const changed = "The project or active workflow changed. Read the current project and workflow before retrying.";

function advanceRun(row: RunRow, head: ProjectHead) {
  const runVersion = nextWorkflowVersion(row.run.runVersion);
  return { ...row, run: { ...row.run, runVersion },
    ...(row.execution?.generation === head.generation && { execution: { ...row.execution, generation: head.generation + 1 } }) };
}

function current(state: State, guard: ProjectWorkflowGuard) {
  const { project, run } = state;
  const active = run && !run.archived ? run.run : undefined;
  const { expectedWorkflow } = guard;
  if (!project || project.id !== guard.projectId || project.generation !== guard.expectedGeneration ||
      project.summary.archived || (expectedWorkflow === null ? active !== undefined :
        !active || active.runId !== expectedWorkflow.runId || active.runVersion !== expectedWorkflow.runVersion)) {
    throw projectConflict(project, changed);
  }
  return project;
}

export function readReferencePayload(head: ProjectHead) {
  return head.referenceAssetsId ? readProjectPayload(head.referenceAssetsId, "referenceAssets", head).then(row => row.value)
    : Promise.resolve<ReferenceAsset[]>([]);
}

/** Loads immutable offline copies and checks the exact active project/run again after reading. */
export async function readWorkflowReferenceAssets(guard: ProjectWorkflowGuard, verifyCurrent?: () => void): Promise<ReferenceAsset[]> {
  guard = structuredClone(guard);
  const storage = libraryStorage();
  const saved = await storage.workflowProjectState(guard.projectId);
  const head = current(saved, guard);
  const assets = await readReferencePayload(head);
  await verifyPublishedRun(head, saved.run?.run.runVersion, () => verifyCurrent?.(), () => projectConflict(head, changed));
  return assets;
}

/** Attaches one copy and advances the active run and project generation in the same transaction. */
export async function attachWorkflowReference(
  guard: ReferenceWriteGuard, nodeId: string, operationId: string, input: WorkflowReferenceInput, verifyCurrent?: () => void,
  agent?: { operation: AgentOperationResult; contextRevision: number },
): Promise<ReferenceAttachResult> {
  guard = structuredClone(guard);
  if (!isReferenceIdentifier(nodeId) || typeof operationId !== "string" || !operationId.trim() ||
      new TextEncoder().encode(operationId).length > 512) throw new Error("Invalid reference attachment operation or node ID.");
  const { bytes, metadata } = readWorkflowReferenceInput(input);
  const { projectId, expectedWorkflow, expectedGeneration } = guard;
  const runVersion = expectedWorkflow.runVersion + 1;
  const digest = await workflowDigest({ nodeId, expectedWorkflow, expectedGeneration, metadata, source: referenceSha256(bytes) });
  const opId = "workflow-reference:" + await projectCommitDigest(operationId);
  const storage = libraryStorage();
  const state = () => storage.workflowProjectState(projectId, undefined, undefined, opId);
  function replay(saved: State): ReferenceAttachResult | undefined {
    const { projectReceipt: receipt } = saved;
    if (!receipt) return;
    if (!receipt.after || receipt.before?.generation !== expectedGeneration) throw projectConflict(saved.project, changed);
    const head = current(saved, { projectId, expectedGeneration: receipt.after.generation, expectedWorkflow: { ...expectedWorkflow, runVersion } });
    if (!sameProjectScene(head, receipt.after)) throw projectConflict(head, changed);
    const result = receipt.result as { digest: string; asset: ReferenceAssetMetadata } | undefined;
    if (result?.digest !== digest) throw new Error("Reference operation ID has already been used with different arguments.");
    verifyCurrent?.();
    return { asset: result.asset, generation: head.generation, runVersion, replayed: true };
  }
  const saved = await state();
  const prior = replay(saved);
  if (prior) return prior;
  const head = current(saved, guard);
  const next = advanceRun(saved.run!, head);
  const [project, asset] = await Promise.all([
    referenceBundleAt(head), prepareWorkflowReferenceImage(bytes, metadata, nodeId, crypto.randomUUID()),
  ]);
  if (!project) return resolveRace();
  const referenceAssets = await admitReferenceAppend(project, asset);
  const referenceAssetsId = crypto.randomUUID();
  const summary = referenceAssetMetadata(asset);
  const write = await prepareProjectWriteAsync({
    projectId, opId, expected: projectHeadToken(head), expectedWorkflow, writeOrigin: "workflow",
    mutation: { kind: "update", updated: Date.now(), refs: { referenceAssetsId } },
    checks: [{ store: "workflowRuns", id: projectId, runVersion: expectedWorkflow.runVersion }],
    payloads: [{ id: referenceAssetsId, kind: "referenceAssets", value: referenceAssets }],
    result: toProjectJson({ digest, asset: summary, ...(agent && { operation: { ...agent.operation, result: {
      asset: summary, revision: expectedGeneration + 1, runVersion, contextRevision: agent.contextRevision,
    } } }) }),
  }, [{ store: "workflowRuns", id: projectId, value: next }]);
  verifyCurrent?.();
  const result = await submitProjectWrite(write, verifyCurrent);
  if (["conflict", "opIdReused"].includes(result.status)) return resolveRace();
  const receipt = requireProjectCommit(result, changed);
  return { asset: summary, generation: receipt.after!.generation, runVersion, replayed: result.status === "replayed" };

  async function resolveRace() {
    const winner = await state();
    const prior = replay(winner);
    if (prior) return prior;
    throw projectConflict(winner.project, changed);
  }
}

/** Human-only entrypoint for switching the durable project mode, including after archiving a run. */
export async function switchProjectWorkflowMode(
  guard: ProjectWorkflowGuard, mode: ProjectWorkflowMode, verifyCurrent?: () => void,
): Promise<ProjectHead> {
  guard = structuredClone(guard);
  if (!isProjectWorkflowMode(mode)) throw new Error("Unknown project workflow mode.");
  const { projectId, expectedWorkflow } = guard;
  const saved = await libraryStorage().workflowProjectState(projectId);
  const head = current(saved, guard);
  const updated = Date.now();
  const runUpdate = expectedWorkflow && head.summary.workflowMode !== mode ? {
    checks: [{ store: "workflowRuns" as const, id: projectId, runVersion: expectedWorkflow.runVersion }],
    writes: [{ store: "workflowRuns" as const, id: projectId, value: advanceRun(saved.run!, head) }],
  } : undefined;
  const write = await prepareProjectWriteAsync({
    projectId, opId: crypto.randomUUID(), expected: projectHeadToken(head), expectedWorkflow, writeOrigin: "user",
    mutation: { kind: "update", updated, summary: { workflowMode: mode } },
    checks: runUpdate?.checks,
  }, runUpdate?.writes);
  verifyCurrent?.();
  const receipt = requireProjectCommit(await submitProjectWrite(write, verifyCurrent), changed);
  return receipt.after!.generation === head.generation ? head :
    { ...head, ...receipt.after, summary: { ...head.summary, workflowMode: mode, updated } };
}
