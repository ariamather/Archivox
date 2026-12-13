import { cursorEntry, cursorTarget, moveAlongPath, type CursorTarget } from "./projectCursorNavigation.ts";
import { commitReplayGuards, projectReceiptResult } from "./projectReplayGuard.ts";
import {
  SceneHistory, exportPatchEdit, readHistoryEntryMeta, type HistoryEntryMeta, type PartChange, type SceneBlock,
  type SceneEditSnapshot, type SceneHistorySnapshot, type ScenePart, type ScenePatch, type WorkflowSceneState,
} from "../../../packages/core/src/index.ts";
import { readPartChange } from "../../../packages/core/src/parts.ts";
import { workflowRootScope } from "../../../packages/core/src/workflow.ts";
import { readShellLock, readWorkflowScopeLock } from "../../../packages/core/src/workflowPlanning.ts";
import { readInspection, type InspectionSettings } from "../../../packages/project-file/src/inspection.ts";
import { storedSourceFormats, type StoredSourceFormat } from "../../../packages/project-file/src/sourceFormat.ts";
import { isProjectWorkflowMode, readReferenceAssets, type ProjectWorkflowMode, type ReferenceAsset } from "../../../packages/project-file/src/referenceAssets.ts";

export type ProjectJson = null | boolean | number | string | ProjectJson[] | { [key: string]: ProjectJson };
export type ProjectBlock = SceneHistorySnapshot["base"][number];

export interface ProjectSummaryFields {
  title: string;
  size: { width: number; height: number; length: number };
  updated: number;
  expandable?: boolean;
  sourceFormat?: StoredSourceFormat;
  origin?: { projectId: string; revision: number };
  archived?: boolean;
  workflowMode?: ProjectWorkflowMode;
}

export interface ProjectRefs {
  sourceId: string | null;
  assetsId: string | null;
  programStateId: string | null;
  inspectionId: string | null;
  referenceAssetsId?: string | null;
}

export interface ProjectHeadToken {
  generation: number;
  baseId: string;
  headEditId: string | null;
  revision: number;
}

export interface ProjectHead extends ProjectHeadToken, ProjectRefs {
  formatVersion: 2;
  id: string;
  summary: ProjectSummaryFields;
  latestEditId: string | null;
  cursor: number;
  blockRevision: number;
}

export interface ProjectBase {
  baseId: string;
  blocks: ProjectBlock[];
  parts: ScenePart[];
  workflow: WorkflowSceneState;
}

export interface ProjectEdit {
  nodeId: string;
  parent: string | null;
  baseId: string;
  position: number;
  blocks: ProjectBlock[];
  partChanges: PartChange[];
  meta?: HistoryEntryMeta;
  workflow?: WorkflowSceneState;
}

export interface ProjectHistoryRows {
  head: ProjectHead;
  base: ProjectBase;
  edits: ProjectEdit[];
}

export type ProjectPayload =
  | { id: string; kind: "source"; value: string }
  | { id: string; kind: "assets"; value: string[] }
  | { id: string; kind: "asset"; value: { id: string; [key: string]: ProjectJson } }
  | { id: string; kind: "programState"; value: ProjectJson[] }
  | { id: string; kind: "inspection"; value: InspectionSettings }
  | { id: string; kind: "referenceAssets"; value: ReferenceAsset[] };

/** Batch read of confirmed history and requested attachments. */
export interface ProjectHistoryQuery {
  projectHistory: string;
  attachmentRefs?: (keyof ProjectRefs)[];
}
export type ProjectHistoryRead = (ProjectHistoryRows & { payloads?: ProjectPayload[] }) | null;

type SummaryPatch = Partial<Omit<ProjectSummaryFields, "updated">>;
type RefPatch = Partial<ProjectRefs>;
type UpdatedProject = { updated: number; summary?: SummaryPatch; refs?: RefPatch };
export type ProjectMutation =
  | ({ kind: "create" } & ProjectHistoryRows)
  | ({ kind: "replace"; branchId: string } & ProjectHistoryRows)
  | ({ kind: "append"; edit: ProjectEdit; branchId?: string } & UpdatedProject)
  | { kind: "move"; cursor: number; blocksChanged: boolean; updated: number }
  | ({ kind: "update" } & UpdatedProject)
  | { kind: "copy"; id: string; updated: number; at?: "current" | "latest" }
  | { kind: "delete" }
  | { kind: "none" };

type DomainStore = "agentReceipts" | "workflowRuns" | "workflowReceipts" | "workflowArchives";
export type ProjectSideCheck =
  | { store: "workflowRuns"; id: string; runVersion: number | null }
  | { store: Exclude<DomainStore, "workflowRuns">; id: string; generation: null };
export type ProjectSideWrite = { store: DomainStore; id: string; value: ProjectJson };
export type ProjectWriteOrigin = "user" | "agent" | "workflow";
export type ActiveWorkflowGuard = { runId: string; runVersion: number };
export type ActiveWorkflowState = ActiveWorkflowGuard & { archived?: boolean };

export interface ProjectCommit {
  formatVersion: 2;
  projectId: string;
  opId: string;
  expected: ProjectHeadToken | null;
  mutation: ProjectMutation;
  /** Selected by the Studio write entrypoint. MCP request fields never supply this value. */
  writeOrigin?: ProjectWriteOrigin;
  /** Null requires the active slot to be empty or archived. */
  expectedWorkflow?: ActiveWorkflowGuard | null;
  checks?: ProjectSideCheck[];
  writes?: ProjectSideWrite[];
  payloads?: ProjectPayload[];
  result?: ProjectJson;
}

export interface ProjectCommitReceipt {
  id: string;
  projectId: string;
  opId: string;
  requestDigest: string;
  before: ProjectHeadToken | null;
  after: ProjectHeadToken | null;
  createdProjectId?: string;
  result?: ProjectJson;
}

// The project library is the authorization boundary. A dedicated store
// scopes these keys to creation, even when the originating project is gone.
export type ProjectCreationKey = { opId: string; requestDigest: string };
export type ProjectCreationReceipt = ProjectCreationKey & { receipt: ProjectCommitReceipt };

