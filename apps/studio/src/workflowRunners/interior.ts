import { interiorMatchesShell } from "../../../../packages/core/src/workflowPlanning.ts";
import { workflowRootScope, type InteriorLayoutSpec, type WorkflowGuide, type WorkflowBuildNode, type WorkflowLayoutNode, type WorkflowRun, type WorkflowSceneState } from "../../../../packages/core/src/workflow.ts";
import { sameWorkflowValue, workflowScopeMatchesShell } from "../../../../packages/core/src/workflowScene.ts";
import { workflowShellSourceFor } from "../../../../packages/core/src/workflowGraph.ts";
import { workflowRunConfig } from "../workflowRunGraph.ts";

export function assertStrictInteriorScene(run: WorkflowRun, node: WorkflowBuildNode | WorkflowLayoutNode, scene: WorkflowSceneState) {
  if (run.preset !== "replication") return;
  const { shellLock, interior } = scene;
  const gate = workflowShellSourceFor(run.graph, node);
  if (!gate || workflowRunConfig(run, gate, "review")?.lock !== "shell" || run.nodes[gate].status !== "succeeded" ||
      !workflowScopeMatchesShell(scene, workflowRootScope) || !shellLock ||
      !interiorMatchesShell(interior, shellLock.baseMarker, shellLock.partIds)) {
    throw new Error("Strict interior construction and inspection require the approved G2 shell and its aperture permits.");
  }
}

export function inGuideSelection(id: string, guides: ReadonlyMap<string, WorkflowGuide>, selected: ReadonlySet<string>) {
  for (let current: string | undefined = id; current !== undefined; current = guides.get(current)?.parentId) {
    if (selected.has(current)) return true;
  }
  return false;
}

export function verifyInteriorRerunScope(before: WorkflowSceneState, after: WorkflowSceneState, partIds: string[]) {
  const old = before.interior, next = after.interior;
  if (!old || !next) throw new Error("A targeted layout rerun requires the current approved room plan.");
  const guides = new Set(partIds.map(partId => before.ownership.find(part => part.partId === partId)?.guideId ?? partId));
  const registry = new Map([...old.guides, ...next.guides].map(guide => [guide.guideId, guide]));
  const included = (id: string) => inGuideSelection(id, registry, guides);
  function unaffected(plan: InteriorLayoutSpec) {
    return {
      ...plan,
      guides: plan.guides.filter(guide => !included(guide.guideId)),
      clearances: plan.clearances.filter(clearance => !included(clearance.guideId)),
      mechanicalAxes: plan.mechanicalAxes.filter(axis => !included(axis.guideId)),
      portals: plan.portals.filter(portal => !included(portal.from) && !included(portal.to)),
    };
  }
  if (!sameWorkflowValue(unaffected(old), unaffected(next))) {
    throw new Error("A targeted layout rerun may only edit the selected rooms and their connections.");
  }
}
