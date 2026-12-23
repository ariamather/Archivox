import { planGrowth, type GrowthDecision } from "../../../packages/agent-tools/src/planGrowth.ts";
import type { SceneBlock, WorkflowSceneState } from "../../../packages/core/src/index.ts";
import type { ProjectSummaryFields } from "./projectPersistenceProtocol.ts";
import { validateProjectResizeEligibility, validateProjectResizeScope, type ProjectResizeScope } from "./projectResize.ts";

/** Composes the resize guards for growth after the caller has authorized each net write. */
export function planProjectGrowth({ summary, scene, activeRun, scope, netWrites }: {
  summary: ProjectSummaryFields;
  scene: WorkflowSceneState;
  activeRun: boolean;
  scope: ProjectResizeScope;
  netWrites: Iterable<SceneBlock>;
}): GrowthDecision {
  const decision = planGrowth(summary.size, summary.expandable === true, netWrites);
  if (decision.ok && decision.plan.axes.length) {
    validateProjectResizeEligibility(summary, scene, activeRun);
    validateProjectResizeScope(decision.plan.size, scope);
  }
  return decision;
}
