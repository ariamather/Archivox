import { admitAssetVersion } from "./projectAttachmentAdmission.ts";
import { admissionFor, admitSceneSave, captureSave, submitAdmittedSave } from "./projectSaveAdmission.ts";
import { afterStage } from "./projectPersistenceDraft.ts";
import { initializeOpenedCapacity } from "./project/capacity.ts";
import { agentShellWriteGuard } from "./agentShellWriteGuard.ts";
import { admitImportedProject, admitAgentScene, needsWorkerEncoding, applyPortableProjection, portableBundle,
  attachOpenedScene, rememberOpenPayloadSizes, savedEditIdentity, type ProjectAdmissionOptions } from "./projectPersistenceAdmission.ts";
import { readBlueprint } from "./projectFiles.ts";
import type { InspectionSettings } from "../../../packages/project-file/src/inspection.ts";
import { SceneOverlay, type SceneBlock, type SceneHistorySnapshot, type ScenePatch, SceneHistory } from "../../../packages/core/src/index.ts";
import { type SchematicDocument } from "../../../packages/schematic/src/index.ts";
import type { PortableProject, StoredSourceFormat } from "../../../packages/project-file/src/index.ts";
import { readReferenceAssets, type ProjectWorkflowMode, type ReferenceAsset } from "../../../packages/project-file/src/referenceAssets.ts";
import {
  parseMaterialReplacementRequest, planMaterialReplacement, type MaterialReplacementDiff,
  type MaterialReplacementRequest, type ScopedEditContext,
} from "../../../packages/agent-tools/src/index.ts";
import { parseTemplateEditRequest, planTemplateEdit, type TemplateEditDiff, type TemplateEditRequest } from "../../../packages/agent-tools/src/template-edit.ts";
import { buildProjectBounds, parseBuildEditRequest, planBuildEdit, type BuildEditDiff, type BuildEditRequest } from "../../../packages/agent-tools/src/build-edit.ts";
import { parseBuildOperationsRequest, planBuildOperations, type BuildOperationsRequest, type BuildBlockCatalog } from "../../../packages/agent-tools/src/build-operations.ts";
import { encodeProjectAsset, libraryStorage } from "./libraryStorage.ts";
import { fromBase64, toBase64 } from "./nativeBridge.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import {
  encodeProjectBlock, projectCommitDigest, projectHeadToken, projectRowsFromSnapshot, projectSnapshot,
  projectSummary, replayProjectCreation, replayProjectHistory, type ActiveWorkflowGuard, type ProjectCommitInput, type ProjectCommitReceipt,
  type ProjectCreationKey, type ProjectHead,
  type ProjectPayload, type ProjectRefs, type ProjectSummaryFields,
} from "./projectPersistenceProtocol.ts";
import {
  confirmedProjectHistory, patchMutation, prepareProjectWrite, prepareProjectWriteAsync, projectConflict, projectHeadAfterWrite, readProjectPayload,
  requireGeneration, requireProjectCommit, sameProjectScene, submitProjectWrite,
  type ConfirmedSceneWrite, type PreparedProjectWrite, type ProjectSceneBinding,
} from "./projectWriteSet.ts";
export { confirmProjectPatch, ProjectConflictError, ProjectWriteUnconfirmedError, recoverProjectWrite } from "./projectWriteSet.ts";
export type { ConfirmedProjectScene, ConfirmedSceneWrite, ProjectSceneBinding } from "./projectWriteSet.ts";
import { portableProgramState } from "./agentProgramsModel.ts";
import type { AgentProgramRecord } from "./agentProgramsStorage.ts";
import type { Size } from "./scene.ts";
import { editError, type EditGuards, type EditReceipt } from "../../../packages/agent-tools/src/edit-transaction.ts";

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

type AgentRequest = MaterialReplacementRequest | TemplateEditRequest | BuildEditRequest | BuildOperationsRequest;
type AgentDiff = MaterialReplacementDiff | TemplateEditDiff | BuildEditDiff;

export interface AgentReceipt {
  projectId: string;
  windowSessionId: string;
  operationId: string;
  changed: number;
  generationBefore: number;
  generationAfter: number;
  committedAt: number;
  label?: string;
  diff: AgentDiff;
}

export interface StoredAgentReceipt {
  id: string;
  request: AgentRequest | AgentOperationBinding;
  receipt: AgentReceipt;
  operation?: AgentOperationResult;
}

type AgentOperationBinding = Pick<AgentRequest, "projectId" | "windowSessionId" | "operationId" | "generation">;
export type AgentOperationResult = { digest: string; receipt: EditReceipt; result?: unknown;
  candidate?: { guards: EditGuards; sourceDigest: string } };
export type PreparedAgentScene = {
  patch?: ScenePatch;
  size?: Size;
  diff: AgentDiff;
  label?: string;
  programState?: AgentProgramRecord[];
  expectedWorkflow?: ActiveWorkflowGuard | null;
};

export function emptyAgentDiff(head: ProjectHead, operationId: string): AgentDiff {
  return { kind: "build", operationId, range: buildProjectBounds(head.summary.size),
    changed: 0, placed: 0, replaced: 0, erased: 0, unchanged: 0, examples: [] };
}

export function recordAgentOperation(head: ProjectHead, owner: string, key: string, result: AgentOperationResult,
  verify: () => void) {
  return commitAgentOperation(head, owner, key, {},
    { diff: emptyAgentDiff(head, key) }, result, verify);
}

