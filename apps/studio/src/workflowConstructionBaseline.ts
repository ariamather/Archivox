import { workflowArtifactWith } from "../../../packages/core/src/workflowRunArtifacts.ts";
import type { PartOwnershipRecord, WorkflowCandidate, WorkflowNodeId, WorkflowRun, WorkflowSceneState } from "../../../packages/core/src/workflow.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { compareBuildPositions } from "@voxel/workflow-kernel/buildInspection";
import { workflowIsInterior, workflowRunConfig } from "./workflowRunGraph.ts";

/** Retain each omitted component's geometry even when it is buried under another part. */
function partLayers(ownership: readonly PartOwnershipRecord[], ids: ReadonlySet<string>) {
  const runs = ownership.flatMap(({ partId, spans }) => spans.flatMap(({ start: { x, y, z }, length, state, priority, under, entityHash }) => {
    const layers = under.filter(layer => layer.partId && ids.has(layer.partId));
    const visible = ids.has(partId);
    if (visible) layers.push({ partId, state, priority });
    return layers.length ? [{ x, y, z, end: x + length, layers, entityHash: visible ? entityHash : undefined }] : [];
  }));
  runs.sort(compareBuildPositions);
  const merged: typeof runs = [];
  for (const span of runs) {
    const last = merged.at(-1);
    if (last && last.y === span.y && last.z === span.z && last.end === span.x &&
        last.entityHash === span.entityHash && sameWorkflowValue(last.layers, span.layers)) last.end = span.end;
    else merged.push(span);
  }
  return merged;
}

function hasCommittedParts(prior: readonly PartOwnershipRecord[], live: readonly PartOwnershipRecord[], ids: ReadonlySet<string>) {
  const committed = new Map(live.map(part => [part.partId, part]));
  const retained = prior.filter(part => ids.has(part.partId));
  // Approval updates the history marker. The guide and program identify the part across that write.
  return retained.length === ids.size && retained.every(({ partId, guideId, inputHash }) => {
    const part = committed.get(partId);
    return part?.guideId === guideId && part.inputHash === inputHash;
  }) && sameWorkflowValue(partLayers(prior, ids), partLayers(live, ids));
}

function committedBaselineAvailable(prior: WorkflowCandidate, ownership: PartOwnershipRecord[], partIds: string[]) {
  const selected = new Set(partIds);
  const omitted = prior.affectedPartIds.filter(id => !selected.has(id));
  if (omitted.length) return hasCommittedParts(prior.ownership, ownership, new Set(omitted));
  // A draft of an earlier scoped repair may name only the parts being repaired again.
  const committedGuides = new Map(ownership.map(({ partId, guideId }) => [partId, guideId]));
  return prior.affectedPartIds.length > 0 && partIds.every(id => {
    const guide = committedGuides.get(id);
    return guide !== undefined && prior.ownership.some(part => part.partId === id && part.guideId === guide);
  });
}

export function workflowConstructionBaseline(run: WorkflowRun, nodeId: WorkflowNodeId, scene: WorkflowSceneState,
  { marker = run.baseMarker, generation, catalogHash }: { marker?: string; generation?: number; catalogHash?: string } = {},
  partIds = run.nodes[nodeId]?.stalePartIds): { draft?: WorkflowCandidate; ownership: PartOwnershipRecord[]; repairError?: string } {
  const ownership = scene.ownership;
  if (!partIds?.length) return { ownership };
  const prior = workflowArtifactWith(run, nodeId, "candidate")?.candidate;
  const bound = prior?.projectId === run.projectId && prior.nodeId === nodeId;
  if (bound && prior.baseMarker === marker && (generation === undefined || prior.baseGeneration === generation)) {
    if (catalogHash !== undefined && prior.catalogHash !== catalogHash && workflowRunConfig(run, nodeId, "build")?.materials === "catalog") {
      return { ownership, repairError: `The draft material catalog has changed. Rebuild all parts in ${nodeId}.` };
    }
    return { draft: prior, ownership: prior.ownership };
  }
  return { ownership, get repairError() {
    const expired = "The targeted repair candidate has expired.";
    if (run.preset === "replication" && !workflowIsInterior(run, nodeId)) return expired;
    if (!bound || !committedBaselineAvailable(prior, ownership, partIds)) {
      return `${expired} Rerun ${nodeId} without partIds and rebuild all parts.`;
    }
  } };
}
