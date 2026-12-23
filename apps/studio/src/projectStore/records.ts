import { type ByteSource, MAX_V6_REFERENCE_DEPTH } from "../../../../packages/project-file/src/v6Container.ts";
import {
  MAX_V6_IO_BYTES, canonicalJsonBytes, checkRecordRawLength, compareBytes, hashOrderedChunks, MAX_V6_RECORD_BYTES,
  parseCanonicalJson, recordRef, sameRecordRef, byteView, createV6Sha256, decodeRecord, decodeRecordHeader, encodeRecord,
  hashToBytes, maxRecordRawBytes, V6_RECORD_HEADER_BYTES, isDirectoryRecordType, MAX_V6_SMALL_RECORD_BYTES, sha256Hex,
  hashRecord, type Hash, type RecordRef, type DataRecord, type RecordHeader, type RecordReader,
} from "../../../../packages/project-file/src/v6Records.ts";
import { storedSourceFormats } from "../../../../packages/project-file/src/sourceFormat.ts";
import { isV6HistoryId, type V6ProjectManifest } from "../../../../packages/project-file/src/v6Manifest.ts";
import {
  V6_SIDE_DATA_TYPE, readV6SideJson, readV6SideRefs, V6_SIDE_REF_TABLE_TYPE, writeV6SideBytes, writeV6SideJson,
  writeV6SideRefs, MAX_V6_SIDE_JSON_VALUES, openV6SideBytes, V6_SIDE_CHUNK_BYTES, type InternSideRecord,
} from "../../../../packages/project-file/src/v6SideRecords.ts";
import {
  toProjectJson, type ActiveWorkflowState, type ProjectCreationKey, type ProjectHeadToken, type ProjectSideCheck,
  type ProjectSummaryFields, type ProjectWriteOrigin, type ProjectMutation, type ProjectSideWrite,
} from "../projectPersistenceProtocol.ts";
import {
  CHECKPOINT_HISTORY_BYTES, CHECKPOINT_HISTORY_STEPS, assertHistoryVersion, type ColdMovePlan, type HistoryPoint,
  type ReplaySource,
} from "../../../../packages/core/src/historyReplay.ts";
import {
  HistoryStep, applyStepPages, applyStepMetadata, baseHistoryMetadata, readHistoryEntryMeta, sameWorkflowRef,
  freezeHistoryValue, historyToken, exportWorkflowState, utf8Length, type StepPage, type HistoryMetadata,
  type WorkflowStateRef,
} from "../../../../packages/core/src/historySteps.ts";
import {
  readV6HistoryCheckpoint, readV6HistoryStep, V6_HISTORY_CHECKPOINT, V6_HISTORY_STEP, DEFAULT_V6_HISTORY_WORKING_BYTES,
  type ReadHistoryWorkflow, type V6HistoryCheckpoint, type V6HistoryReadOptions,
} from "../../../../packages/project-file/src/v6History.ts";
import type { SceneBlock, SceneHistorySnapshot } from "../../../../packages/core/src/index.ts";
import {
  readPartChange, samePart, clonePart, type Position, type ScenePart, type PartChange,
} from "../../../../packages/core/src/parts.ts";
import {
  SCENE_PAGE_SIZE, SCENE_PAGE_VOLUME, scenePageCoordsFromKey, scenePageKey, scenePagePosition, scenePageNeighbor,
  type ReadonlyScenePage, type ScenePageCoords, type SceneQueryRevision,
} from "../../../../packages/core/src/renderProtocol.ts";
import { ownScenePage, ScenePage } from "../../../../packages/core/src/scenePage.ts";
import { sameHistoryPage, ScenePageRoot, type Stop } from "../../../../packages/core/src/scenePageRoot.ts";
import { AIR, encodeBlock } from "../../../../packages/core/src/sceneValues.ts";
import type { WorkflowSize, WorkflowSceneState } from "../../../../packages/core/src/workflow.ts";
import { axes, workflowExtents, sameWorkflowValue, type Extents } from "../../../../packages/core/src/workflowGeometry.ts";
import {
  createPageReader, writeOrderedPageDirectory, writePage, type DecodedPage, type InternPageRecord,
  type PageDirectoryEntry, type PageResidentOptions,
} from "../../../../packages/project-file/src/pageCodec.ts";
import { checkGuideParents } from "../../../../packages/core/src/workflowPlanning.ts";
import { validateWorkflowSceneState } from "../../../../packages/core/src/workflowScene.ts";
import {
  readV6ProjectNamedParts, writeV6ProjectNamedParts, type V6ProjectHistoryOptions,
} from "../../../../packages/project-file/src/v6ProjectHistory.ts";
import {
  createWorkflowIndexWriter, readWorkflowIndex, type InternWorkflowRecord, type WorkflowRecordLookup,
} from "../../../../packages/project-file/src/v6Workflow.ts";
import {
  readV6ProjectAssets, writeV6ProjectAssets, portableReferenceAsset, type ReadV6ProjectAssets, type V6ProjectAssetRefs,
  type V6ProjectAssetsInput, type V6ProjectAssetsOptions, type WriteV6ProjectAssetsOptions, readV6ProjectRecipeItem,
} from "../../../../packages/project-file/src/v6ProjectAssets.ts";
import {
  readProjectSlots, writeProjectSlots, type ProjectSlotInput, type ProjectSlotOptions, type ProjectSlots,
} from "../../../../packages/project-file/src/v6ProjectSlots.ts";
import {
  decodeReferenceBase64, maxReferenceBytes, readReferenceAssets, referenceAssetMetadata, isProjectWorkflowMode,
  type ReferenceAsset,
} from "../../../../packages/project-file/src/referenceAssets.ts";
import type { StoredAgentReceipt } from "./agentWrites.ts";
import type { ExecutionReceipt, ExecutionRow } from "../workflowExecutionStorage.ts";
import {
  isVoxelAir, isVoxelFaceVisible, VOXEL_DIRECTIONS, voxelFaceNeighborDirection, type VoxelShape,
} from "../voxelFaces.ts";
import { measurementVoxelShapeV1 } from "../fallbackVoxelGeometry.ts";
import type { SceneHead } from "../../../../packages/core/src/sceneOverlay.ts";
import { maxHistoryBlockRows, maxHistoryBytes, maxHistorySteps } from "../../../../packages/project-file/src/archive.ts";
import type { ProjectRecordDraftCopySourceProof } from "./edits.ts";
import type { PortableRecipe } from "../../../../packages/project-file/src/index.ts";
import { candidateEntityBudget, copyCandidateObject, encodeCandidateChanges, materializeCandidateBytes } from "./workflowCandidateCodec.ts";
import {
  assertCandidateMarkers, candidateBindings, candidateBodyLimit, candidateTableLimit, chargeCandidatePayload,
  openCandidatePayload, openCandidatePayloadSource, projectWorkflowCandidatePayloads, restoreCandidateBindings,
  type CandidateCodec, type EncodedCandidate, type OpenCandidate,
} from "./workflowCandidatePayloads.ts";
import { encodeCandidateOwnership, ownershipBudget, readOwnershipHeader, type OwnershipBudget } from "./workflowOwnershipCodec.ts";

export type ProjectRecordRef<T extends number> = RecordRef & Readonly<{ type: T }>;
type SideRef = ProjectRecordRef<10>;
type Size = Readonly<WorkflowSize>;
type Awaitable<T> = T | Promise<T>;
type StoreSummary = Readonly<Omit<ProjectSummaryFields, "size" | "origin"> & {
  size: Readonly<ProjectSummaryFields["size"]>; origin?: Readonly<NonNullable<ProjectSummaryFields["origin"]>>;
}>;

export type Expected = Readonly<ProjectHeadToken & {
  cursor: number; latestEditId: string | null; blockRevision: number;
  /** Type-2 page directory at the selected cursor. */
  root: Hash;
}>;

export type ProjectHeadRefs = Readonly<{
  current: ProjectRecordRef<2>; base: ProjectRecordRef<2>;
  /** Retained latest path node (including redo) and selected path node, respectively. */
  tip: SideRef | null; cursorNode: SideRef | null; parts: SideRef | null; workflow: SideRef | null; baseMetadata: SideRef;
  /** Direct compact role map. Its nested 2A references retain their original types. */
  attachments: ProjectRecordRef<10> | null;
}>;

export type ProjectHead = Expected & Readonly<{
  formatVersion: 3; id: string; summary: StoreSummary; latestVersion: number; lineage: string; baseRoot: Hash;
  /** Most recent retained checkpoint. Older checkpoints are referenced by path nodes. */
  checkpoint: ProjectRecordRef<7> | null; refsDigest: Hash; refs: ProjectHeadRefs;
}>;

/** Physical row for a deleted project. The live read and receipt after-token are null. */
export type ProjectTombstone = Readonly<{
  formatVersion: 3; kind: "tombstone"; id: string; generation: number; tombstone: SideRef;
}>;

/** Lease expiry is Unix epoch time in milliseconds. Renewals preserve all three identities. */
export type Stage = Readonly<{ stageId: string; projectId: string; opId: string; expiresAt: number }>;
/** Output of sealProjectStage. Its root addresses the staged set and its delta names a staged type-10 record. */
export type Seal = ProjectStageSeal;

export type MutationRef =
  | Readonly<{ kind: "create"; snapshot: SideRef }>
  | Readonly<{ kind: "replace"; snapshot: SideRef; branchId: string }>
  | Readonly<{ kind: "append"; step: ProjectRecordRef<6>; path: SideRef; intent: SideRef; branchId?: string }>
  | Readonly<{ kind: "move"; cursor: number; path: SideRef | null; blocksChanged: boolean; updated: number }>
  | Readonly<{ kind: "update"; intent: SideRef }>
  | Readonly<{ kind: "copy"; id: string; at: "current" | "latest"; updated: number }>
  | Readonly<{ kind: "delete"; tombstone: SideRef }>
  | Readonly<{ kind: "none" }>;

/** Canonical JSON descriptors in type-10 records, interpreted by role and formatVersion. */
export type ProjectBaseMetadata = Readonly<{
  formatVersion: 3; kind: "baseMetadata"; title: string; origin: readonly [number, number, number]; parts: SideRef | null;
  workflow: SideRef | null;
}>;

/** Independent create/replace input. Verify the claimed counters against the imported chain. */
export type ProjectSnapshotIntent = Readonly<{
  formatVersion: 3; kind: "snapshot"; baseId: string; lineage: string; summary: StoreSummary; cursor: number;
  latestVersion: number; revision: number; blockRevision: number; base: ProjectRecordRef<2>; tip: SideRef | null;
  cursorNode: SideRef | null; checkpoint: ProjectRecordRef<7> | null; baseMetadata: SideRef;
  attachments: ProjectRecordRef<10> | null;
}>;

export type ProjectSizeIntent =
  | Readonly<{ kind: "keep" }>
  | Readonly<{ kind: "grow" | "resize"; before: StoreSummary["size"]; after: StoreSummary["size"] }>;

export type ProjectEditIntent = Readonly<{
  formatVersion: 3; kind: "editIntent"; updated: number; summary?: Readonly<Partial<Omit<StoreSummary, "updated" | "size">>>;
  /** Omitted preserves the role map. Null clears it. A reference replaces it. */
  attachments?: ProjectRecordRef<10> | null; size: ProjectSizeIntent;
  /** Claimed inputs to the live scope/growth check. The trusted entrypoint supplies authority separately. */
  permissions: Readonly<{
    selectionRevision: number;
    writeDomainRevision: number;
    /** Verified scope inputs by reference (range, mask, and eligibility evidence). */
    scope: SideRef;
  }> | null;
}>;

export type ProjectDeletion = Readonly<{ formatVersion: 3; kind: "delete"; projectId: string; opId: string; before: Expected; }>;
type Guard = Readonly<ActiveWorkflowState> | null;

export type Commit = Readonly<{
  formatVersion: 3; projectId: string; opId: string; digest: Hash; expected: Expected | null; seal: Seal;
  next: ProjectHead | ProjectTombstone;
  /** Null requires proof of no active run. An archived slot is not an active run. */
  guard: Guard;
  /** Set by the trusted Studio entrypoint and revalidated by the backend. */
  origin: ProjectWriteOrigin; sideChecks: readonly Readonly<ProjectSideCheck>[];
  /** Direct VSSJSN01 roots in sideChecks order, authenticated by prepareProjectRecordSides. */
  sideRefs: readonly ProjectRecordRef<typeof V6_SIDE_DATA_TYPE>[]; mutation: MutationRef;
  /** Creation idempotency has a separate key space and request digest. */
  creation?: Readonly<ProjectCreationKey>;
  /** Canonical JSON result record, at most MAX_PROJECT_RESULT_BYTES raw bytes. */
  result?: SideRef;
}>;

export type UnsignedProjectCommit = Omit<Commit, "digest" | "sideRefs"> & Pick<ProjectRecordSideInput, "sideRefs">;
export type ProjectDeltaInput = Pick<UnsignedProjectCommit, "formatVersion" | "projectId" | "opId" | "expected" | "mutation" | "sideChecks" | "sideRefs" | "result">;
export type ProjectDeltaDescriptor = ProjectDeltaInput & Readonly<{ kind: "delta" }>;

export type ProjectCommitReceipt = Readonly<{
  /** Canonical JSON text of [projectId, opId]. */
  id: string; projectId: string; opId: string; digest: Hash; before: Expected | null; after: Expected | null;
  /** Active slot state after the authorized atomic writes. */
  replayGuard: Guard; createdProjectId?: string; result?: SideRef;
}>;

export type ProjectCommitResult =
  | Readonly<{ status: "committed"; receipt: ProjectCommitReceipt }>
  | Readonly<{ status: "replayed"; receipt: ProjectCommitReceipt }>
  | Readonly<{ status: "conflict"; current: Expected | null }>
  | Readonly<{ status: "opIdReused" }>
  | Readonly<{ status: "invalid"; message: string }>;

export type StagedStats = Readonly<{
  liveBlocks: number; pages: number; visibleFaces: number; entityBytes: number; historyBytes: number; addedBytes: number;
  indexBytes: number; temporaryBytes: number; availableBytes: number | null;
}>;
export type LocalDecision = Readonly<{ ok: true }> |
  Readonly<{ ok: false; code: string; metric: string; actual: number; limit: number }>;

/**
 * Authenticated local store. All records have a global hash key. Mark from all
 * heads, redo, backups, recovery, staging, exports and reader pins. Recheck
 * generations/leases before sweeping. Keep stage totals independent of file limits.
 */
export interface ProjectRecordStore {
  readHead(id: string): Promise<ProjectHead | null>;
  /** Verified raw payloads in caller order, with duplicate requests preserved. */
  getRecords(refs: readonly RecordRef[], pin: string): Promise<readonly Uint8Array[]>;
  /** Each element is the 56-byte v6 header followed by its stored bytes. The IPC length prefix stays in the bridge. */
  stage(lease: Stage, records: readonly Uint8Array[]): Promise<void>;
  seal(lease: Stage, delta: Hash): Promise<Seal>;
  /** CAS, authorization, staged-set and side-row checks, head(s), and receipt share one transaction. */
  commit(input: Commit): Promise<ProjectCommitResult>;
  /** Check read permission and replay guards before exposing the saved receipt. */
  receipt(projectId: string, opId: string): Promise<ProjectCommitReceipt | null>;
  pin(expected: Expected, projectId: string): Promise<string>;
  release(pin: string): Promise<void>;
  collect(maxRecords: number): Promise<number>;
}

export type ProjectRecovery =
  | Readonly<{ status: "confirmed"; receipt: ProjectCommitReceipt }>
  | Readonly<{ status: "superseded" }>
  | Readonly<{ status: "uncommitted" }>
  | Readonly<{ status: "opIdReused" }>
  | Readonly<{ status: "unknown" }>;

export type ProjectCreationReceipt = Readonly<ProjectCreationKey & { receipt: ProjectCommitReceipt }>;

/** Additional workflows may use this privileged adapter. Core commit and receipt checks are always mandatory. */
export interface ProjectRecordStoreExtension {
  renewStage(lease: Stage, expiresAt: number): Promise<Stage>;
  renewPin(pin: string): Promise<void>;
  /** Same verified record lookup shape as 2A WorkflowRecordLookup, scoped to a live pin. */
  getWorkflowRecord(hash: Hash, pin: string): Promise<Readonly<{ header: SideRef; raw: Uint8Array }>>;
  /** Compare the original binding, receipt and current guard under the caller's read authority. */
  recover(input: Commit): Promise<ProjectRecovery>;
  /** Query the independent creation key space after checking permission, even if the original row was deleted. */
  creationReceipt(key: Readonly<ProjectCreationKey>): Promise<ProjectCreationReceipt | Readonly<{ status: "opIdReused" }> | null>;
}

export const MAX_PROJECT_CONTROL_BYTES = 64 * 1024;
/** Must match the cap in stageProjectRecordSides and prepareProjectRecordSides. */
export const MAX_PROJECT_SIDE_SLOTS = 16;
export const MAX_PROJECT_RESULT_BYTES = 16 * 1024;
const sideRootHeaderBytes = 48; // VSSJSN01 tag, logical length, ordered payload digest.
const utf8 = new TextEncoder();
const commitDomain = utf8.encode("VSCOMMIT3");
const refsDomain = utf8.encode("VSHEADREF3");
const storeExpectedKeys = ["generation", "baseId", "headEditId", "revision", "cursor", "latestEditId", "blockRevision", "root"] as const;
const commitKeys = ["formatVersion", "projectId", "opId", "expected", "seal", "next", "guard", "origin", "sideChecks", "sideRefs", "mutation"] as const;
const commitOptionalKeys = ["creation", "result"] as const;
const receiptKeys = ["id", "projectId", "opId", "digest", "before", "after", "replayGuard"] as const;

function invalidStore(field: string): never {
  throw new TypeError(`Invalid v3 project ${field}`);
}

export function hasFields(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return required.every(key => Object.hasOwn(value, key)) && Reflect.ownKeys(value).every(key => {
    if (typeof key !== "string" || !required.includes(key) && !optional.includes(key)) return false;
    const property = Object.getOwnPropertyDescriptor(value, key);
    return property?.enumerable && "value" in property;
  });
}

export function plainArray(value: unknown, limit: number = Number.MAX_SAFE_INTEGER): value is unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > limit ||
      Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let i = 0; i < value.length; i++) {
    const property = Object.getOwnPropertyDescriptor(value, i);
    if (!property?.enumerable || !("value" in property)) return false;
  }
  return true;
}

export function isCounter(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0) && value >= min && value <= max;
}

export function isIdentifier(value: unknown, maxBytes = 512): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxBytes &&
    !/[\x00-\x1f\x7f-\x9f\uD800-\uDFFF]/u.test(value) && utf8.encode(value).length <= maxBytes;
}

export function isHash(value: unknown): value is Hash {
  return typeof value === "string" && value.length === 64 && !/[^0-9a-f]/u.test(value);
}

function nullableHistoryId(value: unknown): boolean { return value === null || isV6HistoryId(value); }

function reference<T extends number>(value: unknown, type: T, limit = Number.MAX_SAFE_INTEGER, minimum = 1): value is ProjectRecordRef<T> {
  if (!hasFields(value, ["type", "hash", "rawBytes"]) || value.type !== type || !isHash(value.hash) ||
      !isCounter(value.rawBytes, minimum) || value.rawBytes > limit) return false;
  checkRecordRawLength(type, value.rawBytes);
  return true;
}

function storeNullableRef<T extends number>(value: unknown, type: T): value is ProjectRecordRef<T> | null {
  return value === null || reference(value, type);
}

export function equalRef(left: RecordRef | null, right: RecordRef | null): boolean {
  return left === null || right === null ? left === right : sameRecordRef(left, right);
}

function expectedValues(value: Record<string, unknown>): boolean {
  const { generation, baseId, headEditId, revision, cursor, latestEditId, blockRevision, root } = value;
  if (!isCounter(generation, 1) || !isV6HistoryId(baseId) || !isCounter(cursor) || !isCounter(revision, cursor) ||
      !isCounter(blockRevision) || blockRevision > revision || !isHash(root)) return false;
  if (!nullableHistoryId(headEditId) || !nullableHistoryId(latestEditId) ||
      (cursor === 0) !== (headEditId === null) || cursor !== 0 && latestEditId === null) return false;
  return headEditId === latestEditId || revision - cursor >= 2;
}

export function isExpected(value: unknown): value is Expected { return hasFields(value, storeExpectedKeys) && expectedValues(value); }

export function projectHeadToken({ generation, baseId, headEditId, revision, cursor, latestEditId, blockRevision, root }: ProjectHead): Expected {
  return Object.freeze({ generation, baseId, headEditId, revision, cursor, latestEditId, blockRevision, root });
}

/** Exact extended CAS comparison, including null for absence. */
export function sameProjectExpected(left: Expected | null, right: Expected | null): boolean {
  return left === null || right === null ? left === right : storeExpectedKeys.every(key => left[key] === right[key]);
}

export function matchesProjectExpected(head: ProjectHead | null, token: Expected | null): boolean {
  return sameProjectExpected(head, token);
}

export function isStoreSummary(value: unknown): value is StoreSummary {
  if (!hasFields(value, ["title", "size", "updated"], ["expandable", "sourceFormat", "origin", "archived", "workflowMode"]) ||
      typeof value.title !== "string" || value.title.length === 0 || value.title.length > 1024 ||
      /[\uD800-\uDFFF]/u.test(value.title) || !isCounter(value.updated)) return false;
  if (!hasFields(value.size, ["width", "height", "length"]) || !Object.values(value.size).every(axis => isCounter(axis, 1))) return false;
  if (Object.hasOwn(value, "expandable") && typeof value.expandable !== "boolean" ||
      Object.hasOwn(value, "archived") && typeof value.archived !== "boolean") return false;
  if (Object.hasOwn(value, "sourceFormat") && !storedSourceFormats.some(format => format === value.sourceFormat) ||
      Object.hasOwn(value, "workflowMode") && value.workflowMode !== "free" && value.workflowMode !== "strict_replication") return false;
  return !Object.hasOwn(value, "origin") || hasFields(value.origin, ["projectId", "revision"]) &&
    isIdentifier(value.origin.projectId) && isCounter(value.origin.revision);
}

function headRefs(value: unknown): value is ProjectHeadRefs {
  return hasFields(value, ["current", "base", "tip", "cursorNode", "parts", "workflow", "baseMetadata", "attachments"]) &&
    reference(value.current, 2) && reference(value.base, 2) &&
    storeNullableRef(value.tip, 10) && storeNullableRef(value.cursorNode, 10) &&
    storeNullableRef(value.parts, 10) && storeNullableRef(value.workflow, 10) &&
    reference(value.baseMetadata, 10) && storeNullableRef(value.attachments, 10);
}

/** Hash canonical {checkpoint,refs}, including null slots and the raw length of each reference. */
export function projectHeadRefsDigest(checkpoint: ProjectHead["checkpoint"], refs: ProjectHeadRefs): Hash {
  if (!storeNullableRef(checkpoint, 7) || !headRefs(refs)) invalidStore("head references");
  return hashOrderedChunks([refsDomain, canonicalJsonBytes({ checkpoint, refs })]);
}

function pathCounters(head: ProjectHead): boolean {
  const { latestVersion, cursor, revision, latestEditId, headEditId, root, baseRoot, refs } = head;
  const atTip = cursor === latestVersion;
  return isCounter(latestVersion, cursor) && latestVersion <= revision - Number(!atTip) &&
    (latestVersion === 0) === (latestEditId === null) && atTip === (latestEditId === headEditId) &&
    (latestVersion === 0) === (refs.tip === null) && (cursor === 0) === (refs.cursorNode === null) &&
    atTip === (refs.tip?.hash === refs.cursorNode?.hash) && (!atTip || equalRef(refs.tip, refs.cursorNode)) &&
    (cursor !== 0 || root === baseRoot);
}

export function assertProjectHead(value: unknown): asserts value is ProjectHead {
  if (!hasFields(value, [...storeExpectedKeys, "formatVersion", "id", "summary", "latestVersion", "lineage", "baseRoot", "checkpoint", "refsDigest", "refs"]) ||
      value.formatVersion !== 3 || !isIdentifier(value.id) || !expectedValues(value) || !isStoreSummary(value.summary) ||
      !isIdentifier(value.lineage) || !isHash(value.baseRoot) || !isHash(value.refsDigest) ||
      !storeNullableRef(value.checkpoint, 7) || !headRefs(value.refs)) invalidStore("head");
  if (value.root !== value.refs.current.hash || value.baseRoot !== value.refs.base.hash ||
      value.root === value.baseRoot && !equalRef(value.refs.current, value.refs.base) ||
      !pathCounters(value as unknown as ProjectHead) ||
      value.refsDigest !== projectHeadRefsDigest(value.checkpoint, value.refs)) invalidStore("head binding");
}

function checkGuard(value: unknown): asserts value is Guard {
  if (value === null) return;
  if (!hasFields(value, ["runId", "runVersion"], ["archived"]) || !isIdentifier(value.runId) ||
      !isCounter(value.runVersion, 1) || Object.hasOwn(value, "archived") && typeof value.archived !== "boolean") invalidStore("workflow guard");
}

function checkCreation(value: unknown): asserts value is ProjectCreationKey {
  if (!hasFields(value, ["opId", "requestDigest"]) || typeof value.opId !== "string" || value.opId.length === 0 ||
      value.opId.length > 128 || /[^A-Za-z0-9._:-]/u.test(value.opId) || !isHash(value.requestDigest)) invalidStore("creation binding");
}

export function assertProjectStage(value: unknown): asserts value is Stage {
  if (!hasFields(value, ["stageId", "projectId", "opId", "expiresAt"]) || !isIdentifier(value.stageId) ||
      !isIdentifier(value.projectId) || !isIdentifier(value.opId) || !isCounter(value.expiresAt, 1)) invalidStore("stage");
}

export function assertProjectSeal(value: unknown): asserts value is Seal {
  if (!hasFields(value, ["stageId", "root", "delta", "count", "bytes"]) || !isIdentifier(value.stageId) ||
      !isHash(value.root) || !isHash(value.delta) || !isCounter(value.count, 1) || !isCounter(value.bytes, 1) ||
      value.bytes < value.count || BigInt(value.bytes) > BigInt(value.count) * BigInt(MAX_V6_RECORD_BYTES)) invalidStore("seal");
}

function checkMutation(value: unknown): asserts value is MutationRef {
  if (typeof value !== "object" || value === null) invalidStore("mutation");
  const kind = Object.getOwnPropertyDescriptor(value, "kind")?.value;
  switch (kind) {
    case "create":
      if (hasFields(value, ["kind", "snapshot"]) && reference(value.snapshot, 10)) return;
      break;
    case "replace":
      if (hasFields(value, ["kind", "snapshot", "branchId"]) && reference(value.snapshot, 10) && isIdentifier(value.branchId)) return;
      break;
    case "append":
      if (hasFields(value, ["kind", "step", "path", "intent"], ["branchId"]) && reference(value.step, 6) &&
          reference(value.path, 10) && reference(value.intent, 10) &&
          (!Object.hasOwn(value, "branchId") || isIdentifier(value.branchId))) return;
      break;
    case "move":
      if (hasFields(value, ["kind", "cursor", "path", "blocksChanged", "updated"]) && isCounter(value.cursor) &&
          storeNullableRef(value.path, 10) && (value.cursor === 0) === (value.path === null) &&
          typeof value.blocksChanged === "boolean" && isCounter(value.updated)) return;
      break;
    case "update":
      if (hasFields(value, ["kind", "intent"]) && reference(value.intent, 10)) return;
      break;
    case "copy":
      if (hasFields(value, ["kind", "id", "at", "updated"]) && isIdentifier(value.id) &&
          (value.at === "current" || value.at === "latest") && isCounter(value.updated)) return;
      break;
    case "delete":
      if (hasFields(value, ["kind", "tombstone"]) && reference(value.tombstone, 10)) return;
      break;
    case "none":
      if (hasFields(value, ["kind"])) return;
      break;
  }
  invalidStore("mutation");
}

function sideCheck(value: unknown, projectId: string): value is ProjectSideCheck {
  if (hasFields(value, ["store", "id", "runVersion"]) && value.store === "workflowRuns") {
    return value.id === projectId && (value.runVersion === null || isCounter(value.runVersion, 1));
  }
  if (!hasFields(value, ["store", "id", "generation"]) || !isIdentifier(value.id, 8192) || value.generation !== null) return false;
  if (value.store === "workflowArchives") return isIdentifier(value.id);
  if (value.store !== "agentReceipts" && value.store !== "workflowReceipts") return false;
  let key: unknown;
  try {
    key = JSON.parse(value.id);
  } catch {
    return false;
  }
  const agent = value.store === "agentReceipts";
  return Array.isArray(key) && key.length === (agent ? 3 : 2) &&
    key[0] === projectId && key.slice(1).every(part => isIdentifier(part, agent ? 768 : 512)) && value.id === JSON.stringify(key);
}

function checkSides(checks: unknown, refs: unknown, projectId: string, kind: MutationRef["kind"], guard: Guard) {
  if (!plainArray(checks, MAX_PROJECT_SIDE_SLOTS) || !plainArray(refs, MAX_PROJECT_SIDE_SLOTS) || checks.length !== refs.length) invalidStore("side slots");
  if (checks.length && (kind === "create" || kind === "replace" || kind === "delete")) invalidStore("side write target");
  const keys = new Set<string>();
  const hashes = new Set<Hash>();
  let hasRun = false;
  let needsRun = false;
  for (const [slot, check] of checks.entries()) {
    const ref = refs[slot];
    if (!sideCheck(check, projectId) || !reference(ref, V6_SIDE_DATA_TYPE) || ref.rawBytes < sideRootHeaderBytes) invalidStore("side slot");
    if (check.store === "workflowRuns" && guard !== null && check.runVersion !== guard.runVersion) invalidStore("side run guard");
    const key = JSON.stringify([check.store, check.id]);
    if (keys.has(key) || hashes.has(ref.hash)) invalidStore("duplicate side slot");
    keys.add(key);
    hashes.add(ref.hash);
    hasRun ||= check.store === "workflowRuns";
    needsRun ||= check.store === "workflowReceipts" || check.store === "workflowArchives";
  }
  if (needsRun && !hasRun) invalidStore("side run binding");
}

function advances(before: number, after: number): boolean { return after - before === 1; }

// Full successor fields (cursor, path, counters and geometry) come from deriveProjectRecordHeads.
function checkAppend(next: ProjectHead, before: Expected, mutation: Extract<MutationRef, { kind: "append" }>, id: string) {
  if (!advances(before.cursor, next.cursor) || !advances(before.generation, next.generation) ||
      !advances(before.revision, next.revision) || next.cursor !== next.latestVersion || next.headEditId === before.headEditId ||
      next.latestEditId === before.latestEditId || !equalRef(mutation.path, next.refs.tip) ||
      (before.headEditId !== before.latestEditId) !== (mutation.branchId !== undefined) ||
      mutation.branchId === id || next.blockRevision - before.blockRevision < 0 ||
      next.blockRevision - before.blockRevision > 1 ||
      next.blockRevision === before.blockRevision && next.root !== before.root) invalidStore("append counters or path");
}

function checkMove(next: ProjectHead, before: Expected, mutation: Extract<MutationRef, { kind: "move" }>) {
  if (next.cursor !== mutation.cursor || next.latestEditId !== before.latestEditId || !equalRef(next.refs.cursorNode, mutation.path)) invalidStore("move path");
  if (mutation.cursor === before.cursor) {
    if (mutation.blocksChanged || !sameProjectExpected(next, before)) invalidStore("unchanged move");
    return;
  }
  if (!advances(before.generation, next.generation) || !advances(before.revision, next.revision) ||
      next.headEditId === before.headEditId || next.summary.updated !== mutation.updated ||
      next.blockRevision - before.blockRevision !== Number(mutation.blocksChanged) ||
      !mutation.blocksChanged && next.root !== before.root) invalidStore("move counters");
}

function checkLiveTransition(input: UnsignedProjectCommit, next: ProjectHead, before: Expected | null) {
  const { mutation, projectId } = input;
  if (next.id !== projectId) invalidStore("next project identity");
  if (mutation.kind === "create") {
    if (before !== null || next.generation !== 1 || input.guard !== null) invalidStore("creation target");
    return;
  }
  if (before === null) invalidStore("missing expected head");
  if (mutation.kind === "replace") {
    if (!advances(before.generation, next.generation) || next.baseId === before.baseId ||
        mutation.branchId === projectId) invalidStore("replace target");
    return;
  }
  if (next.baseId !== before.baseId) invalidStore("base identity");
  switch (mutation.kind) {
    case "append":
      checkAppend(next, before, mutation, projectId);
      break;
    case "move":
      checkMove(next, before, mutation);
      break;
    case "update":
      if (!sameProjectExpected(next, { ...before, generation: next.generation }) ||
          next.generation !== before.generation && !advances(before.generation, next.generation)) invalidStore("update counters");
      break;
    case "copy":
      if (mutation.id === projectId || !sameProjectExpected(next, before)) invalidStore("copy target");
      break;
    case "none":
      if (!sameProjectExpected(next, before)) invalidStore("unchanged head");
      break;
  }
}

function checkNext(input: UnsignedProjectCommit) {
  const { mutation, next, projectId, expected: before } = input;
  if (mutation.kind === "delete") {
    const value: unknown = next;
    if (!hasFields(value, ["formatVersion", "kind", "id", "generation", "tombstone"]) ||
        value.formatVersion !== 3 || value.kind !== "tombstone" || value.id !== projectId || before === null ||
        !isCounter(value.generation, 1) || !advances(before.generation, value.generation) ||
        !reference(value.tombstone, 10) || !equalRef(value.tombstone, mutation.tombstone)) invalidStore("tombstone");
    return;
  }
  assertProjectHead(next);
  checkLiveTransition(input, next, before);
}

function checkCommit(value: unknown, signed: true): asserts value is Commit;
function checkCommit(value: unknown, signed: false): asserts value is UnsignedProjectCommit;
function checkCommit(value: unknown, signed: boolean) {
  const required = signed ? [...commitKeys, "digest"] : commitKeys;
  if (!hasFields(value, required, commitOptionalKeys) || value.formatVersion !== 3 ||
      !isIdentifier(value.projectId) || !isIdentifier(value.opId) || signed && !isHash(value.digest) ||
      (value.expected !== null && !isExpected(value.expected))) invalidStore("commit");
  if (value.origin !== "user" && value.origin !== "agent" && value.origin !== "workflow") invalidStore("write origin");
  checkGuard(value.guard);
  assertProjectSeal(value.seal);
  checkMutation(value.mutation);
  checkSides(value.sideChecks, value.sideRefs, value.projectId, value.mutation.kind, value.guard);
  if (Object.hasOwn(value, "creation")) {
    checkCreation(value.creation);
    if (value.mutation.kind !== "create") invalidStore("creation mutation");
  }
  if (Object.hasOwn(value, "result") && !reference(value.result, 10, MAX_PROJECT_RESULT_BYTES)) invalidStore("result reference");
  checkNext(value as unknown as UnsignedProjectCommit);
}

function freeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function controlBytes(value: unknown): Uint8Array {
  const bytes = canonicalJsonBytes(value);
  if (bytes.length > MAX_PROJECT_CONTROL_BYTES) invalidStore("control byte limit");
  return bytes;
}

function readControl(bytes: Uint8Array): unknown {
  if (!(bytes instanceof Uint8Array) || bytes.length > MAX_PROJECT_CONTROL_BYTES) invalidStore("control byte limit");
  return parseCanonicalJson(bytes);
}

/**
 * SHA-256(ASCII VSCOMMIT3 || canonical JSON). The logical object drops digest
 * and seal.stageId only. The transport control has both fields and never carries
 * expiresAt, compressed bytes, frame order/size, or container offsets.
 */
function logicalDigest(
  { digest: _digest, seal: { stageId: _stageId, ...seal }, ...request }: UnsignedProjectCommit & { digest?: Hash },
): Hash {
  return hashOrderedChunks([commitDomain, controlBytes({ ...request, seal })]);
}

/** Make an immutable signed control and leave the caller's object intact. */
export function prepareProjectCommit(input: UnsignedProjectCommit): Commit {
  const digest = projectCommitDigest(input);
  return decodeProjectCommit(controlBytes({ ...input, digest }));
}

export function projectCommitDigest(input: UnsignedProjectCommit): Hash {
  checkCommit(input, false);
  return logicalDigest(input);
}

export function encodeProjectCommit(input: Commit): Uint8Array {
  checkCommit(input, true);
  if (logicalDigest(input) !== input.digest) invalidStore("commit digest");
  return controlBytes(input);
}

/** Take ownership before yielding. Persist these exact bytes once the head CAS succeeds. */
export function captureProjectCommit(input: Commit) {
  const control = encodeProjectCommit(input);
  return { control, commit: freeze(readControl(control) as Commit) };
}

export function decodeProjectCommit(bytes: Uint8Array): Commit {
  const value = readControl(bytes);
  checkCommit(value, true);
  if (logicalDigest(value) !== value.digest) invalidStore("commit digest");
  return freeze(value);
}

/** Projection stored as canonical type-10 raw JSON. It has no seal, next, or commit digest. */
export function projectDeltaDescriptor(input: ProjectDeltaInput): ProjectDeltaDescriptor {
  const { formatVersion, projectId, opId, expected, mutation, sideChecks, sideRefs, result } = input;
  return { formatVersion, kind: "delta", projectId, opId, expected, mutation, sideChecks, sideRefs,
    ...(result !== undefined && { result }) };
}

/** Generate the delta before creating a seal. Its final hash uses the ordinary type-10 record domain. */
export function projectDeltaBytes(input: ProjectDeltaInput): Uint8Array { return controlBytes(projectDeltaDescriptor(input)); }

/** Use only the verified raw payload of the staged type-10 record named by the seal. */
export function matchesProjectDelta(input: Commit, raw: Uint8Array): boolean {
  return raw.length <= MAX_PROJECT_CONTROL_BYTES && recordRef(10, raw).hash === input.seal.delta &&
    compareBytes(raw, projectDeltaBytes(input)) === 0;
}

function checkReceipt(value: unknown): asserts value is ProjectCommitReceipt {
  if (!hasFields(value, receiptKeys, ["createdProjectId", "result"]) ||
      !isIdentifier(value.projectId) || !isIdentifier(value.opId) || !isHash(value.digest) ||
      value.id !== JSON.stringify([value.projectId, value.opId]) ||
      (value.before !== null && !isExpected(value.before)) || (value.after !== null && !isExpected(value.after)) ||
      (value.before === null && value.after === null) ||
      (Object.hasOwn(value, "createdProjectId") && (!isIdentifier(value.createdProjectId) || value.createdProjectId === value.projectId)) ||
      (Object.hasOwn(value, "result") && !reference(value.result, 10, MAX_PROJECT_RESULT_BYTES))) invalidStore("receipt");
  checkGuard(value.replayGuard);
}

export function encodeProjectCommitReceipt(receipt: ProjectCommitReceipt): Uint8Array {
  checkReceipt(receipt);
  return controlBytes(receipt);
}

export function decodeProjectCommitReceipt(bytes: Uint8Array): ProjectCommitReceipt {
  const value = readControl(bytes);
  checkReceipt(value);
  return freeze(value);
}

/** Compare normalized run slots. The live permission and slot reads belong to the transaction. */
export function sameProjectGuard(left: Guard, right: Guard): boolean {
  if (left === null || right === null) return left === right;
  return left.runId === right.runId && left.runVersion === right.runVersion && Boolean(left.archived) === Boolean(right.archived);
}

export function secondaryId({ mutation }: Commit) {
  return mutation.kind === "copy" ? mutation.id :
    mutation.kind === "append" || mutation.kind === "replace" ? mutation.branchId : undefined;
}

/** Bind a receipt returned across the desktop bridge to the submitted operation. */
export function matchesProjectReceipt(receipt: ProjectCommitReceipt, commit: Commit, replayGuard: Guard): boolean {
  const { next } = commit;
  const after = "kind" in next ? null : projectHeadToken(next);
  return receipt.id === JSON.stringify([commit.projectId, commit.opId]) &&
    receipt.projectId === commit.projectId && receipt.opId === commit.opId && receipt.digest === commit.digest &&
    sameProjectExpected(receipt.before, commit.expected) && sameProjectExpected(receipt.after, after) &&
    sameProjectGuard(receipt.replayGuard, replayGuard) && receipt.createdProjectId === secondaryId(commit) &&
    equalRef(receipt.result ?? null, commit.result ?? null);
}

/**
 * Seal set byte map for Rust, as implemented by sealProjectStage. Hash ASCII
 * VSSTAGE3 followed by one 38-byte row per unique hash in ascending hash-byte
 * order: hash32 at 0, type u16 LE at 32, rawBytes u32 LE at 34. The v6 record
 * hash domain is ASCII VSREC1 || type u16 LE || raw payload. Count rows and
 * sum rawBytes with checked arithmetic. Require the type-10 delta row to belong to the set.
 *
 * Commit control uses 2A canonical JSON in UTF-8, sorted by UTF-8 key bytes,
 * with exact field names, integer-only numbers, preserved array order, no BOM
 * and no whitespace. The digest is lowercase hex. No terminators follow any
 * domain prefix. Rust can serialize the parsed control canonically and compare
 * its bytes before checking the digest. Duplicate keys fail that comparison.
 *
 * Planner obligations (all inputs below are claims, independent of next):
 * - Bind the live, unexpired seal and stage to the request project and op.
 *   Read permissions, trusted origin, expected head and actual run/archive
 *   state in the commit transaction. Verify the staged delta, which binds
 *   projectId, opId and the ordered side checks and roots. Prepare each direct
 *   VSSJSN01 root with its paired check and recheck the prepared evidence against
 *   the signed control and live slot/row versions. Enforce v2 project/run,
 *   archive, approval and receipt-generation bindings. Verify result pointer
 *   bytes before use. Mark result records while their receipts are recoverable.
 * - Create/replace replay the verified snapshot base/path/checkpoints to derive
 *   roots, state, counters, and references. Require unused project/base/node
 *   identities as applicable. Replace increments generation and preserves the
 *   former live head at a fresh backup ID, with v2 origin/title/archive semantics.
 * - Append loads the authoritative cursor node and verifies the project.path@3 node
 *   links to it, verifies the type-6 step against the prior current state, and
 *   derives the next roots/counters/metadata. After undo, derive a branch at
 *   the prior latest position from the retained path before replacing the tip.
 * - Move verifies the target belongs to the same retained path, uses the
 *   indexed interval/checkpoint plus S1 replay to derive effects and title,
 *   and retains the tip and size. Update validates the metadata/attachment
 *   intent and derives the new head. For growth/resize, revalidate live scope,
 *   strict mode and eligibility against the staged intent and actual writes.
 * - Copy derives a second head at current or latest from the pinned path.
 *   Compare its ID against all live and deleted IDs, and preserve the full
 *   primary head. None also preserves the full primary head. Delete validates
 *   the deletion descriptor, installs the tombstone, and returns after=null.
 * - Compare the entire derived primary head with next. Check secondary
 *   identity, lineage, references, title/origin and permission independently.
 *   Publish derived head(s), secondary rows and the bound receipt atomically.
 */

const frameLengthBytes = 4;
const sealDomain = new TextEncoder().encode("VSSTAGE3");
const deltaRecordType = 10;
export const MAX_PROJECT_RECORD_PART_BYTES = 1024 ** 2;
export const MAX_PROJECT_RECORD_FRAME_BYTES = V6_RECORD_HEADER_BYTES + maxStoredRecordBytes(MAX_V6_RECORD_BYTES);
export type VerifiedProjectRecord = Readonly<{ ref: RecordRef; raw: Uint8Array }>;
export type VerifiedProjectRecordFrame = Readonly<VerifiedProjectRecord & { frame: Uint8Array }>;
export type ProjectStageSeal = Readonly<{ stageId: string; root: Hash; delta: Hash; count: number; bytes: number }>;

function maxStoredRecordBytes(rawLimit: number): number {
  // Allow the v6 encoder's DEFLATE output bound and the six zlib wrapper bytes.
  return rawLimit + 5 * (1 + Math.ceil(rawLimit / 7000)) + 6;
}

function checkProjectRecordType(type: number): void {
  if (!Number.isInteger(type) || type < 1 || type > 10) throw new TypeError("Unsupported project record type");
}

function checkFrameSpan(span: number): void {
  if (span < V6_RECORD_HEADER_BYTES || span > MAX_PROJECT_RECORD_FRAME_BYTES) {
    throw new RangeError("Invalid project record frame span");
  }
}

function readFrameHeader(bytes: Uint8Array, span: number): RecordHeader {
  const header = decodeRecordHeader(bytes);
  checkProjectRecordType(header.type);
  if (header.storedBytes > maxStoredRecordBytes(maxRecordRawBytes(header.type))) {
    throw new RangeError("Invalid project record stored length");
  }
  if (V6_RECORD_HEADER_BYTES + header.storedBytes !== span) throw new RangeError("Invalid project record frame span");
  return header;
}

/** Encode a storage or stage item with the v6 header and payload. */
export function encodeProjectRecordFrame(record: DataRecord): { ref: RecordRef; frame: Uint8Array } {
  checkProjectRecordType(record.type);
  const { ref, header, stored } = encodeRecord(record);
  const frame = new Uint8Array(header.length + stored.length);
  frame.set(header);
  frame.set(stored, header.length);
  return { ref, frame };
}

/** Return a typed address and independently owned, SHA-verified raw bytes. */
export function verifyProjectRecordFrame(frame: Uint8Array, expected?: RecordRef): VerifiedProjectRecord {
  if (!(frame instanceof Uint8Array)) throw new TypeError("Expected project record frame bytes");
  checkFrameSpan(frame.length);
  const header = readFrameHeader(frame.subarray(0, V6_RECORD_HEADER_BYTES), frame.length);
  const { type, hash, rawBytes } = header;
  const ref = { type, hash, rawBytes };
  if (expected !== undefined && !sameRecordRef(ref, expected)) throw new TypeError("Project record reference mismatch");
  const raw = decodeRecord(header, frame.subarray(V6_RECORD_HEADER_BYTES));
  return { ref, raw };
}

/** Verify both frames before reusing bytes stored under the expected global hash. */
export function verifyProjectRecordReuse(expected: RecordRef, existing: Uint8Array, incoming: Uint8Array): void {
  if (!expected) throw new TypeError("Expected a project record reference");
  const first = verifyProjectRecordFrame(existing, expected);
  const second = verifyProjectRecordFrame(incoming, expected);
  if (compareBytes(first.raw, second.raw) !== 0) throw new TypeError("Project record content mismatch");
}

/** Feed verified stage entries in strictly ascending hash order, one cursor row at a time. */
export class ProjectStageSealAccumulator {
  private readonly stageId: string;
  private readonly delta: Hash;
  private readonly digest = createV6Sha256();
  private readonly row = new Uint8Array(38);
  private readonly fields = byteView(this.row);
  private lastHash = "";
  private hasDelta = false;
  private count = 0;
  private bytes = 0;
  private seal: ProjectStageSeal | undefined;

  constructor(stageId: string, delta: Hash) {
    if (typeof stageId !== "string" || stageId.length === 0) throw new TypeError("Invalid project stage ID");
    hashToBytes(delta);
    this.stageId = stageId;
    this.delta = delta;
    this.digest.update(sealDomain);
  }

  add({ type, hash, rawBytes }: RecordRef): void {
    if (this.seal) throw new TypeError("Project stage seal is finalized");
    checkProjectRecordType(type);
    checkRecordRawLength(type, rawBytes);
    const hashBytes = hashToBytes(hash);
    if (hash <= this.lastHash) throw new TypeError("Project stage hashes must be unique and strictly ascending");
    if (hash === this.delta && type !== deltaRecordType) throw new TypeError("Project stage delta must be type 10");

    const count = this.count + 1;
    const bytes = this.bytes + rawBytes;
    if (!Number.isSafeInteger(count) || !Number.isSafeInteger(bytes)) throw new RangeError("Project stage size overflow");
    this.row.set(hashBytes);
    this.fields.setUint16(32, type, true);
    this.fields.setUint32(34, rawBytes, true);
    this.digest.update(this.row);
    this.lastHash = hash;
    this.hasDelta ||= hash === this.delta;
    this.count = count;
    this.bytes = bytes;
  }

  finish(): ProjectStageSeal {
    if (!this.hasDelta) throw new TypeError("Project stage delta is missing");
    return this.seal ??= Object.freeze({
      stageId: this.stageId, root: this.digest.digestHex(), delta: this.delta, count: this.count, bytes: this.bytes,
    });
  }
}

/** Sort a small stage in memory. The cursor accumulator avoids materializing this list. */
export function sealProjectStage(stageId: string, delta: Hash, refs: Iterable<RecordRef>): ProjectStageSeal {
  const accumulator = new ProjectStageSealAccumulator(stageId, delta);
  const sorted = Array.from(refs).sort((a, b) => a.hash < b.hash ? -1 : Number(a.hash > b.hash));
  for (const ref of sorted) accumulator.add(ref);
  return accumulator.finish();
}

type StreamInput<T> = Iterable<T> | AsyncIterable<T>;

/** Pack complete frames for sequential IPC. Await each write before pulling the next part. */
export async function* encodeProjectRecordParts(frames: StreamInput<Uint8Array>,
  partBytes = MAX_PROJECT_RECORD_PART_BYTES): AsyncGenerator<Uint8Array, void, unknown> {
  if (!Number.isInteger(partBytes) || partBytes < 1 || partBytes > MAX_PROJECT_RECORD_PART_BYTES) {
    throw new RangeError("Invalid project record part size");
  }
  let part = new Uint8Array(partBytes);
  let used = 0;
  for await (const input of frames) {
    if (!(input instanceof Uint8Array)) throw new TypeError("Expected project record frame bytes");
    checkFrameSpan(input.length);
    const frame = new Uint8Array(input);
    verifyProjectRecordFrame(frame);
    const prefix = new Uint8Array(frameLengthBytes);
    byteView(prefix).setUint32(0, frame.length, true);
    for (const segment of [prefix, frame]) {
      for (let offset = 0; offset < segment.length;) {
        const size = Math.min(part.length - used, segment.length - offset);
        part.set(segment.subarray(offset, offset + size), used);
        offset += size;
        used += size;
        if (used === part.length) {
          yield part;
          part = new Uint8Array(partBytes);
          used = 0;
        }
      }
    }
  }
  if (used > 0) yield part.slice(0, used);
}

/** Read one verified frame at a time. Exhaust the stream to check its end before publication. */
export async function* decodeProjectRecordParts(parts: StreamInput<Uint8Array>): AsyncGenerator<VerifiedProjectRecordFrame, void, unknown> {
  const envelope = new Uint8Array(frameLengthBytes + V6_RECORD_HEADER_BYTES);
  const header = envelope.subarray(frameLengthBytes);
  let frame: Uint8Array | undefined;
  let span = 0;
  let used = 0;
  for await (const part of parts) {
    if (!(part instanceof Uint8Array) || part.length < 1 || part.length > MAX_PROJECT_RECORD_PART_BYTES) {
      throw new RangeError("Invalid project record transport part");
    }
    for (let offset = 0; offset < part.length;) {
      const target = frame ?? envelope;
      const end = used < frameLengthBytes && !frame ? frameLengthBytes : target.length;
      const size = Math.min(end - used, part.length - offset);
      target.set(part.subarray(offset, offset + size), used);
      offset += size;
      used += size;
      if (used < end) continue;

      if (end === frameLengthBytes) {
        span = byteView(envelope).getUint32(0, true);
        checkFrameSpan(span);
        continue;
      }
      if (!frame) {
        readFrameHeader(header, span);
        frame = new Uint8Array(span);
        frame.set(header);
        used = header.length;
      }
      if (used === frame.length) {
        const result = { ...verifyProjectRecordFrame(frame), frame };
        frame = undefined;
        used = 0;
        yield result;
      }
    }
  }
  if (used !== 0) throw new TypeError("Truncated project record stream");
}

export const PROJECT_PATH_TYPE = 10;
export const PROJECT_PATH_TAG = "project.path@3";
const PAGE_DIRECTORY = 2;

export type ProjectPathNode = Readonly<{
  tag: typeof PROJECT_PATH_TAG; baseId: string; nodeId: string; parentId: string; position: number;
  previous: RecordRef | null; step: RecordRef; root: RecordRef; title: string; checkpoint?: RecordRef;
  checkpointPosition: number; bytesSinceCheckpoint: number; touchedCount: number; retitleCount: number;
  /** jumps[k - 1] points back 2**k positions. previous supplies k=0. */
  jumps: readonly RecordRef[];
}>;
export type ProjectPathRecord = Readonly<{ ref: RecordRef; node: ProjectPathNode }>;
export type ProjectPathBase = Readonly<{ baseId: string; root: RecordRef; title: string; checkpoint: RecordRef | null }>;
export type ProjectPathToken = Readonly<{ position: number; editId: string | null; path: RecordRef | null }>;
export type ProjectPathBranch = Readonly<{ base: ProjectPathBase; cursor: ProjectPathToken; latest: ProjectPathToken }>;
export type ProjectPathPoint = Readonly<{
  token: ProjectPathToken; root: RecordRef; title: string; record: ProjectPathRecord | null;
}>;
export type ProjectPathStep = Readonly<{ ref: RecordRef; step: HistoryStep }>;
export type ProjectPathCheckpoint = Readonly<{ ref: RecordRef; checkpoint: V6HistoryCheckpoint }>;
export type ProjectPathOperation<T> = Generator<RecordRef, T, Uint8Array | undefined>;
function invalidPath(field: string): never {
  throw Object.assign(new TypeError("Invalid project record path " + field), { code: "history_chain_invalid" });
}

function pathObject(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!hasFields(value, required, optional)) invalidPath("fields");
  return value;
}

function pathInteger(value: unknown, maximum = Number.MAX_SAFE_INTEGER, minimum = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) invalidPath("integer");
  return value;
}

function text(value: unknown, limit: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\uD800-\uDFFF]/u.test(value)) invalidPath("text");
  return value;
}

function pathIdentity(value: unknown): string {
  if (!isV6HistoryId(value)) invalidPath("text");
  return value;
}

/** Record addresses enter from path JSON, side data and native packets. Only payload records may be empty. */
export function checkedRecordRef<T extends number = number>(value: unknown, type?: T, minimum = 0, invalid = invalidStore): ProjectRecordRef<T> {
  const expected = type ?? Object.getOwnPropertyDescriptor(value ?? {}, "type")?.value;
  if (!isCounter(expected, 1) || expected > 10 || !reference(value, expected, undefined, minimum)) {
    const hash = Object.getOwnPropertyDescriptor(value ?? {}, "hash")?.value;
    if (typeof hash === "string") hashToBytes(hash);
    return invalid("record reference");
  }
  return Object.freeze({ type: expected as T, hash: value.hash, rawBytes: value.rawBytes });
}

function pathCheckedRef(value: unknown, type: number) { return checkedRecordRef(value, type, 1, invalidPath); }

function pathVerifiedRaw(ref: RecordRef, raw: Uint8Array | undefined): Uint8Array {
  if (!(raw instanceof Uint8Array)) invalidPath("missing record");
  if (ref.rawBytes !== raw.byteLength || !sameRecordRef(ref, recordRef(ref.type, raw))) invalidPath("record bytes");
  return raw;
}

function differentRoot(before: RecordRef, after: RecordRef): boolean {
  if (before.hash !== after.hash) return true;
  if (!sameRecordRef(before, after)) invalidPath("root reference");
  return false;
}

// Largest k such that position - 2**k >= 1. Use integer arithmetic at the safe integer boundary.
function jumpLevel(position: number): number {
  let level = 0;
  for (let distance = position - 1; distance >= 2; distance = Math.floor(distance / 2)) level++;
  return level;
}

const pathFields = ["tag", "baseId", "nodeId", "parentId", "position", "previous", "step", "root", "title", "checkpointPosition", "bytesSinceCheckpoint", "touchedCount", "retitleCount", "jumps"];

function pathNode(input: unknown): ProjectPathNode {
  const row = pathObject(input, pathFields, ["checkpoint"]);
  const baseId = pathIdentity(row.baseId), nodeId = pathIdentity(row.nodeId), parentId = pathIdentity(row.parentId);
  const position = pathInteger(row.position, Number.MAX_SAFE_INTEGER, 1);
  const checkpointPosition = pathInteger(row.checkpointPosition, position);
  const bytesSinceCheckpoint = pathInteger(row.bytesSinceCheckpoint, CHECKPOINT_HISTORY_BYTES - 1);
  const checkpoint = Object.hasOwn(row, "checkpoint") ? pathCheckedRef(row.checkpoint, V6_HISTORY_CHECKPOINT) : undefined;
  if (row.tag !== PROJECT_PATH_TAG || nodeId === baseId || nodeId === parentId ||
      (position === 1) !== (parentId === baseId) || (position === 1) !== (row.previous === null)) invalidPath("node linkage");
  if ((checkpointPosition === position) !== !!checkpoint || position - checkpointPosition >= CHECKPOINT_HISTORY_STEPS ||
      (checkpoint && bytesSinceCheckpoint !== 0)) invalidPath("checkpoint position");
  if (!Array.isArray(row.jumps) || row.jumps.length !== jumpLevel(position)) invalidPath("jump count");
  const previous = row.previous === null ? null : pathCheckedRef(row.previous, PROJECT_PATH_TYPE);
  const jumps = Object.freeze(Array.from(row.jumps, ref => pathCheckedRef(ref, PROJECT_PATH_TYPE)));
  if (new Set([previous?.hash, ...jumps.map(ref => ref.hash)]).size !== jumps.length + 1) invalidPath("duplicate links");
  return Object.freeze({ tag: PROJECT_PATH_TAG, baseId, nodeId, parentId, position, previous, step: pathCheckedRef(row.step, V6_HISTORY_STEP), root: pathCheckedRef(row.root, PAGE_DIRECTORY), title: text(row.title, 1024), ...(checkpoint && { checkpoint }), checkpointPosition, bytesSinceCheckpoint, touchedCount: pathInteger(row.touchedCount, position), retitleCount: pathInteger(row.retitleCount, position), jumps });
}

/** The payload is direct 2A canonical JSON. Use the standard v6 frame for physical storage. */
export function encodeProjectPathNode(input: ProjectPathNode): ProjectPathRecord & Readonly<{ raw: Uint8Array }> {
  const node = pathNode(input);
  const raw = canonicalJsonBytes(node);
  return { node, raw, ref: Object.freeze(recordRef(PROJECT_PATH_TYPE, raw)) };
}

export function decodeProjectPathNode(address: RecordRef, raw: Uint8Array | undefined): ProjectPathRecord {
  const ref = pathCheckedRef(address, PROJECT_PATH_TYPE);
  return Object.freeze({ ref, node: pathNode(parseCanonicalJson(pathVerifiedRaw(ref, raw))) });
}

/** Reuse a validated node while its scoped reader still owns the same immutable bytes. */
export class ProjectPathNodeCache {
  readonly #nodes = new WeakMap<Uint8Array, ProjectPathRecord>();

  decode(address: RecordRef, raw: Uint8Array | undefined) {
    const cached = raw && this.#nodes.get(raw);
    if (cached && sameRecordRef(address, cached.ref)) return cached;
    const node = decodeProjectPathNode(address, raw);
    if (raw) this.#nodes.set(raw, node);
    return node;
  }
}

/** Direct GC edges. Mark by global hash and deduplicate before traversing shared edges. */
export function* projectPathReferences(node: ProjectPathNode): IterableIterator<RecordRef> {
  if (node.previous) yield node.previous;
  yield* node.jumps;
  yield node.step;
  yield node.root;
  if (node.checkpoint) yield node.checkpoint;
}

export function readProjectPathSync<T>(operation: ProjectPathOperation<T>, read: (ref: RecordRef) => Uint8Array | undefined,
  signal?: AbortSignal): T {
  signal?.throwIfAborted();
  let next = operation.next();
  while (!next.done) {
    const raw = read(next.value);
    next = operation.next(raw);
  }
    return next.value;
}

export async function readProjectPath<T>(operation: ProjectPathOperation<T>, read: RecordReader, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  let next = operation.next();
  while (!next.done) {
    const raw = await read(next.value);
    signal?.throwIfAborted();
    next = operation.next(raw);
  }
  signal?.throwIfAborted();
  return next.value;
}

function* readNode(ref: RecordRef, baseId: string, position: number, cache?: ProjectPathNodeCache): ProjectPathOperation<ProjectPathRecord> {
  const input = pathCheckedRef(ref, PROJECT_PATH_TYPE);
  const raw = yield input;
  const record = cache ? cache.decode(input, raw) : decodeProjectPathNode(input, raw);
  if (record.node.baseId !== baseId || record.node.position !== position) invalidPath("base or position binding");
  return record;
}

function* jump(from: ProjectPathRecord, level: number, cache?: ProjectPathNodeCache): ProjectPathOperation<ProjectPathRecord> {
  const { node } = from;
  const ref = level === 0 ? node.previous : node.jumps[level - 1];
  if (!ref) invalidPath("missing link");
  const distance = 2 ** level;
  const to = yield* readNode(ref, node.baseId, node.position - distance, cache);
  if (level === 0 && to.node.nodeId !== node.parentId) invalidPath("parent identity");
  pathInteger(node.touchedCount - to.node.touchedCount, distance);
  pathInteger(node.retitleCount - to.node.retitleCount, distance);
  if (to.node.nodeId === node.nodeId || to.node.checkpointPosition > node.checkpointPosition) invalidPath("link order");
  return to;
}

function* seek(from: ProjectPathRecord, position: number, cache?: ProjectPathNodeCache): ProjectPathOperation<ProjectPathRecord> {
  let current = from;
  for (let level = jumpLevel(from.node.position); level >= 0; level--) {
    if (current.node.position - 2 ** level >= position) current = yield* jump(current, level, cache);
  }
  return current;
}

/** Return the earliest positive position satisfying a monotone predicate on the admitted lineage. */
function* firstMatching(from: ProjectPathRecord, matches: (node: ProjectPathNode) => boolean): ProjectPathOperation<ProjectPathRecord> {
  let current = from;
  for (let level = jumpLevel(from.node.position); level >= 0; level--) {
    if (current.node.position - 2 ** level < 1) continue;
    const candidate = yield* jump(current, level);
    if (matches(candidate.node)) current = candidate;
  }
  return current;
}

function checkBase(base: ProjectPathBase) {
  pathIdentity(base.baseId);
  text(base.title, 1024);
  pathCheckedRef(base.root, PAGE_DIRECTORY);
  if (base.checkpoint !== null) pathCheckedRef(base.checkpoint, V6_HISTORY_CHECKPOINT);
}

function checkToken(token: ProjectPathToken, maximum?: number) {
  if (pathInteger(token.position, maximum)) {
    pathIdentity(token.editId);
    pathCheckedRef(token.path, PROJECT_PATH_TYPE);
  } else if (token.editId !== null || token.path !== null) invalidPath("base token");
}

function assertToken(token: ProjectPathToken, record: ProjectPathRecord | null) {
  if (token.editId !== (record?.node.nodeId ?? null) ||
      (token.path && (!record || !sameRecordRef(token.path, record.ref)))) invalidPath("branch token identity");
}

/** Opening verifies the cursor is on the selected tip, while keeping redo intact. */
export function* openProjectPath(branch: ProjectPathBranch, cache?: ProjectPathNodeCache): ProjectPathOperation<Readonly<{
  cursor: ProjectPathPoint; latest: ProjectPathPoint;
}>> {
  const { base, cursor, latest } = branch;
  checkBase(base);
  checkToken(latest);
  checkToken(cursor, latest.position);
  const tip = latest.path && (yield* readNode(latest.path, base.baseId, latest.position, cache));
  assertToken(latest, tip);
  const current = tip && cursor.position ? yield* seek(tip, cursor.position, cache) : null;
  assertToken(cursor, current);
  return { cursor: pathPoint(base, current), latest: pathPoint(base, tip) };
}

async function checkedRead(read: RecordReader, ref: RecordRef, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const raw = await read(ref);
  signal?.throwIfAborted();
  return pathVerifiedRaw(ref, raw);
}

export async function readProjectPathStep(address: RecordRef, read: RecordReader, workflow: ReadHistoryWorkflow,
  options: V6HistoryReadOptions = {}): Promise<ProjectPathStep> {
  const ref = pathCheckedRef(address, V6_HISTORY_STEP);
  const step = await readV6HistoryStep(ref, ref => checkedRead(read, ref, options.signal), workflow, options);
  return Object.freeze({ ref, step });
}

export async function readProjectPathCheckpoint(address: RecordRef, read: RecordReader, workflow: ReadHistoryWorkflow,
  options: V6HistoryReadOptions = {}): Promise<ProjectPathCheckpoint> {
  const ref = pathCheckedRef(address, V6_HISTORY_CHECKPOINT);
  const checkpoint = await readV6HistoryCheckpoint(ref, ref => checkedRead(read, ref, options.signal), workflow, options);
  return Object.freeze({ ref, checkpoint });
}

export function validateProjectPathCheckpoint(base: ProjectPathBase, at: ProjectPathPoint, decoded: ProjectPathCheckpoint): void {
  const { checkpoint, ref } = decoded, { record, token, root, title } = at;
  const expected = record ? record.node.checkpoint : base.checkpoint;
  if (!expected || !sameRecordRef(expected, ref) || checkpoint.version !== token.position ||
      checkpoint.id !== (token.editId ?? base.baseId) || !sameRecordRef(checkpoint.pageDirectory, root) ||
      (checkpoint.metadata.title ?? title) !== title || (record?.node.retitleCount && checkpoint.metadata.title === undefined)) {
    invalidPath("checkpoint binding");
  }
}

function edgeFields(base: ProjectPathBase, previous: ProjectPathRecord | null, root: RecordRef,
  decoded: ProjectPathStep, hasCheckpoint: boolean) {
  const { step } = decoded, prior = previous?.node;
  const position = pathInteger((prior?.position ?? 0) + 1);
  const nodeId = pathIdentity(step.id), parentId = prior?.nodeId ?? base.baseId;
  if ((prior && prior.baseId !== base.baseId) || nodeId === base.baseId || nodeId === parentId ||
      step.version !== position || step.parentId !== parentId) invalidPath("step binding");
  const touched = step.blockCount > 0;
  if (touched !== differentRoot(prior?.root ?? base.root, root)) invalidPath("step root effect");
  const title = step.metadata.entry?.title;
  const checkpointPosition = prior?.checkpointPosition ?? 0;
  const bytes = pathInteger(step.bytes) + (prior?.bytesSinceCheckpoint ?? 0);
  const due = position - checkpointPosition >= CHECKPOINT_HISTORY_STEPS || bytes >= CHECKPOINT_HISTORY_BYTES;
  if (due !== hasCheckpoint) invalidPath("checkpoint cadence");
  return { baseId: base.baseId, nodeId, parentId, position, previous: previous?.ref ?? null, step: decoded.ref, root,
    title: title?.after ?? prior?.title ?? base.title, checkpointPosition: due ? position : checkpointPosition,
    bytesSinceCheckpoint: due ? 0 : bytes, touchedCount: (prior?.touchedCount ?? 0) + Number(touched),
    retitleCount: (prior?.retitleCount ?? 0) + Number(title !== undefined) };
}

/** Recheck an edge against an immutable step decoded during preflight and a pinned predecessor. */
export function validateProjectPathStep(base: ProjectPathBase, previous: ProjectPathRecord | null,
  record: ProjectPathRecord, decoded: ProjectPathStep): void {
  const { node } = record;
  const checked = edgeFields(base, previous, node.root, decoded, !!node.checkpoint);
  const samePrevious = checked.previous && node.previous ? sameRecordRef(checked.previous, node.previous) : checked.previous === node.previous;
  if (!samePrevious || !sameRecordRef(checked.step, node.step) || node.baseId !== checked.baseId ||
      node.position !== checked.position || node.nodeId !== checked.nodeId || node.parentId !== checked.parentId ||
      node.title !== checked.title || node.touchedCount !== checked.touchedCount || node.retitleCount !== checked.retitleCount ||
      node.checkpointPosition !== checked.checkpointPosition || node.bytesSinceCheckpoint !== checked.bytesSinceCheckpoint) invalidPath("step edge");
}

function* appendJumps(previous: ProjectPathRecord | null, position: number, cache?: ProjectPathNodeCache): ProjectPathOperation<readonly RecordRef[]> {
  const jumps: RecordRef[] = [];
  const levels = jumpLevel(position);
  let halfway = previous;
  for (let level = 1; level <= levels; level++) {
    // The previous 2**(level-1) ancestor supplies the second half of this jump.
    if (!halfway) invalidPath("jump predecessor");
    const ancestor = yield* jump(halfway, level - 1, cache);
    jumps.push(ancestor.ref);
    halfway = ancestor;
  }
  return jumps;
}

export type ProjectPathAppend = Readonly<{
  step: ProjectPathStep; root: RecordRef; checkpoint?: ProjectPathCheckpoint; currentTitle: string;
  /** A bounded lookup over IDs already reserved in the pinned base lineage. */
  hasNodeId: (id: string) => boolean;
}>;

function appendFields(base: ProjectPathBase, previous: ProjectPathRecord | null,
  { step, root, checkpoint, currentTitle, hasNodeId }: ProjectPathAppend) {
  if (hasNodeId(step.step.id) !== false) invalidPath("duplicate or unchecked step identity");
  const retitle = step.step.metadata.entry?.title;
  if (retitle && retitle.before !== currentTitle) invalidPath("retitle before");
  return edgeFields(base, previous, pathCheckedRef(root, PAGE_DIRECTORY), step, !!checkpoint);
}

function encodeAppend(base: ProjectPathBase, edge: ReturnType<typeof appendFields>, jumps: readonly RecordRef[],
  checkpoint: ProjectPathCheckpoint | undefined) {
  const record = encodeProjectPathNode({ tag: PROJECT_PATH_TAG, ...edge, jumps, ...(checkpoint && { checkpoint: checkpoint.ref }) });
  if (checkpoint) validateProjectPathCheckpoint(base, pathPoint(base, record), checkpoint);
  return record;
}

/** Derive the only admitted successor bytes for this step. The caller supplies the canonical post-step root. */
export function* appendProjectPath(branch: ProjectPathBranch,
  input: ProjectPathAppend, cache?: ProjectPathNodeCache): ProjectPathOperation<ReturnType<typeof encodeProjectPathNode>> {
  const { cursor } = yield* openProjectPath(branch, cache);
  const edge = appendFields(branch.base, cursor.record, input);
  const jumps = yield* appendJumps(cursor.record, edge.position, cache);
  return encodeAppend(branch.base, edge, jumps, input.checkpoint);
}

/** Migration has an ascending, CAS-bound index of already constructed edges. Cutover rechecks the entire index and every jump. */
export function appendIndexedMigrationPath(base: ProjectPathBase, previous: ProjectPathRecord | null, input: ProjectPathAppend,
  ancestor: (position: number) => RecordRef) {
  const edge = appendFields(base, previous, input);
  const jumps = Array.from({ length: jumpLevel(edge.position) }, (_, level) => ancestor(edge.position - 2 ** (level + 1)));
  return encodeAppend(base, edge, jumps, input.checkpoint);
}

export type ProjectPathMove = Readonly<{
  from: ProjectPathPoint; to: ProjectPathPoint; touched: boolean; blocksChanged: boolean; direction: -1 | 0 | 1;
  titleEdge: ProjectPathRecord | null;
}>;

export function* moveProjectPath(branch: ProjectPathBranch, position: number): ProjectPathOperation<ProjectPathMove> {
  const { cursor: from, latest } = yield* openProjectPath(branch);
  pathInteger(position, latest.token.position);
  const direction = position > from.token.position ? 1 : position < from.token.position ? -1 : 0;
  if (!direction) return { from, to: from, touched: false, blocksChanged: false, direction, titleEdge: null };
  // For undo and older jumps start at the cursor. For redo use the selected retained tip.
  const upper = direction < 0 ? from.record! : latest.record!;
  const target = position ? yield* seek(upper, position) : null;
  const low = direction < 0 ? target : from.record;
  const high = direction < 0 ? from.record! : target!;
  const lowerTitles = low?.node.retitleCount ?? 0;
  const distance = Math.abs(position - from.token.position);
  const touched = pathInteger(high.node.touchedCount - (low?.node.touchedCount ?? 0), distance) > 0;
  const retitled = pathInteger(high.node.retitleCount - lowerTitles, distance) > 0;
  const to = pathPoint(branch.base, target);
  const blocksChanged = differentRoot(from.root, to.root);
  if ((blocksChanged && !touched) || (distance === 1 && touched !== blocksChanged)) invalidPath("move root effect");
  let titleEdge: ProjectPathRecord | null = null;
  if (retitled) {
    titleEdge = distance === 1 ? high :
      yield* firstMatching(high, node => node.retitleCount >= (direction > 0 ? high.node.retitleCount : lowerTitles + 1));
    if (titleEdge.node.position <= (low?.node.position ?? 0)) invalidPath("retitle position");
  }
  return { from, to, touched, blocksChanged, direction, titleEdge };
}

/** A title-neutral move retains the display title, including any copy suffix or summary override. */
export function projectPathMoveTitle(move: ProjectPathMove, currentTitle: string, decoded?: ProjectPathStep): string {
  if (!move.titleEdge) return currentTitle;
  const { node } = move.titleEdge;
  const title = decoded?.step.metadata.entry?.title;
  if (!decoded || !title || !sameRecordRef(decoded.ref, node.step) || decoded.step.id !== node.nodeId ||
      decoded.step.parentId !== node.parentId || decoded.step.version !== node.position || title.after !== node.title) {
    invalidPath("retitle step binding");
  }
  return move.direction > 0 ? title.after : title.before;
}

export type ProjectPathReplay = Readonly<{
  target: ProjectPathPoint; anchor: ProjectPathPoint; checkpoint: RecordRef | null; direction: -1 | 1;
  /** Step roots in replay order, at most CHECKPOINT_HISTORY_STEPS - 1. */
  steps: readonly RecordRef[];
}>;

/** S1 selects the nearer checkpoint and breaks equal-distance ties toward the base. */
export function* planProjectPathReplay(branch: ProjectPathBranch): ProjectPathOperation<ProjectPathReplay> {
  const { cursor: target, latest } = yield* openProjectPath(branch);
  const position = target.token.position;
  const older = target.record?.node.checkpointPosition ?? 0;
  const newer = position - older > 1 && latest.record && latest.record.node.checkpointPosition > position ?
    yield* firstMatching(latest.record, node => node.checkpointPosition > position) : null;
  if (newer && !newer.node.checkpoint) invalidPath("next checkpoint");
  const backwards = newer !== null && newer.node.position - position < position - older;
  const start = backwards ? newer : older ? yield* seek(target.record!, older) : null;
  const checkpoint = start ? start.node.checkpoint : branch.base.checkpoint;
  if (start && !checkpoint) invalidPath("replay checkpoint");
  const steps: RecordRef[] = [];
  const lower = backwards ? position : older;
  for (let record = backwards ? start : target.record; record && record.node.position > lower;) {
    if (steps.length >= CHECKPOINT_HISTORY_STEPS - 1) invalidPath("replay span");
    steps.push(record.node.step);
    record = record.node.previous ? yield* jump(record, 0) : null;
    if ((record?.node.position ?? 0) === lower) assertToken(pathPoint(branch.base, backwards ? target.record : start).token, record);
  }
  return { target, anchor: pathPoint(branch.base, start), checkpoint: checkpoint ?? null, direction: backwards ? -1 : 1,
    steps: Object.freeze(backwards ? steps : steps.reverse()) };
}

/** Full background or migration audit, newest to oldest. Retains only seen IDs and the current edge. */
export async function* walkProjectPath(branch: ProjectPathBranch, read: RecordReader, workflow: ReadHistoryWorkflow,
  options: V6HistoryReadOptions = {}): AsyncGenerator<ProjectPathRecord> {
  const { base, cursor } = branch, { signal } = options;
  const { latest } = await readProjectPath(openProjectPath(branch), read, signal);
  const seen = new Set([base.baseId]);
  for (let record = latest.record; record;) {
    signal?.throwIfAborted();
    const { node } = record;
    if (seen.has(node.nodeId)) invalidPath("duplicate step identity");
    seen.add(node.nodeId);
    if (node.position === cursor.position) assertToken(cursor, record);
    const previous: ProjectPathRecord | null = node.previous ? await readProjectPath(jump(record, 0), read, signal) : null;
    const jumps = await readProjectPath(appendJumps(previous, node.position), read, signal);
    if (jumps.some((ref, index) => !sameRecordRef(ref, node.jumps[index]))) invalidPath("jump lineage");
    const step = await readProjectPathStep(node.step, read, workflow, options);
    validateProjectPathStep(base, previous, record, step);
    await checkedRead(read, node.root, signal);
    if (node.checkpoint) {
      const checkpoint = await readProjectPathCheckpoint(node.checkpoint, read, workflow, options);
      validateProjectPathCheckpoint(base, pathPoint(base, record), checkpoint);
    }
    yield record;
    record = previous;
  }
  await checkedRead(read, base.root, signal);
  if (base.checkpoint) {
    const checkpoint = await readProjectPathCheckpoint(base.checkpoint, read, workflow, options);
    validateProjectPathCheckpoint(base, pathPoint(base, null), checkpoint);
  }
}

type PageDirectoryRef = ProjectRecordRef<2>;
type PageRef = ProjectRecordRef<3>;

export type ProjectRecordGeometryOptions = PageResidentOptions & Readonly<{
  signal?: AbortSignal;
  /** Estimated scratch bytes for touched-page descriptors, sorting and result references. Defaults to 64 MiB. */
  maxIndexBytes?: number;
}>;

export type ProjectRecordGeometryInput = Readonly<{
  priorRoot: RecordRef; readPrior: RecordReader; step: HistoryStep; priorSize: Size; targetSize: Size;
  /** An optional independently audited bound for explicit shrink through a cold partial page. */
  priorAudit?: ProjectRecordGeometryAudit;
}>;

export type ProjectRecordTouchedPage = ScenePageCoords & Readonly<{ before: PageRef | null; after: PageRef | null }>;

export type ProjectRecordGeometry = Readonly<{
  priorRoot: PageDirectoryRef; root: PageDirectoryRef; priorSize: Size; targetSize: Size; stepId: string; parentId: string;
  version: number;
  /** Signed numeric (px, py, pz) order. Null is absence, including removal of a page's last cell. */
  touchedPages: readonly ProjectRecordTouchedPage[]; changedBlocks: number; added: number; removed: number;
  liveBlockDelta: number; pageDelta: number;
  /** Sum of raw entity bytes per occupied cell, independent of record deduplication. */
  entityBytesDelta: number;
  /** Fresh copies of verified S1 net writes in first-write order, with explicit air for removals. */
  netWrites(signal?: AbortSignal): IterableIterator<SceneBlock>;
}>;

export type ProjectRecordGeometryAudit = Readonly<{
  root: PageDirectoryRef; size: Size; pages: number; liveBlocks: number; entityBytes: number;
  bounds: Readonly<{ min: Readonly<Position>; max: Readonly<Position> }> | null;
}>;

const defaultIndexBytes = 64 * 1024 ** 2;
const touchedPageIndexBytes = 512;
const defaultPageResidentBytes = 32 * 1024 ** 2; // The 2A page codec default.
const scratchToken: SceneQueryRevision = Object.freeze({ projectId: "", cursor: 0, blockRevision: 0, confirmedGeneration: 0, confirmedRevision: 0, draftRevision: 0 });
function invalidGeometry(field: string): never { throw new RangeError("Invalid project record geometry " + field); }

function geometryTypedRef<T extends 2 | 3>(type: T, ref: RecordRef) { return checkedRecordRef(ref, type, 1); }

function checkedReader(read: RecordReader, signal?: AbortSignal, invalid = invalidGeometry): RecordReader {
  return async ref => {
    const raw = await observe(signal, () => read(ref));
    if (!(raw instanceof Uint8Array) || raw.byteLength !== ref.rawBytes || !sameRecordRef(ref, recordRef(ref.type, raw))) {
      invalid("record bytes for " + ref.hash);
    }
    return raw;
  };
}

function checkedExtents(size: Size): Extents {
  if (!size) invalidGeometry("missing size");
  return workflowExtents(size);
}

function sizeFrom({ x, y, z }: Extents): Size { return Object.freeze({ width: x, height: y, length: z }); }

function inside(position: Position, size: Extents) {
  return axes.every(axis => Number.isSafeInteger(position[axis]) && position[axis] >= 0 && position[axis] < size[axis]);
}

function checkPosition(position: Position, size: Extents, role: string) {
  if (!inside(position, size)) invalidGeometry(`${role} outside local project size at ${position.x},${position.y},${position.z}`);
}

function geometryCheckPageBounds(coords: ScenePageCoords, page: Pick<DecodedPage, "stateIdAt">, size: Extents,
  role: string, signal?: AbortSignal) {
  checkPosition(scenePagePosition(coords, 0), size, role);
  if (inside(scenePagePosition(coords, SCENE_PAGE_VOLUME - 1), size)) return;
  for (let index = 0; index < SCENE_PAGE_VOLUME; index++) {
    if (index % 256 === 0) signal?.throwIfAborted();
    if (page.stateIdAt(index)) checkPosition(scenePagePosition(coords, index), size, role);
  }
}

function compareCoords(a: ScenePageCoords, b: ScenePageCoords) { return a.px - b.px || a.py - b.py || a.pz - b.pz; }

function indexStepPages(step: HistoryStep, maxIndexBytes = defaultIndexBytes, signal?: AbortSignal) {
  if (!Number.isSafeInteger(maxIndexBytes) || maxIndexBytes < 1 || step.pages.length > Math.floor(maxIndexBytes / touchedPageIndexBytes)) {
    invalidGeometry("touched-page index budget");
  }
  if ((step.pages.length === 0) !== (step.blockCount === 0)) invalidGeometry("step geometry counts");
  const pages = step.pages.map(change => {
    signal?.throwIfAborted();
    const coords = scenePageCoordsFromKey(change.key);
    const first = scenePagePosition(coords, 0);
    if (scenePageKey(coords) !== change.key || !axes.every(axis => Number.isSafeInteger(first[axis]))) {
      invalidGeometry("step page coordinates");
    }
    return { ...coords, change };
  }).sort(compareCoords);
  if (pages.some((page, index) => index > 0 && compareCoords(page, pages[index - 1]) === 0)) invalidGeometry("duplicate step page");
  return pages;
}

/** Interleave ordered changes with the streaming directory, preserving every unmatched row. */
async function* mergePages<T extends ScenePageCoords>(read: AsyncIterable<PageDirectoryEntry>, changes: readonly T[], signal?: AbortSignal) {
  let index = 0;
  for await (const entry of read) {
    signal?.throwIfAborted();
    while (index < changes.length && compareCoords(changes[index], entry) < 0) {
      signal?.throwIfAborted();
      yield { change: changes[index++], entry: undefined };
    }
    if (index < changes.length && compareCoords(changes[index], entry) === 0) {
      yield { change: changes[index++], entry };
    } else {
      yield { change: undefined, entry };
    }
  }
  while (index < changes.length) {
    signal?.throwIfAborted();
    yield { change: changes[index++], entry: undefined };
  }
}

function checkColdBounds(entry: PageDirectoryEntry, prior: Extents, target: Extents, auditedMax?: Position) {
  const first = scenePagePosition(entry, 0);
  checkPosition(first, prior, "prior page");
  checkPosition(first, target, "successor page");
  const edge = SCENE_PAGE_SIZE - 1;
  if (axes.some(axis => Math.min(first[axis] + edge, prior[axis] - 1, auditedMax?.[axis] ?? Infinity) >= target[axis])) {
    invalidGeometry("shrink through an unchanged partial page needs verified occupancy bounds");
  }
}

function entityBytes(entities: readonly { bytes: Uint8Array }[] | undefined) {
  return entities?.reduce((total, { bytes }) => total + bytes.byteLength, 0) ?? 0;
}

/** Bound S1 entity copies before replay, including when the step came directly from the live writer. */
function checkReplayBudget(change: StepPage, { maxResidentBytes = defaultPageResidentBytes, signal }: ProjectRecordGeometryOptions) {
  if (!Number.isSafeInteger(maxResidentBytes) || maxResidentBytes < 1) invalidGeometry("page resident budget");
  if (change.kind === "dense") {
    for (const page of [change.before, change.after]) {
      if (page && (ownScenePage(page)?.owner.entityBytes ?? 0) > maxResidentBytes) invalidGeometry("page resident budget");
    }
    return;
  }
  let before = 0, after = 0;
  for (const cell of change.cells) {
    before += cell.beforeEntity?.byteLength ?? 0;
    after += cell.afterEntity?.byteLength ?? 0;
    if (before > maxResidentBytes || after > maxResidentBytes) invalidGeometry("page resident budget");
  }
}

async function transitionPage(coords: ScenePageCoords, change: StepPage, prior: DecodedPage | null, before: PageRef | null,
  priorSize: Extents, targetSize: Extents, intern: InternPageRecord, options: ProjectRecordGeometryOptions) {
  const { signal } = options;
  checkReplayBudget(change, options);
  if (prior) geometryCheckPageBounds(coords, prior, priorSize, "prior page", signal);
  const snapshot = prior && { ...coords, nonEmptyCount: prior.nonEmptyCount, palette: prior.palette, stateIds: prior.copyStateIds(), entities: prior.copyBlockEntities() };
  const scratch = ScenePageRoot.fromPages(snapshot ? [snapshot] : [], scratchToken, signal);
  const oldPage = scratch.page(change.key) ?? null;
  const next = applyStepPages(scratch, { pages: [change] }, true, scratchToken, signal).page(change.key) ?? null;
  if (sameHistoryPage(oldPage, next, signal)) invalidGeometry("step page without a net change");
  const after = await writeSuccessorPage(next, targetSize, intern, options);
  const touched = Object.freeze({ px: coords.px, py: coords.py, pz: coords.pz, before, after: after.ref });
  return { touched, liveBlockDelta: (next?.nonEmptyCount ?? 0) - (prior?.nonEmptyCount ?? 0),
    entityBytesDelta: after.entityBytes - entityBytes(snapshot?.entities) };
}

async function writeSuccessorPage(page: ReadonlyScenePage | null, size: Extents, intern: InternPageRecord,
  options: ProjectRecordGeometryOptions) {
  if (!page) return { ref: null, entityBytes: 0 };
  geometryCheckPageBounds(page, page, size, "successor page", options.signal);
  const snapshot = page.exportSnapshot();
  const ref = await writePage(snapshot, intern, options);
  if (!ref) invalidGeometry("empty successor page");
  return { ref: geometryTypedRef(3, ref), entityBytes: entityBytes(snapshot.entities) };
}

async function deriveGeometry(input: ProjectRecordGeometryInput, intern: InternPageRecord, options: ProjectRecordGeometryOptions) {
  const { signal, maxIndexBytes } = options;
  signal?.throwIfAborted();
  const { step, priorAudit } = input;
  const priorRoot = geometryTypedRef(2, input.priorRoot);
  const prior = checkedExtents(input.priorSize), target = checkedExtents(input.targetSize);
  if (priorAudit) {
    if (!sameRecordRef(priorAudit.root, priorRoot)) invalidGeometry("prior audit binding");
    const { width, height, length } = priorAudit.size;
    if (width !== prior.x || height !== prior.y || length !== prior.z) invalidGeometry("prior audit binding");
  }
  const changes = indexStepPages(step, maxIndexBytes, signal);
  const touchedPages: ProjectRecordTouchedPage[] = [];
  const auditedMax = priorAudit?.bounds?.max;
  let root = priorRoot, count = 0, pageDelta = 0, liveBlockDelta = 0, entityBytesDelta = 0;
  const read = checkedReader(input.readPrior, signal);
  const readDirectory = () => createPageReader(read).readDirectory(priorRoot);
  // A metadata-only step can reuse the verified root directly when its occupied extent already fits.
  const targetContainsPrior = priorAudit?.bounds === null || axes.every(axis => (auditedMax?.[axis] ?? prior[axis] - 1) < target[axis]);
  if (changes.length || !targetContainsPrior) {
    for await (const { change, entry } of mergePages(readDirectory(), changes, signal)) {
      if (entry) count++;
      if (!change) {
        checkColdBounds(entry, prior, target, auditedMax);
        continue;
      }
      const before = entry ? geometryTypedRef(3, entry.page) : null;
      // Use a fresh expansion meter for each decoded page.
      const decoded = before && await createPageReader(read, undefined, options).readPage(before);
      const result = await transitionPage(change, change.change, decoded, before, prior, target, intern, options);
      touchedPages.push(result.touched);
      pageDelta += Number(!!result.touched.after) - Number(!!before);
      liveBlockDelta += result.liveBlockDelta;
      entityBytesDelta += result.entityBytesDelta;
    }
  }
  if (liveBlockDelta !== step.added - step.removed) invalidGeometry("step occupancy delta");
  if (touchedPages.length) root = geometryTypedRef(2, await writeOrderedPageDirectory(successorRows(), count + pageDelta, intern));
  signal?.throwIfAborted();
  return Object.freeze({ priorRoot, root, priorSize: sizeFrom(prior), targetSize: sizeFrom(target), stepId: step.id, parentId: step.parentId, version: step.version, touchedPages: Object.freeze(touchedPages), changedBlocks: step.blockCount, added: step.added, removed: step.removed, liveBlockDelta, pageDelta, entityBytesDelta, netWrites });

  async function* successorRows() {
    for await (const { change, entry } of mergePages(readDirectory(), touchedPages, signal)) {
      if (!change) yield entry;
      else if (change.after) yield { px: change.px, py: change.py, pz: change.pz, page: change.after };
    }
  }

  function* netWrites(stop?: AbortSignal): IterableIterator<SceneBlock> {
    stop?.throwIfAborted();
    for (let offset = 0; offset < step.blockCount; offset++) {
      stop?.throwIfAborted();
      yield step.blockAt(offset).after ?? { ...step.positionAt(offset), state: AIR };
    }
  }
}

/** Stage the canonical successor of the pinned directory and verified S1 step. */
export function writeProjectRecordGeometry(input: ProjectRecordGeometryInput, intern: InternPageRecord,
  options: ProjectRecordGeometryOptions = {}): Promise<ProjectRecordGeometry> {
  const { signal } = options;
  return deriveGeometry(input, async (type, raw) => {
    signal?.throwIfAborted();
    const expected = recordRef(type, raw);
    const actual = await intern(type, raw);
    signal?.throwIfAborted();
    if (!actual || !sameRecordRef(actual, expected)) invalidGeometry("interned record identity");
    return expected;
  }, options);
}

/** Authenticate the claimed path-node root using only the authorized staged/pinned record closure. */
export async function verifyProjectRecordGeometry(input: ProjectRecordGeometryInput, claimedRoot: RecordRef, readResult: RecordReader,
  options: ProjectRecordGeometryOptions = {}): Promise<ProjectRecordGeometry> {
  options.signal?.throwIfAborted();
  const claim = geometryTypedRef(2, claimedRoot);
  const read = checkedReader(readResult, options.signal);
  const evidence = await deriveGeometry(input, async (type, raw) => {
    const ref = recordRef(type, raw);
    if (compareBytes(await read(ref), raw) !== 0) invalidGeometry("successor record bytes");
    return ref;
  }, options);
  if (!sameRecordRef(evidence.root, claim)) invalidGeometry("claimed successor directory");
  return evidence;
}

export function localBounds(page: DecodedPage) {
  const min = { x: Infinity, y: Infinity, z: Infinity }, max = { x: -1, y: -1, z: -1 };
  const zero = { px: 0, py: 0, pz: 0 };
  let occupied = 0;
  for (let index = 0; index < SCENE_PAGE_VOLUME; index++) {
    if (!page.stateIdAt(index)) continue;
    occupied++;
    const pos = scenePagePosition(zero, index);
    for (const axis of axes) {
      min[axis] = Math.min(min[axis], pos[axis]);
      max[axis] = Math.max(max[axis], pos[axis]);
    }
  }
  if (occupied === 0 || occupied !== page.nonEmptyCount) throw new Error("Invalid project page occupancy.");
  return { min, max };
}

/** Audit a create/migration base independently of history. Only one decoded page is live at a time. */
export async function auditProjectRecordGeometry(root: RecordRef, size: Size, readRecord: RecordReader,
  options: PageResidentOptions & Readonly<{ signal?: AbortSignal }> = {}): Promise<ProjectRecordGeometryAudit> {
  const { signal } = options;
  signal?.throwIfAborted();
  const directory = geometryTypedRef(2, root), extents = checkedExtents(size);
  const read = checkedReader(readRecord, signal);
  let pages = 0, liveBlocks = 0, totalEntityBytes = 0;
  const min = { x: Infinity, y: Infinity, z: Infinity }, max = { x: -1, y: -1, z: -1 };
  for await (const entry of createPageReader(read).readDirectory(directory)) {
    checkPosition(scenePagePosition(entry, 0), extents, "base page");
    const page = await createPageReader(read, undefined, options).readPage(entry.page);
    const bounds = localBounds(page);
    const origin = scenePagePosition(entry, 0);
    for (const axis of axes) {
      min[axis] = Math.min(min[axis], origin[axis] + bounds.min[axis]);
      max[axis] = Math.max(max[axis], origin[axis] + bounds.max[axis]);
    }
    checkPosition(max, extents, "base page");
    pages++;
    liveBlocks += page.nonEmptyCount;
    totalEntityBytes += entityBytes(page.copyBlockEntities());
    if (!Number.isSafeInteger(totalEntityBytes)) invalidGeometry("base entity byte count");
  }
  signal?.throwIfAborted();
  const bounds = pages ? Object.freeze({ min: Object.freeze(min), max: Object.freeze(max) }) : null;
  const evidence = Object.freeze({ root: directory, size: sizeFrom(extents), pages, liveBlocks, entityBytes: totalEntityBytes, bounds });
  return evidence;
}

type MetadataRef = ProjectRecordRef<typeof V6_SIDE_DATA_TYPE>;
export type ProjectEffectiveMetadataRefs = Pick<ProjectHeadRefs, "parts" | "workflow">;
export type ProjectMetadataPoint = Readonly<{
  id: string; version: number; timelineTitle: string; metadata: HistoryMetadata;
  /** Recipe marker carried by this entry, if any. The retained marker index belongs to the planner. */
  recipeMarker: string | null;
}>;

type Parts = HistoryMetadata["parts"];
type Closure = Readonly<{ ref: MetadataRef; records: ReadonlyMap<Hash, RecordRef> }>;
const empty = baseHistoryMetadata([], undefined);
const recipeMarker = /^program-[0-9a-f]{64}$/u;
const maxExpanded = 4 * 1024 ** 3;
const defaultStateBytes = 512 * 1024 ** 2;
function invalidMetadata(field: string): never { throw new RangeError("Invalid project record metadata " + field); }

function checkedBudget(value: number, name: string) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maxExpanded) invalidMetadata(name + " budget");
  return value;
}

function metadataRef(ref: RecordRef): MetadataRef { return checkedRecordRef(ref, V6_SIDE_DATA_TYPE, 1); }

function metadataPoint(id: string, version: number, baseTitle: string, metadata: HistoryMetadata): ProjectMetadataPoint {
  const marker = metadata.entry?.marker;
  return Object.freeze({ id, version, metadata, timelineTitle: metadata.title ?? baseTitle,
    recipeMarker: marker && recipeMarker.test(marker) ? marker : null });
}

function validTitle(title: string): boolean {
  return typeof title === "string" && !!title.trim() && title.length <= 1024 && !/[\0\p{Surrogate}]/u.test(title);
}

function checkPart(part: ScenePart, extents: Extents) {
  const decoded = readPartChange(part);
  if ("removed" in decoded || !sameWorkflowValue(decoded, part)) invalidMetadata("named part fields");
  const { min, max } = part;
  if (min.x < 0 || min.y < 0 || min.z < 0 || max.x >= extents.x || max.y >= extents.y || max.z >= extents.z) {
    invalidMetadata("named part outside local project size");
  }
}

function partBytes(part: ScenePart | undefined) {
  if (!part) return 0;
  const text = [part.id, part.name, part.parent, part.group, part.note, ...part.blocks ?? []];
  return 256 + text.reduce((sum, value) => sum + (value?.length ?? 0) * 2, 0) +
    (part.cells?.length ?? 0) * 64 + (part.boxes?.length ?? 0) * 160;
}

function sameParts(expected: Parts, ordered: Iterable<ScenePart>, signal?: AbortSignal): boolean {
  const parts = expected.values();
  for (const part of ordered) {
    const next = parts.next().value;
    if (next?.id !== part.id || !samePart(next, part)) return false;
  }
  return !!parts.next().done;
}

function sameGuides(expected: HistoryMetadata["guideParents"], actual: HistoryMetadata["guideParents"], signal?: AbortSignal) {
  if (expected.size !== actual.size) return false;
  const entries = expected.entries();
  for (const [id, parent] of actual) {
    const prior = entries.next().value;
    if (!prior || prior[0] !== id || prior[1] !== parent) return false;
  }
  return true;
}

/** At admission, compare a decoded checkpoint to the result of applying its step. */
export function verifyProjectRecordCheckpoint(expected: ProjectMetadataPoint, decoded: ProjectPathCheckpoint,
  signal?: AbortSignal): void {
  signal?.throwIfAborted();
  const { checkpoint } = decoded;
  const prior = expected.metadata, actual = checkpoint.metadata;
  if (checkpoint.id !== expected.id || checkpoint.version !== expected.version ||
      actual.title !== prior.title || !sameWorkflowValue(prior.entry, actual.entry) ||
      !sameParts(prior.parts, actual.parts.values(), signal) || !sameGuides(prior.guideParents, actual.guideParents, signal) ||
      !sameWorkflowRef(prior.workflow, actual.workflow)) invalidMetadata("checkpoint metadata mismatch");
}

function checkEntry(entry: HistoryMetadata["entry"]) {
  if (entry === undefined) return;
  if (!sameWorkflowValue(entry, readHistoryEntryMeta(entry))) invalidMetadata("history entry fields");
  if (entry.title && !validTitle(entry.title.after)) invalidMetadata("entry title");
}

function checkGuideDelta(before: HistoryMetadata, step: HistoryStep, signal?: AbortSignal) {
  const { workflow, guideParents } = step.metadata;
  if (!workflow) {
    if (guideParents.length) invalidMetadata("guide deltas without workflow");
    return;
  }
  const guides = workflow.after.metadata.guides as WorkflowSceneState["guides"];
  checkGuideParents(before.guideParents, guides);
  let index = 0;
  for (const guide of guides) {
    if (before.guideParents.has(guide.guideId)) continue;
    const delta = guideParents[index++];
    if (delta?.id !== guide.guideId || delta.parent !== guide.parentId) invalidMetadata("guide parent registry delta mismatch");
  }
  if (index !== guideParents.length) invalidMetadata("guide parent registry delta mismatch");
}

function* forwardWindow(branch: ProjectPathBranch, position: number): ProjectPathOperation<{
  anchor: ProjectPathPoint; edges: ProjectPathRecord[];
}> {
  const { to } = yield* moveProjectPath(branch, position);
  const anchorPosition = to.record?.node.checkpointPosition ?? 0;
  const edges: ProjectPathRecord[] = [];
  let cursor = to.record;
  while (cursor && cursor.node.position > anchorPosition) {
    if (edges.length >= CHECKPOINT_HISTORY_STEPS - 1) invalidMetadata("replay exceeds checkpoint cadence");
    edges.push(cursor);
    const { previous, position: currentPosition, baseId, parentId } = cursor.node;
    cursor = previous && decodeProjectPathNode(previous, yield previous);
    if (cursor && (cursor.node.position !== currentPosition - 1 || cursor.node.baseId !== baseId || cursor.node.nodeId !== parentId)) {
      invalidMetadata("replay predecessor binding");
    }
  }
  if ((cursor?.node.position ?? 0) !== anchorPosition || (cursor && !cursor.node.checkpoint)) invalidMetadata("replay checkpoint binding");
  const anchor = cursor ? { record: cursor, token: { position: anchorPosition, editId: cursor.node.nodeId, path: cursor.ref }, root: cursor.node.root, title: cursor.node.title } : { record: null, token: { position: 0, editId: null, path: null }, root: branch.base.root, title: branch.base.title };
  return { anchor, edges: edges.reverse() };
}

/** Use one instance per planner operation with immutable stage/pin readers and a fixed project size. */
export class ProjectRecordMetadataReader {
  readonly #size: WorkflowSize;
  readonly #extents: Extents;
  readonly #options: V6ProjectHistoryOptions;
  readonly #read: RecordReader;
  readonly #lookup: WorkflowRecordLookup;
  readonly #maxStateBytes: number;
  #remaining: number;
  readonly #parts = new WeakMap<Parts, Closure>();
  readonly #partsBytes = new WeakMap<Parts, number>();
  readonly #workflow = new WeakMap<WorkflowStateRef, Closure>();
  #lastWorkflow?: WorkflowStateRef;
  readonly #workflowCache = new Map<Hash, WorkflowStateRef>();

  constructor(size: WorkflowSize, read: RecordReader, lookup: WorkflowRecordLookup, options: V6ProjectHistoryOptions = {}) {
    this.#size = Object.freeze({ ...size });
    this.#extents = workflowExtents(this.#size);
    this.#options = Object.freeze({ ...options });
    this.#maxStateBytes = checkedBudget(options.maxStateBytes ?? defaultStateBytes, "state");
    this.#remaining = checkedBudget(options.maxExpandedBytes ?? maxExpanded, "expansion");
    this.#lookup = lookup;
    this.#read = async ref => {
      this.#charge(ref);
      const raw = await read(ref);
      this.#options.signal?.throwIfAborted();
      if (!(raw instanceof Uint8Array) || raw.byteLength !== ref.rawBytes) invalidMetadata("record length");
      return raw;
    };
  }

  #charge(ref: RecordRef) {
    this.#options.signal?.throwIfAborted();
    checkRecordRawLength(ref.type, ref.rawBytes);
    this.#remaining -= ref.rawBytes;
    if (this.#remaining < 0) invalidMetadata("logical expansion exceeds byte budget");
  }

  #checkState(bytes: number) { if (bytes > this.#maxStateBytes) invalidMetadata("state exceeds byte budget"); }

  #validateWorkflow(workflow: WorkflowStateRef) {
    if (this.#lastWorkflow === workflow || this.#workflow.has(workflow)) return;
    const { ownership, ...metadata } = validateWorkflowSceneState({ ...workflow.metadata, ownership: workflow.ownership }, this.#size);
    if (!sameWorkflowValue(workflow.metadata, metadata) || !sameWorkflowValue(workflow.ownership, ownership)) invalidMetadata("workflow state fields");
    this.#options.signal?.throwIfAborted();
    // 2A index reads and S1 steps carry frozen refs. Mutable input is never cached.
    if (Object.isFrozen(workflow)) this.#lastWorkflow = workflow;
  }

  async #loadWorkflow(hash: Hash, expected?: MetadataRef): Promise<WorkflowStateRef> {
    const { signal } = this.#options;
    signal?.throwIfAborted();
    const cached = this.#workflowCache.get(hash);
    if (cached) {
      if (expected && !sameRecordRef(expected, this.#workflow.get(cached)!.ref)) invalidMetadata("workflow index address");
      this.#workflowCache.delete(hash);
      this.#workflowCache.set(hash, cached);
      return cached;
    }
    const records = new Map<Hash, RecordRef>();
    let bytes = 0;
    const workflow = await readWorkflowIndex(hash, async key => {
      signal?.throwIfAborted();
      const result = await this.#lookup(key);
      const ref = metadataRef(result.header);
      this.#charge(ref);
      if (key === hash && expected && !sameRecordRef(expected, ref)) invalidMetadata("workflow index address");
      bytes += ref.rawBytes + 192;
      this.#checkState(bytes);
      records.set(key, ref);
      return { header: ref, raw: result.raw };
    });
    this.#validateWorkflow(workflow);
    this.#workflow.set(workflow, { ref: metadataRef(records.get(hash)!), records });
    this.#workflowCache.set(hash, workflow);
    if (this.#workflowCache.size > 2) this.#workflowCache.delete(this.#workflowCache.keys().next().value!);
    return workflow;
  }

  async #loadParts(ref: MetadataRef, records: Map<Hash, RecordRef>) {
    const root = metadataRef(ref);
    return readV6ProjectNamedParts(root, this.#size, async address => {
      const raw = await this.#read(address);
      if (!sameRecordRef(address, recordRef(address.type, raw))) invalidMetadata("named part record bytes");
      records.set(address.hash, address);
      this.#checkState(192 * records.size);
      return raw;
    }, this.#options);
  }

  readEffectiveWorkflow(ref: ProjectEffectiveMetadataRefs["workflow"]): Promise<WorkflowStateRef> {
    return ref ? this.#loadWorkflow(ref.hash, metadataRef(ref)) : Promise.resolve(empty.workflow);
  }

  async readBase(base: ProjectBaseMetadata, path: ProjectPathBase): Promise<ProjectMetadataPoint> {
    const { signal } = this.#options;
    signal?.throwIfAborted();
    if (!isV6HistoryId(path.baseId) || !validTitle(base.title) || base.title !== path.title) invalidMetadata("base identity or title");
    const records = new Map<Hash, RecordRef>();
    const parts = base.parts ? await this.#loadParts(base.parts, records) : [];
    const workflow = await this.readEffectiveWorkflow(base.workflow);
    const initial = baseHistoryMetadata(parts, undefined);
    const metadata = workflow === empty.workflow ? initial : applyStepMetadata(initial, { parts: [], workflow: { before: empty.workflow, after: workflow },
      guideParents: workflow.metadata.guides.map(({ guideId: id, parentId: parent }) => ({ id, parent })) }, true, signal);
    this.#checkState(this.#partStateBytes(metadata.parts) + 192 * metadata.guideParents.size);
    if (base.parts) this.#parts.set(metadata.parts, { ref: metadataRef(base.parts), records });
    const result = metadataPoint(path.baseId, 0, base.title, metadata);
    if (path.checkpoint) {
      const decoded = await this.readCheckpoint(path.checkpoint);
      validateProjectPathCheckpoint(path, { record: null, token: { position: 0, editId: null, path: null }, root: path.root, title: path.title }, decoded);
      verifyProjectRecordCheckpoint(result, decoded, signal);
    }
    return result;
  }

  readStep(ref: RecordRef) { return readProjectPathStep(ref, this.#read, hash => this.#loadWorkflow(hash), this.#options); }

  readCheckpoint(ref: RecordRef) {
    return readProjectPathCheckpoint(ref, this.#read, hash => this.#loadWorkflow(hash), this.#options);
  }

  #partStateBytes(parts: Parts): number {
    const cached = this.#partsBytes.get(parts);
    if (cached !== undefined) return cached;
    let bytes = 0;
    for (const part of parts.values()) {
      bytes += partBytes(part);
      this.#checkState(bytes);
    }
    this.#partsBytes.set(parts, bytes);
    return bytes;
  }

  /** Apply a decoded or S1-prepared step against the independently pinned display title. */
  apply(before: ProjectMetadataPoint, step: HistoryStep, displayTitle: string): ProjectMetadataPoint {
    if (typeof displayTitle !== "string") invalidMetadata("display title input");
    return this.#apply(before, step, displayTitle);
  }

  #apply(before: ProjectMetadataPoint, step: HistoryStep, displayTitle?: string): ProjectMetadataPoint {
    const { signal } = this.#options;
    signal?.throwIfAborted();
    if (!isV6HistoryId(step.id) || step.id === before.id || step.parentId !== before.id ||
        step.version !== before.version + 1 || !Number.isSafeInteger(step.version)) invalidMetadata("step identity or parent");
    const { entry, previousEntry, title, workflow, parts, guideParents } = step.metadata;
    checkEntry(entry);
    checkEntry(previousEntry);
    const retitle = entry?.title;
    if (!!title !== !!retitle || title?.after !== retitle?.after ||
        (retitle && displayTitle !== undefined && retitle.before !== displayTitle)) invalidMetadata("entry title delta mismatch");
    if (workflow) {
      this.#validateWorkflow(workflow.before);
      this.#validateWorkflow(workflow.after);
      if (sameWorkflowRef(workflow.before, workflow.after)) invalidMetadata("empty workflow delta");
    }
    checkGuideDelta(before.metadata, step, signal);
    const ids = new Set<string>();
    let bytes = this.#partStateBytes(before.metadata.parts);
    for (const delta of parts) {
      if (ids.has(delta.id) || samePart(delta.before, delta.after)) invalidMetadata("named part delta");
      ids.add(delta.id);
      for (const part of [delta.before, delta.after]) {
        if (!part) continue;
        if (part.id !== delta.id) invalidMetadata("named part identity");
        checkPart(part, this.#extents);
      }
      bytes += partBytes(delta.after) - partBytes(delta.before);
    }
    this.#checkState(bytes + 192 * (before.metadata.guideParents.size + guideParents.length));
    const metadata = applyStepMetadata(before.metadata, step.metadata, true, signal);
    this.#partsBytes.set(metadata.parts, bytes);
    return metadataPoint(step.id, step.version, before.timelineTitle, metadata);
  }

  /** Replay the selected admitted path from its latest checkpoint at or before the target. */
  async replay(base: ProjectBaseMetadata, branch: ProjectPathBranch, position = branch.cursor.position): Promise<ProjectMetadataPoint> {
    const { signal } = this.#options;
    if (base.title !== branch.base.title) invalidMetadata("base title");
    const { anchor, edges } = await readProjectPath(forwardWindow(branch, position), this.#read, signal);
    let current: ProjectMetadataPoint;
    if (anchor.record) {
      const decoded = await this.readCheckpoint(anchor.record.node.checkpoint!);
      validateProjectPathCheckpoint(branch.base, anchor, decoded);
      const { metadata } = decoded.checkpoint;
      checkEntry(metadata.entry);
      if ((metadata.title ?? base.title) !== anchor.title) invalidMetadata("checkpoint timeline title");
      for (const part of metadata.parts.values()) {
        checkPart(part, this.#extents);
      }
      this.#checkState(this.#partStateBytes(metadata.parts) + 192 * metadata.guideParents.size);
      current = metadataPoint(anchor.record.node.nodeId, anchor.token.position, branch.base.title, metadata);
    } else {
      current = await this.readBase(base, branch.base);
    }
    let previous = anchor.record;
    for (const edge of edges) {
      const step = await this.readStep(edge.node.step);
      validateProjectPathStep(branch.base, previous, edge, step);
      // A prior append checked the display title. Copies and summary edits can change it independently.
      current = this.#apply(current, step.step);
      if (current.timelineTitle !== edge.node.title) invalidMetadata("timeline title binding");
      previous = edge;
    }
    signal?.throwIfAborted();
    return current;
  }

  #intern(intern: InternWorkflowRecord, prior?: Closure): InternWorkflowRecord {
    return async (type, raw) => {
      this.#options.signal?.throwIfAborted();
      const expected = Object.freeze(recordRef(type, raw));
      const known = prior?.records.get(expected.hash);
      if (known && sameRecordRef(expected, known)) return expected;
      this.#charge(expected);
      const actual = await intern(type, raw);
      this.#options.signal?.throwIfAborted();
      if (!actual || !sameRecordRef(expected, actual)) invalidMetadata("interned record address");
      return expected;
    };
  }

  /** Produce canonical head addresses. The prior metadata, when present, has already been checked against its pinned refs. */
  async deriveEffectiveRefs(metadata: HistoryMetadata, intern: InternWorkflowRecord,
    prior?: HistoryMetadata): Promise<ProjectEffectiveMetadataRefs> {
    this.#options.signal?.throwIfAborted();
    const priorParts = prior && this.#parts.get(prior.parts);
    const parts = metadata.parts.size ? this.#parts.get(metadata.parts)?.ref ??
      await writeV6ProjectNamedParts(metadata.parts.values(), this.#size, this.#intern(intern, priorParts), this.#options) : null;
    const workflow = await this.#deriveWorkflow(metadata.workflow, intern, prior?.workflow);
    return Object.freeze({ parts: parts && metadataRef(parts), workflow });
  }

  async #deriveWorkflow(workflow: WorkflowStateRef, intern: InternWorkflowRecord, prior?: WorkflowStateRef) {
    this.#validateWorkflow(workflow);
    if (sameWorkflowRef(empty.workflow, workflow)) return null;
    const known = this.#workflow.get(workflow);
    if (known) return known.ref;
    const previous = prior && this.#workflow.get(prior);
    const writer = createWorkflowIndexWriter(this.#intern(intern, previous));
    if (prior && previous) {
      if (sameWorkflowRef(prior, workflow)) return previous.ref;
      if (!sameRecordRef(await writer.write(prior), previous.ref)) invalidMetadata("prior workflow index identity");
    }
    return metadataRef(await writer.write(workflow));
  }

  /** Check proposed addresses against independently replayed metadata and their verified record closures. */
  async verifyEffectiveRefs(metadata: HistoryMetadata, proposed: ProjectEffectiveMetadataRefs): Promise<void> {
    const { signal } = this.#options;
    signal?.throwIfAborted();
    const { parts, workflow } = proposed;
    if ((parts === null) !== (metadata.parts.size === 0) ||
        (workflow === null) !== sameWorkflowRef(empty.workflow, metadata.workflow)) invalidMetadata("effective empty address");
    if (parts) {
      const ref = metadataRef(parts);
      const known = this.#parts.get(metadata.parts);
      if (!known || !sameRecordRef(known.ref, ref)) {
        const records = new Map<Hash, RecordRef>();
        if (!sameParts(metadata.parts, await this.#loadParts(ref, records), signal)) invalidMetadata("effective named parts mismatch");
        this.#parts.set(metadata.parts, { ref, records });
      }
    }
    if (workflow) {
      const ref = metadataRef(workflow);
      const known = this.#workflow.get(metadata.workflow);
      if (!known || !sameRecordRef(known.ref, ref)) {
        const actual = await this.#loadWorkflow(ref.hash, ref);
        if (!sameWorkflowRef(metadata.workflow, actual)) invalidMetadata("effective workflow mismatch");
        this.#workflow.set(metadata.workflow, this.#workflow.get(actual)!);
      }
    }
    signal?.throwIfAborted();
  }
}

export const PROJECT_ATTACHMENTS_TYPE = V6_SIDE_DATA_TYPE;
export const PROJECT_ATTACHMENTS_TAG = "project.attachments@3";
export const MAX_PROJECT_ATTACHMENTS_BYTES = 2048;
export const PROJECT_ATTACHMENT_EXTRAS_TAG = "project.attachments.extras@3";

const assetTypes = {
  assets: V6_SIDE_DATA_TYPE, attachments: V6_SIDE_REF_TABLE_TYPE, evidence: V6_SIDE_DATA_TYPE, inspection: V6_SIDE_DATA_TYPE,
  originals: V6_SIDE_REF_TABLE_TYPE, recipes: V6_SIDE_DATA_TYPE, referenceAssets: V6_SIDE_DATA_TYPE,
  sideRefs: V6_SIDE_REF_TABLE_TYPE, skillSnapshots: V6_SIDE_DATA_TYPE, workflowHistory: V6_SIDE_DATA_TYPE,
  workflowRun: V6_SIDE_DATA_TYPE,
} as const satisfies Record<keyof V6ProjectAssetRefs, number>;
const slotNames = { siteLink: "site.json", contextBundle: "context.vpage" } as const satisfies Record<string, keyof ProjectSlotInput>;
const roleTypes = {
  ...assetTypes, siteLink: V6_SIDE_DATA_TYPE, contextBundle: V6_SIDE_DATA_TYPE, manifestExtras: V6_SIDE_DATA_TYPE,
} as const;

type AssetRole = keyof typeof assetTypes;
type SlotRole = keyof typeof slotNames;
export type ProjectAttachmentRole = keyof typeof roleTypes;
const roles = (Object.keys(roleTypes) as ProjectAttachmentRole[]).sort();
type TypedRef<T extends number> = RecordRef & Readonly<{ type: T }>;
export type ProjectAttachmentsRef = TypedRef<typeof PROJECT_ATTACHMENTS_TYPE>;
export type ProjectAttachmentRoles = Readonly<{ [K in ProjectAttachmentRole]?: TypedRef<(typeof roleTypes)[K]> }>;
export type ProjectAttachmentsDescriptor = Readonly<{ tag: typeof PROJECT_ATTACHMENTS_TAG; roles: ProjectAttachmentRoles }>;
export type ProjectAttachmentsRecord = Readonly<{ ref: ProjectAttachmentsRef; descriptor: ProjectAttachmentsDescriptor }>;
export type ProjectAttachmentContext = Pick<V6ProjectManifest, "mode" | "size" | "sourceFormat">;
export type ProjectAttachmentManifestExtras = Pick<V6ProjectManifest, "extensions" | "optionalRefs">;

type AttachmentData = Pick<V6ProjectAssetsInput, AssetRole> &
  { [K in SlotRole]?: ProjectSlotInput[(typeof slotNames)[K]] } & { manifestExtras?: ProjectAttachmentManifestExtras };
/** Omit a role to carry it forward. Null removes that role. Empty collections remain present. */
export type ProjectAttachmentChanges = Readonly<{ [K in ProjectAttachmentRole]?: AttachmentData[K] | null }>;
export type StageProjectAttachmentsOptions = Readonly<{
  signal?: AbortSignal; previous?: ProjectAttachmentsRecord | null; assets?: Omit<WriteV6ProjectAssetsOptions, "signal">;
  slots?: Omit<ProjectSlotOptions, "signal">;
}>;

export type ProjectAttachmentAuthority = Readonly<{
  /** Backend-selected head reference and its verified, still-pinned reader. */
  ref: ProjectAttachmentsRef | null; read: RecordReader; context: ProjectAttachmentContext;
  /** Set after proving that all accepted full-history links remain valid on the retained path. */
  recipeLinksRemainValid?: true;
}>;
type ClosureVisitor = (ref: RecordRef, role: ProjectAttachmentRole | "descriptor", source: "next" | "previous") => void;
export type ResolveProjectAttachmentsOptions = Readonly<{
  signal?: AbortSignal; previous?: ProjectAttachmentAuthority; assets?: Omit<V6ProjectAssetsOptions, "signal">;
  slots?: Omit<ProjectSlotOptions, "signal">;
  /** Request the old/new reference payloads only for a side-write authority check. */
  referenceManifests?: boolean;
  /** Verified reads in codec order, including the previous descriptor. Deduplicate by global hash and discard on failure. */
  visit?: ClosureVisitor;
}>;
export type ResolvedProjectAttachments = Readonly<{
  previousRef: ProjectAttachmentsRef | null; record: ProjectAttachmentsRecord | null;
  changedRoles: readonly ProjectAttachmentRole[];
  /** Resolved roles only. Omitted roles may still be present on record.descriptor.roles. */
  assets: ReadV6ProjectAssets; slots: ProjectSlots; manifestExtras?: ProjectAttachmentManifestExtras;
  referenceAssetsId: string | null; references?: ProjectRecordReferenceManifests;
}>;

function invalidAttachments(field: string): never {
  throw new TypeError(`Invalid project record attachments ${field}`);
}

function attachmentsObject(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!hasFields(value, [], allowed)) invalidAttachments("fields");
  return value;
}

function attachmentsCheckedRef(value: unknown, expected?: number): RecordRef {
  const { type, hash, rawBytes } = attachmentsObject(value, ["type", "hash", "rawBytes"]);
  if (typeof type !== "number" || type === 1 || isDirectoryRecordType(type) ||
      typeof hash !== "string" || typeof rawBytes !== "number" ||
      (expected !== undefined && (type !== expected || rawBytes === 0))) invalidAttachments("record reference");
  hashToBytes(hash);
  checkRecordRawLength(type, rawBytes);
  return Object.freeze({ type, hash, rawBytes });
}

function checkedRoles(value: unknown): ProjectAttachmentRoles {
  const fields = attachmentsObject(value, roles);
  const refs: Partial<Record<ProjectAttachmentRole, RecordRef>> = {};
  const byHash = new Map<string, RecordRef>();
  for (const role of roles) {
    if (!Object.hasOwn(fields, role)) continue;
    const ref = attachmentsCheckedRef(fields[role], roleTypes[role]);
    if (role === "manifestExtras" && ref.rawBytes > MAX_V6_SMALL_RECORD_BYTES) invalidAttachments("manifest extras length");
    const prior = byHash.get(ref.hash);
    if (prior && !sameRecordRef(prior, ref)) invalidAttachments("conflicting record address");
    byHash.set(ref.hash, ref);
    refs[role] = ref;
  }
  if (!byHash.size) invalidAttachments("empty descriptor");
  return Object.freeze(refs) as ProjectAttachmentRoles;
}

function boundedRef(value: unknown, max: number): ProjectAttachmentsRef {
  const ref = attachmentsCheckedRef(value, PROJECT_ATTACHMENTS_TYPE);
  if (ref.rawBytes > max) invalidAttachments("descriptor length");
  return ref as ProjectAttachmentsRef;
}

function verifyRaw(ref: RecordRef, raw: Uint8Array): void {
  if (!(raw instanceof Uint8Array) || raw.byteLength !== ref.rawBytes ||
      !sameRecordRef(ref, recordRef(ref.type, raw))) invalidAttachments("record content address");
}

async function readVerified(ref: RecordRef, read: RecordReader, signal?: AbortSignal): Promise<Uint8Array> {
  signal?.throwIfAborted();
  const address = Object.freeze({ type: ref.type, hash: ref.hash, rawBytes: ref.rawBytes });
  const bytes = await read(address);
  signal?.throwIfAborted();
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== address.rawBytes) invalidAttachments("record length");
  const raw = new Uint8Array(bytes);
  verifyRaw(address, raw);
  return raw;
}

/** Direct canonical JSON payload for a local type-10 record. Use null for no descriptor. */
export function encodeProjectAttachments(input: ProjectAttachmentRoles): ProjectAttachmentsRecord & { raw: Uint8Array } {
  const descriptor = Object.freeze({ tag: PROJECT_ATTACHMENTS_TAG, roles: checkedRoles(input) });
  const raw = canonicalJsonBytes(descriptor);
  const ref = boundedRef(recordRef(PROJECT_ATTACHMENTS_TYPE, raw), MAX_PROJECT_ATTACHMENTS_BYTES);
  return { descriptor, ref, raw };
}

export function decodeProjectAttachments(address: RecordRef, raw: Uint8Array): ProjectAttachmentsRecord {
  const ref = boundedRef(address, MAX_PROJECT_ATTACHMENTS_BYTES);
  verifyRaw(ref, raw);
  const fields = attachmentsObject(parseCanonicalJson(raw), ["tag", "roles"]);
  if (fields.tag !== PROJECT_ATTACHMENTS_TAG) invalidAttachments("descriptor tag");
  const descriptor = Object.freeze({ tag: PROJECT_ATTACHMENTS_TAG, roles: checkedRoles(fields.roles) });
  return Object.freeze({ ref, descriptor });
}

export async function readProjectAttachmentDescriptor(address: ProjectAttachmentsRef | null, read: RecordReader,
  signal?: AbortSignal): Promise<ProjectAttachmentsRecord | null> {
  signal?.throwIfAborted();
  if (address === null) return null;
  const ref = boundedRef(address, MAX_PROJECT_ATTACHMENTS_BYTES);
  return decodeProjectAttachments(ref, await readVerified(ref, read, signal));
}

/** Direct GC edges in UTF-8 role order. Preserve every role, including repeated addresses. */
export function* projectAttachmentReferences({ roles: refs }: ProjectAttachmentsDescriptor):
IterableIterator<Readonly<{ role: ProjectAttachmentRole; ref: RecordRef }>> {
  for (const role of roles) {
    const ref = refs[role];
    if (ref !== undefined) yield { role, ref };
  }
}

function manifestExtras(value: unknown): ProjectAttachmentManifestExtras {
  const fields = attachmentsObject(value, ["extensions", "optionalRefs"]);
  const extras: { extensions?: V6ProjectManifest["extensions"]; optionalRefs?: readonly RecordRef[] } = {};
  if (Object.hasOwn(fields, "extensions")) {
    const extension = fields.extensions;
    if (!extension || typeof extension !== "object" || Array.isArray(extension)) invalidAttachments("manifest extensions");
    extras.extensions = extension as V6ProjectManifest["extensions"];
  }
  if (Object.hasOwn(fields, "optionalRefs")) {
    if (!Array.isArray(fields.optionalRefs)) invalidAttachments("optional manifest references");
    const byHash = new Map<string, RecordRef>();
    extras.optionalRefs = Object.freeze(Array.from(fields.optionalRefs, value => {
      const ref = attachmentsCheckedRef(value);
      const prior = byHash.get(ref.hash);
      if (prior && !sameRecordRef(prior, ref)) invalidAttachments("conflicting optional manifest address");
      byHash.set(ref.hash, ref);
      return ref;
    }));
  }
  return Object.freeze(extras);
}

/** The optionalRefs are ordered opaque addresses, as in the v6 manifest. Their content is verified by the resolver. */
export function decodeProjectAttachmentManifestExtras(address: RecordRef, raw: Uint8Array): ProjectAttachmentManifestExtras {
  const ref = boundedRef(address, MAX_V6_SMALL_RECORD_BYTES);
  verifyRaw(ref, raw);
  const { tag, ...extras } = attachmentsObject(parseCanonicalJson(raw), ["tag", "extensions", "optionalRefs"]);
  if (tag !== PROJECT_ATTACHMENT_EXTRAS_TAG) invalidAttachments("manifest extras tag");
  const parsed = manifestExtras(extras);
  freezeHistoryValue(parsed.extensions);
  return parsed;
}

async function put(intern: InternSideRecord, ref: ProjectAttachmentsRef, raw: Uint8Array, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const actual = await intern(ref.type, raw);
  signal?.throwIfAborted();
  if (!actual || !sameRecordRef(ref, actual)) invalidAttachments("interned record address");
}

function checkOriginals(context: ProjectAttachmentContext, originals: RecordRef | undefined) {
  if (context.sourceFormat !== undefined && originals === undefined) invalidAttachments("source format without originals");
}

/** Stage replacement role data through 2A, keeping previous roles by address. Discard the lease on failure. */
export async function stageProjectAttachments(context: ProjectAttachmentContext, changes: ProjectAttachmentChanges,
  intern: InternSideRecord, options: StageProjectAttachmentsOptions = {}): Promise<ProjectAttachmentsRecord | null> {
  const { signal, previous } = options;
  signal?.throwIfAborted();
  const patch = { ...attachmentsObject(changes, roles) } as ProjectAttachmentChanges;
  const refs: Partial<Record<ProjectAttachmentRole, RecordRef>> = { ...previous?.descriptor.roles };
  const assets: V6ProjectAssetsInput = { mode: context.mode, size: context.size,
    ...(patch.originals != null && { sourceFormat: context.sourceFormat }) };
  const slots: ProjectSlotInput = {};
  for (const role of roles) {
    if (!Object.hasOwn(patch, role)) continue;
    const value = patch[role];
    if (value === null) delete refs[role];
    else if (value === undefined) invalidAttachments(`${role} change`);
    else if (Object.hasOwn(assetTypes, role)) Object.assign(assets, { [role]: value });
    else if (Object.hasOwn(slotNames, role)) Object.assign(slots, { [slotNames[role as SlotRole]]: value });
  }
  if (patch.originals == null) checkOriginals(context, refs.originals);
  const extraRaw = patch.manifestExtras == null ? undefined :
    canonicalJsonBytes({ tag: PROJECT_ATTACHMENT_EXTRAS_TAG, ...manifestExtras(patch.manifestExtras) });
  const extraRef = extraRaw && boundedRef(recordRef(PROJECT_ATTACHMENTS_TYPE, extraRaw), MAX_V6_SMALL_RECORD_BYTES);
  const staged = await writeV6ProjectAssets(assets, intern, { ...options.assets, signal });
  const writtenSlots = await writeProjectSlots(slots, intern, { ...options.slots, signal });
  Object.assign(refs, staged);
  for (const role of Object.keys(slotNames) as SlotRole[]) {
    const ref = writtenSlots[slotNames[role]];
    if (ref !== undefined) refs[role] = ref;
  }
  if (extraRaw && extraRef) {
    if (!attachmentsSameRef(refs.manifestExtras, extraRef)) await put(intern, extraRef, extraRaw, signal);
    refs.manifestExtras = extraRef;
  }
  signal?.throwIfAborted();
  if (!Object.keys(refs).length) return null;
  const { ref, raw, descriptor } = encodeProjectAttachments(refs as ProjectAttachmentRoles);
  if (previous && sameRecordRef(ref, previous.ref)) return previous;
  await put(intern, ref, raw, signal);
  return Object.freeze({ ref, descriptor });
}

const referenceCollection = "project.referenceAssets@1";

/** Read the canonical ordered item addresses through the selected record scope. */
export async function* readProjectReferenceItems(ref: RecordRef, read: RecordReader, signal?: AbortSignal) {
  const row = attachmentsObject(await readV6SideJson(ref, read, { signal }), ["kind", "value"]);
  if (row.kind !== referenceCollection) invalidAttachments("reference collection kind");
  const { items } = attachmentsObject(row.value, ["items"]);
  yield* readV6SideRefs(attachmentsCheckedRef(items, V6_SIDE_REF_TABLE_TYPE), read, { signal, expectedType: V6_SIDE_DATA_TYPE });
}

/** Stage only the new raster and link it after the pinned item addresses. Commit admission verifies both collections. */
export async function stageProjectReferenceAppend(context: ProjectAttachmentContext, previous: ProjectAttachmentsRecord | null,
  asset: ReferenceAsset, read: RecordReader, intern: InternSideRecord, signal?: AbortSignal) {
  const roles = previous?.descriptor.roles;
  checkOriginals(context, roles?.originals);
  const prior = roles?.referenceAssets;
  const [checked] = readReferenceAssets([asset]);
  const bytes = await writeV6SideBytes([decodeReferenceBase64(checked.base64)], intern,
    { signal, maxExpandedBytes: BigInt(maxReferenceBytes) });
  const item = await writeV6SideJson({ kind: "project.referenceAssets.item@1", value: { ...referenceAssetMetadata(checked), bytes } },
    intern, { signal });
  async function* appended() {
    if (prior) yield* readProjectReferenceItems(prior, read, signal);
    yield item;
  }
  const items = await writeV6SideRefs(appended(), intern, { signal, expectedType: V6_SIDE_DATA_TYPE });
  const collection = await writeV6SideJson({ kind: referenceCollection, value: { items } }, intern, { signal });
  const { ref, raw } = encodeProjectAttachments({ ...roles, referenceAssets: boundedRef(collection, MAX_V6_SMALL_RECORD_BYTES) });
  await put(intern, ref, raw, signal);
  return ref;
}

function attachmentsSameRef(left?: RecordRef | null, right?: RecordRef | null): boolean {
  if (!left || !right) return left === right;
  if (left.hash !== right.hash) return false;
  if (!sameRecordRef(left, right)) invalidAttachments("conflicting record address");
  return true;
}

function needsRecheck(role: ProjectAttachmentRole, context: ProjectAttachmentContext, options: ResolveProjectAttachmentsOptions): boolean {
  const previous = options.previous;
  if (!previous) return false;
  if (role === "originals") return previous.context.sourceFormat !== context.sourceFormat;
  if (role !== "recipes") return false;
  if (context.mode !== previous.context.mode) return true;
  if (context.mode === "full" ? !previous.recipeLinksRemainValid : options.assets?.hasRecipeMarker) return true;
  const { width, height, length } = previous.context.size;
  return context.size.width < width || context.size.height < height || context.size.length < length;
}

/** Reuse immutable slices within one pin, retaining at most one reference image's worth of bytes. */
export function cacheReferenceRecords(read: RecordReader, signal?: AbortSignal): RecordReader {
  const records = new Map<string, Uint8Array>();
  let bytes = 0;
  return async ref => {
    signal?.throwIfAborted();
    const key = `${ref.type}:${ref.rawBytes}:${ref.hash}`;
    const prior = records.get(key);
    if (prior) return prior;
    const raw = await read(ref);
    signal?.throwIfAborted();
    if (!records.has(key) && raw.byteLength <= maxReferenceBytes) {
      for (const [old, entry] of records) {
        if (bytes + raw.byteLength <= maxReferenceBytes && records.size < 128) break;
        records.delete(old);
        bytes -= entry.byteLength;
      }
      records.set(key, raw);
      bytes += raw.byteLength;
    }
    return raw;
  };
}

async function verifyRole<T>(read: RecordReader, role: ProjectAttachmentRole, source: "next" | "previous",
  options: ResolveProjectAttachmentsOptions, verify: (read: RecordReader) => Promise<T>): Promise<T> {
  const load: RecordReader = ref => readVerified(ref, read, options.signal);
  const verified = role === "referenceAssets" ? cacheReferenceRecords(load, options.signal) : load;
  let visit = options.visit;
  try {
    return await verify(async ref => {
      const raw = await verified(ref);
      visit?.(Object.freeze({ ...ref }), role, source);
      options.signal?.throwIfAborted();
      return raw;
    });
  } finally {
    // Returned 2A iterators keep hash verification and the pin's lifetime without retaining the visitor.
    visit = undefined;
  }
}

function readAssetRole(role: AssetRole, ref: RecordRef, context: ProjectAttachmentContext, read: RecordReader,
  options: ResolveProjectAttachmentsOptions): Promise<ReadV6ProjectAssets> {
  // The 2A asset reader only consumes these context fields and the eleven asset refs.
  const manifest = { mode: context.mode, size: context.size, [role]: ref,
    ...(role === "originals" && { sourceFormat: context.sourceFormat }) } as V6ProjectManifest;
  return readV6ProjectAssets(manifest, read, { ...options.assets, signal: options.signal });
}

async function readExtras(ref: RecordRef, read: RecordReader): Promise<ProjectAttachmentManifestExtras> {
  const root = boundedRef(ref, MAX_V6_SMALL_RECORD_BYTES);
  const extras = decodeProjectAttachmentManifestExtras(root, await read(root));
  for (const target of extras.optionalRefs ?? []) await read(target);
  return extras;
}

function referenceManifest(ref: RecordRef, assets: ReadV6ProjectAssets, read: RecordReader, signal?: AbortSignal): ProjectRecordReferenceManifest {
  if (!assets.referenceAssets) invalidAttachments("missing verified reference assets");
  return Object.freeze({ id: ref.hash, items: { [Symbol.asyncIterator]: () => readProjectReferenceItems(ref, read, signal) },
    assets: assets.referenceAssets });
}

/** Verify changed closures with a lease-scoped reader. Reuse only equal roots from the authoritative pin.
 * Bind the before/after attachment addresses to the recomputed heads during the transaction.
 * Slot and archival data are opaque to project permissions, history and scene derivation.
 */
export async function resolveProjectAttachments(address: ProjectAttachmentsRef | null, context: ProjectAttachmentContext,
  read: RecordReader, options: ResolveProjectAttachmentsOptions = {}): Promise<ResolvedProjectAttachments> {
  const { previous, signal } = options;
  signal?.throwIfAborted();
  const nextRef = address === null ? null : boundedRef(address, MAX_PROJECT_ATTACHMENTS_BYTES);
  const before = previous ? await readProjectAttachmentDescriptor(previous.ref, previous.read, signal) : null;
  if (before) options.visit?.(before.ref, "descriptor", "previous");
  const previousRef = before?.ref ?? null;
  const usePrevious = attachmentsSameRef(nextRef, previousRef);
  const record = usePrevious ? before : await readProjectAttachmentDescriptor(nextRef, read, signal);
  if (record && !usePrevious) options.visit?.(record.ref, "descriptor", "next");
  const oldRoles = before?.descriptor.roles;
  const newRoles = record?.descriptor.roles;
  checkOriginals(context, newRoles?.originals);
  const changedRoles: ProjectAttachmentRole[] = [];
  const assets: ReadV6ProjectAssets = { readonlyReason: null };
  const slots: ProjectSlots = {};
  let extras: ProjectAttachmentManifestExtras | undefined;
  for (const role of roles) {
    signal?.throwIfAborted();
    const ref = newRoles?.[role];
    const changed = !attachmentsSameRef(ref, oldRoles?.[role]);
    if (changed) changedRoles.push(role);
    if (!ref || (!changed && !needsRecheck(role, context, options))) continue;
    if (role === "recipes" && context.mode === "current" && previous?.context.mode === "full" &&
        !options.assets?.hasRecipeMarker) invalidAttachments("current recipes require the pinned cursor marker selection");
    const load = changed ? read : previous!.read;
    await verifyRole(load, role, changed ? "next" : "previous", options, async verified => {
      if (role === "manifestExtras") extras = await readExtras(ref, verified);
      else if (Object.hasOwn(slotNames, role)) {
        Object.assign(slots, await readProjectSlots({ [slotNames[role as SlotRole]]: ref }, verified, { ...options.slots, signal }));
      } else Object.assign(assets, await readAssetRole(role as AssetRole, ref, context, verified, options));
    });
  }
  const referenceRef = newRoles?.referenceAssets;
  let references: ProjectRecordReferenceManifests | undefined;
  if (options.referenceManifests && referenceRef && changedRoles.includes("referenceAssets")) {
    const oldRef = oldRoles?.referenceAssets;
    const prior = oldRef ? await verifyRole(previous!.read, "referenceAssets", "previous", options, async verified =>
      referenceManifest(oldRef, await readAssetRole("referenceAssets", oldRef, previous!.context, verified, options), verified, signal),
    ) : null;
    references = Object.freeze({ before: prior, after: referenceManifest(referenceRef, assets, read, signal) });
  }
  signal?.throwIfAborted();
  return Object.freeze({ previousRef, record, changedRoles: Object.freeze(changedRoles), assets: Object.freeze(assets), slots: Object.freeze(slots), ...(extras && { manifestExtras: extras }), referenceAssetsId: referenceRef?.hash ?? null,
    ...(references && { references }) });
}

type SideValues = {
  agentReceipts: StoredAgentReceipt; workflowRuns: ExecutionRow; workflowReceipts: ExecutionReceipt;
  workflowArchives: ExecutionRow & { archiveHead?: { revision: number; baseMarker: string } };
};
type DomainProjectRecordSideRow = {
  [K in ProjectSideWrite["store"]]: { readonly store: K; readonly id: string; readonly value: SideValues[K] };
}[ProjectSideWrite["store"]];
export type ProjectRecordSideRow = DomainProjectRecordSideRow | CapturedWorkflowSide;

/** Fields of the v3 control message consumed here. The planner verifies its canonical digest. */
export type ProjectRecordSideInput = Readonly<{
  projectId: string; opId: string; digest: string; origin: ProjectWriteOrigin; guard: Readonly<ActiveWorkflowState> | null;
  sideChecks: readonly ProjectSideCheck[]; sideRefs: readonly RecordRef[]; result?: RecordRef;
}>;

export type ProjectRecordSideOptions = Readonly<{
  signal?: AbortSignal;
  /** Tighten the binary reconstruction budget for this side write set, including repeated occurrences. */
  maxEntityBytes?: number;
}>;

export type ProjectRecordSideHead = Readonly<{
  id: string; generation: number; summary: Pick<ProjectSummaryFields, "size" | "workflowMode" | "archived">;
  referenceAssetsId?: string | null;
  refs?: ProjectHeadRefs;
}>;

/** Agent provenance comes from the authorized entry point, independently of staged rows. */
export type ProjectRecordAgentBinding = Readonly<{
  windowSessionId: string; operationId: string; requestDigest: string | null;
  /** A trusted receipt settlement with no project effect may use its entry point's non-agent origin. */
  receiptOnly?: true;
}>;

export type ProjectRecordSideLive = Readonly<{
  authorizedOrigin: ProjectWriteOrigin; agent?: ProjectRecordAgentBinding; before: ProjectRecordSideHead | null;
  /** Recomputed primary head, or null for a deletion. */
  after: ProjectRecordSideHead | null; mutation: ProjectMutation["kind"];
  /** Undefined means the adapter did not read the active slot. Null proves no row exists. */
  activeWorkflow?: Readonly<ActiveWorkflowState> | null;
  /** Omitted key means unread, null proves missing, "present" is an existing insert-only row. */
  sideVersions: ReadonlyMap<string, number | null | "present">;
}>;

type AgentFacts = Omit<ProjectRecordAgentBinding, "receiptOnly"> &
  Readonly<{ before: number; after: number; changed: number; canSettleOnly: boolean;
    existingRun?: Readonly<{ runId: string; runVersion: number }> }>;
type WorkflowFacts = Readonly<{
  after: Readonly<ActiveWorkflowState>; replication: boolean; hasReceipt: boolean; openingReceipt: boolean;
  openingResult?: RecordRef; archiveRevision?: number;
  /** For an opening, prove that the proposed run ID was never archived. */
  archiveLookup?: string;
}>;
type ReferenceAppend = Readonly<{ before: string | null; after: string }>;
type Evidence = Readonly<{
  input: ProjectRecordSideInput; agent?: AgentFacts; workflow?: WorkflowFacts; referenceAppend?: ReferenceAppend;
}>;

export type ProjectRecordSideEvidence = Evidence;

export function isStrictWorkflowOpening(control: Pick<Commit, "origin" | "opId" | "guard" | "mutation" | "result">,
  intent: ProjectEditIntent): boolean {
  return control.origin === "workflow" && control.guard === null && control.mutation.kind === "update" &&
    /^workflow-opening:[a-f0-9]{64}$/u.test(control.opId) && control.result?.type === 10 &&
    intent.size.kind === "keep" && intent.permissions === null && intent.attachments === undefined &&
    intent.summary?.workflowMode === "strict_replication" && Object.keys(intent.summary).length === 1;
}

/** The verifier owns this evidence and the transaction separately fences the exact observed predecessor slot. */
export function matchesStrictWorkflowOpening(evidence: Evidence | undefined, control: Pick<ProjectRecordSideInput, "projectId" | "opId" | "origin" | "digest" | "guard" | "result">,
  activeWorkflow: ProjectRecordSideLive["activeWorkflow"]): boolean {
  if (!evidence || !evidence.workflow?.openingResult || !control.result ||
      !sameRecordRef(evidence.workflow.openingResult, control.result) || !evidence.workflow.replication ||
      activeWorkflow === undefined || (activeWorkflow && (!activeWorkflow.archived || activeWorkflow.runId === evidence.workflow.after.runId))) return false;
  const { input } = evidence;
  const slot = input.sideChecks[0];
  return control.projectId === input.projectId && control.opId === input.opId && control.digest === input.digest &&
    control.origin === "workflow" && input.origin === control.origin && control.guard === null && input.guard === null &&
    slot?.store === "workflowRuns" && slot.runVersion === (activeWorkflow?.runVersion ?? null);
}

/** Commit to the full domain receipt without storing its artifacts in the bounded result record. */
export async function workflowExecutionResult(receipt: ExecutionReceipt) {
  return workflowResult(receipt);
}

function workflowResult(receipt: Pick<ExecutionReceipt, "id" | "digest" | "operation"> | ObjectValue,
  candidates?: ReadonlyMap<unknown, OpenCandidate>) {
  const { id, digest, operation } = receipt;
  return { kind: "workflow-execution" as const, id, digest, rowDigest: workflowReceiptRowDigest(receipt, candidates),
    ...(plain(operation) && { operation: { digest: operation.digest, receipt: toProjectJson(operation.receipt) } }) };
}
export type ProjectRecordSideDecision = | { status: "ok" } | { status: "conflict" | "invalid"; message: string };
const sideKind = "project-side-write";
const maxSides = 16;
const presets = ["standard", "exterior", "create_workshop", "replication"];
const hexDigest = /^[0-9a-f]{64}$/iu;
const strictWriteError = "This project is in strict replication mode. Use the workflow gates or ask the user to switch to free mode.";
type ObjectValue = Record<string, unknown>;

function invalidSides(field: string): never {
  throw new TypeError(`Invalid project record side ${field}`);
}

function plain(value: unknown): value is ObjectValue {
  return value !== null && typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function id(value: unknown, limit = 512): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit &&
    !/[\uD800-\uDFFF]/u.test(value) && utf8.encode(value).length <= limit;
}

/** The original v2 storage lookup key. */
export function projectRecordSideKey({ store, id }: Pick<ProjectSideCheck, "store" | "id">): string {
  return JSON.stringify([store, id]);
}

function runState(value: unknown): value is ObjectValue & ActiveWorkflowState {
  return plain(value) && id(value.runId) && isCounter(value.runVersion, 1) &&
    (!Object.hasOwn(value, "archived") || typeof value.archived === "boolean");
}


function copyChecks(projectId: string, checks: readonly unknown[]): readonly Readonly<ProjectSideCheck>[] {
  if (!id(projectId) || !Array.isArray(checks) || checks.length > maxSides) invalidSides("check set");
  const seen = new Set<string>();
  return checks.map(check => {
    if (!sideCheck(check, projectId)) invalidSides("check");
    const key = projectRecordSideKey(check);
    if (seen.has(key)) invalidSides("duplicate check");
    seen.add(key);
    return Object.freeze({ ...check });
  });
}

function exactRef(value: unknown): RecordRef { return checkedRecordRef(value, V6_SIDE_DATA_TYPE, 48); }

function copyInput(input: ProjectRecordSideInput): ProjectRecordSideInput {
  const { projectId, opId, digest, origin, guard, sideChecks, sideRefs, result } = input;
  if (!Array.isArray(sideChecks) || sideChecks.length > maxSides) invalidSides("check set");
  try {
    checkGuard(guard);
    checkSides(sideChecks, sideRefs, projectId, "none", guard);
  } catch (error) {
    invalidSides(String(error));
  }
  return freeze(structuredClone({ projectId, opId, digest, origin, guard, sideChecks, sideRefs, ...(result && { result }) }));
}

function entityBudget({ maxEntityBytes }: ProjectRecordSideOptions) {
  return candidateEntityBudget(maxEntityBytes);
}

function sideCaptureLimit(store: ProjectSideWrite["store"], field: string, metric: string, limit: number, actual: number,
  visited?: number): never {
  throw Object.assign(new TypeError(`Invalid project record side ${field}`), {
    sideLimit: { stage: "side_capture", store, metric, limit, actual, ...(visited !== undefined && { visited }) },
  });
}

/** Match v2's omission of undefined object fields. Only the candidate codec consumes binary values. */
function copySideValue(value: unknown, store: ProjectSideWrite["store"], signal?: AbortSignal): unknown {
  let remaining = MAX_V6_SIDE_JSON_VALUES;
  function copy(item: unknown, depth: number): unknown {
    signal?.throwIfAborted();
    if (--remaining < 0) sideCaptureLimit(store, "JSON structure", "jsonValues", MAX_V6_SIDE_JSON_VALUES, MAX_V6_SIDE_JSON_VALUES + 1);
    if (depth > MAX_V6_REFERENCE_DEPTH) sideCaptureLimit(store, "JSON structure", "jsonDepth", MAX_V6_REFERENCE_DEPTH, depth);
    if (item === null || typeof item === "string" || typeof item === "boolean" ||
        (typeof item === "number" && Number.isFinite(item))) return item;
    if (item instanceof Uint8Array) return new Uint8Array(item);
    if (Array.isArray(item)) {
      if (item.length > remaining) sideCaptureLimit(store, "JSON array length", "arrayLength", remaining, item.length,
        MAX_V6_SIDE_JSON_VALUES - remaining);
      return Array.from({ length: item.length }, (_, index) => copy(property(item, String(index)), depth + 1));
    }
    if (!plain(item)) invalidSides("JSON value");
    const output: ObjectValue = Object.create(null);
    for (const key of Object.keys(item)) {
      const child = property(item, key);
      if (child !== undefined) output[key] = copy(child, depth + 1);
    }
    return output;
  }
  return copy(value, 0);
}

function property(object: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor || !("value" in descriptor)) invalidSides("JSON property");
  return descriptor.value;
}

function* entityBlocks(run: ObjectValue, signal?: AbortSignal): Generator<ObjectValue> {
  if (!plain(run.artifacts)) invalidSides("workflow artifacts");
  for (const [nodeId, artifact] of Object.entries(run.artifacts)) {
    signal?.throwIfAborted();
    if (!id(nodeId) || !plain(artifact) || artifact.nodeId !== nodeId) invalidSides("workflow artifact ID");
    if (!Object.hasOwn(artifact, "candidate")) continue;
    const candidate = artifact.candidate;
    if (!plain(candidate) || candidate.projectId !== run.projectId || candidate.nodeId !== nodeId ||
        !id(candidate.candidateId) || !Array.isArray(candidate.changes)) {
      invalidSides("workflow candidate");
    }
    for (const block of candidate.changes) {
      signal?.throwIfAborted();
      if (!plain(block)) invalidSides("candidate block");
      if (Object.hasOwn(block, "entity")) {
        if (typeof block.state !== "string" || !block.state || block.state === "minecraft:air") invalidSides("candidate entity block");
        yield block;
      }
    }
  }
}

type CaptureCandidates = (codec: CandidateCodec, value: unknown, budget: OwnershipBudget) => EncodedCandidate;

function captureCandidates(charge: (bytes: number) => void, signal?: AbortSignal): CaptureCandidates {
  const caches = { "changes-v1": new WeakMap<object, EncodedCandidate>(), "ownership-v1": new WeakMap<object, EncodedCandidate>() };
  return (codec, value, budget) => {
    if (!Array.isArray(value)) invalidSides("candidate array");
    const cache = caches[codec];
    const saved = cache.get(value);
    if (saved) {
      chargeCandidatePayload(saved, charge, budget);
      return saved;
    }
    const captured = codec === "changes-v1" ? encodeCandidateChanges(value, charge, signal) : encodeCandidateOwnership(value, budget, signal);
    cache.set(value, captured);
    return captured;
  };
}

function withSideLimitContext(error: unknown, stage: "side_capture" | "side_stage", store: ProjectSideWrite["store"]): never {
  if (error instanceof TypeError && "sideLimit" in error && plain(error.sideLimit) && !Object.hasOwn(error.sideLimit, "stage")) {
    Object.assign(error.sideLimit, { stage, store });
  }
  throw error;
}

/** An operation-local snapshot of owned candidate bytes and bounded metadata. */
class CapturedWorkflowSide {
  readonly #value: ObjectValue;
  readonly #payloads: readonly EncodedCandidate[];
  readonly id: string;
  readonly store: Exclude<ProjectSideWrite["store"], "agentReceipts">;

  constructor(store: Exclude<ProjectSideWrite["store"], "agentReceipts">, value: unknown,
    capture: CaptureCandidates, signal?: AbortSignal) {
    if (!plain(value)) invalidSides("original row");
    const id = property(value, "id");
    if (typeof id !== "string") invalidSides("original row key");
    this.id = id;
    this.store = store;
    const payloads: EncodedCandidate[] = [];
    const budget = ownershipBudget();
    const projected = projectWorkflowCandidatePayloads(property(value, "run"), (codec, input) => {
      try {
        const encoded = capture(codec, input, budget);
        payloads.push(encoded);
        return { codec, count: encoded.count, bytes: null };
      } catch (error) {
        withSideLimitContext(error, "side_capture", store);
      }
    }, signal);
    const copy = copySideValue({ ...copyCandidateObject(value), run: projected }, store, signal);
    if (!plain(copy)) invalidSides("original row");
    candidateBindings(copy, copy.run, signal);
    this.#value = copy;
    this.#payloads = payloads;
    Object.freeze(this);
  }

  async envelopeValue(stage: (candidate: EncodedCandidate) => Promise<RecordRef>, signal?: AbortSignal) {
    if (!this.#payloads.length) return { value: this.#value, version: 1 };
    const value = structuredClone(this.#value);
    let index = 0;
    for (const { candidate, field, codec, count } of candidateBindings(value, value.run, signal)) {
      candidate[field] = { codec, count, bytes: await stage(this.#payloads[index++]) };
    }
    return { value, version: 2 };
  }

  chargePayloads(charge: (bytes: number) => void, signal?: AbortSignal) {
    const budget = ownershipBudget();
    for (const payload of this.#payloads) {
      signal?.throwIfAborted();
      chargeCandidatePayload(payload, charge, budget);
    }
  }

  #open(bindings: ReturnType<typeof candidateBindings>, signal?: AbortSignal) {
    const opened = new Map<unknown, OpenCandidate>();
    const cache = new Map<EncodedCandidate, OpenCandidate>();
    for (const [index, { descriptor }] of bindings.entries()) {
      const encoded = this.#payloads[index];
      let payload = cache.get(encoded);
      if (!payload) {
        payload = openCandidatePayload(materializeCandidateBytes(encoded, signal), { ...encoded, bytes: null }, signal);
        cache.set(encoded, payload);
      }
      opened.set(descriptor, payload);
    }
    return opened;
  }

  result(signal?: AbortSignal) {
    return workflowResult(this.#value, this.#open(candidateBindings(this.#value, this.#value.run, signal), signal));
  }

  receiptDigest() {
    if (this.store !== "workflowReceipts" || typeof this.#value.digest !== "string") invalidSides("receipt snapshot");
    return this.#value.digest;
  }

  domainReceipt(signal?: AbortSignal): ExecutionReceipt {
    if (this.store !== "workflowReceipts") invalidSides("receipt snapshot");
    const value = structuredClone(this.#value);
    const bindings = candidateBindings(value, value.run, signal);
    restoreCandidateBindings(bindings, this.#open(bindings, signal), signal);
    return value as unknown as ExecutionReceipt;
  }
}

export function captureWorkflowExecution(after: ExecutionRow, receipt: ExecutionReceipt, signal?: AbortSignal) {
  const capture = captureCandidates(entityBudget({}), signal);
  return {
    after: new CapturedWorkflowSide("workflowRuns", after, capture, signal),
    receipt: new CapturedWorkflowSide("workflowReceipts", receipt, capture, signal),
  };
}

/** The caller owns uncaptured input rows until staging completes. Partial writes belong to the lease. */
export async function stageProjectRecordSides(projectId: string, checks: readonly ProjectSideCheck[],
  writes: readonly ProjectRecordSideRow[], intern: InternSideRecord, options: ProjectRecordSideOptions = {},
): Promise<readonly RecordRef[]> {
  const { signal } = options;
  signal?.throwIfAborted();
  const sideChecks = copyChecks(projectId, checks);
  if (!Array.isArray(writes) || writes.length !== sideChecks.length) invalidSides("write count");
  const charge = entityBudget(options);
  const capture = captureCandidates(charge, signal);
  const staged = new Map<EncodedCandidate, RecordRef>();
  const stage = async (encoded: EncodedCandidate) => {
    let ref = staged.get(encoded);
    if (!ref) {
      ref = await writeV6SideBytes(encoded.chunks(), intern, { maxExpandedBytes: BigInt(candidateBodyLimit(encoded.codec)), signal });
      staged.set(encoded, ref);
    }
    return ref;
  };
  const refs: RecordRef[] = [];
  for (const [index, check] of sideChecks.entries()) {
    const write = writes[index];
    if (!(write instanceof CapturedWorkflowSide || hasFields(write as unknown, ["store", "id", "value"])) ||
        write.store !== check.store || write.id !== check.id) {
      invalidSides("ordered write check");
    }
    try {
      const { value, version } = await captureSideEnvelope(write, check, charge, capture, stage, signal);
      const ref = await writeV6SideJson({ kind: sideKind, version, projectId, check, value }, intern, { signal });
      refs.push(Object.freeze(ref));
    } catch (error) {
      withSideLimitContext(error, "side_stage", check.store);
    }
  }
  return Object.freeze(refs);
}

async function captureSideEnvelope(write: ProjectRecordSideRow, check: ProjectSideCheck, charge: (bytes: number) => void,
  capture: CaptureCandidates, stage: (candidate: EncodedCandidate) => Promise<RecordRef>, signal?: AbortSignal) {
  if (write instanceof CapturedWorkflowSide) {
    write.chargePayloads(charge, signal);
    return write.envelopeValue(stage, signal);
  }
  if (!plain(write.value) || property(write.value, "id") !== check.id) invalidSides("original row key");
  if (write.store === "agentReceipts") {
    const value = copySideValue(write.value, write.store, signal);
    assertCandidateMarkers(value, undefined, signal);
    return { version: 1, value };
  }
  return new CapturedWorkflowSide(write.store, write.value, capture, signal).envelopeValue(stage, signal);
}

function sameCheck(a: ProjectSideCheck, b: ProjectSideCheck): boolean {
  return a.store === b.store && a.id === b.id &&
    (a.store === "workflowRuns" ? b.store === "workflowRuns" && a.runVersion === b.runVersion :
      b.store !== "workflowRuns" && a.generation === b.generation);
}

function assertEnvelope(value: unknown, projectId: string, check: ProjectSideCheck) {
  if (!hasFields(value, ["kind", "version", "projectId", "check", "value"]) ||
      value.kind !== sideKind || (value.version !== 1 && (value.version !== 2 || check.store === "agentReceipts")) || value.projectId !== projectId ||
      !plain(value.value) || value.value.id !== check.id) invalidSides("row envelope");
  const [encoded] = copyChecks(projectId, [value.check]);
  if (!sameCheck(encoded, check)) invalidSides("ordered reference check");
  return { value: value.value, version: value.version } as const;
}

function digestJson(value: unknown): string { return sha256Hex(canonicalJsonBytes(value)); }

function validateAgent(value: ObjectValue, input: ProjectRecordSideInput): AgentFacts {
  const { projectId, digest: commitDigest } = input;
  const { request, receipt, operation } = value;
  if (!plain(request) || !plain(receipt)) invalidSides("agent receipt");
  const { windowSessionId, operationId, generationBefore: before, generationAfter: after, changed } = receipt;
  if (!id(windowSessionId, 768) || !id(operationId, 768) ||
      value.id !== JSON.stringify([projectId, windowSessionId, operationId]) ||
      receipt.projectId !== projectId || request.projectId !== projectId ||
      request.windowSessionId !== windowSessionId || request.operationId !== operationId ||
      request.generation !== before || !isCounter(before, 1) || !isCounter(after, before) || !isCounter(changed) ||
      after !== before + Number(changed !== 0) || !isCounter(receipt.committedAt) || !plain(receipt.diff)) {
    invalidSides("agent receipt binding");
  }
  let requestDigest = null;
  let canSettleOnly = false;
  let existingRun: AgentFacts["existingRun"];
  if (operation !== undefined) {
    if (!plain(operation) || !plain(operation.receipt) || typeof operation.digest !== "string" ||
        !hexDigest.test(operation.digest) || operation.digest.toLowerCase() === commitDigest ||
        operation.receipt.projectId !== projectId || !id(operation.receipt.opId) ||
        operation.receipt.before !== before || operation.receipt.after !== after || operation.receipt.changed !== changed) {
      invalidSides("agent request digest or operation receipt");
    }
    requestDigest = operation.digest;
    canSettleOnly = operation.receipt.action !== "edit_commit";
    if (input.origin === "agent" && operation.receipt.action === "workflow.create") {
      const { receipt: domain, result } = operation;
      const run = plain(result) ? result.run : undefined;
      const owner = JSON.stringify([projectId, windowSessionId]);
      const originalKey = "op:" + sha256Hex(canonicalJsonBytes([owner, domain.opId]));
      if (changed !== 0 || domain.scope !== "durable" || domain.status !== "committed" || !plain(run) ||
          !id(run.runId, 512) || !isCounter(run.runVersion, 1) || domain.resultRef !== run.runId ||
          !plain(result) || result.revision !== before || operationId !== originalKey || input.sideChecks.length !== 1 || !input.result ||
          input.opId !== "agent-edit:" + sha256Hex(new TextEncoder().encode(value.id as string))) invalidSides("existing Agent workflow result");
      const expected = recordRef(10, canonicalJsonBytes({ kind: "agent-operation", id: value.id, rowDigest: workflowReceiptRowDigest(value), operation: { digest: operation.digest, receipt: domain } }));
      if (!sameRecordRef(input.result, expected)) invalidSides("existing Agent workflow result binding");
      existingRun = Object.freeze({ runId: run.runId, runVersion: run.runVersion });
    }
  }
  return Object.freeze({ windowSessionId, operationId, requestDigest, before, after, changed, canSettleOnly, existingRun });
}

type WorkflowRow = { value: ObjectValue; run: ObjectValue & ActiveWorkflowState; runDigest: string };

function validateWorkflow(value: ObjectValue, projectId: string): WorkflowRow {
  const { run } = value;
  if (!runState(run) || run.projectId !== projectId || run.schemaVersion !== 2 ||
      !presets.includes(run.preset as string) || typeof run.baseMarker !== "string" ||
      (run.currentInstance !== null && !id(run.currentInstance)) || !plain(run.nodes) ||
      !plain(run.artifacts) || !plain(run.graph) || Object.hasOwn(run, "archived") ||
      (Object.hasOwn(value, "archived") && typeof value.archived !== "boolean")) invalidSides("workflow row");
  return { value, run, runDigest: digestJson(run) };
}

// Only the first slot of a newly imported project may start at its portable version.
// Bind that exception to the actual imported attachment address, never a subsequent edit.
export function unitResumeId(version: number, attachment: string) {
  return "workflow-resume:" + version + ":" + attachment;
}

function activeRun(row: WorkflowRow, check: ProjectSideCheck, opId: string): Readonly<ActiveWorkflowState> {
  const { value, run } = row;
  const resume = check.store === "workflowRuns" && check.runVersion === null && opId.startsWith("workflow-resume:");
  if (check.store !== "workflowRuns" || (!resume && run.runVersion !== (check.runVersion ?? 0) + 1) ||
      typeof value.initialBaseMarker !== "string") invalidSides("workflow slot version");
  return Object.freeze({ runId: run.runId, runVersion: run.runVersion, archived: value.archived === true });
}

function validateWorkflowReceipt(row: WorkflowRow, input: ProjectRecordSideInput): void {
  const { value, run } = row;
  const key: unknown = JSON.parse(value.id as string);
  if (!Array.isArray(key) || key.length !== 2 || key[0] !== input.projectId || !id(key[1]) ||
      value.id !== JSON.stringify(key) || typeof value.digest !== "string" || !hexDigest.test(value.digest) ||
      Object.hasOwn(value, "archived")) invalidSides("workflow receipt binding");
  const { operation } = value;
  if (operation !== undefined && (!plain(operation) || typeof operation.digest !== "string" ||
      !hexDigest.test(operation.digest) || operation.digest.toLowerCase() === input.digest || !plain(operation.receipt) ||
      operation.receipt.projectId !== input.projectId || !id(operation.receipt.opId) ||
      operation.receipt.resultRef !== run.runId)) invalidSides("workflow operation receipt binding");
}

function validateArchive(archive: WorkflowRow, active: WorkflowRow): number | undefined {
  const { archiveHead, id: archiveId, ...archived } = archive.value;
  const { id: _id, ...slot } = active.value;
  if (archiveId !== active.run.runId || archived.archived !== true || digestJson(archived) !== digestJson(slot)) {
    invalidSides("workflow archive binding");
  }
  if (archiveHead === undefined) return;
  if (!hasFields(archiveHead, ["revision", "baseMarker"]) || !isCounter(archiveHead.revision, 1) ||
      typeof archiveHead.baseMarker !== "string") invalidSides("workflow archive head");
  return archiveHead.revision;
}

function verifiedSideReader(read: RecordReader, records: Map<string, RecordRef>, signal?: AbortSignal): RecordReader {
  return async ref => {
    signal?.throwIfAborted();
    const result = await read(ref);
    signal?.throwIfAborted();
    if (!(result instanceof Uint8Array) || result.byteLength !== ref.rawBytes) invalidSides("record length");
    const raw = new Uint8Array(result);
    if (!sameRecordRef(ref, recordRef(ref.type, raw))) invalidSides("record identity");
    records.set(ref.hash, Object.freeze({ ...ref }));
    return raw;
  };
}

async function restoreEntities(run: ObjectValue, read: RecordReader, charge: (bytes: number) => void,
  signal?: AbortSignal): Promise<void> {
  for (const block of entityBlocks(run, signal)) {
    const ref = exactRef(block.entity);
    if (ref.rawBytes > 48 + 32 * Math.ceil(MAX_V6_SMALL_RECORD_BYTES / V6_SIDE_CHUNK_BYTES)) invalidSides("entity table size");
    // Charge length before reading shards. The codec then validates the full table and ordered digest.
    const root = await read(ref);
    const length = byteView(root).getBigUint64(8, true);
    if (length > BigInt(MAX_V6_SMALL_RECORD_BYTES)) invalidSides("entity byte budget");
    charge(Number(length));
    const chunks = new Map<string, Uint8Array>([[ref.hash, root]]);
    const body = await openV6SideBytes(ref, async requested => {
      const cached = chunks.get(requested.hash);
      if (cached?.byteLength === requested.rawBytes) return cached;
      const raw = await read(requested);
      chunks.set(requested.hash, raw);
      return raw;
    }, { signal, maxExpandedBytes: BigInt(MAX_V6_SMALL_RECORD_BYTES) });
    block.entity = await body.read(0n, Number(body.length));
  }
}

type CandidateRecordCache = Map<string, { ref: RecordRef; members: readonly RecordRef[]; payload: OpenCandidate }>;

export async function openCandidateRecord(ref: RecordRef, descriptor: { codec: CandidateCodec; count: number; bytes: unknown },
  read: RecordReader, budget: OwnershipBudget, signal?: AbortSignal) {
  const { codec, count } = descriptor;
  if (ref.rawBytes > candidateTableLimit(codec, budget)) invalidSides("candidate table size");
  const records = new Map<string, Uint8Array>();
  const members: RecordRef[] = [];
  let charged = false;
  const source = await openV6SideBytes(ref, async requested => {
    const cached = records.get(requested.hash);
    if (cached) return cached;
    const raw = await read(requested);
    if (codec === "ownership-v1" && !charged && requested.type === 8) {
      const length = Number(byteView(records.get(ref.hash)!).getBigUint64(8, true));
      readOwnershipHeader(raw, length, count, budget);
      charged = true;
    }
    records.set(requested.hash, raw);
    members.push(requested);
    return raw;
  }, { maxExpandedBytes: BigInt(candidateBodyLimit(codec, budget)), signal });
  return { ref, members, payload: await openCandidatePayloadSource(source, descriptor, budget, signal, charged) };
}

async function readCandidateRecords(value: ObjectValue, run: ObjectValue, read: RecordReader, charge: (bytes: number) => void,
  cache: CandidateRecordCache, signal?: AbortSignal) {
  const bindings = candidateBindings(value, run, signal);
  const opened = new Map<unknown, OpenCandidate>();
  const budget = ownershipBudget();
  for (const binding of bindings) {
    const { descriptor, codec, count, bytes } = binding;
    const ref = exactRef(bytes);
    let captured = cache.get(ref.hash);
    if (captured) {
      if (!sameRecordRef(ref, captured.ref) || codec !== captured.payload.codec || count !== captured.payload.count) {
        invalidSides("candidate address, codec or count");
      }
      chargeCandidatePayload(captured.payload, charge, budget);
      // Membership is checked again under the receiving row's own reader.
      for (const member of captured.members) await read(member);
    } else {
      captured = await openCandidateRecord(ref, binding, read, budget, signal);
      chargeCandidatePayload(captured.payload, charge, budget, true);
      cache.set(ref.hash, captured);
    }
    opened.set(descriptor, captured.payload);
  }
  if (!opened.size) invalidSides("empty v2 envelope");
  return { bindings, opened };
}

type CompactWorkflowRun = ObjectValue & ActiveWorkflowState;
export type CompactWorkflowSide = Readonly<{
  store: Exclude<ProjectRecordSideRow["store"], "agentReceipts">; id: string; version: 2;
  value: ObjectValue & { run: CompactWorkflowRun; archived?: boolean };
}>;
export type PreparedProjectRecordSide = DomainProjectRecordSideRow | CompactWorkflowSide;

/** Decode one authenticated v2 projection against its own retained closure. */
export async function restoreCompactWorkflowSide(row: CompactWorkflowSide, check: ProjectSideCheck,
  projectId: string, root: RecordRef, read: RecordReader, closure: readonly RecordRef[],
  cache: CandidateRecordCache, signal?: AbortSignal) {
  const records = new Map<string, RecordRef>();
  const verified = verifiedSideReader(read, records, signal);
  const { value, version } = assertEnvelope(await readV6SideJson(root, verified, { signal }), projectId, check);
  if (version !== row.version || !sameWorkflowValue(value, row.value)) invalidSides("side projection mismatch");
  const workflow = validateWorkflow(value, projectId);
  const { bindings, opened } = await readCandidateRecords(value, workflow.run, verified, entityBudget({}), cache, signal);
  if (closure.length !== records.size || [...records.values()].some((ref, index) => !sameRecordRef(ref, closure[index]))) {
    invalidSides("exact retained closure");
  }
  restoreCandidateBindings(bindings, opened, signal);
  return value;
}

export type PreparedProjectRecordSides = Readonly<{
  rows: readonly PreparedProjectRecordSide[];
  /** Exact hash closures in sideChecks order, each starting with its sideRef. */
  recordRefs: readonly (readonly RecordRef[])[]; evidence: ProjectRecordSideEvidence;
}>;

/** Reference manifests must already be validated, content-bound assets read by the attachment verifier. */
export type ProjectRecordReferenceManifest = Readonly<{
  id: string; items: AsyncIterable<RecordRef>; assets: NonNullable<ReadV6ProjectAssets["referenceAssets"]>;
}>;
export type ProjectRecordReferenceManifests = Readonly<{
  before: ProjectRecordReferenceManifest | null; after: ProjectRecordReferenceManifest;
}>;

async function referencePrefix<T>(before: AsyncIterable<T> | Iterable<T>, after: AsyncIterable<T> | Iterable<T>,
  equal: (left: T, right: T) => boolean | Promise<boolean>, signal?: AbortSignal) {
  const next = (async function* () { yield* after; })();
  try {
    for await (const item of before) {
      signal?.throwIfAborted();
      const successor = await next.next();
      if (successor.done) return "length";
      if (!await equal(item, successor.value)) return "prefix";
    }
    signal?.throwIfAborted();
    return !(await next.next()).done && (await next.next()).done ? "appended" : "length";
  } finally {
    await next.return?.();
  }
}

async function checkReferenceAppend(manifests?: ProjectRecordReferenceManifests, signal?: AbortSignal): Promise<ReferenceAppend | undefined> {
  if (!manifests) return;
  const { before, after } = manifests;
  if ((before !== null && !id(before.id)) || !id(after.id) || before?.id === after.id) invalidSides("reference attachment");
  let prefix = await referencePrefix(before?.items ?? [], after.items, sameRecordRef, signal);
  if (prefix === "prefix" && before) {
    // Older canonical containers can encode equivalent raster items with different record boundaries.
    prefix = await referencePrefix(before.assets, after.assets, async (left, right) =>
      sameWorkflowValue(await portableReferenceAsset(left, signal), await portableReferenceAsset(right, signal)), signal);
  }
  if (prefix !== "appended") invalidSides(prefix === "prefix" ? "reference attachment prefix" : "reference attachment");
  return Object.freeze({ before: before?.id ?? null, after: after.id });
}

/** Outside the transaction, authenticate the exact staged record closure scoped to the caller's lease. */
export async function prepareProjectRecordSides(input: ProjectRecordSideInput, read: RecordReader,
  options: ProjectRecordSideOptions & { references?: ProjectRecordReferenceManifests; bindOpeningResult?: boolean;
    readSide?: (index: number) => RecordReader } = {},
): Promise<PreparedProjectRecordSides> {
  const { signal } = options;
  signal?.throwIfAborted();
  const control = copyInput(input);
  const referenceAppend = await checkReferenceAppend(options.references, signal);
  const charge = entityBudget(options);
  const decodedRows: { check: ProjectSideCheck; value: ObjectValue; version: 1 | 2; run?: CompactWorkflowRun;
    verified: RecordReader; records: Map<string, RecordRef>; }[] = [];
  const workflowRows: { row: WorkflowRow; store: ProjectSideWrite["store"] }[] = [];
  let agent: AgentFacts | undefined;
  let slot: WorkflowRow | undefined;
  let next: Readonly<ActiveWorkflowState> | undefined;
  for (const [index, check] of control.sideChecks.entries()) {
    const records = new Map<string, RecordRef>();
    const verified = verifiedSideReader(options.readSide?.(index) ?? read, records, signal);
    const decoded = await readV6SideJson(control.sideRefs[index], verified, { signal });
    const { value, version } = assertEnvelope(decoded, control.projectId, check);
    if (version === 1) assertCandidateMarkers(value, undefined, signal);
    let run: CompactWorkflowRun | undefined;
    if (check.store === "agentReceipts") {
      if (agent) invalidSides("multiple agent receipts");
      agent = validateAgent(value, control);
    } else {
      const row = validateWorkflow(value, control.projectId);
      run = row.run;
      workflowRows.push({ row, store: check.store });
      if (check.store === "workflowRuns") {
        slot = row;
        next = activeRun(row, check, control.opId);
      }
    }
    decodedRows.push({ check, value, version, run, verified, records });
  }
  let workflow = checkWorkflowRows(workflowRows, slot, next, control);
  const rows: PreparedProjectRecordSide[] = [];
  const recordRefs: (readonly RecordRef[])[] = [];
  const cache: CandidateRecordCache = new Map();
  let openingCandidates: Map<unknown, OpenCandidate> | undefined;
  for (const { check, value, version, run, verified, records } of decodedRows) {
    if (version === 2 && check.store !== "agentReceipts" && run) {
      const { opened } = await readCandidateRecords(value, run, verified, charge, cache, signal);
      if (workflow?.openingReceipt && check.store === "workflowReceipts") openingCandidates = opened;
      const archived = typeof value.archived === "boolean" ? { archived: value.archived } : {};
      rows.push(Object.freeze({ store: check.store, id: check.id, version, value: { ...value, run, ...archived } }));
    } else {
      if (run) await restoreEntities(run, verified, charge, signal);
      rows.push(Object.freeze({ store: check.store, id: check.id, value }) as unknown as DomainProjectRecordSideRow);
    }
    recordRefs.push(Object.freeze([...records.values()]));
  }
  if (workflow?.openingReceipt && options.bindOpeningResult) {
    const receipt = rows[1];
    if (receipt.store !== "workflowReceipts" || !input.result) invalidSides("replication opening result binding");
    const openingResult = recordRef(10, canonicalJsonBytes(workflowResult(receipt.value, openingCandidates)));
    if (!sameRecordRef(input.result, openingResult)) invalidSides("replication opening result binding");
    workflow = Object.freeze({ ...workflow, openingResult });
  }
  signal?.throwIfAborted();
  const evidence = Object.freeze({ input: control, agent, workflow, referenceAppend });
  return Object.freeze({ rows: Object.freeze(rows), recordRefs: Object.freeze(recordRefs), evidence });
}

function checkWorkflowRows(rows: readonly { row: WorkflowRow; store: ProjectSideWrite["store"] }[],
  slot: WorkflowRow | undefined, next: Readonly<ActiveWorkflowState> | undefined, input: ProjectRecordSideInput,
): WorkflowFacts | undefined {
  if (rows.length === 0) return;
  if (!slot || !next) invalidSides("missing workflow slot");
  let hasReceipt = false;
  let openingReceipt = false;
  let archived = false;
  let archiveRevision: number | undefined;
  for (const { row, store } of rows) {
    if (store === "workflowRuns") continue;
    if (row.runDigest !== slot.runDigest) invalidSides("mismatched workflow run");
    if (store === "workflowArchives") {
      if (!next.archived || archived) invalidSides("workflow archive");
      archiveRevision = validateArchive(row, slot);
      archived = true;
    } else {
      if (next.archived) invalidSides("receipt for archived workflow");
      validateWorkflowReceipt(row, input);
      hasReceipt = true;
      if (input.sideChecks.length === 2 && input.sideChecks[0].store === "workflowRuns") {
        const id = JSON.stringify([input.projectId, "workflow-create:" + next.runId]);
        const digest = sha256Hex(utf8.encode(id));
        openingReceipt = row.value.id === id && row.value.digest === digest && input.opId === "workflow-opening:" + digest;
      }
    }
  }
  if (archived !== next.archived) invalidSides("missing workflow archive");
  const archiveLookup = input.guard === null || input.guard.archived
    ? projectRecordSideKey({ store: "workflowArchives", id: next.runId }) : undefined;
  return Object.freeze({ after: next, replication: !archived && slot.run.preset === "replication", hasReceipt, openingReceipt, archiveRevision, archiveLookup });
}

export function matchesLiveGuard(expected: Guard, actual: Guard): boolean {
  return expected === null ? actual === null || actual.archived === true : sameProjectGuard(expected, actual);
}

function recheckVersions(input: ProjectRecordSideInput, live: ProjectRecordSideLive): ProjectRecordSideDecision {
  const active = live.activeWorkflow;
  for (const check of input.sideChecks) {
    const version = live.sideVersions.get(projectRecordSideKey(check));
    if (version === undefined) return { status: "invalid", message: "Side row was unread." };
    const expected = check.store === "workflowRuns" ? check.runVersion : null;
    if (version !== expected) return { status: "conflict", message: "Side row changed." };
    if (check.store === "workflowRuns" && version !== (active?.runVersion ?? null)) {
      return { status: "invalid", message: "Workflow indexes disagree." };
    }
  }
  return { status: "ok" };
}

function checkAgentAuthority(agent: AgentFacts, input: ProjectRecordSideInput, live: ProjectRecordSideLive): void {
  const binding = live.agent;
  const settlesOnly = binding?.receiptOnly === true && agent.canSettleOnly && agent.changed === 0 && live.mutation === "none";
  if (!binding || binding.windowSessionId !== agent.windowSessionId || binding.operationId !== agent.operationId ||
      binding.requestDigest !== agent.requestDigest || agent.before !== live.before?.generation ||
      agent.after !== live.after?.generation || (input.origin !== "agent" && !settlesOnly)) {
    invalidSides("agent authority or generation");
  }
}

function checkWorkflowAuthority(workflow: WorkflowFacts, live: ProjectRecordSideLive): ProjectRecordSideDecision {
  const active = live.activeWorkflow;
  const next = workflow.after;
  if (live.authorizedOrigin === "agent") invalidSides("workflow write origin");
  if (!active || active.archived) {
    if (next.archived || next.runId === active?.runId) invalidSides("archived workflow reuse");
    const archiveVersion = workflow.archiveLookup && live.sideVersions.get(workflow.archiveLookup);
    if (archiveVersion === undefined) invalidSides("unread workflow archive lookup");
    if (archiveVersion !== null) return { status: "conflict", message: "Workflow run ID was already archived." };
  } else if (next.runId !== active.runId) { invalidSides("active workflow replacement"); }
  if (workflow.archiveRevision !== undefined && workflow.archiveRevision !== live.before?.generation) invalidSides("archive generation");
  if (next.archived && (live.mutation !== "none" || live.before?.generation !== live.after?.generation)) {
    invalidSides("archive head change");
  }
  return { status: "ok" };
}

function checkWorkflowProject(evidence: Evidence, input: ProjectRecordSideInput, live: ProjectRecordSideLive,
  before: ProjectRecordSideHead, after: ProjectRecordSideHead): void {
  const { input: { origin, guard }, workflow, referenceAppend } = evidence;
  const { mutation } = live;
  if (input.opId.startsWith("workflow-resume:")) {
    const hash = before.refs?.attachments?.hash;
    if (!hash || origin !== "workflow" || guard || live.activeWorkflow || mutation !== "none" || before.generation !== 1 ||
        input.sideChecks.length !== 1 || !workflow || input.opId !== unitResumeId(workflow.after.runVersion, hash)) {
      invalidSides("imported workflow slot");
    }
  }
  const left = before.summary;
  const right = after.summary;
  const changesScene = mutation === "append" || mutation === "move" || mutation === "replace" ||
    left.size.width !== right.size.width || left.size.height !== right.size.height || left.size.length !== right.size.length;
  const workflowScene = origin === "workflow" && guard !== null && !guard.archived &&
    workflow?.replication && workflow.hasReceipt;
  const existing = evidence.agent?.existingRun;
  const stationaryOpening = mutation === "none" && !workflow && !referenceAppend && before.generation === after.generation &&
    guard && !guard.archived && existing?.runId === guard.runId && existing.runVersion === guard.runVersion;
  if (left.workflowMode === "strict_replication" &&
      (origin === "agent" && !stationaryOpening || (changesScene && origin !== "user" && !workflowScene))) {
    throw new Error(strictWriteError);
  }
  const opening = evidence.input.opId.startsWith("workflow-opening:");
  const strictActivation = origin === "workflow" && right.workflowMode === "strict_replication" && workflow?.replication &&
    (!opening || !changesScene && matchesStrictWorkflowOpening(evidence, input, live.activeWorkflow));
  if (left.workflowMode !== right.workflowMode &&
      (mutation !== "update" || (origin !== "user" && !strictActivation))) invalidSides("workflow mode change");
  const from = before.referenceAssetsId ?? null;
  const to = after.referenceAssetsId ?? null;
  if (from !== to && (mutation !== "update" || origin !== "workflow" || !guard || guard.archived ||
      !workflow || workflow.after.archived || workflow.after.runId !== guard.runId ||
      referenceAppend?.before !== from || referenceAppend.after !== to)) invalidSides("reference attachment authority");
  if (from === to && referenceAppend) invalidSides("unreferenced attachment proof");
}

/** Synchronous check after replay/CAS and seal verification. No row payloads or async reads are used here. */
export function recheckProjectRecordSides(evidence: ProjectRecordSideEvidence, input: ProjectRecordSideInput,
  live: ProjectRecordSideLive): ProjectRecordSideDecision {
  try {
    if (!sameWorkflowValue(evidence.input, copyInput(input)) || input.origin !== live.authorizedOrigin) {
      invalidSides("prepared control or write origin");
    }
    const active = live.activeWorkflow;
    if (active === undefined || (active !== null && !runState(active))) {
      return { status: "invalid", message: "Workflow slot was unread or invalid." };
    }
    if (!matchesLiveGuard(input.guard, active)) return { status: "conflict", message: "Workflow guard changed." };
    const { before, after } = live;
    if ((before && (before.id !== input.projectId || !isCounter(before.generation, 1))) ||
        (after && (after.id !== input.projectId || !isCounter(after.generation, 1)))) invalidSides("live project binding");
    return checkPreparedSides(evidence, live);
  } catch (error) {
    return { status: "invalid", message: String(error) };
  }
}

/** The planner already bound the control, heads and workflow slot in the publication transaction. */
export function checkPreparedSides(evidence: ProjectRecordSideEvidence, live: ProjectRecordSideLive): ProjectRecordSideDecision {
  const { input } = evidence;
  const { before, after } = live;
  try {
    const versions = recheckVersions(evidence.input, live);
    if (versions.status !== "ok") return versions;
    if (input.sideChecks.length && (!before || !after || before.summary.archived || after.summary.archived || live.mutation === "replace")) {
      invalidSides("domain write without writable project");
    }
    if (evidence.agent) checkAgentAuthority(evidence.agent, evidence.input, live);
    if (evidence.workflow) {
      const workflow = checkWorkflowAuthority(evidence.workflow, live);
      if (workflow.status !== "ok") return workflow;
    }
    if (before && after) checkWorkflowProject(evidence, input, live, before, after);
    else if (evidence.referenceAppend) invalidSides("unreferenced attachment proof");
    return { status: "ok" };
  } catch (error) {
    return { status: "invalid", message: error instanceof Error ? error.message : String(error) };
  }
}

type JsonObject = Record<string, unknown>;
type DeletionBinding = Pick<Commit, "projectId" | "opId" | "expected">;
type Intent = ProjectSnapshotIntent | ProjectEditIntent | ProjectDeletion;
type Role = ProjectBaseMetadata | Intent;
export type ProjectRoleRecord = Readonly<{ ref: ProjectRecordRef<10>; raw: Uint8Array }>;

const fieldsByRole = {
  baseMetadata: ["title", "origin", "parts", "workflow"],
  snapshot: ["baseId", "lineage", "summary", "cursor", "latestVersion", "revision", "blockRevision",
    "base", "tip", "cursorNode", "checkpoint", "baseMetadata", "attachments"],
  editIntent: ["updated", "size", "permissions"], delete: ["projectId", "opId", "before"],
} as const;
const summaryOptions = ["expandable", "sourceFormat", "origin", "archived", "workflowMode"] as const;
const dimensions = ["width", "height", "length"] as const;

function invalidDelta(field: string): never {
  throw new TypeError(`Invalid v3 project ${field}`);
}

function title(value: unknown): boolean {
  return typeof value === "string" && value.length <= 1024 && !!value.trim() && !/[\0\uD800-\uDFFF]/u.test(value);
}

function localRef(value: RecordRef) { return checkedRecordRef(value); }

function deltaNullableRef(value: unknown, type: number) { return value === null ? null : checkedRecordRef(value, type, 1); }

function checkedSize(value: unknown): Size {
  if (!hasFields(value, dimensions) || !isCounter(value.width, 1) || !isCounter(value.height, 1) || !isCounter(value.length, 1)) invalidDelta("size");
  return { width: value.width, height: value.height, length: value.length };
}

function checkOrigin(value: unknown): asserts value is ProjectBaseMetadata["origin"] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length !== 3 ||
      Reflect.ownKeys(value).length !== 4) invalidDelta("geometric origin");
  for (let axis = 0; axis < 3; axis++) {
    const property = Object.getOwnPropertyDescriptor(value, axis);
    if (!property?.enumerable || !Number.isSafeInteger(property.value) || Object.is(property.value, -0)) invalidDelta("geometric origin");
  }
}

/** Same inclusive safe-integer extent check as the v6 manifest, in X, Y, Z order. */
export function validateProjectRecordGeometry(size: Size, origin: ProjectBaseMetadata["origin"]): void {
  const axes = checkedSize(size);
  checkOrigin(origin);
  for (const [axis, dimension] of dimensions.entries()) {
    if (!Number.isSafeInteger(origin[axis] + (axes[dimension] - 1))) invalidDelta("geometric extent");
  }
}

function checkSummaryOptions(value: JsonObject) {
  if (Object.hasOwn(value, "expandable") && typeof value.expandable !== "boolean" ||
      Object.hasOwn(value, "archived") && typeof value.archived !== "boolean" ||
      Object.hasOwn(value, "sourceFormat") && !storedSourceFormats.some(format => format === value.sourceFormat) ||
      Object.hasOwn(value, "workflowMode") && !isProjectWorkflowMode(value.workflowMode)) invalidDelta("summary options");
  if (Object.hasOwn(value, "origin")) {
    const origin = value.origin;
    if (!hasFields(origin, ["projectId", "revision"]) || !isIdentifier(origin.projectId) || !isCounter(origin.revision)) invalidDelta("summary origin");
  }
}

function checkBaseMetadata(value: JsonObject) {
  if (!title(value.title)) invalidDelta("base title");
  checkOrigin(value.origin);
  deltaNullableRef(value.parts, 10);
  deltaNullableRef(value.workflow, 10);
}

function checkSnapshot(value: JsonObject) {
  const { baseId, lineage, summary, cursor, latestVersion, revision, blockRevision } = value;
  if (!isV6HistoryId(baseId) || !isIdentifier(lineage)) invalidDelta("snapshot identity");
  if (!hasFields(summary, ["title", "size", "updated"], summaryOptions) || !title(summary.title) || !isCounter(summary.updated)) invalidDelta("snapshot summary");
  checkedSize(summary.size);
  checkSummaryOptions(summary);
  if (!isCounter(cursor) || !isCounter(latestVersion, cursor) || !isCounter(revision) ||
      latestVersion > revision - Number(cursor !== latestVersion) || !isCounter(blockRevision) || blockRevision > revision) invalidDelta("snapshot counters");
  const tip = deltaNullableRef(value.tip, 10);
  const selected = deltaNullableRef(value.cursorNode, 10);
  if ((latestVersion === 0) !== (tip === null) || (cursor === 0) !== (selected === null) ||
      (cursor === latestVersion) !== (tip?.hash === selected?.hash) || tip && selected &&
      tip.hash === selected.hash && !sameRecordRef(tip, selected)) invalidDelta("snapshot cursor references");
  checkedRecordRef(value.base, 2, 1);
  deltaNullableRef(value.checkpoint, 7);
  checkedRecordRef(value.baseMetadata, 10, 1);
  deltaNullableRef(value.attachments, 10);
}

function checkSizeIntent(value: unknown) {
  if (hasFields(value, ["kind"]) && value.kind === "keep") return;
  if (!hasFields(value, ["kind", "before", "after"]) || value.kind !== "grow" && value.kind !== "resize") invalidDelta("size intent");
  const before = checkedSize(value.before);
  const after = checkedSize(value.after);
  if (value.kind === "grow" && (dimensions.some(axis => after[axis] < before[axis]) ||
      dimensions.every(axis => after[axis] === before[axis]))) invalidDelta("growth dimensions");
}

function checkEditIntent(value: JsonObject) {
  if (!isCounter(value.updated)) invalidDelta("edit updated time");
  if (Object.hasOwn(value, "summary")) {
    const patch = value.summary;
    if (!hasFields(patch, [], ["title", ...summaryOptions]) || Object.hasOwn(patch, "title") && !title(patch.title)) invalidDelta("edit summary");
    checkSummaryOptions(patch);
  }
  if (Object.hasOwn(value, "attachments")) deltaNullableRef(value.attachments, 10);
  checkSizeIntent(value.size);
  const permissions = value.permissions;
  if (permissions === null) return;
  if (!hasFields(permissions, ["selectionRevision", "writeDomainRevision", "scope"]) ||
      !isCounter(permissions.selectionRevision) || !isCounter(permissions.writeDomainRevision)) invalidDelta("edit permissions");
  checkedRecordRef(permissions.scope, 10, 1);
}

function checkExpected(value: unknown): asserts value is Expected {
  if (!hasFields(value, storeExpectedKeys)) invalidDelta("deletion expected fields");
  const { generation, baseId, headEditId, revision, cursor, latestEditId, blockRevision, root } = value;
  if (!isCounter(generation, 1) || !isV6HistoryId(baseId) || !isCounter(cursor) || !isCounter(revision, cursor) ||
      !isCounter(blockRevision) || blockRevision > revision || !isHash(root) ||
      headEditId !== null && (!isV6HistoryId(headEditId) || headEditId === baseId) ||
      latestEditId !== null && (!isV6HistoryId(latestEditId) || latestEditId === baseId) ||
      (cursor === 0) !== (headEditId === null) || cursor !== 0 && latestEditId === null ||
      headEditId !== latestEditId && revision - cursor < 2) invalidDelta("deletion expected token");
}

const checkRole = {
  baseMetadata: checkBaseMetadata, snapshot: checkSnapshot, editIntent: checkEditIntent,
  delete(value: JsonObject) {
    if (!isIdentifier(value.projectId) || !isIdentifier(value.opId)) invalidDelta("deletion identity");
    checkExpected(value.before);
  },
};

function assertRole<K extends Role["kind"]>(kind: K, value: unknown): asserts value is Extract<Role, { kind: K }> {
  const optional = kind === "editIntent" ? ["summary", "attachments"] : [];
  if (!hasFields(value, ["formatVersion", "kind", ...fieldsByRole[kind]], optional) ||
      value.formatVersion !== 3 || value.kind !== kind) invalidDelta(`${kind} role`);
  checkRole[kind](value);
}

function deltaVerifiedRaw(ref: RecordRef, value: Uint8Array): Uint8Array {
  if (!(value instanceof Uint8Array) || value.byteLength !== ref.rawBytes) invalidDelta("record raw length");
  // Authenticate the same owned bytes the decoder will inspect, including views from a shared buffer.
  const raw = new Uint8Array(value);
  if (hashRecord(ref.type, raw) !== ref.hash) invalidDelta("record hash");
  return raw;
}

function encodeRole<K extends Role["kind"]>(kind: K, value: Extract<Role, { kind: K }>): ProjectRoleRecord {
  assertRole(kind, value);
  const raw = canonicalJsonBytes(value);
  const ref = Object.freeze({ ...recordRef(10, raw), type: 10 as const });
  return Object.freeze({ ref, raw });
}

function decodeRole<K extends Role["kind"]>(kind: K, ref: RecordRef, raw: Uint8Array): Extract<Role, { kind: K }> {
  const value = parseCanonicalJson(deltaVerifiedRaw(checkedRecordRef(ref, 10, 1), raw));
  assertRole(kind, value);
  return freeze(value);
}

export const encodeProjectBaseMetadata = (value: ProjectBaseMetadata): ProjectRoleRecord => encodeRole("baseMetadata", value);
export const encodeProjectSnapshotIntent = (value: ProjectSnapshotIntent): ProjectRoleRecord => encodeRole("snapshot", value);
export const encodeProjectEditIntent = (value: ProjectEditIntent): ProjectRoleRecord => encodeRole("editIntent", value);
export const encodeProjectDeletion = (value: ProjectDeletion): ProjectRoleRecord => encodeRole("delete", value);

export function decodeProjectBaseMetadata(ref: RecordRef, raw: Uint8Array, size?: Size): ProjectBaseMetadata {
  const metadata = decodeRole("baseMetadata", ref, raw);
  if (size !== undefined) validateProjectRecordGeometry(size, metadata.origin);
  return metadata;
}

export const decodeProjectSnapshotIntent = (ref: RecordRef, raw: Uint8Array): ProjectSnapshotIntent => decodeRole("snapshot", ref, raw);
export const decodeProjectEditIntent = (ref: RecordRef, raw: Uint8Array): ProjectEditIntent => decodeRole("editIntent", ref, raw);

export function decodeProjectDeletion(ref: RecordRef, raw: Uint8Array, binding: DeletionBinding): ProjectDeletion {
  const value = decodeRole("delete", ref, raw);
  if (value.projectId !== binding.projectId || value.opId !== binding.opId || !sameProjectExpected(value.before, binding.expected)) {
    invalidDelta("deletion binding");
  }
  return value;
}

async function readRole<T>(read: RecordReader, ref: RecordRef, decode: (ref: RecordRef, raw: Uint8Array) => T): Promise<T> {
  const address = checkedRecordRef(ref, 10, 1);
  return decode(address, await read(address));
}

export const readProjectBaseMetadata = (read: RecordReader, ref: RecordRef, size?: Size): Promise<ProjectBaseMetadata> =>
  readRole(read, ref, (address, raw) => decodeProjectBaseMetadata(address, raw, size));
export const readProjectSnapshotIntent = (read: RecordReader, ref: RecordRef): Promise<ProjectSnapshotIntent> =>
  readRole(read, ref, decodeProjectSnapshotIntent);
export const readProjectEditIntent = (read: RecordReader, ref: RecordRef): Promise<ProjectEditIntent> =>
  readRole(read, ref, decodeProjectEditIntent);
export const readProjectDeletion = (read: RecordReader, ref: RecordRef, binding: DeletionBinding): Promise<ProjectDeletion> =>
  readRole(read, ref, (address, raw) => decodeProjectDeletion(address, raw, binding));

export type ProjectLiveStage = Readonly<{ stage: Stage; seal: Seal }>;

/** Trusted backend view of one sealed, immutable stage. All reads must honor its live lease. */
export interface ProjectStagedReadSource {
  now(): number;
  getStage(stageId: string, signal?: AbortSignal): Promise<ProjectLiveStage | null>;
  listStageRefs(live: ProjectLiveStage, signal?: AbortSignal): Iterable<RecordRef> | AsyncIterable<RecordRef>;
  /** Check membership under this lease before loading even a globally deduplicated body. */
  readStaged(live: ProjectLiveStage, ref: RecordRef, signal?: AbortSignal): Promise<Uint8Array>;
}

/** Backend capability scoped to authorized roots of the matching prior head and held through publication. */
export interface ProjectPinnedRead {
  readonly projectId: string; readonly expected: Expected;
  read(ref: RecordRef, signal?: AbortSignal): Promise<Uint8Array>;
  lookupWorkflow(hash: Hash, signal?: AbortSignal): ReturnType<WorkflowRecordLookup>;
}

/** The only cross-project reachable source. Minted by the trusted draft publication adapter. */
export type ProjectStagedDraftSource = Readonly<{
  projectId: string; opId: string; snapshot: ProjectRecordRef<10>; records: ProjectPinnedRead;
}>;

export type ProjectStagedReadOptions = Readonly<{
  signal?: AbortSignal; prior?: ProjectPinnedRead; draftSource?: ProjectStagedDraftSource;
}>;

export interface ProjectStagedReadSession {
  readonly commit: Commit;
  /** Verified direct role input for create, replace, append, update or delete. */
  readonly intent: Intent | null;
  /** Snapshot metadata with origin checked against the independently claimed size. */
  readonly baseMetadata: ProjectBaseMetadata | null; readonly readStaged: RecordReader; readonly readPrior: RecordReader;
  /** For verified edges that may legitimately reuse records reachable from the prior pin. */
  readonly readReachable: RecordReader; readonly lookupStagedWorkflow: WorkflowRecordLookup;
  readonly lookupPriorWorkflow: WorkflowRecordLookup; readonly lookupReachableWorkflow: WorkflowRecordLookup;
  /** Supply ordered closure output from prepareProjectRecordSides when the control has side writes. */
  finish(sides?: PreparedProjectRecordSides): ProjectStagedReadEvidence;
}

export type ProjectStagedReadEvidence = Readonly<{ commit: Commit; inventory: readonly RecordRef[]; expiresAt: number; signal?: AbortSignal }>;
type InventoryItem = { ref: RecordRef; consumed: boolean };
type Inventory = Map<Hash, InventoryItem>;
type ReadScope = "stage" | "prior" | "reachable";

export function sameSeal(left: Seal | undefined, right: Seal): boolean {
  return !!left && left.stageId === right.stageId && left.root === right.root && left.delta === right.delta &&
    left.count === right.count && left.bytes === right.bytes;
}

function checkExpiry(stage: Stage, now: number) {
  if (!isCounter(now) || now >= stage.expiresAt) invalidDelta("stage expiry or clock");
}

function checkLiveStage(commit: Commit, live: ProjectLiveStage | null, now: number): asserts live is ProjectLiveStage {
  if (!live) invalidDelta("missing stage lease");
  const { stage, seal } = live;
  assertProjectStage(stage);
  assertProjectSeal(seal);
  if (stage.stageId !== commit.seal.stageId || stage.projectId !== commit.projectId || stage.opId !== commit.opId) invalidDelta("stage lease binding");
  if (!sameSeal(seal, commit.seal)) invalidDelta("stage seal binding");
  checkExpiry(stage, now);
}

/** Call synchronously with authoritative rows and a fresh clock inside the publication transaction. */
export function recheckProjectStagedRead(result: ProjectStagedReadEvidence, live: ProjectLiveStage | null, now: number): void {
  result.signal?.throwIfAborted();
  checkLiveStage(result.commit, live, now);
  if (live.stage.expiresAt !== result.expiresAt) invalidDelta("stage lease changed during preflight");
}

async function collectInventory(source: ProjectStagedReadSource, live: ProjectLiveStage, signal?: AbortSignal): Promise<Inventory> {
  const inventory: Inventory = new Map();
  const { stage, seal } = live;
  const accumulator = new ProjectStageSealAccumulator(stage.stageId, seal.delta);
  let bytes = 0;
  for await (const row of source.listStageRefs(live, signal)) {
    signal?.throwIfAborted();
    checkExpiry(stage, source.now());
    const ref = localRef(row);
    accumulator.add(ref);
    bytes += ref.rawBytes;
    if (inventory.size >= seal.count || bytes > seal.bytes) invalidDelta("stage inventory totals");
    inventory.set(ref.hash, { ref, consumed: false });
  }
  signal?.throwIfAborted();
  if (!sameSeal(accumulator.finish(), seal)) invalidDelta("stage inventory seal");
  return inventory;
}

function requireStaged(inventory: Inventory, ref: RecordRef): InventoryItem {
  const member = inventory.get(ref.hash);
  if (!member || !sameRecordRef(ref, member.ref)) invalidDelta("stage record membership");
  return member;
}

async function readMutationIntent(commit: Commit, read: RecordReader): Promise<Intent | null> {
  const { mutation } = commit;
  switch (mutation.kind) {
    case "create":
    case "replace": return readProjectSnapshotIntent(read, mutation.snapshot);
    case "append":
    case "update": return readProjectEditIntent(read, mutation.intent);
    case "delete": return readProjectDeletion(read, mutation.tombstone, commit);
    default: return null;
  }
}

function checkSideClosure(commit: Commit, inventory: Inventory, sides?: PreparedProjectRecordSides) {
  const closures = sides?.recordRefs ?? [];
  if (closures.length !== commit.sideRefs.length) invalidDelta("ordered stage side closure");
  if (sides && (sides.evidence.input.projectId !== commit.projectId || sides.evidence.input.opId !== commit.opId ||
      sides.evidence.input.digest !== commit.digest)) invalidDelta("stage side evidence binding");
  for (const [index, closure] of closures.entries()) {
    if (!closure[0] || !sameRecordRef(closure[0], commit.sideRefs[index])) invalidDelta("ordered stage side root");
    for (const ref of closure) {
      if (!requireStaged(inventory, ref).consumed) invalidDelta("unconsumed stage side record");
    }
  }
}

function claimRefs(intent: Intent | null): readonly (RecordRef | null | undefined)[] {
  if (intent?.kind === "snapshot") {
    return [intent.base, intent.tip, intent.cursorNode, intent.checkpoint, intent.baseMetadata, intent.attachments];
  }
  if (intent?.kind === "editIntent") return [intent.attachments, intent.permissions?.scope];
  return [];
}

/** Preflight authenticates the signed control, the live inventory, and the independently staged claims. */
export async function openProjectStagedRead(input: Commit, source: ProjectStagedReadSource,
  options: ProjectStagedReadOptions = {}): Promise<ProjectStagedReadSession> {
  return readCommitStage(captureProjectCommit(input).commit, source, options);
}

export async function readCommitStage(commit: Commit, source: ProjectStagedReadSource,
  { signal, prior, draftSource }: ProjectStagedReadOptions): Promise<ProjectStagedReadSession> {
  signal?.throwIfAborted();
  if (prior) {
    checkExpected(prior.expected);
    if (prior.projectId !== commit.projectId || !sameProjectExpected(prior.expected, commit.expected)) invalidDelta("prior pin binding");
  }
  if (draftSource) {
    const { records } = draftSource;
    checkExpected(records.expected);
    if (prior || commit.origin !== "user" || commit.expected !== null || commit.mutation.kind !== "create" ||
        records.projectId === commit.projectId || draftSource.projectId !== commit.projectId || draftSource.opId !== commit.opId ||
        !sameRecordRef(draftSource.snapshot, commit.mutation.snapshot)) invalidDelta("draft source binding");
  }
  const state = await source.getStage(commit.seal.stageId, signal);
  signal?.throwIfAborted();
  checkLiveStage(commit, state, source.now());
  const live = state;
  const inventory = await collectInventory(source, live, signal);
  return prepareSession(commit, source, live, inventory, { prior, draftSource, signal });
}

async function prepareSession(commit: Commit, source: ProjectStagedReadSource, live: ProjectLiveStage,
  inventory: Inventory, { prior, draftSource, signal }: ProjectStagedReadOptions): Promise<ProjectStagedReadSession> {
  const { mutation } = commit;
  const movePath = mutation.kind === "move" ? mutation.path : null;
  if (movePath && !prior) invalidDelta("prior pin for move path");
  if (mutation.kind === "append") {
    requireStaged(inventory, mutation.step);
    requireStaged(inventory, mutation.path);
  }
  for (const ref of commit.sideRefs) requireStaged(inventory, ref);

  let consumed = 0;
  let movePathRead = false;
  const outstandingClaims = new Map<Hash, RecordRef>();

  function authenticate(ref: RecordRef, payload: Uint8Array): Uint8Array {
    signal?.throwIfAborted();
    const raw = deltaVerifiedRaw(ref, payload);
    const claim = outstandingClaims.get(ref.hash);
    if (claim && sameRecordRef(ref, claim)) outstandingClaims.delete(ref.hash);
    return raw;
  }

  async function readClaim(ref: RecordRef, scope: ReadScope): Promise<Uint8Array> {
    if (scope === "stage" || scope === "reachable" && inventory.has(ref.hash)) {
      const item = requireStaged(inventory, ref);
      const payload = await source.readStaged(live, item.ref, signal);
      const raw = authenticate(item.ref, payload);
      if (!item.consumed) {
        item.consumed = true;
        consumed++;
      }
      return raw;
    }
    const pinned = scope === "reachable" ? draftSource?.records ?? prior : prior;
    if (!pinned) invalidDelta("missing authorized prior pin");
    const payload = await pinned.read(ref, signal);
    const raw = authenticate(ref, payload);
    if (movePath && sameRecordRef(ref, movePath)) movePathRead = true;
    return raw;
  }

  const reader = (scope: ReadScope): RecordReader => ref => readClaim(ref, scope);

  const workflow = (scope: ReadScope): WorkflowRecordLookup => async address => {
    if (!isHash(address)) invalidDelta("workflow record hash");
    if (scope === "stage" || scope === "reachable" && inventory.has(address)) {
      const header = inventory.get(address)?.ref;
      if (header?.type !== 10) invalidDelta("staged workflow record membership or type");
      return { header, raw: await readClaim(header, "stage") };
    }
    const pinned = scope === "reachable" ? draftSource?.records ?? prior : prior;
    if (!pinned) invalidDelta("missing authorized prior pin");
    const { header, raw } = await pinned.lookupWorkflow(address, signal);
    const ref = checkedRecordRef({ type: header.type, rawBytes: header.rawBytes, hash: header.hash }, 10, 1);
    if (ref.hash !== address) invalidDelta("pinned workflow record address");
    return { header: ref, raw: authenticate(ref, raw) };
  };

  const readStaged = reader("stage");
  const delta = inventory.get(commit.seal.delta)?.ref;
  if (!delta || !matchesProjectDelta(commit, await readStaged(delta))) invalidDelta("staged delta binding");
  const intent = await readMutationIntent(commit, readStaged);
  for (const ref of claimRefs(intent)) {
    if (!ref) continue;
    const previous = outstandingClaims.get(ref.hash);
    if (previous && !sameRecordRef(ref, previous)) invalidDelta("contradictory claim references");
    outstandingClaims.set(ref.hash, ref);
  }
  const readReachable = reader("reachable");
  const baseMetadata = intent?.kind === "snapshot" ? await readProjectBaseMetadata(readReachable, intent.baseMetadata, intent.summary.size) : null;
  if (commit.result) {
    if (commit.result.rawBytes > MAX_PROJECT_RESULT_BYTES) invalidDelta("result byte limit");
    parseCanonicalJson(await readStaged(commit.result));
  }

  return Object.freeze({
    commit, intent, baseMetadata, readStaged, readPrior: reader("prior"), readReachable, lookupStagedWorkflow: workflow("stage"), lookupPriorWorkflow: workflow("prior"), lookupReachableWorkflow: workflow("reachable"),
    finish(sides?: PreparedProjectRecordSides) {
      signal?.throwIfAborted();
      if (movePath && !movePathRead) invalidDelta("unread pinned move path");
      checkSideClosure(commit, inventory, sides);
      if (consumed !== inventory.size) invalidDelta("unconsumed stage inventory");
      if (outstandingClaims.size !== 0) invalidDelta("unread mutation claim records");
      const result = { commit, inventory: Array.from(inventory.values(), item => item.ref), expiresAt: live.stage.expiresAt, signal };
      inventory.clear();
      return result;
    },
  });
}

type ProjectHeadRow = ProjectHead | ProjectTombstone;

/** Canonical addresses emitted by S1 replay of the selected point, or by applying the checked append. */
export type ProjectRecordEffectiveRefs = Readonly<Pick<ProjectHeadRefs, "current" | "parts" | "workflow">>;

/** Run indexed replay planning with the retained tip set to the target to select its newest older/equal checkpoint. */
export type ProjectRecordRetainedCheckpoint = Pick<ProjectPathReplay, "target" | "anchor" | "checkpoint">;

/** Indexed path result with the selected state's independently verified page directory, parts and workflow. */
export type ProjectRecordNavigationFacts = Readonly<{
  base: ProjectPathBase; baseMetadata: ProjectBaseMetadata; move: ProjectPathMove; effective: ProjectRecordEffectiveRefs;
  titleStep: ProjectPathStep | null;
}>;

export type ProjectRecordSnapshotFacts = Readonly<{
  intent: ProjectSnapshotIntent; base: ProjectPathBase; baseMetadata: ProjectBaseMetadata; cursor: ProjectPathPoint;
  latest: ProjectPathPoint; retainedCheckpoint: ProjectRecordRetainedCheckpoint; effective: ProjectRecordEffectiveRefs;
  attachments: ProjectHeadRefs["attachments"];
  /** From the verified import source/draft capture. Historical counters can outlive discarded steps. */
  counters: Readonly<Pick<ProjectHead, "revision" | "blockRevision">>;
  /** IDs from the validated new path, excluding the base, in ascending path order. */
  nodeIds: readonly string[];
}>;

export type ProjectRecordEditFacts = Readonly<{
  intent: ProjectEditIntent;
  /** Result of independent size admission for this edit. Recheck its live binding in the planner. */
  size: Size; effective: ProjectRecordEffectiveRefs;
  /** Effective role map address after independent reference preflight. */
  attachments: ProjectHeadRefs["attachments"];
}>;

export type ProjectRecordAppendFacts = ProjectRecordEditFacts & Readonly<{
  base: ProjectPathBase; baseMetadata: ProjectBaseMetadata; cursor: ProjectPathPoint;
  /** Successor derived by appendProjectPath, including its verified jump links. */
  successor: ProjectPathRecord; step: ProjectPathStep; checkpoint: ProjectPathCheckpoint | null;
  fork: Readonly<{ latest: ProjectRecordNavigationFacts; retainedCheckpoint: ProjectRecordRetainedCheckpoint; }> | null;
}>;

type VerifiedFacts = {
  create: ProjectRecordSnapshotFacts; replace: ProjectRecordSnapshotFacts; append: ProjectRecordAppendFacts;
  move: ProjectRecordNavigationFacts; update: ProjectRecordEditFacts;
  /** Required only when copying latest from behind the tip. */
  copy: Readonly<{ latest: ProjectRecordNavigationFacts | null }>;
  /** The planner also checks deletion.opId against the authenticated request. */
  delete: Readonly<{ deletion: ProjectDeletion }>; none: object;
};

type HeadInputFor<K extends MutationRef["kind"]> = Readonly<{
  before: K extends "create" ? null : ProjectHead; projectId: string; mutation: Extract<MutationRef, { kind: K }>;
  facts: Readonly<{ kind: K }> & VerifiedFacts[K];
}>;

/** Never construct the facts from an untrusted next head. Verify all semantic facts against the pinned records first. */
export type ProjectRecordHeadInput = { [K in MutationRef["kind"]]: HeadInputFor<K> }[MutationRef["kind"]];

export type DerivedProjectRecordHeads = Readonly<{
  primary: ProjectHeadRow; primaryChanged: boolean; secondary: ProjectHead | null;
  /** Check fresh identities, including previously reserved/tombstoned keys, in the committing transaction. */
  projectIds: readonly string[]; baseIds: readonly string[]; nodeIds: readonly string[];
  /** Install the tombstone at this existing key and keep that identity reserved. */
  tombstoneId: string | null;
}>;

function invalidHeads(field: string): never { throw new TypeError("Invalid project record head transition: " + field); }

function headsInteger(value: number): number {
  if (!Number.isSafeInteger(value) || Object.is(value, -0) || value < 0) invalidHeads("counter");
  return value;
}

export function sameJson(left: unknown, right: unknown): boolean {
  return compareBytes(canonicalJsonBytes(left), canonicalJsonBytes(right)) === 0;
}

function headsTypedRef<T extends number>(ref: RecordRef, type: T): ProjectRecordRef<T> {
  if (ref.type !== type) invalidHeads("reference type");
  return { ...ref, type };
}

function pathRef(point: ProjectPathPoint): ProjectHeadRefs["tip"] { return point.record && headsTypedRef(point.record.ref, 10); }

function checkedHead(fields: Omit<ProjectHead, "refsDigest">): ProjectHead {
  const head = { ...fields, refsDigest: projectHeadRefsDigest(fields.checkpoint, fields.refs) };
  assertProjectHead(head);
  return head;
}

function validateBaseMetadata(base: ProjectPathBase, metadata: ProjectBaseMetadata, ref: ProjectRecordRef<10>): void {
  if (metadata.formatVersion !== 3 || metadata.kind !== "baseMetadata" || metadata.title !== base.title ||
      !sameRecordRef(ref, recordRef(10, canonicalJsonBytes(metadata))) ||
      !Array.isArray(metadata.origin) || metadata.origin.length !== 3 ||
      !metadata.origin.every(axis => Number.isSafeInteger(axis) && !Object.is(axis, -0))) invalidHeads("base metadata");
}

function validateBaseState(point: ProjectPathPoint, metadata: ProjectBaseMetadata, effective: ProjectRecordEffectiveRefs): void {
  if (!point.record && (!equalRef(metadata.parts, effective.parts) ||
      !equalRef(metadata.workflow, effective.workflow))) invalidHeads("effective base metadata");
}

function bindTip(before: ProjectHead, point: ProjectPathPoint): void {
  if (point.token.position !== before.latestVersion || point.token.editId !== before.latestEditId ||
      !equalRef(point.token.path, before.refs.tip)) invalidHeads("live tip binding");
  const checkpoint = point.record?.node.checkpoint;
  if (checkpoint && !equalRef(checkpoint, before.checkpoint)) invalidHeads("live tip checkpoint");
}

function effectiveAt(point: ProjectPathPoint, effective: ProjectRecordEffectiveRefs): ProjectRecordEffectiveRefs {
  const { current, parts, workflow } = effective;
  if (!sameRecordRef(point.root, current)) invalidHeads("effective page directory");
  return { current, parts, workflow };
}

function bindRetainedCheckpoint(base: ProjectPathBase, point: ProjectPathPoint,
  proof: ProjectRecordRetainedCheckpoint): ProjectHead["checkpoint"] {
  const position = point.record?.node.checkpointPosition ?? 0;
  if (!equalRef(point.token.path, proof.target.token.path) || proof.anchor.token.position !== position ||
      position === point.token.position && !equalRef(point.token.path, proof.anchor.token.path)) {
    invalidHeads("retained checkpoint path");
  }
  const checkpoint = proof.anchor.record ? proof.anchor.record.node.checkpoint : base.checkpoint;
  if (checkpoint === undefined || !equalRef(checkpoint, proof.checkpoint)) invalidHeads("retained checkpoint reference");
  return checkpoint && headsTypedRef(checkpoint, 7);
}

function snapshotNodeIds(baseId: string, cursor: ProjectPathPoint, latest: ProjectPathPoint, ids: readonly string[]): readonly string[] {
  if (ids.length !== latest.token.position || (ids.at(-1) ?? null) !== latest.token.editId ||
      (ids[cursor.token.position - 1] ?? null) !== cursor.token.editId) invalidHeads("snapshot path identities");
  const seen = new Set([baseId]);
  for (const id of ids) {
    if (!isV6HistoryId(id) || seen.has(id)) invalidHeads("duplicate or invalid snapshot identity");
    seen.add(id);
  }
  return Array.from(ids);
}

function snapshotHead(projectId: string, generation: number, address: ProjectRecordRef<10>,
  facts: ProjectRecordSnapshotFacts): ProjectHead {
  const { intent, base, baseMetadata, cursor, latest, retainedCheckpoint, effective, attachments, counters } = facts;
  if (intent.formatVersion !== 3 || intent.kind !== "snapshot" ||
      !sameRecordRef(address, recordRef(10, canonicalJsonBytes(intent)))) invalidHeads("snapshot intent address");
  validateBaseMetadata(base, baseMetadata, intent.baseMetadata);
  const checkpoint = bindRetainedCheckpoint(base, latest, retainedCheckpoint);
  if (intent.baseId !== base.baseId || !sameRecordRef(intent.base, base.root) || intent.cursor !== cursor.token.position ||
      intent.latestVersion !== latest.token.position || !equalRef(intent.cursorNode, cursor.token.path) ||
      !equalRef(intent.tip, latest.token.path) || !equalRef(intent.checkpoint, checkpoint) ||
      intent.revision !== counters.revision || intent.blockRevision !== counters.blockRevision ||
      !equalRef(intent.attachments, attachments)) invalidHeads("snapshot evidence");
  validateBaseState(cursor, baseMetadata, effective);
  const refs = { ...effectiveAt(cursor, effective), base: headsTypedRef(base.root, 2), tip: pathRef(latest), cursorNode: pathRef(cursor), baseMetadata: intent.baseMetadata, attachments };
  return checkedHead({
    formatVersion: 3, id: projectId, generation, baseId: base.baseId, lineage: intent.lineage, summary: intent.summary,
    cursor: cursor.token.position, headEditId: cursor.token.editId, root: refs.current.hash, latestVersion: latest.token.position, latestEditId: latest.token.editId, revision: counters.revision, blockRevision: counters.blockRevision, baseRoot: refs.base.hash, checkpoint, refs,
  });
}

function editFields(before: ProjectHead, address: ProjectRecordRef<10>, facts: ProjectRecordEditFacts) {
  const { intent, size, attachments } = facts;
  if (intent.formatVersion !== 3 || intent.kind !== "editIntent" ||
      !sameRecordRef(address, recordRef(10, canonicalJsonBytes(intent)))) invalidHeads("edit intent address");
  headsInteger(intent.updated);
  if (intent.summary && (Object.hasOwn(intent.summary, "size") || Object.hasOwn(intent.summary, "updated"))) invalidHeads("edit summary fields");
  const change = intent.size;
  if (change.kind === "keep") {
    if (!sameJson(size, before.summary.size)) invalidHeads("keep size");
  } else if ((change.kind !== "grow" && change.kind !== "resize") || !sameJson(change.before, before.summary.size) ||
      !sameJson(change.after, size) || sameJson(change.before, size)) invalidHeads("size evidence");
  if (!equalRef(attachments, intent.attachments === undefined ? before.refs.attachments : intent.attachments)) {
    invalidHeads("attachment evidence");
  }
  const { current, parts, workflow } = facts.effective;
  return {
    summary: { ...before.summary, ...intent.summary, size }, refs: { ...before.refs, current, parts, workflow, attachments },
  };
}

/** Establish interval effects from authenticated endpoints and bind the exact edge supplying the display title. */
function navigation(before: ProjectHead, facts: ProjectRecordNavigationFacts) {
  const { base, baseMetadata, move, titleStep } = facts;
  const { from, to } = move;
  validateBaseState(from, baseMetadata, before.refs);
  const distance = to.token.position - from.token.position;
  if (to.token.position > before.latestVersion || move.direction !== Math.sign(distance)) invalidHeads("move direction or range");
  const low = distance < 0 ? to : from;
  const high = distance < 0 ? from : to;
  const touched = intervalCount(low, high, "touchedCount");
  const retitled = intervalCount(low, high, "retitleCount");
  const blocksChanged = rootChanged(from.root, to.root);
  if (move.blocksChanged !== blocksChanged || move.touched !== (touched > 0) || blocksChanged && !touched ||
      Math.abs(distance) === 1 && blocksChanged !== (touched > 0)) invalidHeads("move block effects");
  validateTitleEdge(base, low, high, move, titleStep, retitled);
  const title = projectPathMoveTitle(move, before.summary.title, titleStep ?? undefined);
  const effective = effectiveAt(to, facts.effective);
  validateBaseState(to, baseMetadata, effective);
  if (!distance && (!equalRef(effective.parts, before.refs.parts) || !equalRef(effective.workflow, before.refs.workflow))) {
    invalidHeads("unchanged move metadata");
  }
  return { to, distance, title, effective, blocksChanged };
}

function intervalCount(low: ProjectPathPoint, high: ProjectPathPoint, key: "touchedCount" | "retitleCount"): number {
  const amount = headsInteger((high.record?.node[key] ?? 0) - (low.record?.node[key] ?? 0));
  if (amount > high.token.position - low.token.position) invalidHeads("path interval count");
  return amount;
}

function rootChanged(before: RecordRef, after: RecordRef): boolean {
  if (before.hash !== after.hash) return true;
  if (!sameRecordRef(before, after)) invalidHeads("root reference binding");
  return false;
}

function validateTitleEdge(base: ProjectPathBase, low: ProjectPathPoint, high: ProjectPathPoint,
  move: ProjectPathMove, titleStep: ProjectPathStep | null, retitled: number): void {
  const { titleEdge, direction } = move;
  if ((retitled > 0) !== !!titleEdge || !!titleEdge !== !!titleStep) invalidHeads("move title evidence");
  if (!titleEdge) return;
  if (!(titleStep?.step instanceof HistoryStep)) invalidHeads("decoded title step");
  const { node, ref } = titleEdge;
  const ordinal = direction > 0 ? high.record!.node.retitleCount : (low.record?.node.retitleCount ?? 0) + 1;
  if (node.baseId !== base.baseId || node.position <= low.token.position || node.position > high.token.position ||
      node.retitleCount !== ordinal || !sameRecordRef(ref, encodeProjectPathNode(node).ref) ||
      node.position === high.token.position && !equalRef(ref, high.token.path)) invalidHeads("move title edge");
}

function movedHead(before: ProjectHead, moved: ReturnType<typeof navigation>, generation: number, updated: number): ProjectHead {
  if (!moved.distance) return checkedHead(before);
  const { to, title, effective, blocksChanged } = moved;
  return checkedHead({
    ...before, generation, summary: { ...before.summary, title, updated }, root: effective.current.hash, cursor: to.token.position, headEditId: to.token.editId, revision: headsInteger(before.revision + 1), blockRevision: headsInteger(before.blockRevision + Number(blocksChanged)),
    refs: { ...before.refs, ...effective, cursorNode: pathRef(to) },
  });
}

function latestHead(before: ProjectHead, facts: ProjectRecordNavigationFacts): ProjectHead {
  const moved = navigation(before, facts);
  bindTip(before, moved.to);
  return movedHead(before, moved, before.generation, before.summary.updated);
}

const branchSuffix = " · 历史分支";

function copyHead(from: ProjectHead, source: ProjectHead, id: string, updated: number, suffix: string, truncate = false): ProjectHead {
  if (id === source.id) invalidHeads("secondary project identity");
  const title = truncate ? from.summary.title.slice(0, 1024 - suffix.length).replace(/[\uD800-\uDBFF]$/u, "") : from.summary.title;
  return checkedHead({ ...from, id, generation: 1, summary: { ...from.summary, title: title + suffix, updated, archived: false, origin: { projectId: source.id, revision: source.generation } } });
}

function appendHead(before: ProjectHead, mutation: Extract<MutationRef, { kind: "append" }>, facts: ProjectRecordAppendFacts) {
  const { base, baseMetadata, cursor, successor, step, checkpoint, fork } = facts;
  if (before.summary.archived) invalidHeads("archived append");
  if ((before.cursor < before.latestVersion) !== (mutation.branchId !== undefined) || !!fork !== (mutation.branchId !== undefined)) {
    invalidHeads("append branch binding");
  }
  validateBaseState(cursor, baseMetadata, before.refs);
  const { node } = successor;
  if (!sameRecordRef(mutation.path, successor.ref) ||
      !sameRecordRef(mutation.step, step.ref) || !(step.step instanceof HistoryStep) ||
      node.nodeId === before.latestEditId) invalidHeads("append addresses or decoded step");
  validateProjectPathStep(base, cursor.record, successor, step);
  const { summary, refs } = editFields(before, mutation.intent, facts);
  const { metadata, blockCount } = step.step;
  const partsChanged = !equalRef(refs.parts, before.refs.parts);
  const workflowChanged = !equalRef(refs.workflow, before.refs.workflow);
  if (!sameRecordRef(node.root, refs.current) || partsChanged !== (metadata.parts.length > 0) ||
      workflowChanged !== !!metadata.workflow) invalidHeads("append effective references");
  if (summary.workflowMode !== before.summary.workflowMode) invalidHeads("append workflow mode change");
  const titleEdge = metadata.entry?.title;
  if (titleEdge && (titleEdge.before !== before.summary.title ||
      (facts.intent.summary?.title ?? titleEdge.after) !== titleEdge.after)) invalidHeads("append title");
  const backupSource = fork ? latestHead(before, fork.latest) : null;
  const retained = appendCheckpoint(before, facts);
  if (!!checkpoint !== !!node.checkpoint) invalidHeads("append checkpoint evidence");
  if (checkpoint) validateProjectPathCheckpoint(base, {
    token: { position: node.position, editId: node.nodeId, path: successor.ref }, root: node.root, title: node.title, record: successor,
  }, checkpoint);
  const path = headsTypedRef(successor.ref, 10);
  const updated = facts.intent.updated;
  const primary = checkedHead({
    ...before, generation: headsInteger(before.generation + 1), revision: headsInteger(before.revision + 1),
    blockRevision: headsInteger(before.blockRevision + Number(blockCount > 0)), cursor: node.position, latestVersion: node.position, headEditId: node.nodeId, latestEditId: node.nodeId, root: refs.current.hash, summary: { ...summary, title: titleEdge?.after ?? summary.title, updated },
    checkpoint: checkpoint ? headsTypedRef(checkpoint.ref, 7) : retained, refs: { ...refs, tip: path, cursorNode: path },
  });
  const secondary = backupSource ? copyHead(backupSource, before, mutation.branchId!, updated, branchSuffix) : null;
  return result(primary, true, secondary, [], [node.nodeId]);
}

function appendCheckpoint(before: ProjectHead, { base, cursor, fork }: ProjectRecordAppendFacts): ProjectHead["checkpoint"] {
  if (!fork) {
    const local = cursor.record ? cursor.record.node.checkpoint : base.checkpoint;
    if (local !== undefined && !equalRef(local, before.checkpoint)) invalidHeads("live checkpoint binding");
    return before.checkpoint;
  }
  const retained = bindRetainedCheckpoint(base, cursor, fork.retainedCheckpoint);
  const oldPosition = fork.latest.move.to.record?.node.checkpointPosition ?? 0;
  const newPosition = cursor.record?.node.checkpointPosition ?? 0;
  if (oldPosition < newPosition || oldPosition <= cursor.token.position && oldPosition !== newPosition ||
      (oldPosition === newPosition) !== equalRef(retained, before.checkpoint)) {
    invalidHeads("fork checkpoint binding");
  }
  return retained;
}

function result(primary: ProjectHeadRow, primaryChanged: boolean, secondary: ProjectHead | null = null,
  baseIds: readonly string[] = [], nodeIds: readonly string[] = []): DerivedProjectRecordHeads {
  const tombstoneId = "kind" in primary ? primary.id : null;
  const projectIds = secondary ? [secondary.id] : primary.generation === 1 && primaryChanged ? [primary.id] : [];
  return { primary, primaryChanged, secondary, projectIds, baseIds, nodeIds, tombstoneId };
}

function updateHead(before: ProjectHead, mutation: Extract<MutationRef, { kind: "update" }>, facts: ProjectRecordEditFacts) {
  const { refs, summary } = editFields(before, mutation.intent, facts);
  if (!sameRecordRef(refs.current, before.refs.current) || !equalRef(refs.parts, before.refs.parts) ||
      !equalRef(refs.workflow, before.refs.workflow) || facts.intent.size.kind === "grow" ||
      before.summary.archived && facts.intent.permissions !== null) invalidHeads("update scene or scope");
  if (summary.workflowMode !== before.summary.workflowMode && facts.intent.size.kind !== "keep") invalidHeads("update workflow mode size");
  const changed = !sameJson(summary, before.summary) || !equalRef(refs.attachments, before.refs.attachments);
  const primary = changed ? checkedHead({ ...before, refs, generation: headsInteger(before.generation + 1), summary: { ...summary, updated: facts.intent.updated } }) : checkedHead(before);
  return result(primary, changed);
}

/**
 * Derive only from an authenticated live row, validated mutation and preflight facts. The planner
 * owns read/write authority, live CAS, staged/side checks, uniqueness (including tombstones), and publication.
 */
export function deriveProjectRecordHeads(input: ProjectRecordHeadInput): DerivedProjectRecordHeads {
  const { before, projectId, mutation, facts } = input;
  if (before !== null) {
    assertProjectHead(before);
    if (before.id !== projectId) invalidHeads("live project identity");
  }
  if (mutation.kind === "create" && facts.kind === "create" && before === null) {
    const primary = snapshotHead(projectId, 1, mutation.snapshot, facts);
    return result(primary, true, null, [primary.baseId], snapshotNodeIds(primary.baseId, facts.cursor, facts.latest, facts.nodeIds));
  }
  if (before === null) invalidHeads("missing live head");
  if (mutation.kind === "replace" && facts.kind === "replace") {
    const primary = snapshotHead(projectId, headsInteger(before.generation + 1), mutation.snapshot, facts);
    if (before.summary.archived || before.summary.archived !== primary.summary.archived ||
        !sameJson(before.summary.origin ?? null, primary.summary.origin ?? null) ||
        before.summary.workflowMode !== primary.summary.workflowMode || primary.baseId === before.baseId) invalidHeads("replace scope");
    const secondary = copyHead(before, before, mutation.branchId, primary.summary.updated, branchSuffix, true);
    return result(primary, true, secondary, [primary.baseId], snapshotNodeIds(primary.baseId, facts.cursor, facts.latest, facts.nodeIds));
  }
  if (mutation.kind === "append" && facts.kind === "append") return appendHead(before, mutation, facts);
  if (mutation.kind === "move" && facts.kind === "move") {
    const moved = navigation(before, facts);
    if (moved.to.token.position !== mutation.cursor || !equalRef(moved.to.token.path, mutation.path) ||
        mutation.blocksChanged !== moved.blocksChanged) invalidHeads("move mutation binding");
    headsInteger(mutation.updated);
    const changed = moved.distance !== 0;
    return result(movedHead(before, moved, headsInteger(before.generation + Number(changed)), mutation.updated), changed);
  }
  if (mutation.kind === "update" && facts.kind === "update") return updateHead(before, mutation, facts);
  if (mutation.kind === "copy" && facts.kind === "copy") {
    const needsLatest = mutation.at === "latest" && before.cursor < before.latestVersion;
    if (needsLatest !== !!facts.latest) invalidHeads("copy position evidence");
    const from = facts.latest ? latestHead(before, facts.latest) : before;
    return result(checkedHead(before), false, copyHead(from, before, mutation.id, mutation.updated, " · 副本"));
  }
  if (mutation.kind === "delete" && facts.kind === "delete") {
    const { deletion } = facts;
    if (deletion.formatVersion !== 3 || deletion.kind !== "delete" || deletion.projectId !== projectId ||
        !sameJson(deletion.before, projectHeadToken(before)) ||
        !sameRecordRef(mutation.tombstone, recordRef(10, canonicalJsonBytes(deletion)))) invalidHeads("delete descriptor");
    return result({ formatVersion: 3, kind: "tombstone", id: projectId, generation: headsInteger(before.generation + 1),
      tombstone: mutation.tombstone }, true);
  }
  if (mutation.kind === "none" && facts.kind === "none") return result(checkedHead(before), false);
  return invalidHeads("mutation facts");
}

/** Compare the entire derived primary row to the validated control's next, including all nested fields. */
export function matchesDerivedProjectRecordHead(derived: DerivedProjectRecordHeads, claimed: unknown): boolean {
  try {
    if (!("kind" in derived.primary)) assertProjectHead(claimed);
    return sameJson(derived.primary, claimed);
  } catch {
    return false;
  }
}

type Counters = ProjectRecordSnapshotFacts["counters"];
type MarkerPosition = Readonly<{ marker: string; position: number }>;
type GeometryCounts = Pick<ProjectRecordGeometryAudit, "pages" | "liveBlocks" | "entityBytes">;

/** The planner binds the source counters and its normalized snapshot address before reading the peer's claims. */
export type ProjectRecordSnapshotAuthority = Readonly<{
  projectId: string; opId: string; expected: Expected | null; snapshot: ProjectRecordRef<10>; counters: Counters;
  /** Optional source lookup for a historical display title changed outside the timeline. */
  displayTitleBefore?(position: number, step: RecordRef): string | undefined | Promise<string | undefined>;
}>;

export type VerifiedProjectRecordSnapshot = Readonly<{
  facts: Omit<ProjectRecordSnapshotFacts, "attachments">; cursorGeometry: ProjectRecordGeometryAudit;
  /** Sum of the retained S1 step charges used for cadence. */
  historyBytes: number;
  recipes: Readonly<{
    /** First occurrence on the retained path, including redo. */
    fullPosition(marker: string): number | undefined;
    /** Latest recipe at or before the selected cursor, even if later entries have no recipe. */
    current: MarkerPosition | null;
  }>;
}>;

export type VerifyProjectRecordSnapshotOptions = Readonly<{
  authority?: ProjectRecordSnapshotAuthority; path?: ProjectRecordSnapshotPath; signal?: AbortSignal;
}>;

export type ProjectRecordSnapshotPath = Readonly<{
  refs: readonly RecordRef[]; nodeIds: readonly string[];
  preload(refs: readonly RecordRef[]): Promise<void>;
}>;

function invalidSnapshot(field: string): never { throw new RangeError("Invalid project record snapshot " + field); }

function snapshotCount(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) invalidSnapshot("counter");
  return value;
}

function pathPoint(base: ProjectPathBase, record: ProjectPathRecord | null): ProjectPathPoint {
  return Object.freeze({ record, root: record?.node.root ?? base.root, title: record?.node.title ?? base.title,
    token: Object.freeze({ position: record?.node.position ?? 0, editId: record?.node.nodeId ?? null, path: record?.ref ?? null }) });
}

function boundCounters(session: ProjectStagedReadSession, intent: ProjectSnapshotIntent,
  authority?: ProjectRecordSnapshotAuthority): Counters | undefined {
  if (!authority) return;
  const { commit } = session;
  if ((commit.mutation.kind !== "create" && commit.mutation.kind !== "replace") ||
      authority.projectId !== commit.projectId || authority.opId !== commit.opId ||
      !sameProjectExpected(authority.expected, commit.expected) || !sameRecordRef(authority.snapshot, commit.mutation.snapshot)) {
    invalidSnapshot("source binding");
  }
  const { revision, blockRevision } = authority.counters;
  if (snapshotCount(revision) !== intent.revision || snapshotCount(blockRevision) !== intent.blockRevision) invalidSnapshot("source revision counters");
  return Object.freeze({ revision, blockRevision });
}

function checkRetainedCounters(counters: Counters, cursor: ProjectPathPoint, latest: ProjectPathPoint) {
  const version = latest.token.position;
  const blockSteps = latest.record?.node.touchedCount ?? 0;
  const redo = cursor.token.position < version;
  const movedBlocks = redo && !sameRecordRef(cursor.root, latest.root);
  const noBlockMove = redo && counters.revision - version === 1 && !movedBlocks;
  if (counters.revision - Number(redo) < version || counters.blockRevision < blockSteps + Number(movedBlocks) ||
      counters.revision - counters.blockRevision < version - blockSteps + Number(noBlockMove)) invalidSnapshot("retained revision counters");
}

function pathIndexBudget() {
  // Charge the compact ref, identity and recipe indexes separately from decoded record worksets.
  let remaining = DEFAULT_V6_HISTORY_WORKING_BYTES;
  return (bytes: number) => {
    remaining -= bytes;
    if (remaining < 0) invalidSnapshot("path index working set");
  };
}

/** Walk only previous links to establish which ref occupies each ordinal before trusting any jumps. */
async function indexPath(intent: ProjectSnapshotIntent, read: RecordReader, charge: (bytes: number) => void, signal?: AbortSignal) {
  const refs: RecordRef[] = [];
  let checkpointPosition = 0;
  let ref: RecordRef | null = intent.tip;
  for (let position = intent.latestVersion; position > 0; position--) {
    signal?.throwIfAborted();
    if (!ref) invalidSnapshot("missing predecessor");
    const { node } = decodeProjectPathNode(ref, await read(ref));
    if (node.position !== position || node.baseId !== intent.baseId) invalidSnapshot("path position or base identity");
    if (position === intent.latestVersion) checkpointPosition = node.checkpointPosition;
    if (position === intent.cursor && !equalRef(ref, intent.cursorNode)) invalidSnapshot("selected cursor reference");
    charge(160);
    refs.push(ref);
    ref = node.previous;
  }
  if (ref) invalidSnapshot("extra predecessor");
  return { refs: refs.reverse(), checkpointPosition };
}

async function usePathHints(intent: ProjectSnapshotIntent, path: ProjectRecordSnapshotPath, read: RecordReader, charge: (bytes: number) => void) {
  const { refs, nodeIds } = path;
  if (refs.length !== intent.latestVersion || nodeIds.length !== refs.length || !equalRef(refs.at(-1) ?? null, intent.tip) ||
      !equalRef(refs[intent.cursor - 1] ?? null, intent.cursorNode)) invalidSnapshot("path hint anchors");
  charge(refs.length * 160);
  const tip = intent.tip && decodeProjectPathNode(intent.tip, await read(intent.tip));
  return { refs, checkpointPosition: tip ? tip.node.checkpointPosition : 0 };
}

function checkJumps(record: ProjectPathRecord, path: readonly RecordRef[]) {
  const { position, jumps } = record.node;
  for (const [index, ref] of jumps.entries()) {
    // The decoder already requires exactly the levels whose ancestors exist.
    const ancestor = path[position - 2 ** (index + 1) - 1];
    if (!ancestor || !sameRecordRef(ancestor, ref)) invalidSnapshot("jump ancestry");
  }
}

async function checkCheckpoint(reader: ProjectRecordMetadataReader, ref: RecordRef, base: ProjectPathBase,
  point: ProjectPathPoint, metadata: ProjectMetadataPoint, counts: GeometryCounts, signal?: AbortSignal) {
  const decoded = await reader.readCheckpoint(ref);
  validateProjectPathCheckpoint(base, point, decoded);
  verifyProjectRecordCheckpoint(metadata, decoded, signal);
  if (decoded.checkpoint.blockCount !== counts.liveBlocks || decoded.checkpoint.pageCount !== counts.pages) invalidSnapshot("checkpoint geometry counts");
}

function checkCounts(actual: GeometryCounts, expected: GeometryCounts) {
  if (actual.pages !== expected.pages || actual.liveBlocks !== expected.liveBlocks || actual.entityBytes !== expected.entityBytes) {
    invalidSnapshot("cursor geometry counts");
  }
}

/** Verify a create/replace over the planner's authenticated stage and optional prior pin. */
export async function verifyProjectRecordSnapshot(session: ProjectStagedReadSession,
  { authority, path: hints, signal }: VerifyProjectRecordSnapshotOptions = {}): Promise<VerifiedProjectRecordSnapshot> {
  signal?.throwIfAborted();
  const { commit, intent, baseMetadata, readReachable, lookupReachableWorkflow } = session;
  if ((commit.mutation.kind !== "create" && commit.mutation.kind !== "replace") || intent?.kind !== "snapshot" || !baseMetadata) {
    invalidSnapshot("staged intent");
  }
  let counters = boundCounters(session, intent, authority);
  if (!counters && (commit.mutation.kind === "replace" || intent.latestVersion !== 0)) invalidSnapshot("missing source revision authority");
  const size = intent.summary.size;
  const charge = pathIndexBudget();
  const path = hints ? await usePathHints(intent, hints, readReachable, charge) : await indexPath(intent, readReachable, charge, signal);
  const base = Object.freeze({ baseId: intent.baseId, root: intent.base, title: baseMetadata.title,
    checkpoint: path.checkpointPosition === 0 ? intent.checkpoint : null });
  const basePoint = pathPoint(base, null);
  const baseGeometry = await auditProjectRecordGeometry(base.root, size, readReachable, { signal });
  const metadataReader = () => new ProjectRecordMetadataReader(size, readReachable, lookupReachableWorkflow, { signal });
  // Keep the forward state and its weak metadata caches. Give each decoded step, checkpoint and cursor closure a fresh meter.
  const replay = metadataReader();
  let metadata = await replay.readBase(baseMetadata, { ...base, checkpoint: null });
  const baseEffective = { parts: baseMetadata.parts, workflow: baseMetadata.workflow };
  await replay.verifyEffectiveRefs(metadata.metadata, baseEffective);
  if (!counters) {
    if (baseGeometry.liveBlocks !== 0 || baseEffective.parts || baseEffective.workflow) invalidSnapshot("missing source revision authority");
    if (intent.revision !== 0 || intent.blockRevision !== 0) invalidSnapshot("fresh create revision counters");
    counters = Object.freeze({ revision: 0, blockRevision: 0 });
  }
  if (base.checkpoint) await checkCheckpoint(metadataReader(), base.checkpoint, base, basePoint, metadata, baseGeometry, signal);

  let latest = basePoint, anchor = basePoint, counts: GeometryCounts = baseGeometry;
  let selected = intent.cursor === 0 ? await selectCursor(basePoint, metadata, baseGeometry) : undefined;
  let historyBytes = 0;
  const nodeIds: string[] = [];
  const seen = new Set([base.baseId]);
  const markers = new Map<string, number>();
  let current: MarkerPosition | null = null;
  const batchSize = 32;
  for (const [index, ref] of path.refs.entries()) {
    signal?.throwIfAborted();
    if (hints && index % batchSize === 0) await hints.preload(path.refs.slice(index, index + batchSize));
    const record = decodeProjectPathNode(ref, await readReachable(ref));
    const { node } = record;
    if (hints && node.nodeId !== hints.nodeIds[index]) invalidSnapshot("path hint identity");
    if (seen.has(node.nodeId)) invalidSnapshot("duplicate node identity");
    charge(80 + 2 * node.nodeId.length);
    seen.add(node.nodeId);
    nodeIds.push(node.nodeId);
    checkJumps(record, path.refs);
    const decoded = await metadataReader().readStep(node.step);
    const { step } = decoded;
    validateProjectPathStep(base, latest.record, record, decoded);
    const override = step.metadata.entry?.title && await authority?.displayTitleBefore?.(node.position, decoded.ref);
    if (override !== undefined && (typeof override !== "string" || !override.trim() || override.length > 1024 || /[\0\p{Surrogate}]/u.test(override))) {
      invalidSnapshot("source display title");
    }
    metadata = replay.apply(metadata, step, override ?? metadata.timelineTitle);
    if (metadata.timelineTitle !== node.title) invalidSnapshot("timeline title");
    const geometry = await verifyProjectRecordGeometry({ priorRoot: latest.root, readPrior: readReachable, step, priorSize: size, targetSize: size }, node.root, readReachable, { signal });
    counts = { pages: snapshotCount(counts.pages + geometry.pageDelta), liveBlocks: snapshotCount(counts.liveBlocks + geometry.liveBlockDelta),
      entityBytes: snapshotCount(counts.entityBytes + geometry.entityBytesDelta) };
    historyBytes = snapshotCount(historyBytes + step.bytes);
    latest = pathPoint(base, record);
    if (node.checkpoint) {
      await checkCheckpoint(metadataReader(), node.checkpoint, base, latest, metadata, counts, signal);
      anchor = latest;
    }
    const marker = metadata.recipeMarker;
    if (marker) {
      if (!markers.has(marker)) {
        charge(80 + 2 * marker.length);
        markers.set(marker, node.position);
      }
      if (node.position <= intent.cursor) current = Object.freeze({ marker, position: node.position });
    }
    if (node.position === intent.cursor) selected = await selectCursor(latest, metadata, counts);
  }
  if (!selected) invalidSnapshot("missing selected cursor");
  const checkpoint = anchor.record?.node.checkpoint ?? base.checkpoint;
  if (!equalRef(checkpoint, intent.checkpoint)) invalidSnapshot("retained checkpoint reference");
  checkRetainedCounters(counters, selected.cursor, latest);
  signal?.throwIfAborted();

  const facts = Object.freeze({ intent, base, baseMetadata, cursor: selected.cursor, latest,
    retainedCheckpoint: Object.freeze({ target: latest, anchor, checkpoint }), effective: selected.effective, counters, nodeIds: Object.freeze(nodeIds) });
  return Object.freeze({ facts, cursorGeometry: selected.geometry, historyBytes,
    recipes: Object.freeze({ fullPosition: (marker: string) => markers.get(marker), current }) });

  async function selectCursor(cursor: ProjectPathPoint, point: ProjectMetadataPoint, expected: GeometryCounts) {
    const geometry = sameRecordRef(cursor.root, baseGeometry.root) ? baseGeometry :
      await auditProjectRecordGeometry(cursor.root, size, readReachable, { signal });
    checkCounts(geometry, expected);
    const { parts, workflow } = cursor.record ? await metadataReader().deriveEffectiveRefs(point.metadata, async (type, raw) => {
      const ref = recordRef(type, raw);
      if (compareBytes(await readReachable(ref), raw) !== 0) invalidSnapshot("effective metadata bytes");
      return ref;
    }) : baseEffective;
    const effective: ProjectRecordEffectiveRefs = Object.freeze({ current: geometry.root, parts, workflow });
    return { cursor, geometry, effective };
  }
}

type Attachments = ProjectHeadRefs["attachments"];
type Ref10 = ProjectRecordRef<10>;

/** Projected from independently verified snapshot replay or edit admission and path evidence. */
export type ProjectRecordLinkEvidence = Readonly<
  | { kind: "snapshot"; snapshot: Ref10; size: Size; fullMarkerPosition(marker: string): number | undefined }
  | { kind: "update"; intent: Ref10; size: Size }
  | { kind: "append"; intent: Ref10; size: Size; successor: ProjectPathRecord; step: ProjectPathStep }
>;

export type ProjectRecordLinkPin = Readonly<{ projectId: string; expected: Expected; refsDigest: Hash; tip: Ref10 | null; }>;
export type ProjectRecordMarkerQuery = Readonly<{ pin: ProjectRecordLinkPin; through: number; marker: string; }>;

export type ProjectRecordBaseRecipeKey = Readonly<{
  baseId: string; base: ProjectRecordRef<2>; baseMetadata: Ref10; marker: string;
  /** The exact 2A project.recipes.item@1 VSSJSN01 root. */
  recipe: Ref10;
}>;

type BaseRecipeSource = Readonly<
  | { kind: "snapshot"; projectId: string; opId: string; snapshot: Ref10 }
  | { kind: "pinned"; pin: ProjectRecordLinkPin }
>;

export type ProjectRecordBaseRecipeQuery = Readonly<{ source: BaseRecipeSource; key: ProjectRecordBaseRecipeKey }>;

export type ProjectRecordLinkOptions = Readonly<{
  signal?: AbortSignal; opening?: PreparedProjectRecordSides;
  /** First indexed marker position on the exact retained branch, or null after a successful absence read. */
  lookupRetainedMarker?(query: ProjectRecordMarkerQuery, signal?: AbortSignal): Awaitable<number | null>;
  /** Exact base provenance from a verified current or promoted full import, scoped to the snapshot or live prior pin. */
  lookupBaseRecipe?(query: ProjectRecordBaseRecipeQuery, signal?: AbortSignal): Awaitable<ProjectRecordBaseRecipeKey | null>;
}>;

export type PreparedProjectRecordLinks = Readonly<{
  attachments: Attachments; referenceAssets: Readonly<{ before: Hash | null; after: Hash | null }>;
  sides: PreparedProjectRecordSides;
  /** Bind background marker lookups to this exact resulting collection. */
  recipeCollection: Ref10 | null;
  /** Flattened provenance used during this preflight. Inherited lazy roles may already have durable provenance. */
  flattenedRecipes: readonly ProjectRecordBaseRecipeKey[];
}>;

type Base = Pick<ProjectRecordBaseRecipeKey, "baseId" | "base" | "baseMetadata">;
type LinkPlan = {
  address: Attachments; context: ProjectAttachmentContext; base: Base; source: BaseRecipeSource;
  retainedMarker(marker: string): Awaitable<boolean>;
  snapshot?: true; fork?: true;
};

function invalidLinks(field: string): never {
  throw new TypeError(`Invalid project record links ${field}`);
}

function sameSize(left: Size, right: Size): boolean {
  return left.width === right.width && left.height === right.height && left.length === right.length;
}

function context(size: Size, sourceFormat: ProjectAttachmentContext["sourceFormat"]): ProjectAttachmentContext {
  return { mode: "full", size, sourceFormat };
}

function pinBinding(before: ProjectHead): ProjectRecordLinkPin {
  return Object.freeze({ projectId: before.id, expected: Object.freeze(projectHeadToken(before)), refsDigest: before.refsDigest, tip: before.refs.tip });
}

function checkedPosition(position: number, latest: number): number {
  if (!Number.isSafeInteger(position) || position < 1 || position > latest) invalidLinks("marker position");
  return position;
}

function snapshotPlan({ commit: { projectId, opId, mutation }, intent }: ProjectStagedReadSession,
  evidence: ProjectRecordLinkEvidence | null): LinkPlan {
  if ((mutation.kind !== "create" && mutation.kind !== "replace") || intent?.kind !== "snapshot" ||
      evidence?.kind !== "snapshot" || !sameRecordRef(evidence.snapshot, mutation.snapshot) ||
      !sameSize(evidence.size, intent.summary.size)) invalidLinks("snapshot evidence binding");
  return {
    address: intent.attachments, context: context(evidence.size, intent.summary.sourceFormat), snapshot: true,
    base: { baseId: intent.baseId, base: intent.base, baseMetadata: intent.baseMetadata },
    source: Object.freeze({ kind: "snapshot", projectId, opId, snapshot: mutation.snapshot }),
    retainedMarker(marker) {
      const position = evidence.fullMarkerPosition(marker);
      if (position === undefined) return false;
      checkedPosition(position, intent.latestVersion);
      return true;
    },
  };
}

function appendMarker(mutation: Extract<ProjectStagedReadSession["commit"]["mutation"], { kind: "append" }>,
  evidence: Extract<ProjectRecordLinkEvidence, { kind: "append" }>, before: ProjectHead) {
  const { successor, step } = evidence;
  const { node } = successor;
  if (!sameRecordRef(successor.ref, mutation.path) || !sameRecordRef(step.ref, mutation.step) ||
      !sameRecordRef(node.step, step.ref) || node.baseId !== before.baseId || node.position !== before.cursor + 1 ||
      node.parentId !== (before.headEditId ?? before.baseId) || !equalRef(node.previous, before.refs.cursorNode) ||
      step.step.id !== node.nodeId || step.step.parentId !== node.parentId || step.step.version !== node.position) {
    invalidLinks("successor evidence binding");
  }
  return step.step.metadata.entry?.marker;
}

function editPlan({ commit: { mutation }, intent }: ProjectStagedReadSession, before: ProjectHead,
  evidence: ProjectRecordLinkEvidence | null, options: ProjectRecordLinkOptions): LinkPlan {
  if ((mutation.kind !== "append" && mutation.kind !== "update") || intent?.kind !== "editIntent" ||
      evidence?.kind !== mutation.kind || !sameRecordRef(evidence.intent, mutation.intent)) invalidLinks("edit evidence binding");
  const sizeChange = intent.size;
  const priorSize = before.summary.size;
  if (sizeChange.kind === "keep" ? !sameSize(evidence.size, priorSize) :
    !sameSize(sizeChange.before, priorSize) || !sameSize(sizeChange.after, evidence.size)) invalidLinks("edit size evidence");
  const successor = evidence.kind === "append" && mutation.kind === "append" ? appendMarker(mutation, evidence, before) : undefined;
  const through = mutation.kind === "append" ? before.cursor : before.latestVersion;
  const pin = pinBinding(before);
  return {
    address: intent.attachments === undefined ? before.refs.attachments : intent.attachments,
    context: context(evidence.size, intent.summary?.sourceFormat ?? before.summary.sourceFormat),
    base: { baseId: before.baseId, base: before.refs.base, baseMetadata: before.refs.baseMetadata },
    source: Object.freeze({ kind: "pinned", pin }), ...(through < before.latestVersion && { fork: true }),
    async retainedMarker(marker) {
      if (marker === successor) return true;
      if (through === 0) return false;
      if (!options.lookupRetainedMarker) invalidLinks("missing pinned marker lookup");
      const position = await options.lookupRetainedMarker(Object.freeze({ pin, through, marker }), options.signal);
      return position !== null && checkedPosition(position, before.latestVersion) <= through;
    },
  };
}

function recipeVerifier(plan: LinkPlan, options: ProjectRecordLinkOptions, used: ProjectRecordBaseRecipeKey[]) {
  let recipe: Ref10 | undefined;
  return {
    // 2A validates each item before checking its marker. The last type-10 recipes read is that item's JSON root.
    visit(ref: RecordRef, role: ProjectAttachmentRole | "descriptor") {
      if (role === "recipes" && ref.type === 10) recipe = ref as Ref10;
    },
    async hasRecipeMarker(marker: string): Promise<boolean> {
      const item = recipe;
      recipe = undefined;
      if (!item) invalidLinks("missing verified recipe record");
      const retained = await plan.retainedMarker(marker);
      options.signal?.throwIfAborted();
      // A verified imported base can also carry a real retained marker. Keep
      // its durable key even if a later fork removes that retained occurrence.
      if (retained && !plan.snapshot) return true;
      if (!options.lookupBaseRecipe) return retained;
      const key = Object.freeze({ ...plan.base, marker, recipe: item });
      const matched = await options.lookupBaseRecipe(Object.freeze({ source: plan.source, key }), options.signal);
      options.signal?.throwIfAborted();
      if (matched === null) return retained;
      if (!matched || matched.baseId !== key.baseId || matched.marker !== marker || !matched.base || !matched.baseMetadata ||
          !matched.recipe || !sameRecordRef(matched.base, key.base) || !sameRecordRef(matched.baseMetadata, key.baseMetadata) ||
          !sameRecordRef(matched.recipe, key.recipe)) invalidLinks("flattened recipe provenance binding");
      used.push(key);
      return true;
    },
  };
}

function referenceAppendCandidate({ mutation, origin, guard, sideChecks }: ProjectStagedReadSession["commit"]): boolean {
  return mutation.kind === "update" && origin === "workflow" && guard !== null && !guard.archived &&
    sideChecks.some(check => check.store === "workflowRuns");
}

/** Resolve independent claim records and side slots. The planner owns live authority, head derivation and finish. */
export async function prepareProjectRecordLinks(session: ProjectStagedReadSession, before: ProjectHead | null,
  evidence: ProjectRecordLinkEvidence | null, options: ProjectRecordLinkOptions = {}): Promise<PreparedProjectRecordLinks> {
  const { signal, opening } = options;
  const { commit } = session;
  signal?.throwIfAborted();
  if (before !== null) assertProjectHead(before);
  if ((before === null) !== (commit.mutation.kind === "create") || (before && before.id !== commit.projectId) ||
      !matchesProjectExpected(before, commit.expected)) invalidLinks("pinned head binding");

  const kind = commit.mutation.kind;
  const plan = kind === "create" || kind === "replace" ? snapshotPlan(session, evidence) :
    kind === "append" || kind === "update" ? editPlan(session, before!, evidence, options) : null;
  if (!plan && evidence !== null) invalidLinks("unrelated transition evidence");

  const priorRef = before?.refs.attachments ?? null;
  const priorRaw = priorRef && await session.readPrior(priorRef);
  const readPrior = async (ref: RecordRef) => priorRaw && equalRef(ref, priorRef) ? priorRaw : session.readPrior(ref);
  const prior = await readProjectAttachmentDescriptor(priorRef, readPrior, signal);
  const priorReferences = prior?.descriptor.roles.referenceAssets?.hash ?? null;
  const flattenedRecipes: ProjectRecordBaseRecipeKey[] = [];
  const verifier = plan && recipeVerifier(plan, options, flattenedRecipes);
  const resolved = plan && verifier && await resolveProjectAttachments(plan.address, plan.context, session.readReachable, {
    signal,
    previous: before && !plan.snapshot ? {
      ref: priorRef, read: readPrior, context: context(before.summary.size, before.summary.sourceFormat),
      ...(!plan.fork && { recipeLinksRemainValid: true }),
    } : undefined,
    assets: { hasRecipeMarker: verifier.hasRecipeMarker }, visit: verifier.visit,
    referenceManifests: referenceAppendCandidate(commit),
  });
  // Admission checked the opening against the editor's predecessor. Publication fences the actual slot.
  if (opening && resolved?.references) invalidLinks("replication opening side scope");
  const sides = opening ?? await prepareProjectRecordSides(commit, session.readStaged, { signal, references: resolved?.references });
  const after = resolved ? resolved.record : kind === "delete" ? null : prior;
  return Object.freeze({
    attachments: after?.ref ?? null,
    referenceAssets: Object.freeze({ before: priorReferences, after: after?.descriptor.roles.referenceAssets?.hash ?? null }),
    recipeCollection: after?.descriptor.roles.recipes ?? null, sides, flattenedRecipes: Object.freeze(flattenedRecipes),
  });
}

/** Version of the local built-in visibility estimate. Bump it when those rules change. */
export const PROJECT_RECORD_MEASUREMENT_VERSION = 1;
export type ProjectRecordMeasurements = Pick<StagedStats, "liveBlocks" | "pages" | "visibleFaces" | "entityBytes" | "historyBytes">;
type CursorMeasurements = Omit<ProjectRecordMeasurements, "historyBytes">;
type Root = ProjectRecordRef<2>;
type Page = ProjectRecordRef<3>;
type Path = ProjectRecordRef<10>;

/** Full immutable prefix identity. A non-null path address also binds the root at that position. */
export type ProjectRecordHistoryKey = Readonly<{
  baseId: string; baseRoot: Root; position: number; editId: string | null; path: Path | null;
}>;
export type ProjectRecordCursorKey = ProjectRecordHistoryKey & Readonly<{
  root: Root; measurementVersion: typeof PROJECT_RECORD_MEASUREMENT_VERSION;
}>;
export type ProjectRecordCursorObservation = Readonly<{ key: ProjectRecordCursorKey; geometry: CursorMeasurements }>;
export type ProjectRecordHistoryObservation = Readonly<{ key: ProjectRecordHistoryKey; historyBytes: number }>;
export type ProjectRecordPageKey = Readonly<{ root: Root; coords: ScenePageCoords }>;
export type ProjectRecordPageObservation = Readonly<{ key: ProjectRecordPageKey; page: Page | null }>;

/** All rows and absence proofs come from the adapter's authenticated, scoped indexes. */
export type ProjectRecordMeasurementIndex = Readonly<{
  readCursor(key: ProjectRecordCursorKey): Awaitable<ProjectRecordCursorObservation | undefined>;
  readHistory(key: ProjectRecordHistoryKey): Awaitable<ProjectRecordHistoryObservation | undefined>;
  /** A keyed null page proves absence. Undefined means the index has no proof. */
  readPage(key: ProjectRecordPageKey): Awaitable<ProjectRecordPageObservation | undefined>;
}>;

type Plane = readonly (string | null)[];
type PositivePlanes = readonly [Uint16Array | null, Uint16Array | null, Uint16Array | null];
export type ProjectRecordSnapshotPage = Readonly<{
  key: ProjectRecordPageKey; page: Page;
  /** Positive-face states only. Code 0 is air and code n refers to palette[n - 1]. */
  palette: readonly string[];
  /** +X, +Y, +Z planes in Y/Z/X cell order. Null is an empty plane. */
  positive: PositivePlanes;
}>;
/** A private, initially empty frontier for one stream. Back large frontiers with bounded scratch storage. */
export type ProjectRecordSnapshotFrontier = Readonly<{
  /** Null means the ordered stream has no previously written page here. */
  readEarlier(key: ProjectRecordPageKey): Awaitable<ProjectRecordSnapshotPage | null>;
  /** Record the boundary for future neighbors and stage the page-index row under key.root. */
  write(page: ProjectRecordSnapshotPage): Awaitable<void>;
}>;

export type ProjectRecordMeasurementScope = Readonly<{
  signal?: AbortSignal;
  /** Revalidate the planner's authorized pin, lease and index generation. Throw on a stale scope. */
  assertCurrent(): Awaitable<void>;
}>;

type Prior = Readonly<{
  head: ProjectHead; pin: Readonly<{ pinId: string; projectId: string; expected: Expected; expiresAt: number }>;
}>;
type MeasurementBase = Readonly<{
  primary: ProjectHead | ProjectTombstone; prior: Prior | null; scope: ProjectRecordMeasurementScope;
  options?: PageResidentOptions;
}>;
type SnapshotEvidence = Readonly<{ ref: Path; cursorGeometry: ProjectRecordGeometryAudit; historyBytes: number; }>;
export type ProjectRecordCursorMeasurementInput = Readonly<{
  head: ProjectHead; cursorGeometry: ProjectRecordGeometryAudit; readReachable: RecordReader;
  frontier: ProjectRecordSnapshotFrontier; scope: ProjectRecordMeasurementScope; options?: PageResidentOptions;
}>;
type EditEvidence = Readonly<{ path: ProjectPathRecord; step: ProjectPathStep; geometry: ProjectRecordGeometry }>;
type SnapshotInput = Readonly<{
  mutation: Extract<MutationRef, { kind: "create" | "replace" }>; snapshot: SnapshotEvidence; readReachable: RecordReader;
  frontier: ProjectRecordSnapshotFrontier;
}>;
type AppendInput = Readonly<{
  mutation: Extract<MutationRef, { kind: "append" }>; append: EditEvidence; index: ProjectRecordMeasurementIndex;
  readPrior: RecordReader; readReachable: RecordReader;
}>;
type IndexedInput = Readonly<{
  mutation: Extract<MutationRef, { kind: "move" | "update" | "copy" | "none" }>;
  index: Pick<ProjectRecordMeasurementIndex, "readCursor" | "readHistory">;
}>;
export type ProjectRecordMeasurementInput = MeasurementBase &
  (SnapshotInput | AppendInput | IndexedInput | Readonly<{ mutation: Extract<MutationRef, { kind: "delete" }> }>);

export type MeasuredProjectRecords = Readonly<{
  measurements: ProjectRecordMeasurements;
  /** New immutable index rows. Existing rows are shared by copies and cursor moves. */
  cursor: ProjectRecordCursorObservation | null; history: ProjectRecordHistoryObservation | null;
  /** Apply the verified sparse changes to the prior immutable page-index root. */
  pageChanges: Readonly<{ priorRoot: Root; root: Root; touchedPages: readonly ProjectRecordTouchedPage[] }> | null;
}>;

const sides = [0, 1, 2, 3, 4, 5] as const;
const positive = [0, 2, 4] as const;
const negative = [1, 3, 5] as const;
const measurementsAxes = ["x", "y", "z"] as const;
const strides = [1, SCENE_PAGE_SIZE ** 2, SCENE_PAGE_SIZE];
const planeCells = SCENE_PAGE_SIZE ** 2;
const zeroGeometry = Object.freeze({ liveBlocks: 0, pages: 0, entityBytes: 0, visibleFaces: 0 });
function invalidMeasurements(field: string): never { throw new RangeError("Invalid project record measurements " + field); }

function measurementsInteger(value: number, minimum = 0): number {
  if (!Number.isSafeInteger(value) || Object.is(value, -0) || value < minimum) invalidMeasurements("counter");
  return value;
}

function signed(value: number): number { return measurementsInteger(value, Number.MIN_SAFE_INTEGER); }

function requireRef(ref: RecordRef | undefined, type: number) {
  if (ref?.type !== type || !ref.rawBytes) invalidMeasurements("record type or length");
  checkRecordRawLength(type, ref.rawBytes);
  hashToBytes(ref.hash);
}

function historyKey(head: ProjectHead, tip: boolean): ProjectRecordHistoryKey {
  return Object.freeze({ baseId: head.baseId, baseRoot: head.refs.base, position: tip ? head.latestVersion : head.cursor, editId: tip ? head.latestEditId : head.headEditId, path: tip ? head.refs.tip : head.refs.cursorNode });
}

function cursorKey(head: ProjectHead): ProjectRecordCursorKey {
  return Object.freeze({ ...historyKey(head, false), root: head.refs.current, measurementVersion: PROJECT_RECORD_MEASUREMENT_VERSION });
}

function pageKey(root: Root, { px, py, pz }: ScenePageCoords): ProjectRecordPageKey {
  return Object.freeze({ root, coords: Object.freeze({ px, py, pz }) });
}

function sameHistoryKey(a: ProjectRecordHistoryKey, b: ProjectRecordHistoryKey) {
  return a.baseId === b.baseId && sameRecordRef(a.baseRoot, b.baseRoot) && a.position === b.position &&
    a.editId === b.editId && equalRef(a.path, b.path);
}

function sameCursorKey(a: ProjectRecordCursorKey, b: ProjectRecordCursorKey) {
  return sameHistoryKey(a, b) && sameRecordRef(a.root, b.root) && a.measurementVersion === b.measurementVersion;
}

function samePageKey(a: ProjectRecordPageKey, b: ProjectRecordPageKey) {
  return sameRecordRef(a.root, b.root) && a.coords.px === b.coords.px &&
    a.coords.py === b.coords.py && a.coords.pz === b.coords.pz;
}

function pageInside({ px, py, pz }: ScenePageCoords, { width, height, length }: Size) {
  return px >= 0 && py >= 0 && pz >= 0 && px <= Math.floor((width - 1) / SCENE_PAGE_SIZE) &&
    py <= Math.floor((height - 1) / SCENE_PAGE_SIZE) && pz <= Math.floor((length - 1) / SCENE_PAGE_SIZE);
}

function checkedGeometry({ liveBlocks, pages, visibleFaces, entityBytes }: CursorMeasurements, size: Size): CursorMeasurements {
  for (const value of [liveBlocks, pages, visibleFaces, entityBytes]) measurementsInteger(value);
  const extents = [size.width, size.height, size.length].map(BigInt);
  const capacity = extents.reduce((total, axis) => total * axis, 1n);
  const pageCapacity = extents.reduce((total, axis) => total * ((axis + BigInt(SCENE_PAGE_SIZE - 1)) / BigInt(SCENE_PAGE_SIZE)), 1n);
  if (liveBlocks < pages || Math.ceil(liveBlocks / SCENE_PAGE_VOLUME) > pages || BigInt(liveBlocks) > capacity ||
      BigInt(pages) > pageCapacity || (pages === 0 && (visibleFaces !== 0 || entityBytes !== 0))) invalidMeasurements("geometry counters");
  return Object.freeze({ liveBlocks, pages, visibleFaces, entityBytes });
}

function checkedHistory(value: number, key: ProjectRecordHistoryKey) {
  if (key.position === 0 && value !== 0) invalidMeasurements("base history charge");
  return measurementsInteger(value, key.position);
}

async function observe<T>(signal: AbortSignal | undefined, read: () => Awaitable<T>): Promise<T> {
  signal?.throwIfAborted();
  const result = await read();
  signal?.throwIfAborted();
  return result;
}

export async function decodePage(ref: Page, read: RecordReader, options?: PageResidentOptions) {
  let entityBytes = 0, rawBytes = 0;
  const page = await createPageReader(async child => {
    const raw = await read(child);
    rawBytes += raw.byteLength;
    if (child.type === 5) entityBytes = measurementsInteger(entityBytes + raw.byteLength);
    return raw;
  }, undefined, options).readPage(ref);
  return { page, entityBytes, rawBytes };
}

function neighborCoords(coords: ScenePageCoords, direction: number) {
  const { axis, sign } = VOXEL_DIRECTIONS[direction];
  return scenePageNeighbor(coords, measurementsAxes[axis], sign);
}

function planeIndex(direction: number, offset: number): number {
  const { axis, sign } = VOXEL_DIRECTIONS[direction];
  const edge = sign > 0 ? SCENE_PAGE_SIZE - 1 : 0;
  switch (axis) {
    case 0: return offset * SCENE_PAGE_SIZE + edge;
    case 1: return edge * planeCells + offset;
    case 2: return Math.floor(offset / SCENE_PAGE_SIZE) * planeCells + edge * SCENE_PAGE_SIZE + offset % SCENE_PAGE_SIZE;
  }
}

export function readPlane(page: DecodedPage | null, direction: number): Plane | null {
  if (!page) return null;
  const states = Array.from({ length: planeCells }, (_, offset) => page.palette[page.stateIdAt(planeIndex(direction, offset)) - 1] ?? null);
  return states.some(state => state !== null) ? Object.freeze(states) : null;
}

function checkPlane(plane: Plane | null) {
  if (plane !== null && (!Array.isArray(plane) || plane.length !== planeCells ||
      Array.from(plane).some(state => state !== null && (typeof state !== "string" || !state.length)))) invalidMeasurements("halo plane");
}

function snapshotBoundary(page: DecodedPage) {
  const palette: string[] = [];
  const ids = new Map<number, number>();
  function pack(direction: number) {
    const plane = new Uint16Array(planeCells);
    let hasCells = false;
    for (let offset = 0; offset < planeCells; offset++) {
      const id = page.stateIdAt(planeIndex(direction, offset));
      if (id === 0) continue;
      let compact = ids.get(id);
      if (compact === undefined) {
        compact = palette.push(page.palette[id - 1]);
        ids.set(id, compact);
      }
      plane[offset] = compact;
      hasCells = true;
    }
    return hasCells ? plane : null;
  }
  const planes = Object.freeze([pack(0), pack(2), pack(4)] as const);
  return { palette: Object.freeze(palette), positive: planes };
}

function previousPlane(row: ProjectRecordSnapshotPage, key: ProjectRecordPageKey, direction: number): Plane | null {
  if (!row || !samePageKey(row.key, key) || row.positive.length !== positive.length ||
      !Array.isArray(row.palette) || row.palette.length > positive.length * planeCells) invalidMeasurements("snapshot frontier identity");
  requireRef(row.page, 3);
  const plane = row.positive[VOXEL_DIRECTIONS[direction].axis];
  if (plane === null) return null;
  if (!(plane instanceof Uint16Array) || plane.length !== planeCells) invalidMeasurements("snapshot frontier plane");
  return Array.from(plane, id => {
    if (id === 0) return null;
    const state = row.palette[id - 1];
    if (typeof state !== "string" || !state.length) invalidMeasurements("snapshot frontier palette");
    return state;
  });
}

type Face = Readonly<{ part: VoxelShape["boxes"][number]; face: number; direction: number | undefined }>;
type FaceShape = Readonly<{ shape: VoxelShape; faces: readonly Face[] }>;

function faceShape(state: string): FaceShape {
  const shape = measurementVoxelShapeV1(state);
  const faces: Face[] = [];
  for (const part of shape.boxes) {
    for (const face of sides) {
      if (isVoxelFaceVisible(shape, part, face)) faces.push({ part, face, direction: voxelFaceNeighborDirection(part, face) });
    }
  }
  return { shape, faces };
}

function shapeCache() {
  const shapes = new Map<string, FaceShape>();
  return (state: string | null) => {
    if (state === null || isVoxelAir(state)) return undefined;
    let resolved = shapes.get(state);
    if (!resolved) {
      resolved = faceShape(state);
      shapes.set(state, resolved);
    }
    return resolved;
  };
}

function isolatedPageFaces(page: DecodedPage, signal?: AbortSignal) {
  const resolve = shapeCache();
  const palette = page.palette.map(resolve);
  let faces = 0;
  for (let index = 0; index < SCENE_PAGE_VOLUME; index++) {
    if (index % planeCells === 0) signal?.throwIfAborted();
    const voxel = palette[page.stateIdAt(index) - 1];
    if (!voxel) continue;
    for (const { part, face, direction } of voxel.faces) {
      if (direction === undefined) {
        faces++;
        continue;
      }
      const { axis, sign } = VOXEL_DIRECTIONS[direction];
      const stride = strides[axis];
      const coordinate = Math.floor(index / stride) % SCENE_PAGE_SIZE + sign;
      const neighbor = coordinate >= 0 && coordinate < SCENE_PAGE_SIZE ?
        palette[page.stateIdAt(index + sign * stride) - 1]?.shape : undefined;
      if (!neighbor || isVoxelFaceVisible(voxel.shape, part, face, neighbor)) faces++;
    }
  }
  return faces;
}

function hiddenFrom(owner: FaceShape, neighbor: FaceShape, direction: number) {
  return owner.faces.reduce((hidden, { part, face, direction: cull }) =>
    hidden + Number(cull === direction && !isVoxelFaceVisible(owner.shape, part, face, neighbor.shape)), 0);
}

function seamHidden(owner: Plane | null, neighbor: Plane | null, direction: number, both: boolean, signal?: AbortSignal) {
  if (!owner || !neighbor) return 0;
  const resolve = shapeCache();
  let faces = 0;
  for (let offset = 0; offset < planeCells; offset++) {
    if (offset % 16 === 0) signal?.throwIfAborted();
    const a = resolve(owner[offset]), b = resolve(neighbor[offset]);
    if (a && b) faces += hiddenFrom(a, b, direction) + (both ? hiddenFrom(b, a, direction ^ 1) : 0);
  }
  return faces;
}

/**
 * Counts the default unmerged faces owned by a decoded page with a six-plane halo.
 * Halo slots are +X, -X, +Y, -Y, +Z, -Z. Camera, section filters and custom resource packs are independent.
 */
export function countProjectRecordPageFaces(page: DecodedPage, halo: readonly (Plane | null)[] = sides.map(() => null),
  signal?: AbortSignal): number {
  signal?.throwIfAborted();
  if (halo.length !== sides.length) invalidMeasurements("halo slots");
  let faces = isolatedPageFaces(page, signal);
  for (const direction of sides) {
    const neighbor = halo[direction];
    checkPlane(neighbor);
    if (neighbor) faces -= seamHidden(readPlane(page, direction), neighbor, direction, false, signal);
  }
  return measurementsInteger(faces);
}

async function streamCursor(input: ProjectRecordCursorMeasurementInput): Promise<ProjectRecordCursorObservation> {
  const { head, cursorGeometry: audit, frontier, scope: { signal }, options } = input;
  const key = cursorKey(head), size = head.summary.size;
  if (!audit || !sameRecordRef(audit.root, key.root) || !sameSize(audit.size, size)) invalidMeasurements("snapshot geometry binding");
  const read = checkedReader(input.readReachable, signal, invalidMeasurements);
  let liveBlocks = 0, pages = 0, visibleFaces = 0, entityBytes = 0;
  for await (const { page: ref, ...coords } of createPageReader(read).readDirectory(key.root)) {
    signal?.throwIfAborted();
    if (!pageInside(coords, size)) invalidMeasurements("snapshot page bounds");
    // The directory has its own streaming expansion meter. Reset the decoded-page meter per row.
    const pageRef = { ...ref, type: 3 as const };
    const { page, entityBytes: bytes } = await decodePage(pageRef, read, options);
    visibleFaces = measurementsInteger(visibleFaces + isolatedPageFaces(page, signal));
    for (const direction of negative) {
      const owner = readPlane(page, direction);
      const neighbor = neighborCoords(coords, direction);
      if (!owner || !pageInside(neighbor, size)) continue;
      const lookup = pageKey(key.root, neighbor);
      const previous = await observe(signal, () => frontier.readEarlier(lookup));
      if (previous !== null) {
        visibleFaces = measurementsInteger(visibleFaces - seamHidden(owner, previousPlane(previous, lookup, direction), direction, true, signal));
      }
    }
    liveBlocks = measurementsInteger(liveBlocks + page.nonEmptyCount);
    entityBytes = measurementsInteger(entityBytes + bytes);
    pages = measurementsInteger(pages + 1);
    await observe(signal, () => frontier.write(Object.freeze({ key: pageKey(key.root, coords), page: Object.freeze(pageRef), ...snapshotBoundary(page) })));
  }
  if (liveBlocks !== audit.liveBlocks || pages !== audit.pages || entityBytes !== audit.entityBytes) invalidMeasurements("snapshot geometry counters");
  return Object.freeze({ key, geometry: checkedGeometry({ liveBlocks, pages, visibleFaces, entityBytes }, size) });
}

/** Build a cursor row under a verified import, migration or historical-path scope. */
export async function measureProjectRecordCursor(input: ProjectRecordCursorMeasurementInput): Promise<ProjectRecordCursorObservation> {
  await observe(input.scope.signal, () => input.scope.assertCurrent());
  assertProjectHead(input.head);
  const cursor = await streamCursor(input);
  await observe(input.scope.signal, () => input.scope.assertCurrent());
  return cursor;
}

async function readCursor(index: IndexedInput["index"], head: ProjectHead, signal?: AbortSignal) {
  const key = cursorKey(head);
  const row = await observe(signal, () => index.readCursor(key));
  if (!row || !sameCursorKey(row.key, key)) invalidMeasurements("cursor index identity or missing proof");
  return checkedGeometry(row.geometry, head.summary.size);
}

async function readHistory(index: IndexedInput["index"], key: ProjectRecordHistoryKey, signal?: AbortSignal) {
  if (key.position === 0) return 0;
  const row = await observe(signal, () => index.readHistory(key));
  if (!row || !sameHistoryKey(row.key, key)) invalidMeasurements("history index identity or missing proof");
  return checkedHistory(row.historyBytes, key);
}

function validatePinned(input: MeasurementBase, kind: MutationRef["kind"]): ProjectHead | null {
  const { prior, primary } = input;
  if (prior === null) {
    if (kind !== "create") invalidMeasurements("missing prior pin");
    return null;
  }
  const { head, pin } = prior;
  assertProjectHead(head);
  measurementsInteger(pin.expiresAt, 1);
  if (kind === "create" || head.id !== primary.id || pin.projectId !== head.id || !pin.pinId ||
      !pin.expected || !sameProjectExpected(head, pin.expected)) invalidMeasurements("prior pin binding");
  return head;
}

function samePlane(a: Plane | null, b: Plane | null) {
  return a === null || b === null ? a === b : a.every((state, offset) => state === b[offset]);
}

function pageLoader(read: RecordReader, options?: PageResidentOptions) {
  return async (ref: Page | null) => ref === null ? { page: null, entityBytes: 0 } : decodePage(ref, read, options);
}

type PageLoader = ReturnType<typeof pageLoader>;

async function readAdjacent(index: ProjectRecordMeasurementIndex, key: ProjectRecordPageKey, signal?: AbortSignal) {
  const row = await observe(signal, () => index.readPage(key));
  if (!row || !samePageKey(row.key, key)) invalidMeasurements("adjacency index identity or missing proof");
  if (row.page !== null) requireRef(row.page, 3);
  return row.page;
}

async function appendSeams(input: AppendInput, geometry: ProjectRecordGeometry,
  touched: ReadonlyMap<string, ProjectRecordTouchedPage>, prior: PageLoader, reachable: PageLoader,
  coords: ScenePageCoords, oldPage: DecodedPage | null, newPage: DecodedPage | null, signal?: AbortSignal) {
  let delta = 0;
  for (const direction of sides) {
    const oldEdge = readPlane(oldPage, direction), newEdge = readPlane(newPage, direction);
    if (samePlane(oldEdge, newEdge)) continue;
    const at = neighborCoords(coords, direction);
    const adjacent = touched.get(scenePageKey(at));
    const opposite = direction ^ 1;
    let oldNeighbor: Plane | null, newNeighbor: Plane | null;
    if (adjacent) {
      oldNeighbor = readPlane((await prior(adjacent.before)).page, opposite);
      newNeighbor = readPlane((await reachable(adjacent.after)).page, opposite);
      // When both sides changed, the positive side of the earlier page owns this seam.
      if (direction % 2 === 1 && !samePlane(oldNeighbor, newNeighbor)) continue;
    } else {
      if (!pageInside(at, geometry.priorSize)) continue;
      const ref = await readAdjacent(input.index, pageKey(geometry.priorRoot, at), signal);
      oldNeighbor = newNeighbor = readPlane((await prior(ref)).page, opposite);
    }
    delta += seamHidden(oldEdge, oldNeighbor, direction, true, signal) - seamHidden(newEdge, newNeighbor, direction, true, signal);
  }
  return delta;
}

async function measureAppend(input: AppendInput, before: ProjectHead, after: ProjectHead,
  options: PageResidentOptions | undefined, signal?: AbortSignal): Promise<MeasuredProjectRecords> {
  // Transition validation has already walked the S1 edge and authenticated both roots.
  // Charge only the changed pages and their seams against the pinned cursor.
  const { geometry, path, step } = input.append;
  if (!sameRecordRef(input.mutation.path, path.ref) || !sameRecordRef(input.mutation.step, step.ref) ||
      !sameRecordRef(geometry.priorRoot, before.refs.current) || !sameRecordRef(geometry.root, after.refs.current)) {
    invalidMeasurements("append descriptor binding");
  }
  const bytes = measurementsInteger(step.step.bytes, 1);
  const touched = new Map(geometry.touchedPages.map(page => [scenePageKey(page), page]));
  const old = await readCursor(input.index, before, signal);
  const prefixBytes = await readHistory(input.index, historyKey(before, false), signal);
  const prior = pageLoader(checkedReader(input.readPrior, signal, invalidMeasurements), options);
  const reachable = pageLoader(checkedReader(input.readReachable, signal, invalidMeasurements), options);
  let blocks = 0, pages = 0, entities = 0, faces = 0;
  let touchedPriorBlocks = 0, touchedPriorPages = 0, touchedPriorEntities = 0;
  for (const change of touched.values()) {
    signal?.throwIfAborted();
    const a = await prior(change.before), b = await reachable(change.after);
    blocks = signed(blocks + (b.page?.nonEmptyCount ?? 0) - (a.page?.nonEmptyCount ?? 0));
    pages = signed(pages + Number(!!b.page) - Number(!!a.page));
    entities = signed(entities + b.entityBytes - a.entityBytes);
    touchedPriorBlocks = measurementsInteger(touchedPriorBlocks + (a.page?.nonEmptyCount ?? 0));
    touchedPriorPages = measurementsInteger(touchedPriorPages + Number(!!a.page));
    touchedPriorEntities = measurementsInteger(touchedPriorEntities + a.entityBytes);
    faces = signed(faces + (b.page ? isolatedPageFaces(b.page, signal) : 0) - (a.page ? isolatedPageFaces(a.page, signal) : 0));
    faces = signed(faces + await appendSeams(input, geometry, touched, prior, reachable, change, a.page, b.page, signal));
  }
  if (blocks !== geometry.liveBlockDelta || pages !== geometry.pageDelta || entities !== geometry.entityBytesDelta ||
      step.step.removed > touchedPriorBlocks || touchedPriorBlocks > old.liveBlocks || touchedPriorPages > old.pages ||
      touchedPriorEntities > old.entityBytes) invalidMeasurements("unrealizable append deltas");
  const next = checkedGeometry({ liveBlocks: measurementsInteger(old.liveBlocks + blocks), pages: measurementsInteger(old.pages + pages),
    visibleFaces: measurementsInteger(old.visibleFaces + faces), entityBytes: measurementsInteger(old.entityBytes + entities) }, after.summary.size);
  const pageChanges = touched.size ? Object.freeze({ priorRoot: geometry.priorRoot, root: geometry.root, touchedPages: geometry.touchedPages }) : null;
  return measured(next, measurementsInteger(prefixBytes + bytes), Object.freeze({ key: cursorKey(after), geometry: next }),
    historyKey(after, true), pageChanges);
}

function measured(geometry: CursorMeasurements, historyBytes: number, cursor: ProjectRecordCursorObservation | null = null,
  key: ProjectRecordHistoryKey | null = null, pageChanges: MeasuredProjectRecords["pageChanges"] = null): MeasuredProjectRecords {
  return Object.freeze({ measurements: Object.freeze({ ...geometry, historyBytes }), cursor, history: key && Object.freeze({ key, historyBytes }), pageChanges });
}

async function measurePrimary(input: ProjectRecordMeasurementInput, before: ProjectHead | null): Promise<MeasuredProjectRecords> {
  const { mutation, primary, scope, options } = input;
  if (mutation.kind === "delete") {
    if (!before || !("kind" in primary) || primary.kind !== "tombstone" || primary.formatVersion !== 3 ||
        primary.generation !== measurementsInteger(before.generation + 1) || !sameRecordRef(primary.tombstone, mutation.tombstone)) {
      invalidMeasurements("delete descriptor");
    }
    requireRef(primary.tombstone, 10);
    return measured(zeroGeometry, 0);
  }
  assertProjectHead(primary);
  if (mutation.kind === "create" || mutation.kind === "replace") {
    if (!("snapshot" in input) || !input.snapshot || !sameRecordRef(mutation.snapshot, input.snapshot.ref)) invalidMeasurements("snapshot descriptor");
    requireRef(input.snapshot.ref, 10);
    if (primary.generation !== (before ? measurementsInteger(before.generation + 1) : 1) || before?.baseId === primary.baseId) {
      invalidMeasurements("snapshot head binding");
    }
    const tip = historyKey(primary, true);
    const bytes = checkedHistory(input.snapshot.historyBytes, tip);
    const cursor = await streamCursor({ ...input, head: primary, cursorGeometry: input.snapshot.cursorGeometry });
    return measured(cursor.geometry, bytes, cursor, tip);
  }
  if (!before) invalidMeasurements("missing live before");
  if (mutation.kind === "append") {
    if (!("append" in input) || !input.append) invalidMeasurements("missing append proof");
    return measureAppend(input, before, primary, options, scope.signal);
  }
  if (!("index" in input)) invalidMeasurements("missing measurement proof");
  const tip = historyKey(before, true);
  if (!sameHistoryKey(tip, historyKey(primary, true))) invalidMeasurements("retained tip binding");
  if (mutation.kind === "move") {
    if (mutation.cursor !== primary.cursor || !equalRef(mutation.path, primary.refs.cursorNode) ||
        mutation.blocksChanged !== !sameRecordRef(before.refs.current, primary.refs.current)) invalidMeasurements("move descriptor");
  } else {
    if (mutation.kind !== "update" && mutation.kind !== "copy" && mutation.kind !== "none") invalidMeasurements("mutation descriptor");
    if (!sameCursorKey(cursorKey(before), cursorKey(primary))) invalidMeasurements("unchanged cursor binding");
  }
  const geometry = await readCursor(input.index, primary, scope.signal);
  return measured(geometry, await readHistory(input.index, tip, scope.signal));
}

/** Preflight measurements from planner-owned evidence. Persist new index rows only under the commit CAS. */
export async function measureProjectRecords(input: ProjectRecordMeasurementInput): Promise<MeasuredProjectRecords> {
  const { scope, mutation } = input;
  await observe(scope.signal, () => scope.assertCurrent());
  const result = await measurePrimary(input, validatePinned(input, mutation.kind));
  await observe(scope.signal, () => scope.assertCurrent());
  return result;
}

type PinnedReaderStore = Pick<ProjectRecordStore, "release"> & Pick<ProjectRecordStoreExtension, "renewPin"> & {
  getRecords(refs: readonly RecordRef[], pin: string, signal?: AbortSignal): ReturnType<ProjectRecordStore["getRecords"]>;
  getWorkflowRecord(hash: Hash, pin: string, signal?: AbortSignal): ReturnType<ProjectRecordStoreExtension["getWorkflowRecord"]>;
};
type ReaderStore = PinnedReaderStore & Pick<ProjectRecordStore, "readHead" | "pin">;

export interface ProjectRecordReader {
  readonly head: ProjectHead; readonly pinId: string;
  renew(signal?: AbortSignal): Promise<void>;
  release(): Promise<void>;
  readRecord(ref: RecordRef, signal?: AbortSignal): Promise<Uint8Array>;
  /** Hash-only dereferences follow the v6 workflow lookup contract for type-10 records. */
  readRecordByHash(hash: Hash, signal?: AbortSignal): ReturnType<ProjectRecordStoreExtension["getWorkflowRecord"]>;
}

type PinnedBaseRecipeQuery = ProjectRecordBaseRecipeQuery & Readonly<{ source: { kind: "pinned"; pin: ProjectRecordLinkPin } }>;

/** Export adapters must supply the verified provenance index reader when a base recipe needs lookup. */
export type ProjectRecordBaseRecipeBackend = (query: PinnedBaseRecipeQuery, pinId: string,
  signal?: AbortSignal) => Promise<ProjectRecordBaseRecipeKey | null>;

export function bindProjectRecordBaseRecipeLookup(reader: ProjectRecordReader, lookupBaseRecipe: ProjectRecordBaseRecipeBackend) {
  const { head, pinId } = reader;
  const pin = Object.freeze({ projectId: head.id, expected: Object.freeze(projectHeadToken(head)), refsDigest: head.refsDigest, tip: head.refs.tip });
  return async (key: ProjectRecordBaseRecipeKey, signal?: AbortSignal): Promise<ProjectRecordBaseRecipeKey | null> => {
    if (head.baseId !== key.baseId || !sameRecordRef(head.refs.base, key.base) || !sameRecordRef(head.refs.baseMetadata, key.baseMetadata) ||
        !/^program-[0-9a-f]{64}$/u.test(key.marker) || key.recipe.type !== 10) throw new TypeError("Invalid pinned base recipe key");
    const fixedKey = Object.freeze({ ...key, base: head.refs.base, baseMetadata: head.refs.baseMetadata, recipe: Object.freeze({ ...key.recipe }) });
    await reader.readRecord(fixedKey.recipe, signal);
    const found = await lookupBaseRecipe(Object.freeze({ source: Object.freeze({ kind: "pinned", pin }), key: fixedKey }), pinId, signal);
    signal?.throwIfAborted();
    if (found === null) return null;
    if (found.baseId !== fixedKey.baseId || found.marker !== fixedKey.marker || !sameRecordRef(found.base, fixedKey.base) ||
        !sameRecordRef(found.baseMetadata, fixedKey.baseMetadata) || !sameRecordRef(found.recipe, fixedKey.recipe)) {
      throw new TypeError("Invalid pinned base recipe lookup result");
    }
    return fixedKey;
  };
}

function checkedPayload(ref: RecordRef, raw: unknown) {
  if (!(raw instanceof Uint8Array) || raw.byteLength !== ref.rawBytes) throw new TypeError("Invalid pinned record length");
  const bytes = Uint8Array.from(raw);
  if (!sameRecordRef(ref, recordRef(ref.type, bytes))) throw new TypeError("Invalid pinned record hash");
  return bytes;
}

function frozenHead(head: ProjectHead) {
  Object.freeze(head.summary.size);
  Object.freeze(head.summary.origin);
  Object.freeze(head.summary);
  for (const ref of Object.values(head.refs)) Object.freeze(ref);
  Object.freeze(head.refs);
  Object.freeze(head.checkpoint);
  return Object.freeze(head);
}

/** Bind the complete authoritative head before acquiring the store's generation-scoped pin. */
export async function openProjectRecordReader(store: ReaderStore, requestedHead: ProjectHead,
  signal?: AbortSignal): Promise<ProjectRecordReader> {
  signal?.throwIfAborted();
  assertProjectHead(requestedHead);
  const head = frozenHead(structuredClone(requestedHead));
  const current = await store.readHead(head.id);
  signal?.throwIfAborted();
  if (current === null) throw new RangeError("Project head is unavailable for pinning");
  assertProjectHead(current);
  if (compareBytes(canonicalJsonBytes(current), canonicalJsonBytes(head)) !== 0) {
    throw new RangeError("Project head changed before pinning");
  }
  const pinId = await store.pin(projectHeadToken(head), head.id);
  if (signal?.aborted) {
    await store.release(pinId);
    signal.throwIfAborted();
  }
  return bindPinnedProjectRecordReader(store, head, pinId);
}

/** The caller has already authenticated this pin against the complete head. */
export function bindPinnedProjectRecordReader(store: PinnedReaderStore, authenticatedHead: ProjectHead,
  pinId: string): ProjectRecordReader {
  const head = frozenHead(structuredClone(authenticatedHead));
  let closed = false;
  let releasing: Promise<void> | undefined;
  const check = (stop?: AbortSignal) => {
    stop?.throwIfAborted();
    if (closed) throw new RangeError("Project record reader was released");
  };
  return Object.freeze({
    head, pinId,
    async renew(stop?: AbortSignal) {
      check(stop);
      await store.renewPin(pinId);
      check(stop);
    },
    release() {
      closed = true;
      return releasing ??= store.release(pinId).catch(error => {
        releasing = undefined;
        throw error;
      });
    },
    async readRecord(ref: RecordRef, stop?: AbortSignal) {
      check(stop);
      const address = Object.freeze({ type: ref.type, rawBytes: ref.rawBytes, hash: ref.hash });
      checkRecordRawLength(address.type, address.rawBytes);
      hashToBytes(address.hash);
      const reply = await store.getRecords([address], pinId, stop);
      check(stop);
      if (reply.length !== 1) throw new TypeError("Invalid pinned record response count");
      return checkedPayload(address, reply[0]);
    },
    async readRecordByHash(hash: Hash, stop?: AbortSignal) {
      check(stop);
      hashToBytes(hash);
      const { header, raw } = await store.getWorkflowRecord(hash, pinId, stop);
      check(stop);
      if (header.type !== 10 || header.hash !== hash) throw new TypeError("Invalid pinned workflow record address");
      const address = Object.freeze({ type: header.type, hash, rawBytes: header.rawBytes });
      checkRecordRawLength(address.type, address.rawBytes);
      return Object.freeze({ header: address, raw: checkedPayload(address, raw) });
    },
  });
}

const historicalSize = Object.freeze({ width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER, length: Number.MAX_SAFE_INTEGER });
function invalidReaderHistory(field: string): never { throw new RangeError("Invalid pinned project history " + field); }

function sceneHead({ cursor, latestVersion, revision, blockRevision }: ProjectHead): SceneHead {
  return Object.freeze({ cursor, latestVersion, revision, blockRevision });
}

function sceneToken(head: ProjectHead, cursor: number): SceneQueryRevision {
  return { ...historyToken(head.lineage, { ...sceneHead(head), cursor }), confirmedGeneration: head.generation };
}

/** Check the immutable retained branch through indexed path reads, without decoding any steps. */
export async function openProjectRecordHistory(reader: ProjectRecordReader, signal?: AbortSignal) {
  const { head } = reader;
  const { refs, summary } = head;
  const read = (ref: RecordRef) => reader.readRecord(ref, signal);
  const baseMetadata = await readProjectBaseMetadata(read, refs.baseMetadata, summary.size);
  // These raw path nodes are operation-local. Only the index seeks and one checkpoint window use this cache.
  const nodes = new Map<Hash, { ref: RecordRef; raw: Uint8Array }>();
  const readNode = async (ref: RecordRef) => {
    signal?.throwIfAborted();
    const cached = nodes.get(ref.hash);
    if (cached) {
      if (!sameRecordRef(ref, cached.ref)) invalidReaderHistory("path record address");
      return cached.raw;
    }
    const raw = await read(ref);
    nodes.set(ref.hash, { ref, raw });
    return raw;
  };
  const path = <T>(operation: ProjectPathOperation<T>) => readProjectPath(operation, readNode, signal);
  const tip = refs.tip && decodeProjectPathNode(refs.tip, await readNode(refs.tip));
  const checkpointPosition = tip?.node.checkpointPosition ?? 0;
  const branch: ProjectPathBranch = freezeHistoryValue({
    base: { baseId: head.baseId, root: refs.base, title: baseMetadata.title, checkpoint: checkpointPosition ? null : head.checkpoint },
    cursor: { position: head.cursor, editId: head.headEditId, path: refs.cursorNode },
    latest: { position: head.latestVersion, editId: head.latestEditId, path: refs.tip },
  });
  const { cursor, latest } = await path(openProjectPath(branch));
  if (!sameRecordRef(cursor.root, refs.current)) invalidReaderHistory("selected directory binding");
  if (checkpointPosition) {
    const retained = (await path(moveProjectPath(branch, checkpointPosition))).to.record?.node.checkpoint;
    if (!retained || !equalRef(retained, head.checkpoint)) invalidReaderHistory("latest checkpoint binding");
  }
  return { branch, endpoints: freezeHistoryValue({ cursor, latest }), baseMetadata, path, readNode };
}

/** Use the canonical page codec with per-page protection. A local root has no file-wide expansion cap. */
export async function readProjectRecordRoot(reader: ProjectRecordReader, ref: RecordRef, cursor: number,
  size: Size, signal?: AbortSignal, maxBlocks = Infinity): Promise<ScenePageRoot> {
  const read = (address: RecordRef) => reader.readRecord(address, signal);
  const token = sceneToken(reader.head, cursor);
  let root = ScenePageRoot.fromPages([], token, signal);
  for await (const { page: address, ...coords } of createPageReader(read).readDirectory(ref)) {
    const page = await createPageReader(read).readPage(address);
    if (root.blockCount + page.nonEmptyCount > maxBlocks) throw new RangeError("Project exceeds the compatibility snapshot block budget");
    geometryCheckPageBounds(coords, page, checkedExtents(size), "scene page", signal);
    const view = ScenePage.fromSnapshot({ ...coords, nonEmptyCount: page.nonEmptyCount, palette: page.palette, stateIds: page.copyStateIds(), entities: page.copyBlockEntities() }).seal()!.view;
    root = root.withPages([{ key: scenePageKey(coords), before: null, after: view }], token, signal);
  }
  signal?.throwIfAborted();
  return root;
}

export type ProjectRecordScene = Readonly<{
  point: HistoryPoint; head: SceneHead; expected: Expected; branch: ProjectPathBranch;
  endpoints: Readonly<{ cursor: ProjectPathPoint; latest: ProjectPathPoint }>; origin: readonly [number, number, number];
}>;

/** Hydrate the selected state directly from its authenticated root and bounded metadata window. */
export async function readProjectRecordScene(reader: ProjectRecordReader, signal?: AbortSignal): Promise<ProjectRecordScene> {
  const { head } = reader;
  const { branch, endpoints, baseMetadata } = await openProjectRecordHistory(reader, signal);
  const metadata = metadataReader(reader, head.summary.size, signal);
  const selected = await metadata.replay(baseMetadata, branch);
  await metadata.verifyEffectiveRefs(selected.metadata, head.refs);
  const root = await readProjectRecordRoot(reader, endpoints.cursor.root, head.cursor, head.summary.size, signal);
  return Object.freeze({ point: Object.freeze({ id: selected.id, version: selected.version, root, metadata: selected.metadata }),
    head: sceneHead(head), expected: Object.freeze(projectHeadToken(head)), branch, endpoints, origin: baseMetadata.origin });
}

function metadataReader(reader: ProjectRecordReader, size: Size, signal?: AbortSignal) {
  return new ProjectRecordMetadataReader(size, ref => reader.readRecord(ref, signal),
    hash => reader.readRecordByHash(hash, signal), { signal });
}

type Edge = Readonly<{ current: ProjectPathRecord; previous: ProjectPathRecord | null }>;
type Window = Awaited<ReturnType<typeof indexReplayWindow>>;

async function indexReplayWindow(history: Awaited<ReturnType<typeof openProjectRecordHistory>>, replay: ProjectPathReplay) {
  const { direction, anchor, target, steps } = replay;
  const upper = direction > 0 ? target : anchor, lower = direction > 0 ? anchor : target;
  const ids = new Map([[lower.token.position, lower.token.editId ?? history.branch.base.baseId]]);
  const edges = new Map<string, Edge>();
  let record = upper.record;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[direction > 0 ? steps.length - i - 1 : i];
    if (!record || !sameRecordRef(record.node.step, step) || edges.has(record.node.nodeId) ||
        record.node.nodeId === ids.get(lower.token.position)) invalidReaderHistory("replay window identity");
    const { node } = record;
    const previous = node.previous && decodeProjectPathNode(node.previous, await history.readNode(node.previous));
    if ((previous?.node.position ?? 0) !== node.position - 1 ||
        (previous?.node.nodeId ?? history.branch.base.baseId) !== node.parentId) invalidReaderHistory("replay window parent");
    ids.set(node.position, node.nodeId);
    edges.set(node.nodeId, { current: record, previous });
    record = previous;
  }
  if (!equalRef(record?.ref ?? null, lower.token.path)) invalidReaderHistory("replay window endpoint");
  const path = [...edges.keys()];
  if (direction > 0) path.reverse();
  const plan: ColdMovePlan = Object.freeze({ kind: "cold", target: target.token.position, checkpoint: anchor.token.editId ?? history.branch.base.baseId, direction, path: Object.freeze(path) });
  return { plan, ids, edges };
}

export interface ProjectRecordReplaySource extends ReplaySource {
  readonly head: ProjectHead; readonly expected: Expected; readonly branch: ProjectPathBranch;
  readonly endpoints: ProjectRecordScene["endpoints"]; readonly move: ProjectPathMove;
  readDisplayTitle(signal?: AbortSignal): Promise<string>;
  /** Preserve insertion order by replaying metadata forward from the older checkpoint. */
  readTargetMetadata(signal?: AbortSignal): Promise<HistoryMetadata>;
}

function combinedSignal(signal: AbortSignal | undefined, stop: Stop) {
  if (!(stop instanceof AbortSignal)) return signal;
  return signal && signal !== stop ? AbortSignal.any([signal, stop]) : stop;
}

/** Prepare the synchronous S1 index for a single target. Checkpoints, pages and steps are fetched on demand. */
export async function prepareProjectRecordReplay(reader: ProjectRecordReader, target: number,
  signal?: AbortSignal): Promise<ProjectRecordReplaySource> {
  assertHistoryVersion(target, reader.head.latestVersion);
  const history = await openProjectRecordHistory(reader, signal);
  const move = freezeHistoryValue(await history.path(moveProjectPath(history.branch, target)));
  const replay = await history.path(planProjectPathReplay({ ...history.branch, cursor: move.to.token }));
  const window = await indexReplayWindow(history, replay);
  return replaySource(reader, history, move, replay, window, signal);
}

function replaySource(reader: ProjectRecordReader, history: Awaited<ReturnType<typeof openProjectRecordHistory>>,
  move: ProjectPathMove, replay: ProjectPathReplay, { plan, ids, edges }: Window, signal?: AbortSignal): ProjectRecordReplaySource {
  const { branch, endpoints, baseMetadata } = history;
  const { head } = reader;
  const { anchor, checkpoint } = replay;
  return Object.freeze({
    head, expected: Object.freeze(projectHeadToken(head)), branch, endpoints, move,
    plan(version: number) {
      if (version !== plan.target) invalidReaderHistory("replay source targets a different version");
      return plan;
    },
    versionId(version: number) { return ids.get(version); },
    async readCheckpoint(id: string, stop: Stop) {
      stop.throwIfAborted();
      if (id !== plan.checkpoint) return;
      const active = combinedSignal(signal, stop);
      const metadata = metadataReader(reader, historicalSize, active);
      const decoded = checkpoint && await metadata.readCheckpoint(checkpoint);
      if (decoded) validateProjectPathCheckpoint(branch.base, anchor, decoded);
      const base = anchor.record ? null : await metadata.readBase(baseMetadata, { ...branch.base, checkpoint: null });
      if (base && decoded) verifyProjectRecordCheckpoint(base, decoded, active);
      const state = decoded?.checkpoint.metadata ?? base?.metadata;
      if (!state) invalidReaderHistory("checkpoint metadata");
      const version = anchor.token.position;
      const root = await readProjectRecordRoot(reader, anchor.root, version, historicalSize, active);
      if (decoded && (decoded.checkpoint.pageCount !== root.pageCount || decoded.checkpoint.blockCount !== root.blockCount)) {
        invalidReaderHistory("checkpoint geometry counts");
      }
      stop.throwIfAborted();
      return Object.freeze({ id, version, root, metadata: state });
    },
    async readStep(id: string, stop: Stop) {
      stop.throwIfAborted();
      const edge = edges.get(id);
      if (!edge) return;
      const metadata = metadataReader(reader, historicalSize, combinedSignal(signal, stop));
      const decoded = await metadata.readStep(edge.current.node.step);
      validateProjectPathStep(branch.base, edge.previous, edge.current, decoded);
      stop.throwIfAborted();
      return decoded.step;
    },
    async readDisplayTitle(stop?: AbortSignal) {
      const active = stop ? combinedSignal(signal, stop) : signal;
      active?.throwIfAborted();
      const step = move.titleEdge && await metadataReader(reader, historicalSize, active).readStep(move.titleEdge.node.step);
      return projectPathMoveTitle(move, head.summary.title, step ?? undefined);
    },
    async readTargetMetadata(stop?: AbortSignal) {
      const active = stop ? combinedSignal(signal, stop) : signal;
      const selected = await metadataReader(reader, historicalSize, active).replay(baseMetadata, branch, move.to.token.position);
      if (selected.id !== (move.to.token.editId ?? branch.base.baseId) || selected.version !== move.to.token.position) {
        invalidReaderHistory("ordered target metadata binding");
      }
      return selected.metadata;
    },
  });
}

type StoredBlock = SceneHistorySnapshot["base"][number];
function tooLarge(): never { throw new RangeError("Project exceeds the compatibility snapshot budget"); }

function snapshotBudget(steps: number) {
  // Reserve the fixed envelope and per-edit/part batch overhead without serializing the whole snapshot.
  let remaining = maxHistoryBytes - 256 - 32 * steps;
  return <T>(value: T): T => {
    remaining -= utf8Length(JSON.stringify(value)) + 1; // Include one array separator per value.
    if (remaining < 0) tooLarge();
    return value;
  };
}

function saveEdit(snapshot: SceneHistorySnapshot, step: HistoryStep, at: number, charge: ReturnType<typeof snapshotBudget>,
  signal?: AbortSignal) {
  const blocks: StoredBlock[] = [];
  for (const { before, after } of step.blocks()) {
    blocks.push(charge(after ? encodeBlock(after) : { x: before!.x, y: before!.y, z: before!.z, state: AIR }));
  }
  snapshot.edits[at] = blocks;
  const { entry, parts, workflow } = step.metadata;
  if (entry) (snapshot.entryMeta ??= []).push(charge({ at, meta: readHistoryEntryMeta(entry) }));
  if (parts.length) {
    const changes = parts.map(({ id, after }): PartChange => charge(after ? clonePart(after) : { id, removed: true }));
    (snapshot.partEdits ??= []).push({ at, changes });
  }
  if (workflow) (snapshot.workflowEdits ??= []).push(charge({ at, state: exportWorkflowState(workflow.after) }));
}

/** Explicit, bounded conversion for callers that still require the small v1 scene DTO. */
export async function readProjectRecordCompatibilitySnapshot(reader: ProjectRecordReader,
  signal?: AbortSignal): Promise<SceneHistorySnapshot> {
  signal?.throwIfAborted();
  const { head } = reader;
  if (head.latestVersion > maxHistorySteps) tooLarge();
  const { branch, endpoints, baseMetadata } = await openProjectRecordHistory(reader, signal);
  const { size } = head.summary;
  const base = await readProjectRecordRoot(reader, branch.base.root, 0, size, signal, maxHistoryBlockRows);
  const newMetadataReader = () => new ProjectRecordMetadataReader(size, ref => reader.readRecord(ref, signal),
    hash => reader.readRecordByHash(hash, signal), { signal });
  const { metadata } = await newMetadataReader().readBase(baseMetadata, branch.base);
  const snapshot: SceneHistorySnapshot = { formatVersion: 1, cursor: head.cursor, revision: head.revision, base: [], edits: [] };
  const charge = snapshotBudget(head.latestVersion);
  for (const block of base.blockValues()) {
    snapshot.base.push(charge(encodeBlock(block)));
  }
  snapshot.base.sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z);
  if (metadata.parts.size) snapshot.baseParts = Array.from(metadata.parts.values(), part => charge(clonePart(part)));
  if (baseMetadata.workflow) snapshot.baseWorkflow = charge(exportWorkflowState(metadata.workflow));

  let rows = base.blockCount;
  const ids = new Set([head.baseId]);
  for (let record = endpoints.latest.record; record;) {
    const { node } = record;
    if (ids.has(node.nodeId)) throw new RangeError("Duplicate compatibility snapshot history identity");
    ids.add(node.nodeId);
    const previous: ProjectPathRecord | null = node.previous && decodeProjectPathNode(node.previous, await reader.readRecord(node.previous, signal));
    const decoded = await newMetadataReader().readStep(node.step);
    validateProjectPathStep(branch.base, previous, record, decoded);
    rows += decoded.step.blockCount;
    if (rows > maxHistoryBlockRows) tooLarge();
    saveEdit(snapshot, decoded.step, node.position - 1, charge, signal);
    record = previous;
  }
  snapshot.entryMeta?.reverse();
  snapshot.partEdits?.reverse();
  snapshot.workflowEdits?.reverse();
  return snapshot;
}

/** One cache per pin, stage or migration binding. A hash hit never grants membership in another scope. */
export function recordCache<T = never>(byteLimit: number, entryLimit: number, evict?: (value: T) => void) {
  type Entry = { ref: RecordRef; raw: Uint8Array; node?: T };
  const rows = new Map<string, Entry>();
  let bytes = 0;

  function get(hash: string, ref?: RecordRef | null) {
    const row = rows.get(hash);
    if (!row) return;
    if (ref && !sameRecordRef(row.ref, ref)) throw new Error("Invalid cached record address.");
    rows.delete(hash);
    rows.set(hash, row);
    return row;
  }

  function remember(ref: RecordRef, raw: Uint8Array) {
    if (raw.byteLength > byteLimit) return raw;
    const prior = get(ref.hash, ref);
    if (prior) {
      rows.delete(ref.hash);
      bytes -= prior.raw.byteLength;
    }
    while (rows.size && (bytes + raw.byteLength > byteLimit || rows.size >= entryLimit)) {
      const oldest = rows.values().next().value!;
      bytes -= oldest.raw.byteLength;
      rows.delete(oldest.ref.hash);
      if (oldest.node !== undefined) evict?.(oldest.node);
    }
    rows.set(ref.hash, { ref, raw, node: prior?.node });
    bytes += raw.byteLength;
    return raw;
  }

  async function prefetch(refs: readonly RecordRef[], load: (batch: RecordRef[]) => Promise<readonly Uint8Array[]>,
    maxBytes = MAX_V6_RECORD_BYTES, maxItems = entryLimit) {
    const pending = new Map<string, RecordRef>();
    let size = 0;
    for (const ref of refs) {
      if (get(ref.hash, ref)) continue;
      const duplicate = pending.get(ref.hash);
      if (duplicate) {
        if (!sameRecordRef(duplicate, ref)) throw new Error("Invalid prefetched record address.");
        continue;
      }
      if (pending.size >= maxItems || size + ref.rawBytes > maxBytes) break;
      pending.set(ref.hash, ref);
      size += ref.rawBytes;
    }
    if (!pending.size) return;
    const batch = [...pending.values()];
    const raws = await load(batch);
    if (raws.length !== batch.length) throw new Error("Incomplete record batch.");
    batch.forEach((ref, i) => remember(ref, raws[i]));
  }

  return { get, remember, prefetch, clear() { rows.clear(); bytes = 0; } };
}

export function matchesDraftPublicationInput(proof: ProjectRecordDraftCopySourceProof, input: Commit): boolean {
  return input.origin === "user" && input.expected === null && input.mutation.kind === "create" &&
    input.guard === null && input.creation === undefined && input.result === undefined &&
    input.sideChecks.length === 0 && input.sideRefs.length === 0 &&
    proof.projectId === input.projectId && proof.opId === input.opId && proof.expected === null &&
    proof.source.projectId !== input.projectId && proof.authority.projectId === input.projectId &&
    proof.authority.opId === input.opId && proof.authority.expected === null &&
    sameRecordRef(proof.authority.snapshot, input.mutation.snapshot);
}

export async function verifyProjectDraftPublicationPrefix(proof: ProjectRecordDraftCopySourceProof,
  session: ProjectStagedReadSession, { facts }: VerifiedProjectRecordSnapshot, signal?: AbortSignal): Promise<number> {
  const { originalPath, retainedPrefix } = proof;
  const { base, intent, cursor, latest } = facts;
  if (!matchesDraftPublicationInput(proof, session.commit) || base.baseId !== originalPath.baseId ||
      !sameRecordRef(base.root, originalPath.base) || !sameRecordRef(intent.baseMetadata, originalPath.baseMetadata)) {
    throw new Error("Save Copy inherited base binding changed.");
  }
  // Snapshot verification already checked each previous link and the jumps against those links.
  // The authenticated prefix tip commits to every earlier exact path address and node ID.
  const branch = { base, cursor: cursor.token, latest: latest.token };
  const { to: { token } } = await readProjectPath(moveProjectPath(branch, retainedPrefix.position), session.readReachable, signal);
  const { path } = retainedPrefix;
  if (token.position !== retainedPrefix.position || token.editId !== retainedPrefix.editId ||
      (path && token.path ? !sameRecordRef(path, token.path) : path !== token.path)) {
    throw new Error("Save Copy inherited path binding changed.");
  }
  return retainedPrefix.position;
}

export type CurrentProjectRecipe = Readonly<{ marker: string; position: number; recipe: PortableRecipe["recipe"] }>;
export type ProjectProgramPoint = Readonly<{ marker: string; position: number }>;
export type ProjectLiveRecipeLink = ProjectProgramPoint & Readonly<{ recipe: ProjectRecordRef<10> }>;
export type ProjectLiveRecipeTarget = Readonly<{ position: number; path: RecordRef | null }>;
export type ProjectLiveRecipeLookups = Readonly<{
  lookupCurrentRecipe(head: ProjectHead, target: ProjectLiveRecipeTarget, signal: AbortSignal): Promise<ProjectLiveRecipeLink | null>;
  lookupRetainedMarker(head: ProjectHead, marker: string, through: number, signal: AbortSignal): Promise<number | null>;
}>;

export const isProjectProgramMarker = (marker: unknown): marker is string =>
  typeof marker === "string" && /^program-[0-9a-f]{64}$/u.test(marker);

export const isProjectProgramEntryMarker = (marker: unknown): marker is string =>
  typeof marker === "string" && marker.startsWith("program-");

export function invalidLiveRecipe(field: string): never {
  throw new TypeError(`Invalid pinned project recipe ${field}`);
}

export function assertRecipePosition(position: number, through: number, minimum = 0) {
  if (!Number.isSafeInteger(position) || position < minimum || position > through) invalidLiveRecipe("position");
}

export function checkedRecipeRef(value: unknown) { return checkedRecordRef(value, 10, 1); }

export function checkLiveRecipeLink(value: unknown, through: number): ProjectLiveRecipeLink | null {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3) invalidLiveRecipe("lookup result");
  const { marker, position, recipe } = value as ProjectLiveRecipeLink;
  if (!isProjectProgramMarker(marker)) invalidLiveRecipe("marker");
  assertRecipePosition(position, through);
  return Object.freeze({ marker, position, recipe: checkedRecipeRef(recipe) });
}

async function cursorPath(reader: ProjectRecordReader, cursor: number, signal: AbortSignal) {
  const { head } = reader;
  if (cursor === head.cursor) return head.refs.cursorNode;
  if (cursor === head.latestVersion) return head.refs.tip;
  if (cursor === 0) return null;
  const history = await openProjectRecordHistory(reader, signal);
  return (await history.path(moveProjectPath(history.branch, cursor))).to.token.path;
}

export async function readPinnedCurrentRecipe(reader: ProjectRecordReader, lookups: ProjectLiveRecipeLookups,
  cursor: number, signal: AbortSignal): Promise<CurrentProjectRecipe | null> {
  const { head } = reader;
  assertRecipePosition(cursor, head.latestVersion);
  const read = (ref: RecordRef) => reader.readRecord(ref, signal);
  const path = head.refs.attachments ? await cursorPath(reader, cursor, signal) : null;
  const link = checkLiveRecipeLink(await lookups.lookupCurrentRecipe(head, { position: cursor, path }, signal), cursor);
  if (!link) return null;
  if (!head.refs.attachments) invalidLiveRecipe("lookup result without attachments");
  const item = await readV6ProjectRecipeItem(link.recipe, head.summary.size, read, { signal });
  if (item.marker !== link.marker) invalidLiveRecipe("linked item marker");
  signal.throwIfAborted();
  return freezeHistoryValue({ marker: link.marker, position: link.position, recipe: item.recipe });
}

const encoder = new TextEncoder();
const maxArrayIndex = 0xffff_ffff;
const bufferBytes = 8192;

function arrayIndex(key: string) {
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < maxArrayIndex && String(index) === key ? index : maxArrayIndex;
}

function jsonKeyOrder(left: string, right: string) {
  const order = arrayIndex(left) - arrayIndex(right);
  return order || (left === right ? 0 : left < right ? -1 : 1);
}

/** Hash the same JSON as workflowDigest without materializing expanded entity arrays or the full JSON body. */
export function workflowReceiptRowDigest(value: unknown, candidates?: ReadonlyMap<unknown, OpenCandidate>) {
  const hash = createV6Sha256();
  let buffer = "";
  const flush = () => {
    hash.update(encoder.encode(buffer));
    buffer = "";
  };
  const write = (text: string) => {
    buffer += text;
    if (buffer.length >= bufferBytes) flush();
  };

  function binaryArray(item: Uint8Array) {
    write("[");
    for (let at = 0; at < item.length; at++) write((at ? "," : "") + item[at]);
    write("]");
  }

  function array(items: Iterable<unknown>) {
    write("[");
    let separator = "";
    for (const item of items) {
      write(separator);
      visit(item ?? null);
      separator = ",";
    }
    write("]");
  }

  function visit(item: unknown) {
    const payload = candidates?.get(item);
    if (payload?.codec === "changes-v1") {
      array(payload.rows());
    } else if (payload?.codec === "ownership-v1") {
      write("[");
      let separator = "";
      for (const { head, rows } of payload.parts()) {
        write(separator + "{");
        for (const key of Object.keys(head).sort(jsonKeyOrder) as (keyof typeof head)[]) {
          write(JSON.stringify(key) + ":" + JSON.stringify(head[key]) + ",");
        }
        write('"spans":');
        array(rows());
        write("}");
        separator = ",";
      }
      write("]");
    } else if (item instanceof Uint8Array) {
      binaryArray(item);
    } else if (Array.isArray(item)) {
      write("[");
      for (let at = 0; at < item.length; at++) {
        if (at) write(",");
        visit(item[at] ?? null);
      }
      write("]");
    } else if (item && typeof item === "object") {
      const fields = item as Record<string, unknown>;
      let separator = "{";
      for (const key of Object.keys(fields).sort(jsonKeyOrder)) {
        if (fields[key] === undefined) continue;
        write(separator + JSON.stringify(key) + ":");
        separator = ",";
        visit(fields[key]);
      }
      write(separator === "{" ? "{}" : "}");
    } else {
      if (typeof item === "number" && !Number.isFinite(item)) throw new Error("Invalid workflow receipt number.");
      write(JSON.stringify(item));
    }
  }

  if (value !== undefined) visit(value);
  flush();
  return hash.digestHex();
}

export async function readSourceBytes(source: ByteSource, signal?: AbortSignal, error = "Incomplete original blueprint.") {
  signal?.throwIfAborted();
  const data = new Uint8Array(Number(source.length));
  for (let offset = 0; offset < data.length; offset += MAX_V6_IO_BYTES) {
    const count = Math.min(MAX_V6_IO_BYTES, data.length - offset);
    const bytes = await source.read(BigInt(offset), count);
    signal?.throwIfAborted();
    if (bytes.length !== count) throw new TypeError(error);
    data.set(bytes, offset);
  }
  return data;
}