export interface AssetOrigin {
  projectId?: string;
  projectTitle?: string;
  assetId: string;
  version: number;
}

export interface AssetVersion {
  version: number;
  size: Size;
  blocks: SceneBlock[];
  created: number;
  source?: AssetOrigin;
}

export interface Asset {
  id: string;
  title: string;
  projectId: string;
  updated: number;
  versions: AssetVersion[];
}

type AssetContent = Pick<AssetVersion, "size" | "blocks">;

interface SaveAsset extends AssetContent {
  projectId: string;
  title: string;
  expectedGeneration: number;
  assetId?: string;
  expectedVersion?: number;
}

interface CopyAsset {
  sourceProjectId: string;
  sourceAssetId: string;
  version: number;
  targetProjectId: string;
  expectedGeneration?: number;
}

export const listProjects = () => libraryStorage().listProjects();
export const readProjectHead = (id: string) => libraryStorage().projectHead(id);

export async function loadProject(id: string): Promise<ProjectRecord> {
  const rows = await libraryStorage().projectHistory({ projectHistory: id, attachmentRefs: openRefs });
  if (!rows) throw new Error("此工程已无法打开。");
  return { ...recordAttachments(rows.head, rows.payloads), snapshot: projectSnapshot(rows) };
}

/** Reads the saved source file without opening the project's editable history. */
export async function loadProjectSource(id: string): Promise<Pick<ProjectRecord, "title" | "source" | "sourceFormat">> {
  const head = requireGeneration(await readProjectHead(id));
  const { title, sourceFormat } = head.summary;
  const source = head.sourceId ? fromBase64((await readProjectPayload(head.sourceId, "source", head)).value) : undefined;
  return { title, sourceFormat, source };
}

const openRefs: (keyof ProjectRefs)[] = ["sourceId", "inspectionId", "programStateId"];

function programRecords(projectId: string, value: unknown) {
  return (value as AgentProgramRecord[] | undefined)?.map(record =>
    "receipt" in record && record.receipt.projectId !== projectId ? { marker: record.marker, recipe: record.recipe } : record);
}

export async function readProjectProgramState(head: ProjectHead) {
  if (!head.programStateId) return [];
  return programRecords(head.id, (await readProjectPayload(head.programStateId, "programState", head)).value) ?? [];
}

function recordAttachments(head: ProjectHead, payloads: ProjectPayload[] = []): Omit<ProjectRecord, "snapshot"> {
  const source = payloads.find(payload => payload.id === head.sourceId);
  const inspection = payloads.find(payload => payload.id === head.inspectionId);
  const programs = payloads.find(payload => payload.id === head.programStateId);
  return { ...projectSummary(head), blockRevision: head.blockRevision, source: source?.kind === "source" ? fromBase64(source.value) : undefined,
    inspection: inspection?.kind === "inspection" ? inspection.value : undefined,
    programState: programRecords(head.id, programs?.kind === "programState" ? programs.value : undefined) };
}

/** Opens the confirmed Core history with its durable blockRevision and without exporting a v1 snapshot. */
export async function loadProjectScene(id: string) {
  const storage = libraryStorage();
  const rows = await storage.projectHistory({ projectHistory: id, attachmentRefs: openRefs });
  if (!rows) throw projectConflict(undefined);
  const history = replayProjectHistory(rows);
  initializeOpenedCapacity(history, rows.base);
  attachOpenedScene(rows.head, history);
  const record = recordAttachments(rows.head, rows.payloads);
  rememberOpenPayloadSizes(rows.head, record);
  return { head: rows.head, history, record };
}

type SummaryPatch = Partial<Omit<ProjectSummaryFields, "updated">>;
export interface ProjectSave extends ProjectSceneBinding {
  head: ProjectHead;
  opId: string;
  patch?: ScenePatch;
  summary?: SummaryPatch;
  /** Omit to retain the current inspection reference. Pass null to clear it. */
  inspection?: InspectionSettings | null;
  /** The title at the destination of a cursor move, calculated from the confirmed history. */
  moveTitle?: string;
  /** Rechecks the live writer binding immediately before sending, including on a metadata rebase. */
  verifyCurrent?: () => void;
  /** Supplied by a Studio entrypoint, independent of client request fields. */
  writeOrigin?: "user" | "agent";
  agentOperation?: AgentOperationResult;
}

export interface PreparedProjectSave extends PreparedProjectWrite {
  readonly head: ProjectHead;
  readonly patch?: ScenePatch;
  readonly summary?: SummaryPatch;
  readonly moveTitle?: string;
  readonly updated: number;
  readonly refs?: Partial<ProjectRefs>;
  readonly expectedWorkflow?: ActiveWorkflowGuard | null;
  readonly expectedEdit?: string | null;
  readonly admit: ReturnType<typeof admissionFor>;
}

export function prepareProjectSave(input: ProjectSave) {
  return prepareSceneSave(captureSave(input));
}

/** The queue owns this captured root and patch until its matching receipt or a conflict. */
export function prepareAdmittedDraft(input: ProjectSave) {
  const captured = captureSave(input);
  return afterStage(admitSceneSave(captured), admission => () => prepareSceneSave(captured, undefined, admission));
}

function needsAgentBinding(origin: string, bound: ActiveWorkflowGuard | null | undefined) {
  return origin === "agent" && bound === undefined;
}

