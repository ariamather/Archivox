import { perf } from "../perf.ts";
import type { ProjectSceneProjection } from "../projectSceneProjection.ts";
import type { Project } from "./useProjectSession.ts";

export type EditMeasurement = {
  editId: number; action: string; projectId: string; revision: number; generation: number;
  baseRevision: number; baseGeneration: number;
};
export type OpenMeasurement = { openId: number; source: string };

const edits = perf && new WeakMap<ProjectSceneProjection, EditMeasurement>();
let feedback: EditMeasurement | undefined;
let opening: { open: OpenMeasurement; project: Project } | undefined;
let openId: number | undefined;
let coldReady = false;

function sceneVersion(project: Project) {
  return { projectId: project.id, revision: project.history.revision, generation: project.generation };
}

function sceneSizes(project: Project) {
  // Source view bytes are measured. Block and history entry counts describe the project's scale.
  return { blockCount: project.history.blockCount, historyEntries: project.history.latestVersion, sourceBytes: project.source?.byteLength ?? 0 };
}

export function beginOpen(source: string, projectId?: string): OpenMeasurement | undefined {
  if (!perf) return;
  const open = { openId: perf.nextId(), source };
  perf.mark("openStart", { ...open, projectId });
  return open;
}

export function beginEdit(action: string, project: Project): EditMeasurement | undefined {
  if (!perf) return;
  const { projectId, revision: baseRevision, generation: baseGeneration } = sceneVersion(project);
  const edit = { editId: perf.nextId(), action, projectId, baseRevision, baseGeneration,
    revision: baseRevision + 1, generation: baseGeneration + 1 };
  perf.mark("input", edit);
  perf.checkpoint("input", { ...edit, ...sceneSizes(project) });
  return edit;
}

export function measureEditRejection(project: Project | undefined, action: string, source: string,
  reason: "busy" | "dirty" | "disabled" | "overflow", input?: EditMeasurement) {
  if (!perf) return;
  perf.count("inputRejected");
  perf.count(`inputRejected.${reason}`);
  perf.mark("inputRejected", { ...(project && sceneVersion(project)), editId: input?.editId ?? perf.nextId(), action, reason, source });
}

export function measureOpening(project: Project, open?: OpenMeasurement) {
  if (!perf) return;
  opening = open && { open, project };
  openId = open?.openId;
  feedback = undefined;
}

export function measureFeedback(measurement: EditMeasurement) {
  feedback = measurement;
}

export function bindEditMeasurement(history: ProjectSceneProjection, measurement?: EditMeasurement) {
  if (measurement) edits?.set(history, measurement);
}

export function editMeasurement(history: ProjectSceneProjection) {
  return edits?.get(history);
}

export function projectPerfToken(project: Project) {
  if (!perf) return;
  const edit = edits?.get(project.history);
  return { ...sceneVersion(project), openId, editId: edit?.generation === project.generation ? edit.editId : undefined };
}

export function measureProjectCommit(project: Project, pending: number, idle: boolean) {
  if (!perf) return;
  if (feedback?.projectId === project.id && pending) {
    perf.mark("feedback", { ...feedback, signal: "saving", displayedRevision: project.history.revision,
      displayedGeneration: project.generation });
    feedback = undefined;
  }
  if (idle && opening?.project === project) {
    const detail = { ...opening.open, ...sceneVersion(project) };
    perf.mark("openReady", detail);
    perf.checkpoint("openReady", { ...detail, ...sceneSizes(project) });
    opening = undefined;
    if (!coldReady) {
      coldReady = true;
      perf.mark("coldReady", detail);
      perf.checkpoint("coldReady", { ...detail, ...sceneSizes(project) });
    }
  }
}

type PersistenceIdentity = { projectId: string; opId: string };
export type PersistenceTrace = (phase: string, identity: PersistenceIdentity, start: number, codeUnits?: number, bytes?: number) => void;

export function persistenceDuration(phase: string, { projectId, opId }: PersistenceIdentity, duration: number, codeUnits?: number, bytes?: number) {
  perf?.mark("persistence." + phase, { projectId, opId, duration, codeUnits, bytes });
}

export const tracePersistence: PersistenceTrace = (phase, identity, start, size, bytes) =>
  persistenceDuration(phase, identity, performance.now() - start, size, bytes);
