import type { WorkflowRun } from "../../../packages/core/src/workflow.ts";
import type { NodeInstance } from "../../../packages/core/src/workflowModules/types.ts";

export function referenceStage(run: WorkflowRun) {
  const reference = run.graph.instances.find(instance => instance.typeId === "reference");
  if (!reference) throw new Error("This workflow has no reference stage.");
  return reference.id;
}

/** Resolve the strict exterior gates from frozen module configurations. The policy independently verifies their wiring. */
export function replicationStages(run: WorkflowRun) {
  const stages = run.graph.instances;
  function unique(label: string, matches: (node: NodeInstance) => boolean) {
    const selected = stages.filter(matches);
    if (selected.length !== 1) throw new Error("Strict replication requires one " + label + " stage.");
    return selected[0].id;
  }
  return {
    reference: unique("strict reference", node => node.typeId === "reference" && node.config.mode === "strict"),
    brief: unique("brief", node => node.typeId === "brief"),
    layout: unique("exterior layout", node => node.typeId === "layout" && node.config.scope === "exterior"),
    build: unique("exterior build", node => node.typeId === "build" && node.config.phase === "exterior"),
    review: unique("shell review", node => node.typeId === "review" && node.config.lock === "shell"),
  };
}
