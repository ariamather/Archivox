import type { ScenePatch } from "../../../packages/core/src/index.ts";
import type { PendingSceneChange } from "../../../packages/core/src/sceneOverlay.ts";
import type { InspectionSettings } from "../../../packages/project-file/src/inspection.ts";
import type { ProjectHead } from "./projectStore/records.ts";

export type ProjectDraftChange =
  | (Extract<PendingSceneChange, { kind: "append" }> & Readonly<{ branchId?: string; growth?: ProjectHead["summary"]["size"] }>)
  | (Extract<PendingSceneChange, { kind: "move" }> & Readonly<{ moveTitle: string }>);

export type ProjectQueueDraft = Readonly<{
  opId: string;
  change?: ProjectDraftChange;
  title?: string;
  inspection?: InspectionSettings;
}>;

export function draftPatch(change: ProjectDraftChange | undefined): ScenePatch | undefined {
  return change?.kind === "append" ? change.draft.patch : change?.patch;
}

export function draftTitle(head: ProjectHead, steps: readonly ProjectQueueDraft[]) {
  for (let i = steps.length - 1; i >= 0; i--) {
    const title = steps[i].title;
    if (title !== undefined) return title;
  }
  return head.summary.title;
}

export function afterStage<T, R>(result: T | Promise<T>, consume: (value: T) => R): R | Promise<Awaited<R>> {
  if (result instanceof Promise) return result.then(consume) as Promise<Awaited<R>>;
  return consume(result);
}