function prepareSceneSave(input: ProjectSave, boundWorkflow?: ActiveWorkflowGuard | null, staged?: Awaited<ReturnType<typeof admitSceneSave>>): PreparedProjectSave | Promise<PreparedProjectSave> {
  const { head, patch, moveTitle, inspection, summary } = input;
  if (head.summary.archived) throw new Error("请恢复这个工程后再改动。");
  if (patch?.kind === "move" && (inspection !== undefined || summary && Object.keys(summary).length)) {
    throw new Error("A cursor move cannot change project metadata.");
  }
  if (patch?.kind === "move" && moveTitle === undefined) throw new Error("A cursor move requires the title at its destination.");
  const updated = Date.now();
  const refs = inspection === undefined ? undefined : { inspectionId: inspection === null ? null : crypto.randomUUID() };
  const payloads: ProjectPayload[] | undefined = refs?.inspectionId && inspection ?
    [{ id: refs.inspectionId, kind: "inspection", value: inspection }] : undefined;
  const mutation = patch ? patchMutation(head, patch, { updated, summary, refs }) : { kind: "update" as const, updated, summary, refs };
  const writeOrigin = input.writeOrigin ?? (patch?.kind === "append" && patch.edit.meta?.author === "agent" ? "agent" : "user");
  const request = { projectId: head.id, opId: input.opId, expected: projectHeadToken(head), mutation, payloads, writeOrigin,
    result: input.agentOperation && { operation: input.agentOperation } };
  const expectedEdit = savedEditIdentity(mutation, head, patch);
  const fields = { head, patch, summary, moveTitle, updated, refs, expectedEdit, admit: admissionFor(input, staged) };
  const bind = async (expectedWorkflow?: ActiveWorkflowGuard | null) =>
    Object.assign(await prepareProjectWriteAsync({ ...request, expectedWorkflow }), fields, { expectedWorkflow });
  if (needsAgentBinding(writeOrigin, boundWorkflow)) {
    return agentShellWriteGuard(head.id, patch, () => confirmedProjectHistory(head, input.projectScene)).then(bind);
  }
  if (needsWorkerEncoding(input)) return bind(boundWorkflow);
  return Object.assign(prepareProjectWrite({ ...request, expectedWorkflow: boundWorkflow }), fields, { expectedWorkflow: boundWorkflow });
}

export function savedProjectHead(write: PreparedProjectSave, receipt: ProjectCommitReceipt): ProjectHead {
  if (receipt.opId !== write.opId) throw projectConflict(write.head);
  const next = projectHeadAfterWrite(write.head, receipt, write);
  attachOpenedScene(next, write.head, write.patch);
  return next;
}

export async function commitPreparedProjectSave(prepared: ReturnType<typeof prepareProjectSave>, verifyCurrent?: () => void) {
  const write = await prepared;
  const result = await submitAdmittedSave(write, verifyCurrent);
  const receipt = requireProjectCommit(result);
  return { head: savedProjectHead(write, receipt), receipt, replayed: result.status === "replayed" };
}

export async function saveProjectPatch(input: ProjectSave) {
  input = captureSave(input);
  const write = await prepareSceneSave(input);
  const { head } = write;
  const result = await submitAdmittedSave(write, input.verifyCurrent);
  if (result.status === "conflict" && result.current && "baseId" in result.current &&
      result.current.generation !== head.generation && sameProjectScene(result.current, head) && input.verifyCurrent) {
    const winner = await libraryStorage().projectHead(head.id);
    if (!winner || !sameProjectScene(winner, head) || winner.summary.archived) throw projectConflict(winner);
    const writerFields = new Set<keyof SummaryPatch>(["title", "size", "expandable", "archived", ...Object.keys(write.summary ?? {}) as (keyof SummaryPatch)[]]);
    if ((write.refs !== undefined && head.inspectionId !== winner.inspectionId) ||
        [...writerFields].some(key => !sameWorkflowValue(head.summary[key], winner.summary[key]))) throw projectConflict(winner);
    attachOpenedScene(winner, head);
    return commitPreparedProjectSave(prepareSceneSave({ ...input, head: winner }, write.expectedWorkflow), input.verifyCurrent);
  }
  const receipt = requireProjectCommit(result);
  return { head: savedProjectHead(write, receipt), receipt, replayed: result.status === "replayed" };
}

export async function readAgentProjectCreation(key: ProjectCreationKey): Promise<string | undefined> {
  const saved = await libraryStorage().projectCreationReceipt(key.opId);
  return saved && requireProjectCommit(replayProjectCreation(key, saved)).projectId;
}

export async function createAgentProject(title: string, size: Size, verifyCurrent?: () => void, key?: ProjectCreationKey,
  operation?: AgentOperationResult): Promise<string> {
  const projectId = crypto.randomUUID();
  const rows = projectRowsFromSnapshot(new SceneHistory().exportSnapshot(), {
    id: projectId, baseId: crypto.randomUUID(), generation: 1,
    summary: { title, size, expandable: true, updated: Date.now() },
  }, () => crypto.randomUUID());
  const write = await prepareProjectWriteAsync({
    projectId, opId: crypto.randomUUID(), expected: null, mutation: { kind: "create", ...rows }, writeOrigin: "agent",
    result: operation && { operation },
  });
  verifyCurrent?.();
  const result = key ? await libraryStorage().commitProject(write.encoded, key) : await submitProjectWrite(write, verifyCurrent);
  return requireProjectCommit(result).projectId;
}

