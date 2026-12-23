import {
  readHistoryEntryMeta, type HistoryEntryMeta, type PartChange,
  type SceneEditSnapshot, type SceneHistorySnapshot, type ScenePart, type ScenePatch, type WorkflowSceneState,
} from "../../../packages/core/src/index.ts";
import { readPartChange } from "../../../packages/core/src/parts.ts";
import { workflowRootScope } from "../../../packages/core/src/workflow.ts";
import { readShellLock, readWorkflowScopeLock } from "../../../packages/core/src/workflowPlanning.ts";
import { type InspectionSettings } from "../../../packages/project-file/src/inspection.ts";
import { storedSourceFormats, type StoredSourceFormat } from "../../../packages/project-file/src/sourceFormat.ts";
import { isProjectWorkflowMode, type ProjectWorkflowMode, type ReferenceAsset } from "../../../packages/project-file/src/referenceAssets.ts";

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
export type RefPatch = Partial<ProjectRefs>;
export type UpdatedProject = { updated: number; summary?: SummaryPatch; refs?: RefPatch };
export type ProjectMutation =
  | ({ kind: "create" } & ProjectHistoryRows)
  | ({ kind: "replace"; branchId: string } & ProjectHistoryRows)
  | ({ kind: "append"; edit: ProjectEdit; branchId?: string } & UpdatedProject)
  | { kind: "move"; cursor: number; blocksChanged: boolean; updated: number }
  | ({ kind: "update" } & UpdatedProject)
  | { kind: "copy"; id: string; updated: number; at?: "current" | "latest" }
  | { kind: "delete" }
  | { kind: "none" };

export type DomainStore = "agentReceipts" | "workflowRuns" | "workflowReceipts" | "workflowArchives";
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


const AIR = "minecraft:air";
const refKinds = { sourceId: "source", assetsId: "assets", programStateId: "programState", inspectionId: "inspection", referenceAssetsId: "referenceAssets" } as const;
const refNames = Object.keys(refKinds) as (keyof ProjectRefs)[];
const requiredRefs = refNames.filter(key => key !== "referenceAssetsId");
const summaryNames = ["title", "size", "expandable", "sourceFormat", "origin", "archived", "workflowMode"] as const;
const tokenNames = ["generation", "baseId", "headEditId", "revision"] as const;
const blockStatePattern = /^[a-z0-9_.-]+:[a-z0-9_./-]+(?:\[[^=[\],\s]+=[^=[\],\s]+(?:,[^=[\],\s]+=[^=[\],\s]+)*\])?$/u;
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

export async function hashProjectCommit(encoded: string) {
  const bytes = encoder.encode(encoded);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return { digest: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join(""), bytes: bytes.byteLength };
}

export async function projectCommitDigest(encoded: string): Promise<string> {
  return (await hashProjectCommit(encoded)).digest;
}

export function workflowGuardOf(value: unknown): ActiveWorkflowState | undefined {
  if (!record(value) || !record(value.run)) return;
  const { runId, runVersion } = value.run;
  if (!id(runId) || !integer(runVersion, 1)) invalid("workflow run");
  return { runId, runVersion, archived: value.archived === true };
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

export function truncateProjectTitleForSuffix(title: string, suffix: string) {
  return title.slice(0, 1024 - suffix.length).replace(/[\uD800-\uDBFF]$/u, "");
}

export const strictReplicationWriteError = "This project is in strict replication mode. Use the workflow gates or ask the user to switch to free mode.";

// Shared v2 field decoders for the frozen wire compatibility vectors.
export const legacyFields = { checkJsonText, checkSummary, fields, id, integer, invalid, record, ref, refKinds, refNames, tokenNames };
