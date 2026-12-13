import type { WorkflowFront } from "../../../packages/core/src/workflow.ts";
import type { ReferenceFacing } from "../../../packages/project-file/src/referenceAssets.ts";

export const referenceFronts = ["+z", "+x", "-z", "-x"] as const;
const facingTurns = { front: 0, left: 1, back: 2, right: 3 } satisfies Record<ReferenceFacing, number>;

export function workflowReferenceFacing(front: WorkflowFront, facing: ReferenceFacing = "front"): WorkflowFront {
  return referenceFronts[(referenceFronts.indexOf(front) + facingTurns[facing]) % referenceFronts.length];
}
