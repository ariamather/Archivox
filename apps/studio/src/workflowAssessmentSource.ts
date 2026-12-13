import type { SceneBlock, SceneHistory } from "../../../packages/core/src/index.ts";
import type { BuildContext } from "./buildContext.ts";
import { libraryStorage } from "./libraryStorage.ts";
import { confirmedProjectHistory, ProjectConflictError } from "./projectWriteSet.ts";
import type { WorkflowHost } from "./workflowEndpoint.ts";
import { workflowMarker } from "./workflowExecutionStorage.ts";
import { materializeScene } from "./projectSceneProjection.ts";

function assessmentBlocks(read: () => SceneBlock[]) {
  let rows: SceneBlock[];
  return () => rows ??= read();
}

export async function assessmentSource(host: WorkflowHost, context: BuildContext) {
  const pin = host.pin;
  if (pin) {
    const { snapshot } = pin;
    const { query } = snapshot.pageScene;
    const blocks = assessmentBlocks(() => materializeScene(query, true));
    return { size: snapshot.size, marker: snapshot.marker, state: snapshot.workflowState, blocks, baseRows: query.blockCount,
      current: async () => { pin.verify(); return true; } };
  }
  const storage = libraryStorage();
  const row = await storage.projectHead(context.projectId);
  if (row?.generation !== context.revision || row.summary.archived) return;
  let history: SceneHistory;
  try { history = await confirmedProjectHistory(row); }
  catch (error) { if (error instanceof ProjectConflictError) return; throw error; }
  if (history.version !== context.timeline.position) return;
  return { size: row.summary.size, marker: workflowMarker(history), state: history.workflowState(), blocks: assessmentBlocks(() => history.blocks()),
    current: async () => (await storage.projectHead(context.projectId))?.generation === context.revision };
}