export function isProjectCreationOpId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
}

export function replayProjectCreation(key: ProjectCreationKey, saved: ProjectCreationReceipt): ProjectCommitResult {
  return saved.requestDigest === key.requestDigest
    ? { status: "replayed", receipt: saved.receipt }
    : { status: "opIdReused" };
}

type ProjectCommitRejected =
  | { status: "conflict"; current: ProjectHeadToken | null }
  | { status: "opIdReused" }
  | { status: "invalid"; message: string };
type ProjectCommitReplayed = { status: "replayed"; receipt: ProjectCommitReceipt };
type ProjectCommitAccepted = { status: "committed"; receipt: ProjectCommitReceipt };
export type ProjectCommitResult = ProjectCommitAccepted | ProjectCommitReplayed | ProjectCommitRejected;

export interface ProjectCommitReadSet {
  projectIds: string[];
  baseIds: string[];
  nodeIds: string[];
  payloadIds: string[];
  checks: readonly ProjectSideCheck[];
}

export interface ProjectCommitContext {
  current: ProjectHead | null;
  receipt?: ProjectCommitReceipt;
  /** Rows named in the read set, from the same transaction. */
  projectIds?: ReadonlySet<string>;
  baseIds?: ReadonlySet<string>;
  nodeIds?: ReadonlySet<string>;
  payloadKinds?: ReadonlyMap<string, ProjectPayload["kind"]>;
  history?: readonly ProjectEdit[];
  navigate?: (head: ProjectHead) => ProjectHead;
  /** Map key is projectSideKey(). A missing key means the row does not exist. */
  sideVersions?: ReadonlyMap<string, number | null>;
  activeWorkflow?: ActiveWorkflowState;
  previousReferences?: ReferenceAsset[];
}

export type ProjectCommitPlan =
  | { result: ProjectCommitRejected | ProjectCommitReplayed }
  | {
    result: ProjectCommitAccepted;
    projects: { id: string; value: ProjectHead | null }[];
    bases: readonly ProjectBase[];
    edits: readonly ProjectEdit[];
    payloads: readonly ProjectPayload[];
    writes: readonly ProjectSideWrite[];
  };

const AIR = "minecraft:air";
const emptyWorkflow = (): WorkflowSceneState => ({ guides: [], ownership: [] });
const refKinds = { sourceId: "source", assetsId: "assets", programStateId: "programState", inspectionId: "inspection", referenceAssetsId: "referenceAssets" } as const;
const refNames = Object.keys(refKinds) as (keyof ProjectRefs)[];
const requiredRefs = refNames.filter(key => key !== "referenceAssetsId");
const summaryNames = ["title", "size", "expandable", "sourceFormat", "origin", "archived", "workflowMode"] as const;
const tokenNames = ["generation", "baseId", "headEditId", "revision"] as const;
const blockStatePattern = /^[a-z0-9_.-]+:[a-z0-9_./-]+(?:\[[^=[\],\s]+=[^=[\],\s]+(?:,[^=[\],\s]+=[^=[\],\s]+)*\])?$/u;
const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const loneSurrogate = /[\uD800-\uDFFF]/u;
const encoder = new TextEncoder();

