import type { SceneHistory } from "../../../packages/core/src/index.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { assertGuideBox, withBuildContext, type BuildContext } from "./buildContext.ts";
import type { ProjectSceneBinding } from "./projectWriteSet.ts";

export function freePlotCanvasScope(context: BuildContext) {
  return withBuildContext(context, { writeRange: context.canvasRange ?? context.sharedSelection ?? null,
    writeMask: context.canvasMask });
}

export function assertFreePlotScope(context: BuildContext) {
  try {
    assertGuideBox(context, context.projectBounds);
    assertGuideBox(freePlotCanvasScope(context), context.projectBounds);
  } catch {
    throw new RangeError("范围冲突：当前选区或写入掩码没有覆盖整个 plot。请选择完整地块后重试。");
  }
}

export function freePlotCreationIssue(context: BuildContext & ProjectSceneBinding, history: SceneHistory | undefined = context.projectScene?.history) {
  const occupied = history?.blockCount ?? context.query?.blockCount ?? context.blocks.length;
  if (occupied || (history?.parts() ?? context.parts)?.length) return "自由新建需要没有既有建筑或部件的空地块。";
  const layout = history?.workflowState();
  if (layout && !sameWorkflowValue(layout, { guides: [], ownership: [] })) {
    return "自由新建需要没有既有布局的空地块。";
  }
  try { assertFreePlotScope(context); }
  catch (error) { return (error as RangeError).message; }
}
