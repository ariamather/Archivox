import {
  isHash, sameJson, readSourceBytes, checkedRecordRef as record, decodePage, readPlane, localBounds, hasFields as fields,
  isCounter as integer, recordCache, equalRef, encodeProjectAttachments, resolveProjectAttachments,
  stageProjectAttachments, encodeProjectBaseMetadata, readProjectBaseMetadata, encodeProjectRecordFrame,
  verifyProjectRecordFrame, verifyProjectRecordGeometry, writeProjectRecordGeometry, ProjectRecordMetadataReader,
  verifyProjectRecordCheckpoint, appendIndexedMigrationPath, appendProjectPath, moveProjectPath, ProjectPathNodeCache,
  readProjectPath, validateProjectPathCheckpoint, assertProjectHead, projectHeadRefsDigest,
  MAX_PROJECT_RECORD_FRAME_BYTES, countProjectRecordPageFaces, type ProjectAttachmentChanges,
  type ProjectAttachmentRoles, type ProjectBaseMetadata, type ProjectEffectiveMetadataRefs, type ProjectPathAppend, type ProjectPathBase,
  type ProjectPathCheckpoint, type ProjectPathToken, type ProjectHead, type ProjectRecordRef, type ProjectRecordPageKey,
  type ProjectRecordPageObservation, type ProjectPathStep,
} from "./records.ts";
import type { ScenePart, WorkflowSceneState, SceneBlock } from "../../../../packages/core/src/index.ts";
import {
  readHistoryEntryMeta, baseHistoryMetadata, historyToken, prepareStep, type HistoryMetadata, type HistoryStep,
} from "../../../../packages/core/src/historySteps.ts";
import { isRecord, AIR, sameBlock } from "../../../../packages/core/src/sceneValues.ts";
import { validateWorkflowSceneState } from "../../../../packages/core/src/workflowScene.ts";
import { readInspection } from "../../../../packages/project-file/src/inspection.ts";
import { readReferenceAssets } from "../../../../packages/project-file/src/referenceAssets.ts";
import type { ByteSource } from "../../../../packages/project-file/src/v6Container.ts";
import {
  canonicalJsonBytes, MAX_V6_IO_BYTES, MAX_V6_SMALL_RECORD_BYTES, sha256Hex, compareBytes, createV6Sha256, hashToBytes,
  MAX_V6_RECORD_BYTES, V6_RECORD_HEADER_BYTES, recordRef, sameRecordRef, checkRecordRawLength, type Hash,
  type RecordReader, type RecordRef,
} from "../../../../packages/project-file/src/v6Records.ts";
import {
  assertProjectBase, assertProjectEdit, assertProjectHead as assertLegacyHead, equalJson, projectHeadToken,
  workflowGuardOf, projectReceiptId, type ProjectBlock, type ProjectEdit, type ProjectHead as LegacyHead,
  type ProjectHeadToken, type ProjectJson, type ProjectPayload, type ProjectRefs, type ProjectCommitReceipt,
  type ProjectCreationReceipt,
} from "../projectPersistenceProtocol.ts";
import { CHECKPOINT_HISTORY_BYTES, CHECKPOINT_HISTORY_STEPS } from "../../../../packages/core/src/historyReplay.ts";
import type { SceneHead } from "../../../../packages/core/src/sceneOverlay.ts";
import { ScenePage } from "../../../../packages/core/src/scenePage.ts";
import { ScenePageRoot } from "../../../../packages/core/src/scenePageRoot.ts";
import {
  scenePageKey, SCENE_PAGE_VOLUME, scenePageNeighbor, scenePagePosition, type ScenePageCoords,
} from "../../../../packages/core/src/renderProtocol.ts";
import {
  createPageReader, pageCellAddress, writeOrderedPageDirectory, writePage, type PageDirectoryEntry, type DecodedPage,
} from "../../../../packages/project-file/src/pageCodec.ts";
import type { PortableRecipe } from "../../../../packages/project-file/src/index.ts";
import { writeV6HistoryCheckpoint, writeV6HistoryStep } from "../../../../packages/project-file/src/v6History.ts";
import type { V6ProjectSideRef, V6ProjectVoxelAsset } from "../../../../packages/project-file/src/v6ProjectAssets.ts";
import {
  readV6SideJson, readV6SideRefs, writeV6SideJson, writeV6SideRefs, type InternSideRecord,
} from "../../../../packages/project-file/src/v6SideRecords.ts";
import { createWorkflowIndexWriter } from "../../../../packages/project-file/src/v6Workflow.ts";
import { fromBase64, getNativeBridge, toBase64, type NativeBridge } from "../nativeBridge.ts";
import { VOXEL_DIRECTIONS } from "../voxelFaces.ts";
import {
  historicalProjectSize, ProjectIdbMaintenanceLease, type ProjectIndexGeometry,
  type ProjectIndexPathEntry, type ProjectIndexPoint,
} from "./idbMaintenance.ts";
import {
  PROJECT_DATABASE_NAME, guardIndex, versionCursor, indexWorkflowRow,
} from "../projectIdb.ts";
import {
  checkedRecord, writeIndex, installPreparedHeadScope, prepareHeadScope, streamProjectRecordTrie,
  openProjectRecordsDatabase, type IndexSource, type PreparedHeadScope, checkedDraft, checkedSkill,
  checkBuiltinPin, embeddedSkills, type GuidanceDraftRow,
} from "./idb.ts";
import {
  projectRecordStores as s, advanceRecordCounters, bumpRecordCounter, counterRequest, memberRange,
  migrationProvisionalKey, recordCounters, readIndex, indexKey, prefixCatalogKey, projectIndexBranchIdentity,
  snapshotMeasurementCatalogKey, readRow, readTrieMember, streamProjectRecordMembers, recordTx,
  type RecordWork, type StoredMember, type StoredRecord, type MembershipNode, type RecordCounters,
} from "./idbPrimitives.ts";
import { isBuiltinSkillId } from "../../../../packages/core/src/skills/builtins.ts";
import { assembleGuidance, validateGuidance, type GuidanceSkill } from "../../../../packages/core/src/skills/guidance.ts";
import { isWorkflowPng, workflowViewKey, workflowViewKeys } from "../workflowSavedViews.ts";

export type ExpectedV2 = Readonly<ProjectHeadToken & Pick<LegacyHead, "latestEditId" | "cursor" | "blockRevision">>;
const loneSurrogate = /[\uD800-\uDFFF]/u;
// Matches the canonical v6 JSON container limit without serializing legacy payloads.
const MAX_LEGACY_JSON_DEPTH = 128;

export function expectedV2(value: unknown): ExpectedV2 {
  assertLegacyHead(value);
  const { latestEditId, cursor, blockRevision } = value;
  return { ...projectHeadToken(value), latestEditId, cursor, blockRevision };
}

export type LegacyRunGuard = Readonly<{ runId: string; runVersion: number; archived: boolean }>;
export type LegacyRunIndexes = Readonly<{
  primaryKey: string | null; byProjectVersion: readonly [string, number] | null;
  byReplayGuard: readonly [string, number, string, 0 | 1] | null;
  /** Used to verify an indexed row, or to recover the guard for a pre-index row. */
  row?: unknown;
}>;

function invalidlegacyProjectRead(subject: string): never { throw new TypeError("Invalid legacy project " + subject); }

function whole(value: unknown, minimum = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512 &&
    !loneSurrogate.test(value) && new TextEncoder().encode(value).length <= 512;
}

export function legacyRunGuard(projectId: string, indexes: LegacyRunIndexes): {
  guard: LegacyRunGuard | null; needsReplayGuardBackfill: boolean;
} {
  const { primaryKey, byProjectVersion: version, byReplayGuard: replay, row } = indexes;
  if (primaryKey === null) {
    if (version !== null || replay !== null || row !== undefined) invalidlegacyProjectRead("orphan workflow index");
    return { guard: null, needsReplayGuardBackfill: false };
  }
  if (primaryKey !== projectId || !Array.isArray(version) || version.length !== 2 ||
      version[0] !== projectId || !whole(version[1], 1)) invalidlegacyProjectRead("workflow version index");
  if (replay !== null && (!Array.isArray(replay) || replay.length !== 4 || replay[0] !== projectId ||
      replay[1] !== version[1] || !id(replay[2]) || (replay[3] !== 0 && replay[3] !== 1))) invalidlegacyProjectRead("workflow replay index");
  const indexed = replay === null ? null : { runId: replay[2], runVersion: replay[1], archived: replay[3] === 1 };
  if (row === undefined) {
    if (indexed === null) invalidlegacyProjectRead("workflow run has no guard");
    return { guard: indexed, needsReplayGuardBackfill: false };
  }
  if (!isRecord(row) || row.id !== projectId || !isRecord(row.run) || row.run.projectId !== projectId ||
      ("archived" in row && typeof row.archived !== "boolean")) invalidlegacyProjectRead("workflow row identity");
  const guard = workflowGuardOf(row);
  if (!guard || guard.runVersion !== version[1] || (indexed && !equalJson(guard, indexed)) ||
      (replay === null ? "archiveKey" in row : row.archiveKey !== replay[3])) invalidlegacyProjectRead("workflow guard disagrees with row");
  return { guard: { ...guard, archived: guard.archived === true }, needsReplayGuardBackfill: indexed === null };
}

export type LegacySourceStamp = Readonly<{ sourceKey: string; authority: "v2" | "other"; head: unknown; run: LegacyRunIndexes; }>;

export interface LegacyProjectSource {
  /**
   * Read authority, head and workflow indexes in one observation. sourceKey identifies the
   * fenced database/snapshot. Rows are immutable for that sourceKey and head identity, including
   * independently stored payloads. Pins, mutation fences and the cutover CAS belong to the caller.
   */
  readStamp(projectId: string, signal?: AbortSignal): Promise<LegacySourceStamp>;
  readBase(baseId: string, signal?: AbortSignal): Promise<unknown>;
  readEdit(nodeId: string, signal?: AbortSignal): Promise<unknown>;
  readPayload(payloadId: string, signal?: AbortSignal): Promise<unknown>;
}

export class StaleLegacyProjectSource extends Error {
  readonly code = "STALE_V2_SOURCE";
  readonly projectId: string;
  constructor(projectId: string) {
    super("Legacy project source changed: " + projectId);
    this.name = "StaleLegacyProjectSource";
    this.projectId = projectId;
  }
}

export type LegacyPathLink = Readonly<{ position: number; nodeId: string; parent: string | null; childHash: string | null; }>;

/** Keep only the fields consumed by the reverse walk. Full row validation belongs to replay. */
export function legacyReverseEdit(row: unknown) {
  if (!isRecord(row) || !id(row.nodeId) || !id(row.baseId) || !whole(row.position, 1) ||
      (row.parent !== null && !id(row.parent))) invalidlegacyProjectRead("edit parent chain");
  const { nodeId, parent, baseId, position, meta } = row;
  return { nodeId, parent, baseId, position, ...(meta !== undefined && { meta: readHistoryEntryMeta(meta) }) };
}

/** Persist only links. put must be idempotent for equal links and reject conflicting writes. */
export interface LegacyPathScratch {
  put(binding: string, link: LegacyPathLink, signal?: AbortSignal): Promise<void>;
  get(binding: string, position: number, signal?: AbortSignal): Promise<LegacyPathLink | undefined>;
}

export type LegacyReverseCheckpoint = Readonly<{
  version: 1; binding: string; tip: number; position: number; nodeId: string; anchor: string;
}>;

export type LegacyReplayCheckpoint = Readonly<{
  version: 1; binding: string; tip: number; consumed: number; parent: string | null; previous: string | null; anchor: string | null;
}>;

export type LegacyAttachmentCheckpoint = Readonly<{ version: 1; binding: string; ref: number; asset: number | null; }>;

export interface LegacyItems<T> { readonly length: number; read(offset: number, count: number): readonly T[]; }

export type LegacyBlock = Readonly<Omit<ProjectBlock, "entity"> & { entity?: ByteSource }>;
type Ownership = WorkflowSceneState["ownership"][number];
type LegacyWorkflow = Readonly<{
  metadata: Omit<WorkflowSceneState, "ownership">;
  ownership: LegacyItems<Readonly<Omit<Ownership, "spans"> & { spans: LegacyItems<Ownership["spans"][number]> }>>;
}>;
export type LegacyReadOnlyReason = Readonly<{
  code: "BLOCK_ENTITY_TOO_LARGE"; bytes: number; limit: number; rowId: string; version?: number; x: number; y: number; z: number;
}>;
export type LegacyBaseRead = Readonly<{
  baseId: string; blocks: LegacyItems<LegacyBlock>; parts: LegacyItems<ScenePart>; workflow: LegacyWorkflow; readOnly: LegacyReadOnlyReason | null;
}>;
export type LegacyEditRead = Readonly<Pick<ProjectEdit, "nodeId" | "parent" | "baseId" | "position" | "meta"> & {
  blocks: LegacyItems<LegacyBlock>; partChanges: LegacyItems<ProjectEdit["partChanges"][number]>; workflow?: LegacyWorkflow; readOnly: LegacyReadOnlyReason | null;
}>;

const attachmentKinds = [
  ["sourceId", "source"], ["assetsId", "assets"], ["programStateId", "programState"], ["inspectionId", "inspection"], ["referenceAssetsId", "referenceAssets"],
] as const satisfies readonly [keyof ProjectRefs, ProjectPayload["kind"]][];
export const LEGACY_MAX_CHUNK_ITEMS = 256;
const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const base64Pattern = /[^A-Za-z0-9+/]/u;
const hashPattern = /^[0-9a-f]{64}$/u;

/** The publishing transaction can use the same comparison over its own fence, head and index reads. */
export function legacySourceIdentity(projectId: string, { authority, sourceKey, head, run }: LegacySourceStamp) {
  if (authority !== "v2" || head == null) throw new StaleLegacyProjectSource(projectId);
  assertLegacyHead(head);
  if (head.id !== projectId || !id(sourceKey)) invalidlegacyProjectRead("source identity");
  const { guard, needsReplayGuardBackfill } = legacyRunGuard(projectId, run);
  const binding = migrationDigest("VSLEGACY-V2-SOURCE-1", { sourceKey, head, guard });
  return { head, guard, binding, needsReplayGuardBackfill };
}

function range(size: number, offset: number, length: number, limit: number) {
  if (!whole(offset) || !whole(length) || length > limit || offset > size || length > size - offset) {
    throw new RangeError("Invalid legacy project chunk range");
  }
}

function legacyProjectReadItems<T, U>(values: readonly T[], convert: (value: T) => U): LegacyItems<U> {
  return { length: values.length, read(offset, count) {
    range(values.length, offset, count, LEGACY_MAX_CHUNK_ITEMS);
    return values.slice(offset, offset + count).map(convert);
  } };
}

const unchanged = <T>(value: T) => value;

function byteView(size: number, chunk: (offset: number, length: number) => Uint8Array): ByteSource {
  const length = BigInt(size);
  return { length, async read(offset, count) {
    if (typeof offset !== "bigint" || offset < 0n || offset > length) throw new RangeError("Invalid legacy project byte offset");
    range(size, Number(offset), count, MAX_V6_IO_BYTES);
    return chunk(Number(offset), count);
  } };
}

function rawBytes(values: readonly number[]): ByteSource {
  return byteView(values.length, (offset, length) => Uint8Array.from(values.slice(offset, offset + length)));
}

function base64Bytes(value: unknown): ByteSource {
  if (typeof value !== "string" || value.length % 4 !== 0) invalidlegacyProjectRead("base64 source");
  const padding = value.endsWith("==") ? 2 : Number(value.endsWith("="));
  const end = value.length - padding;
  if (padding && (base64Alphabet.indexOf(value[end - 1]) & (padding === 2 ? 15 : 3))) invalidlegacyProjectRead("base64 padding");
  for (let at = 0; at < end; at += MAX_V6_IO_BYTES) {
    if (base64Pattern.test(value.slice(at, Math.min(at + MAX_V6_IO_BYTES, end)))) invalidlegacyProjectRead("base64 source");
  }
  return byteView(value.length / 4 * 3 - padding, (offset, length) => {
    const start = Math.floor(offset / 3) * 3;
    const text = atob(value.slice(start / 3 * 4, Math.ceil((offset + length) / 3) * 4));
    const bytes = new Uint8Array(length);
    for (let i = 0; i < length; i++) bytes[i] = text.charCodeAt(offset - start + i);
    return bytes;
  });
}

function readBlock({ entity, ...block }: ProjectBlock): LegacyBlock {
  return entity === undefined ? block : { ...block, entity: rawBytes(entity) };
}

function oversized(blocks: readonly ProjectBlock[], rowId: string, version?: number) {
  let first: LegacyReadOnlyReason | null = null;
  for (const { entity, x, y, z } of blocks) {
    if (entity === undefined) continue;
    // The wire validator uses Array.every, which skips sparse slots.
    for (const byte of entity) if (!whole(byte) || byte > 255) invalidlegacyProjectRead("block entity bytes");
    if (first === null && entity.length > MAX_V6_SMALL_RECORD_BYTES) {
      first = { code: "BLOCK_ENTITY_TOO_LARGE", bytes: entity.length, limit: MAX_V6_SMALL_RECORD_BYTES, rowId, x, y, z, ...(version !== undefined && { version }) };
    }
  }
  return first;
}

function readWorkflow(workflow: WorkflowSceneState): LegacyWorkflow {
  validateWorkflowSceneState(workflow);
  const { ownership, ...metadata } = workflow;
  return { metadata, ownership: legacyProjectReadItems(ownership, ({ spans, ...part }) => ({ ...part, spans: legacyProjectReadItems(spans, unchanged) })) };
}

function readBaseRow(row: unknown, baseId: string): LegacyBaseRead {
  assertProjectBase(row);
  if (row.baseId !== baseId) invalidlegacyProjectRead("base reference");
  return { baseId, blocks: legacyProjectReadItems(row.blocks, readBlock), parts: legacyProjectReadItems(row.parts, unchanged),
    workflow: readWorkflow(row.workflow), readOnly: oversized(row.blocks, baseId) };
}

function readEditRow(row: unknown, baseId: string, link: LegacyPathLink): LegacyEditRead {
  assertProjectEdit(row);
  if (row.baseId !== baseId || row.nodeId !== link.nodeId || row.parent !== link.parent || row.position !== link.position) {
    invalidlegacyProjectRead("edit disagrees with indexed path");
  }
  const { nodeId, parent, position, blocks, partChanges, workflow, meta } = row;
  return { nodeId, parent, baseId, position, blocks: legacyProjectReadItems(blocks, readBlock), partChanges: legacyProjectReadItems(partChanges, unchanged),
    ...(meta !== undefined && { meta }), ...(workflow !== undefined && { workflow: readWorkflow(workflow) }),
    readOnly: oversized(blocks, nodeId) };
}

type AssetVersion = { version: number; blocks: ProjectBlock[]; [key: string]: unknown };
type AssetVersionRead = Readonly<{ version: number; blocks: LegacyItems<LegacyBlock>; [key: string]: unknown }>;
type AssetRead = Readonly<{ metadata: Readonly<Record<string, unknown>>; versions: LegacyItems<AssetVersionRead>; readOnly: LegacyReadOnlyReason | null }>;

function assetVersion(value: unknown, rowId: string): AssetVersion {
  if (!isRecord(value) || !whole(value.version, 1) || !whole(value.created) || !isRecord(value.size)) invalidlegacyProjectRead("asset version");
  const { width, height, length } = value.size;
  if (!whole(width, 1) || !whole(height, 1) || !whole(length, 1)) invalidlegacyProjectRead("asset size");
  const row: unknown = { baseId: rowId, blocks: value.blocks, parts: [], workflow: { guides: [], ownership: [] } };
  assertProjectBase(row);
  if (!row.blocks.length || row.blocks.some(({ x, y, z }) => x < 0 || x >= width || y < 0 || y >= height || z < 0 || z >= length)) {
    invalidlegacyProjectRead("asset bounds");
  }
  return { ...value, version: value.version, blocks: row.blocks };
}

function assetRead(rowId: string, value: unknown): AssetRead {
  if (!isRecord(value) || !id(value.id) || "projectId" in value || typeof value.title !== "string" ||
      !value.title.length || !whole(value.updated) || !Array.isArray(value.versions) || !value.versions.length) invalidlegacyProjectRead("asset");
  let readOnly: LegacyReadOnlyReason | null = null;
  const seen = new Set<number>();
  const { versions, ...metadata } = value;
  checkLegacyJson(metadata);
  for (const input of versions) {
    const { version, blocks, ...fields } = assetVersion(input, rowId);
    checkLegacyJson(fields);
    if (seen.has(version)) invalidlegacyProjectRead("duplicate asset version");
    seen.add(version);
    const reason = oversized(blocks, rowId, version);
    readOnly ??= reason;
  }
  const versionsView = legacyProjectReadItems(versions as AssetVersion[], ({ blocks, ...meta }) => ({ ...meta, blocks: legacyProjectReadItems(blocks, readBlock) }));
  return { metadata, versions: versionsView, readOnly };
}

function checkLegacyJson(value: unknown, active = new Set<object>(), depth = 1): void {
  if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return;
  if (typeof value === "string" && !loneSurrogate.test(value)) return;
  if (typeof value !== "object") invalidlegacyProjectRead("payload JSON");
  if (active.has(value)) invalidlegacyProjectRead("cyclic payload JSON");
  if (depth > MAX_LEGACY_JSON_DEPTH) invalidlegacyProjectRead(`payload JSON nesting exceeds ${MAX_LEGACY_JSON_DEPTH} levels`);
  active.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i)) invalidlegacyProjectRead("sparse payload JSON array");
      checkLegacyJson(value[i], active, depth + 1);
    }
  } else {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) invalidlegacyProjectRead("payload JSON object");
    for (const key of Object.keys(value)) {
      if (loneSurrogate.test(key)) invalidlegacyProjectRead("payload JSON key");
      checkLegacyJson((value as Record<string, unknown>)[key], active, depth + 1);
    }
  }
  active.delete(value);
}

export type LegacyAttachment = Readonly<{ id: string } & (
  | { kind: "source"; bytes: ByteSource }
  | { kind: "assets"; ids: LegacyItems<string> }
  | { kind: "asset"; asset: AssetRead }
  | { kind: "inspection"; value: Extract<ProjectPayload, { kind: "inspection" }>["value"] }
  | { kind: "referenceAssets"; items: LegacyItems<Readonly<{
      metadata: Omit<Extract<ProjectPayload, { kind: "referenceAssets" }>["value"][number], "base64">; bytes: ByteSource;
    }>> }
  | { kind: "programState"; items: LegacyItems<ProjectJson> }
)>;

function attachment(row: unknown, key: string, kind: ProjectPayload["kind"]): LegacyAttachment {
  if (!id(key) || !isRecord(row) || row.id !== key || row.kind !== kind || Object.keys(row).length !== 3 ||
      !Object.hasOwn(row, "value")) invalidlegacyProjectRead("payload reference " + key);
  const { value } = row;
  const identity = { id: key };
  switch (kind) {
    case "source": return { ...identity, kind, bytes: base64Bytes(value) };
    case "assets": {
      if (!Array.isArray(value) || new Set(value).size !== value.length) invalidlegacyProjectRead("asset manifest");
      for (const target of value) if (!id(target)) invalidlegacyProjectRead("asset link");
      return { ...identity, kind, ids: legacyProjectReadItems(value as string[], unchanged) };
    }
    case "asset": return { ...identity, kind, asset: assetRead(key, value) };
    case "inspection":
      checkLegacyJson(value);
      readInspection(value);
      return { ...identity, kind, value: value as Extract<ProjectPayload, { kind: "inspection" }>["value"] };
    case "referenceAssets": {
      checkLegacyJson(value);
      const references = readReferenceAssets(value);
      return { ...identity, kind, items: legacyProjectReadItems(references, ({ base64, ...metadata }) => ({ metadata, bytes: base64Bytes(base64) })) };
    }
    case "programState":
      if (!Array.isArray(value)) invalidlegacyProjectRead("program state");
      checkLegacyJson(value);
      return { ...identity, kind, items: legacyProjectReadItems(value as ProjectJson[], unchanged) };
  }
}

type LegacyReadOptions = {
  expected?: ExpectedV2; binding?: string; signal?: AbortSignal;
  /** The isolated converter fences the whole path batch on entry and atomically checks it on commit. */
  fencedPathBatch?: boolean;
};
type ReverseResult =
  | { status: "walking"; checkpoint: LegacyReverseCheckpoint }
  | { status: "indexed"; checkpoint: LegacyReplayCheckpoint };

/**
 * Checkpoints are local scheduler state. Commit each checkpoint together with the staged work
 * it acknowledges. Scratch may be one or more links ahead after interruption. Row views are
 * borrowed in-process data. Consume each row before advancing, or reopen using binding and
 * resume at the last committed chunk offset. Retain any readOnly reason from base, edit or asset
 * rows in scheduler state so that the entire source stays read-only.
 */
