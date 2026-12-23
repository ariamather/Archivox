import type { Size } from "./scene.ts";
import type { AgentProgramRecord } from "./agentProgramsStorage.ts";
import type { StoredSourceFormat, PortableProject } from "../../../packages/project-file/src/index.ts";
import type { InspectionSettings } from "../../../packages/project-file/src/inspection.ts";
import type { ProjectWorkflowMode } from "../../../packages/project-file/src/referenceAssets.ts";
import type { ProjectLiveOpen } from "./projectStore/operations.ts";
import { type ProjectLiveScope, checkProjectLiveScope } from "./projectStore/scope.ts";
import { getProjectStorageOperations } from "./projectStore/binding.ts";
import { requireGeneration, ProjectConflictError } from "./projectWriteSet.ts";
import {
  type ProjectHead, readProjectRecordCompatibilitySnapshot, sameProjectExpected, projectHeadToken,
} from "./projectStore/records.ts";
import { type ProjectLiveReader, openProjectStorageReader, readProjectHead } from "./projectStore/session.ts";
import {
  readProjectSource, readProjectInspection, readProjectAssetProgramState, readProjectOriginalBytes,
  readProjectAssets, type SaveAsset, prepareProjectAssetSave, ProjectAssetConflictError, type CopyAsset,
  prepareProjectAssetCopy,
} from "./projectStore/assets.ts";
import { hydrateProjectRecordScene } from "./historyMove.ts";
import { readPortableStorageProject } from "./projectStore/projectExport.ts";
import {
  type ProjectStorageWriteScope, requireStorageWriteHead, submitStorageWrite,
} from "./projectStore/writeRecovery.ts";

export interface ProjectRecord {
  id: string;
  title: string;
  size: Size;
  snapshot: unknown;
  blockRevision?: number;
  expandable?: boolean;
  programState?: AgentProgramRecord[];
  source?: Uint8Array;
  sourceFormat?: StoredSourceFormat;
  inspection?: InspectionSettings;
  generation: number;
  updated: number;
  origin?: { projectId: string; revision: number };
  archived?: boolean;
  workflowMode?: ProjectWorkflowMode;
}

export type ProjectSummary = Omit<ProjectRecord, "source" | "snapshot" | "programState">;

type ReadOnlyProject = Extract<ProjectLiveOpen, { status: "readOnly" }>;

export class ProjectStorageReadOnlyError extends Error {
  readonly code = "project_read_only";

  readonly entry: ReadOnlyProject;
  constructor(entry: ReadOnlyProject) {
    super("此工程只能以只读方式恢复。");
    this.entry = entry;
  }
}

export async function listProjectStorage(scope: ProjectLiveScope) {
  return (await getProjectStorageOperations()).listProjects(scope);
}

export async function listProjects(scope: ProjectLiveScope): Promise<ProjectSummary[]> {
  return (await listProjectStorage(scope)).projects.map(({ summary }) => summary);
}

export async function openProjectStorageEntry(id: string, scope: ProjectLiveScope) {
  return (await getProjectStorageOperations()).openProject(id, scope);
}

async function openRequiredHead(id: string, scope: ProjectLiveScope, expectedGeneration?: number) {
  const opened = await openProjectStorageEntry(id, scope);
  if (opened.status === "readOnly") throw new ProjectStorageReadOnlyError(opened);
  return requireGeneration(opened.status === "ready" ? opened.head : undefined, expectedGeneration);
}

async function readPinned<T>(head: ProjectHead, scope: ProjectLiveScope, read: (reader: ProjectLiveReader) => Promise<T>) {
  const reader = await openProjectStorageReader(head, scope);
  try {
    const value = await read(reader);
    checkProjectLiveScope(scope);
    return value;
  } finally {
    await reader.release();
  }
}

async function readRecordAttachments(reader: ProjectLiveReader, signal: AbortSignal): Promise<Omit<ProjectRecord, "snapshot">> {
  const { head } = reader;
  const [source, inspection, programState] = await Promise.all([
    readProjectSource(reader, signal), readProjectInspection(reader, signal), readProjectAssetProgramState(reader, signal),
  ]);
  return { ...head.summary, id: head.id, generation: head.generation, blockRevision: head.blockRevision,
    source: source.source, inspection, programState };
}

/** Explicit compatibility read for a caller that needs the bounded snapshot DTO. */
export async function loadProject(id: string, scope: ProjectLiveScope): Promise<ProjectRecord> {
  const head = await openRequiredHead(id, scope);
  return readPinned(head, scope, async reader => {
    const snapshot = await readProjectRecordCompatibilitySnapshot(reader, scope.signal);
    return { ...await readRecordAttachments(reader, scope.signal), snapshot };
  });
}