function agentReceiptId(projectId: string, windowSessionId: string, operationId: string) {
  return JSON.stringify([projectId, windowSessionId, operationId]);
}

export async function readAgentOperation(projectId: string, owner: string, operationId: string) {
  return (await readAgentOperationRow(projectId, owner, operationId))?.operation;
}

export function readAgentOperationRow(projectId: string, owner: string, operationId: string) {
  return libraryStorage().get("agentReceipts", agentReceiptId(projectId, owner, operationId));
}

export async function getAgentReceipt(projectId: string, windowSessionId: string, operationId: string): Promise<AgentReceipt | undefined> {
  const row = await libraryStorage().get("agentReceipts", agentReceiptId(projectId, windowSessionId, operationId));
  return row?.receipt;
}

function replayAgentReceipt(row: StoredAgentReceipt, request: AgentRequest, blockCatalog?: BuildBlockCatalog) {
  if (row.operation) throw editError("op_id_conflict", "This operation key already names a different request.");
  const { request: saved } = row;
  let previous: AgentRequest;
  if (!("kind" in saved)) previous = parseMaterialReplacementRequest(saved);
  else if (saved.kind === "build") previous = parseBuildEditRequest(saved);
  else if (saved.kind === "build-operations") previous = parseBuildOperationsRequest(saved, undefined, blockCatalog);
  else previous = parseTemplateEditRequest(saved);
  if (JSON.stringify(previous) !== JSON.stringify(request)) {
    throw new Error("该操作 ID 已用于不同的改动请求。");
  }
  return { receipt: row.receipt, replayed: true };
}

/** The window owner serializes changes to the active window binding around this call. */
export function commitAgentMaterial(context: ScopedEditContext & ProjectSceneBinding, value: MaterialReplacementRequest, verifyCurrent?: () => void) {
  return commitAgentEdit(context, parseMaterialReplacementRequest(value), planMaterialReplacement, verifyCurrent);
}

export function commitAgentTemplate(context: ScopedEditContext & ProjectSceneBinding, value: TemplateEditRequest, verifyCurrent?: () => void) {
  return commitAgentEdit(context, parseTemplateEditRequest(value), planTemplateEdit, verifyCurrent);
}

export function commitAgentBuild(context: ScopedEditContext & ProjectSceneBinding, value: BuildEditRequest, verifyCurrent?: () => void) {
  return commitAgentEdit(context, parseBuildEditRequest(value), planBuildEdit, verifyCurrent);
}

export function commitAgentBuildOperations(context: ScopedEditContext & ProjectSceneBinding, value: BuildOperationsRequest, verifyCurrent?: () => void) {
  return commitAgentEdit(context, parseBuildOperationsRequest(value, undefined, context.blockCatalog), planBuildOperations, verifyCurrent);
}

async function replayOrThrow<T>(read: () => Promise<T | undefined>, error: unknown): Promise<T> {
  const winner = await read();
  if (winner) return winner;
  throw error;
}

async function commitAgentEdit<Request extends AgentRequest>(context: ScopedEditContext & ProjectSceneBinding, request: Request,
  plan: (context: ScopedEditContext, request: Request) => { changes: SceneBlock[]; diff: AgentDiff } |
    Promise<{ changes: SceneBlock[]; diff: AgentDiff }>, verifyCurrent?: () => void): Promise<{
  receipt: AgentReceipt; replayed: boolean; change?: ConfirmedSceneWrite;
}> {
  const { projectId, windowSessionId, operationId, generation } = request;
  if (context.windowSessionId !== windowSessionId || context.projectId !== projectId) {
    throw new Error("改动请求属于另一个窗口或工程。");
  }
  const id = agentReceiptId(projectId, windowSessionId, operationId);
  const storage = libraryStorage();
  const replay = (row: StoredAgentReceipt) => replayAgentReceipt(row, request, context.blockCatalog);
  const replayWinner = async () => {
    const winner = await storage.get("agentReceipts", id);
    return winner && replay(winner);
  };
  const saved = await storage.agentProjectState(projectId, id);
  if (saved.receipt) return replay(saved.receipt);

  let head: ProjectHead;
  let history: SceneHistory;
  try {
    head = requireGeneration(saved.project, generation);
    if (head.summary.archived) throw new Error("请恢复这个工程后再改动。");
    history = await confirmedProjectHistory(head, context.projectScene);
  } catch (error) {
    return replayOrThrow(replayWinner, error);
  }
  const { size: previousSize, expandable } = head.summary;
  const { changes, diff } = await plan({ ...context, expandable, projectBounds: buildProjectBounds(previousSize), scene: history }, request);
  const size = { ...previousSize };
  if (expandable) for (const cell of changes) {
    if (cell.state === "minecraft:air") continue;
    size.width = Math.max(size.width, cell.x + 1);
    size.height = Math.max(size.height, cell.y + 1);
    size.length = Math.max(size.length, cell.z + 1);
  }
  const updated = Date.now();
  const patch = new SceneOverlay(history).stageEdit({ blocks: changes, meta: {
    label: "label" in request ? request.label : "Agent edit", author: "agent", time: updated,
  } });
  return writeAgentScene(head, () => history, request, { patch, size, diff, label: "label" in request ? request.label : undefined },
    replayWinner, verifyCurrent);
}

function checkedAgentOperation(saved: AgentOperationResult, digest: string) {
  if (saved.digest !== digest) throw editError("op_id_conflict", "This opId already names a different request.");
  return saved;
}

