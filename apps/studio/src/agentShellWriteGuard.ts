import type { SceneHistory, ScenePatch } from "../../../packages/core/src/index.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { libraryStorage } from "./libraryStorage.ts";
import type { ActiveWorkflowGuard } from "./projectPersistenceProtocol.ts";
import { workflowIsInterior } from "./workflowRunGraph.ts";
import { interiorExecutionScene } from "./workflowExecutionInterior.ts";

/** A shell-diff approval is consumed only by the workflow commit. Generic agent transactions guard their own writes. */
export async function agentShellWriteGuard(projectId: string, patch: ScenePatch | undefined,
  readHistory: () => SceneHistory | Promise<SceneHistory>): Promise<ActiveWorkflowGuard | null | undefined> {
  // Project CAS already binds empty cells to the observed scene. A workflow-only edit cannot occupy them.
  if (!patch || !patch.workflow && !patch.cells.some(cell => cell.before)) return;
  const row = await libraryStorage().get("workflowRuns", projectId);
  if (!row || row.archived) return null;
  const { run } = row;
  const expected = { runId: run.runId, runVersion: run.runVersion };
  if (!run.shellSource || !run.currentInstance) return expected;
  if (!protectsFitout(run)) return expected;

  const history = await readHistory();
  const scene = interiorExecutionScene(run, history.workflowState());
  if (run.shellSource === "shell_lock" && !scene.shellLock) return expected;
  if (patch.workflow && !sameWorkflowValue(patch.workflow.before.shellLock, patch.workflow.after.shellLock)) {
    throw new Error("An active workflow protects the shell lock. Use workflow rollback to change it.");
  }
  const { protectedShellAt } = await import("@voxel/workflow-kernel/workflowCandidateBatch");
  const protectedAt = protectedShellAt(run.shellSource, scene);
  for (const { before, position } of patch.cells) {
    if (!before) continue;
    const block = history.blockAt(position);
    if (block && protectedAt(block)) {
      throw new Error(`The active workflow protects shell cell (${position.x},${position.y},${position.z}). Submit a candidate through the interior build for shell review.`);
    }
  }
  return expected;
}

function protectsFitout(run: import("../../../packages/core/src/workflow.ts").WorkflowRun) {
  return Object.values(run.nodes).some(node => node.enabled && workflowIsInterior(run, node.nodeId));
}