function invalid(what: string): never {
  throw new TypeError("Invalid project persistence " + what);
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function fields(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  return record(value) && required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

function integer(value: unknown, minimum = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function id(value: unknown, limit = 512): value is string {
  return typeof value === "string" && value.length > 0 && !loneSurrogate.test(value) && encoder.encode(value).length <= limit;
}

function ref(value: unknown): value is string | null {
  return value === null || id(value);
}

function isToken(value: unknown): value is ProjectHeadToken {
  return fields(value, tokenNames) && integer(value.generation, 1) && id(value.baseId) &&
    ref(value.headEditId) && integer(value.revision);
}

function checkSummary(value: unknown, patch: boolean) {
  if (!fields(value, patch ? [] : ["title", "size", "updated"], summaryNames) ||
      ("title" in value && (typeof value.title !== "string" || value.title.length === 0 || value.title.length > 1024)) ||
      ("size" in value && (!fields(value.size, ["width", "height", "length"]) ||
        !Object.values(value.size).every(axis => integer(axis, 1)))) ||
      ("updated" in value && !integer(value.updated)) ||
      ("expandable" in value && typeof value.expandable !== "boolean") ||
      ("archived" in value && typeof value.archived !== "boolean") ||
      ("workflowMode" in value && !isProjectWorkflowMode(value.workflowMode)) ||
      ("sourceFormat" in value && !storedSourceFormats.includes(value.sourceFormat as StoredSourceFormat)) ||
      ("origin" in value && (!fields(value.origin, ["projectId", "revision"]) ||
        !id(value.origin.projectId) || !integer(value.origin.revision)))) invalid("summary");
}

/** Cheap format discriminator. Use assertProjectHead on untrusted rows. */
export function assertProjectHead(value: unknown): asserts value is ProjectHead {
  if (!fields(value, [...tokenNames, ...requiredRefs, "formatVersion", "id", "summary", "latestEditId", "cursor", "blockRevision"], ["referenceAssetsId"]) ||
      value.formatVersion !== 2 || !id(value.id) || !integer(value.generation, 1) || !id(value.baseId) ||
      !ref(value.headEditId) || !ref(value.latestEditId) || !integer(value.cursor) || !integer(value.revision, value.cursor) ||
      !integer(value.blockRevision) || value.blockRevision > value.revision || !refNames.every(key => !(key in value) || ref(value[key])) ||
      (value.cursor === 0) !== (value.headEditId === null) || (value.headEditId !== null && value.latestEditId === null)) invalid("head");
  checkSummary(value.summary, false);
}

export function projectHeadToken({ generation, baseId, headEditId, revision }: ProjectHead): ProjectHeadToken {
  return { generation, baseId, headEditId, revision };
}

export function projectSummary({ id, generation, summary }: ProjectHead) {
  return { id, generation, ...summary };
}

export function projectReceiptId(projectId: string, opId: string): string {
  return JSON.stringify([projectId, opId]);
}

export function projectSideKey({ store, id }: { store: DomainStore; id: string }): string {
  return JSON.stringify([store, id]);
}

export function encodeProjectBlock({ x, y, z, state, entity }: SceneBlock): ProjectBlock {
  return { x, y, z, state, ...(entity !== undefined && state !== AIR && { entity: Array.from(entity) }) };
}

function checkBlocks(blocks: unknown, base: boolean) {
  if (!Array.isArray(blocks)) invalid("blocks");
  const positions = new Set<string>();
  for (const block of blocks) {
    if (!fields(block, ["x", "y", "z", "state"], ["entity"]) ||
        !integer(block.x, -Number.MAX_SAFE_INTEGER) || !integer(block.y, -Number.MAX_SAFE_INTEGER) ||
        !integer(block.z, -Number.MAX_SAFE_INTEGER) || typeof block.state !== "string" ||
        blockStatePattern.exec(block.state)?.[0] !== block.state ||
        (block.state === AIR && (base || "entity" in block)) ||
        ("entity" in block && (!Array.isArray(block.entity) || !block.entity.every(byte => integer(byte) && byte <= 255)))) invalid("block");
    const key = `${block.x},${block.y},${block.z}`;
    if (positions.has(key)) invalid("duplicate block position");
    positions.add(key);
  }
}

function checkParts(parts: unknown, base: boolean) {
  if (!Array.isArray(parts)) invalid("parts");
  const ids = new Set<string>();
  for (const value of parts) {
    const part = readPartChange(value);
    if ((base && "removed" in part) || ids.has(part.id)) invalid("part");
    ids.add(part.id);
  }
}

function checkWorkflow(workflow: unknown) {
  if (!fields(workflow, ["guides", "ownership"], ["macro", "interiorPlan", "interior", "shellLock", "scopeLock"]) ||
      !Array.isArray(workflow.guides) || !Array.isArray(workflow.ownership)) invalid("scene workflow");
  if ("scopeLock" in workflow) {
    const scope = readWorkflowScopeLock(workflow.scopeLock);
    if (scope.scopeId === workflowRootScope && "shellLock" in workflow) {
      const shell = readShellLock(workflow.shellLock);
      if (scope.baseMarker !== shell.baseMarker || !equalJson([...scope.partIds].sort(), [...shell.partIds].sort())) {
        invalid("scene workflow scope lock disagrees with the shell lock");
      }
    }
  }
}

export function assertProjectBase(value: unknown): asserts value is ProjectBase {
  if (!fields(value, ["baseId", "blocks", "parts", "workflow"]) || !id(value.baseId)) invalid("base");
  checkBlocks(value.blocks, true);
  checkParts(value.parts, true);
  checkWorkflow(value.workflow);
}

export function assertProjectEdit(value: unknown): asserts value is ProjectEdit {
  if (!fields(value, ["nodeId", "parent", "baseId", "position", "blocks", "partChanges"], ["meta", "workflow"]) ||
      !id(value.nodeId) || !id(value.baseId) || !ref(value.parent) || value.parent === value.nodeId ||
      !integer(value.position, 1) || (value.parent === null) !== (value.position === 1)) invalid("edit");
  checkBlocks(value.blocks, false);
  checkParts(value.partChanges, false);
  let meta: HistoryEntryMeta | undefined;
  if ("meta" in value) {
    if (!fields(value.meta, [], ["id", "label", "author", "time", "marker", "title"]) ||
        ("title" in value.meta && !fields(value.meta.title, ["before", "after"]))) invalid("edit metadata");
    meta = readHistoryEntryMeta(value.meta);
  }
  if ("workflow" in value) checkWorkflow(value.workflow);
  if (!(value.blocks as ProjectBlock[]).length && !(value.partChanges as PartChange[]).length &&
      !("workflow" in value) && !meta?.marker && !meta?.title) invalid("empty edit");
}

/** Follows only the selected latest chain. The input is a bulk read by base ID. */
export function projectPath(head: ProjectHead, edits: readonly ProjectEdit[]): ProjectEdit[] {
  const nodes = new Map<string, ProjectEdit>();
  for (const edit of edits) {
    if (edit.baseId !== head.baseId || nodes.has(edit.nodeId)) invalid("indexed edit set");
    nodes.set(edit.nodeId, edit);
  }
  const path: ProjectEdit[] = [];
  let next = head.latestEditId;
  let depth: number | undefined;
  while (next !== null) {
    const edit = nodes.get(next);
    if (!edit || !integer(edit.position, 1) || (depth !== undefined && depth !== edit.position)) invalid("edit path");
    path.push(edit);
    depth = edit.position - 1;
    next = edit.parent;
  }
  if ((depth !== undefined && depth !== 0) || head.cursor > path.length ||
      head.revision < path.length + (head.cursor < path.length ? 1 : 0) ||
      (path[path.length - head.cursor]?.nodeId ?? null) !== head.headEditId) invalid("cursor on edit path");
  return path.reverse();
}

function projectSnapshotView({ head, base, edits }: ProjectHistoryRows): SceneHistorySnapshot {
  assertProjectHead(head);
  if (base.baseId !== head.baseId) invalid("base reference");
  const path = projectPath(head, edits);
  const partEdits: NonNullable<SceneHistorySnapshot["partEdits"]> = [];
  const entryMeta: NonNullable<SceneHistorySnapshot["entryMeta"]> = [];
  const workflowEdits: NonNullable<SceneHistorySnapshot["workflowEdits"]> = [];
  for (const [at, { partChanges, meta, workflow }] of path.entries()) {
    if (partChanges.length) partEdits.push({ at, changes: partChanges });
    if (meta) entryMeta.push({ at, meta });
    if (workflow) workflowEdits.push({ at, state: workflow });
  }
  const baseWorkflow = base.workflow;
  return {
    formatVersion: 1,
    cursor: head.cursor,
    revision: head.revision,
    base: base.blocks,
    edits: path.map(edit => edit.blocks),
    ...(base.parts.length && { baseParts: base.parts }),
    ...(baseWorkflow.guides.length || baseWorkflow.ownership.length || baseWorkflow.macro || baseWorkflow.interior ||
      baseWorkflow.shellLock || baseWorkflow.scopeLock
      ? { baseWorkflow } : {}),
    ...(partEdits.length && { partEdits }),
    ...(entryMeta.length && { entryMeta }),
    ...(workflowEdits.length && { workflowEdits }),
  };
}

/** Materializes the portable v1 view, including edits after the current cursor. */
export function projectSnapshot(rows: ProjectHistoryRows): SceneHistorySnapshot {
  return structuredClone(projectSnapshotView(rows));
}

export function replayProjectHistory(rows: ProjectHistoryRows): SceneHistory {
  return SceneHistory.fromSnapshot(projectSnapshotView(rows), { blockRevision: rows.head.blockRevision });
}

/** Constructs one incremental mutation without materializing any base or retained history. */
export function projectMutationFromPatch(
  head: ProjectHead, patch: ScenePatch, options: UpdatedProject & { nodeId?: string; branchId?: string },
  editForWrite: (patch: Extract<ScenePatch, { kind: "append" }>) => SceneEditSnapshot = exportPatchEdit,
): Extract<ProjectMutation, { kind: "append" | "move" }> {
  if (head.cursor !== patch.from.cursor || head.revision !== patch.from.revision || head.blockRevision !== patch.from.blockRevision ||
      (head.headEditId !== head.latestEditId) !== (patch.from.cursor !== patch.from.latestVersion)) invalid("patch context");
  const { updated, nodeId, branchId, summary, refs } = options;
  if (patch.kind === "move") {
    if (nodeId !== undefined || branchId !== undefined || summary !== undefined || refs !== undefined) invalid("move options");
    return { kind: "move", cursor: patch.to.cursor, blocksChanged: patch.from.blockRevision !== patch.to.blockRevision, updated };
  }
  if (nodeId === undefined) invalid("missing append node ID");
  const delta = editForWrite(patch);
  const edit: ProjectEdit = { ...delta, nodeId, parent: head.headEditId, baseId: head.baseId, position: patch.to.cursor,
    partChanges: delta.partChanges ?? [] };
  return { kind: "append", edit, updated, ...(branchId !== undefined && { branchId }), ...(summary && { summary }), ...(refs && { refs }) };
}

/** Assigns storage identities to a new project independently from portable metadata. */
export function projectRowsFromSnapshot(
  snapshot: SceneHistorySnapshot,
  root: Pick<ProjectHead, "id" | "summary" | "generation" | "baseId"> & Partial<ProjectRefs> & { blockRevision?: number },
  nodeId: (position: number) => string,
): ProjectHistoryRows {
  const data = SceneHistory.fromSnapshot(snapshot).exportSnapshot();
  const base: ProjectBase = { baseId: root.baseId, blocks: data.base, parts: data.baseParts ?? [], workflow: data.baseWorkflow ?? emptyWorkflow() };
  const parts = new Map(data.partEdits?.map(({ at, changes }) => [at, changes]));
  const metadata = new Map(data.entryMeta?.map(({ at, meta }) => [at, meta]));
  const workflow = new Map(data.workflowEdits?.map(({ at, state }) => [at, state]));
  let parent: string | null = null;
  const edits: ProjectEdit[] = data.edits.map((blocks, at) => {
    const meta = metadata.get(at);
    const state = workflow.get(at);
    const edit: ProjectEdit = {
      nodeId: nodeId(at + 1), parent, baseId: root.baseId, position: at + 1, blocks,
      partChanges: parts.get(at) ?? [], ...(meta && { meta }), ...(state && { workflow: state }),
    };
    parent = edit.nodeId;
    return edit;
  });
  const head: ProjectHead = {
    formatVersion: 2, id: root.id, summary: { ...root.summary, size: { ...root.summary.size },
      ...(root.summary.origin && { origin: { ...root.summary.origin } }) }, baseId: root.baseId, generation: root.generation,
    cursor: data.cursor, revision: data.revision, blockRevision: root.blockRevision ?? data.revision,
    headEditId: edits[data.cursor - 1]?.nodeId ?? null, latestEditId: parent,
    sourceId: root.sourceId ?? null, assetsId: root.assetsId ?? null,
    programStateId: root.programStateId ?? null, inspectionId: root.inspectionId ?? null,
    ...(root.referenceAssetsId != null && { referenceAssetsId: root.referenceAssetsId }),
  };
  assertProjectHead(head);
  assertProjectBase(base);
  edits.forEach(assertProjectEdit);
  projectPath(head, edits);
  return { head, base, edits };
}

function checkJsonText(key: string, value: unknown) {
  if (loneSurrogate.test(key) || typeof value === "string" && loneSurrogate.test(value)) invalid("JSON text");
}

/** Inspect changed wire strings without building an envelope or visiting binary entity bytes. */
export function checkDraftText(title: string, patch?: ScenePatch, inspection?: InspectionSettings) {
  function visit(value: unknown) {
    if (Array.isArray(value)) return value.forEach(visit);
    if (record(value)) {
      for (const [key, field] of Object.entries(value)) {
        checkJsonText(key, field);
        if (typeof field === "object") visit(field);
      }
    } else checkJsonText("", value);
  }
  checkJsonText("", title);
  visit(inspection);
  if (patch?.kind !== "append") return;
  const { blocks, partChanges, meta, workflow } = patch.edit;
  for (const block of blocks) checkJsonText("", block.state);
  for (const part of partChanges ?? []) {
    checkJsonText("", part.id);
    if ("name" in part) visit([part.name, part.parent, part.group, part.note, part.blocks]);
  }
  visit(meta);
  visit(workflow);
}

function stringifyProjectJson(input: unknown): string {
  const text = JSON.stringify(input, function (key, value: unknown) {
    if (value === undefined && !Array.isArray(this)) return undefined;
    if (value === null || ["string", "boolean"].includes(typeof value) ||
        typeof value === "number" && Number.isFinite(value) || Array.isArray(value) ||
        record(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
      checkJsonText(key, value);
      return value;
    }
    return invalid("JSON value");
  });
  if (text === undefined) invalid("JSON root");
  return text;
}

/** Convert a domain DTO after representing binary fields in their wire forms. */
export function toProjectJson(input: unknown): ProjectJson {
  return JSON.parse(stringifyProjectJson(input)) as ProjectJson;
}

/** Optional domain fields are normalized during encoding. Both stores validate the resulting wire independently. */
export type ProjectCommitInput = Omit<ProjectCommit, "result" | "payloads" | "writes"> & {
  result?: unknown;
  payloads?: readonly (ProjectPayload | { id: string; kind: "programState"; value: readonly unknown[] })[];
  writes?: readonly (Omit<ProjectSideWrite, "value"> & { value: unknown })[];
};

export function encodeProjectCommit(request: ProjectCommitInput): string {
  return stringifyProjectJson(request);
}

export async function hashProjectCommit(encoded: string) {
  const bytes = encoder.encode(encoded);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return { digest: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join(""), bytes: bytes.byteLength };
}

export async function projectCommitDigest(encoded: string): Promise<string> {
  return (await hashProjectCommit(encoded)).digest;
}

function checkRefs(value: unknown) {
  if (!fields(value, [], refNames) || !Object.values(value).every(ref)) invalid("reference patch");
}

function checkUpdate(value: Record<string, unknown>) {
  if (!integer(value.updated)) invalid("update timestamp");
  if ("summary" in value) checkSummary(value.summary, true);
  if ("refs" in value) checkRefs(value.refs);
}

function checkMutation(value: unknown): asserts value is ProjectMutation {
  if (!record(value)) invalid("mutation");
  switch (value.kind) {
    case "create":
    case "replace": {
      const kind = value.kind;
      const required = kind === "replace" ? ["kind", "head", "base", "edits", "branchId"] : ["kind", "head", "base", "edits"];
      if (!fields(value, required) || !Array.isArray(value.edits) ||
          (kind === "replace" && !id(value.branchId))) invalid(kind);
      assertProjectHead(value.head);
      assertProjectBase(value.base);
      value.edits.forEach(assertProjectEdit);
      if (value.base.baseId !== value.head.baseId || projectPath(value.head, value.edits).length !== value.edits.length) invalid(kind + " history");
      return;
    }
    case "append":
      if (!fields(value, ["kind", "edit", "updated"], ["branchId", "summary", "refs"]) ||
          ("branchId" in value && !id(value.branchId))) invalid("append");
      assertProjectEdit(value.edit);
      checkUpdate(value);
      return;
    case "move":
      if (!fields(value, ["kind", "cursor", "blocksChanged", "updated"]) || !integer(value.cursor) ||
          typeof value.blocksChanged !== "boolean" || !integer(value.updated)) invalid("move");
      return;
    case "update":
      if (!fields(value, ["kind", "updated"], ["summary", "refs"])) invalid("update");
      checkUpdate(value);
      return;
    case "copy":
      if (!fields(value, ["kind", "id", "updated"], ["at"]) || !id(value.id) || !integer(value.updated) ||
          ("at" in value && value.at !== "current" && value.at !== "latest")) invalid("copy");
      return;
    case "delete":
    case "none":
      if (!fields(value, ["kind"])) invalid("mutation");
      return;
    default:
      invalid("mutation kind");
  }
}

function checkPayload(payload: unknown) {
  if (!fields(payload, ["id", "kind", "value"]) || !id(payload.id)) invalid("payload");
  const { kind, value } = payload;
  switch (kind) {
    case "source": {
      if (typeof value !== "string" || value.length % 4 !== 0 ||
          /[^A-Za-z0-9+/=]/.test(value) || /=.*[^=]/.test(value) || value.endsWith("===")) invalid("source");
      const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
      if (padding && (base64Alphabet.indexOf(value[value.length - padding - 1]) & (padding === 2 ? 15 : 3))) invalid("source padding");
      return;
    }
    case "assets":
      if (!Array.isArray(value) || !value.every(entry => id(entry)) || new Set(value).size !== value.length) invalid("asset manifest");
      return;
    case "asset":
      if (!record(value) || !id(value.id) || "projectId" in value || !Array.isArray(value.versions)) invalid("asset payload");
      return;
    case "programState":
      if (!Array.isArray(value)) invalid("program state");
      return;
    case "inspection":
      readInspection(value);
      return;
    case "referenceAssets":
      readReferenceAssets(value);
      return;
    default:
      invalid("payload kind");
  }
}

function checkSideLists(checks: unknown, writes: unknown) {
  const known = (store: unknown): store is DomainStore =>
    store === "workflowRuns" || store === "workflowReceipts" || store === "workflowArchives" || store === "agentReceipts";
  if (!Array.isArray(checks) || !Array.isArray(writes)) invalid("domain write set");
  const seenChecks = new Set<string>();
  for (const check of checks) {
    if (!record(check) || !known(check.store) || !id(check.id, 8192)) invalid("domain check");
    if (check.store === "workflowRuns" ? !fields(check, ["store", "id", "runVersion"]) ||
      (check.runVersion !== null && !integer(check.runVersion, 1)) :
      !fields(check, ["store", "id", "generation"]) || check.generation !== null) invalid("domain check version");
    const key = projectSideKey({ store: check.store, id: check.id });
    if (seenChecks.has(key)) invalid("duplicate domain check");
    seenChecks.add(key);
  }
  for (const write of writes) {
    if (!fields(write, ["store", "id", "value"]) || !known(write.store) || !id(write.id, 8192) ||
        !record(write.value) || write.value.id !== write.id) invalid("domain write");
    if (!seenChecks.delete(projectSideKey({ store: write.store, id: write.id }))) invalid("domain write check");
  }
  if (seenChecks.size) invalid("unused domain check");
}

/** Decodes the exact text hashed by both backends. Publish only a validated plan. */
export function decodeProjectCommit(encoded: string): ProjectCommit {
  const value: unknown = JSON.parse(encoded, (key, value: unknown) => {
    checkJsonText(key, value);
    if (typeof value === "number" && !Number.isFinite(value)) invalid("JSON value");
    return value;
  });
  if (!fields(value, ["formatVersion", "projectId", "opId", "expected", "mutation"],
      ["checks", "writes", "payloads", "result", "writeOrigin", "expectedWorkflow"]) ||
      value.formatVersion !== 2 || !id(value.projectId) || !id(value.opId) ||
      ("writeOrigin" in value && value.writeOrigin !== "user" && value.writeOrigin !== "agent" && value.writeOrigin !== "workflow") ||
      ("expectedWorkflow" in value && value.expectedWorkflow !== null &&
        (!fields(value.expectedWorkflow, ["runId", "runVersion"]) ||
          !id(value.expectedWorkflow.runId) || !integer(value.expectedWorkflow.runVersion, 1))) ||
      (value.expected !== null && !isToken(value.expected))) invalid("request");
  checkMutation(value.mutation);
  const mutation = value.mutation;
  if ((mutation.kind === "create") !== (value.expected === null) ||
      (mutation.kind === "create" && (mutation.head.id !== value.projectId || mutation.head.generation !== 1)) ||
      (mutation.kind === "replace" && (!isToken(value.expected) || mutation.head.id !== value.projectId ||
        mutation.head.generation !== value.expected.generation + 1 || mutation.head.baseId === value.expected.baseId ||
        mutation.branchId === value.projectId)) ||
      (mutation.kind === "copy" && mutation.id === value.projectId) ||
      (mutation.kind === "append" && mutation.branchId === value.projectId)) invalid("request target");
  checkSideLists("checks" in value ? value.checks : [], "writes" in value ? value.writes : []);
  if ("payloads" in value) {
    if (!Array.isArray(value.payloads)) invalid("payload list");
    value.payloads.forEach(checkPayload);
  }
  return value as unknown as ProjectCommit;
}

export function confirmedToken(current: ProjectCommitContext["current"]) {
  return current === null ? null : projectHeadToken(current);
}

export function workflowGuardOf(value: unknown): ActiveWorkflowState | undefined {
  if (!record(value) || !record(value.run)) return;
  const { runId, runVersion } = value.run;
  if (!id(runId) || !integer(runVersion, 1)) invalid("workflow run");
  return { runId, runVersion, archived: value.archived === true };
}

/** Call after reading only the primary project and receipt, before loading any dependent rows. */
export function projectCommitEarlyResult(request: ProjectCommit, digest: string, context: ProjectCommitContext): ProjectCommitRejected | ProjectCommitReplayed | undefined {
  const guardSource = context.receipt?.requestDigest === digest ? request : { expectedWorkflow: request.expectedWorkflow };
  const result = projectReceiptResult(commitReplayGuards(guardSource), digest, context);
  if (result) return result;
  const { current } = context;
  const { expected } = request;
  if (expected === null ? current !== null : !current ||
      tokenNames.some(key => expected[key] !== current[key])) {
    return { status: "conflict", current: confirmedToken(current) };
  }
}

/** Identifies precisely which dependent rows adapters must read while holding the write transaction. */
export function projectCommitReadSet(request: ProjectCommit, current: ProjectCommitContext["current"]): ProjectCommitReadSet {
  const { mutation } = request;
  const read: ProjectCommitReadSet = { projectIds: [], baseIds: [], nodeIds: [], payloadIds: [], checks: request.checks ?? [] };
  const ids = new Set<string>();
  for (const payload of request.payloads ?? []) {
    ids.add(payload.id);
    if (payload.kind === "assets") for (const id of payload.value) ids.add(id);
  }
  const patch = mutation.kind === "create" || mutation.kind === "replace" ? mutation.head :
    mutation.kind === "append" || mutation.kind === "update" ? mutation.refs : undefined;
  if (patch) for (const key of refNames) {
    const id = patch[key];
    if (id !== null && id !== undefined && (!current || current[key] !== id)) ids.add(id);
  }
  read.payloadIds = [...ids];
  if (mutation.kind === "create" || mutation.kind === "replace") {
    read.baseIds.push(mutation.base.baseId);
    read.nodeIds = mutation.edits.map(edit => edit.nodeId);
  }
  if (mutation.kind === "replace") read.projectIds.push(mutation.branchId);
  if (mutation.kind === "append") {
    read.nodeIds.push(mutation.edit.nodeId);
    if (mutation.branchId) read.projectIds.push(mutation.branchId);
  }
  if (mutation.kind === "copy") read.projectIds.push(mutation.id);
  return read;
}

export function equalJson(first: unknown, second: unknown): boolean {
  if (first === second) return true;
  if (Array.isArray(first) && Array.isArray(second)) return first.length === second.length &&
    first.every((value, index) => equalJson(value, second[index]));
  if (record(first) && record(second)) {
    const keys = Object.keys(first);
    return keys.length === Object.keys(second).length && keys.every(key => Object.hasOwn(second, key) && equalJson(first[key], second[key]));
  }
  return false;
}

function nextNumber(value: number) {
  if (!integer(value + 1)) invalid("counter overflow");
  return value + 1;
}

function applyRefs(head: ProjectHead, patch?: RefPatch): ProjectHead {
  return { ...head, ...patch };
}

function navigateProject(head: ProjectHead, context: ProjectCommitContext, target: CursorTarget) {
  if (context.navigate) return context.navigate(head);
  return moveAlongPath(head, projectPath(head, context.history ?? []).map(cursorEntry), target);
}

function copyHead(head: ProjectHead, source: ProjectHead, id: string, updated: number, suffix: string) {
  return {
    ...head, id, generation: 1,
    summary: { ...head.summary, title: head.summary.title + suffix, updated, archived: false,
      origin: { projectId: source.id, revision: source.generation } },
  };
}

function replacementBranch(head: ProjectHead, id: string, updated: number) {
  const suffix = " · 历史分支";
  const title = head.summary.title.slice(0, 1024 - suffix.length).replace(/[\uD800-\uDBFF]$/u, "");
  return copyHead({ ...head, summary: { ...head.summary, title } }, head, id, updated, suffix);
}

function checkReceivedPayloads(
  request: ProjectCommit, context: ProjectCommitContext, next: ProjectHead | null, before: ProjectHead | null,
) {
  const received = new Map<string, ProjectPayload>();
  for (const payload of request.payloads ?? []) {
    if (received.has(payload.id)) invalid("duplicate payload ID");
    received.set(payload.id, payload);
  }
  const touched = new Set<string>();
  function requirePayload(id: string, kind: ProjectPayload["kind"]) {
    const value = received.get(id);
    if ((value?.kind ?? context.payloadKinds?.get(id)) !== kind) invalid("payload reference");
    touched.add(id);
    if (value?.kind === "assets") for (const id of value.value) requirePayload(id, "asset");
  }
  if (next) for (const key of refNames) {
    const id = next[key];
    if (id != null && id !== before?.[key]) requirePayload(id, refKinds[key]);
  }
  if ([...received.keys()].some(id => !touched.has(id))) invalid("unreferenced payload");
}

export const strictReplicationWriteError = "This project is in strict replication mode. Use the workflow gates or ask the user to switch to free mode.";

function checkWorkflowProjectWrite(request: ProjectCommit, context: ProjectCommitContext, before: ProjectHead, after: ProjectHead) {
  const { mutation, writeOrigin, expectedWorkflow, writes = [] } = request;
  const changesScene = mutation.kind === "append" || mutation.kind === "move" || mutation.kind === "replace" ||
    !equalJson(before.summary.size, after.summary.size);
  const runWrite = writes.find(write => write.store === "workflowRuns" && write.id === before.id);
  const row = runWrite?.value;
  const strictRun = record(row) && row.archived !== true && record(row.run) && row.run.preset === "replication";
  const workflowSceneWrite = writeOrigin === "workflow" && strictRun && writes.some(write => write.store === "workflowReceipts");
  if (before.summary.workflowMode === "strict_replication" &&
      (writeOrigin === "agent" || changesScene && writeOrigin !== "user" && !workflowSceneWrite)) {
    throw new Error(strictReplicationWriteError);
  }
  if (before.summary.workflowMode !== after.summary.workflowMode &&
      (mutation.kind !== "update" || expectedWorkflow === undefined ||
        writeOrigin !== "user" && !(writeOrigin === "workflow" && after.summary.workflowMode === "strict_replication" && strictRun))) {
    invalid("workflow mode change");
  }
  if ((before.referenceAssetsId ?? null) !== (after.referenceAssetsId ?? null)) {
    const incoming = request.payloads?.find(payload => payload.id === after.referenceAssetsId && payload.kind === "referenceAssets");
    const previous = context.previousReferences ?? [];
    if (mutation.kind !== "update" || writeOrigin !== "workflow" || !expectedWorkflow ||
        !record(row) || row.archived === true || !record(row.run) || row.run.runId !== expectedWorkflow.runId ||
        incoming?.kind !== "referenceAssets" || before.referenceAssetsId && !context.previousReferences ||
        incoming.value.length !== previous.length + 1 ||
        previous.some((asset, index) => !equalJson(asset, incoming.value[index]))) invalid("reference attachment");
  }
}

function domainContent(request: ProjectCommit) {
  const writes = request.writes ?? [];
  const generations: { before: unknown; after: unknown }[] = [];
  const byCheck = new Map(request.checks?.map(check => [projectSideKey(check), check]));
  const active = writes.find(write => write.store === "workflowRuns")?.value;
  const activeRun = record(active) ? active.run : undefined;
  for (const write of writes) {
    const row = write.value as Record<string, unknown>;
    if (write.store === "agentReceipts") {
      const { receipt, request: agentRequest } = row;
      if (!record(receipt) || !record(agentRequest) || !id(receipt.windowSessionId, 768) || !id(receipt.operationId, 768) ||
          write.id !== JSON.stringify([request.projectId, receipt.windowSessionId, receipt.operationId]) ||
          receipt.projectId !== request.projectId || agentRequest.projectId !== request.projectId ||
          agentRequest.windowSessionId !== receipt.windowSessionId || agentRequest.operationId !== receipt.operationId ||
          receipt.generationBefore !== agentRequest.generation || !integer(receipt.changed) ||
          (receipt.changed === 0) !== (receipt.generationBefore === receipt.generationAfter)) invalid("agent receipt");
      generations.push({ before: receipt.generationBefore, after: receipt.generationAfter });
      continue;
    }
    const run = row.run;
    if (!record(run) || run.projectId !== request.projectId || !id(run.runId) || !integer(run.runVersion, 1)) invalid("workflow run");
    if (write.store === "workflowRuns") {
      const check = byCheck.get(projectSideKey(write));
      if (write.id !== request.projectId || check?.store !== "workflowRuns" || run.runVersion !== nextNumber(check.runVersion ?? 0)) invalid("workflow run version");
    } else if (!record(active) || !equalJson(activeRun, run)) {
      invalid("workflow receipt without matching active run");
    } else if (write.store === "workflowArchives") {
      if (active.archived !== true || row.archived !== true || write.id !== run.runId) invalid("workflow archive");
    } else {
      const key: unknown = JSON.parse(write.id);
      if (active.archived === true || !Array.isArray(key) || key.length !== 2 || key[0] !== request.projectId || !id(key[1]) ||
          write.id !== JSON.stringify(key) || typeof row.digest !== "string" || !/^[0-9A-Fa-f]{64}$/.test(row.digest)) invalid("workflow receipt");
    }
  }
  return (before: ProjectHead | null, after: ProjectHead | null) => {
    if (writes.length && (!before || !after)) invalid("domain write without live project");
    if (generations.some(row => row.before !== before?.generation || row.after !== after?.generation)) invalid("agent receipt");
  };
}

function tokenMatchesCheck(check: ProjectSideCheck, current: number | null | undefined) {
  return check.store === "workflowRuns" && check.runVersion !== null ? current === check.runVersion : current === undefined;
}

/** Apply the returned rows and receipt together. Non-committed plans have no writes. */
export function planProjectCommit(request: ProjectCommit, digest: string, context: ProjectCommitContext): ProjectCommitPlan {
  return prepareCommitPlanner(request)(digest, context);
}

/** Validate the owned wire rows before acquiring a write transaction. Only the live state is supplied later. */
export function prepareCommitPlanner(request: ProjectCommit) {
  let checkGenerations: ReturnType<typeof domainContent>;
  try { checkGenerations = domainContent(request); }
  catch (error) { checkGenerations = () => { throw error; }; }
  return (digest: string, context: ProjectCommitContext) => planAgainstCurrent(request, digest, context, checkGenerations);
}

function planAgainstCurrent(request: ProjectCommit, digest: string, context: ProjectCommitContext,
  checkGenerations: ReturnType<typeof domainContent>): ProjectCommitPlan {
  const early = projectCommitEarlyResult(request, digest, context);
  if (early) return { result: early };
  const { mutation } = request;
  const read = projectCommitReadSet(request, context.current);
  const conflict = (): ProjectCommitPlan => ({ result: { status: "conflict", current: confirmedToken(context.current) } });
  if (read.projectIds.some(id => context.projectIds?.has(id)) ||
      read.baseIds.some(id => context.baseIds?.has(id)) ||
      read.nodeIds.some(id => context.nodeIds?.has(id)) ||
      request.payloads?.some(({ id }) => context.payloadKinds?.has(id)) ||
      read.checks.some(check => !tokenMatchesCheck(check, context.sideVersions?.get(projectSideKey(check))))) return conflict();

  const before = context.current;
  let after = before;
  const projects: { id: string; value: ProjectHead | null }[] = [];
  const bases: ProjectBase[] = [];
  let edits: readonly ProjectEdit[] = [];
  let createdProjectId: string | undefined;
  try {
    if (mutation.kind === "create") {
      after = mutation.head;
      bases.push(mutation.base);
      edits = mutation.edits;
    } else if (before) {
      switch (mutation.kind) {
        case "replace": {
          if (before.summary.archived || !equalJson(mutation.head.summary.archived, before.summary.archived) ||
              !equalJson(mutation.head.summary.origin, before.summary.origin) || request.writes?.length) invalid("replace scope");
          const { branchId, head } = mutation;
          projects.push({ id: branchId, value: replacementBranch(before, branchId, head.summary.updated) });
          createdProjectId = branchId;
          after = head;
          bases.push(mutation.base);
          edits = mutation.edits;
          break;
        }
        case "append": {
          const { edit, updated, refs, summary, branchId } = mutation;
          if (edit.baseId !== before.baseId || edit.parent !== before.headEditId || edit.position !== before.cursor + 1 ||
              (before.headEditId !== before.latestEditId) !== (branchId !== undefined)) invalid("append linkage");
          if (edit.meta?.title && (edit.meta.title.before !== before.summary.title ||
              (summary?.title !== undefined && summary.title !== edit.meta.title.after))) invalid("append title change");
          if (branchId !== undefined) {
            const latest = navigateProject(before, context, {});
            projects.push({ id: branchId, value: copyHead(latest, before, branchId, updated, " · 历史分支") });
            createdProjectId = branchId;
          }
          const title = edit.meta?.title?.after ?? summary?.title ?? before.summary.title;
          after = {
            ...applyRefs(before, refs), summary: { ...before.summary, ...summary, title, updated },
            cursor: edit.position, headEditId: edit.nodeId, latestEditId: edit.nodeId,
            generation: nextNumber(before.generation), revision: nextNumber(before.revision),
            blockRevision: edit.blocks.length ? nextNumber(before.blockRevision) : before.blockRevision,
          };
          edits = [edit];
          break;
        }
        case "move": {
          if (mutation.cursor === before.cursor) {
            if (mutation.blocksChanged) invalid("move block effects");
            break;
          }
          const moved = navigateProject(before, context, cursorTarget(mutation)!);
          after = { ...moved, summary: { ...moved.summary, updated: mutation.updated }, generation: nextNumber(before.generation) };
          break;
        }
        case "update": {
          const merged = applyRefs(before, mutation.refs);
          const summary = { ...before.summary, ...mutation.summary };
          if (!equalJson(merged, before) || !equalJson(summary, before.summary)) {
            after = { ...merged, summary: { ...summary, updated: mutation.updated }, generation: nextNumber(before.generation) };
          }
          break;
        }
        case "copy": {
          let from = before;
          if (mutation.at === "latest" && before.headEditId !== before.latestEditId) {
            from = navigateProject(before, context, {});
          }
          projects.push({ id: mutation.id, value: copyHead(from, before, mutation.id, mutation.updated, " · 副本") });
          createdProjectId = mutation.id;
          break;
        }
        case "delete":
          after = null;
          break;
        case "none":
          break;
      }
    }
    if (after !== before) projects.push({ id: request.projectId, value: after });
    for (const { value } of projects) if (value) assertProjectHead(value);
    if (before && after) checkWorkflowProjectWrite(request, context, before, after);
    checkReceivedPayloads(request, context, after, before);
    checkGenerations(before, after);
  } catch (error) {
    return { result: { status: "invalid", message: error instanceof Error ? error.message : String(error) } };
  }
  const receipt: ProjectCommitReceipt = {
    id: projectReceiptId(request.projectId, request.opId),
    projectId: request.projectId, opId: request.opId, requestDigest: digest,
    before: before && projectHeadToken(before), after: after && projectHeadToken(after),
    ...(createdProjectId !== undefined && { createdProjectId }),
    ...(request.result !== undefined && { result: request.result }),
  };
  return { result: { status: "committed", receipt }, projects, bases, edits, payloads: request.payloads ?? [], writes: request.writes ?? [] };
}