/** The existing Agent side row and scene patch are committed in the same project CAS. */
export async function commitAgentOperation(
  head: ProjectHead, owner: string, operationId: string, scene: ProjectSceneBinding,
  prepared: PreparedAgentScene, operation: AgentOperationResult, verifyCurrent: () => void,
) {
  const { id: projectId, generation } = head;
  const request = { projectId, windowSessionId: owner, operationId, generation };
  const id = agentReceiptId(projectId, owner, operationId);
  const storage = libraryStorage();
  const saved = await storage.agentProjectState(projectId, id);
  const replayWinner = async () => replay(await storage.get("agentReceipts", id));
  function replay(row: StoredAgentReceipt | undefined) {
    if (!row) return;
    if (!row.operation) throw editError("op_id_conflict", "This opId already names a different request.");
    return { receipt: row.receipt, replayed: true, operation: checkedAgentOperation(row.operation, operation.digest),
      change: undefined as ConfirmedSceneWrite | undefined };
  }
  const prior = replay(saved.receipt);
  if (prior) return prior;
  verifyCurrent();
  let history: Promise<SceneHistory>;
  const readHistory = () => history ??= confirmedProjectHistory(head, scene.projectScene);
  try {
    const current = requireGeneration(saved.project, generation);
    if (current.summary.archived) throw new Error("Restore this project before editing.");
    if (prepared.patch) await readHistory();
  } catch (error) {
    return replayOrThrow(replayWinner, error);
  }
  return writeAgentScene(head, readHistory, request, prepared, replayWinner, verifyCurrent, operation);
}

async function writeAgentScene<T extends { receipt: AgentReceipt; replayed: boolean }>(
  head: ProjectHead, readHistory: () => SceneHistory | Promise<SceneHistory>, request: AgentRequest | AgentOperationBinding, prepared: PreparedAgentScene,
  replayWinner: () => Promise<T | undefined>, verifyCurrent?: () => void, operation?: AgentOperationResult,
) {
  const { projectId, windowSessionId, operationId, generation } = request;
  const { patch, size, diff, label, programState } = prepared;
  const updated = Date.now();
  const id = agentReceiptId(projectId, windowSessionId, operationId);
  const changed = patch ? patch.cells.length + patch.parts.length + Number(!patch.cells.length && !patch.parts.length) : 0;
  const receipt: AgentReceipt = {
    projectId, windowSessionId, operationId, changed, diff, generationBefore: generation,
    generationAfter: generation + Number(!!patch), committedAt: updated, ...(label && { label }),
  };
  const summary = size && !sameWorkflowValue(size, head.summary.size) ? { size } : undefined;
  const payload = patch && programState && {
    id: crypto.randomUUID(), kind: "programState" as const, value: programState,
  };
  const refs = payload && { programStateId: payload.id };
  const storedOperation = operation && { ...operation, receipt: { ...operation.receipt,
    before: generation, after: receipt.generationAfter, changed } };
  const currentWorkflow = await agentShellWriteGuard(projectId, patch, readHistory);
  if (prepared.expectedWorkflow !== undefined && currentWorkflow !== undefined &&
      !sameWorkflowValue(prepared.expectedWorkflow, currentWorkflow)) {
    throw editError("stale_guards", "The workflow changed after this preview. Prepare a fresh preview.");
  }
  await admitAgentScene(head, readHistory, prepared);
  const write = await prepareProjectWriteAsync({
    projectId, opId: "agent-edit:" + await projectCommitDigest(id), expected: projectHeadToken(head),
    writeOrigin: patch || !operation || operation.receipt.action === "edit_commit" ? "agent" : undefined,
    expectedWorkflow: prepared.expectedWorkflow === undefined ? currentWorkflow : prepared.expectedWorkflow,
    mutation: patch ? patchMutation(head, patch, { updated, summary, refs }) : { kind: "none" },
    payloads: payload && [payload],
    checks: [{ store: "agentReceipts", id, generation: null }],
  }, [{ store: "agentReceipts", id, value: { id, request, receipt, operation: storedOperation } }]);
  verifyCurrent?.();
  const result = await submitProjectWrite(write, verifyCurrent);
  if (result.status === "conflict" || result.status === "opIdReused") {
    const winner = await replayWinner();
    if (winner) return winner;
  }
  const projectReceipt = requireProjectCommit(result);
  return { receipt, operation: storedOperation, replayed: result.status === "replayed", change: patch && {
    patch, receipt: projectReceipt, head: projectHeadAfterWrite(head, projectReceipt, { patch, summary, refs, updated }),
  } };
}

export async function setProjectArchived(id: string, expectedGeneration: number, archived: boolean): Promise<number> {
  const storage = libraryStorage();
  const head = requireGeneration(await storage.projectHead(id), expectedGeneration);
  const mutation = Boolean(head.summary.archived) === archived ? { kind: "none" as const } :
    { kind: "update" as const, updated: Date.now(), summary: { archived } };
  const receipt = requireProjectCommit(await submitProjectWrite(prepareProjectWrite({
    projectId: id, opId: crypto.randomUUID(), expected: projectHeadToken(head), mutation,
  })));
  return receipt.after!.generation;
}