export async function openLegacyProjectRead(source: LegacyProjectSource, scratch: LegacyPathScratch, projectId: string,
  { expected, binding: expectedBinding, signal, fencedPathBatch }: LegacyReadOptions = {}) {
  if (!id(projectId)) invalidlegacyProjectRead("project ID");

  async function observe(signal?: AbortSignal) {
    const stamp = await source.readStamp(projectId, signal);
    signal?.throwIfAborted();
    return legacySourceIdentity(projectId, stamp);
  }

  const opened = await observe(signal);
  const head = structuredClone(opened.head);
  const selected = expectedV2(head);
  const binding = opened.binding;
  if ((expected !== undefined && !equalJson(expected, selected)) || (expectedBinding !== undefined && binding !== expectedBinding)) {
    throw new StaleLegacyProjectSource(projectId);
  }
  const { latestEditId, cursor, baseId } = selected;

  async function assertCurrent(signal?: AbortSignal, requireReplayGuard = false): Promise<void> {
    const current = await observe(signal);
    if (current.binding !== binding) throw new StaleLegacyProjectSource(projectId);
    if (requireReplayGuard && current.needsReplayGuardBackfill) invalidlegacyProjectRead("workflow run has no replay guard");
  }

  async function checked<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    try {
      return await operation();
    } finally {
      await assertCurrent(signal);
    }
  }

  function checkCheckpoint(checkpoint: { version: 1; binding: string }) {
    if (checkpoint.version !== 1 || !hashPattern.test(checkpoint.binding)) invalidlegacyProjectRead("checkpoint");
    if (checkpoint.binding !== binding) throw new StaleLegacyProjectSource(projectId);
  }

  function checkTip(tip: number) {
    if (!whole(tip) || (tip === 0) !== (latestEditId === null) || tip < cursor ||
        selected.revision < tip + Number(cursor < tip)) invalidlegacyProjectRead("cursor on edit path");
  }

  function linkHash(link: LegacyPathLink) {
    return migrationDigest("VSLEGACY-V2-LINK-1", [binding, link.position, link.nodeId, link.parent, link.childHash]);
  }

  async function anchoredLink(tip: number, position: number, anchor: string, signal?: AbortSignal) {
    const link = await scratch.get(binding, position, signal);
    signal?.throwIfAborted();
    if (!link || link.position !== position || linkHash(link) !== anchor ||
        (position === tip && (link.childHash !== null || link.nodeId !== latestEditId)) ||
        (position !== tip && (link.childHash === null || !hashPattern.test(link.childHash)))) invalidlegacyProjectRead("indexed history link");
    return link;
  }

  async function indexStep(checkpoint?: LegacyReverseCheckpoint, signal?: AbortSignal): Promise<ReverseResult> {
    return checkedPath(async () => {
      if (checkpoint !== undefined) {
        checkCheckpoint(checkpoint);
        checkTip(checkpoint.tip);
        if (!whole(checkpoint.position, 1) || checkpoint.position >= checkpoint.tip || !id(checkpoint.nodeId) ||
            !hashPattern.test(checkpoint.anchor)) invalidlegacyProjectRead("reverse checkpoint");
        const prior = await anchoredLink(checkpoint.tip, checkpoint.position + 1, checkpoint.anchor, signal);
        if (prior.parent !== checkpoint.nodeId) invalidlegacyProjectRead("reverse checkpoint parent");
      }
      const nodeId = checkpoint?.nodeId ?? latestEditId;
      if (nodeId === null) {
        return { status: "indexed", checkpoint: { version: 1, binding, tip: 0, consumed: 0, parent: null, previous: null, anchor: null } };
      }
      const row = await source.readEdit(nodeId, signal);
      signal?.throwIfAborted();
      if (!isRecord(row) || row.baseId !== baseId || row.nodeId !== nodeId || !whole(row.position, 1) ||
          (row.parent !== null && (!id(row.parent) || row.parent === nodeId)) ||
          (row.parent === null) !== (row.position === 1) ||
          (checkpoint && row.position !== checkpoint.position)) invalidlegacyProjectRead("edit parent chain");
      const { parent, position } = row;
      const tip = checkpoint?.tip ?? position;
      checkTip(tip);
      if ((position === cursor) !== (nodeId === selected.headEditId)) invalidlegacyProjectRead("cursor on edit path");
      const link = { position, nodeId, parent, childHash: checkpoint?.anchor ?? null };
      const anchor = linkHash(link);
      await scratch.put(binding, link, signal);
      if (parent !== null) {
        return { status: "walking", checkpoint: { version: 1, binding, tip, position: position - 1, nodeId: parent, anchor } };
      }
      return { status: "indexed", checkpoint: { version: 1, binding, tip, consumed: 0, parent: null, previous: null, anchor } };
    }, signal);
  }

  async function readEdit(checkpoint: LegacyReplayCheckpoint, signal?: AbortSignal): Promise<{
    edit: LegacyEditRead; checkpoint: LegacyReplayCheckpoint;
  } | null> {
    return checkedPath(async () => {
      checkCheckpoint(checkpoint);
      const { tip, consumed, parent, previous, anchor } = checkpoint;
      checkTip(tip);
      if (!whole(consumed) || consumed > tip || (consumed === 0 ? parent !== null : !id(parent)) ||
          (consumed === 0 ? previous !== null : previous === null || !hashPattern.test(previous)) ||
          (consumed === tip ? anchor !== null || parent !== latestEditId : anchor === null || !hashPattern.test(anchor))) {
        invalidlegacyProjectRead("ascending checkpoint");
      }
      if (previous !== null) {
        const prior = await anchoredLink(tip, consumed, previous, signal);
        if (prior.nodeId !== parent || prior.childHash !== anchor) invalidlegacyProjectRead("ascending checkpoint link");
      }
      if (anchor === null) return null;
      const link = await anchoredLink(tip, consumed + 1, anchor, signal);
      if (link.parent !== parent) invalidlegacyProjectRead("ascending checkpoint parent");
      const row = await source.readEdit(link.nodeId, signal);
      signal?.throwIfAborted();
      const edit = readEditRow(row, baseId, link);
      return { edit, checkpoint: { version: 1, binding, tip, consumed: edit.position, parent: edit.nodeId, previous: anchor, anchor: link.childHash } };
    }, signal);
  }

  async function checkedPath<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (fencedPathBatch) return operation();
    await assertCurrent(signal);
    return checked(operation, signal);
  }

  async function payload(key: string, kind: ProjectPayload["kind"], signal?: AbortSignal) {
    const row = await source.readPayload(key, signal);
    signal?.throwIfAborted();
    return attachment(row, key, kind);
  }

  // The legacy graph has one manifest. Hold its validated ID view while visiting children.
  let manifest: Extract<LegacyAttachment, { kind: "assets" }> | undefined;
  async function readAttachment(checkpoint?: LegacyAttachmentCheckpoint, signal?: AbortSignal): Promise<{
    attachment: LegacyAttachment; checkpoint: LegacyAttachmentCheckpoint;
  } | null> {
    return checked(async () => {
      if (checkpoint !== undefined) checkCheckpoint(checkpoint);
      const start = checkpoint?.ref ?? 0;
      const asset = checkpoint?.asset ?? null;
      if (!whole(start) || start > attachmentKinds.length ||
          (asset !== null && (!whole(asset) || attachmentKinds[start]?.[1] !== "assets" || !head.assetsId))) {
        invalidlegacyProjectRead("attachment checkpoint");
      }
      for (let ref = start; ref < attachmentKinds.length; ref++) {
        const [name, kind] = attachmentKinds[ref];
        const key = head[name];
        if (key == null) continue;
        const row = kind === "assets" && manifest !== undefined ? manifest : await payload(key, kind, signal);
        if (row.kind === "assets") manifest = row;
        if (row.kind === "assets" && asset !== null && ref === start) {
          if (asset >= row.ids.length) invalidlegacyProjectRead("asset checkpoint");
          const child = await payload(row.ids.read(asset, 1)[0], "asset", signal);
          return { attachment: child, checkpoint: { version: 1, binding,
            ...(asset + 1 < row.ids.length ? { ref, asset: asset + 1 } : { ref: ref + 1, asset: null }) } };
        }
        const next = row.kind === "assets" && row.ids.length ? { ref, asset: 0 } : { ref: ref + 1, asset: null };
        return { attachment: row, checkpoint: { version: 1, binding, ...next } };
      }
      return null;
    }, signal);
  }

  return {
    head: structuredClone(head), expected: expectedV2(head), binding, guard: opened.guard, assertCurrent,
    readBase: (signal?: AbortSignal) => checked(async () => {
      const row = await source.readBase(baseId, signal);
      signal?.throwIfAborted();
      return readBaseRow(row, baseId);
    }, signal),
    indexStep, readEdit, readAttachment,
    readSource: (signal?: AbortSignal) => checked(async () => {
      const row = head.sourceId === null ? null : await payload(head.sourceId, "source", signal);
      return { title: head.summary.title, sourceFormat: head.summary.sourceFormat, source: row?.kind === "source" ? row.bytes : null };
    }, signal),
  };
}

type Reader = Awaited<ReturnType<typeof openLegacyProjectRead>>;
type Size = ProjectHead["summary"]["size"];
type Directory = ProjectRecordRef<2>;
type Side = ProjectRecordRef<10>;
type RetainedCheckpoint = ProjectRecordRef<7> | null;
type MigrationCoords = Pick<PageDirectoryEntry, "px" | "py" | "pz">;
type MigrationBase = Readonly<{ root: Directory; metadata: Side; title: string }>;
type Cursor = Readonly<ProjectEffectiveMetadataRefs & { root: Directory; path: Side | null }>;
type Path = Readonly<{
  base: MigrationBase; latest: Cursor; cursor: Cursor | null; checkpoint: RetainedCheckpoint; historyDigest: Hash;
}>;

export type ProjectMigrationScope = Readonly<{ projectId: string; binding: Hash; expected: ExpectedV2 }>;
type AttachmentProgress = Readonly<{ attachment?: LegacyAttachmentCheckpoint; roles: ProjectAttachmentRoles; assetCount: number }>;
type Boundary =
  | { phase: "index"; reverse?: LegacyReverseCheckpoint; baseTitle?: string }
  | { phase: "base"; replay: LegacyReplayCheckpoint; baseTitle: string; offset: number; pages: number }
  | { phase: "replay"; replay: LegacyReplayCheckpoint; path: Path }
  | ({ phase: "attachments"; path: Path; latestVersion: number } & AttachmentProgress)
  | { phase: "verifyBase"; head: ProjectHead; historyDigest: Hash }
  | { phase: "verify"; head: ProjectHead; historyDigest: Hash; replay: LegacyReplayCheckpoint; path: Path }
  | ({ phase: "verifyAttachments"; head: ProjectHead; historyDigest: Hash; path: Path } & AttachmentProgress)
  | { phase: "ready"; head: ProjectHead; historyDigest: Hash }
  | { phase: "readOnly"; reason: LegacyReadOnlyReason };
type ReplayStart = Readonly<{ replay: LegacyReplayCheckpoint; baseTitle: string }>;
export type ProjectMigrationProgress = Readonly<{
  version: 1; scope: ProjectMigrationScope; sequence: number; start?: ReplayStart; boundary: Boundary;
}>;
export type ProjectMigrationNode = Readonly<{ position: number; id: string; ref: Side; marker: string | null; }>;
export type ProjectMigrationAsset = Readonly<{ offset: number; id: string; collection: Side; metadata: Side }>;
export type ProjectMigrationIndexWrites = Readonly<{
  basePages?: readonly PageDirectoryEntry[]; node?: ProjectMigrationNode; asset?: ProjectMigrationAsset;
  nodes?: readonly ProjectMigrationNode[];
}>;
export type ProjectMigrationSideRow = Readonly<{ store: string; id: string; digest: Hash }>;
export type ProjectMigrationProof = Readonly<{
  version: 1; scope: ProjectMigrationScope; head: ProjectHead; guard: LegacyRunGuard | null; historyDigest: Hash; sideDigest: Hash; sideCount: number; digest: Hash;
}>;

/**
 * Internal adapter bound to an authorized, isolated backend. A scope is derived from the fenced
 * source, and is never a client capability. All reads, including hash lookups, enforce membership.
 */
export interface ProjectMigrationAdapter {
  source: LegacyProjectSource; scratch: LegacyPathScratch;
  progress(scope: ProjectMigrationScope, signal?: AbortSignal): Promise<ProjectMigrationProgress | null>;
  /** Look up the historical migration receipt even if subsequent user writes advanced the v3 head. */
  receipt(projectId: string, signal?: AbortSignal): Promise<ProjectMigrationProof | null>;
  /** Write immutable codec frames provisionally for this exact when-current boundary. Retain their lease through retries. */
  stage(progress: ProjectMigrationProgress, frames: readonly Uint8Array[], signal?: AbortSignal): Promise<void>;
  /** CAS the source fence and previous sequence, attach the staged membership and apply these indexes atomically. */
  checkpoint(previous: ProjectMigrationProgress | null, next: ProjectMigrationProgress,
    writes: ProjectMigrationIndexWrites, signal?: AbortSignal): Promise<void>;
  /** Commit the final bounded batch and boundary together, with the same source fence CAS as checkpoint. */
  checkpointBatch?(previous: ProjectMigrationProgress, next: ProjectMigrationProgress, writes: ProjectMigrationIndexWrites,
    frames: readonly Uint8Array[], links: readonly LegacyPathLink[], signal?: AbortSignal): Promise<void>;
  /** The scheduler owns the project lock. Writes must still compare the exact previous durable boundary. */
  reuseAcknowledgedProgress?: boolean;
  readReverseEdits?(first: string, count: number, signal?: AbortSignal): Promise<ReadonlyMap<string, ReturnType<typeof legacyReverseEdit>>>;
  readEdits?(ids: readonly string[], signal?: AbortSignal): Promise<ReadonlyMap<string, ProjectEdit>>;
  readLinks?(scope: ProjectMigrationScope, positions: readonly number[], signal?: AbortSignal): Promise<readonly (LegacyPathLink | undefined)[]>;
  /** Scoped ordinal index. An adapter exposing it must decode every retained step and verify every jump at cutover. */
  readNodes?(scope: ProjectMigrationScope, positions: readonly number[], signal?: AbortSignal): Promise<readonly (ProjectMigrationNode | undefined)[]>;
  readRecords?(scope: ProjectMigrationScope, refs: readonly RecordRef[], signal?: AbortSignal): Promise<readonly Uint8Array[]>;
  readFrame(scope: ProjectMigrationScope, ref: RecordRef, signal?: AbortSignal): Promise<Uint8Array>;
  /** A local backend can read authenticated member bytes directly without a transport frame. */
  readRecord?(scope: ProjectMigrationScope, ref: RecordRef, signal?: AbortSignal): Promise<Uint8Array>;
  workflowRef(scope: ProjectMigrationScope, hash: Hash, signal?: AbortSignal): Promise<RecordRef>;
  basePage(scope: ProjectMigrationScope, coords: MigrationCoords, signal?: AbortSignal): Promise<RecordRef | null>;
  /** Signed numeric x/y/z order. The checkpoint's independent page count must match. */
  basePages(scope: ProjectMigrationScope, signal?: AbortSignal): AsyncIterable<PageDirectoryEntry>;
  node(scope: ProjectMigrationScope, position: number, signal?: AbortSignal): Promise<ProjectMigrationNode | null>;
  hasNode(scope: ProjectMigrationScope, id: string, signal?: AbortSignal): Promise<boolean>;
  /** Indexed hint. The converter independently follows the branch to the named version. */
  markerPosition(scope: ProjectMigrationScope, marker: string, signal?: AbortSignal): Promise<number | null>;
  /** Exactly the retained manifest order. Rows hold typed references to converted versions and legacy metadata. */
  asset(scope: ProjectMigrationScope, offset: number, signal?: AbortSignal): Promise<ProjectMigrationAsset | null>;
  /**
   * Independently read both v2 and retained/pending v3 side domains by owned indexes. Rows are
   * normalized per the S0 digest (binary becomes {$type:"Uint8Array",base64}), sorted by UTF-8
   * store, then UTF-8 primary key. Include all reachable workflow evidence, archives, receipts,
   * guards, views and their referenced blobs. Equal physical rows may back both domains.
   */
  sideRows(scope: ProjectMigrationScope, from: "legacy" | "retained", signal?: AbortSignal): AsyncIterable<ProjectMigrationSideRow>;
  /**
   * In the switching transaction independently check source, complete run row/indexes, immutable
   * membership, codec/path/source equivalence, side rows and counters. The proof is a comparison
   * target, not authority. CAS the exact verified boundary and v2 pointer, install indexes/side
   * linkage, retain v2 recovery, and return only after durable commit. A stale race must refuse.
   */
  switchAuthority(progress: ProjectMigrationProgress, proof: ProjectMigrationProof, signal?: AbortSignal): Promise<void>;
}

export type ProjectMigrationResult =
  | Readonly<{ status: "pending"; progress: ProjectMigrationProgress }>
  | Readonly<{ status: "readOnly"; progress: ProjectMigrationProgress; reason: LegacyReadOnlyReason }>
  | Readonly<{ status: "switched"; proof: ProjectMigrationProof }>;

export interface ProjectMigrationSession {
  advance(): Promise<ProjectMigrationResult>;
  readSource(): ReturnType<Reader["readSource"]>;
}

const historicalSize = { width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER, length: Number.MAX_SAFE_INTEGER };
const baseToken = { position: 0, path: null, editId: null } as const;
const baseHead: SceneHead = { cursor: 0, revision: 0, latestVersion: 0, blockRevision: 0 };
const migrationBatchSize = 32;
const geometryProofLimit = 8;
const geometryProofBytes = 32 * 1024;
function invalidMigration(field: string): never { throw new TypeError("Invalid v2 project migration " + field); }
function migrationDigest(tag: string, value: unknown): Hash { return sha256Hex(canonicalJsonBytes([tag, value])); }

function typed<T extends number>(ref: RecordRef, type: T): ProjectRecordRef<T> {
  if (ref.type !== type) invalidMigration("record type");
  return { ...ref, type };
}

function checkRef(a: RecordRef | null, b: RecordRef | null, field: string) {
  if (!equalRef(a, b)) invalidMigration(field);
}

function* migrationItems<T>(list: LegacyItems<T>) {
  for (let offset = 0; offset < list.length; offset += LEGACY_MAX_CHUNK_ITEMS) {
    yield* list.read(offset, Math.min(LEGACY_MAX_CHUNK_ITEMS, list.length - offset));
  }
}

async function decodeBlock({ entity, ...block }: LegacyBlock, signal?: AbortSignal): Promise<SceneBlock> {
  signal?.throwIfAborted();
  if (!entity) return block;
  const bytes = await readSourceBytes(entity, signal, "Invalid v2 project migration block entity length");
  return { ...block, entity: bytes };
}

function workflow(row: NonNullable<LegacyEditRead["workflow"]>): WorkflowSceneState {
  return { ...row.metadata, ownership: Array.from(migrationItems(row.ownership), part => ({ ...part, spans: [...migrationItems(part.spans)] })) };
}

function ensureInside({ x, y, z }: SceneBlock, { width, height, length }: Size) {
  if (x < 0 || y < 0 || z < 0 || x >= width || y >= height || z >= length) invalidMigration("block outside project bounds");
}

function makeStaging(adapter: ProjectMigrationAdapter, current: ProjectMigrationProgress, signal?: AbortSignal) {
  const staged = new Map<Hash, { ref: RecordRef; raw: Uint8Array }>();
  let spilled = false;
  let frames: Uint8Array[] = [];
  let rawBytes = 0;
  const flush = async () => {
    signal?.throwIfAborted();
    if (!frames.length) return;
    await adapter.stage(current, frames, signal);
    spilled = true;
    frames = [];
    rawBytes = 0;
    signal?.throwIfAborted();
  };
  const intern: InternSideRecord = async (type, raw) => {
    signal?.throwIfAborted();
    const { ref, frame } = encodeProjectRecordFrame({ type, raw, codec: 0 });
    const known = staged.get(ref.hash);
    if (known) {
      checkRef(known.ref, ref, "staged record address");
      if (compareBytes(known.raw, raw) !== 0) invalidMigration("staged record bytes");
      return ref;
    }
    if (frames.length === 64 || rawBytes + raw.length > MAX_V6_RECORD_BYTES) await flush();
    // Once a boundary spills, finish that edit and checkpoint before converting any others.
    if (adapter.checkpointBatch && current.boundary.phase === "replay" && !spilled) {
      staged.set(ref.hash, { ref, raw: frame.subarray(V6_RECORD_HEADER_BYTES) });
    }
    frames.push(frame);
    rawBytes += raw.length;
    return ref;
  };
  async function finish(next: ProjectMigrationProgress, writes: ProjectMigrationIndexWrites, links: readonly LegacyPathLink[]) {
    if (adapter.checkpointBatch) return adapter.checkpointBatch(current, next, writes, frames, links, signal);
    await flush();
    await adapter.checkpoint(current, next, writes, signal);
  }
  // Leave space for the next edit so only unusually large edits need provisional writes.
  return { intern, flush, finish, staged, canContinue: () => !spilled && frames.length < 48 && rawBytes < 3 * MAX_V6_RECORD_BYTES / 4 };
}

function historyStart(base: MigrationBase): Hash {
  return migrationDigest("VSMIGRATION-V3-HISTORY-1", [base.root, base.metadata]);
}

function historyNext(previous: Hash, path: Side): Hash { return migrationDigest("VSMIGRATION-V3-EDGE-1", [previous, path]); }

/** The row digest is independently derived from the physical side row, with S0 normalization. */
export async function projectMigrationSideDigest(rows: AsyncIterable<ProjectMigrationSideRow>, signal?: AbortSignal) {
  const sha = createV6Sha256();
  sha.update(new TextEncoder().encode("VSMIGRATION-V2-SIDES-1\n"));
  const encoder = new TextEncoder();
  let previousStore: Uint8Array | undefined, previousId: Uint8Array | undefined;
  let count = 0;
  for await (const { store, id, digest: rowDigest } of rows) {
    signal?.throwIfAborted();
    if (typeof store !== "string" || !store.length || typeof id !== "string" || !id.length) invalidMigration("side identity");
    const a = encoder.encode(store), b = encoder.encode(id);
    const order = previousStore ? compareBytes(previousStore, a) : -1;
    if (order > 0 || order === 0 && compareBytes(previousId!, b) >= 0) invalidMigration("side row order");
    hashToBytes(rowDigest);
    sha.update(canonicalJsonBytes([store, id, rowDigest]));
    sha.update(Uint8Array.of(10));
    previousStore = a;
    previousId = b;
    if (!Number.isSafeInteger(++count)) invalidMigration("side row count");
  }
  signal?.throwIfAborted();
  return { digest: sha.digestHex(), count };
}

function bodyDigest(body: Omit<ProjectMigrationProof, "digest">): Hash { return migrationDigest("VSMIGRATION-V2-TO-V3-1", body); }

/** Synchronous final CAS check over the backend's own transactional source observation. */
export function assertProjectMigrationSource(proof: ProjectMigrationProof, stamp: LegacySourceStamp): void {
  const { digest: claimed, ...body } = proof;
  const { scope, head, guard } = body;
  const live = legacySourceIdentity(scope.projectId, stamp);
  assertProjectHead(head);
  if (live.binding !== scope.binding || !sameMigrationValue(expectedV2(live.head), scope.expected)) {
    throw new StaleLegacyProjectSource(scope.projectId);
  }
  if (live.needsReplayGuardBackfill || live.guard !== null && stamp.run.row === undefined ||
      !sameMigrationValue(live.guard, guard)) invalidMigration("incomplete run and replay guard evidence");
  const { generation, baseId, cursor, headEditId, latestEditId, revision, blockRevision, summary } = live.head;
  if (head.id !== scope.projectId || head.lineage !== baseId ||
      !sameMigrationValue({ generation, baseId, cursor, headEditId, latestEditId, revision, blockRevision, summary },
        { generation: head.generation, baseId: head.baseId, cursor: head.cursor, headEditId: head.headEditId,
          latestEditId: head.latestEditId, revision: head.revision, blockRevision: head.blockRevision, summary: head.summary })) {
    invalidMigration("head source fields");
  }
  hashToBytes(body.historyDigest);
  hashToBytes(body.sideDigest);
  if (body.version !== 1 || !Number.isSafeInteger(body.sideCount) || body.sideCount < 0 ||
      bodyDigest(body) !== claimed) invalidMigration("proof digest");
}

function checkCounters(head: ProjectHead, touched: number, tipRoot: RecordRef) {
  const redo = head.cursor < head.latestVersion;
  const blockMove = redo && !sameRecordRef(tipRoot, head.refs.current);
  const onlyMove = redo && head.revision - head.latestVersion === 1;
  if (head.blockRevision < touched + Number(blockMove) ||
      head.revision - head.blockRevision < head.latestVersion - touched + Number(onlyMove && !blockMove)) {
    invalidMigration("retained revision counters");
  }
}

function snapshot(coords: MigrationCoords, page: Awaited<ReturnType<ReturnType<typeof createPageReader>["readPage"]>>) {
  return { ...coords, nonEmptyCount: page.nonEmptyCount, palette: page.palette, stateIds: page.copyStateIds(), entities: page.copyBlockEntities() };
}

async function readRoot(ref: Directory, token: ReturnType<typeof historyToken>, read: RecordReader, signal?: AbortSignal) {
  let root = ScenePageRoot.fromPages([], token);
  for await (const { px, py, pz, page } of createPageReader(read).readDirectory(ref)) {
    signal?.throwIfAborted();
    const coords = { px, py, pz };
    const view = ScenePage.fromSnapshot(snapshot(coords, await createPageReader(read).readPage(page))).seal();
    if (!view) invalidMigration("empty page in staged directory");
    root = root.withPages([{ key: scenePageKey(coords), before: null, after: view.view }], token, signal);
  }
  return root;
}

function token(position: number, id: string | null, path: Side | null): ProjectPathToken {
  return { position, editId: id, path };
}

function pathBase(baseId: string, base: MigrationBase): ProjectPathBase {
  return { baseId, root: base.root, title: base.title, checkpoint: null };
}

type TipState = Readonly<{ root: ScenePageRoot; metadata: HistoryMetadata; head: SceneHead; timelineTitle: string }>;

