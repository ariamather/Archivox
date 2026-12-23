import { assessmentSource } from "./workflowAssessmentSource.ts";
import { evaluateInspection, validateWorkflowDelivery } from "../../../packages/core/src/workflow.ts";
import type { BuildContext } from "./buildContext.ts";
import { fields, record, reportMetadata } from "./workflowArtifacts.ts";
import type { WorkflowHost } from "./workflowEndpoint.ts";
import { verifyWorkflowHost } from "./workflowExecutionStorage.ts";
import { inspectWorkflowCandidateInWorker, workflowInspectionResourceFingerprint } from "./workflowInspectionWorker.ts";
import { workflowCatalogFingerprint } from "@voxel/workflow-kernel/workflowPalette";
import { maxSnapshotRows } from "@voxel/workflow-kernel/workflowInspection";
import type { SceneBlock } from "../../../packages/core/src/index.ts";
import { readForTool, sceneToolBudget } from "./sceneToolRead.ts";
import type { WorkflowServiceRoute } from "./projectStore/workflowWrites.ts";

async function inspectionResources(host: WorkflowHost, context: BuildContext) {
  const previews = host.previews?.(), { blockCatalog, templateDataVersion } = context;
  const catalogHash = await workflowCatalogFingerprint(blockCatalog && { ...blockCatalog });
  const resourceFingerprint = await workflowInspectionResourceFingerprint(previews, templateDataVersion, catalogHash);
  return { previews, templateDataVersion, resourceFingerprint };
}

function currentContext(host: WorkflowHost, original: BuildContext, signal?: AbortSignal) {
  try {
    verifyWorkflowHost(host, original, signal);
    return host.read();
  } catch {
    signal?.throwIfAborted();
  }
}

/** A scene query reads the saved cursor directly, including for a project with no workflow run. */
export async function assessWorkflowScene(host: WorkflowHost, context: BuildContext, query: unknown, signal?: AbortSignal,
  route?: WorkflowServiceRoute) {
  const input = record(query, "Scene assessment");
  fields(input, ["entry", "targets"], "assessment");
  const { projectId, revision, contextRevision } = context;
  const stale = { status: "stale", projectId, revision, contextRevision };
  const source = await assessmentSource(host, context, route, signal);
  if (!source) return stale;
  signal = source.signal;
  const { size, marker, query: pinned } = source;
  const delivery = validateWorkflowDelivery({ ...input, kind: "walkable" }, size);
  const snapshot = { source: "scene" as const, projectId, revision, marker };
  const resources = await inspectionResources(host, context);
  const { ownership, macro, interior } = source.state;
  const budget = sceneToolBudget("workflow.get assessment", { maxBlocks: maxSnapshotRows, entities: false, signal });
  let blocks: readonly SceneBlock[];
  const report = await inspectWorkflowCandidateInWorker({ source: "scene", snapshot, delivery, ...resources,
    nodeId: "review.scene", phase: "whole", repair: { build: "build.whole" },
    candidate: { candidateId: marker, projectId, ownership }, size,
    get blocks() { return blocks ??= readForTool(pinned, null, budget); }, macro, interior }, { signal, baseRows: pinned.blockCount });

  signal?.throwIfAborted();
  // Re-read the loaded models even when a resource pack was replaced without a project edit.
  const current = currentContext(host, context, signal);
  if (!current) return stale;
  const { resourceFingerprint } = await inspectionResources(host, current);
  if (!await source.current() || resourceFingerprint !== resources.resourceFingerprint ||
      currentContext(host, context, signal)?.timeline.position !== context.timeline.position) return stale;
  source.beforeDelivery();
  return { status: "ready", snapshot, resourceFingerprint: resources.resourceFingerprint, revision, contextRevision,
    report: reportMetadata(report, evaluateInspection({ ...report, delivery }, undefined, "scene")) };
}