export async function removeProject(id: string, expectedGeneration: number, operation?: { key: string; result: AgentOperationResult }): Promise<void> {
  const storage = libraryStorage();
  const head = requireGeneration(await storage.projectHead(id), expectedGeneration);
  requireProjectCommit(await submitProjectWrite(await prepareProjectWriteAsync({
    projectId: id, opId: operation?.key ?? crypto.randomUUID(), expected: projectHeadToken(head), mutation: { kind: "delete" },
    result: operation && { operation: operation.result },
  })));
}

export function listAssets(projectId: string): Promise<Asset[]> {
  return libraryStorage().listAssets(projectId);
}

function normalizeAsset({ size, blocks }: AssetContent): AssetContent {
  if ([size.width, size.height, size.length].some((value) => !Number.isSafeInteger(value) || value < 1 || value > 65_535)) {
    throw new Error("素材尺寸无效。");
  }
  if (blocks.some(({ x, y, z }) => x < 0 || x >= size.width || y < 0 || y >= size.height || z < 0 || z >= size.length)) {
    throw new Error("素材中有方块超出了尺寸范围。");
  }
  const normalized = new SceneHistory(blocks).blocks();
  if (normalized.length === 0) throw new Error("选区内没有可保存的方块。");
  if (normalized.length !== blocks.length) throw new Error("素材中包含空气或重复的方块。");
  return { size: { ...size }, blocks: normalized };
}

function assetTitle(title: string): string {
  const name = title.trim();
  if (!name || name.length > 80 || name.includes("\0")) throw new Error("请输入 1 至 80 字的素材名称。");
  return name;
}

function encodeAssetPayload(asset: Asset): Extract<ProjectPayload, { kind: "asset" }> {
  const nonce = crypto.randomUUID();
  const identity = `asset:${asset.id}:${nonce}`;
  return { id: new TextEncoder().encode(identity).byteLength <= 512 ? identity : nonce, kind: "asset", value: encodeProjectAsset(asset) };
}

function decodeAssetPayload(projectId: string, payload: Extract<ProjectPayload, { kind: "asset" }>): Asset {
  const { id, title, updated, versions } = payload.value as unknown as {
    id: string; title: string; updated: number;
    versions: (Omit<AssetVersion, "blocks"> & { blocks: ReturnType<typeof encodeProjectBlock>[] })[];
  };
  return { id, title, projectId, updated, versions: versions.map(version => ({ ...version,
    blocks: version.blocks.map(({ entity, ...block }) => entity === undefined ? block : { ...block, entity: Uint8Array.from(entity) }),
  })) };
}

async function manifestIds(head: ProjectHead) {
  return head.assetsId === null ? [] : (await readProjectPayload(head.assetsId, "assets", head)).value;
}

async function findAssetPayload(head: ProjectHead, ids: string[], logicalId: string) {
  const prefix = `asset:${logicalId}:`;
  const indexed = ids.find(id => id.startsWith(prefix) && id.length === prefix.length + 36);
  if (indexed) {
    const payload = await readProjectPayload(indexed, "asset", head);
    if (payload.value.id === logicalId) return payload;
  }
  for (const id of ids) {
    if (id === indexed) continue;
    const payload = await readProjectPayload(id, "asset", head);
    if (payload.value.id === logicalId) return payload;
  }
}

function replaceAssetId(ids: string[], added: string, replace?: string) {
  return replace ? ids.map(id => id === replace ? added : id) : [...ids, added];
}

async function commitAsset(head: ProjectHead, asset: Asset, ids: string[], replace?: string) {
  if (head.summary.archived) throw new Error("请恢复这个工程后再保存素材。");
  const project = await loadProjectBundle(head.id, head.generation);
  await admitAssetVersion(project, asset);
  const payload = encodeAssetPayload(asset);
  const manifest: ProjectPayload = { id: crypto.randomUUID(), kind: "assets",
    value: replaceAssetId(ids, payload.id, replace) };
  const receipt = requireProjectCommit(await submitProjectWrite(await prepareProjectWriteAsync({
    projectId: head.id, opId: crypto.randomUUID(), expected: projectHeadToken(head), payloads: [payload, manifest],
    mutation: { kind: "update", updated: Date.now(), refs: { assetsId: manifest.id } },
  })));
  return { asset, generation: receipt.after!.generation };
}

export async function saveAsset(input: SaveAsset): Promise<{ asset: Asset; generation: number }> {
  const { projectId, expectedGeneration, assetId, expectedVersion } = input;
  const storage = libraryStorage();
  const content = normalizeAsset(input);
  const project = requireGeneration(await storage.projectHead(projectId), expectedGeneration);
  const ids = await manifestIds(project);
  const now = Date.now();
  if (assetId !== undefined) {
    const payload = await findAssetPayload(project, ids, assetId);
    if (!payload) throw new Error("当前工程中没有这个素材。");
    const existing = decodeAssetPayload(projectId, payload);
    const latest = existing.versions.at(-1)?.version;
    if (latest === undefined || latest !== expectedVersion) throw new Error("素材已有更新，请重新载入素材库。");
    const version = latest + 1;
    if (!Number.isSafeInteger(version)) throw new Error("素材已达到版本上限。");
    return commitAsset(project, {
      ...existing, projectId, updated: now, versions: [...existing.versions, { ...content, version, created: now }],
    }, ids, payload.id);
  }
  return commitAsset(project, {
    id: crypto.randomUUID(), title: assetTitle(input.title), projectId, updated: now,
    versions: [{ ...content, version: 1, created: now }],
  }, ids);
}