async function prepareLegacyStep(edit: LegacyEditRead, prior: TipState, signal?: AbortSignal) {
  const blocks: SceneBlock[] = [];
  for (const block of migrationItems(edit.blocks)) {
    const decoded = await decodeBlock(block, signal);
    ensureInside(decoded, historicalSize);
    blocks.push(decoded);
  }
  const prepared = prepareStep(prior.root, prior.head, { blocks, partChanges: [...migrationItems(edit.partChanges)], workflow: edit.workflow && workflow(edit.workflow), meta: edit.meta },
  { metadata: prior.metadata, stepId: edit.nodeId, parentId: edit.parent ?? edit.baseId });
  if (!prepared || prepared.step.version !== edit.position) invalidMigration("empty or inconsistent legacy step");
  return prepared;
}

function insideRoot(root: ScenePageRoot, size: Size) {
  if (root.bounds) {
    const { minX, minY, minZ, maxX, maxY, maxZ } = root.bounds;
    ensureInside({ x: minX, y: minY, z: minZ, state: AIR }, size);
    ensureInside({ x: maxX, y: maxY, z: maxZ, state: AIR }, size);
  }
}

function migratedHead(reader: Reader, path: Path, latestVersion: number, attachments: Side | null): ProjectHead {
  if (!path.cursor) invalidMigration("missing selected cursor");
  const { root, parts, workflow, path: cursorNode } = path.cursor;
  const refs = { current: root, base: path.base.root, tip: path.latest.path, cursorNode, parts, workflow, baseMetadata: path.base.metadata, attachments };
  const head: ProjectHead = { ...reader.expected, formatVersion: 3, id: reader.head.id, summary: reader.head.summary, latestVersion, lineage: reader.expected.baseId, root: root.hash, baseRoot: path.base.root.hash, checkpoint: path.checkpoint, refsDigest: projectHeadRefsDigest(path.checkpoint, refs), refs };
  assertProjectHead(head);
  return head;
}

function assetSource(value: unknown) {
  return value as undefined | { assetId: string; projectId?: string; projectTitle?: string; version: number; };
}

async function* portableAssets(asset: Extract<LegacyAttachment, { kind: "asset" }>["asset"], signal?: AbortSignal):
  AsyncGenerator<V6ProjectVoxelAsset> {
  const { id, title } = asset.metadata as { id: string; title: string };
  for (const version of migrationItems(asset.versions)) {
    const { width, height, length } = version.size as Size;
    const source = assetSource(version.source);
    let root = ScenePageRoot.fromPages([], historyToken(id, baseHead));
    for (let offset = 0; offset < version.blocks.length; offset += LEGACY_MAX_CHUNK_ITEMS) {
      const blocks = version.blocks.read(offset, Math.min(LEGACY_MAX_CHUNK_ITEMS, version.blocks.length - offset));
      const converted: SceneBlock[] = [];
      for (const block of blocks) converted.push(await decodeBlock(block, signal));
      root = root.withChanges(converted, root.token, signal);
    }
    if (root.blockCount !== version.blocks.length) invalidMigration("asset occupancy");
    const pages = Array.from(root.pageKeys(), key => root.page(key)!) .sort((a, b) => a.px - b.px || a.py - b.py || a.pz - b.pz);
    yield { id: `${id}@${version.version}`, title, lineageId: id, width, height, length, version: version.version,
      created: version.created as number, ...(source && {
        sourceId: source.assetId, sourceProjectId: source.projectId, sourceProjectTitle: source.projectTitle, sourceVersion: source.version,
      }), pageCount: root.pageCount, pages: (function* () {
        for (const page of pages) { signal?.throwIfAborted(); yield page.exportSnapshot(); }
      })() };
  }
}

const assetCollectionTag = "project.assets@1";
const assetMigrationCategory = "legacy-v2-asset";
const payloadMigrationCategory = "legacy-v2-payload-refs";
const programMigrationCategory = "legacy-v2-program-state";
const legacyProgramStateRef = 2; // The v2 reader's frozen attachment ordinal.
const legacyInspectionRef = 3;

function legacyPayloadRefs(head: Reader["head"]): ProjectRefs {
  const { sourceId, assetsId, programStateId, inspectionId, referenceAssetsId } = head;
  return { sourceId, assetsId, programStateId, inspectionId, ...(referenceAssetsId !== undefined && { referenceAssetsId }) };
}

function attachmentInputs(row: Exclude<LegacyAttachment, { kind: "asset" | "assets" }>, summary: ProjectHead["summary"],
  hasMarker: (marker: string) => Promise<boolean>): ProjectAttachmentChanges {
  switch (row.kind) {
    case "source": return { originals: [{ id: row.id, primary: true, format: summary.sourceFormat, bytes: row.bytes }] };
    case "inspection": return { inspection: row.value };
    case "referenceAssets": return { referenceAssets: Array.from(migrationItems(row.items), ({ metadata, bytes }) => ({ ...metadata, bytes })) };
    case "programState": return { recipes: retainedRecipes(row.items) };
  }

  async function* retainedRecipes(records: LegacyItems<ProjectJson>) {
    for (const row of migrationItems(records)) {
      if (row === null || typeof row !== "object" || Array.isArray(row) || typeof row.marker !== "string") invalidMigration("legacy program state");
      // Legacy only linked recipes with a retained marker. Its full local records also held receipts and superseded recipes.
      if (await hasMarker(row.marker)) {
        // The 2A attachment encoder validates the borrowed recipe body before writing it.
        yield { marker: row.marker, recipe: row.recipe as unknown as PortableRecipe["recipe"] };
      }
    }
  }

}

function* legacyPrograms(payloadId: string, records: LegacyItems<ProjectJson>) {
  let offset = 0;
  for (const record of migrationItems(records)) {
    yield { id: programMigrationCategory + ":" + offset++, category: programMigrationCategory, kind: "metadata" as const,
      data: { payloadId, record } };
  }
}

/**
 * One worker opens one fenced project and calls advance to a terminal status. Reopening reads
 * persisted boundaries. Keep the live S1 tip in memory to avoid reloading it between edits.
 */
export async function openProjectMigration(adapter: ProjectMigrationAdapter, projectId: string, signal?: AbortSignal):
  Promise<ProjectMigrationSession> {
  async function committed() {
    const proof = await adapter.receipt(projectId, signal);
    if (!proof) return null;
    const { digest, ...body } = proof;
    assertProjectHead(proof.head);
    if (proof.scope.projectId !== projectId || proof.head.id !== projectId || bodyDigest(body) !== digest) invalidMigration("migration receipt");
    return { status: "switched", proof } as const;
  }
  const completed = await committed();
  if (completed) return { advance: async () => completed, readSource: async () => { throw new StaleLegacyProjectSource(projectId); } };
  let observedTitle: string | undefined;
  let indexing = false;
  let reverseRows: Awaited<ReturnType<NonNullable<ProjectMigrationAdapter["readReverseEdits"]>>> | undefined;
  let forwardRows: ReadonlyMap<string, ProjectEdit> | undefined;
  const source: LegacyProjectSource = {
    readStamp: (id, stop) => adapter.source.readStamp(id, stop), readBase: (id, stop) => adapter.source.readBase(id, stop),
    readPayload: (id, stop) => adapter.source.readPayload(id, stop),
    async readEdit(id, stop) {
      const row = reverseRows?.get(id) ?? forwardRows?.get(id) ?? await adapter.source.readEdit(id, stop);
      if (indexing) {
        const meta = (row as { meta?: unknown } | undefined)?.meta;
        observedTitle = meta === undefined ? undefined : readHistoryEntryMeta(meta).title?.before;
      }
      return row;
    },
  };
  const links: LegacyPathLink[] = [];
  const pathLinks = new Map<number, LegacyPathLink | undefined>();
  const scratch = adapter.checkpointBatch ? {
    async get(binding: Hash, position: number, stop?: AbortSignal) {
      return pathLinks.has(position) ? pathLinks.get(position) : adapter.scratch.get(binding, position, stop);
    },
    async put(_binding: Hash, row: LegacyPathLink) {
      links.push(row);
      pathLinks.set(row.position, row);
    },
  } : adapter.scratch;
  const reader = await openLegacyProjectRead(source, scratch, projectId, { signal, fencedPathBatch: !!adapter.checkpointBatch });
  const scope: ProjectMigrationScope = { projectId, binding: reader.binding, expected: reader.expected };
  const recentNodes = new Map<number, ProjectMigrationNode>();
  const geometryProofs = new Map<string, Directory>();
  let pathNodes = new ProjectPathNodeCache();
  let staged: ReturnType<typeof makeStaging>["staged"] | undefined;
  const windowNodes = new Map<number, ProjectMigrationNode | undefined>();
  const indexedReplay = Boolean(adapter.checkpointBatch && adapter.readNodes);
  const byteBudget = 8 * MAX_V6_RECORD_BYTES - (indexedReplay ? geometryProofBytes : 0);
  const entryBudget = 512 - (indexedReplay ? geometryProofLimit : 0);
  const recent = recordCache<ProjectMigrationNode>(byteBudget, entryBudget, node => recentNodes.delete(node.position));
  const rememberRecord = recent.remember;
  let cachedBoundary: { sequence: number; phase: Boundary["phase"] } | undefined;
  let acknowledged: ProjectMigrationProgress | undefined;
  let replayLookahead = migrationBatchSize;
  function clearReads() {
    recent.clear();
    recentNodes.clear();
    geometryProofs.clear();
    pathNodes = new ProjectPathNodeCache();
    replayLookahead = migrationBatchSize;
  }
  function rememberNode(node: ProjectMigrationNode) {
    const known = recent.get(node.ref.hash);
    if (!known) return;
    checkRef(known.ref, node.ref, "cached node address");
    known.node = node;
    recentNodes.set(node.position, node);
  }
  const read: RecordReader = async ref => {
    signal?.throwIfAborted();
    const provisional = staged?.get(ref.hash);
    if (provisional) {
      checkRef(provisional.ref, ref, "batch record address");
      return provisional.raw;
    }
    if (!adapter.readRecord) return verifyProjectRecordFrame(await adapter.readFrame(scope, ref, signal), ref).raw;
    const known = recent.get(ref.hash, ref);
    if (known) return known.raw;
    return rememberRecord(ref, await adapter.readRecord(scope, ref, signal));
  };

  async function prefetchHistory(mark: LegacyReplayCheckpoint, verifying: boolean) {
    if (!Number.isSafeInteger(mark.consumed) || !Number.isSafeInteger(mark.tip) || mark.consumed < 0 ||
        mark.consumed > mark.tip) invalidMigration("ascending checkpoint range");
    const end = mark.consumed + Math.min(verifying ? migrationBatchSize : replayLookahead, mark.tip - mark.consumed);
    const positions = Array.from({ length: end - mark.consumed + Number(mark.consumed > 0) },
      (_, index) => mark.consumed + index + Number(mark.consumed === 0));
    const earlier = new Set<number>(mark.consumed ? [mark.consumed] : []);
    for (let position = mark.consumed + 1; position <= end; position++) {
      for (let distance = indexedReplay ? 2 : 1; distance < position; distance *= 2) {
        const target = position - distance;
        if (target <= mark.consumed) earlier.add(target);
      }
    }
    if (verifying) for (let position = mark.consumed + 1; position <= end; position++) earlier.add(position);
    const order = [...earlier].filter(position => {
      const found = recentNodes.get(position);
      if (!found) return true;
      windowNodes.set(position, found);
      return false;
    });
    const [linkRows, nodeRows] = await Promise.all([
      adapter.readLinks?.(scope, positions, signal), adapter.readNodes?.(scope, order, signal),
    ]);
    if (linkRows) positions.forEach((position, index) => pathLinks.set(position, linkRows[index]));
    const editReads = linkRows && adapter.readEdits?.(linkRows.flatMap(link =>
      link && link.position > mark.consumed ? [link.nodeId] : []), signal);
    nodeRows?.forEach((row, index) => windowNodes.set(order[index], row));
    const rows = [...windowNodes.values()].filter((row): row is ProjectMigrationNode => row !== undefined);
    const rawRows = indexedReplay ? rows.filter(row => row.position === mark.consumed || verifying && row.position > mark.consumed) : rows;
    const [edits] = await Promise.all([editReads, prefetchRecords(rawRows.map(row => row.ref))]);
    forwardRows = edits;
    if (!nodeRows) return;
    rows.forEach(rememberNode);
    if (verifying) {
      const edges: RecordRef[] = [];
      for (let position = mark.consumed + 1; position <= end; position++) {
        const row = windowNodes.get(position);
        if (!row) invalidMigration("retained node index");
        const { node } = pathNodes.decode(row.ref, await read(row.ref));
        edges.push(node.step, node.root);
        if (node.checkpoint) edges.push(node.checkpoint);
      }
      await prefetchRecords(edges);
    }
  }

  async function prefetchRecords(refs: readonly RecordRef[]) {
    const load = adapter.readRecords;
    if (load) await recent.prefetch(refs, batch => load.call(adapter, scope, batch, signal));
  }

  function indexedNode(position: number) {
    return recentNodes.get(position) ?? (windowNodes.has(position) ? windowNodes.get(position) : adapter.node(scope, position, signal));
  }
  const metadata = (size: Size) => new ProjectRecordMetadataReader(size, read, async hash => {
    const header = await adapter.workflowRef(scope, hash, signal);
    if (header.hash !== hash) invalidMigration("workflow lookup membership");
    return { header, raw: await read(header) };
  }, { signal });
  const context = { mode: "full" as const, size: reader.head.summary.size };
  let baseRow: Awaited<ReturnType<Reader["readBase"]>> | undefined;
  let busy = false;
  let cache: { path: Side | null; state: TipState } | undefined;

  async function readBase() { return baseRow ??= await reader.readBase(signal); }

  function markerLookup(base: MigrationBase, tip: Side | null, version: number) {
    return async (marker: string) => {
      const at = await adapter.markerPosition(scope, marker, signal);
      if (at === null) return false;
      if (!Number.isSafeInteger(at) || at < 1 || at > version || !tip) invalidMigration("recipe marker index position");
      const branch = { base: pathBase(scope.expected.baseId, base), cursor: baseToken, latest: token(version, scope.expected.latestEditId, tip) };
      const { to } = await readProjectPath(moveProjectPath(branch, at), read, signal);
      const indexed = await adapter.node(scope, at, signal);
      if (!to.record || !indexed || indexed.id !== to.token.editId || indexed.marker !== marker ||
          !sameRecordRef(indexed.ref, to.record.ref)) invalidMigration("recipe marker index binding");
      const { step } = await metadata(historicalSize).readStep(to.record.node.step);
      if (step.metadata.entry?.marker !== marker) invalidMigration("recipe marker index step");
      return true;
    };
  }

  async function initialMetadata(base: MigrationBase, decoder = metadata(historicalSize)) {
    const fields = await readProjectBaseMetadata(read, base.metadata, historicalSize);
    return { fields, point: await decoder.readBase(fields, pathBase(scope.expected.baseId, base)) };
  }

  async function readTip(base: MigrationBase, latest: Cursor, position: number, editId: string | null, touched: number) {
    const decoder = metadata(historicalSize);
    const { fields } = await initialMetadata(base, decoder);
    const at = token(position, editId, latest.path);
    const current = await decoder.replay(fields, { base: pathBase(scope.expected.baseId, base), cursor: at, latest: at });
    const head = { cursor: position, latestVersion: position, revision: position, blockRevision: touched };
    const root = await readRoot(latest.root, historyToken(projectId, head), read, signal);
    return { root, head, metadata: current.metadata, timelineTitle: current.timelineTitle };
  }

  async function baseChunk(offset: number, base: Awaited<ReturnType<Reader["readBase"]>>, intern: InternSideRecord) {
    const pending = new Map<string, { coords: MigrationCoords; page: ScenePage; existed: boolean }>();
    const blocks = base.blocks.read(offset, Math.min(LEGACY_MAX_CHUNK_ITEMS, base.blocks.length - offset));
    let consumed = 0, bytes = 0, added = 0;
    for (const block of blocks) {
      bytes += Number(block.entity?.length ?? 0n);
      if (consumed && bytes > MAX_V6_RECORD_BYTES) break;
      const cell = await decodeBlock(block, signal);
      ensureInside(cell, historicalSize);
      const { px, py, pz, index } = pageCellAddress(cell.x, cell.y, cell.z);
      const coords = { px, py, pz };
      const key = scenePageKey(coords);
      let entry = pending.get(key);
      if (!entry) {
        const prior = await adapter.basePage(scope, coords, signal);
        const page = prior ? ScenePage.fromSnapshot(snapshot(coords, await createPageReader(read).readPage(prior))) : new ScenePage(coords);
        pending.set(key, entry = { coords, page, existed: prior !== null });
      }
      if (cell.state === AIR || entry.page.blockAt(index)) invalidMigration("base occupancy");
      entry.page.set(index, cell.state, cell.entity);
      consumed++;
    }
    const rows: PageDirectoryEntry[] = [];
    for (const { coords, page, existed } of pending.values()) {
      const ref = await writePage(page.exportSnapshot(), intern);
      if (!ref) invalidMigration("empty base page");
      rows.push({ ...coords, page: ref });
      added += Number(!existed);
    }
    return { rows, consumed, added };
  }

  async function writeBase(boundary: Extract<Boundary, { phase: "base" }>, intern: InternSideRecord) {
    const row = await readBase();
    if (row.readOnly) return { boundary: { phase: "readOnly", reason: row.readOnly } as const };
    if (boundary.offset < row.blocks.length) {
      const { rows, consumed, added } = await baseChunk(boundary.offset, row, intern);
      return { boundary: { ...boundary, offset: boundary.offset + consumed, pages: boundary.pages + added }, writes: { basePages: rows } };
    }
    const root = typed(await writeOrderedPageDirectory(adapter.basePages(scope, signal), boundary.pages, intern), 2);
    const state = baseHistoryMetadata([...migrationItems(row.parts)], workflow(row.workflow));
    baseRow = undefined;
    const effective = await metadata(historicalSize).deriveEffectiveRefs(state, intern);
    const role = encodeProjectBaseMetadata({ formatVersion: 3, kind: "baseMetadata", title: boundary.baseTitle, origin: [0, 0, 0], ...effective });
    checkRef(await intern(10, role.raw), role.ref, "base metadata address");
    const base = { root, metadata: role.ref, title: boundary.baseTitle };
    const latest = { root, path: null, ...effective };
    const path = { base, latest, cursor: scope.expected.cursor === 0 ? latest : null, checkpoint: null, historyDigest: historyStart(base) };
    return { boundary: { phase: "replay", replay: boundary.replay, path } as const };
  }

  async function convertStep(edit: LegacyEditRead, path: Path, before: TipState, previous: ProjectPathToken,
    intern: InternSideRecord, verify?: { root: Directory; read: RecordReader }) {
    const prepared = await prepareLegacyStep(edit, before, signal);
    const { step, state, afterRoot, to } = prepared;
    const writer = createWorkflowIndexWriter(intern);
    const writeWorkflow = async (value: HistoryMetadata["workflow"]) => (await writer.write(value)).hash;
    const ref = await writeV6HistoryStep(step, intern, writeWorkflow);
    const root = await convertGeometry(path.latest.root, step, intern, verify);
    const predecessor = path.latest.path ? pathNodes.decode(path.latest.path, await read(path.latest.path)) : null;
    const anchor = predecessor?.node.checkpointPosition ?? 0;
    const due = step.version - anchor >= CHECKPOINT_HISTORY_STEPS ||
      step.bytes + (predecessor?.node.bytesSinceCheckpoint ?? 0) >= CHECKPOINT_HISTORY_BYTES;
    let checkpoint: ProjectPathCheckpoint | undefined;
    if (due) {
      const point = { id: step.id, version: step.version, root: afterRoot, metadata: state };
      const checkpointRef = await writeV6HistoryCheckpoint(point, root, intern, writeWorkflow);
      checkpoint = { ref: checkpointRef, checkpoint: { id: step.id, version: step.version, pageDirectory: root, blockCount: afterRoot.blockCount, pageCount: afterRoot.pageCount, metadata: state } };
    }
    const base = pathBase(scope.expected.baseId, path.base);
    const currentTitle = edit.meta?.title?.before ?? before.timelineTitle;
    const input: ProjectPathAppend = {
      step: { step, ref }, root, checkpoint, currentTitle, hasNodeId: () => false, // The v2 link and backend's unique node index bind the identity.
    };
    const record = indexedReplay ? appendIndexedMigrationPath(base, predecessor, input, position => {
      const ancestor = recentNodes.get(position) ?? windowNodes.get(position);
      if (!ancestor || ancestor.position !== position) invalidMigration("retained jump ancestor");
      return ancestor.ref;
    }) : await readProjectPath(appendProjectPath({ base, cursor: previous, latest: previous }, input, pathNodes), read, signal);
    const address = typed(record.ref, 10);
    checkRef(await intern(10, record.raw), address, "path node address");
    const next = { root: afterRoot, metadata: state, head: to, timelineTitle: record.node.title };
    return { address, record, next, checkpoint: checkpoint && typed(checkpoint.ref, 7), step };
  }

  async function convertGeometry(priorRoot: Directory, step: HistoryStep,
    intern: InternSideRecord, verify?: { root: Directory; read: RecordReader }): Promise<Directory> {
    signal?.throwIfAborted();
    const page = step.pages[0];
    let key: string | undefined;
    if (indexedReplay && step.blockCount === 1 && step.pages.length === 1 && page.kind === "sparse" && page.cells.length === 1) {
      const cell = page.cells[0];
      const before = cell.before ? page.dictionary[cell.before - 1] : null;
      const after = cell.after ? page.dictionary[cell.after - 1] : null;
      if (!cell.beforeEntity && !cell.afterEntity && (before?.length ?? 0) <= 512 && (after?.length ?? 0) <= 512) {
        key = JSON.stringify([priorRoot.hash, priorRoot.rawBytes, page.key, cell.index, before, after, step.added, step.removed]);
        if (key.length * 2 > geometryProofBytes / geometryProofLimit) key = undefined;
      }
    }
    const proved = key && geometryProofs.get(key);
    if (proved) {
      // The prior typed root and the entire geometry change match a checked transition in this phase.
      // The audit still binds this step's claimed successor, and the final inventory checks its bytes on disk.
      if (verify) checkRef(verify.root, proved, "repeated geometry successor");
      return proved;
    }
    const input = { priorRoot, readPrior: read, step, priorSize: historicalSize, targetSize: historicalSize };
    const { root } = verify ? await verifyProjectRecordGeometry(input, verify.root, verify.read, { signal }) :
      await writeProjectRecordGeometry(input, intern, { signal });
    if (key) {
      if (geometryProofs.size === geometryProofLimit) geometryProofs.delete(geometryProofs.keys().next().value!);
      geometryProofs.set(key, root);
    }
    return root;
  }

  async function replay(boundary: Extract<Boundary, { phase: "replay" }>, intern: InternSideRecord) {
    const { path, replay: mark } = boundary;
    const row = await reader.readEdit(mark, signal);
    if (!row) return { boundary: { phase: "attachments", path, latestVersion: mark.tip, roles: {}, assetCount: 0 } as const };
    const { edit, checkpoint } = row;
    if (edit.readOnly) return { boundary: { phase: "readOnly", reason: edit.readOnly } as const };
    // The Web checkpoint reserves every node ID under a unique key in the same transaction.
    if (edit.nodeId === scope.expected.baseId ||
        !adapter.checkpointBatch && await adapter.hasNode(scope, edit.nodeId, signal)) invalidMigration("duplicate step identity");
    const previous = token(mark.consumed, mark.parent, path.latest.path);
    const touched = path.latest.path ? pathNodes.decode(path.latest.path, await read(path.latest.path)).node.touchedCount : 0;
    const before = cache && equalRef(cache.path, path.latest.path) ? cache.state :
      await readTip(path.base, path.latest, previous.position, previous.editId, touched);
    const { address, record, next, checkpoint: anchor } = await convertStep(edit, path, before, previous, intern);
    const selected = edit.position === scope.expected.cursor;
    if (selected) insideRoot(next.root, context.size);
    const effective = selected || next.metadata.parts !== before.metadata.parts || next.metadata.workflow !== before.metadata.workflow ?
      await metadata(selected ? context.size : historicalSize).deriveEffectiveRefs(next.metadata, intern) :
      { parts: path.latest.parts, workflow: path.latest.workflow };
    const latest = { root: typed(record.node.root, 2), path: address, ...effective };
    const cursor = selected ? latest : path.cursor;
    cache = { path: address, state: next };
    const node = { id: edit.nodeId, position: edit.position, ref: address, marker: edit.meta?.marker ?? null };
    return { boundary: { ...boundary, replay: checkpoint, path: { ...path, latest, cursor, checkpoint: anchor ?? path.checkpoint, historyDigest: historyNext(path.historyDigest, address) } }, writes: { node } };
  }

  async function convertAttachment(boundary: Extract<Boundary, { phase: "attachments" | "verifyAttachments" }>,
    intern: InternSideRecord): Promise<{ boundary: Boundary; writes?: ProjectMigrationIndexWrites }> {
    const row = await reader.readAttachment(boundary.attachment, signal);
    const { path, roles } = boundary;
    const verifying = boundary.phase === "verifyAttachments";
    const latestVersion = verifying ? boundary.head.latestVersion : boundary.latestVersion;
    if (!row) {
      const complete = { ...roles, ...await finishAssetRoles(boundary.assetCount, intern) };
      let attachments: Side | null = null;
      if (Object.keys(complete).length) {
        const encoded = encodeProjectAttachments(complete);
        checkRef(await intern(10, encoded.raw), encoded.ref, "attachment descriptor address");
        attachments = encoded.ref;
      }
      if (verifying) {
        checkRef(boundary.head.refs.attachments, attachments, "attachment source equivalence");
        return { boundary: { phase: "ready", head: boundary.head, historyDigest: boundary.historyDigest } };
      }
      const head = migratedHead(reader, path, latestVersion, attachments);
      return { boundary: { phase: "verifyBase", head, historyDigest: path.historyDigest } as const };
    }
    const { attachment, checkpoint } = row;
    const next = { ...boundary, attachment: checkpoint };
    if (attachment.kind === "assets") return { boundary: { ...next, assetCount: attachment.ids.length } };
    if (attachment.kind === "asset") {
      const { asset, id } = attachment;
      if (asset.readOnly) return { boundary: { phase: "readOnly", reason: asset.readOnly } as const };
      const converted = await stageProjectAttachments(context, { assets: portableAssets(asset, signal) }, intern, { signal });
      const ref = converted?.descriptor.roles.assets;
      if (!ref || boundary.attachment?.asset == null) invalidMigration("asset traversal");
      const rawMetadata = Array.from(migrationItems(asset.versions), ({ blocks: _, ...fields }) => fields);
      const meta = await writeV6SideJson({ id, asset: asset.metadata, versions: rawMetadata }, intern, { signal });
      const indexed = { offset: boundary.attachment.asset, id, collection: ref, metadata: typed(meta, 10) };
      if (verifying) {
        if (!sameMigrationValue(await adapter.asset(scope, indexed.offset, signal), indexed)) invalidMigration("asset index source equivalence");
        return { boundary: next };
      }
      return { boundary: next, writes: { asset: indexed } };
    }
    const forRole = attachment.kind === "source" ? { ...context, sourceFormat: reader.head.summary.sourceFormat } : context;
    const hasRecipeMarker = markerLookup(path.base, path.latest.path, latestVersion);
    const converted = await stageProjectAttachments(forRole, attachmentInputs(attachment, reader.head.summary, hasRecipeMarker), intern,
      { signal, assets: { hasRecipeMarker } });
    return { boundary: { ...next, roles: { ...roles, ...converted?.descriptor.roles } } };
  }

  async function finishAssetRoles(count: number, intern: InternSideRecord): Promise<ProjectAttachmentRoles> {
    const refs = legacyPayloadRefs(reader.head);
    const roles: { assets?: Side; sideRefs?: ProjectRecordRef<9> } = {};
    if (refs.assetsId !== null) {
      const collection = await writeV6SideRefs(assetItems(), intern, { signal });
      roles.assets = typed(await writeV6SideJson({ kind: assetCollectionTag, value: { items: collection } }, intern, { signal }), 10);
    }
    if (Object.values(refs).some(value => value !== null) || Object.hasOwn(refs, "referenceAssetsId")) {
      const converted = await stageProjectAttachments(context, { sideRefs: legacyLinks() }, intern, { signal });
      const ref = converted?.descriptor.roles.sideRefs;
      if (!ref) invalidMigration("attachment linkage record");
      roles.sideRefs = ref;
    }
    return roles;

    async function* records() {
      for (let offset = 0; offset < count; offset++) {
        const row = await adapter.asset(scope, offset, signal);
        if (!row || row.offset !== offset) invalidMigration("asset ordinal");
        yield row;
      }
      if (await adapter.asset(scope, count, signal)) invalidMigration("extra asset index entry");
    }

    async function* assetItems() {
      for await (const row of records()) {
        const collection = await readV6SideJson(row.collection, read, { signal }) as { kind: string; value: { items: RecordRef } };
        if (collection.kind !== assetCollectionTag) invalidMigration("asset collection");
        yield* readV6SideRefs(collection.value.items, read, { signal });
      }
    }

    async function* legacyLinks(): AsyncGenerator<V6ProjectSideRef> {
      yield { id: "legacy-v2-payload-refs", category: payloadMigrationCategory, kind: "metadata" as const, data: { ...refs } };
      for await (const row of records()) {
        const data = await readV6SideJson(row.metadata, read, { signal }) as { id: string; [key: string]: ProjectJson };
        if (data.id !== row.id) invalidMigration("asset source identity");
        yield { id: "legacy-v2-asset:" + row.offset, category: assetMigrationCategory, kind: "metadata" as const, data };
      }
      if (refs.programStateId !== null) {
        const row = await reader.readAttachment({ version: 1, binding: scope.binding, ref: legacyProgramStateRef, asset: null }, signal);
        if (row?.attachment.kind !== "programState" || row.attachment.id !== refs.programStateId) invalidMigration("program state linkage");
        yield* legacyPrograms(row.attachment.id, row.attachment.items);
      }
      if (refs.inspectionId !== null) {
        const row = await reader.readAttachment({ version: 1, binding: scope.binding, ref: legacyInspectionRef, asset: null }, signal);
        if (row?.attachment.kind !== "inspection" || row.attachment.id !== refs.inspectionId) invalidMigration("inspection linkage");
        const { id, value } = row.attachment;
        if (!sameMigrationValue(value, readInspection(value))) {
          const category = "legacy-v2-inspection";
          yield { id: category, category, kind: "metadata" as const, data: { payloadId: id, record: value } };
        }
      }
    }
  }

  async function auditBase(head: ProjectHead, start: ReplayStart, historyDigest: Hash): Promise<Boundary> {
    const base = { root: head.refs.base, metadata: head.refs.baseMetadata, title: start.baseTitle };
    const decoder = metadata(historicalSize);
    const { fields, point } = await initialMetadata(base, decoder);
    if (!sameMigrationValue(fields.origin, [0, 0, 0])) invalidMigration("legacy base origin");
    const row = await readBase();
    if (row.readOnly) invalidMigration("oversized base at verification");
    const root = await readRoot(base.root, historyToken(projectId, baseHead), read, signal);
    if (root.blockCount !== row.blocks.length) invalidMigration("base block count");
    for (const block of migrationItems(row.blocks)) {
      if (!sameBlock(root.getBlock(block), await decodeBlock(block, signal))) invalidMigration("base block bytes");
    }
    const effective = { parts: fields.parts, workflow: fields.workflow };
    const legacyMetadata = baseHistoryMetadata([...migrationItems(row.parts)], workflow(row.workflow));
    baseRow = undefined;
    await decoder.verifyEffectiveRefs(legacyMetadata, effective);
    const latest = { root: base.root, path: null, ...effective };
    if (head.cursor === 0) await auditCursor(head, latest, point.metadata, root);
    cache = { path: null, state: { root, metadata: point.metadata, head: baseHead, timelineTitle: base.title } };
    const path = { base, latest, cursor: head.cursor === 0 ? latest : null, checkpoint: null, historyDigest: historyStart(base) };
    return { phase: "verify", head, historyDigest, replay: start.replay, path };
  }

  async function auditCursor(head: ProjectHead, selected: Cursor, state: HistoryMetadata, root: ScenePageRoot) {
    checkRef(head.refs.current, selected.root, "selected geometry");
    checkRef(head.refs.cursorNode, selected.path, "selected path");
    insideRoot(root, context.size);
    await metadata(context.size).verifyEffectiveRefs(state, head.refs);
  }

  const verifyRecord: InternSideRecord = async (type, raw) => {
    const ref = recordRef(type, raw);
    if (compareBytes(await read(ref), raw) !== 0) invalidMigration("shadow bytes");
    return ref;
  };

  async function auditEdit(boundary: Extract<Boundary, { phase: "verify" }>): Promise<Boundary> {
    const { path, replay: mark, head } = boundary;
    const row = await reader.readEdit(mark, signal);
    const priorPath = path.latest.path && pathNodes.decode(path.latest.path, await read(path.latest.path));
    const touched = priorPath?.node.touchedCount ?? 0;
    if (!row) {
      checkRef(path.latest.path, head.refs.tip, "retained tip");
      checkRef(path.checkpoint, head.checkpoint, "retained checkpoint");
      if (!path.cursor || head.latestVersion !== mark.consumed || head.latestEditId !== mark.parent ||
          path.historyDigest !== boundary.historyDigest) invalidMigration("retained history digest");
      checkCounters(head, touched, path.latest.root);
      return { phase: "verifyAttachments", head, historyDigest: boundary.historyDigest, path, roles: {}, assetCount: 0 };
    }
    const { edit, checkpoint } = row;
    const indexed = await indexedNode(edit.position);
    if (!indexed || indexed.id !== edit.nodeId || indexed.position !== edit.position || indexed.marker !== (edit.meta?.marker ?? null) ||
        edit.readOnly) invalidMigration("retained node index");
    const actual = pathNodes.decode(indexed.ref, await read(indexed.ref));
    const previous = token(mark.consumed, mark.parent, path.latest.path);
    const before = cache && equalRef(cache.path, path.latest.path) ? cache.state :
      await readTip(path.base, path.latest, previous.position, previous.editId, touched);
    const root = typed(actual.node.root, 2);
    const { address, checkpoint: anchor, next, step } = await convertStep(edit, path, before, previous, verifyRecord, { root, read });
    checkRef(address, indexed.ref, "retained path bytes");
    const decoder = metadata(historicalSize);
    // The v6 codec is rerun by IDB cutover for every authenticated step. Here the freshly encoded bytes
    // have already been compared with the exact stored record, and metadata is applied to the pinned predecessor.
    const decoded = indexedReplay ? step : (await decoder.readStep(actual.node.step)).step;
    const prior = { id: previous.editId ?? head.baseId, version: previous.position, timelineTitle: before.timelineTitle,
      metadata: before.metadata, recipeMarker: null };
    const point = decoder.apply(prior, decoded, edit.meta?.title?.before ?? before.timelineTitle);
    if (point.timelineTitle !== actual.node.title) invalidMigration("decoded timeline title");
    if (indexed.marker !== null) {
      const marker = await adapter.markerPosition(scope, indexed.marker, signal);
      if (marker === null || !Number.isSafeInteger(marker) || marker < 1 || marker > edit.position) invalidMigration("retained marker index");
      const first = marker === edit.position ? indexed : await indexedNode(marker);
      if (first?.marker !== indexed.marker) invalidMigration("retained marker index binding");
    }
    if (anchor) {
      const checked = await decoder.readCheckpoint(anchor);
      validateProjectPathCheckpoint(pathBase(head.baseId, path.base),
        { token: token(edit.position, edit.nodeId, address), root, title: actual.node.title, record: actual }, checked);
      verifyProjectRecordCheckpoint(point, checked, signal);
      if (checked.checkpoint.pageCount !== next.root.pageCount || checked.checkpoint.blockCount !== next.root.blockCount) invalidMigration("checkpoint counts");
    }
    const selected = edit.position === head.cursor;
    const latest = { root, path: address, parts: selected ? head.refs.parts : null, workflow: selected ? head.refs.workflow : null };
    if (selected) await auditCursor(head, latest, point.metadata, next.root);
    cache = { path: address, state: next };
    return { ...boundary, replay: checkpoint, path: { ...path, latest, cursor: selected ? latest : path.cursor, checkpoint: anchor ?? path.checkpoint, historyDigest: historyNext(path.historyDigest, address) } };
  }

  async function publish(current: ProjectMigrationProgress, boundary: Extract<Boundary, { phase: "ready" }>) {
    const { head, historyDigest } = boundary;
    await reader.assertCurrent(signal, true);
    const base = { root: head.refs.base, metadata: head.refs.baseMetadata,
      title: (await readProjectBaseMetadata(read, head.refs.baseMetadata, historicalSize)).title };
    await resolveProjectAttachments(head.refs.attachments, { ...context, sourceFormat: reader.head.summary.sourceFormat }, read,
      { signal, assets: { hasRecipeMarker: markerLookup(base, head.refs.tip, head.latestVersion) } });
    const legacy = await projectMigrationSideDigest(adapter.sideRows(scope, "legacy", signal), signal);
    const retained = await projectMigrationSideDigest(adapter.sideRows(scope, "retained", signal), signal);
    if (legacy.digest !== retained.digest || legacy.count !== retained.count) invalidMigration("independent side digest mismatch");
    const body = { version: 1 as const, scope, head, guard: reader.guard, historyDigest, sideDigest: legacy.digest, sideCount: legacy.count };
    const proof = { ...body, digest: bodyDigest(body) };
    assertProjectMigrationSource(proof, await adapter.source.readStamp(projectId, signal));
    signal?.throwIfAborted();
    await adapter.switchAuthority(current, proof, signal);
    return { status: "switched", proof } as const;
  }

  async function runBoundary(current: ProjectMigrationProgress, intern: InternSideRecord):
    Promise<{ boundary: Boundary; writes?: ProjectMigrationIndexWrites; start?: ReplayStart }> {
    const { boundary } = current;
    switch (boundary.phase) {
      case "index": {
        observedTitle = undefined;
        indexing = true;
        try {
          const result = await reader.indexStep(boundary.reverse, signal);
          const baseTitle = observedTitle ?? boundary.baseTitle;
          if (result.status === "walking") return { boundary: { phase: "index", reverse: result.checkpoint,
            ...(baseTitle !== undefined && { baseTitle }) } };
          const start = { replay: result.checkpoint, baseTitle: baseTitle ?? reader.head.summary.title };
          return { start, boundary: { phase: "base", ...start, offset: 0, pages: 0 } };
        } finally {
          indexing = false;
        }
      }
      case "base": return writeBase(boundary, intern);
      case "replay": return replay(boundary, intern);
      case "attachments": return convertAttachment(boundary, intern);
      case "verifyBase":
        if (!current.start) invalidMigration("missing original ascending checkpoint");
        return { boundary: await auditBase(boundary.head, current.start, boundary.historyDigest) };
      case "verify": return { boundary: await auditEdit(boundary) };
      case "verifyAttachments": return convertAttachment(boundary, verifyRecord);
      default: return invalidMigration("terminal checkpoint");
    }
  }

  async function runBatch(current: ProjectMigrationProgress, staging: ReturnType<typeof makeStaging>) {
    const phase = current.boundary.phase;
    if (!adapter.checkpointBatch || (phase !== "index" && phase !== "replay" && phase !== "verify")) {
      return runBoundary(current, staging.intern);
    }
    if (current.boundary.phase === "index") {
      const first = current.boundary.reverse?.nodeId ?? scope.expected.latestEditId;
      if (first !== null) reverseRows = await adapter.readReverseEdits?.(first, migrationBatchSize, signal);
    } else if (current.boundary.phase === "replay" || current.boundary.phase === "verify") {
      await prefetchHistory(current.boundary.replay, phase === "verify");
    }
    let next = current;
    const nodes: ProjectMigrationNode[] = [];
    const limit = phase === "replay" && indexedReplay ? replayLookahead : migrationBatchSize;
    for (let i = 0; i < limit; i++) {
      const step = await runBoundary(next, staging.intern);
      if (step.writes?.node) {
        nodes.push(step.writes.node);
        windowNodes.set(step.writes.node.position, step.writes.node);
      }
      next = { ...next, boundary: step.boundary };
      if (step.boundary.phase !== phase || !staging.canContinue()) return { ...step, writes: { nodes } };
    }
    return { boundary: next.boundary, writes: { nodes } };
  }

  async function advance(): Promise<ProjectMigrationResult> {
    if (busy) invalidMigration("concurrent advance on one migration");
    busy = true;
    try {
      signal?.throwIfAborted();
      let current = acknowledged;
      acknowledged = undefined;
      if (!current) {
        const completed = await committed();
        if (completed) return completed;
        if (!adapter.checkpointBatch) await reader.assertCurrent(signal);
        current = await adapter.progress(scope, signal) ?? undefined;
      }
      if (!current) {
        const progress = { version: 1, scope, sequence: 0, boundary: { phase: "index" } } as const;
        await adapter.checkpoint(null, progress, {}, signal);
        if (adapter.reuseAcknowledgedProgress) acknowledged = structuredClone(progress);
        return { status: "pending", progress };
      }
      if (!sameMigrationValue(current.scope, scope)) throw new StaleLegacyProjectSource(projectId);
      if (current.version !== 1 || !Number.isSafeInteger(current.sequence + 1) || current.sequence < 0) invalidMigration("progress sequence");
      if (cachedBoundary?.sequence !== current.sequence || cachedBoundary.phase !== current.boundary.phase) clearReads();
      cachedBoundary = undefined;
      if (current.boundary.phase === "readOnly") return { status: "readOnly", progress: current, reason: current.boundary.reason };
      if (current.boundary.phase === "ready") return await publish(current, current.boundary);
      const staging = makeStaging(adapter, current, signal);
      staged = staging.staged;
      let result;
      try {
        result = await runBatch(current, staging);
      } catch (error) {
        if (adapter.checkpointBatch) await reader.assertCurrent(signal);
        throw error;
      }
      if (!adapter.checkpointBatch) {
        await staging.flush();
        await reader.assertCurrent(signal);
      }
      const progress = { ...current, sequence: current.sequence + 1, boundary: result.boundary,
        ...(result.start && { start: result.start }) };
      await staging.finish(progress, result.writes ?? {}, links);
      if (current.boundary.phase === "replay" && progress.boundary.phase === "replay" && result.writes?.nodes) {
        const consumed = progress.boundary.replay.consumed - current.boundary.replay.consumed;
        replayLookahead = Math.max(16, Math.min(migrationBatchSize, consumed + Number(consumed === replayLookahead)));
        // These path bytes were checked by the shadow write. Start the next window from the acknowledged records.
        for (const node of result.writes.nodes) {
          const record = staged.get(node.ref.hash);
          if (!record) continue;
          checkRef(record.ref, node.ref, "acknowledged node address");
          rememberRecord(record.ref, record.raw);
          rememberNode(node);
        }
      }
      cachedBoundary = { sequence: progress.sequence, phase: current.boundary.phase };
      if (adapter.reuseAcknowledgedProgress) acknowledged = structuredClone(progress);
      return result.boundary.phase === "readOnly" ? { status: "readOnly", progress, reason: result.boundary.reason } :
        { status: "pending", progress };
    } finally {
      staged = undefined;
      reverseRows = undefined;
      forwardRows = undefined;
      links.length = 0;
      pathLinks.clear();
      windowNodes.clear();
      busy = false;
    }
  }

  return { advance, readSource: () => reader.readSource(signal) };
}

