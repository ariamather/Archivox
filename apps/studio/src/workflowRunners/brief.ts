import type { SemanticPlan, WorkflowNodeId } from "../../../../packages/core/src/workflow.ts";
import { fields, readSemanticPlan } from "../workflowArtifacts.ts";
import { workflowStyleContext } from "../workflowRunGraph.ts";
import { starterSemanticPlan } from "../workflowStarter.ts";
import type { WorkflowRunner } from "./types.ts";

export const briefRunner: WorkflowRunner<"brief", WorkflowNodeId> = {
  prepare({ input, node }) {
    fields(input, ["plan"]);
    const authored: SemanticPlan | undefined = Object.keys(input).length ? readSemanticPlan(input.plan) : undefined;
    return async ({ run }) => {
      const plan = authored ?? starterSemanticPlan(run.preset === "replication" ? "exterior" : run.preset);
      const styleContext = authored === undefined ? workflowStyleContext(run, node) : undefined;
      return { artifact: { nodeId: node, plan, ...(styleContext && { styleContext }) } };
    };
  },
};