export async function copyAssetVersion(input: CopyAsset): Promise<{ asset: Asset; generation: number }> {
  const storage = libraryStorage();
  const { sourceAssetId, sourceProjectId, targetProjectId, expectedGeneration } = input;
  const [target, sourceProject] = await Promise.all([
    storage.projectHead(targetProjectId), storage.projectHead(sourceProjectId),
  ]);
  const project = requireGeneration(target, expectedGeneration);
  const payload = sourceProject && await findAssetPayload(sourceProject, await manifestIds(sourceProject), sourceAssetId);
  const asset = payload && decodeAssetPayload(sourceProjectId, payload);
  const selected = asset?.versions.find(({ version }) => version === input.version);
  if (!asset || !selected) throw new Error("无法找到要复制的素材版本。");
  const now = Date.now();
  return commitAsset(project, {
    id: crypto.randomUUID(), title: asset.title, projectId: targetProjectId, updated: now,
    versions: [{
      ...selected, version: 1, created: now,
      source: { projectId: sourceProjectId, projectTitle: sourceProject?.summary.title,
        assetId: asset.id, version: selected.version },
    }],
  }, await manifestIds(project));
}

export async function loadProjectBundle(id: string, expectedGeneration?: number): Promise<PortableProject> {
  const storage = libraryStorage();
  const rows = await storage.projectHistory({ projectHistory: id, attachmentRefs: [...openRefs, "assetsId", "referenceAssetsId"] });
  if (!rows) throw expectedGeneration === undefined ? new Error("此工程已无法打开。") : projectConflict(undefined);
  requireGeneration(rows.head, expectedGeneration);
  return portableBundle({ ...recordAttachments(rows.head, rows.payloads), snapshot: projectSnapshot(rows) },
    rows.payloads?.filter(payload => payload.kind === "asset").map(payload => decodeAssetPayload(id, payload)) ?? [],
    rows.payloads?.find(payload => payload.kind === "referenceAssets")?.value);
}

/** Resolve immutable attachment IDs only on an inconclusive projected edit. */
export async function projectedPortableBundle(head: ProjectHead, snapshot: SceneHistorySnapshot, options: ProjectAdmissionOptions) {
  const refs = await projectAttachments(head);
  const ids = await manifestIds(head);
  const assets = await Promise.all(ids.map(async id => decodeAssetPayload(head.id, await readProjectPayload(id, "asset", head))));
  const references = head.referenceAssetsId ? (await readProjectPayload(head.referenceAssetsId, "referenceAssets", head)).value : undefined;
  const record = recordAttachments(head, refs);
  return applyPortableProjection(record, snapshot, options, assets, references);
}

async function writeNewProject(
  project: ProjectRecord, assets: Asset[], shared: Partial<ProjectRefs> = {}, references?: ReferenceAsset[],
): Promise<ProjectRecord> {
  const { source, programState, snapshot, generation, id, inspection, blockRevision,
    title, size, updated, expandable, sourceFormat, origin, archived, workflowMode } = project;
  const summary = { title, size, updated, ...(expandable !== undefined && { expandable }), ...(sourceFormat !== undefined && { sourceFormat }),
    ...(origin !== undefined && { origin }), ...(archived !== undefined && { archived }),
    ...(workflowMode !== undefined && { workflowMode }) };
  const refs = { ...shared };
  const payloads: NonNullable<ProjectCommitInput["payloads"]>[number][] = assets.map(encodeAssetPayload);
  if (assets.length) {
    refs.assetsId = crypto.randomUUID();
    payloads.push({ id: refs.assetsId, kind: "assets", value: payloads.map(payload => payload.id) });
  }
  if (references !== undefined) {
    refs.referenceAssetsId = crypto.randomUUID();
    payloads.push({ id: refs.referenceAssetsId, kind: "referenceAssets", value: references });
  }
  if (!refs.sourceId && source) {
    refs.sourceId = crypto.randomUUID();
    payloads.push({ id: refs.sourceId, kind: "source", value: toBase64(source) });
  }
  if (programState?.length) {
    refs.programStateId = crypto.randomUUID();
    payloads.push({ id: refs.programStateId, kind: "programState", value: programState });
  }
  if (inspection) {
    refs.inspectionId = crypto.randomUUID();
    payloads.push({ id: refs.inspectionId, kind: "inspection", value: inspection });
  }
  const scene = snapshot as SceneHistorySnapshot;
  // A draft can carry a block revision from its previously confirmed history.
  const durableBlockRevision = blockRevision !== undefined && blockRevision <= scene.revision ? blockRevision : undefined;
  const rows = projectRowsFromSnapshot(scene, {
    ...refs, id, summary, baseId: crypto.randomUUID(), generation, blockRevision: durableBlockRevision,
  }, () => crypto.randomUUID());
  requireProjectCommit(await submitProjectWrite(await prepareProjectWriteAsync({
    projectId: id, opId: crypto.randomUUID(), expected: null, mutation: { kind: "create", ...rows }, payloads, writeOrigin: "user",
  })), "本机工程库已有相同标识，请重试。");
  return { ...project, blockRevision: rows.head.blockRevision };
}

export async function createProject(project: Omit<ProjectRecord, "generation">): Promise<ProjectRecord> {
  const row = { ...structuredClone(project), generation: 1 };
  await admitImportedProject(portableBundle(row, []));
  return writeNewProject(row, []);
}