const partBytes = 512 * 1024;
const maxBase64 = 4 * Math.ceil(partBytes / 3);
const messageBytes = 1024 ** 2 - 1024;
const indexPageSize = 64;
const migrationBridgeEncoder = new TextEncoder();
const phases = new Set(["index", "base", "replay", "attachments", "verifyBase", "verify", "verifyAttachments", "ready", "readOnly"]);
type MigrationBridgeCoords = Pick<PageDirectoryEntry, "px" | "py" | "pz">;
type Point = readonly [number, number, number];
type SideKey = readonly [string, string];
type RowKind = "base" | "edit" | "payload";
type Address = { kind: RowKind; id: string } | { ref: RecordRef };
type Transfer = { seq: number; offset: number; total: number | null };
type Scoped = { binding: Hash };
type ReadPart = Scoped & Transfer & ({ action: "legacyPart"; kind: RowKind; id: string } | { action: "framePart"; ref: RecordRef });
type StagePart = Omit<Transfer, "total"> & { action: "stagePart"; batch: string; frame: number; total: number; data: string };
type Request =
  | { action: "readStamp" | "receipt" }
  | ReadPart
  | StagePart
  | (Scoped & (
    | { action: "progress" }
    | { action: "readLink" | "node"; position: number }
    | { action: "writeLink"; link: LegacyPathLink }
    | { action: "beginBatch"; attempt: number; previous: ProjectMigrationProgress | null }
    | { action: "workflowRef"; hash: Hash }
    | { action: "basePage"; coords: Point }
    | { action: "basePages"; after: Point | null }
    | { action: "hasNode"; id: string }
    | { action: "markerPosition"; marker: string }
    | { action: "asset"; offset: number }
    | { action: "prepareSides"; sequence: number }
    | { action: "sideRows"; sequence: number; domain: "legacy" | "retained"; after: SideKey | null }
  ))
  | { action: "releaseBatch"; batch: string }
  | { action: "checkpoint"; batch: string; next: ProjectMigrationProgress; writes: ProjectMigrationIndexWrites }
  | { action: "switch"; progress: ProjectMigrationProgress; proof: ProjectMigrationProof };

export type ProjectMigrationBridgeOptions = Readonly<{
  /** Explicit connection for an isolated native dispatcher or wire test. */
  bridge?: NativeBridge; timeoutMs?: number;
}>;

function invalidMigrationBridge(field: string): never { throw new TypeError("Invalid desktop project migration " + field); }

function identity(value: unknown, limit = 512): asserts value is string {
  if (typeof value !== "string" || !value.length || value.length > limit || migrationBridgeEncoder.encode(value).length > limit ||
      /[\uD800-\uDFFF]/u.test(value)) invalidMigrationBridge("identity");
}

function hash(value: unknown): asserts value is Hash {
  if (!isHash(value)) invalidMigrationBridge("hash");
}

function message(value: unknown) {
  const json = JSON.stringify(value);
  if (json === undefined || json.length > messageBytes || migrationBridgeEncoder.encode(json).length > messageBytes) invalidMigrationBridge("IPC size");
}

function empty(value: unknown) {
  if (value !== null) invalidMigrationBridge("empty reply");
}

function bool(value: unknown) {
  if (typeof value !== "boolean") invalidMigrationBridge("boolean reply");
  return value;
}

function point({ px, py, pz }: MigrationBridgeCoords): Point {
  const values = [px, py, pz] as const;
  if (!values.every(axis => integer(axis, -(2 ** 49), 2 ** 49 - 1))) invalidMigrationBridge("page coordinates");
  return values;
}

function strictlyAfter(current: Point, prior: Point): boolean {
  return current[0] > prior[0] || (current[0] === prior[0] && (current[1] > prior[1] ||
    (current[1] === prior[1] && current[2] > prior[2])));
}

function page(value: unknown): PageDirectoryEntry {
  if (!fields(value, ["px", "py", "pz", "page"])) invalidMigrationBridge("page row");
  const [px, py, pz] = point(value as MigrationBridgeCoords);
  return { px, py, pz, page: record(value.page, 3) };
}

function link(value: unknown, position: number): LegacyPathLink | undefined {
  if (value === null) return;
  if (!fields(value, ["position", "nodeId", "parent", "childHash"]) || value.position !== position) invalidMigrationBridge("legacy link slot");
  identity(value.nodeId);
  if (value.parent !== null) identity(value.parent);
  if (value.childHash !== null) hash(value.childHash);
  return { position, nodeId: value.nodeId, parent: value.parent, childHash: value.childHash };
}

function node(value: unknown, position: number): ProjectMigrationNode | null {
  if (value === null) return null;
  if (!fields(value, ["position", "id", "ref", "marker"]) || value.position !== position) invalidMigrationBridge("node slot");
  identity(value.id);
  if (value.marker !== null) identity(value.marker);
  return { position, id: value.id, ref: record(value.ref, 10), marker: value.marker };
}

function asset(value: unknown, offset: number): ProjectMigrationAsset | null {
  if (value === null) return null;
  if (!fields(value, ["offset", "id", "collection", "metadata"]) || value.offset !== offset) invalidMigrationBridge("asset slot");
  identity(value.id);
  return { offset, id: value.id, collection: record(value.collection, 10), metadata: record(value.metadata, 10) };
}

function sideRow(value: unknown): ProjectMigrationSideRow {
  if (!fields(value, ["store", "id", "digest"])) invalidMigrationBridge("side row");
  identity(value.store);
  identity(value.id, 8192);
  hash(value.digest);
  return { store: value.store, id: value.id, digest: value.digest };
}

function validProgress(value: unknown, scope: ProjectMigrationScope): asserts value is ProjectMigrationProgress {
  if (!fields(value, ["version", "scope", "sequence", "boundary"], ["start"]) || value.version !== 1 ||
      !equalJson(value.scope, scope) || !integer(value.sequence) || !value.boundary || typeof value.boundary !== "object" ||
      !phases.has((value.boundary as { phase?: string }).phase ?? "")) invalidMigrationBridge("checkpoint reply");
}

function proof(value: unknown, projectId: string): ProjectMigrationProof {
  if (!fields(value, ["version", "scope", "head", "guard", "historyDigest", "sideDigest", "sideCount", "digest"]) ||
      value.version !== 1 || !integer(value.sideCount) ||
      !fields(value.scope, ["projectId", "binding", "expected"]) || value.scope.projectId !== projectId) invalidMigrationBridge("receipt");
  hash(value.scope.binding);
  hash(value.historyDigest);
  hash(value.sideDigest);
  hash(value.digest);
  assertProjectHead(value.head);
  const { digest, ...body } = value;
  if (value.head.id !== projectId || sha256Hex(canonicalJsonBytes(["VSMIGRATION-V2-TO-V3-1", body])) !== digest) invalidMigrationBridge("receipt identity");
  return value as ProjectMigrationProof;
}

function checkStageAck(value: unknown, { batch, frame, seq, offset, total }: StagePart, length: number) {
  if (!fields(value, ["batch", "frame", "seq", "offset", "total", "nextOffset"]) || value.batch !== batch ||
      value.frame !== frame || value.seq !== seq || value.offset !== offset || value.total !== total ||
      !integer(value.frame) || !integer(value.seq) || !integer(value.offset) ||
      value.nextOffset !== offset + length) invalidMigrationBridge("stage acknowledgement");
}

function readSegment(value: unknown, binding: Hash, address: Address, { seq, offset, total }: Transfer, max: number) {
  if (!fields(value, ["binding", "address", "seq", "offset", "total", "nextOffset", "data"]) ||
      value.binding !== binding || !equalJson(value.address, address) ||
      value.seq !== seq || value.offset !== offset || !integer(value.seq) || !integer(value.offset) ||
      !integer(value.total, offset + 1, max) || (total !== null && value.total !== total) ||
      typeof value.data !== "string" || !value.data.length || value.data.length > maxBase64) invalidMigrationBridge("read segment");
  const bytes = fromBase64(value.data);
  if (bytes.length !== Math.min(partBytes, value.total - offset) || offset + bytes.length !== value.nextOffset ||
      toBase64(bytes) !== value.data) invalidMigrationBridge("read segment base64 or extent");
  return { bytes, total: value.total, next: offset + bytes.length };
}

