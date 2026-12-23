import { freezeHistoryValue } from "../../../packages/core/src/historySteps.ts";
import { sameSceneHead } from "../../../packages/core/src/renderProtocol.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { readInspection } from "../../../packages/project-file/src/inspection.ts";
import { checkRecordRawLength } from "../../../packages/project-file/src/v6Records.ts";
import { checkJavaCompound } from "../../../packages/schematic/src/nbt-limits.ts";
import { stageProjectAttachmentChanges } from "./projectStore/assets.ts";
import type { StudioProjectEdit } from "./projectStore/prepareEdit.ts";
import type { ProjectSave } from "./projectStore/edits.ts";
import { checkDraftText } from "./projectPersistenceProtocol.ts";
import { planGrowth } from "../../../packages/agent-tools/src/planGrowth.ts";
import { projectContainsBox } from "./projectSize.ts";
import type { ProjectHead } from "./projectStore/records.ts";
import { projectConflict, sameProjectScene } from "./projectWriteSet.ts";
import { draftPatch } from "./projectPersistenceDraft.ts";

/** Own only the mutable metadata. S1 captures already own their immutable points and edits. */
export function captureSave(input: ProjectSave): ProjectSave {
  const summary = input.summary &&
    Object.fromEntries(Object.entries(input.summary).filter(([, value]) => value !== undefined));
  return Object.freeze({ ...input, head: freezeHistoryValue(structuredClone(input.head)),
    summary: freezeHistoryValue(structuredClone(summary)), inspection: freezeHistoryValue(structuredClone(input.inspection)) });
}

/** The durable planner independently validates records, space, run locks and authorization. */
export function admitSceneSave({ head, change, inspection, summary }: Pick<ProjectSave, "head" | "change" | "inspection" | "summary">) {
  if (head.summary.archived) throw new Error("请恢复这个工程后再改动。");
  const patch = draftPatch(change);
  const title = change?.kind === "move" ? change.moveTitle :
    (change?.draft.step.metadata.entry?.title?.after ?? summary?.title);
  checkDraftText(title ?? head.summary.title, patch, inspection ?? undefined);
  if (title !== undefined && (!title.trim() || title.length > 1024 || title.includes("\0"))) {
    throw new TypeError("Invalid project title.");
  }
  if (inspection != null) readInspection(inspection);
  if (change?.kind === "move" && (inspection !== undefined || Object.keys(summary ?? {}).length)) {
    throw new Error("A cursor move cannot change project metadata.");
  }
  if (change?.kind !== "append") return change;
  const { step } = change.draft;
  function* writes() {
    for (const { after } of step.blocks()) {
      if (!after) continue;
      if (after.entity !== undefined) {
        checkRecordRawLength(5, after.entity.length);
        checkJavaCompound(Uint8Array.from(after.entity));
      }
      yield after;
    }
  }
  const result = planGrowth(head.summary.size, head.summary.expandable === true, writes());
  if (!result.ok) throw new RangeError("Changed project data is outside the project size.");
  for (const { after } of step.metadata.parts) {
    if (after && !projectContainsBox(result.plan.size, after)) {
      throw new RangeError("部件包含越界空气，请先调整工程尺寸或缩小选区。");
    }
  }
  const growth = result.plan.axes.length ? Object.freeze(result.plan.size) : undefined;
  return Object.freeze({ ...change, growth });
}

export function saveOperation(input: ProjectSave, updated: number): StudioProjectEdit {
  const { head, change, inspection, summary } = input;
  const patch = draftPatch(change);
  if (patch && !sameSceneHead(head, patch.from)) throw projectConflict(head);
  if (change?.kind === "move") return { kind: "move", cursor: change.patch.to.cursor, updated, patch: change.patch };
  const fields = {
    updated, summary, size: { kind: "keep" as const },
    ...(inspection !== undefined && { stageAttachments: (session, signal) =>
      stageProjectAttachmentChanges(session, { inspection }, { signal }) }),
  } satisfies Omit<Extract<StudioProjectEdit, { kind: "update" }>, "kind">;
  if (!change) return { kind: "update", ...fields };
  const { draft, branchId, growth } = change;
  if ((draft.patch.from.cursor < draft.patch.from.latestVersion) !== (branchId !== undefined)) {
    throw new Error("The draft does not reserve the correct backup branch.");
  }
  return { kind: "append", ...fields, draft, branchId,
    size: growth ? { kind: "grow", before: head.summary.size, after: growth } : fields.size };
}

export function canRebaseSave(input: Pick<ProjectSave, "head" | "change" | "summary">, winner: ProjectHead): boolean {
  const { head, change, summary } = input;
  // A move was authenticated at one specific generation and must be prepared again by its navigation route.
  if (change?.kind === "move" || winner.generation <= head.generation || winner.summary.archived ||
      !sameProjectScene(head, winner)) return false;
  const fields: (keyof ProjectHead["summary"])[] = ["title", "size", "expandable", "archived", "sourceFormat", "workflowMode",
    ...Object.keys(summary ?? {}) as (keyof ProjectHead["summary"])[]];
  return fields.every(key => sameWorkflowValue(head.summary[key], winner.summary[key]));
}