export async function createProjectBundle(input: PortableProject): Promise<ProjectRecord & { document?: SchematicDocument }> {
  const bundle = structuredClone(input);
  const references = bundle.referenceAssets === undefined ? undefined : readReferenceAssets(bundle.referenceAssets);
  const document = bundle.source ? await readBlueprint(bundle.sourceFormat ?? "schem", bundle.source) : undefined;
  if (document) {
    const { size } = document;
    if (size.width > bundle.size.width || size.height > bundle.size.height || size.length > bundle.size.length) {
      throw new Error("工程尺寸无法容纳包中的原始蓝图。");
    }
  }
  const now = Date.now();
  const project: ProjectRecord = {
    id: crypto.randomUUID(), title: bundle.title, size: bundle.size, generation: 1, updated: now,
    snapshot: bundle.snapshot, source: bundle.source, sourceFormat: bundle.sourceFormat, inspection: bundle.inspection,
    programState: bundle.recipes,
    workflowMode: bundle.workflowMode,
    origin: { projectId: bundle.sourceProjectId, revision: bundle.sourceRevision },
  };
  const assets = new Map<string, Asset>();
  for (const item of bundle.assets) {
    const lineage = item.lineageId ?? item.id;
    let asset = assets.get(lineage);
    if (!asset) {
      asset = { id: crypto.randomUUID(), title: item.title, projectId: project.id, updated: 0, versions: [] };
      assets.set(lineage, asset);
    }
    const height = item.height ?? item.blocks.reduce((highest, { y }) => Math.max(highest, y + 1), 1);
    const version = item.version ?? 1;
    const created = item.created ?? now;
    asset.versions.push({
      version, size: { width: item.width, height, length: item.length }, blocks: item.blocks, created,
      source: item.sourceId
        ? { projectId: item.sourceProjectId, projectTitle: item.sourceProjectTitle, assetId: item.sourceId, version: item.sourceVersion ?? 1 }
        : { projectId: bundle.sourceProjectId, projectTitle: bundle.title, assetId: lineage, version },
    });
    asset.updated = Math.max(asset.updated, created);
  }
  for (const asset of assets.values()) asset.versions.sort((a, b) => a.version - b.version);
  const importedAssets = [...assets.values()];
  await admitImportedProject(portableBundle(project, importedAssets, references));
  return { ...await writeNewProject(project, importedAssets, {}, references), document };
}

export async function copyProject(project: ProjectRecord, { draft = false } = {}): Promise<ProjectRecord> {
  const storage = libraryStorage();
  const row = await storage.projectHead(project.id);
  const head = row && requireGeneration(row, draft ? undefined : project.generation);
  if (!draft) {
    if (!head) throw projectConflict(undefined);
    const copied = await copyConfirmedProject(head);
    const snapshot = project.snapshot as SceneHistorySnapshot;
    if (snapshot.cursor !== head.cursor || snapshot.revision !== head.revision) return loadProject(copied.id);
    return { ...recordAttachments(copied, await projectAttachments(copied)), snapshot };
  }
  const next: ProjectRecord = {
    ...project, id: crypto.randomUUID(), title: `${project.title} · 副本`,
    programState: portableProgramState(project.snapshot as SceneHistorySnapshot, project.programState),
    generation: 1, updated: Date.now(), archived: false,
    origin: { projectId: project.id, revision: project.generation },
  };
  const writeDraft = (source?: ProjectHead) => writeNewProject({ ...next, workflowMode: source?.summary.workflowMode ?? next.workflowMode }, [], source ? {
    assetsId: source.assetsId, sourceId: project.source && source.summary.sourceFormat !== project.sourceFormat ? null : source.sourceId,
    inspectionId: source.inspectionId, programStateId: source.programStateId, referenceAssetsId: source.referenceAssetsId,
  } : {});
  let sourceHead = head;
  let created: ProjectRecord;
  try {
    created = await writeDraft(sourceHead);
  } catch (error) {
    // A concurrent removal can collect the old attachments before this new root can share them.
    if (!sourceHead || !(error instanceof Error) || error.message !== "Invalid project persistence payload reference") throw error;
    const winner = await storage.projectHead(project.id);
    if (winner && winner.generation === sourceHead.generation && sameProjectScene(winner, sourceHead)) throw error;
    sourceHead = winner;
    created = await writeDraft(sourceHead);
  }
  if (created.source || !sourceHead?.sourceId) return created;
  return { ...created, source: fromBase64((await readProjectPayload(sourceHead.sourceId, "source")).value),
    sourceFormat: sourceHead.summary.sourceFormat };
}

async function projectAttachments(head: ProjectHead) {
  const refs = [["source", head.sourceId], ["inspection", head.inspectionId], ["programState", head.programStateId]] as const;
  return (await Promise.all(refs.map(([kind, id]) => id ? readProjectPayload(id, kind) : undefined)))
    .filter(value => value !== undefined);
}

/** Copies the confirmed branch, including its redo tail and attachments, by sharing immutable references. */
export async function copyConfirmedProject(head: ProjectHead): Promise<ProjectHead> {
  const id = crypto.randomUUID();
  const updated = Date.now();
  requireProjectCommit(await submitProjectWrite(prepareProjectWrite({
    projectId: head.id, opId: crypto.randomUUID(), expected: projectHeadToken(head), mutation: { kind: "copy", id, updated },
  })));
  return { ...head, id, generation: 1, summary: { ...head.summary, updated, archived: false,
    title: `${head.summary.title} · 副本`, origin: { projectId: head.id, revision: head.generation } } };
}