function deadline<T>(invoke: () => Promise<T>, timeoutMs: number, signal?: AbortSignal) {
  let timer: ReturnType<typeof setTimeout>;
  let abort: () => void;
  return new Promise<T>((resolve, reject) => {
    abort = () => reject(signal?.reason);
    timer = setTimeout(() => reject(new DOMException("Desktop project migration call timed out", "TimeoutError")), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => {
      signal?.throwIfAborted();
      return invoke();
    }).then(resolve, reject);
  }).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  });
}

function attemptId(): number {
  const values = crypto.getRandomValues(new Uint32Array(2));
  return values[0] * 2 ** 21 + (values[1] >>> 11);
}

type Batch = { handle: string; frame: number; previous: ProjectMigrationProgress | null };

class DesktopMigrationAdapter implements ProjectMigrationAdapter {
  readonly #bridge: NativeBridge;
  readonly #invoke: NativeBridge["invoke"];
  readonly #projectId: string;
  readonly #timeout: number;
  readonly #explicit: boolean;
  #scope: ProjectMigrationScope | undefined;
  #batch: Batch | undefined;
  #writing = false;

  constructor(projectId: string, options: ProjectMigrationBridgeOptions) {
    identity(projectId);
    const bridge = options.bridge ?? getNativeBridge();
    if (!bridge) invalidMigrationBridge("bridge unavailable");
    this.#projectId = projectId;
    this.#bridge = bridge;
    this.#invoke = bridge.invoke;
    this.#explicit = options.bridge !== undefined;
    this.#timeout = options.timeoutMs ?? 120_000;
    if (!integer(this.#timeout, 1, 2 ** 31 - 1)) invalidMigrationBridge("call timeout");
  }

  #check(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.#invoke !== this.#bridge.invoke || (!this.#explicit && getNativeBridge() !== this.#bridge)) {
      invalidMigrationBridge("session closed");
    }
  }