/** Open only the selected cold history point and its current attachment roles. */
export async function loadProjectScene(id: string, scope: ProjectLiveScope) {
  const opened = await openProjectStorageEntry(id, scope);
  if (opened.status === "readOnly") throw new ProjectStorageReadOnlyError(opened);
  if (opened.status === "missing") throw new ProjectConflictError(null);
  const { head } = opened;
  return readPinned(head, scope, async reader => {
    const [{ history, worldOrigin }, record] = await Promise.all([
      hydrateProjectRecordScene(reader, scope.signal), readRecordAttachments(reader, scope.signal),
    ]);
    const current = await readProjectHead(id, scope);
    if (!current || !sameProjectExpected(projectHeadToken(current), projectHeadToken(head)) || current.refsDigest !== head.refsDigest) {
      throw new ProjectConflictError(current ? projectHeadToken(current) : null);
    }
    return { head, history, record: { ...record, worldOrigin } };
  });
}

/** Recover original blueprint bytes without hydrating editable history. */
export async function loadProjectSource(id: string, scope: ProjectLiveScope): Promise<Pick<ProjectRecord, "title" | "source" | "sourceFormat">> {
  const opened = await openProjectStorageEntry(id, scope);
  if (opened.status === "missing") throw new Error("此工程已无法打开。");
  if (opened.status === "ready") {
    return readPinned(opened.head, scope, reader => readProjectSource(reader, scope.signal));
  }
  const original = await opened.readSource();
  if (!original) throw new ProjectStorageReadOnlyError(opened);
  const { title, sourceFormat, source } = original;
  return { title, sourceFormat, source: source ? await readProjectOriginalBytes(source, scope) : undefined };
}

export function readProjectProgramState(head: ProjectHead, scope: ProjectLiveScope) {
  return readPinned(head, scope, reader => readProjectAssetProgramState(reader, scope.signal));
}

export async function listAssets(id: string, scope: ProjectLiveScope) {
  const opened = await openProjectStorageEntry(id, scope);
  if (opened.status !== "ready") return [];
  return readPinned(opened.head, scope, reader => readProjectAssets(reader, scope.signal));
}

export async function loadProjectBundle(id: string, expectedGeneration: number | undefined, scope: ProjectLiveScope): Promise<PortableProject> {
  const head = await openRequiredHead(id, scope, expectedGeneration);
  return readPortableStorageProject(await openProjectStorageReader(head, scope), scope);
}

export async function saveAsset(input: SaveAsset, scope: ProjectStorageWriteScope) {
  const ops = await getProjectStorageOperations();
  const head = requireGeneration(await ops.readHead(input.projectId, scope), input.expectedGeneration);
  requireStorageWriteHead(head, scope);
  try {
    const prepared = await ops.prepareAsset(head, scope, (session, binding) => prepareProjectAssetSave(session, input, binding));
    const receipt = await submitStorageWrite(ops, prepared, scope);
    return { asset: prepared.asset, generation: receipt.after!.generation };
  } catch (error) {
    if (error instanceof ProjectAssetConflictError) throw new ProjectConflictError(error.current);
    throw error;
  }
}

export async function copyAssetVersion(input: CopyAsset, scope: ProjectStorageWriteScope) {
  const ops = await getProjectStorageOperations();
  const head = requireGeneration(await ops.readHead(input.targetProjectId, scope), input.expectedGeneration);
  requireStorageWriteHead(head, scope);
  const selected = input.sourceProjectId === head.id ? null : await ops.openProject(input.sourceProjectId, scope);
  if (selected && selected.status !== "ready") throw new Error("无法找到要复制的素材版本。");
  const source = selected ? await openProjectStorageReader(selected.head, scope) : undefined;
  try {
    const prepared = await ops.prepareAsset(head, scope, (session, binding) => prepareProjectAssetCopy(session, input, binding, source));
    const receipt = await submitStorageWrite(ops, prepared, scope);
    return { asset: prepared.asset, generation: receipt.after!.generation };
  } catch (error) {
    if (error instanceof ProjectAssetConflictError) throw new ProjectConflictError(error.current);
    throw error;
  } finally {
    await source?.release();
  }
}

/** The authorized UI or Agent route supplies its compact action and exact head binding. */
export async function setProjectArchived(id: string, expectedGeneration: number, archived: boolean, scope: ProjectStorageWriteScope) {
  const ops = await getProjectStorageOperations();
  const head = requireGeneration(await ops.readHead(id, scope), expectedGeneration);
  requireStorageWriteHead(head, scope);
  const { libraryAction } = scope.facts;
  if (libraryAction?.kind !== "setArchived" || libraryAction.archived !== archived) {
    throw new TypeError("Project archive requires matching library authorization.");
  }
  const operation = Boolean(head.summary.archived) === archived ? { kind: "none" as const } :
    { kind: "update" as const, updated: Date.now(), size: { kind: "keep" as const }, summary: { archived } };
  const prepared = await ops.prepareEdit(head, operation, scope);
  return (await submitStorageWrite(ops, prepared, scope)).after!.generation;
}

export async function removeProject(id: string, expectedGeneration: number, scope: ProjectStorageWriteScope): Promise<void> {
  const ops = await getProjectStorageOperations();
  const head = requireGeneration(await ops.readHead(id, scope), expectedGeneration);
  requireStorageWriteHead(head, scope);
  await submitStorageWrite(ops, await ops.prepareEdit(head, { kind: "delete" }, scope), scope);
}
