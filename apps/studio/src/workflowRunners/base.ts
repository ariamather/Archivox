import type { WorkflowNodeId } from "../../../../packages/core/src/workflow.ts";
import { importedShellBounds } from "../workflowExecutionInterior.ts";
import { isOccupiedShellBlock } from "../workflowBuildScope.ts";
import { fields } from "../workflowArtifacts.ts";
import { workflowDigest } from "../workflowRunState.ts";
import type { WorkflowRunner } from "./types.ts";

export const baseRunner: WorkflowRunner<"base", WorkflowNodeId> = {
  prepare({ context, history, input, node }, { source }) {
    fields(input, []);
    if (!importedShellBounds(history)) throw new Error("Import a nonempty shell before capturing its baseline.");
    return async ({ run }) => {
      const blocks = history.blocks().filter(isOccupiedShellBlock);
      const entities = blocks.flatMap(({ x, y, z, entity }) => entity ? [[x, y, z, entity]] : []);
      const [blockDigest, entityDigest] = await Promise.all([
        workflowDigest(blocks.map(({ x, y, z, state }) => [x, y, z, state])),
        workflowDigest(entities),
      ]);
      return { artifact: { nodeId: node, base: { source, projectId: context.projectId,
        baseMarker: run.baseMarker, baseGeneration: context.revision, blockCount: blocks.length,
        entityCount: entities.length, blockDigest, entityDigest } } };
    };
  },
};