  async #call(request: Request, signal?: AbortSignal, retry = false, timeout = this.#timeout): Promise<unknown> {
    const args = structuredClone({ request: { version: 3, op: "migration", projectId: this.#projectId, ...request } });
    this.#check(signal);
    message(args);
    const invoke = () => {
      this.#check(signal);
      return this.#invoke.call(this.#bridge, "library_records", args);
    };
    let result: unknown;
    try {
      result = await deadline(invoke, timeout, signal);
    } catch (error) {
      this.#check(signal);
      if (error === "STALE_V2_SOURCE") throw new StaleLegacyProjectSource(this.#projectId);
      if (!retry || !(error instanceof Error)) throw error;
      try {
        result = await deadline(invoke, timeout, signal);
      } catch (retryError) {
        this.#check(signal);
        if (retryError === "STALE_V2_SOURCE") throw new StaleLegacyProjectSource(this.#projectId);
        throw retryError;
      }
    }
    this.#check(signal);
    message(result);
    return result;
  }

  #binding(scope: ProjectMigrationScope) {
    if (scope.projectId !== this.#projectId || (this.#scope && !equalJson(scope, this.#scope))) {
      throw new StaleLegacyProjectSource(this.#projectId);
    }
    hash(scope.binding);
    return scope.binding;
  }

  async *#read(binding: Hash, address: Address, max: number, signal?: AbortSignal) {
    let total: number | null = null;
    let offset = 0;
    let seq = 0;
    do {
      const position = { total, offset, seq };
      const request = "ref" in address ? { action: "framePart", ...address } as const
        : { action: "legacyPart", ...address } as const;
      const value = await this.#call({ ...request, binding, ...position }, signal, true);
      const part = readSegment(value, binding, address, position, max);
      total = part.total;
      offset = part.next;
      seq++;
      yield part;
    } while (offset < total);
  }

  async #readLegacy(kind: RowKind, id: string, signal?: AbortSignal) {
    identity(id);
    if (!this.#scope) invalidMigrationBridge("unobserved source");
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const text: string[] = [];
    for await (const part of this.#read(this.#scope.binding, { kind, id }, Number.MAX_SAFE_INTEGER, signal)) {
      text.push(decoder.decode(part.bytes, { stream: true }));
    }
    text.push(decoder.decode());
    signal?.throwIfAborted();
    return JSON.parse(text.join("")) as unknown;
  }

  readonly source: LegacyProjectSource = {
    readStamp: async (projectId, signal) => {
      if (projectId !== this.#projectId) invalidMigrationBridge("source project");
      const value = await this.#call({ action: "readStamp" }, signal);
      if (!fields(value, ["sourceKey", "authority", "head", "run"]) ||
          (value.authority !== "v2" && value.authority !== "other") ||
          !fields(value.run, ["primaryKey", "byProjectVersion", "byReplayGuard"], ["row"])) invalidMigrationBridge("source stamp");
      identity(value.sourceKey);
      const stamp = value as LegacySourceStamp;
      if (stamp.authority === "v2" && stamp.head !== null) {
        const { binding, head } = legacySourceIdentity(projectId, stamp);
        const scope = { projectId, binding, expected: expectedV2(head) };
        this.#binding(scope);
        this.#scope ??= scope;
      }
      return stamp;
    },
    readBase: (id, signal) => this.#readLegacy("base", id, signal),
    readEdit: (id, signal) => this.#readLegacy("edit", id, signal),
    readPayload: (id, signal) => this.#readLegacy("payload", id, signal),
  };

  readonly scratch: LegacyPathScratch = {
    get: async (binding, position, signal) => {
      hash(binding);
      if (!integer(position, 1)) invalidMigrationBridge("legacy link slot");
      return link(await this.#call({ action: "readLink", binding, position }, signal), position);
    },
    put: async (binding, row, signal) => {
      hash(binding);
      if (!integer(row.position, 1) || !link(row, row.position)) invalidMigrationBridge("legacy link");
      empty(await this.#call({ action: "writeLink", binding, link: row }, signal));
    },
  };

  async progress(scope: ProjectMigrationScope, signal?: AbortSignal) {
    const value = await this.#call({ action: "progress", binding: this.#binding(scope) }, signal);
    if (value === null) return null;
    validProgress(value, scope);
    return value;
  }

  async receipt(projectId: string, signal?: AbortSignal) {
    if (projectId !== this.#projectId) invalidMigrationBridge("receipt project");
    const value = await this.#call({ action: "receipt" }, signal);
    return value === null ? null : proof(value, projectId);
  }

  async #begin(scope: ProjectMigrationScope, previous: ProjectMigrationProgress | null, signal?: AbortSignal) {
    const binding = this.#binding(scope);
    if (this.#batch && equalJson(previous, this.#batch.previous)) return this.#batch;
    this.#release();
    const handle = await this.#call({ action: "beginBatch", binding, previous, attempt: attemptId() }, signal, true);
    if (typeof handle !== "string" || !/^[0-9a-f]{64}:[0-9a-f]{16}$/u.test(handle)) invalidMigrationBridge("batch handle");
    return this.#batch = { handle, previous: structuredClone(previous), frame: 0 };
  }

  #release() {
    const batch = this.#batch;
    this.#batch = undefined;
    if (batch) {
      // Forget partial bytes. The native durable batch remains available for resume.
      void this.#call({ action: "releaseBatch", batch: batch.handle }, undefined, false, Math.min(this.#timeout, 1000))
        .catch(() => {});
    }
  }

  async #write(work: () => Promise<void>) {
    if (this.#writing) invalidMigrationBridge("concurrent batch operation");
    this.#writing = true;
    try {
      await work();
    } catch (error) {
      this.#release();
      throw error;
    } finally {
      this.#writing = false;
    }
  }

  stage(progress: ProjectMigrationProgress, frames: readonly Uint8Array[], signal?: AbortSignal) {
    return this.#write(async () => {
      signal?.throwIfAborted();
      if (frames.length > 64) invalidMigrationBridge("stage frame count");
      if (frames.length === 0) return;
      const batch = await this.#begin(progress.scope, progress, signal);
      for (const bytes of frames) {
        if (!(bytes instanceof Uint8Array) || !integer(bytes.length, V6_RECORD_HEADER_BYTES, MAX_PROJECT_RECORD_FRAME_BYTES)) {
          invalidMigrationBridge("stage frame span");
        }
        const frame = bytes.slice();
        const total = frame.length;
        for (let offset = 0, seq = 0; offset < total; offset += partBytes, seq++) {
          const chunk = frame.subarray(offset, offset + partBytes);
          const request = { action: "stagePart", batch: batch.handle, frame: batch.frame, seq, total, offset, data: toBase64(chunk) } as const;
          checkStageAck(await this.#call(request, signal, true), request, chunk.length);
        }
        batch.frame++;
      }
    });
  }

  checkpoint(previous: ProjectMigrationProgress | null, next: ProjectMigrationProgress, writes: ProjectMigrationIndexWrites,
    signal?: AbortSignal) {
    return this.#write(async () => {
      validProgress(next, next.scope);
      if (previous) validProgress(previous, next.scope);
      if (next.sequence !== (previous ? previous.sequence + 1 : 0)) invalidMigrationBridge("checkpoint sequence");
      const batch = await this.#begin(next.scope, previous, signal);
      empty(await this.#call({ action: "checkpoint", batch: batch.handle, next, writes }, signal));
      this.#batch = undefined;
    });
  }

  async readFrame(scope: ProjectMigrationScope, reference: RecordRef, signal?: AbortSignal) {
    const ref = record(reference);
    let bytes: Uint8Array | undefined;
    for await (const part of this.#read(this.#binding(scope), { ref }, MAX_PROJECT_RECORD_FRAME_BYTES, signal)) {
      bytes ??= new Uint8Array(part.total);
      bytes.set(part.bytes, part.next - part.bytes.length);
    }
    if (!bytes) invalidMigrationBridge("missing frame");
    verifyProjectRecordFrame(bytes, ref);
    return bytes;
  }

  async workflowRef(scope: ProjectMigrationScope, address: Hash, signal?: AbortSignal) {
    hash(address);
    const ref = record(await this.#call({ action: "workflowRef", binding: this.#binding(scope), hash: address }, signal), 10);
    if (ref.hash !== address) invalidMigrationBridge("workflow hash binding");
    return ref;
  }

  async basePage(scope: ProjectMigrationScope, coords: MigrationBridgeCoords, signal?: AbortSignal) {
    const value = await this.#call({ action: "basePage", binding: this.#binding(scope), coords: point(coords) }, signal);
    return value === null ? null : record(value, 3);
  }

  async *basePages(scope: ProjectMigrationScope, signal?: AbortSignal) {
    const binding = this.#binding(scope);
    let after: Point | null = null;
    for (;;) {
      const rows = await this.#call({ action: "basePages", binding, after }, signal);
      if (!Array.isArray(rows) || rows.length > indexPageSize) invalidMigrationBridge("page scan");
      for (const value of rows) {
        signal?.throwIfAborted();
        const row = page(value);
        const current = point(row);
        if (after && !strictlyAfter(current, after)) invalidMigrationBridge("page scan order");
        after = current;
        yield row;
      }
      if (rows.length < indexPageSize) return;
    }
  }

  async node(scope: ProjectMigrationScope, position: number, signal?: AbortSignal) {
    if (!integer(position)) invalidMigrationBridge("node position");
    return node(await this.#call({ action: "node", binding: this.#binding(scope), position }, signal), position);
  }

  async hasNode(scope: ProjectMigrationScope, id: string, signal?: AbortSignal) {
    identity(id);
    return bool(await this.#call({ action: "hasNode", binding: this.#binding(scope), id }, signal));
  }

  async markerPosition(scope: ProjectMigrationScope, marker: string, signal?: AbortSignal) {
    identity(marker);
    const value = await this.#call({ action: "markerPosition", binding: this.#binding(scope), marker }, signal);
    if (value !== null && !integer(value, 1)) invalidMigrationBridge("marker position");
    return value;
  }

  async asset(scope: ProjectMigrationScope, offset: number, signal?: AbortSignal) {
    if (!integer(offset)) invalidMigrationBridge("asset offset");
    return asset(await this.#call({ action: "asset", binding: this.#binding(scope), offset }, signal), offset);
  }

  async *sideRows(scope: ProjectMigrationScope, domain: "legacy" | "retained", signal?: AbortSignal) {
    const binding = this.#binding(scope);
    const ready = await this.progress(scope, signal);
    if (ready?.boundary.phase !== "ready") invalidMigrationBridge("ready boundary");
    const { sequence } = ready;
    if (domain === "retained") {
      while (!bool(await this.#call({ action: "prepareSides", binding, sequence }, signal))) signal?.throwIfAborted();
    }
    let after: SideKey | null = null;
    for (;;) {
      const page = await this.#call({ action: "sideRows", binding, sequence, domain, after }, signal);
      if (!fields(page, ["rows", "more"]) || !Array.isArray(page.rows) || page.rows.length > indexPageSize ||
          typeof page.more !== "boolean" || (page.more && page.rows.length === 0)) invalidMigrationBridge("side scan");
      for (const value of page.rows) {
        signal?.throwIfAborted();
        const row = sideRow(value);
        if (after) {
          const storeOrder = compareBytes(migrationBridgeEncoder.encode(row.store), migrationBridgeEncoder.encode(after[0]));
          const idOrder = compareBytes(migrationBridgeEncoder.encode(row.id), migrationBridgeEncoder.encode(after[1]));
          if (storeOrder < 0 || (storeOrder === 0 && idOrder <= 0)) invalidMigrationBridge("side scan order");
        }
        after = [row.store, row.id];
        yield row;
      }
      if (!page.more) return;
    }
  }

  async switchAuthority(progress: ProjectMigrationProgress, claimed: ProjectMigrationProof, signal?: AbortSignal) {
    this.#binding(progress.scope);
    validProgress(progress, claimed.scope);
    proof(claimed, this.#projectId);
    const committed = proof(await this.#call({ action: "switch", progress, proof: claimed }, signal), this.#projectId);
    if (!equalJson(committed, claimed)) invalidMigrationBridge("switch receipt binding");
  }
}

/** Explicit migration-only adapter for a native session already bound to this project. */
export function createProjectMigrationBridgeAdapter(projectId: string, options: ProjectMigrationBridgeOptions = {}): ProjectMigrationAdapter {
  return new DesktopMigrationAdapter(projectId, options);
}

export function openProjectMigrationBridge(projectId: string, options: ProjectMigrationBridgeOptions & { signal?: AbortSignal } = {}) {
  return openProjectMigration(createProjectMigrationBridgeAdapter(projectId, options), projectId, options.signal);
}

type Page = ProjectRecordRef<3>;
type Axis = "x" | "y" | "z";
const axes = ["x", "y", "z"] as const;
const residentRefs = 512;
const pageBatchSize = 64;
type Pages = {
  write(row: ProjectRecordPageObservation): Promise<void>;
  read(keys: readonly ProjectRecordPageKey[]): Promise<(ProjectRecordPageObservation | undefined)[]>;
  flush(): Promise<void>;
};

function measurementCache(read: RecordReader, budget: number, signal?: AbortSignal) {
  const pages = new Map<string, { ref: Page; page: DecodedPage; entities: number; bytes: number; bounds: ReturnType<typeof localBounds> }>();
  const faces = new Map<string, number>();
  let bytes = 0;
  async function load(ref: Page) {
    const found = pages.get(ref.hash);
    if (found) {
      if (!sameRecordRef(ref, found.ref)) throw new Error("Invalid migration page address.");
      pages.delete(ref.hash);
      pages.set(ref.hash, found);
      return found;
    }
    const { page, entityBytes: entities, rawBytes } = await decodePage(ref, read);
    const entry = { ref, page, entities, bounds: localBounds(page),
      bytes: rawBytes + 2 * (SCENE_PAGE_VOLUME + page.palette.reduce((length, state) => length + state.length, 0)) };
    if (entry.bytes <= budget) {
      while (pages.size >= 256 || bytes + entry.bytes > budget) {
        const oldest = pages.keys().next().value!;
        bytes -= pages.get(oldest)!.bytes;
        pages.delete(oldest);
      }
      pages.set(ref.hash, entry);
      bytes += entry.bytes;
    }
    return entry;
  }
  return {
    load,
    async faces(page: DecodedPage, ref: Page, neighbors: readonly (Page | null)[]) {
      const key = [ref, ...neighbors].map(address => address && [address.hash, address.rawBytes].join(":")).join("/");
      const known = faces.get(key);
      if (known !== undefined) return known;
      const halo = [];
      for (const [direction, neighbor] of neighbors.entries()) {
        halo.push(neighbor && readPlane((await load(neighbor)).page, direction ^ 1));
      }
      const measured = countProjectRecordPageFaces(page, halo, signal);
      if (faces.size >= 4096) faces.delete(faces.keys().next().value!);
      faces.set(key, measured);
      return measured;
    },
  };
}

function includePageBounds(min: Record<Axis, number>, max: Record<Axis, number>, coords: ScenePageCoords,
  page: ReturnType<typeof localBounds>) {
  const origin = scenePagePosition(coords, 0);
  const size = [historicalProjectSize.width, historicalProjectSize.height, historicalProjectSize.length];
  for (const [index, axis] of axes.entries()) {
    const low = origin[axis] + page.min[axis], high = origin[axis] + page.max[axis];
    if (!Number.isSafeInteger(origin[axis]) || origin[axis] < 0 || !Number.isSafeInteger(high) || high >= size[index]) {
      throw new Error("Migration page geometry is outside local project size.");
    }
    min[axis] = Math.min(min[axis], low);
    max[axis] = Math.max(max[axis], high);
  }
}

function neighborKeys(root: ProjectRecordRef<2>, coords: ScenePageCoords) {
  return VOXEL_DIRECTIONS.map(({ axis, sign }) => ({ root, coords: scenePageNeighbor(coords, axes[axis], sign) }));
}

function checkPageRow(row: ProjectRecordPageObservation | undefined, key: ProjectRecordPageKey) {
  if (!row) return null;
  if (!sameRecordRef(row.key.root, key.root) || scenePageKey(row.key.coords) !== scenePageKey(key.coords) || row.page?.type !== 3) {
    throw new Error("Invalid migration page index identity.");
  }
  return row.page;
}

/** Measure every immutable root, reusing only observations bound to identical pages and halos. */
export function migrationIndexGeometry(read: RecordReader, rows: Pages, signal?: AbortSignal, cacheBytes = 16 * 1024 ** 2) {
  const cached = measurementCache(read, cacheBytes, signal);
  return async (root: ProjectRecordRef<2>): Promise<ProjectIndexGeometry> => {
    const directory = () => createPageReader(read).readDirectory(root);
    const refs = new Map<string, Page>();
    const resident: PageDirectoryEntry[] = [];
    let pages = 0, liveBlocks = 0, entityBytes = 0, visibleFaces = 0;
    const min = { x: Infinity, y: Infinity, z: Infinity }, max = { x: -1, y: -1, z: -1 };
    for await (const { px, py, pz, page } of directory()) {
      signal?.throwIfAborted();
      const coords = { px, py, pz };
      const ref = page as Page;
      ++pages;
      if (pages <= residentRefs) {
        refs.set(scenePageKey(coords), ref);
        resident.push({ ...coords, page });
      }
      await rows.write({ key: { root, coords }, page: ref });
    }
    if (pages > residentRefs) await rows.flush();
    const pending: PageDirectoryEntry[] = [];
    async function measureBatch() {
      const keys = pending.flatMap(entry => neighborKeys(root, entry));
      const neighbors = pages <= residentRefs ? keys.map(key => refs.get(scenePageKey(key.coords)) ?? null) :
        (await rows.read(keys)).map((row, index) => checkPageRow(row, keys[index]));
      for (const [index, entry] of pending.entries()) {
        signal?.throwIfAborted();
        const ref = entry.page as Page;
        const { page, entities, bounds } = await cached.load(ref);
        includePageBounds(min, max, entry, bounds);
        liveBlocks += page.nonEmptyCount;
        entityBytes += entities;
        visibleFaces += await cached.faces(page, ref, neighbors.slice(index * VOXEL_DIRECTIONS.length, (index + 1) * VOXEL_DIRECTIONS.length));
      }
      pending.length = 0;
    }
    for await (const entry of pages <= residentRefs ? resident : directory()) {
      pending.push(entry);
      if (pending.length === pageBatchSize) await measureBatch();
    }
    if (pending.length) await measureBatch();
    if (![pages, liveBlocks, visibleFaces, entityBytes].every(Number.isSafeInteger)) throw new RangeError("Migration geometry counter overflow.");
    return { geometry: { pages, liveBlocks, entityBytes, visibleFaces }, bounds: pages ? { min, max } : null };
  };
}

export type MigrationRoot = { owner: string; count: number };
export type MigrationRow = {
  projectId: string; gc: MigrationRoot; progress: ProjectMigrationProgress; pending?: MigrationRoot;
  publication?: { authority: "v3"; proof: ProjectMigrationProof; sideOwner: string };
};
export type IndexRow<T> = { key: IDBValidKey; value: T };
const fenceKey = ["migrationDatabaseFence"];
const sourceStores = ["projects", "workflowRuns", s.indexes, s.migrations, s.heads] as const;
export function migrationError(field: string): never { throw new Error("Invalid project IndexedDB migration " + field); }

export function sameMigrationValue(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined || a === null || b === null) return a === b;
  return sameJson(a, b);
}

export function migrationRange(prefix: IDBValidKey[], after?: IDBValidKey) {
  return IDBKeyRange.bound(after === undefined ? prefix : [...prefix, after], [...prefix, []], after !== undefined, true);
}

export function shadowKey(owner: string, kind: string, ...key: IDBValidKey[]): IDBValidKey[] {
  return ["migrationShadow", owner, kind, ...key];
}

export function sourceFence(db: IDBDatabase): Promise<string> {
  return recordTx(db, [s.indexes], "readwrite", (work, done) => {
    const existing = work.get<IndexRow<string>>(s.indexes, fenceKey);
    work.after([existing], () => {
      if (existing.result) {
        if (typeof existing.result.value !== "string" || !existing.result.value) migrationError("database fence");
        return done(existing.result.value);
      }
      const value = crypto.randomUUID();
      work.table(s.indexes).add({ key: fenceKey, value });
      done(value);
    });
  });
}

export function readMigrationSource(work: RecordWork, projectId: string,
  done: (stamp: LegacySourceStamp, migration: MigrationRow | undefined) => void) {
  const { transaction } = work;
  const runs = transaction.objectStore("workflowRuns");
  const project = transaction.objectStore("projects").get(projectId);
  const row = runs.get(projectId);
  const version = versionCursor(runs, projectId);
  const guard = runs.index(guardIndex).openKeyCursor(migrationRange([projectId]));
  const v3 = work.get(s.heads, projectId);
  const migration = work.get<MigrationRow>(s.migrations, projectId);
  const fence = work.get<IndexRow<string>>(s.indexes, fenceKey);
  work.after([project, row, version, guard, v3, migration, fence], () => {
    if (!fence.result?.value) migrationError("missing database fence");
    if ((version.result && version.result.primaryKey !== projectId) ||
        (guard.result && guard.result.primaryKey !== projectId)) migrationError("workflow index owner");
    const run = { primaryKey: row.result === undefined ? null : projectId, byProjectVersion: version.result?.key ?? null, byReplayGuard: guard.result?.key ?? null,
      ...(row.result !== undefined && { row: row.result }) } as LegacyRunIndexes;
    const authority = v3.result === undefined && migration.result?.publication === undefined ? "v2" : "other";
    done({ sourceKey: fence.result.value, authority, head: project.result, run }, migration.result);
  });
}

export function assertMigrationScope(scope: ProjectMigrationScope, stamp: LegacySourceStamp) {
  const identity = legacySourceIdentity(scope.projectId, stamp);
  if (identity.binding !== scope.binding || !sameMigrationValue(expectedV2(identity.head), scope.expected)) {
    throw new StaleLegacyProjectSource(scope.projectId);
  }
  return identity;
}

export function assertMigrationProgress(row: MigrationRow | undefined, progress: ProjectMigrationProgress): MigrationRow {
  if (!row || row.projectId !== progress.scope.projectId || row.publication ||
      !sameMigrationValue(row.progress, progress)) throw new StaleLegacyProjectSource(progress.scope.projectId);
  return row;
}

/** Version 2 writers cannot reopen after this database's versionchange closes them. */
export function migrationSource(db: IDBDatabase, projectId: string): LegacyProjectSource {
  const readLegacy = (store: string, id: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    return recordTx<unknown>(db, [store], "readonly", (work, done) => {
      const request = work.transaction.objectStore(store).get(id);
      work.after([request], () => done(request.result));
    });
  };
  return {
    readStamp(id, signal) {
      if (id !== projectId) migrationError("source project");
      signal?.throwIfAborted();
      return recordTx(db, sourceStores, "readonly", (work, done) => {
        readMigrationSource(work, projectId, stamp => done(stamp));
      });
    },
    readBase: (id, signal) => readLegacy("projectBases", id, signal),
    readEdit: (id, signal) => readLegacy("projectEdits", id, signal),
    readPayload: (id, signal) => readLegacy("projectPayloads", id, signal),
  };
}

export function readReverseEditBatch(db: IDBDatabase, first: string, count: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return recordTx(db, ["projectEdits"], "readonly", (work, done:
    (value: ReadonlyMap<string, ReturnType<typeof legacyReverseEdit>>) => void) => {
    const table = work.transaction.objectStore("projectEdits");
    const rows = new Map<string, ReturnType<typeof legacyReverseEdit>>();
    function next(id: string) {
      const request = table.get(id);
      work.after([request], () => {
        signal?.throwIfAborted();
        const row = legacyReverseEdit(request.result);
        if (rows.has(id)) migrationError("cyclic legacy edit path");
        rows.set(id, row);
        if (row.parent === null || rows.size === count) done(rows);
        else next(row.parent);
      });
    }
    next(first);
  });
}

/** Keep only compact edits from the indexed window. Large rows still use the ordinary point reader. */
export function readLegacyEditBatch(db: IDBDatabase, ids: readonly string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (ids.length > 32) migrationError("legacy edit read window");
  return recordTx<ReadonlyMap<string, ProjectEdit>>(db, ["projectEdits"], "readonly", (work, done) => {
    const table = work.transaction.objectStore("projectEdits");
    const rows = new Map<string, ProjectEdit>();
    function next(index: number) {
      if (index === ids.length) return done(rows);
      const id = ids[index];
      const request = table.get(id);
      work.after([request], () => {
        signal?.throwIfAborted();
        const row: ProjectEdit | undefined = request.result;
        if (row && row.workflow === undefined && Array.isArray(row.partChanges) && !row.partChanges.length &&
            Array.isArray(row.blocks) && row.blocks.length <= 32 && row.blocks.every(block =>
              block?.entity === undefined && typeof block?.state === "string" && block.state.length <= 512)) {
          assertProjectEdit(row);
          rows.set(id, row);
        }
        next(index + 1);
      });
    }
    next(0);
  });
}

type EditIdentity = Pick<ProjectEdit, "baseId" | "nodeId" | "parent" | "position"> & { title: NonNullable<ProjectEdit["meta"]>["title"] };

/** Revalidate each legacy edit for cutover while retaining only the fields compared to its v3 node. */
export function readLegacyEditIdentities(db: IDBDatabase, ids: readonly string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  return recordTx<EditIdentity[]>(db, ["projectEdits"], "readonly", (work, done) => {
    const table = work.transaction.objectStore("projectEdits");
    const rows: EditIdentity[] = [];
    function next() {
      if (rows.length === ids.length) return done(rows);
      const request = table.get(ids[rows.length]);
      work.after([request], () => {
        signal?.throwIfAborted();
        const row: unknown = request.result;
        assertProjectEdit(row);
        const { baseId, nodeId, parent, position } = row;
        rows.push({ baseId, nodeId, parent, position, title: row.meta?.title });
        next();
      });
    }
    next();
  });
}

/** The version index already exists in v2. Preserve its persisted version and the logical run. */
export function backfillMigrationGuard(db: IDBDatabase, projectId: string, signal?: AbortSignal): Promise<void> {
  return recordTx(db, sourceStores, "readwrite", (work, done) => {
    readMigrationSource(work, projectId, stamp => {
      signal?.throwIfAborted();
      if (stamp.authority === "other") throw new StaleLegacyProjectSource(projectId);
      const legacy = legacySourceIdentity(projectId, stamp);
      if (!legacy.needsReplayGuardBackfill) return done();
      const runs = work.transaction.objectStore("workflowRuns");
      const put = runs.put(indexWorkflowRow("workflowRuns", stamp.run.row));
      work.after([put], () => {
        readMigrationSource(work, projectId, updated => {
          const current = legacySourceIdentity(projectId, updated);
          if (current.binding !== legacy.binding || current.needsReplayGuardBackfill) migrationError("workflow guard backfill");
          done();
        });
      });
    });
  });
}

export function migrationScopeRow(row: MigrationRow | undefined, projectId: string, binding: Hash): MigrationRow {
  if (!row || row.projectId !== projectId || row.progress.scope.binding !== binding || row.publication) {
    throw new StaleLegacyProjectSource(projectId);
  }
  return row;
}

const shadowStores = [...sourceStores, s.counters, s.memberships, s.retention] as const;
type ProvisionalRoot = MigrationRoot & { key: string; purpose: "extension" };
type ShadowCoords = Pick<PageDirectoryEntry, "px" | "py" | "pz">;
const coordinates = ({ px, py, pz }: ShadowCoords) => [px, py, pz];
export const newMigrationRoot = (): MigrationRoot => ({ owner: crypto.randomUUID(), count: 0 });

function provisional(root: MigrationRoot): ProvisionalRoot {
  return { ...root, key: migrationProvisionalKey(root.owner), purpose: "extension" };
}

/** The old root and its provisional successor remain visible to GC up to this transaction. */
export function retireMigrationShadow(work: RecordWork, row: MigrationRow) {
  work.table(s.memberships).delete(memberRange(row.gc.owner));
  if (row.pending) retireProvisional(work, row.pending);
}

function retireProvisional(work: RecordWork, root: MigrationRoot) {
  work.table(s.memberships).delete(memberRange(root.owner));
  work.table(s.retention).delete(migrationProvisionalKey(root.owner));
}

function readProvisional(work: RecordWork, pending: MigrationRoot | undefined, done: () => void) {
  if (!pending) return done();
  const root = work.get<ProvisionalRoot>(s.retention, migrationProvisionalKey(pending.owner));
  work.after([root], () => {
    if (!sameMigrationValue(root.result, provisional(pending))) migrationError("provisional retention");
    done();
  });
}

function linkScratch(db: IDBDatabase, projectId: string): LegacyPathScratch {
  return {
    put(binding, link, signal) {
      return recordTx(db, sourceStores, "readwrite", (work, done) => {
        readMigrationSource(work, projectId, (stamp, migration) => {
          const row = migrationScopeRow(migration, projectId, binding);
          assertMigrationScope(row.progress.scope, stamp);
          writeLinks(work, row.gc.owner, [link], signal, done);
        });
      });
    },
    get: (binding, position, signal) => shadowValue(db, projectId, binding, "link", [position], signal),
  };
}

function writeLinks(work: RecordWork, owner: string, links: readonly LegacyPathLink[], signal: AbortSignal | undefined, done: () => void) {
  const table = work.table(s.indexes);
  const reads = links.map(link => {
    const key = shadowKey(owner, "link", link.position);
    return { key, link, current: work.get<IndexRow<LegacyPathLink>>(s.indexes, key) };
  });
  work.after(reads.map(({ current }) => current), () => {
    signal?.throwIfAborted();
    for (const { key, link, current } of reads) {
      if (!current.result) table.add({ key, value: link });
      else if (!sameMigrationValue(current.result.value, link)) migrationError("conflicting legacy link");
    }
    done();
  });
}

function checkFrameBatch(frames: readonly Uint8Array[]) {
  if (frames.length > 64) migrationError("stage frame batch");
  const records = frames.map(frame => verifyProjectRecordFrame(frame));
  if (records.reduce((sum, { ref }) => sum + ref.rawBytes, 0) > MAX_V6_RECORD_BYTES) migrationError("stage byte batch");
  return [...new Map(records.map(record => [record.ref.hash, record])).values()];
}

function storeFrames(work: RecordWork, records: ReturnType<typeof checkFrameBatch>, root: MigrationRoot,
  shadowOwner: string, signal: AbortSignal | undefined, done: (count: number) => void) {
  const reads = records.map(({ ref, raw }) => ({ ref, raw, body: work.get<StoredRecord>(s.records, ref.hash),
    member: work.get<StoredMember>(s.memberships, [root.owner, ref.hash]),
    shadow: root.owner === shadowOwner ? undefined : work.get<StoredMember>(s.memberships, [shadowOwner, ref.hash]),
  }));
  work.after(reads.flatMap(({ body, member, shadow }) => [body, member, shadow]), () => {
    signal?.throwIfAborted();
    let count = root.count;
    for (const { ref, raw, body, member, shadow } of reads) {
      if (body.result && compareBytes(checkedRecord(body.result, ref), raw) !== 0) migrationError("pooled frame bytes");
      const known = shadow?.result ?? member.result;
      if (known) {
        if (!body.result || !sameRecordRef(known, ref)) migrationError("staged frame membership");
        continue;
      }
      if (!body.result) work.table(s.records).add({ ...ref, raw, insertId: crypto.randomUUID() } satisfies StoredRecord);
      work.table(s.memberships).add({ ...ref, owner: root.owner } satisfies StoredMember);
      count = bumpRecordCounter(count);
    }
    done(count);
  });
}

function shadowValue<T>(db: IDBDatabase, projectId: string, binding: string, kind: string, key: IDBValidKey[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  return recordTx<T | undefined>(db, [s.migrations, s.indexes], "readonly", (work, done) => {
    const read = work.get<MigrationRow>(s.migrations, projectId);
    work.after([read], () => {
      const { gc } = migrationScopeRow(read.result, projectId, binding);
      const requested = work.get<IndexRow<T>>(s.indexes, shadowKey(gc.owner, kind, ...key));
      work.after([requested], () => done(requested.result?.value));
    });
  });
}

function applyShadowIndexes(work: RecordWork, owner: string, writes: ProjectMigrationIndexWrites, done: () => void) {
  const table = work.table(s.indexes);
  for (const page of writes.basePages ?? []) table.put({ key: shadowKey(owner, "page", coordinates(page)), value: page });
  if (writes.asset) table.add({ key: shadowKey(owner, "asset", writes.asset.offset), value: writes.asset });
  const first = new Map<string, number>();
  for (const node of writes.nodes ?? (writes.node ? [writes.node] : [])) {
    table.add({ key: shadowKey(owner, "node", node.position), value: node });
    table.add({ key: shadowKey(owner, "nodeId", node.id), value: node.position });
    if (node.marker !== null && !first.has(node.marker)) first.set(node.marker, node.position);
  }
  const markers = Array.from(first, ([marker, position]) => {
    const key = shadowKey(owner, "marker", marker);
    return { key, position, prior: work.get<IndexRow<number>>(s.indexes, key) };
  });
  work.after(markers.map(({ prior }) => prior), () => {
    for (const { key, position, prior } of markers) {
      if (!prior.result) table.add({ key, value: position });
    }
    done();
  });
}

function promoteFrames(work: RecordWork, row: MigrationRow, signal: AbortSignal | undefined, done: (count: number) => void) {
  const pending = row.pending;
  if (!pending) return done(row.gc.count);
  const { owner, count: stagedCount } = pending;
  const members = work.table(s.memberships);
  let seen = 0;
  let count = row.gc.count;
  function next(after?: string) {
    const request = members.getAll(memberRange(owner, after), 64);
    work.after([request], () => {
      signal?.throwIfAborted();
      const items = request.result as StoredMember[];
      if (!items.length) {
        if (seen !== stagedCount) migrationError("stage member count");
        retireProvisional(work, { owner, count: stagedCount });
        return done(count);
      }
      const reads = items.map(item => {
        if (item.owner !== owner || typeof item.hash !== "string" || after !== undefined && item.hash <= after) {
          migrationError("stage member owner or address");
        }
        return work.get<StoredMember>(s.memberships, [row.gc.owner, item.hash]);
      });
      work.after(reads, () => {
        signal?.throwIfAborted();
        for (const [index, item] of items.entries()) {
          const existing = reads[index].result;
          if (existing) {
            if (!sameRecordRef(existing, item)) migrationError("shadow member identity");
          } else {
            members.add({ ...item, owner: row.gc.owner } satisfies StoredMember);
            count = bumpRecordCounter(count);
          }
        }
        seen += items.length;
        next(items.at(-1)!.hash);
      });
    });
  }
  readProvisional(work, pending, () => next());
}

export class MigrationShadow {
  readonly scratch: LegacyPathScratch;
  readonly db: IDBDatabase;
  readonly projectId: string;

  constructor(db: IDBDatabase, projectId: string) {
    this.db = db;
    this.projectId = projectId;
    this.scratch = linkScratch(db, projectId);
  }

  async progress(scope: ProjectMigrationScope, signal?: AbortSignal) {
    signal?.throwIfAborted();
    return recordTx<ProjectMigrationProgress | null>(this.db, sourceStores, "readonly", (work, done) => {
      readMigrationSource(work, this.projectId, (stamp, row) => {
        assertMigrationScope(scope, stamp);
        done(row?.progress.scope.binding === scope.binding ? row.progress : null);
      });
    });
  }

  stage(progress: ProjectMigrationProgress, frames: readonly Uint8Array[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (frames.length === 0) migrationError("stage frame batch");
    const records = checkFrameBatch(frames);
    return recordTx<void>(this.db, [...shadowStores, s.records], "readwrite", (work, done) => {
      readMigrationSource(work, this.projectId, (stamp, current) => {
        assertMigrationScope(progress.scope, stamp);
        const row = assertMigrationProgress(current, progress);
        const root = row.pending ?? newMigrationRoot();
        readProvisional(work, row.pending, () => {
          const counters = counterRequest(work);
          work.after([counters], () => storeFrames(work, records, root, row.gc.owner, signal, count => {
            if (count !== root.count) {
              const pending = { owner: root.owner, count };
              work.table(s.retention).put(provisional(pending));
              work.table(s.migrations).put({ ...row, pending } satisfies MigrationRow);
              advanceRecordCounters(work, recordCounters(counters.result), { roots: true });
            }
            done();
          }));
        });
      });
    });
  }

  checkpoint(previous: ProjectMigrationProgress | null, next: ProjectMigrationProgress,
    writes: ProjectMigrationIndexWrites, signal?: AbortSignal, frames: readonly Uint8Array[] = [], links: readonly LegacyPathLink[] = []) {
    const { scope } = next;
    if (this.projectId !== scope.projectId || next.sequence !== (previous ? previous.sequence + 1 : 0) ||
        previous && !sameMigrationValue(previous.scope, scope)) migrationError("checkpoint sequence");
    const records = checkFrameBatch(frames);
    const tables = records.length ? [...shadowStores, s.records] : shadowStores;
    return recordTx<void>(this.db, tables, "readwrite", (work, done) => {
      readMigrationSource(work, this.projectId, (stamp, existing) => {
        signal?.throwIfAborted();
        assertMigrationScope(scope, stamp);
        if (!previous && existing?.progress.scope.binding === scope.binding) throw new StaleLegacyProjectSource(this.projectId);
        const row = previous ? assertMigrationProgress(existing, previous) :
          { projectId: this.projectId, gc: newMigrationRoot(), progress: next };
        if (!previous && existing) retireMigrationShadow(work, existing);
        const counters = counterRequest(work);
        work.after([counters], () => promoteFrames(work, row, signal, count => {
          storeFrames(work, records, { owner: row.gc.owner, count }, row.gc.owner, signal, total =>
            writeLinks(work, row.gc.owner, links, signal, () => {
              applyShadowIndexes(work, row.gc.owner, writes, () => {
                signal?.throwIfAborted();
                work.table(s.migrations).put({ projectId: row.projectId, progress: next, gc: { owner: row.gc.owner, count: total } } satisfies MigrationRow);
                advanceRecordCounters(work, recordCounters(counters.result), { roots: true });
                done();
              });
            }));
        }));
      });
    });
  }

  record(scope: ProjectMigrationScope, hash: string, expected: RecordRef | null, signal?: AbortSignal) {
    signal?.throwIfAborted();
    return recordTx<{ header: RecordRef; raw: Uint8Array }>(this.db, [s.migrations, s.memberships, s.records], "readonly", (work, done) => {
      const migration = work.get<MigrationRow>(s.migrations, this.projectId);
      work.after([migration], () => {
        const { gc } = migrationScopeRow(migration.result, this.projectId, scope.binding);
        readShadowRecord(work, gc.owner, hash, expected, done);
      });
    });
  }

  async *verifiedInventory(scope: ProjectMigrationScope, owner: string, signal?: AbortSignal) {
    let after: string | undefined;
    for (;;) {
      signal?.throwIfAborted();
      const refs = await recordTx<RecordRef[]>(this.db, [s.migrations, s.memberships, s.records], "readonly", (work, done) => {
        const migration = work.get<MigrationRow>(s.migrations, this.projectId);
        work.after([migration], () => {
          const { gc } = migrationScopeRow(migration.result, this.projectId, scope.binding);
          if (gc.owner !== owner) migrationError("shadow inventory owner");
          const page = work.table(s.memberships).getAll(memberRange(owner, after), 64);
          work.after([page], () => {
            let bytes = 0;
            const batch: RecordRef[] = [];
            for (const { owner: memberOwner, type, hash, rawBytes } of page.result as StoredMember[]) {
              if (memberOwner !== owner || typeof hash !== "string" || hash <= (batch.at(-1)?.hash ?? after ?? "")) {
                migrationError("shadow inventory order or owner");
              }
              checkRecordRawLength(type, rawBytes);
              if (batch.length && bytes + rawBytes > MAX_V6_RECORD_BYTES) break;
              bytes += rawBytes;
              batch.push({ type, hash, rawBytes });
            }
            const bodies = batch.map(ref => work.get<StoredRecord>(s.records, ref.hash));
            work.after(bodies, () => {
              signal?.throwIfAborted();
              batch.forEach((ref, index) => checkedRecord(bodies[index].result, ref));
              done(batch);
            });
          });
        });
      });
      if (!refs.length) return;
      yield* refs;
      after = refs.at(-1)!.hash;
    }
  }

  records(scope: ProjectMigrationScope, refs: readonly RecordRef[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    return recordTx<Uint8Array[]>(this.db, [s.migrations, s.memberships, s.records], "readonly", (work, done) => {
      const migration = work.get<MigrationRow>(s.migrations, this.projectId);
      work.after([migration], () => {
        const { gc } = migrationScopeRow(migration.result, this.projectId, scope.binding);
        readScopedBatch(work, gc.owner, refs, records => {
          signal?.throwIfAborted();
          done(records);
        });
      });
    });
  }

  async frame(scope: ProjectMigrationScope, ref: RecordRef, signal?: AbortSignal) {
    const { raw } = await this.record(scope, ref.hash, ref, signal);
    return encodeProjectRecordFrame({ type: ref.type, raw, codec: 0 }).frame;
  }

  value<T>(scope: ProjectMigrationScope, kind: string, key: IDBValidKey, signal?: AbortSignal) {
    return shadowValue<T>(this.db, this.projectId, scope.binding, kind, [key], signal);
  }

  values<T>(scope: ProjectMigrationScope, kind: "link" | "node", keys: readonly number[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!keys.length) return Promise.resolve([]);
    const ordered = [...new Set(keys)].sort((left, right) => left - right);
    const ranges: { first: number; last: number }[] = [];
    for (const key of ordered) {
      if (!Number.isSafeInteger(key) || key < 1) migrationError("shadow ordinal");
      const tail = ranges.at(-1);
      if (tail && tail.last + 1 === key) tail.last = key;
      else ranges.push({ first: key, last: key });
    }
    return recordTx<(T | undefined)[]>(this.db, [s.migrations, s.indexes], "readonly", (work, done) => {
      const migration = work.get<MigrationRow>(s.migrations, this.projectId);
      work.after([migration], () => {
        const { gc } = migrationScopeRow(migration.result, this.projectId, scope.binding);
        const index = work.table(s.indexes);
        const requests = ranges.map(({ first, last }) => index.getAll(
          IDBKeyRange.bound(shadowKey(gc.owner, kind, first), shadowKey(gc.owner, kind, last)), last - first + 1,
        ));
        work.after(requests, () => {
          signal?.throwIfAborted();
          const values = new Map<number, T>();
          for (const { result } of requests) for (const { key, value } of result as IndexRow<T>[]) {
            if (!Array.isArray(key) || key.length !== 4 || key[0] !== "migrationShadow" || key[1] !== gc.owner ||
                key[2] !== kind || typeof key[3] !== "number" || !Number.isSafeInteger(key[3]) || values.has(key[3])) {
              migrationError("shadow ordinal key");
            }
            values.set(key[3], value);
          }
          done(keys.map(key => values.get(key)));
        });
      });
    });
  }

  async *basePages(scope: ProjectMigrationScope, signal?: AbortSignal): AsyncGenerator<PageDirectoryEntry> {
    let after: number[] | undefined;
    for (;;) {
      signal?.throwIfAborted();
      const page = await recordTx<IndexRow<PageDirectoryEntry>[]>(this.db, [s.migrations, s.indexes], "readonly", (work, done) => {
        const migration = work.get<MigrationRow>(s.migrations, this.projectId);
        work.after([migration], () => {
          const { gc } = migrationScopeRow(migration.result, this.projectId, scope.binding);
          // The coordinate tuple is an array, so use a two-dimensional array as the upper sentinel.
          const prefix = shadowKey(gc.owner, "page");
          const range = IDBKeyRange.bound(after ? [...prefix, after] : prefix, [...prefix, [[]]], !!after, true);
          const request = work.table(s.indexes).getAll(range, 128);
          work.after([request], () => done(request.result));
        });
      });
      for (const row of page) {
        after = coordinates(row.value);
        if (indexedCoords(row.key).some((at, index) => at !== after![index])) migrationError("base page index");
        yield row.value;
      }
      if (page.length < 128) return;
    }
  }

  async basePage(scope: ProjectMigrationScope, coords: ShadowCoords, signal?: AbortSignal) {
    return (await this.value<PageDirectoryEntry>(scope, "page", coordinates(coords), signal))?.page ?? null;
  }

  async node(scope: ProjectMigrationScope, position: number, signal?: AbortSignal) {
    return await this.value<ProjectMigrationNode>(scope, "node", position, signal) ?? null;
  }

  async asset(scope: ProjectMigrationScope, offset: number, signal?: AbortSignal) {
    return await this.value<ProjectMigrationAsset>(scope, "asset", offset, signal) ?? null;
  }
}

function readScopedBatch(work: RecordWork, owner: string, refs: readonly RecordRef[], done: (records: Uint8Array[]) => void) {
  if (!refs.length) return done([]);
  let remaining = refs.length;
  const records: Uint8Array[] = [];
  for (const [index, ref] of refs.entries()) readShadowRecord(work, owner, ref.hash, ref, ({ raw }) => {
    records[index] = raw;
    if (--remaining === 0) done(records);
  });
}

function readShadowRecord(work: RecordWork, owner: string, hash: string, expected: RecordRef | null,
  done: (value: { header: RecordRef; raw: Uint8Array }) => void) {
  const member = work.get<StoredMember>(s.memberships, [owner, hash]);
  const body = work.get<StoredRecord>(s.records, hash);
  work.after([member, body], () => {
    const row = member.result;
    if (!row || row.owner !== owner || row.hash !== hash || expected && !sameRecordRef(row, expected)) {
      migrationError("unscoped frame");
    }
    const { type, rawBytes } = row;
    const header = { type, hash, rawBytes };
    done({ header, raw: checkedRecord(body.result, header) });
  });
}

function indexedCoords(key: IDBValidKey) {
  if (!Array.isArray(key) || !Array.isArray(key[3]) || key[3].length !== 3) migrationError("base page key");
  return key[3];
}

const projectIndexed = ["agentReceipts", "workflowArchives", "workflowReceipts", "workflowViews"] as const;
const owned = [...projectIndexed, "workflowRuns", "guidanceDrafts", "projectCommitReceipts", "projectCreationReceipts"] as const;
export const migrationSideStores = [...owned, "skillBlobs", "skillHeads"] as const;
type SideStore = typeof migrationSideStores[number];
type SideValue = Record<string, unknown>;
type SideCopy = ProjectMigrationSideRow & { store: SideStore; value: SideValue };
type SideCheckpoint = { store: number; after?: string };
const creationCheckpoint = ["migrationLegacyCreationCursor"];
const creationPrefix = (id: string) => ["migrationLegacyCreation", id];
const batchSize = 16;
const sidesEncoder = new TextEncoder();

function object(value: unknown): SideValue {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) migrationError("side object");
  return value as SideValue;
}

function text(value: unknown) {
  if (typeof value !== "string" || !value || /[\uD800-\uDFFF]/u.test(value)) migrationError("side key");
  return value;
}

function hashText(value: unknown) {
  const hash = text(value);
  if (!/^[0-9a-f]{64}$/u.test(hash)) migrationError("side hash");
  return hash;
}

function hexText(value: string) {
  return Array.from(sidesEncoder.encode(text(value)), byte => byte.toString(16).padStart(2, "0")).join("");
}

const sideKey = (owner: string, store: string, id: string) => shadowKey(owner, "side", hexText(store) + "!" + hexText(id));

function bytesBase64(bytes: Uint8Array) {
  let result = "";
  for (let offset = 0; offset < bytes.length; offset += 0x6000) {
    result += btoa(String.fromCharCode(...bytes.subarray(offset, offset + 0x6000)));
  }
  return result;
}

function stableSide(value: unknown, depth = 0): unknown {
  if (depth > 128) migrationError("side depth");
  if (value instanceof Uint8Array) return { $type: "Uint8Array", base64: bytesBase64(value) };
  if (Array.isArray(value)) return value.map(item => stableSide(item, depth + 1));
  if (value === null || typeof value === "string" || typeof value === "boolean" ||
      typeof value === "number" && Number.isFinite(value)) return value;
  const fields = object(value);
  if (Object.hasOwn(fields, "$type")) migrationError("side binary tag");
  return Object.fromEntries(Object.keys(fields).sort().filter(key => fields[key] !== undefined)
    .map(key => [key, stableSide(fields[key], depth + 1)]));
}

function sideDigest(store: SideStore, value: SideValue) {
  const logical = { ...value };
  if (store === "workflowRuns") {
    if (logical.archiveKey !== Number(logical.archived === true)) migrationError("side replay projection");
    delete logical.archiveKey;
  }
  if (store === "guidanceDrafts") {
    const expected = [...new Set(guidancePins(logical).filter(pin => !isBuiltinSkillId(pin.id)).map(pin => pin.hash))].sort();
    if (!Array.isArray(logical.pinnedHashes) || JSON.stringify([...logical.pinnedHashes].sort()) !== JSON.stringify(expected)) {
      migrationError("guidance pin projection");
    }
    delete logical.pinnedHashes;
  }
  return sha256Hex(sidesEncoder.encode(JSON.stringify(stableSide(logical))));
}

function guidancePins(draft: SideValue) {
  return Object.values(object(draft.nodes)).flatMap(node => {
    const { skills } = object(node);
    if (!Array.isArray(skills)) migrationError("guidance skills");
    return skills.map(value => {
      const pin = object(value);
      return { id: text(pin.skillId), hash: hashText(pin.contentHash), name: text(pin.name) };
    });
  });
}

function sideIdentity(store: SideStore, projectId: string, id: string, value: SideValue) {
  if (store === "skillHeads" || store === "skillBlobs") {
    if (value[store === "skillHeads" ? "skillId" : "contentHash"] !== id) migrationError("skill identity");
    hashText(value.contentHash);
    if (store === "skillBlobs") checkedSkill(value, id);
    else if (isBuiltinSkillId(id)) migrationError("stored builtin skill head");
    return;
  }
  if (store === "projectCreationReceipts") {
    if (value.opId !== id || object(value.receipt).projectId !== projectId) migrationError("creation receipt owner");
    hashText(value.requestDigest);
    return;
  }
  if (store === "guidanceDrafts") {
    if (value.projectId !== id || id !== projectId) migrationError("guidance owner");
    checkedDraft(value as GuidanceDraftRow, projectId);
    return;
  }
  if (value.id !== id) migrationError("side primary identity");
  if (store === "agentReceipts") {
    const receipt = object(value.receipt);
    if (receipt.projectId !== projectId || id !== JSON.stringify([projectId, receipt.windowSessionId, receipt.operationId])) {
      migrationError("agent receipt owner");
    }
  } else if (store === "projectCommitReceipts") {
    if (value.projectId !== projectId || id !== projectReceiptId(projectId, text(value.opId))) migrationError("commit receipt owner");
    hashText(value.requestDigest);
  } else if (store === "workflowViews") {
    const key: unknown = JSON.parse(id);
    if (!Array.isArray(key) || key.length !== 4 || key[0] !== projectId ||
        id !== workflowViewKey(projectId, text(key[1]), text(key[2]), text(key[3])) ||
        value.projectId !== projectId || !isWorkflowPng(value.image)) migrationError("workflow view owner");
  } else {
    if (object(value.run).projectId !== projectId || !workflowGuardOf(value)) migrationError("workflow side owner");
    if (store === "workflowRuns" && id !== projectId) migrationError("run slot");
    if (store === "workflowArchives" && (value.archived !== true || object(value.run).runId !== id)) migrationError("archive slot");
    if (store === "workflowReceipts") {
      const key: unknown = JSON.parse(id);
      if (!Array.isArray(key) || key.length !== 2 || key[0] !== projectId || id !== projectReceiptId(projectId, text(key[1]))) {
        migrationError("workflow receipt key");
      }
      hashText(value.digest);
    }
  }
}

function copySide(store: SideStore, projectId: string, id: string, raw: unknown): SideCopy {
  const value = object(raw);
  sideIdentity(store, projectId, id, value);
  return { store, id, digest: sideDigest(store, value), value };
}

function legacySide(db: IDBDatabase, store: SideStore, id: string) {
  return recordTx<unknown>(db, [store], "readonly", (work, done) => {
    const request = work.transaction.objectStore(store).get(id);
    work.after([request], () => done(request.result));
  });
}

function scan(work: RecordWork, store: string, range?: IDBKeyRange, indexKey?: string) {
  const table = work.transaction.objectStore(store);
  return indexKey ? table.index(indexKey).openCursor(range) : table.openCursor(range);
}

function readPage(work: RecordWork, request: IDBRequest<IDBCursorWithValue | null>, after: string | undefined,
  done: (rows: [string, unknown][]) => void) {
  const rows: [string, unknown][] = [];
  const next = () => work.after([request], () => {
    const cursor = request.result;
    if (!cursor) return done(rows);
    const id = text(cursor.primaryKey);
    if (after !== undefined && id < after) cursor.continuePrimaryKey(cursor.key, after);
    else {
      if (id !== after) rows.push([id, cursor.value]);
      if (rows.length >= batchSize) return done(rows);
      cursor.continue();
    }
    next();
  });
  next();
}

function receiptRange(id: string) {
  const lower = JSON.stringify([id]).slice(0, -1) + ",";
  return IDBKeyRange.bound(lower, lower.slice(0, -1) + "-", false, true);
}

function isProjectIndexed(store: SideStore): store is typeof projectIndexed[number] {
  return projectIndexed.some(name => name === store);
}

/** v2 creation keys use their own namespace and have no project index. Project them once after the v2 write barrier. */
async function projectCreationKeys(db: IDBDatabase, signal?: AbortSignal) {
  for (;;) {
    signal?.throwIfAborted();
    const complete = await recordTx<boolean>(db, ["projectCreationReceipts", "projectCommitReceipts", s.indexes], "readwrite",
      (work, done) => {
        const request = work.get<IndexRow<string | null>>(s.indexes, creationCheckpoint);
        work.after([request], () => {
          const after = request.result?.value;
          if (after === null) return done(true);
          const range = after === undefined ? undefined : IDBKeyRange.lowerBound(after, true);
          readPage(work, scan(work, "projectCreationReceipts", range), undefined, rows => {
            signal?.throwIfAborted();
            const receipts = work.transaction.objectStore("projectCommitReceipts");
            const additions = rows.map(([id, raw]) => {
              const value = object(raw);
              const receipt = object(value.receipt);
              const owner = text(receipt.projectId);
              sideIdentity("projectCreationReceipts", owner, id, value);
              const ordinary = receipts.get(projectReceiptId(owner, text(receipt.opId)));
              return { id, owner, receipt, ordinary };
            });
            work.after(additions.map(row => row.ordinary), () => {
              for (const { id, owner, receipt, ordinary } of additions) {
                if (sideDigest("projectCommitReceipts", object(ordinary.result)) !== sideDigest("projectCommitReceipts", receipt)) {
                  migrationError("creation receipt binding");
                }
                writeIndex(work, [...creationPrefix(owner), hexText(id)], id);
              }
              const last = rows.length < batchSize ? null : rows.at(-1)![0];
              writeIndex(work, creationCheckpoint, last);
              done(last === null);
            });
          });
        });
      });
    if (complete) return;
  }
}

async function ownedPage(db: IDBDatabase, projectId: string, store: SideStore, after?: string): Promise<SideCopy[]> {
  if (store === "workflowRuns" || store === "guidanceDrafts") {
    const value = await legacySide(db, store, projectId);
    return value === undefined ? [] : [copySide(store, projectId, projectId, value)];
  }
  if (store === "projectCreationReceipts") {
    const keys = await recordTx<IndexRow<string>[]>(db, [s.indexes], "readonly", (work, done) => {
      const request = work.table(s.indexes).getAll(migrationRange(creationPrefix(projectId), after && hexText(after)), batchSize);
      work.after([request], () => done(request.result));
    });
    const rows = [];
    for (const { value: id } of keys) rows.push(copySide(store, projectId, id, await legacySide(db, store, id)));
    return rows;
  }
  const rows = await recordTx<[string, unknown][]>(db, [store], "readonly", (work, done) => {
    if (isProjectIndexed(store)) return readPage(work, scan(work, store, IDBKeyRange.only(projectId), "projectId"), after, done);
    const bounds = receiptRange(projectId);
    const range = after ? IDBKeyRange.bound(after, bounds.upper, true, true) : bounds;
    readPage(work, scan(work, store, range), undefined, done);
  });
  return rows.map(([id, value]) => copySide(store, projectId, id, value));
}

async function* skillSides(db: IDBDatabase, projectId: string): AsyncGenerator<SideCopy> {
  const raw = await legacySide(db, "guidanceDrafts", projectId);
  if (raw === undefined) return;
  const { nodes } = checkedDraft(object(raw) as GuidanceDraftRow, projectId);
  const embedded = await embeddedSkills();
  const blobs: Record<string, GuidanceSkill> = Object.create(null);
  const readBlob = async (hash: string) => {
    const raw = await legacySide(db, "skillBlobs", hash);
    const copy = raw === undefined ? undefined : copySide("skillBlobs", projectId, hash, raw);
    const skill = copy ? checkedSkill(copy.value, hash) : embedded.byHash.get(hash);
    if (!skill) migrationError("missing skill body");
    return { copy, skill };
  };
  for (const { id, hash, name } of guidancePins(object(raw))) {
    checkBuiltinPin({ skillId: id, contentHash: hash, name }, embedded);
    const { copy, skill } = await readBlob(hash);
    if (skill.name !== name) migrationError("draft skill binding");
    blobs[hash] = skill;
    if (copy) yield copy;
    const savedHead = await legacySide(db, "skillHeads", id);
    if (savedHead === undefined) continue;
    const head = copySide("skillHeads", projectId, id, savedHead);
    const current = await readBlob(hashText(head.value.contentHash));
    checkedSkill({ ...current.skill, skillId: id }, current.skill.contentHash);
    yield head;
    if (current.copy) yield current.copy;
  }
  for (const [id, draft] of Object.entries(nodes)) validateGuidance(assembleGuidance(id, draft, blobs));
}

/** The switch verified the physical inputs and sealed these rows. Read only their exact published keys. */
export type RetainedGuidanceBlob = (hash: string, done: (blob: GuidanceSkill | undefined) => void) => void;

export function readRetainedGuidanceIdb(work: RecordWork, projectId: string,
  done: (draft: GuidanceDraftRow | undefined, readBlob: RetainedGuidanceBlob) => void) {
  const migration = work.get<MigrationRow>(s.migrations, projectId);
  work.after([migration], () => {
    const row = migration.result;
    const publication = row?.publication;
    if (!publication) return done(undefined, (_hash, finish) => finish(undefined));
    const { authority, proof: { digest, ...proof }, sideOwner } = publication;
    if (row.projectId !== projectId || authority !== "v3" || proof.scope.projectId !== projectId || proof.head.id !== projectId ||
        proof.scope.binding !== row.progress.scope.binding ||
        digest !== sha256Hex(canonicalJsonBytes(["VSMIGRATION-V2-TO-V3-1", proof]))) migrationError("guidance switch binding");
    const key = sideKey(sideOwner, "guidanceDrafts", projectId);
    const draft = work.get<IndexRow<SideCopy>>(s.indexes, key);
    const binding = work.get<{ stageId: string; active: boolean; migration?: { projectId: string } }>(s.snapshots, sideOwner);
    work.after([draft, binding], () => {
      if (binding.result?.stageId !== sideOwner || !binding.result.active ||
          binding.result.migration?.projectId !== projectId) migrationError("guidance side owner");
      const saved = draft.result && checkedSide(draft.result, sideOwner, projectId);
      if (saved && (saved.store !== "guidanceDrafts" || saved.id !== projectId)) migrationError("guidance draft address");
      done(saved?.value as GuidanceDraftRow | undefined, (hash, finish) => {
        const read = work.get<IndexRow<SideCopy>>(s.indexes, sideKey(sideOwner, "skillBlobs", hash));
        work.after([read], () => {
          const copy = read.result && checkedSide(read.result, sideOwner, projectId);
          if (copy && (copy.store !== "skillBlobs" || copy.id !== hash)) migrationError("guidance blob address");
          finish(copy && checkedSkill(copy.value, hash));
        });
      });
    });
  });
}

function stageSideCopies(db: IDBDatabase, scope: ProjectMigrationScope, owner: string, copies: readonly SideCopy[],
  checkpoint: { previous: SideCheckpoint; next: SideCheckpoint } | undefined, signal?: AbortSignal) {
  return recordTx<void>(db, sourceStores, "readwrite", (work, done) => {
    readMigrationSource(work, scope.projectId, (stamp, current) => {
      signal?.throwIfAborted();
      assertMigrationScope(scope, stamp);
      const row = migrationScopeRow(current, scope.projectId, scope.binding);
      if (row.gc.owner !== owner || row.progress.boundary.phase !== "ready") migrationError("side projection scope");
      const key = shadowKey(owner, "sideProgress");
      const prior = work.get<IndexRow<SideCheckpoint>>(s.indexes, key);
      const reads = copies.map(copy => {
        const key = sideKey(owner, copy.store, copy.id);
        return { copy, key, saved: work.get<IndexRow<SideCopy>>(s.indexes, key) };
      });
      work.after([prior, ...reads.map(row => row.saved)], () => {
        for (const { copy, key, saved } of reads) {
          if (!saved.result) work.table(s.indexes).add({ key, value: copy });
          else if (saved.result.value.digest !== copy.digest) migrationError("conflicting side projection");
        }
        if (checkpoint && sameMigrationValue(prior.result?.value ?? { store: 0 }, checkpoint.previous)) {
          writeIndex(work, key, checkpoint.next);
        }
        done();
      });
    });
  });
}

async function prepareSides(db: IDBDatabase, scope: ProjectMigrationScope, owner: string, signal?: AbortSignal) {
  await projectCreationKeys(db, signal);
  for (;;) {
    signal?.throwIfAborted();
    const step = await readIndex<SideCheckpoint>(db, shadowKey(owner, "sideProgress")) ?? { store: 0 };
    if (step.store > owned.length) return;
    if (step.store === owned.length) {
      for await (const row of skillSides(db, scope.projectId)) await stageSideCopies(db, scope, owner, [row], undefined, signal);
      await stageSideCopies(db, scope, owner, [], { previous: step, next: { store: step.store + 1 } }, signal);
      return;
    }
    const rows = await ownedPage(db, scope.projectId, owned[step.store], step.after);
    const next = rows.length < batchSize ? { store: step.store + 1 } : { store: step.store, after: rows.at(-1)!.id };
    await stageSideCopies(db, scope, owner, rows, { previous: step, next }, signal);
  }
}

function checkedSide(row: IndexRow<SideCopy>, owner: string, projectId: string) {
  const copy = row.value;
  if (!migrationSideStores.some(name => name === copy.store) ||
      indexedSideKey(row) !== sideKey(owner, copy.store, copy.id)[3]) migrationError("side projection key");
  const checked = copySide(copy.store, projectId, copy.id, copy.value);
  if (checked.digest !== copy.digest) migrationError("retained side digest");
  return checked;
}

function indexedSideKey(row: IndexRow<SideCopy>) {
  if (!Array.isArray(row.key)) migrationError("side key");
  return text(row.key[3]);
}

export async function* migrationSideRows(db: IDBDatabase, scope: ProjectMigrationScope, owner: string,
  from: "legacy" | "retained", signal?: AbortSignal): AsyncGenerator<ProjectMigrationSideRow> {
  await prepareSides(db, scope, owner, signal);
  let after: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const rows = await recordTx<IndexRow<SideCopy>[]>(db, [s.indexes], "readonly", (work, done) => {
      const request = work.table(s.indexes).getAll(migrationRange(shadowKey(owner, "side"), after), batchSize);
      work.after([request], () => done(request.result));
    });
    for (const row of rows) {
      const saved = checkedSide(row, owner, scope.projectId);
      const { store, id } = saved;
      const observed = from === "legacy" ? copySide(store, scope.projectId, id, await legacySide(db, store, id)) : saved;
      after = indexedSideKey(row);
      yield { store, id, digest: observed.digest };
    }
    if (rows.length < batchSize) return;
  }
}

function writeRuntimeSide(work: RecordWork, projectId: string, side: SideCopy, guard: LegacyRunGuard | null) {
  const { store, id, value } = side;
  if (store === "workflowRuns") {
    if (!guard) migrationError("missing live run guard");
    const { archiveKey, ...run } = value;
    work.table(s.sides).add({ store, id, value: run, projectId, runId: guard.runId, runVersion: guard.runVersion, archiveKey });
  } else if (isProjectIndexed(store)) work.table(s.sides).add({ store, id, value, projectId });
}

/** Re-read both independently bound domains inside the authority transaction. */
export function installMigrationSides(work: RecordWork, scope: ProjectMigrationScope, owner: string,
  guard: LegacyRunGuard | null, signal: AbortSignal | undefined, done: (digest: string, count: number) => void) {
  const id = scope.projectId;
  const sha = createV6Sha256();
  sha.update(sidesEncoder.encode("VSMIGRATION-V2-SIDES-1\n"));
  const count = new Map<SideStore, number>();
  let currentRun: SideValue | undefined;
  let views: Set<string> | undefined;
  let total = 0;
  const request = work.table(s.indexes).openCursor(migrationRange(shadowKey(owner, "side")));
  const next = () => work.after([request], () => {
    signal?.throwIfAborted();
    const cursor = request.result;
    if (!cursor) return reconcileCounts(work, id, owner, guard, currentRun, count, () => done(sha.digestHex(), total));
    const retained = checkedSide(cursor.value as IndexRow<SideCopy>, owner, id);
    const original = work.transaction.objectStore(retained.store).get(retained.id);
    work.after([original], () => {
      const legacy = copySide(retained.store, id, retained.id, original.result);
      if (retained.digest !== legacy.digest) migrationError("side digest changed before switch");
      if (legacy.store === "workflowRuns") currentRun = legacy.value;
      if (legacy.store === "workflowViews") {
        views ??= workflowViewKeys(currentRun, id);
        if (!views.has(legacy.id)) migrationError("unbound workflow view");
      }
      sha.update(canonicalJsonBytes([legacy.store, legacy.id, legacy.digest]));
      sha.update(Uint8Array.of(10));
      count.set(legacy.store, (count.get(legacy.store) ?? 0) + 1);
      total++;
      writeRuntimeSide(work, id, retained, guard);
      cursor.continue();
      next();
    });
  });
  next();
}

function reconcileCounts(work: RecordWork, id: string, owner: string, guard: LegacyRunGuard | null, currentRun: SideValue | undefined,
  counts: ReadonlyMap<SideStore, number>, done: () => void) {
  const reads = owned.map(store => {
    const table = work.transaction.objectStore(store);
    const count = isProjectIndexed(store) ? table.index("projectId").count(IDBKeyRange.only(id)) :
      store === "projectCreationReceipts" ? work.table(s.indexes).count(migrationRange(creationPrefix(id))) :
      table.count(store === "projectCommitReceipts" ? receiptRange(id) : id);
    return { store, count };
  });
  const checkpoint = work.get<IndexRow<SideCheckpoint>>(s.indexes, shadowKey(owner, "sideProgress"));
  const archive = guard?.archived ? work.transaction.objectStore("workflowArchives").get(guard.runId) : undefined;
  work.after([...reads.map(row => row.count), checkpoint, archive], () => {
    if (checkpoint.result?.value.store !== owned.length + 1 ||
        reads.some(({ store, count }) => count.result !== (counts.get(store) ?? 0))) migrationError("side inventory changed");
    if (archive) {
      const saved = copySide("workflowArchives", id, guard!.runId, archive.result);
      const logicalRun = (row: SideValue) => sha256Hex(sidesEncoder.encode(JSON.stringify(stableSide(row.run))));
      if (!currentRun || workflowGuardOf(saved.value)?.runVersion !== guard!.runVersion ||
          logicalRun(saved.value) !== logicalRun(currentRun)) migrationError("archive version projection");
    }
    done();
  });
}

type MigratedIdentity = { baseId: string; position: number; parent: string | null; ref: RecordRef };
type IdentityBinding = { id: string; binding: MigratedIdentity };
type IdentityRow = { id: string; owner: string; migration?: MigratedIdentity };
type ActiveIdentity = { stageId: string; active: true; migration: { projectId: string; baseId: string; count: number } };
type PriorIndexes = { prefix: string | undefined; measurements: string | undefined; retained: string | undefined };
type Prepared = { scope: PreparedHeadScope; retainedCount: number; frontier: string; prior: PriorIndexes; counters: RecordCounters };
const retainedBranchKey = (head: ProjectHead) => indexKey("migrationRetained", projectIndexBranchIdentity(head));

export type MigrationSwitchHooks = Readonly<{
  beforeSwitch?: () => Promise<void>; afterQueueSwitch?: (transaction: IDBTransaction) => void;
  onTiming?: (phase: string, durationMs: number, edits?: number) => void;
}>;

function switchDigest(value: unknown) { return sha256Hex(canonicalJsonBytes(value)); }

function indexSource(shadow: MigrationShadow, progress: ProjectMigrationProgress, signal?: AbortSignal) {
  const { scope } = progress;
  const recent = recordCache(4 * MAX_V6_RECORD_BYTES, 2048);
  const nodeCache = new ProjectPathNodeCache();
  async function read(hash: string, ref: RecordRef | null) {
    signal?.throwIfAborted();
    const known = recent.get(hash, ref);
    if (known) return { header: known.ref, raw: known.raw };
    const row = await shadow.record(scope, hash, ref, signal);
    recent.remember(row.header, row.raw);
    return row;
  }
  const preloadRecords = (refs: readonly RecordRef[]) => recent.prefetch(refs, batch => shadow.records(scope, batch, signal));
  async function preload(refs: readonly RecordRef[], visit?: (records: readonly RecordRef[]) => Promise<void>) {
    await preloadRecords(refs);
    const edges: RecordRef[] = [];
    for (const ref of refs) {
      const { node } = nodeCache.decode(ref, (await read(ref.hash, ref)).raw);
      edges.push(node.step, node.root);
      if (node.checkpoint) edges.push(node.checkpoint);
    }
    await preloadRecords(edges);
    await visit?.([...refs, ...edges]);
  }
  async function nodes(positions: readonly number[]) {
    const rows = await shadow.values<ProjectMigrationNode>(scope, "node", positions, signal);
    return rows.map((row, index) => {
      if (!row || row.position !== positions[index]) migrationError("missing retained node index");
      return row;
    });
  }
  return {
    read: async ref => (await read(ref.hash, ref)).raw,
    async lookupWorkflow(hash) {
      const { header, raw } = await read(hash, null);
      if (header.type !== 10) migrationError("workflow membership type");
      return { header: header as ProjectRecordRef<10>, raw };
    },
    migrationPath: { nodeCache, preload, async readIndex(positions) { return nodes(positions); } },
  } satisfies IndexSource;
}

function verifySharedMigrationBase(row: MigrationRow | undefined, descriptor: ActiveIdentity, owner: string,
  head: ProjectHead, metadata: ProjectBaseMetadata) {
  const { projectId, count } = descriptor.migration;
  const proof = publishedMigrationReceipt(row, projectId);
  if (!proof || !row || descriptor.stageId !== owner || row.publication?.sideOwner !== owner ||
      proof.head.baseId !== head.baseId || proof.scope.expected.baseId !== head.baseId || count !== proof.head.latestVersion + 1 ||
      !sameRecordRef(proof.head.refs.base, head.refs.base)) migrationError("shared base receipt binding");
  const { scope, boundary, start } = row.progress;
  if (!sameMigrationValue(scope, proof.scope) || boundary.phase !== "ready" ||
      !sameMigrationValue(boundary.head, proof.head) || boundary.historyDigest !== proof.historyDigest) {
    migrationError("shared base ready binding");
  }
  if (sameRecordRef(head.refs.baseMetadata, proof.head.refs.baseMetadata)) return;
  // The saved title is a hint. Re-encoding must reproduce the original address.
  if (typeof start?.baseTitle !== "string" ||
      !sameRecordRef(encodeProjectBaseMetadata({ ...metadata, title: start.baseTitle }).ref, proof.head.refs.baseMetadata)) {
    migrationError("conflicting retained base metadata");
  }
}

function prepareIdentities(lease: ProjectIdbMaintenanceLease, owner: string, identities: readonly IdentityBinding[],
  head: ProjectHead, metadata: ProjectBaseMetadata): Promise<void> {
  const sorted = identities.slice().sort((left, right) => indexedDB.cmp(left.id, right.id));
  if (sorted.some(({ id }, index) => index > 0 && id === sorted[index - 1].id)) migrationError("duplicate v3 identity");
  const tables = sorted.some(({ binding }) => binding.position === 0) ? [s.identity, s.snapshots, s.migrations] : [s.identity, s.snapshots];
  return lease.write(tables, (work, done) => {
    // One ordered cursor seeks only requested IDs. Delay inserts so they cannot enter its result set.
    const table = work.table(s.identity);
    const request = table.index("identity").openCursor(IDBKeyRange.bound(sorted[0].id, sorted.at(-1)!.id));
    const prepared = new Set<string>();
    const owners = new Map<string, ActiveIdentity | undefined>();
    let index = 0;
    const next = () => work.after([request], () => {
      const cursor = request.result;
      while (index < sorted.length && (!cursor || indexedDB.cmp(sorted[index].id, cursor.key) < 0)) index++;
      if (index === sorted.length) {
        for (const { id, binding } of sorted) {
          if (!prepared.has(id)) table.add({ id, owner, migration: binding } satisfies IdentityRow);
        }
        return done();
      }
      const { id, binding } = sorted[index];
      if (!cursor) return migrationError("identity cursor");
      if (indexedDB.cmp(cursor.key, id) < 0) {
        cursor.continue(id);
        return next();
      }
      const row = cursor.value as IdentityRow;
      if (!row.owner || row.id !== id) migrationError("occupied v3 identity");
      const advance = () => { cursor.continue(); next(); };
      if (row.owner === owner) {
        if (!sameMigrationValue(row.migration, binding)) migrationError("pending identity binding");
        prepared.add(id);
        return advance();
      }
      function verifyOwner(descriptor: ActiveIdentity | undefined) {
        const related = row.migration;
        if (!descriptor?.active) return advance();
        if (!descriptor.migration || !related || descriptor.migration.baseId !== binding.baseId ||
            related.baseId !== binding.baseId || related.position !== binding.position || related.parent !== binding.parent) {
          migrationError("conflicting retained identity");
        }
        if (binding.position !== 0) return advance();
        if (!sameRecordRef(related.ref, head.refs.base)) migrationError("conflicting retained base root");
        const published = work.get<MigrationRow>(s.migrations, descriptor.migration.projectId);
        work.after([published], () => {
          verifySharedMigrationBase(published.result, descriptor, row.owner, head, metadata);
          advance();
        });
      }
      if (owners.has(row.owner)) return verifyOwner(owners.get(row.owner));
      const descriptor = work.get<ActiveIdentity>(s.snapshots, row.owner);
      work.after([descriptor], () => {
        if (owners.size < 64) owners.set(row.owner, descriptor.result);
        verifyOwner(descriptor.result);
      });
    });
    next();
  });
}

function historyVerification(lease: ProjectIdbMaintenanceLease, shadow: MigrationShadow,
  proof: ProjectMigrationProof, owner: string, metadata: ProjectBaseMetadata, signal?: AbortSignal) {
  const { scope, head } = proof;
  const { baseId, latestVersion, refs } = head;
  let history = switchDigest(["VSMIGRATION-V3-HISTORY-1", [refs.base, refs.baseMetadata]]);
  const identities: IdentityBinding[] = [{ id: baseId, binding: { baseId, position: 0, parent: null, ref: refs.base } }];
  let legacy: Awaited<ReturnType<typeof readLegacyEditIdentities>> = [];
  let window: readonly ProjectIndexPathEntry[] = [];
  let index = 0, position = 0;
  let tipRoot: RecordRef = refs.base;
  let touched = 0;
  let firstTitleBefore: string | undefined;
  return {
    async verifyWindow(entries: readonly ProjectIndexPathEntry[]) {
      if (index !== window.length) migrationError("incomplete retained identity window");
      legacy = await readLegacyEditIdentities(shadow.db, entries.map(row => row.id), signal);
      window = entries;
      index = 0;
    },
    async verifyEdge({ record, previous }: ProjectIndexPoint, decoded: ProjectPathStep | null) {
      if (!record) return;
      signal?.throwIfAborted();
      const scratch = window[index], source = legacy[index++];
      const { node, ref } = record;
      if (!scratch || !source || source.baseId !== baseId || source.nodeId !== scratch.id || source.position !== ++position ||
          source.parent !== (previous?.node.nodeId ?? null) || scratch.position !== position || !sameRecordRef(scratch.ref, ref)) {
        migrationError("retained node source binding");
      }
      const step = decoded?.step;
      if (!step || step.id !== scratch.id || step.version !== position || step.parentId !== node.parentId ||
          !("marker" in scratch) || (step.metadata.entry?.marker ?? null) !== scratch.marker) migrationError("retained step index binding");
      const title = step.metadata.entry?.title;
      if (title?.before !== source.title?.before || title?.after !== source.title?.after) migrationError("retained step title binding");
      firstTitleBefore ??= source.title?.before;
      history = switchDigest(["VSMIGRATION-V3-EDGE-1", [history, ref]]);
      touched = node.touchedCount;
      tipRoot = node.root;
      identities.push({ id: node.nodeId, binding: { baseId, position, parent: source.parent, ref } });
      if (identities.length === 64) {
        await prepareIdentities(lease, owner, identities, head, metadata);
        identities.length = 0;
      }
    },
    async finish() {
      if (index !== window.length || position !== latestVersion || history !== proof.historyDigest ||
          await shadow.node(scope, latestVersion + 1, signal)) migrationError("retained history tip");
      if (metadata.title !== (firstTitleBefore ?? head.summary.title)) migrationError("retained base title binding");
      const redo = head.cursor < latestVersion;
      const blockMove = redo && !sameRecordRef(tipRoot, refs.current);
      if (head.blockRevision < touched + Number(blockMove) ||
          head.revision - head.blockRevision < latestVersion - touched + Number(redo && !blockMove && head.revision === latestVersion + 1)) {
        migrationError("retained history counters");
      }
      if (identities.length) await prepareIdentities(lease, owner, identities, head, metadata);
    },
  };
}

async function checkMembers(db: IDBDatabase, row: MigrationRow, prepared: PreparedHeadScope, shadow: MigrationShadow,
  signal?: AbortSignal) {
  // Both published inventories are ordered subsets of the independently verified shadow inventory.
  const active = streamProjectRecordMembers(db, s.memberships, prepared.scope, signal);
  const retained = streamProjectRecordTrie(db, prepared.retained, signal);
  try {
    const cursors = await Promise.all([active, retained].map(async stream => ({ stream, item: await stream.next(), count: 0 })));
    let count = 0;
    for await (const ref of shadow.verifiedInventory(row.progress.scope, row.gc.owner, signal)) {
      signal?.throwIfAborted();
      count++;
      for (const cursor of cursors) {
        const { item } = cursor;
        if (item.done || item.value.hash > ref.hash) continue;
        if (!sameRecordRef(ref, item.value)) migrationError("published membership outside verified shadow");
        cursor.count++;
        cursor.item = await cursor.stream.next();
      }
    }
    if (count !== row.gc.count) migrationError("shadow inventory count");
    if (!cursors[0].item.done || cursors[0].count !== prepared.count) migrationError("active membership count");
    const retainedCount = (await readRow<MembershipNode>(db, s.trie, prepared.retained))?.count;
    if (!cursors[1].item.done || cursors[1].count !== retainedCount) migrationError("retained membership count");
    return cursors[1].count;
  } finally {
    await Promise.all([active.return(undefined), retained.return(undefined)]);
  }
}

/** Reuse only a trie with the same typed leaves, counts and routing as this attempt's own trie. */
async function matchesRetainedTrie(db: IDBDatabase, built: string, candidate: string, signal?: AbortSignal) {
  type Pair = { built: string; candidate: string };
  const batchSize = 64;
  async function match(pairs: readonly Pair[]): Promise<boolean> {
    signal?.throwIfAborted();
    const distinct = pairs.filter(pair => pair.built !== pair.candidate);
    if (!distinct.length) return true;
    const rows = await recordTx(db, [s.trie], "readonly", (work, done:
      (value: (MembershipNode | undefined)[][]) => void) => {
      const requests = distinct.flatMap(pair => [work.get<MembershipNode>(s.trie, pair.built), work.get<MembershipNode>(s.trie, pair.candidate)]);
      work.after(requests, () => done(distinct.map((_, index) => [requests[2 * index].result, requests[2 * index + 1].result])));
    });
    const children: Pair[] = [];
    for (const [index, [expected, observed]] of rows.entries()) {
      const pair = distinct[index];
      if (expected?.id !== pair.built || observed?.id !== pair.candidate ||
          expected.count !== observed.count || expected.sample !== observed.sample) return false;
      if ("ref" in expected) {
        if (!("ref" in observed) || !sameRecordRef(expected.ref, observed.ref)) return false;
      } else {
        if ("ref" in observed || expected.split !== observed.split) return false;
        children.push({ built: expected.zero, candidate: observed.zero }, { built: expected.one, candidate: observed.one });
      }
    }
    for (let offset = 0; offset < children.length; offset += batchSize) {
      if (!await match(children.slice(offset, offset + batchSize))) return false;
    }
    return true;
  }
  return match([{ built, candidate }]);
}

/** A catalog shared with an earlier migration must contain the same rows as this attempt's audit. */
async function matchesMeasurementCatalog(db: IDBDatabase, built: string, candidate: string, signal?: AbortSignal) {
  const batchSize = 128;
  let after: IDBValidKey[] | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const batches = await recordTx<IndexRow<unknown>[][]>(db, [s.indexes], "readonly", (work, done) => {
      const table = work.table(s.indexes);
      const reads = [built, candidate].map(owner => {
        const prefix = ["snapshotMeasure", owner];
        const lower = after ? [...prefix, ...after] : prefix;
        return table.getAll(IDBKeyRange.bound(lower, [...prefix, []], !!after, true), batchSize);
      });
      work.after(reads, () => done(reads.map(read => read.result)));
    });
    const [expected, observed] = batches;
    if (expected.length !== observed.length) return false;
    for (const [index, row] of expected.entries()) {
      const match = observed[index];
      if (!Array.isArray(row.key) || !Array.isArray(match.key) ||
          !sameMigrationValue(row.key.slice(2), match.key.slice(2)) ||
          !sameMigrationValue(row.value, match.value)) return false;
      after = row.key.slice(2);
    }
    if (expected.length < batchSize) return true;
  }
}

async function prepareSwitch(lease: ProjectIdbMaintenanceLease, shadow: MigrationShadow, source: LegacyProjectSource,
  progress: ProjectMigrationProgress, proof: ProjectMigrationProof, row: MigrationRow, signal?: AbortSignal,
  onTiming?: MigrationSwitchHooks["onTiming"]): Promise<Prepared> {
  const { db } = lease;
  const { head } = proof;
  const counters = recordCounters(await readRow(db, s.counters, "state"));
  const prior = { prefix: await readIndex<string>(db, prefixCatalogKey(head)),
    measurements: await readIndex<string>(db, snapshotMeasurementCatalogKey(head)),
    retained: await readIndex<string>(db, retainedBranchKey(head)) };
  const reader = indexSource(shadow, progress, signal);
  const metadata = await readProjectBaseMetadata(reader.read, head.refs.baseMetadata, head.summary.size);
  let started = performance.now();
  function report(phase: string) {
    const now = performance.now();
    onTiming?.(phase, now - started);
    started = now;
  }
  const frontier = crypto.randomUUID();
  const assertCurrent = async () => {
    assertProjectMigrationSource(proof, await source.readStamp(head.id, signal));
    assertMigrationProgress(await readRow<MigrationRow>(db, s.migrations, head.id), progress);
  };
  const history = historyVerification(lease, shadow, proof, row.gc.owner, metadata, signal);
  const built = await prepareHeadScope(db, head, reader, null, async () => false, signal, lease,
    { frontier, geometry: migrationIndexGeometry, scope: { signal, assertCurrent }, verifyWindow: history.verifyWindow, verifyEdge: history.verifyEdge });
  await history.finish();
  report("cutover verified history, identities and indexes");
  const retainedCount = await checkMembers(db, row, built, shadow, signal);
  report("cutover membership verification");
  const scope = typeof prior.retained === "string" && await matchesRetainedTrie(db, built.retained, prior.retained, signal)
    ? { ...built, retained: prior.retained } : built;
  const verifiedFrontier = typeof prior.measurements === "string" &&
    await matchesMeasurementCatalog(db, frontier, prior.measurements, signal) ? prior.measurements : frontier;
  await assertCurrent();
  return { scope, retainedCount, frontier: verifiedFrontier, prior, counters };
}

function applyHead(work: RecordWork, row: MigrationRow, proof: ProjectMigrationProof, prepared: Prepared, counters: RecordCounters) {
  const { head } = proof;
  const owner = row.gc.owner;
  installPreparedHeadScope(work, head, prepared.scope);
  writeIndex(work, snapshotMeasurementCatalogKey(head), prepared.frontier);
  writeIndex(work, retainedBranchKey(head), prepared.scope.retained);
  work.table(s.snapshots).add({ stageId: owner, active: true, migration: { projectId: head.id, baseId: head.baseId, count: head.latestVersion + 1 } } satisfies ActiveIdentity);
  work.table(s.heads).add(head);
  retireMigrationShadow(work, row);
  work.table(s.migrations).put({ projectId: head.id, gc: newMigrationRoot(), progress: row.progress, publication: { authority: "v3", proof, sideOwner: owner } } satisfies MigrationRow);
  advanceRecordCounters(work, counters, { roots: true, identityEpoch: bumpRecordCounter(counters.identityEpoch) });
}

export async function switchMigrationAuthority(db: IDBDatabase, shadow: MigrationShadow, source: LegacyProjectSource,
  progress: ProjectMigrationProgress, proof: ProjectMigrationProof, hooks: MigrationSwitchHooks, signal?: AbortSignal) {
  const { head } = proof;
  if (!sameMigrationValue(progress.scope, proof.scope) || progress.boundary.phase !== "ready" ||
      !sameMigrationValue(progress.boundary.head, head) || progress.boundary.historyDigest !== proof.historyDigest) {
    migrationError("authority proof boundary");
  }
  const row = assertMigrationProgress(await readRow<MigrationRow>(db, s.migrations, head.id), progress);
  if (row.pending) migrationError("unacknowledged frames at switch");
  const lease = await ProjectIdbMaintenanceLease.open(db, "writer", signal);
  try {
    const prepared = await prepareSwitch(lease, shadow, source, progress, proof, row, signal, hooks.onTiming);
    await hooks.beforeSwitch?.();
    signal?.throwIfAborted();
    const started = performance.now();
    await publishSwitch(lease, row, proof, progress, prepared, hooks, signal);
    hooks.onTiming?.("cutover authority publication", performance.now() - started);
  } finally {
    await lease.close().catch(() => {});
  }
}

function publishSwitch(lease: ProjectIdbMaintenanceLease, row: MigrationRow, proof: ProjectMigrationProof,
  progress: ProjectMigrationProgress, prepared: Prepared, hooks: MigrationSwitchHooks, signal?: AbortSignal) {
  const { head } = proof;
  const tables = [...sourceStores, ...migrationSideStores, s.scopes, s.sides, s.counters, s.memberships, s.retention, s.snapshots, s.trie];
  return recordTx<void>(lease.db, tables, "readwrite", (work, done) => {
    readMigrationSource(work, head.id, (stamp, saved) => {
      signal?.throwIfAborted();
      assertProjectMigrationSource(proof, stamp);
      const live = assertMigrationProgress(saved, progress);
      if (!sameMigrationValue(live, row)) throw new StaleLegacyProjectSource(head.id);
      verifySwitchInventory(work, proof, live, prepared, counters => {
        installMigrationSides(work, proof.scope, live.gc.owner, proof.guard, signal, (digest, count) => {
          if (digest !== proof.sideDigest || count !== proof.sideCount) migrationError("authority side digest");
          lease.check(work, () => {
            signal?.throwIfAborted();
            applyHead(work, live, proof, prepared, counters);
            hooks.afterQueueSwitch?.(work.transaction);
            done();
          });
        });
      });
    });
  });
}

function verifySwitchInventory(work: RecordWork, proof: ProjectMigrationProof, row: MigrationRow, prepared: Prepared,
  done: (counters: RecordCounters) => void) {
  const { head } = proof;
  const request = counterRequest(work);
  const shadowCount = work.table(s.memberships).count(memberRange(row.gc.owner));
  const activeCount = work.table(s.memberships).count(memberRange(prepared.scope.scope));
  const priorScope = work.get(s.scopes, head.id);
  const snapshot = work.get(s.snapshots, row.gc.owner);
  const prefix = work.get<IndexRow<string>>(s.indexes, prefixCatalogKey(head));
  const measurements = work.get<IndexRow<string>>(s.indexes, snapshotMeasurementCatalogKey(head));
  const priorRetained = work.get<IndexRow<string>>(s.indexes, retainedBranchKey(head));
  const retained = work.get<MembershipNode>(s.trie, prepared.scope.retained);
  work.after([request, shadowCount, activeCount, priorScope, snapshot, prefix, measurements, priorRetained, retained], () => {
    const counters = recordCounters(request.result);
    if (!sameMigrationValue(counters, prepared.counters) || prefix.result?.value !== prepared.prior.prefix ||
        measurements.result?.value !== prepared.prior.measurements || priorRetained.result?.value !== prepared.prior.retained ||
        priorScope.result || snapshot.result) {
      throw new StaleLegacyProjectSource(head.id);
    }
    if (shadowCount.result !== row.gc.count || activeCount.result !== prepared.scope.count ||
        retained.result?.count !== prepared.retainedCount) migrationError("authority inventory count");
    const direct = [...Object.values(head.refs), head.checkpoint].filter(ref => ref !== null);
    let pending = direct.length;
    for (const ref of direct) {
      const member = work.get<RecordRef>(s.memberships, [prepared.scope.scope, ref.hash]);
      work.after([member], () => {
        if (member.result) accept(member.result, ref);
        else readTrieMember(work, prepared.scope.retained, ref.hash, retained => accept(retained, ref));
      });
    }
    function accept(member: RecordRef | null, ref: RecordRef) {
      if (!member || !sameRecordRef(member, ref)) migrationError("authority head membership");
      if (--pending === 0) done(counters);
    }
  });
}

const isolatedName = /^voxel-v21-migration-test:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function assertMigrationDatabase(db: IDBDatabase) {
  if (db.version !== 3 || (db.name !== PROJECT_DATABASE_NAME && !isolatedName.test(db.name))) {
    migrationError("requires the trusted project database");
  }
}

function assertIsolated(db: IDBDatabase) {
  if (db.version !== 3 || !isolatedName.test(db.name)) migrationError("requires the trusted isolated database");
}

/** Explicit S2 opener. A v2 fixture must be installed and closed on this same database name. */
export function openIsolatedProjectMigrationDatabase(name: string) {
  if (!isolatedName.test(name)) migrationError("isolated database name");
  return openProjectRecordsDatabase(name);
}

export type ProjectMigrationIdbOptions = MigrationSwitchHooks & Readonly<{
  signal?: AbortSignal;
  /** The caller holds the project migration lock until this scheduler ends. */
  ownsProjectLock?: boolean;
  /** Test hook after durable provisional staging and before its checkpoint. */
  afterStage?: () => Promise<void>;
}>;

/** One project scheduler. The trusted caller owns db, project selection, cancellation and retry. */
export async function openProjectMigrationIdb(db: IDBDatabase, projectId: string,
  options: ProjectMigrationIdbOptions = {}): Promise<ProjectMigrationSession> {
  assertMigrationDatabase(db);
  options.signal?.throwIfAborted();
  await sourceFence(db);
  const source = migrationSource(db, projectId);
  const shadow = new MigrationShadow(db, projectId);
  const receipt = () => readProjectMigrationIdbReceipt(db, projectId);
  if (!await receipt()) {
    try {
      await backfillMigrationGuard(db, projectId, options.signal);
    } catch (error) {
      if (!(error instanceof StaleLegacyProjectSource) || !await receipt()) throw error;
    }
  }
  const adapter: ProjectMigrationAdapter = {
    source, scratch: shadow.scratch, receipt, progress: (scope, signal) => shadow.progress(scope, signal),
    async stage(progress, frames, signal) {
      await shadow.stage(progress, frames, signal);
      await options.afterStage?.();
    },
    checkpoint: (previous, next, writes, signal) => shadow.checkpoint(previous, next, writes, signal),
    ...(!options.afterStage && {
      reuseAcknowledgedProgress: options.ownsProjectLock,
      checkpointBatch: (previous, next, writes, frames, links, signal) => shadow.checkpoint(previous, next, writes, signal, frames, links),
      readReverseEdits: (first, count, signal) => readReverseEditBatch(db, first, count, signal),
      readEdits: (ids, signal) => readLegacyEditBatch(db, ids, signal),
      readLinks: (scope, positions, signal) => shadow.values(scope, "link", positions, signal),
      readNodes: (scope, positions, signal) => shadow.values(scope, "node", positions, signal),
      readRecords: (scope, refs, signal) => shadow.records(scope, refs, signal),
    }),
    readFrame: (scope, ref, signal) => shadow.frame(scope, ref, signal),
    readRecord: async (scope, ref, signal) => (await shadow.record(scope, ref.hash, ref, signal)).raw,
    async workflowRef(scope, hash, signal) {
      const { header } = await shadow.record(scope, hash, null, signal);
      if (header.type !== 10) migrationError("workflow reference type");
      return header;
    },
    basePage: (scope, coords, signal) => shadow.basePage(scope, coords, signal),
    basePages: (scope, signal) => shadow.basePages(scope, signal),
    node: (scope, position, signal) => shadow.node(scope, position, signal),
    async hasNode(scope, id, signal) { return await shadow.value<number>(scope, "nodeId", id, signal) !== undefined; },
    async markerPosition(scope, marker, signal) { return await shadow.value<number>(scope, "marker", marker, signal) ?? null; },
    asset: (scope, offset, signal) => shadow.asset(scope, offset, signal),
    async *sideRows(scope, from, signal) {
      const migration = await readRow<MigrationRow>(db, s.migrations, projectId);
      const row = migrationScopeRow(migration, projectId, scope.binding);
      yield* migrationSideRows(db, scope, row.gc.owner, from, signal);
    },
    switchAuthority: (progress, proof, signal) => switchMigrationAuthority(db, shadow, source, progress, proof, options, signal),
  };
  return openProjectMigration(adapter, projectId, options.signal);
}

/** A historical receipt keeps its original binding after any subsequent v3 head update or deletion. */
export async function readProjectMigrationIdbReceipt(db: IDBDatabase, projectId: string) {
  assertMigrationDatabase(db);
  const row = await readRow<MigrationRow>(db, s.migrations, projectId);
  return publishedMigrationReceipt(row, projectId);
}

function publishedMigrationReceipt(row: MigrationRow | undefined, projectId: string) {
  if (!row?.publication) return null;
  const { authority, proof } = row.publication;
  if (authority !== "v3" || row.projectId !== projectId || proof.scope.projectId !== projectId) migrationError("receipt binding");
  const { digest, ...body } = proof;
  assertProjectHead(proof.head);
  if (proof.head.id !== projectId || digest !== bodyDigest(body)) {
    migrationError("receipt digest");
  }
  return proof;
}

export function readProjectMigrationIdbLegacyReceipt(db: IDBDatabase, projectId: string, opId: string) {
  assertIsolated(db);
  return recordTx<ProjectCommitReceipt | null>(db, ["projectCommitReceipts"], "readonly", (work, done) => {
    const id = projectReceiptId(projectId, opId);
    const request = work.transaction.objectStore("projectCommitReceipts").get(id);
    work.after([request], () => {
      const receipt = request.result as ProjectCommitReceipt | undefined;
      if (receipt && (receipt.projectId !== projectId || receipt.id !== id || receipt.opId !== opId)) migrationError("legacy receipt owner");
      done(receipt ?? null);
    });
  });
}

export function readProjectMigrationIdbLegacyCreation(db: IDBDatabase, projectId: string, opId: string) {
  assertIsolated(db);
  return recordTx<ProjectCreationReceipt | null>(db, ["projectCreationReceipts"], "readonly", (work, done) => {
    const request = work.transaction.objectStore("projectCreationReceipts").get(opId);
    work.after([request], () => {
      const row = request.result as ProjectCreationReceipt | undefined;
      done(row?.opId === opId && row.receipt.projectId === projectId ? row : null);
    });
  });
}

export class ProjectLiveIdbReadOnly extends Error {
  readonly projectId: string;
  readonly reason: LegacyReadOnlyReason;

  constructor(projectId: string, reason: LegacyReadOnlyReason) {
    super(`Project ${projectId} could not be migrated (${reason.code}).`);
    this.projectId = projectId;
    this.reason = reason;
    this.name = "ProjectLiveIdbReadOnly";
  }
}

/** Verify the authority in one read. A v3 tombstone occupies its ID too. */
function needsMigration(db: IDBDatabase, projectId: string) {
  return recordTx<boolean>(db, ["projects", s.heads, s.migrations], "readonly", (work, done) => {
    const legacy = work.transaction.objectStore("projects").getKey(projectId);
    const head = work.table(s.heads).getKey(projectId);
    work.after([legacy, head], () => {
      if (head.result !== undefined || legacy.result === undefined) return done(false);
      const receipt = work.get<MigrationRow>(s.migrations, projectId);
      work.after([receipt], () => {
        if (receipt.result?.publication) migrationError("live head missing after authority switch");
        done(true);
      });
    });
  });
}

function yieldToBrowser() { return new Promise<void>(resolve => setTimeout(resolve, 0)); }

/** One durable boundary at a time. IndexedDB requests yield between checkpoints. */
async function migrate(db: IDBDatabase, projectId: string, options: ProjectMigrationIdbOptions & { signal: AbortSignal }) {
  const { signal, onTiming } = options;
  while (await needsMigration(db, projectId)) {
    signal.throwIfAborted();
    try {
      let phase: string = "open", since = performance.now(), lastReport = 0;
      const session = await openProjectMigrationIdb(db, projectId, options);
      for (;;) {
        const result = await session.advance();
        if (onTiming) {
          const boundary = result.status === "pending" ? result.progress.boundary : undefined;
          const next = boundary?.phase ?? result.status;
          const now = performance.now();
          if (next !== phase) {
            onTiming(phase, now - since);
            phase = next;
            since = now;
            lastReport = 0;
          }
          const edits = boundary?.phase === "index" && boundary.reverse ? boundary.reverse.tip - boundary.reverse.position :
            boundary?.phase === "replay" || boundary?.phase === "verify" ? boundary.replay.consumed : 0;
          if (edits >= lastReport + 4096) {
            onTiming(phase, now - since, edits);
            lastReport = edits;
          }
        }
        if (result.status === "switched") return;
        if (result.status === "readOnly") throw new ProjectLiveIdbReadOnly(projectId, result.reason);
        signal.throwIfAborted();
      }
    } catch (error) {
      if (!(error instanceof StaleLegacyProjectSource)) throw error;
      // Another tab switched the head or advanced the checkpoint. Reopen from durable state.
      await yieldToBrowser();
      signal.throwIfAborted();
    }
  }
}

export async function ensureProjectLiveIdbMigration(db: IDBDatabase, projectId: string, signal: AbortSignal,
  onTiming?: ProjectMigrationIdbOptions["onTiming"]) {
  signal.throwIfAborted();
  // A v3 row (including a tombstone) is authoritative. Do not open legacy stores on the live path.
  const published = await recordTx(db, [s.heads], "readonly", (work, done) => {
    const key = work.table(s.heads).getKey(projectId);
    work.after([key], () => done(key.result !== undefined));
  });
  if (published || !await needsMigration(db, projectId)) return;
  const locks = globalThis.navigator?.locks;
  if (locks) {
    const name = JSON.stringify([PROJECT_DATABASE_NAME, "migration3", projectId]);
    await locks.request(name, { signal }, () => migrate(db, projectId, { signal, onTiming, ownsProjectLock: true }));
  } else {
    await migrate(db, projectId, { signal, onTiming });
  }
  signal.throwIfAborted();
}
