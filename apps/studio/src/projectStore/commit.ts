import {
  secondaryId, unitResumeId, sameJson as exact,
  isCounter as counter, isIdentifier as identifier, isStrictWorkflowOpening, matchesStrictWorkflowOpening,
  assertProjectHead, sameProjectExpected, matchesLiveGuard, readProjectBaseMetadata,
  validateProjectRecordGeometry as validateProjectExtent, verifyProjectRecordGeometry, ProjectRecordMetadataReader,
  verifyProjectRecordCheckpoint, appendProjectPath, decodeProjectPathNode, moveProjectPath, openProjectPath,
  planProjectPathReplay, projectPathMoveTitle, readProjectPath, validateProjectPathStep, matchesProjectExpected,
  encodeProjectRecordFrame, MAX_PROJECT_RECORD_FRAME_BYTES, ProjectStageSealAccumulator, assertProjectSeal,
  assertProjectStage, sameSeal, prepareProjectCommit, projectDeltaBytes, encodeProjectCommit,
  projectHeadToken, resolveProjectAttachments, auditProjectRecordGeometry, readProjectPathCheckpoint,
  readProjectPathStep, validateProjectPathCheckpoint, matchesProjectReceipt, recheckProjectStagedRead,
  projectRecordSideKey, checkPreparedSides, captureProjectCommit, readCommitStage, equalRef, deriveProjectRecordHeads,
  matchesDerivedProjectRecordHead, prepareProjectRecordLinks, measureProjectRecords, verifyProjectRecordSnapshot,
  prepareProjectRecordSides, type ProjectRecordSideEvidence, type Commit, type Expected, type LocalDecision,
  type MutationRef, type ProjectEditIntent, type ProjectHead, type ProjectRecordRef, type StagedStats,
  type ProjectStagedReadSession, type ProjectRecordGeometry, type ProjectRecordAppendFacts, type ProjectRecordEditFacts,
  type ProjectRecordEffectiveRefs, type ProjectRecordNavigationFacts, type ProjectPathBranch, type ProjectPathMove,
  type ProjectPathOperation, type ProjectRecordStore, type ProjectRecordStoreExtension, type Stage,
  type UnsignedProjectCommit, type ProjectCommitReceipt, type ProjectCommitResult,
  type ProjectCreationReceipt, type ProjectRecovery, type ProjectPathBase, type ProjectPathPoint, type ProjectPathRecord,
  type ProjectPathToken, type Seal, type ProjectTombstone, type ProjectLiveStage, type ProjectStagedReadEvidence,
  type PreparedProjectRecordSides, type PreparedProjectRecordSide, type ProjectRecordSideLive, type ProjectRecordSideRow, type ProjectPinnedRead,
  type ProjectStagedDraftSource, type ProjectStagedReadSource, type DerivedProjectRecordHeads,
  type PreparedProjectRecordLinks, type ProjectRecordLinkOptions, type MeasuredProjectRecords,
  type ProjectRecordMeasurementIndex, type ProjectRecordSnapshotFrontier, type ProjectRecordSnapshotAuthority,
  type ProjectRecordSnapshotPath, matchesDraftPublicationInput, verifyProjectDraftPublicationPrefix,
} from "./records.ts";
import type { Position, SceneBlock, ScenePatch, WorkflowSceneState } from "../../../../packages/core/src/index.ts";
import { AIR, coordinateKey, sameBlock, encodeBlock, type BlockValue } from "../../../../packages/core/src/sceneValues.ts";
import { axes, containsPoint, record, sameWorkflowValue } from "../../../../packages/core/src/workflowGeometry.ts";
import { maxPlotCells } from "../../../../packages/agent-tools/src/build-limits.ts";
import {
  canonicalJsonBytes, hashToBytes, parseCanonicalJson, recordRef, sameRecordRef, compareBytes, checkRecordRawLength,
  MAX_V6_RECORD_BYTES, isOptionalRecordType, type Hash, type RecordRef,
  type RecordReader, type DataRecord,
} from "../../../../packages/project-file/src/v6Records.ts";
import { planProjectGrowth } from "../projectGrowth.ts";
import type { ActiveWorkflowState, ProjectCreationKey, ProjectWriteOrigin } from "../projectPersistenceProtocol.ts";
import { validateProjectResizeEligibility, validateProjectResizeScope } from "../projectResize.ts";
import {
  projectCellCount, projectContainsBox, projectSizeFits, readProjectSizeDeclaration, sameProjectSize,
} from "../projectSize.ts";
import {
  exportWorkflowState, freezeHistoryValue, type HistoryStep, type WorkflowStateRef,
} from "../../../../packages/core/src/historySteps.ts";
import { createPageReader } from "../../../../packages/project-file/src/pageCodec.ts";
import { readV6ProjectNamedParts } from "../../../../packages/project-file/src/v6ProjectHistory.ts";
import { readWorkflowIndex, type WorkflowRecordLookup } from "../../../../packages/project-file/src/v6Workflow.ts";
import type { ProjectRecordDraftCopySourceProof } from "./edits.ts";
import type { ProjectLiveReader } from "./session.ts";
import type { ProjectLiveScope } from "./scope.ts";

const safeMax = Number.MAX_SAFE_INTEGER;
const ready = Object.freeze({ ok: true } as const);
const mutationKinds = new Set<MutationRef["kind"]>(["create", "replace", "append", "move", "update", "copy", "delete", "none"]);
const counterNames = ["liveBlocks", "pages", "visibleFaces", "entityBytes", "historyBytes", "addedBytes", "indexBytes", "temporaryBytes"] as const satisfies readonly (keyof StagedStats)[];

function validGuard(value: Readonly<ActiveWorkflowState> | null): boolean {
  return value === null || !!value && identifier(value.runId) && counter(value.runVersion, 1) &&
    (value.archived === undefined || typeof value.archived === "boolean");
}

function denied(code: string, metric: string, actual: number, limit: number): LocalDecision {
  return { ok: false, code, metric, actual, limit };
}

/**
 * Takes verified staged measurements. The store separately authenticates records and the mutation,
 * compares the guard with its live slot, and handles quota errors during the actual transaction.
 */
export function checkLocal(head: ProjectHead | null, delta: MutationRef, stats: StagedStats,
  guard: Readonly<ActiveWorkflowState> | null): LocalDecision {
  if (!mutationKinds.has(delta?.kind)) return denied("LOCAL_INTEGRITY", "mutation", 0, 1);
  if ((head === null) !== (delta.kind === "create")) return denied("LOCAL_INTEGRITY", "head", Number(head !== null), Number(delta.kind !== "create"));
  if (head !== null) {
    try { assertProjectHead(head); }
    catch { return denied("LOCAL_INTEGRITY", "head", 0, 1); }
    const movesCursor = delta.kind === "move" && delta.cursor !== head.cursor;
    const appends = delta.kind === "append";
    if ((appends || movesCursor || delta.kind === "replace" || delta.kind === "delete") && head.generation === safeMax) {
      return denied("LOCAL_COUNTER", "generation", safeMax + 1, safeMax);
    }
    if ((appends || movesCursor) && head.revision === safeMax) return denied("LOCAL_COUNTER", "revision", safeMax + 1, safeMax);
  }
  if (!validGuard(guard)) return denied("LOCAL_INTEGRITY", "guard", 0, 1);
  if (delta.kind === "create" && guard !== null) return denied("LOCAL_LOCK", "workflow", 1, 0);
  if (head?.summary.archived && delta.kind === "replace") return denied("LOCAL_LOCK", "archived", 1, 0);
  return checkLimits(stats);
}

function checkLimits(stats: StagedStats): LocalDecision {
  for (const metric of counterNames) {
    if (!counter(stats[metric])) return badCounter(metric, stats[metric]);
  }
  const { addedBytes, indexBytes, temporaryBytes, availableBytes } = stats;
  if (availableBytes !== null && !counter(availableBytes)) return badCounter("availableBytes", availableBytes);
  const required = BigInt(addedBytes) + BigInt(indexBytes) + BigInt(temporaryBytes);
  if (required > BigInt(safeMax)) return denied("LOCAL_COUNTER", "requiredBytes", Number(required), safeMax);
  if (availableBytes !== null && required > BigInt(availableBytes)) {
    return denied("LOCAL_SPACE", "availableBytes", Number(required), availableBytes);
  }
  return ready;
}

function badCounter(metric: string, value: unknown): LocalDecision {
  const actual = typeof value === "number" && Number.isFinite(value) ? value : -1;
  return denied("LOCAL_COUNTER", metric, actual, actual < 0 ? 0 : safeMax);
}

export const PROJECT_EDIT_SCOPE_TAG = "project.edit-scope@3";
export const PROJECT_EDIT_SCOPE_TYPE = 10;
export const MAX_PROJECT_EDIT_SCOPE_BYTES = 4096;
type Box = Readonly<{ min: Readonly<Position>; max: Readonly<Position> }>;
type AdmissionSize = ProjectHead["summary"]["size"];

/**
 * A small claim bound by editIntent.permissions.scope. Mask membership and mode authority
 * come from the live session; the two intent revisions bind their potentially large domains.
 */
export type ProjectRecordEditScope = Readonly<{
  tag: typeof PROJECT_EDIT_SCOPE_TAG; sessionId: string; mode: "edit" | "manualResize" | "workflowExpansion";
  selection: Box | null; writeRange: Box | null;
}>;

function invalidAdmission(reason: string): never { throw new TypeError("Invalid project record admission: " + reason); }

function point(value: unknown): Readonly<Position> {
  const { x, y, z } = record(value, "scope point", axes);
  if (!counter(x) || !counter(y) || !counter(z)) invalidAdmission("scope coordinate");
  return Object.freeze({ x, y, z });
}

function range(value: unknown): Box | null {
  if (value === null) return null;
  const row = record(value, "scope range", ["min", "max"]);
  const min = point(row.min), max = point(row.max);
  if (axes.some(axis => min[axis] > max[axis])) invalidAdmission("scope range order");
  return Object.freeze({ min, max });
}

function scopeRecord(value: unknown): ProjectRecordEditScope {
  const { tag, sessionId, mode, selection, writeRange } = record(value, "edit scope",
    ["tag", "sessionId", "mode", "selection", "writeRange"]);
  if (tag !== PROJECT_EDIT_SCOPE_TAG || !identifier(sessionId) ||
      (mode !== "edit" && mode !== "manualResize" && mode !== "workflowExpansion")) invalidAdmission("edit scope role or session");
  return Object.freeze({ tag, sessionId, mode, selection: range(selection), writeRange: range(writeRange) });
}

export function encodeProjectRecordEditScope(value: ProjectRecordEditScope): Readonly<{
  raw: Uint8Array; ref: ProjectRecordRef<10>;
}> {
  const raw = canonicalJsonBytes(scopeRecord(value));
  if (raw.length > MAX_PROJECT_EDIT_SCOPE_BYTES) invalidAdmission("edit scope size");
  return Object.freeze({ raw, ref: Object.freeze({ ...recordRef(PROJECT_EDIT_SCOPE_TYPE, raw), type: PROJECT_EDIT_SCOPE_TYPE }) });
}

export function decodeProjectRecordEditScope(ref: RecordRef, raw: Uint8Array): ProjectRecordEditScope {
  const { type, hash, rawBytes } = record(ref, "edit scope address", ["type", "hash", "rawBytes"]);
  if (type !== PROJECT_EDIT_SCOPE_TYPE || typeof hash !== "string" || !counter(rawBytes, 1) ||
      !(raw instanceof Uint8Array) || raw.length > MAX_PROJECT_EDIT_SCOPE_BYTES ||
      !sameRecordRef({ type, hash, rawBytes }, recordRef(PROJECT_EDIT_SCOPE_TYPE, raw))) invalidAdmission("edit scope address");
  return scopeRecord(parseCanonicalJson(raw));
}

export type ProjectRecordEditControl = Pick<Commit, "projectId" | "opId" | "digest" | "expected" | "origin" | "guard" | "result"> &
  Readonly<{ mutation: Extract<MutationRef, { kind: "append" | "update" }> }>;

export type ProjectRecordEditHead = Expected & Readonly<{
  id: string; refsDigest: Hash; summary: Pick<ProjectHead["summary"], "size" | "expandable" | "archived" | "workflowMode">;
}>;

export type ProjectRecordEditSession = Readonly<{
  id: string; selectionRevision: number; writeDomainRevision: number;
  /** Advances whenever the trusted per-cell authorization policy changes. */
  protectionRevision: number; selectionRequired: boolean; selection: Box | null; selectionMask?: ReadonlySet<string>;
  writeRange: Box | null; writeMask?: ReadonlySet<string>;
}>;

/** Read from local authority, with the session epochs updated whenever their domains change. */
export type ProjectRecordEditLive = Readonly<{
  head: ProjectRecordEditHead; origin: Commit["origin"]; activeWorkflow: Readonly<ActiveWorkflowState> | null;
  session: ProjectRecordEditSession | null;
  /** Exact size from an independently authorized manual resize request. */
  manualTarget: AdmissionSize | null;
  /** Verified live workflow gate and side writes, bound to this commit digest. */
  workflow: Readonly<{ digest: Hash; replication: boolean; expansion: AdmissionSize | null }> | null;
}>;

/** Trusted success result of retained-history/redo, parts, source, recipe and navigation validation. */
export type ProjectRecordShrinkResult = Readonly<{ projectId: string; head: Expected; refsDigest: Hash; target: AdmissionSize; }>;

export type ProjectRecordEditScene = Readonly<{
  /** From the verified prior head, including its current workflow record. */
  workflow: WorkflowSceneState; blockAt: (position: Readonly<Position>) => BlockValue | undefined;
  /** Apply the operation's existing shell/ownership/BE policy against the pinned prior state. */
  authorizeCell: (cell: ScenePatch["cells"][number], before: BlockValue | undefined) => "deny" | "allow" | "allowEntity";
}>;

type VerifiedSize = Readonly<{ size: AdmissionSize; mode: "keep" | "grow" | "manualResize" | "workflowExpansion" }>;
export type VerifiedProjectRecordEdit = VerifiedSize & { readonly snapshot: ReturnType<typeof editSnapshot> };

function editSnapshot(control: ProjectRecordEditControl, live: ProjectRecordEditLive) {
  const { projectId, opId, digest, expected, origin, guard, mutation } = control;
  const { session, manualTarget, workflow, head, activeWorkflow } = live;
  const { size, expandable, archived, workflowMode } = head.summary;
  return {
    projectId, opId, digest, expected, origin, guard, mutation, activeWorkflow, manualTarget, workflow,
    refsDigest: head.refsDigest, size, expandable, archived, workflowMode,
    session: session && {
      id: session.id, selectionRevision: session.selectionRevision, writeDomainRevision: session.writeDomainRevision,
      protectionRevision: session.protectionRevision, selectionRequired: session.selectionRequired, selection: session.selection, writeRange: session.writeRange, hasSelectionMask: session.selectionMask !== undefined, hasWriteMask: session.writeMask !== undefined,
    },
  };
}

function hasActiveRun(guard: Readonly<ActiveWorkflowState> | null): boolean { return guard !== null && guard.archived !== true; }

function bindLive(control: ProjectRecordEditControl, live: ProjectRecordEditLive): void {
  const { head, origin, activeWorkflow } = live;
  if (control.mutation.kind !== "append" && control.mutation.kind !== "update") invalidAdmission("edit mutation");
  if (!identifier(control.projectId) || !identifier(control.opId) || control.projectId !== head.id ||
      !sameProjectExpected(control.expected, head) || control.origin !== origin) invalidAdmission("project, head or origin");
  hashToBytes(control.digest);
  hashToBytes(head.refsDigest);
  if (!validGuard(control.guard) || !validGuard(activeWorkflow) || !matchesLiveGuard(control.guard, activeWorkflow)) {
    invalidAdmission("workflow guard");
  }
}

function bindScope(permissions: NonNullable<ProjectEditIntent["permissions"]>, raw: Uint8Array,
  session: ProjectRecordEditSession | null): ProjectRecordEditScope {
  record(permissions, "edit permissions", ["scope", "selectionRevision", "writeDomainRevision"]);
  const scope = decodeProjectRecordEditScope(permissions.scope, raw);
  if (!session || scope.sessionId !== session.id ||
      !counter(permissions.selectionRevision) || permissions.selectionRevision !== session.selectionRevision ||
      !counter(permissions.writeDomainRevision) || permissions.writeDomainRevision !== session.writeDomainRevision ||
      !counter(session.protectionRevision) || typeof session.selectionRequired !== "boolean" ||
      !sameWorkflowValue(scope.selection, session.selection) || !sameWorkflowValue(scope.writeRange, session.writeRange)) {
    invalidAdmission("live session or scope revisions");
  }
  return scope;
}

function checkCellScope(session: ProjectRecordEditSession, at: Readonly<Position>, key: string): void {
  if ((session.selectionRequired && !session.selection) ||
      (session.selection && !containsPoint(session.selection, at)) ||
      (session.selectionMask && !session.selectionMask.has(key))) invalidAdmission("write outside selection");
  if ((session.writeRange && !containsPoint(session.writeRange, at)) ||
      (session.writeMask && !session.writeMask.has(key))) invalidAdmission("write outside write domain");
}

function* netWrites(cells: ScenePatch["cells"], session: ProjectRecordEditSession, scene: ProjectRecordEditScene,
  beforeSize: AdmissionSize): Generator<SceneBlock> {
  const seen = new Set<string>();
  for (const cell of cells) {
    const at = point(cell.position);
    const key = coordinateKey(at);
    if (seen.has(key)) invalidAdmission("duplicate cell");
    seen.add(key);
    checkCellScope(session, at, key);
    const before = scene.blockAt(at);
    const after = cell.after;
    if (!sameBlock(before, cell.before)) invalidAdmission("prior cell state");
    if (sameBlock(before, after)) continue;
    if (before && !inside(beforeSize, at)) invalidAdmission("prior cell outside project");
    const entityChange = before?.entity !== undefined || after?.entity !== undefined;
    const permission = scene.authorizeCell(cell, before);
    if (permission !== "allowEntity" && (permission !== "allow" || entityChange)) invalidAdmission("protected cell or block entity");
    const state = after?.state ?? AIR;
    if (state === AIR && (!before || after?.entity !== undefined)) invalidAdmission("invalid erase");
    yield { ...at, state };
  }
}

function inside(size: AdmissionSize, position: Position): boolean {
  return projectContainsBox(size, { min: position, max: position });
}

function resizeScope(session: ProjectRecordEditSession) {
  return { writeRange: session.writeRange, writeMask: session.writeMask };
}

function readExactSize(value: unknown): AdmissionSize {
  const { width, height, length } = record(value, "edit size", ["width", "height", "length"]);
  if (!counter(width, 1) || !counter(height, 1) || !counter(length, 1)) invalidAdmission("declared size");
  return { width, height, length };
}

function verifyManualResize(control: ProjectRecordEditControl, live: ProjectRecordEditLive, scene: ProjectRecordEditScene,
  session: ProjectRecordEditSession, size: AdmissionSize, shrink: ProjectRecordShrinkResult | null): VerifiedSize {
  const { head, manualTarget, origin, activeWorkflow } = live;
  if (control.mutation.kind !== "update" || origin === "workflow" ||
      !manualTarget || !sameProjectSize(manualTarget, size)) invalidAdmission("manual resize authority");
  validateProjectResizeEligibility({ ...head.summary, title: "", updated: 0 }, scene.workflow, hasActiveRun(activeWorkflow));
  validateProjectResizeScope(size, resizeScope(session));
  if (!projectSizeFits(head.summary.size, size) && (!shrink || shrink.projectId !== head.id ||
      !sameProjectExpected(shrink.head, head) || shrink.refsDigest !== head.refsDigest ||
      !sameProjectSize(shrink.target, size))) invalidAdmission("independent shrink validation");
  return { mode: "manualResize", size };
}

function verifyWorkflowExpansion(control: ProjectRecordEditControl, live: ProjectRecordEditLive,
  session: ProjectRecordEditSession, size: AdmissionSize, cells: ScenePatch["cells"]): VerifiedSize {
  const { workflow, origin, activeWorkflow, head } = live;
  // The existing workflow expansion path retains its own build-volume limit.
  if (control.mutation.kind !== "append" || cells.length || origin !== "workflow" || !hasActiveRun(activeWorkflow) ||
      !workflow?.expansion || workflow.digest !== control.digest || !sameProjectSize(workflow.expansion, size) ||
      !projectSizeFits(head.summary.size, size) || projectCellCount(size) > BigInt(maxPlotCells)) invalidAdmission("workflow expansion gate");
  validateProjectResizeScope(size, resizeScope(session));
  return { mode: "workflowExpansion", size };
}

function verifySize(control: ProjectRecordEditControl, intent: ProjectEditIntent, live: ProjectRecordEditLive,
  scope: ProjectRecordEditScope | null, scene: ProjectRecordEditScene, cells: ScenePatch["cells"],
  shrink: ProjectRecordShrinkResult | null): VerifiedSize {
  const { head, session, activeWorkflow } = live;
  const old = readExactSize(head.summary.size);
  if (control.mutation.kind === "update" && cells.length) invalidAdmission("update with cell writes");
  const { kind, before, after } = record(intent.size, "size intent", ["kind", "before", "after"]);
  if (kind === "keep") {
    if (before !== undefined || after !== undefined || scope && scope.mode !== "edit") invalidAdmission("keep size shape");
    if (session) for (const block of netWrites(cells, session, scene, old)) {
      if (!inside(old, block)) invalidAdmission("keep write outside project");
    }
    return { mode: "keep", size: old };
  }
  if (!scope || !session || !sameProjectSize(old, readExactSize(before))) invalidAdmission("size intent before");
  const target = readProjectSizeDeclaration(after, old);
  if (sameProjectSize(old, target)) invalidAdmission("size intent has no change");
  if (kind === "resize" && scope.mode === "manualResize") {
    return verifyManualResize(control, live, scene, session, target, shrink);
  }
  if (kind === "resize" && scope.mode === "workflowExpansion") {
    return verifyWorkflowExpansion(control, live, session, target, cells);
  }
  if (kind !== "grow" || scope.mode !== "edit" || control.mutation.kind !== "append" || live.origin === "workflow") {
    invalidAdmission("growth intent or origin");
  }
  const growth = planProjectGrowth({ summary: { ...head.summary, size: old, title: "", updated: 0 }, scene: scene.workflow,
    activeRun: hasActiveRun(activeWorkflow), scope: resizeScope(session), netWrites: netWrites(cells, session, scene, old) });
  if (!growth.ok || !growth.plan.axes.length || !sameProjectSize(growth.plan.size, target)) invalidAdmission("growth plan mismatch");
  return { mode: "grow", size: growth.plan.size };
}

function checkWorkflowMode(control: ProjectRecordEditControl, intent: ProjectEditIntent, live: ProjectRecordEditLive,
  opening: ProjectRecordSideEvidence | undefined): void {
  const { head, origin, workflow, activeWorkflow } = live;
  const gated = origin === "workflow" && hasActiveRun(activeWorkflow) && workflow?.digest === control.digest && workflow.replication === true;
  if (head.summary.workflowMode === "strict_replication" && (origin === "agent" ||
      (control.mutation.kind === "append" || intent.size.kind !== "keep") && origin !== "user" && !gated)) {
    invalidAdmission("strict replication");
  }
  const mode = intent.summary?.workflowMode;
  if (mode !== undefined && mode !== head.summary.workflowMode &&
      (control.mutation.kind !== "update" || intent.size.kind !== "keep" ||
        (origin !== "user" && !(mode === "strict_replication" && (gated || isStrictWorkflowOpening(control, intent) &&
          matchesStrictWorkflowOpening(opening, control, activeWorkflow)))))) invalidAdmission("workflow mode change");
}

/** Supply only S1 cells derived from the authenticated step and pinned prior scene during backend preflight. */
export function verifyProjectRecordEdit(control: ProjectRecordEditControl, intent: ProjectEditIntent,
  rawScope: Uint8Array | null, live: ProjectRecordEditLive, scene: ProjectRecordEditScene, cells: ScenePatch["cells"],
  shrink: ProjectRecordShrinkResult | null = null, opening?: ProjectRecordSideEvidence): VerifiedProjectRecordEdit {
  bindLive(control, live);
  return checkEditPolicy(control, intent, rawScope, live, scene, cells, shrink, opening);
}

function checkEditPolicy(control: ProjectRecordEditControl, intent: ProjectEditIntent,
  rawScope: Uint8Array | null, live: ProjectRecordEditLive, scene: ProjectRecordEditScene, cells: ScenePatch["cells"],
  shrink: ProjectRecordShrinkResult | null, opening?: ProjectRecordSideEvidence): VerifiedProjectRecordEdit {
  if (intent.formatVersion !== 3 || intent.kind !== "editIntent" ||
      !sameRecordRef(control.mutation.intent, recordRef(10, canonicalJsonBytes(intent)))) invalidAdmission("edit intent address");
  const snapshot = structuredClone(editSnapshot(control, live));
  const { permissions } = intent;
  let scope = null;
  if (permissions !== null) {
    if (rawScope === null) invalidAdmission("missing scope record");
    scope = bindScope(permissions, rawScope, live.session);
  } else if (rawScope !== null || control.mutation.kind === "append" || intent.size.kind !== "keep" || cells.length) {
    invalidAdmission("missing edit permissions");
  }
  if (live.head.summary.archived && (scope !== null || control.mutation.kind === "append")) invalidAdmission("archived project edit");
  checkWorkflowMode(control, intent, live, opening);
  const proof = verifySize(control, intent, live, scope, scene, cells, shrink);
  // Only mode and size belong to the wire projection. Keep revisions local to this edit.
  return Object.freeze(Object.defineProperty({ ...proof }, "snapshot", { value: snapshot })) as VerifiedProjectRecordEdit;
}

export function recheckProjectRecordEdit(edit: VerifiedProjectRecordEdit, control: ProjectRecordEditControl,
  live: ProjectRecordEditLive): boolean {
  return live.origin === control.origin && live.head.id === control.projectId && sameProjectExpected(live.head, control.expected) &&
    sameWorkflowValue(edit.snapshot, editSnapshot(control, live));
}

type TransitionSize = ProjectHead["summary"]["size"];
type Kind = "append" | "move" | "update" | "copy";
type Mutation<K extends Kind> = Extract<MutationRef, { kind: K }>;
type Facts<K extends Kind, T> = Readonly<{ kind: K }> & Omit<T, "attachments">;
type Transition<K extends Kind, T> = Readonly<{ kind: K; mutation: Mutation<K>; facts: Facts<K, T> }>;

export type ProjectRecordTransitionAuthority = Omit<ProjectRecordEditLive, "head"> & Readonly<{
  /** Enforce existing shell, ownership and entity policy using the frozen workflow at the pinned cursor. */
  authorizeCell?: (cell: ScenePatch["cells"][number], before: BlockValue | undefined,
    workflow: Readonly<WorkflowSceneState>) => ReturnType<ProjectRecordEditScene["authorizeCell"]>;
  /** Enforce the existing authority for changes to workflow data, including its protection state. */
  authorizeWorkflowChange?: (change: NonNullable<HistoryStep["metadata"]["workflow"]>) => boolean;
}>;

export type ProjectRecordTransitionCounts = Readonly<{
  projectId: string; head: Expected; refsDigest: Hash; liveBlocks: number; pages: number;
}>;

type Awaitable<T> = T | Promise<T>;
export type ProjectRecordTransitionLookups = Readonly<{
  /** Exact indexed reservation check in the base lineage, including redo and reserved IDs. */
  hasNodeId?: (head: ProjectHead, nodeId: string, signal?: AbortSignal) => Awaitable<boolean>;
  /** Read a trusted S1 charge for this exact append. The type-6 header alone does not prove the charge. */
  readStepBytes?: (head: ProjectHead, append: Readonly<{ opId: string; digest: Hash; step: ProjectRecordRef<6> }>,
    signal?: AbortSignal) => Awaitable<number | null>;
  /** Counts of the pinned cursor from the authoritative index, used only at a new checkpoint. */
  readPriorCounts?: (head: ProjectHead, signal?: AbortSignal) => Awaitable<ProjectRecordTransitionCounts | null>;
  /** Independently run or retrieve the retained-history, redo, source, recipe and navigation shrink check. */
  readShrinkProof?: (head: ProjectHead, target: TransitionSize, signal?: AbortSignal) => Awaitable<ProjectRecordShrinkResult | null>;
}>;

export type VerifiedProjectRecordTransition =
  | (Transition<"append", ProjectRecordAppendFacts> & Readonly<{
    edit: VerifiedProjectRecordEdit; geometry: ProjectRecordGeometry;
    entry: Readonly<{ nodeId: string; position: number; marker: string | null }>;
  }>)
  | Transition<"move", ProjectRecordNavigationFacts>
  | (Transition<"update", ProjectRecordEditFacts> & Readonly<{ edit: VerifiedProjectRecordEdit }>)
  | Transition<"copy", Readonly<{ latest: ProjectRecordNavigationFacts | null }>>;

function invalidTransition(reason: string): never { throw new RangeError("Invalid project record transition: " + reason); }

function bindAuthority(commit: Commit, before: ProjectHead, authority: ProjectRecordTransitionAuthority): void {
  assertProjectHead(before);
  if (commit.projectId !== before.id || !matchesProjectExpected(before, commit.expected) ||
      commit.origin !== authority.origin) invalidTransition("prior head or origin binding");
  const active = authority.activeWorkflow;
  if (active === undefined || !matchesLiveGuard(commit.guard, active)) invalidTransition("workflow guard");
  if (before.summary.workflowMode === "strict_replication" && (authority.origin === "agent" ||
      commit.mutation.kind === "move" && authority.origin !== "user" &&
      !(active && !active.archived && authority.workflow?.digest === commit.digest && authority.workflow.replication))) {
    invalidTransition("strict replication");
  }
}

function checkedInterner(read: RecordReader) {
  return async (type: number, raw: Uint8Array) => {
    const ref = recordRef(type, raw);
    if (compareBytes(raw, await read(ref)) !== 0) invalidTransition("effective metadata bytes");
    return ref;
  };
}

async function openPrior(session: ProjectStagedReadSession, before: ProjectHead, signal?: AbortSignal) {
  const { readPrior, lookupPriorWorkflow } = session;
  const path = <T>(operation: ProjectPathOperation<T>) => readProjectPath(operation, readPrior, signal);
  const baseMetadata = await readProjectBaseMetadata(readPrior, before.refs.baseMetadata, before.summary.size);
  const latest = { position: before.latestVersion, editId: before.latestEditId, path: before.refs.tip };
  const tip = latest.path && decodeProjectPathNode(latest.path, await readPrior(latest.path));
  const checkpointPosition = tip?.node.checkpointPosition ?? 0;
  const base = { baseId: before.baseId, root: before.refs.base, title: baseMetadata.title,
    checkpoint: checkpointPosition === 0 ? before.checkpoint : null };
  const branch: ProjectPathBranch = { base, latest, cursor: { position: before.cursor, editId: before.headEditId, path: before.refs.cursorNode } };
  const { cursor } = await path(openProjectPath(branch));
  if (!sameRecordRef(cursor.root, before.refs.current)) invalidTransition("prior cursor directory");
  if (checkpointPosition) {
    const anchor = checkpointPosition === latest.position ? tip :
      (await path(moveProjectPath(branch, checkpointPosition))).to.record;
    const retained = anchor?.node.checkpoint;
    if (!retained || !equalRef(retained, before.checkpoint)) invalidTransition("prior latest checkpoint");
  }
  const metadata = new ProjectRecordMetadataReader(before.summary.size, readPrior, lookupPriorWorkflow, { signal });
  const current = await metadata.replay(baseMetadata, branch);
  await metadata.verifyEffectiveRefs(current.metadata, before.refs);
  const effective = Object.freeze({ current: before.refs.current, parts: before.refs.parts, workflow: before.refs.workflow });
  return { before, base, baseMetadata, branch, cursor, current, effective, metadata, path };
}

type TransitionPrior = Awaited<ReturnType<typeof openPrior>>;

function directoryRef(ref: RecordRef): ProjectRecordRef<2> {
  if (ref.type !== 2) invalidTransition("page directory type");
  return Object.freeze({ ...ref, type: 2 });
}

async function navigation(prior: TransitionPrior, session: ProjectStagedReadSession, move: ProjectPathMove): Promise<ProjectRecordNavigationFacts> {
  const { base, baseMetadata, branch, before, metadata, current } = prior;
  const titleStep = move.titleEdge ? await metadata.readStep(move.titleEdge.node.step) : null;
  projectPathMoveTitle(move, before.summary.title, titleStep ?? undefined);
  let effective: ProjectRecordEffectiveRefs = prior.effective;
  if (move.direction) {
    const target = await metadata.replay(baseMetadata, branch, move.to.token.position);
    // A retained path proves the target metadata even when its derived named-parts records have been collected.
    const refs = await metadata.deriveEffectiveRefs(target.metadata, checkedInterner(session.readReachable), current.metadata);
    const root = directoryRef(move.to.root);
    if (move.blocksChanged) await session.readPrior(root);
    effective = { current: root, ...refs };
  }
  return freezeHistoryValue({ base, baseMetadata, move, effective, titleStep });
}

function editIntent(session: ProjectStagedReadSession): ProjectEditIntent {
  if (session.intent?.kind !== "editIntent") invalidTransition("missing edit intent");
  return session.intent;
}

function admitEdit(control: ProjectRecordEditControl, before: ProjectHead, workflowRef: WorkflowStateRef,
  intent: ProjectEditIntent, rawScope: Uint8Array | null,
  authority: ProjectRecordTransitionAuthority, step: HistoryStep | null, shrink: ProjectRecordShrinkResult | null,
  signal?: AbortSignal, opening?: ProjectRecordSideEvidence) {
  const cells: ScenePatch["cells"][number][] = [];
  const occupied = new Map<string, ScenePatch["cells"][number]["before"]>();
  // The caller has verified the step's before pages against the pinned directory before exposing any cells.
  if (step) {
    for (let i = 0; i < step.blockCount; i++) {
      const { before, after } = step.blockAt(i);
      const position = step.positionAt(i);
      const cell = freezeHistoryValue({ position, before: before && encodeBlock(before), after: after && encodeBlock(after) });
      if (cell.before) occupied.set(coordinateKey(position), cell.before);
      cells.push(cell);
    }
  }
  const workflow = freezeHistoryValue(exportWorkflowState(workflowRef));
  const scene: ProjectRecordEditScene = { workflow, blockAt: position => occupied.get(coordinateKey(position)),
    authorizeCell: (cell, before) => {
      signal?.throwIfAborted();
      return authority.authorizeCell?.(cell, before, workflow) ?? "deny";
    } };
  return checkEditPolicy(control, intent, rawScope, { ...authority, head: before }, scene, cells, shrink, opening);
}

function transitionCount(value: number): boolean { return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0); }

async function verifyCheckpointCounts(before: ProjectHead, geometry: ProjectRecordGeometry, claimed: { blockCount: number; pageCount: number },
  lookups: ProjectRecordTransitionLookups, signal?: AbortSignal) {
  const counts = await lookups.readPriorCounts?.(before, signal);
  signal?.throwIfAborted();
  if (!counts || counts.projectId !== before.id || !matchesProjectExpected(before, counts.head) ||
      counts.refsDigest !== before.refsDigest || !transitionCount(counts.liveBlocks) || !transitionCount(counts.pages) ||
      counts.pages > counts.liveBlocks || (counts.pages === 0) !== (counts.liveBlocks === 0)) invalidTransition("prior checkpoint counts");
  if (claimed.blockCount !== counts.liveBlocks + geometry.liveBlockDelta ||
      claimed.pageCount !== counts.pages + geometry.pageDelta) invalidTransition("successor checkpoint counts");
}

async function verifyAppend(session: ProjectStagedReadSession, mutation: Mutation<"append">, prior: TransitionPrior,
  authority: ProjectRecordTransitionAuthority, lookups: ProjectRecordTransitionLookups, signal?: AbortSignal) {
  const { before, base, baseMetadata, branch, cursor, current, path } = prior;
  if ((before.cursor < before.latestVersion) !== (mutation.branchId !== undefined)) invalidTransition("fork binding");
  const intent = editIntent(session);
  const targetSize = intent.size.kind === "keep" ? before.summary.size : intent.size.after;
  validateProjectExtent(targetSize, baseMetadata.origin);
  if (!projectSizeFits(before.summary.size, targetSize)) invalidTransition("append shrinks project size");
  const rawScope = intent.permissions && await session.readStaged(intent.permissions.scope);
  const claimed = decodeProjectPathNode(mutation.path, await session.readStaged(mutation.path));
  const metadata = new ProjectRecordMetadataReader(targetSize, session.readReachable, session.lookupReachableWorkflow, { signal });
  const step = await metadata.readStep(mutation.step);
  const { opId, digest } = session.commit;
  const bytes = await lookups.readStepBytes?.(before, { opId, digest, step: mutation.step }, signal);
  signal?.throwIfAborted();
  if (bytes !== step.step.bytes) invalidTransition("independent S1 step charge");
  validateProjectPathStep(base, cursor.record, claimed, step);
  const occupied = await lookups.hasNodeId?.(before, step.step.id, signal);
  signal?.throwIfAborted();
  if (occupied !== false) invalidTransition("duplicate or unchecked node identity");
  const next = metadata.apply(current, step.step, before.summary.title);
  // Verify the pinned before-values and reconstruct the result once. The target size used here must
  // agree exactly with the independent admission result before this geometry can leave preflight.
  const geometry = await verifyProjectRecordGeometry({ priorRoot: before.refs.current, readPrior: session.readPrior, step: step.step, priorSize: before.summary.size, targetSize }, claimed.node.root, session.readReachable, { signal });
  const edit = admitEdit({ ...session.commit, mutation }, before, current.metadata.workflow,
    intent, rawScope, authority, step.step, null, signal);
  if (!sameProjectSize(geometry.targetSize, edit.size)) invalidTransition("admitted geometry size");
  const workflow = step.step.metadata.workflow;
  if (workflow && authority.authorizeWorkflowChange?.(workflow) !== true) invalidTransition("workflow change authority");
  const title = step.step.metadata.entry?.title;
  if (title && intent.summary?.title !== undefined && title.after !== intent.summary.title) invalidTransition("append title");
  const checkpoint = claimed.node.checkpoint ? await metadata.readCheckpoint(claimed.node.checkpoint) : null;
  const { ref, node } = await path(appendProjectPath(branch, { step, root: geometry.root, currentTitle: before.summary.title, checkpoint: checkpoint ?? undefined, hasNodeId: id => id !== step.step.id || occupied }));
  if (!sameRecordRef(ref, claimed.ref)) invalidTransition("successor path");
  if (checkpoint) {
    verifyProjectRecordCheckpoint(next, checkpoint, signal);
    await verifyCheckpointCounts(before, geometry, checkpoint.checkpoint, lookups, signal);
  }
  const refs = step.step.metadata.parts.length || workflow ?
    await metadata.deriveEffectiveRefs(next.metadata, checkedInterner(session.readReachable)) : prior.effective;
  const effective = { parts: refs.parts, workflow: refs.workflow, current: geometry.root };
  const fork = mutation.branchId === undefined ? null : await verifyFork(prior, session);
  signal?.throwIfAborted();
  return freezeHistoryValue({ kind: "append", mutation, edit, geometry,
    entry: { nodeId: node.nodeId, position: node.position, marker: step.step.metadata.entry?.marker ?? null },
    facts: { kind: "append", base, baseMetadata, cursor, successor: { ref, node }, step, checkpoint, fork, intent, size: edit.size, effective } } as const);
}

async function verifyFork(prior: TransitionPrior, session: ProjectStagedReadSession) {
  const { branch, cursor, base, path } = prior;
  const latest = await navigation(prior, session, await path(moveProjectPath(branch, branch.latest.position)));
  const { target, anchor, checkpoint } = await path(planProjectPathReplay({ base, cursor: cursor.token, latest: cursor.token }));
  // openPrior replayed the cursor from this admitted checkpoint.
  return { latest, retainedCheckpoint: { target, anchor, checkpoint } };
}

async function verifyUpdate(session: ProjectStagedReadSession, mutation: Mutation<"update">, before: ProjectHead,
  authority: ProjectRecordTransitionAuthority, lookups: ProjectRecordTransitionLookups, signal?: AbortSignal, opening?: ProjectRecordSideEvidence) {
  const intent = editIntent(session);
  const rawScope = intent.permissions && await session.readStaged(intent.permissions.scope);
  const target = intent.size.kind === "keep" ? before.summary.size : intent.size.after;
  const fits = projectSizeFits(before.summary.size, target);
  const { readPrior, lookupPriorWorkflow } = session;
  const base = await readProjectBaseMetadata(readPrior, before.refs.baseMetadata, before.summary.size);
  const metadata = new ProjectRecordMetadataReader(before.summary.size, readPrior, lookupPriorWorkflow, { signal });
  const workflow = await metadata.readEffectiveWorkflow(before.refs.workflow);
  const effective = { current: before.refs.current, parts: before.refs.parts, workflow: before.refs.workflow };
  validateProjectExtent(target, base.origin);
  const shrink = fits ? null : await lookups.readShrinkProof?.(before, target, signal) ?? null;
  signal?.throwIfAborted();
  const edit = admitEdit({ ...session.commit, mutation }, before, workflow, intent, rawScope, authority, null, shrink, signal, opening);
  return freezeHistoryValue({ kind: "update", mutation, edit, facts: { kind: "update", intent, size: edit.size, effective } } as const);
}

/**
 * Verify the retained transition using an authenticated v3 session and its independently read prior head.
 * The caller owns guarded replay, attachment and side validation, finish, next comparison and transactional rechecks.
 */
export async function verifyProjectRecordTransition(session: ProjectStagedReadSession, authenticatedPrior: ProjectHead,
  authority: ProjectRecordTransitionAuthority, lookups: ProjectRecordTransitionLookups = {},
  signal?: AbortSignal, opening?: ProjectRecordSideEvidence): Promise<VerifiedProjectRecordTransition> {
  signal?.throwIfAborted();
  const before = freezeHistoryValue(structuredClone(authenticatedPrior));
  const { commit } = session;
  bindAuthority(commit, before, authority);
  const { mutation } = commit;
  if (mutation.kind === "update") return verifyUpdate(session, mutation, before, authority, lookups, signal, opening);
  const prior = await openPrior(session, before, signal);
  switch (mutation.kind) {
    case "append": return verifyAppend(session, mutation, prior, authority, lookups, signal);
    case "move": {
      const move = await prior.path(moveProjectPath(prior.branch, mutation.cursor));
      if (!equalRef(move.to.token.path, mutation.path) || move.blocksChanged !== mutation.blocksChanged) {
        invalidTransition("move target or block effect");
      }
      const facts = await navigation(prior, session, move);
      signal?.throwIfAborted();
      return Object.freeze({ kind: "move", mutation, facts: Object.freeze({ kind: "move", ...facts }) });
    }
    case "copy": {
      const latest = mutation.at === "latest" && before.cursor < before.latestVersion ?
        await navigation(prior, session, await prior.path(moveProjectPath(prior.branch, before.latestVersion))) : null;
      signal?.throwIfAborted();
      return Object.freeze({ kind: "copy", mutation, facts: Object.freeze({ kind: "copy", latest }) });
    }
    default: return invalidTransition("unsupported mutation");
  }
}

export const MAX_PROJECT_RECORD_BATCH_ITEMS = 64;
export const MAX_PROJECT_RECORD_BATCH_RAW_BYTES = MAX_V6_RECORD_BYTES;
const maxBatchFrameBytes = MAX_PROJECT_RECORD_BATCH_RAW_BYTES +
  MAX_PROJECT_RECORD_BATCH_ITEMS * (MAX_PROJECT_RECORD_FRAME_BYTES - MAX_V6_RECORD_BYTES);
export const PROJECT_RECORD_BATCH_KIND = "project-record-batch@3";
const MAX_WORKER_ERROR_LENGTH = 512;
const MAX_PROJECT_SIDE_REFS = 16;

export type ProjectRecordBatchRequest = Readonly<{
  kind: typeof PROJECT_RECORD_BATCH_KIND; id: number; records: readonly DataRecord[];
}>;
export type ProjectRecordBatchReply = Readonly<{ kind: typeof PROJECT_RECORD_BATCH_KIND; id: number } & (
  { frames: readonly Uint8Array[] } | { error: string }
)>;
export type EncodeProjectRecordBatch = (records: readonly DataRecord[], signal?: AbortSignal) => Promise<readonly Uint8Array[]>;

function checkProjectRaw(type: number, raw: Uint8Array) {
  if (!Number.isInteger(type) || type < 1 || type > 10) throw new TypeError("Invalid project record type");
  if (!(raw instanceof Uint8Array)) throw new TypeError("Expected project record bytes");
  checkRecordRawLength(type, raw.byteLength);
}

function checkRecordBatch(records: readonly DataRecord[]) {
  if (!Array.isArray(records) || records.length === 0 || records.length > MAX_PROJECT_RECORD_BATCH_ITEMS) {
    throw new RangeError("Invalid project record batch count");
  }
  let bytes = 0;
  for (const { type, raw, codec } of records) {
    checkProjectRaw(type, raw);
    if (codec !== undefined && codec !== 0 && codec !== 1) throw new TypeError("Invalid project record codec");
    bytes += raw.byteLength;
  }
  if (bytes > MAX_PROJECT_RECORD_BATCH_RAW_BYTES) throw new RangeError("Project record batch byte limit exceeded");
}

function checkFrameBatch(frames: readonly Uint8Array[], count: number) {
  if (!Array.isArray(frames) || frames.length !== count) throw new TypeError("Project record batch frame count mismatch");
  let bytes = 0;
  for (const frame of frames) {
    if (!(frame instanceof Uint8Array) || frame.byteLength > MAX_PROJECT_RECORD_FRAME_BYTES) {
      throw new TypeError("Invalid project record batch frame");
    }
    bytes += frame.byteLength;
  }
  if (bytes > maxBatchFrameBytes) throw new RangeError("Project record batch frame byte limit exceeded");
}

/** Worker computation. Each output element is a complete v6 header and stored payload. */
export function encodeProjectRecordBatch(records: readonly DataRecord[]): Uint8Array[] {
  checkRecordBatch(records);
  return records.map(record => encodeProjectRecordFrame(record).frame);
}

export function executeProjectRecordBatch(request: ProjectRecordBatchRequest): ProjectRecordBatchReply {
  const { id, kind } = request;
  try {
    if (kind !== PROJECT_RECORD_BATCH_KIND || !Number.isSafeInteger(id) || id < 1 || Object.keys(request).length !== 3) {
      throw new TypeError("Invalid project record batch request");
    }
    return { kind, id, frames: encodeProjectRecordBatch(request.records) };
  } catch (error) {
    return { kind: PROJECT_RECORD_BATCH_KIND, id: Number.isSafeInteger(id) ? id : 0,
      error: (error instanceof Error ? error.message : String(error)).slice(0, MAX_WORKER_ERROR_LENGTH) };
  }
}

type ProjectRecordWorkerPort = Pick<Worker, "addEventListener" | "removeEventListener" | "postMessage" | "terminate">;

/** Own a dedicated worker with at most one outstanding batch. Closing it cancels that batch. */
export function createProjectRecordBatchEncoder(port: ProjectRecordWorkerPort): {
  encode: EncodeProjectRecordBatch;
  close(): void;
} {
  let closed = false;
  let id = 0;
  let cancel: ((error: unknown) => void) | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    cancel?.(new Error("Project record worker closed"));
    port.terminate();
  };

  const encode: EncodeProjectRecordBatch = async (records, signal) => {
    signal?.throwIfAborted();
    if (closed || cancel) throw new Error("Project record worker is closed or busy");
    checkRecordBatch(records);
    const owned = records.map(({ type, raw, codec }) => ({ type, raw: new Uint8Array(raw), ...(codec !== undefined && { codec }) }));
    const request: ProjectRecordBatchRequest = { kind: PROJECT_RECORD_BATCH_KIND, id: ++id, records: owned };
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        cancel = undefined;
        signal?.removeEventListener("abort", abort);
        port.removeEventListener("message", message);
        port.removeEventListener("error", failed);
        port.removeEventListener("messageerror", failed);
      };
      const fail = (error: unknown) => {
        cleanup();
        reject(error);
      };
      const abort = () => { fail(signal?.reason); close(); };
      const failed = () => { fail(new Error("Project record worker failed")); close(); };
      const message = ({ data }: MessageEvent<ProjectRecordBatchReply>) => {
        try {
          if (data?.kind !== request.kind || data.id !== request.id || Object.keys(data).length !== 3) {
            throw new TypeError("Invalid project record worker reply");
          }
          if ("error" in data) {
            if (typeof data.error !== "string" || data.error.length > MAX_WORKER_ERROR_LENGTH) {
              throw new TypeError("Invalid project record worker error");
            }
            throw new Error(data.error);
          }
          checkFrameBatch(data.frames, records.length);
          cleanup();
          resolve(data.frames);
        } catch (error) { fail(error); close(); }
      };
      cancel = fail;
      signal?.addEventListener("abort", abort, { once: true });
      port.addEventListener("message", message);
      port.addEventListener("error", failed);
      port.addEventListener("messageerror", failed);
      try { port.postMessage(request, owned.map(record => record.raw.buffer)); }
      catch (error) { fail(error); close(); }
    });
  };
  return { encode, close };
}

export type ProjectRecordCommitPlan = Omit<UnsignedProjectCommit, "formatVersion" | "projectId" | "opId" | "expected" | "seal">;

export type ProjectRecordPreparationSession = Readonly<{
  head: ProjectHead | null;
  /** Await each call before producing the next record. */
  intern(type: number, raw: Uint8Array): Promise<RecordRef>;
  /** Read an existing reference under the captured head's pin, independently checking its bytes. */
  readRecord(ref: RecordRef): Promise<Uint8Array>;
  flush(): Promise<void>;
  renew(expiresAt: number): Promise<void>;
}>;

type PreparationMethods = "readHead" | "pin" | "release" | "getRecords" | "stage" | "seal";

export type ProjectRecordPreparationOptions = Readonly<{
  store: Pick<ProjectRecordStore, PreparationMethods> & Partial<Omit<ProjectRecordStore, PreparationMethods>> &
    Partial<Pick<ProjectRecordStoreExtension, "renewStage" | "renewPin">>;
  lease: Stage; expected: Expected | null; encodeBatch: EncodeProjectRecordBatch;
  /** Bounded cursor over verified metadata for this sealed lease, in ascending global hash order. */
  readStageRefs?(lease: Stage, signal?: AbortSignal): AsyncIterable<RecordRef>;
  signal?: AbortSignal;
  verifyBefore?(): boolean | void | Promise<boolean | void>;
  verifyAfter?(commit: Commit): boolean | void | Promise<boolean | void>;
}>;

/** The planner owns a single bounded batch and an optional pin on the expected head.
 * The storage adapter seals the stage. Publication performs the actual head CAS. */
export async function prepareProjectRecordWrite(options: ProjectRecordPreparationOptions,
  plan: (session: ProjectRecordPreparationSession) => Promise<ProjectRecordCommitPlan>): Promise<Commit> {
  const { expected, store, encodeBatch, signal } = options;
  let { lease } = options;
  const { projectId, opId } = lease;
  const records = new Map<string, DataRecord>();
  let bytes = 0;
  let flushing = false;
  let planning = true;
  const check = () => {
    signal?.throwIfAborted();
    if (Date.now() >= lease.expiresAt) throw new Error("Project stage lease expired");
  };
  async function flush() {
    if (!planning) throw new Error("Project record planning has ended");
    if (!records.size) return;
    flushing = true;
    try {
      const batch = Array.from(records.values());
      const frames = await encodeBatch(batch, signal);
      checkFrameBatch(frames, batch.length);
      check();
      await store.stage(lease, frames);
      check();
      records.clear();
      bytes = 0;
    } finally { flushing = false; }
  }
  async function intern(type: number, raw: Uint8Array) {
    if (flushing) throw new Error("Await the current project stage operation");
    checkProjectRaw(type, raw);
    const ref = recordRef(type, raw);
    if (records.has(ref.hash)) return ref;
    const copy = new Uint8Array(raw);
    if (records.size === MAX_PROJECT_RECORD_BATCH_ITEMS || bytes + copy.length > MAX_PROJECT_RECORD_BATCH_RAW_BYTES) await flush();
    records.set(ref.hash, { type, raw: copy });
    bytes += copy.length;
    return ref;
  }
  check();
  const head = await store.readHead(projectId);
  if (!matchesProjectExpected(head, expected)) throw new Error("The confirmed head changed during preparation");
  const pin = expected && await store.pin(expected, projectId);
  try {
    check();
    if (await options.verifyBefore?.() === false) throw new Error("Project preparation binding changed before staging");
    const changes = await plan({
      head, intern, flush,
      async readRecord(ref) {
        if (!pin) throw new Error("Project preparation has no existing head pin");
        const [raw] = await store.getRecords([ref], pin);
        if (!raw || !sameRecordRef(recordRef(ref.type, raw), ref)) throw new TypeError("Pinned project record identity mismatch");
        return raw;
      },
      async renew(expiresAt) {
        if (!store.renewStage || pin && !store.renewPin) throw new Error("Stage renewal unavailable");
        if (pin) await store.renewPin!(pin);
        lease = await store.renewStage(lease, expiresAt);
      },
    });
    if (changes.sideRefs.length > MAX_PROJECT_SIDE_REFS || changes.sideChecks.length !== changes.sideRefs.length) {
      throw new TypeError("Invalid project preparation side slot count");
    }
    const input = { ...changes, formatVersion: 3 as const, projectId, opId, expected };
    const delta = await intern(10, projectDeltaBytes(input));
    await flush();
    planning = false;
    const seal = await store.seal(lease, delta.hash);
    check();
    // Only the desktop bridge transfers stage references across a process boundary.
    if (options.readStageRefs) {
      const received = new ProjectStageSealAccumulator(lease.stageId, delta.hash);
      for await (const ref of options.readStageRefs(lease, signal)) received.add(ref);
      if (!sameSeal(seal, received.finish())) throw new TypeError("Project stage seal mismatch");
    }
    const commit = prepareProjectCommit({ ...input, seal });
    if (await options.verifyAfter?.(commit) === false) throw new Error("Project preparation binding changed after staging");
    if (options.readStageRefs && !matchesProjectExpected(await store.readHead(projectId), expected)) {
      throw new Error("The confirmed head changed during preparation");
    }
    return commit;
  } finally {
    if (pin) await store.release(pin);
  }
}

type Stream<T> = Iterable<T> | AsyncIterable<T>;
export type ProjectRecordHeadKind = "project" | "backup" | "fork" | "recovery" | "draft";
export type ProjectRecordMembershipKind = "readerPin" | "exportPin" | "backup" | "fork" | "recovery" | "draft" |
  "side" | "result" | "tombstone" | "extension";
export type ProjectRecordRootRef = Readonly<{ key: string; purpose: ProjectRecordHeadKind | ProjectRecordMembershipKind | "stage" }>;
export type ProjectRecordReachRole = "baseMetadata" | "baseParts" | "currentParts" | "baseWorkflow" | "currentWorkflow" |
  "historyWorkflow" | "path" | "step" | "checkpoint" | "currentGeometry" | "retainedGeometry" | "attachments" | "membership";
export type ProjectRecordMark = (ref: RecordRef, root: ProjectRecordRootRef, role: ProjectRecordReachRole,
  signal?: AbortSignal) => Awaitable<void>;

export interface ProjectRecordReachReader {
  /** Resolve only the immutable bytes in this backend-selected graph or membership scope. */
  read(ref: RecordRef, signal?: AbortSignal): Promise<Uint8Array>;
}

type GeometryFacts = Readonly<{ ref: RecordRef; pages: number; blocks: number }>;

/** Fresh scratch namespace for this root and this mark pass. A cached closure must already be marked in this namespace. */
export interface ProjectRecordHeadMarkIndex {
  claimNode(id: string): Awaitable<boolean>;
  addMarker(marker: string): Awaitable<void>;
  hasMarker(marker: string): Awaitable<boolean>;
  geometry?: Readonly<{ get(ref: RecordRef): Awaitable<GeometryFacts | undefined>; put(facts: GeometryFacts): Awaitable<void>; }>;
}

export type ProjectRecordHeadRoot = Readonly<{
  kind: "head"; key: string; purpose: ProjectRecordHeadKind; head: ProjectHead;
  source: ProjectRecordReachReader & { lookupWorkflow(hash: string, signal?: AbortSignal): ReturnType<WorkflowRecordLookup>; };
  index: ProjectRecordHeadMarkIndex;
  /** Authority for a flattened cursor imported as this base, bound to the persisted base and recipe by the adapter. */
  currentOnlyBaseRecipe?: (marker: string, signal?: AbortSignal) => Awaitable<boolean>;
}>;

type MembershipInventory = Readonly<{
  key: string;
  /** From the same immutable inventory version, independently of the iterator. */
  count: number;
  /** Unique typed addresses in ascending (lowercase hex) hash order. */
  members: Stream<RecordRef>; source: ProjectRecordReachReader;
}>;

export type ProjectRecordMembershipRoot = MembershipInventory & Readonly<{
  kind: "membership"; purpose: ProjectRecordMembershipKind; expiresAt?: number;
  /** Required for side, result and tombstone roots. Bind to the actual durable owner row. */
  anchor?: RecordRef;
}>;

/** All membership of a stage whose inventory has yet to be retired, including unsealed and expired inventories. */
export type ProjectRecordStageRoot = MembershipInventory & Readonly<{ kind: "stage"; stage: Stage; seal?: Seal; }>;
export type ProjectRecordReachRoot = ProjectRecordHeadRoot | ProjectRecordMembershipRoot | ProjectRecordStageRoot;

/** Non-reusable versions covering root/inventory publication and every lease mutation, respectively. */
export type ProjectRecordSweepFence = Readonly<{ generation: string; leaseGeneration: string }>;
export type ProjectRecordMarkSnapshot = Readonly<{
  fence: ProjectRecordSweepFence; now: number; rootCount: number;
  /** Complete pool-wide root inventory in strictly increasing key order (JS code-unit order). */
  roots: Stream<ProjectRecordReachRoot>;
  /** A fresh pass-specific index keyed physically by global hash. Throw on conflicting type or length. */
  mark: ProjectRecordMark;
}>;

export interface ProjectRecordSweepSource {
  /** Capture roots, independent counts, immutable readers and pass-local indexes from the same pool snapshot. */
  capture(signal?: AbortSignal): Promise<ProjectRecordMarkSnapshot>;
  /** In the delete transaction, call canSweep with authoritative versions and a fresh clock before any delete. On refusal return zero.
   * Consult this snapshot's mark index, enforce the limit and honor cancellation before committing atomically. */
  sweepIfCurrent(snapshot: ProjectRecordMarkSnapshot, limit: number,
    canSweep: (live: ProjectRecordSweepFence, now: number) => boolean, signal?: AbortSignal): Promise<number>;
}

function invalidReachability(field: string): never {
  throw new TypeError(`Invalid project record reachability ${field}`);
}

function reachabilityCount(value: number): boolean { return Number.isSafeInteger(value) && value >= 0; }

function checkAddress(ref: RecordRef): void {
  if (!ref || !(Number.isInteger(ref.type) && ref.type >= 1 && ref.type <= 10 || isOptionalRecordType(ref.type))) invalidReachability("record type");
  checkRecordRawLength(ref.type, ref.rawBytes);
  hashToBytes(ref.hash);
}

function checkRaw(ref: RecordRef, raw: Uint8Array): void {
  if (!(raw instanceof Uint8Array) || raw.byteLength !== ref.rawBytes || !sameRecordRef(recordRef(ref.type, raw), ref)) {
    invalidReachability(`record bytes for ${ref.hash}`);
  }
}

function trackedRead(source: ProjectRecordReachReader, root: ProjectRecordRootRef, mark: ProjectRecordMark,
  signal?: AbortSignal) {
  return (role: ProjectRecordReachRole): RecordReader => async ref => {
    signal?.throwIfAborted();
    checkAddress(ref);
    const raw = await source.read(ref, signal);
    signal?.throwIfAborted();
    checkRaw(ref, raw);
    await mark(ref, root, role, signal);
    signal?.throwIfAborted();
    return raw;
  };
}

function trackedWorkflow(source: ProjectRecordHeadRoot["source"], root: ProjectRecordRootRef,
  mark: ProjectRecordMark, signal?: AbortSignal) {
  return (hash: string, role: ProjectRecordReachRole, expected?: RecordRef) => readWorkflowIndex(hash, async address => {
    const { header, raw } = await source.lookupWorkflow(address, signal);
    signal?.throwIfAborted();
    checkAddress(header);
    if (header.type !== 10 || header.hash !== address || (address === hash && expected && !sameRecordRef(expected, header))) {
      invalidReachability("workflow address");
    }
    checkRaw(header, raw);
    await mark(header, root, role, signal);
    signal?.throwIfAborted();
    return { header, raw };
  });
}

// Retained geometry predates any later shrink. The current bounds are checked independently.
function retainedGeometry(read: RecordReader, index: ProjectRecordHeadMarkIndex, signal?: AbortSignal) {
  async function facts(ref: RecordRef, load: () => Promise<GeometryFacts>): Promise<GeometryFacts> {
    signal?.throwIfAborted();
    const cached = await index.geometry?.get(ref);
    signal?.throwIfAborted();
    if (cached) {
      if (!sameRecordRef(cached.ref, ref) || !reachabilityCount(cached.pages) || !reachabilityCount(cached.blocks) ||
          (ref.type === 3 && cached.pages !== 1)) invalidReachability("cached geometry facts");
      return cached;
    }
    const verified = await load();
    await index.geometry?.put(verified);
    signal?.throwIfAborted();
    return verified;
  }
  return (ref: RecordRef) => facts(ref, async () => {
    let pages = 0, blocks = 0;
    for await (const { page } of createPageReader(read).readDirectory(ref)) {
      const row = await facts(page, async () => ({ ref: page, pages: 1, blocks: (await createPageReader(read).readPage(page)).nonEmptyCount }));
      pages += row.pages;
      blocks += row.blocks;
    }
    return { ref, pages, blocks };
  });
}

const baseToken: ProjectPathToken = Object.freeze({ position: 0, editId: null, path: null });

function pathToken(record: ProjectPathRecord | null): ProjectPathToken {
  return record ? { position: record.node.position, editId: record.node.nodeId, path: record.ref } : baseToken;
}

function requireSameRef(actual: RecordRef, expected: RecordRef | null, field: string): void {
  if (!expected || !sameRecordRef(actual, expected)) invalidReachability(field);
}

function checkPointCounts(geometry: GeometryFacts, counts: { pageCount: number; blockCount: number }): void {
  if (geometry.pages !== counts.pageCount || geometry.blocks !== counts.blockCount) invalidReachability("checkpoint directory counts");
}

async function markRetainedPath(input: ProjectRecordHeadRoot, base: ProjectPathBase,
  read: ReturnType<typeof trackedRead>, workflow: ReturnType<typeof trackedWorkflow>, signal?: AbortSignal): Promise<void> {
  const { head, index } = input;
  const { refs } = head;
  const readPath = read("path"), readStep = read("step"), readCheckpoint = read("checkpoint");
  const readWorkflow = (hash: string) => workflow(hash, "historyWorkflow");
  const opened = await readProjectPath(openProjectPath({ base, cursor: { position: head.cursor, editId: head.headEditId, path: refs.cursorNode },
    latest: { position: head.latestVersion, editId: head.latestEditId, path: refs.tip },
  }), readPath, signal);
  requireSameRef(opened.cursor.root, refs.current, "selected directory");
  const geometry = retainedGeometry(read("retainedGeometry"), index, signal);
  const baseCheckpoint = opened.latest.record?.node.checkpointPosition ? null : head.checkpoint;
  let foundCheckpoint = false;
  for (let record = opened.latest.record; record;) {
    signal?.throwIfAborted();
    const { node } = record;
    if (node.position === head.cursor) requireSameRef(record.ref, refs.cursorNode, "cursor lineage");
    if (await index.claimNode(node.nodeId) !== true) invalidReachability("duplicate step identity");
    const previous: ProjectPathRecord | null = node.previous ? decodeProjectPathNode(node.previous, await readPath(node.previous)) : null;
    const step = await readProjectPathStep(node.step, readStep, readWorkflow, { signal });
    const checkpoint = node.checkpoint ? await readProjectPathCheckpoint(node.checkpoint, readCheckpoint, readWorkflow, { signal }) : undefined;
    const prior = pathToken(previous);
    // Reuse canonical append derivation to check every step and skip edge. Display titles may have been independently retitled or copied.
    const canonical = await readProjectPath(appendProjectPath({ base, cursor: prior, latest: prior }, {
      step, root: node.root, currentTitle: step.step.metadata.entry?.title?.before ?? previous?.node.title ?? base.title,
      checkpoint, hasNodeId: () => false,
    }), readPath, signal);
    requireSameRef(canonical.ref, record.ref, "retained path edge");
    const shape = await geometry(node.root);
    if (checkpoint) {
      if (!foundCheckpoint) requireSameRef(checkpoint.ref, head.checkpoint, "latest checkpoint");
      foundCheckpoint = true;
      checkPointCounts(shape, checkpoint.checkpoint);
    }
    const marker = step.step.metadata.entry?.marker;
    if (marker !== undefined) await index.addMarker(marker);
    record = previous;
  }
  const baseShape = await geometry(refs.base);
  if (baseCheckpoint) {
    const checkpoint = await readProjectPathCheckpoint(baseCheckpoint, readCheckpoint, readWorkflow, { signal });
    const point: ProjectPathPoint = { token: baseToken, root: base.root, title: base.title, record: null };
    validateProjectPathCheckpoint({ ...base, checkpoint: baseCheckpoint }, point, checkpoint);
    checkPointCounts(baseShape, checkpoint.checkpoint);
  } else if (!foundCheckpoint && head.checkpoint) invalidReachability("missing latest checkpoint");
}

// The bounded v3 row carries no original base size. Later resize only constrains the selected state.
const historicalSize = Object.freeze({ width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER, length: Number.MAX_SAFE_INTEGER });

/** Background audit. Marks are provisional until the function and the enclosing whole-pool pass succeed. */
export async function markProjectRecordHead(input: ProjectRecordHeadRoot, mark: ProjectRecordMark, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const { key, purpose, head, source, index, currentOnlyBaseRecipe } = input;
  const root = Object.freeze({ key, purpose });
  assertProjectHead(head);
  const read = trackedRead(source, root, mark, signal), workflow = trackedWorkflow(source, root, mark, signal);
  const { refs, summary } = head;
  const metadata = await readProjectBaseMetadata(read("baseMetadata"), refs.baseMetadata, summary.size);
  if (metadata.parts) await readV6ProjectNamedParts(metadata.parts, historicalSize, read("baseParts"), { signal });
  if (refs.parts) await readV6ProjectNamedParts(refs.parts, summary.size, read("currentParts"), { signal });
  if (metadata.workflow) await workflow(metadata.workflow.hash, "baseWorkflow", metadata.workflow);
  if (refs.workflow) await workflow(refs.workflow.hash, "currentWorkflow", refs.workflow);
  const base: ProjectPathBase = { baseId: head.baseId, root: refs.base, title: metadata.title, checkpoint: null };
  await markRetainedPath(input, base, read, workflow, signal);
  await auditProjectRecordGeometry(refs.current, summary.size, read("currentGeometry"), { signal });
  await resolveProjectAttachments(refs.attachments, { mode: "full", size: summary.size, sourceFormat: summary.sourceFormat }, read("attachments"), {
    signal,
    assets: { hasRecipeMarker: async marker => {
      signal?.throwIfAborted();
      const retained = await index.hasMarker(marker);
      signal?.throwIfAborted();
      return retained === true || await currentOnlyBaseRecipe?.(marker, signal) === true;
    } },
  });
  signal?.throwIfAborted();
}

function membershipSeal(root: ProjectRecordStageRoot): ProjectStageSealAccumulator | undefined {
  assertProjectStage(root.stage);
  if (root.seal === undefined) return;
  assertProjectSeal(root.seal);
  if (root.seal.stageId !== root.stage.stageId) invalidReachability("stage seal binding");
  return new ProjectStageSealAccumulator(root.seal.stageId, root.seal.delta);
}

async function markMembership(input: ProjectRecordMembershipRoot | ProjectRecordStageRoot, now: number,
  mark: ProjectRecordMark, signal?: AbortSignal): Promise<void> {
  const stage = input.kind === "stage";
  const root = Object.freeze({ key: input.key, purpose: stage ? "stage" as const : input.purpose });
  const anchor = stage ? undefined : input.anchor;
  if (!stage && input.expiresAt !== undefined) {
    if (!reachabilityCount(input.expiresAt)) invalidReachability("lease expiry");
    if (input.expiresAt <= now) return;
  }
  if (!stage && (input.purpose === "side" || input.purpose === "result" || input.purpose === "tombstone") && anchor?.type !== 10) {
    invalidReachability("durable membership anchor");
  }
  if (anchor) checkAddress(anchor);
  const seal = stage ? membershipSeal(input) : undefined;
  if (!reachabilityCount(input.count)) invalidReachability("membership count");
  const read = trackedRead(input.source, root, mark, signal)("membership");
  let foundAnchor = false, previous = "", seen = 0;
  for await (const ref of input.members) {
    signal?.throwIfAborted();
    checkAddress(ref);
    if (ref.hash <= previous || ++seen > input.count) invalidReachability("membership order or count");
    if (stage && ref.type > 10) invalidReachability("stage member type");
    if (anchor?.hash === ref.hash) {
      requireSameRef(ref, anchor, "membership anchor address");
      foundAnchor = true;
    }
    await read(ref);
    seal?.add(ref);
    previous = ref.hash;
  }
  if (seen !== input.count || (anchor && !foundAnchor)) invalidReachability("incomplete membership");
  if (seal && stage && input.seal) {
    const actual = seal.finish(), expected = input.seal;
    if (actual.root !== expected.root || actual.count !== expected.count || actual.bytes !== expected.bytes) invalidReachability("stage seal inventory");
  }
  signal?.throwIfAborted();
}

/** Consume an immutable pool-wide snapshot. Only a completed pass is eligible for the adapter's atomic sweep. */
export async function collectProjectRecords(source: ProjectRecordSweepSource, limit: number, signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted();
  if (!reachabilityCount(limit)) invalidReachability("sweep limit");
  if (!limit) return 0;
  const snapshot = await source.capture(signal);
  const { now, rootCount, roots, mark } = snapshot;
  const fence = Object.freeze({ ...snapshot.fence });
  if (!reachabilityCount(now) || !reachabilityCount(rootCount) || typeof fence.generation !== "string" || !fence.generation ||
      typeof fence.leaseGeneration !== "string" || !fence.leaseGeneration) invalidReachability("snapshot fence or inventory");
  let previous = "", seen = 0;
  for await (const root of roots) {
    signal?.throwIfAborted();
    if (typeof root.key !== "string" || root.key <= previous || ++seen > rootCount) invalidReachability("root order or count");
    if (root.kind === "head") await markProjectRecordHead(root, mark, signal);
    else if (root.kind === "stage" || root.kind === "membership") await markMembership(root, now, mark, signal);
    else invalidReachability("root kind");
    previous = root.key;
  }
  if (seen !== rootCount) invalidReachability("incomplete roots");
  signal?.throwIfAborted();
  let approved = false;
  const removed = await source.sweepIfCurrent(snapshot, limit, (live, checkedAt) => {
    signal?.throwIfAborted();
    approved = reachabilityCount(checkedAt) && checkedAt >= now && fence.generation === live.generation &&
      fence.leaseGeneration === live.leaseGeneration;
    return approved;
  }, signal);
  if (removed && !approved) invalidReachability("sweep without live fence");
  if (!reachabilityCount(removed) || removed > limit) invalidReachability("sweep count");
  return removed;
}

type RecordHeadRow = ProjectHead | ProjectTombstone;
type Observed<T> = T | null | undefined;
type Access = Readonly<{ origin: ProjectWriteOrigin; read: boolean; write: boolean }>;
type OperationAccess = Access & Readonly<{ projectId: string; opId: string }>;
type CreationAccess = Access & Readonly<{ opId: string }>;

export type ProjectRecordCreationContext = Readonly<{
  authority: CreationAccess;
  /** Successful key lookup, including the original signed control from the durable transaction. */
  saved?: Observed<Readonly<{ row: ProjectCreationReceipt; original: Commit }>>;
}>;

/**
 * Independently validated write effects. Construct in the planner from verified
 * side rows and the computed secondary head. Retain with the receipt across
 * lease expiry and read under the same operation key in recovery.
 */
export type ProjectRecordReplayEffects = Readonly<{
  projectId: string; opId: string; digest: Commit["digest"]; workflow?: Readonly<ActiveWorkflowState>;
  secondary?: ProjectHead;
}>;

/** Issued by the authorized library entry point. Preserve the original head with the durable operation for replay. */
export type ProjectRecordLibraryAction = Readonly<{ projectId: string; opId: string; before: ProjectHead; }> & (
  | Readonly<{ kind: "setArchived"; origin: "user"; archived: boolean }>
  | Readonly<{ kind: "delete"; origin: "user" | "agent" }>
);

export type ProjectRecordReplayContext = Readonly<{
  authority: OperationAccess;
  /** Route authorization and the original head come from trusted transaction or durable operation state. */
  libraryAction?: ProjectRecordLibraryAction;
  /** All observations come from one authoritative transaction. Null proves absence; undefined means unread. */
  primary?: Observed<RecordHeadRow>; activeWorkflow?: Observed<Readonly<ActiveWorkflowState>>;
  receipt?: Observed<ProjectCommitReceipt>; effects?: Observed<ProjectRecordReplayEffects>;
  secondary?: Readonly<{ id: string; head?: Observed<RecordHeadRow> }>; creation?: ProjectRecordCreationContext;
}>;

export type ProjectRecordCreationDecision =
  | Readonly<{ status: "replayed"; receipt: ProjectCreationReceipt }>
  | Readonly<{ status: "missing" | "opIdReused" | "unknown" }>;

export type ProjectRecordReplayDecision = Exclude<ProjectCommitResult, { status: "committed" | "conflict" }> |
  Readonly<{ status: "ready" }> |
  (Extract<ProjectCommitResult, { status: "conflict" }> & Readonly<{ superseded?: true }>);

function recordReplayError(field: string): never {
  throw new TypeError(`Invalid v3 project replay ${field}.`);
}

function creationKey(key: ProjectCreationKey): boolean {
  return typeof key.opId === "string" && /^[A-Za-z0-9._:-]{1,128}$/u.test(key.opId) &&
    typeof key.requestDigest === "string" && /^[a-f0-9]{64}$/u.test(key.requestDigest);
}

/** Resolve the library-scoped creation identity, including after deletion or a fresh generated project ID. */
export function lookupProjectRecordCreation(key: Readonly<ProjectCreationKey>, context: ProjectRecordCreationContext): ProjectRecordCreationDecision {
  const { authority, saved } = context;
  if (!creationKey(key) || authority?.opId !== key.opId || authority.read !== true ||
      !["agent", "user", "workflow"].includes(authority.origin) || saved === undefined) return { status: "unknown" };
  if (saved === null) return { status: "missing" };
  const { row, original } = saved;
  if (row.opId !== key.opId || original.origin !== authority.origin) return { status: "unknown" };
  return row.requestDigest === key.requestDigest ? { status: "replayed", receipt: row } : { status: "opIdReused" };
}

function authorized(input: Commit, { authority }: ProjectRecordReplayContext, mode: "read" | "write"): boolean {
  return authority.projectId === input.projectId && authority.opId === input.opId &&
    authority.origin === input.origin && authority.read === true && (mode === "read" || authority.write === true);
}

function liveHead(row: Observed<RecordHeadRow>): ProjectHead | null { return row && !("kind" in row) ? row : null; }

function checkedSecondary(input: Commit, context: ProjectRecordReplayContext): RecordHeadRow | null {
  const id = secondaryId(input);
  if (id === undefined) return null;
  if (context.secondary?.id !== id) recordReplayError("secondary target identity");
  const row = context.secondary.head;
  if (row === undefined) recordReplayError("unread secondary target");
  return row;
}

/** Sole edit intent for a library archive or restore. Fresh plans still verify the staged record. */
export function projectRecordArchiveIntentBytes(archived: boolean, updated: number): Uint8Array {
  return canonicalJsonBytes({
    formatVersion: 3, kind: "editIntent", updated, summary: { archived }, size: { kind: "keep" }, permissions: null,
  });
}

function archiveIntentMatches(input: Commit): boolean {
  const next = liveHead(input.next);
  if (input.mutation.kind !== "update" || !next || typeof next.summary.archived !== "boolean") return false;
  // Compare the addressed bytes so replay can prove the exact intent after the lease expires.
  return sameRecordRef(input.mutation.intent, recordRef(10, projectRecordArchiveIntentBytes(next.summary.archived, next.summary.updated)));
}

function checkedLibraryAction(input: Commit, action: ProjectRecordReplayContext["libraryAction"]): ProjectRecordLibraryAction | undefined {
  if (!action) {
    if (input.mutation.kind === "delete" || archiveIntentMatches(input)) recordReplayError("missing library authority");
    return;
  }
  if (action.projectId !== input.projectId || action.opId !== input.opId || action.origin !== input.origin ||
      input.sideChecks.length !== 0 || input.sideRefs.length !== 0) recordReplayError("library authority binding");
  const { before } = action;
  assertProjectHead(before);
  if (before.id !== input.projectId || !sameProjectExpected(projectHeadToken(before), input.expected)) recordReplayError("library before head");
  if (action.kind === "delete") {
    if ((action.origin !== "user" && action.origin !== "agent") || input.mutation.kind !== "delete") {
      recordReplayError("library deletion authority");
    }
    const raw = canonicalJsonBytes({
      formatVersion: 3, kind: "delete", projectId: input.projectId, opId: input.opId, before: input.expected,
    });
    if (!sameRecordRef(input.mutation.tombstone, recordRef(10, raw))) recordReplayError("library deletion descriptor");
    return action;
  }
  if (action.kind !== "setArchived" || action.origin !== "user" || typeof action.archived !== "boolean") {
    recordReplayError("library archive authority");
  }
  if (Boolean(before.summary.archived) === action.archived) {
    if (input.mutation.kind !== "none" || !exact(before, input.next)) recordReplayError("library archive no-op");
    return action;
  }
  const next = liveHead(input.next);
  if (!next || next.summary.archived !== action.archived || !archiveIntentMatches(input) ||
      !exact(next, {
        ...before, generation: before.generation + 1, summary: { ...before.summary, archived: action.archived, updated: next.summary.updated },
      })) recordReplayError("library archive transition");
  return action;
}

function runWrite(input: Commit) { return input.sideChecks.find(check => check.store === "workflowRuns"); }

function decideReplay(input: Commit, context: ProjectRecordReplayContext, mode: "read" | "write"): ProjectRecordReplayDecision {
  if (!authorized(input, context, mode)) recordReplayError("authority");
  const libraryAction = checkedLibraryAction(input, context.libraryAction);
  const { primary, receipt, activeWorkflow: active } = context;
  if (primary === undefined || receipt === undefined || active === undefined) recordReplayError("missing transaction reads");
  const head = liveHead(primary);
  const current = head && projectHeadToken(head);
  if (input.creation) {
    if (!context.creation || mode === "write" && !context.creation.authority.write) recordReplayError("creation authority");
    const creation = lookupProjectRecordCreation(input.creation, context.creation);
    if (creation.status === "unknown" || (receipt && creation.status === "missing")) recordReplayError("unread creation key");
    if (creation.status === "opIdReused") return { status: "opIdReused" };
    if (creation.status === "replayed" && creation.receipt.receipt.id !== receipt?.id) {
      return { status: "conflict", current, superseded: true };
    }
  }

  // The receipt and head were published atomically. A matching opId and digest identify the write.
  if (receipt?.digest === input.digest) {
    if (runWrite(input) && context.effects === null) recordReplayError("workflow effects");
    if (!sameProjectExpected(receipt.after, liveHead(input.next))) recordReplayError("after token");
    const other = checkedSecondary(input, context);
    if (!matchesLiveGuard(receipt.replayGuard, active) || !exact(primary, input.next) ||
        (receipt.createdProjectId && !exact(other, context.effects?.secondary))) {
      return { status: "conflict", current, superseded: true };
    }
    return { status: "replayed", receipt };
  }
  if (!matchesLiveGuard(input.guard, active) || (!libraryAction && head?.summary.archived) || primary !== null && !head ||
      head === null && input.expected !== null) return { status: "conflict", current };
  if (receipt) return { status: "opIdReused" };
  const next = liveHead(input.next);
  const archiveChanged = head && next && Boolean(head.summary.archived) !== Boolean(next.summary.archived);
  if (libraryAction ? !head || !exact(head, libraryAction.before) : archiveChanged) return { status: "conflict", current };
  if (!sameProjectExpected(current, input.expected) || checkedSecondary(input, context) !== null) return { status: "conflict", current };
  return { status: "ready" };
}

/** Synchronous bounded preflight. A write-side ready decision still requires planner and seal validation. */
export function checkProjectRecordReplay(input: Commit, context: ProjectRecordReplayContext, mode: "read" | "write"): ProjectRecordReplayDecision {
  try {
    encodeProjectCommit(input);
    return decideReplay(input, context, mode);
  } catch (error) {
    return { status: "invalid", message: error instanceof Error ? error.message : "Invalid v3 project replay." };
  }
}

export type ProjectRecordApplied = Readonly<{
  primary: RecordHeadRow; effects: ProjectRecordReplayEffects | null;
  /** Header of the independently verified result record; null when there is no result. */
  result: NonNullable<Commit["result"]> | null;
}>;

/** Build the receipt from the verified write plan and the transaction's actual pre-write observations. */
export function makeProjectRecordReceipt(input: Commit, context: ProjectRecordReplayContext, applied: ProjectRecordApplied): ProjectCommitReceipt {
  if (checkProjectRecordReplay(input, context, "write").status !== "ready") recordReplayError("receipt preconditions");
  return receiptForWrite(input, context, applied);
}

function receiptForWrite(input: Commit, context: ProjectRecordReplayContext, applied: ProjectRecordApplied): ProjectCommitReceipt {
  const secondary = applied.effects?.secondary;
  const replayGuard = input.mutation.kind === "delete" ? null : applied.effects?.workflow ?? input.guard;
  const before = liveHead(context.primary);
  const after = liveHead(applied.primary);
  const receipt = {
    id: JSON.stringify([input.projectId, input.opId]), projectId: input.projectId, opId: input.opId, digest: input.digest,
    before: before && projectHeadToken(before), after: after && projectHeadToken(after), replayGuard,
    ...(secondary && { createdProjectId: secondary.id }), ...(applied.result && { result: applied.result }),
  };
  return receipt;
}

/** Verify the transport projection. Authoritative slot evidence is checked by the transaction. */
export function matchesProjectRecordReply(input: Commit, receipt: ProjectCommitReceipt): boolean {
  const run = runWrite(input);
  if (run && input.opId.startsWith("workflow-resume:")) {
    const hash = !("kind" in input.next) && input.next.refs.attachments?.hash;
    if (!hash || !receipt.replayGuard || run.runVersion !== null || input.opId !== unitResumeId(receipt.replayGuard.runVersion, hash)) return false;
  } else if (run && receipt.replayGuard?.runVersion !== (run.runVersion ?? 0) + 1) return false;
  return matchesProjectReceipt(receipt, input, run ? receipt.replayGuard :
    input.mutation.kind === "delete" ? null : input.guard);
}

export type ProjectRecordRecoveryContext = ProjectRecordReplayContext & Readonly<{
  /** The adapter has fenced the failed attempt and can rule out a later apply by that attempt. */
  attemptSettled?: true;
}>;

/** Decide recovery in the authority-bound snapshot used for the receipt and live reads. */
export function recoverProjectRecordWrite(input: Commit, context: ProjectRecordRecoveryContext): ProjectRecovery {
  const decision = checkProjectRecordReplay(input, context, "read");
  switch (decision.status) {
    case "replayed": return { status: "confirmed", receipt: decision.receipt };
    case "opIdReused": return { status: "opIdReused" };
    case "ready": return { status: context.attemptSettled === true ? "uncommitted" : "unknown" };
    case "conflict": return { status: decision.superseded === true ? "superseded" : "unknown" };
    case "invalid": return { status: "unknown" };
  }
}

export type ProjectRecordSubmissionStore = Pick<ProjectRecordStore, "commit"> & Pick<ProjectRecordStoreExtension, "recover">;
export type ProjectRecordSubmission = ProjectCommitResult | Readonly<{ status: "superseded" | "uncommitted" | "unknown" }>;
export type ProjectRecordSubmissionOptions = Readonly<{
  /** Recheck the active session, writer, selection and authority. Throw to suppress stale publication. */
  verifyCurrent: () => void;
  /** Freshly revalidate and, if needed, restage the same logical commit before its single permitted retry. */
  prepareRetry?: (input: Commit) => Commit | Promise<Commit>;
}>;

/** Only a transport failure needs recovery. Local commits and IPC decoders already return a typed result. */
export async function submitProjectRecordWrite(store: ProjectRecordSubmissionStore, input: Commit,
  { verifyCurrent, prepareRetry }: ProjectRecordSubmissionOptions): Promise<ProjectRecordSubmission> {
  let command = input;
  for (;;) {
    verifyCurrent();
    let result;
    try { result = await store.commit(command); } catch { /* Lost acknowledgement. */ }
    verifyCurrent();
    if (result) return result;
    let recovered;
    try { recovered = await store.recover(command); } catch { return { status: "unknown" }; }
    verifyCurrent();
    if (recovered.status === "confirmed") return { ...recovered, status: "replayed" };
    if (recovered.status !== "uncommitted" || !prepareRetry) return recovered;
    command = await prepareRetry(input);
    prepareRetry = undefined;
    if (command.projectId !== input.projectId || command.opId !== input.opId || command.digest !== input.digest) {
      return { status: "invalid", message: "Retry changed the signed project operation." };
    }
  }
}

type HeadRow = ProjectHead | ProjectTombstone;
type Occupancy = "present" | null;
type StorageBudget = Pick<StagedStats, "addedBytes" | "indexBytes" | "temporaryBytes" | "availableBytes">;
type RecordMeasurements = Omit<StagedStats, keyof StorageBudget>;
type SideSlot = Exclude<ProjectRecordSideRow["store"], "workflowRuns">;
type SideRead = Readonly<{ store: SideSlot; id: string }>;
export type ProjectRecordTransactionPin = Readonly<{ pinId: string; projectId: string; expected: Expected; expiresAt: number; }>;

/**
 * Metadata of a backend-owned, immutable index keyed by seal.stageId. The
 * planner walks the new snapshot outside CAS, authenticates its entire base
 * and path (including redo), constructs the index and checks all identities
 * against the committed namespace at checkedEpoch. Publication activates
 * exactly this index. Preparing or abandoning an index does not claim IDs.
 */
export type ProjectRecordSnapshotIdentityIndex = Readonly<{
  seal: Commit["seal"]; snapshot: ProjectRecordRef<10>; baseId: string; editCount: number; checkedEpoch: number;
  /** For a verified draft create, omit the existing base and this many existing prefix identities. */
  sharedPrefix?: number;
}>;

type IdentityInput =
  | Readonly<{ kind: "snapshot"; index: ProjectRecordSnapshotIdentityIndex }>
  | Readonly<{ kind: "append"; baseId: string; nodeId: string }>
  | null;

/** Each successful reservation advances the library history-identity epoch. */
export type ProjectRecordIdentityReservation = NonNullable<IdentityInput> & Readonly<{ expectedEpoch: number; nextEpoch: number; }>;

/** Facts derived from one pinned head and one sealed inventory. */
export type ProjectRecordTransactionPreflight = Readonly<{
  prior: Readonly<{ head: ProjectHead; pin: ProjectRecordTransactionPin }> | null;
  draftCopy?: ProjectRecordDraftCopySourceProof; primary: HeadRow; secondary: ProjectHead | null; identities: IdentityInput;
  result: NonNullable<Commit["result"]> | null;
  /** Verified reference-assets role hashes of the prior and resulting primary head. */
  referenceAssets: Readonly<{ before: string | null; after: string | null }>; libraryAction: ProjectRecordLibraryAction | null;
  measurements: RecordMeasurements; sides: PreparedProjectRecordSides; staged: ProjectStagedReadEvidence;
}>;

type Prepared = ProjectRecordTransactionPreflight;
export type PreparedProjectRecordTransaction = Prepared;

export type ProjectRecordTransactionReadSet = Readonly<{
  replay: Readonly<{
    /** Resolve route, library grant and read/write authority from the authenticated entry point. */
    operation: Readonly<Pick<Commit, "projectId" | "opId" | "origin">>; primary: string; activeWorkflow: string;
    /** One key for receipt and durable original control, effects and library action. */
    receipt: string; secondary: string | null;
    /** Read the separate library creation authority plus its saved row and original control. */
    creation: string | null;
  }>;
  fresh: Readonly<{
    /** One live stage/seal read and its transaction-local physical byte accounting, including WAL or equivalent. */
    stage: string; pin: string | null; draftPin?: string;
    identities: Readonly<{ baseId: string; snapshotStage: string } | { nodeId: string }> | null;
    agent: Readonly<{ windowSessionId: string; operationId: string }> | null;
    /** The workflowRuns check uses replay.activeWorkflow, the sole active-slot read. */
    sides: readonly SideRead[];
  }> | null;
}>;

export type ProjectRecordTransactionContext = Omit<ProjectRecordReplayContext, "authority" | "libraryAction"> & Readonly<{
  authority: ProjectRecordReplayContext["authority"] & Readonly<{ route: "project" | ProjectRecordLibraryAction["kind"] }>;
  /** On replay, read the original library grant with the receipt. Null proves an ordinary project operation. */
  libraryAction: ProjectRecordLibraryAction | null;
  fresh?: Readonly<{
    /** Fresh Unix milliseconds sampled when applying the decision in the transaction. */
    now: number; stage: ProjectLiveStage | null; budget: StorageBudget; pin?: ProjectRecordTransactionPin | null;
    /** Returned only after rechecking the independent source, persisted grant and exact live pin. */
    draftCopy?: ProjectRecordDraftCopySourceProof | null;
    identities?: Readonly<{
      epoch: number;
      snapshot?: ProjectRecordSnapshotIdentityIndex | null;
      base?: Readonly<{ id: string; occupancy: Occupancy }>;
      node?: Readonly<{ id: string; occupancy: Occupancy }>;
    }>;
    agent?: ProjectRecordSideLive["agent"];
    /** Explicit null proves absence. These keys name insert-only rows. */
    sides?: ReadonlyMap<string, Occupancy>;
  }>;
}>;

export type ProjectRecordTransactionWrite = Readonly<{
  /** Insert for create, replace the CAS row for changes, null for an unchanged primary. */
  primary: HeadRow | null;
  /** Insert at an unused project ID. */
  secondary: ProjectHead | null; identities: ProjectRecordIdentityReservation | null;
  /** Trusted adapter takes ownership of the rows and writes them immediately in the same transaction. */
  sides: readonly PreparedProjectRecordSide[];
  /** Apply the existing project-owned side cleanup for a delete, including removing its active slot. */
  deleteProjectId: string | null; creation: ProjectCreationReceipt | null;
  durable: Readonly<{
    original: Commit;
    receipt: Extract<ProjectCommitResult, { status: "committed" }>["receipt"];
    effects: ProjectRecordReplayEffects | null;
    libraryAction: ProjectRecordLibraryAction | null;
  }>;
}>;

export type ProjectRecordTransactionDecision =
  | Exclude<ProjectCommitResult, { status: "committed" | "invalid" }>
  | (Extract<ProjectCommitResult, { status: "invalid" }> & Readonly<{ admission?: Extract<LocalDecision, { ok: false }> }>)
  | Readonly<{ status: "ready" }>
  | Readonly<{ status: "write"; write: ProjectRecordTransactionWrite }>;

function invalidTransaction(field: string): never {
  throw new TypeError(`Invalid v3 project transaction ${field}.`);
}

/** Own mutable side buffers at the standalone transaction API boundary. */
export function prepareProjectRecordTransaction(input: ProjectRecordTransactionPreflight): Prepared {
  return { ...input, sides: { ...input.sides, rows: structuredClone(input.sides.rows) } };
}

function freshSideReads(input: Commit, prepared: Prepared): SideRead[] {
  const reads = input.sideChecks.flatMap(({ store, id }) => store === "workflowRuns" ? [] : [{ store, id }]);
  const { workflow } = prepared.sides.evidence;
  if (workflow?.archiveLookup && !reads.some(row => projectRecordSideKey(row) === workflow.archiveLookup)) {
    reads.push({ store: "workflowArchives", id: workflow.after.runId });
  }
  return reads;
}

function freshReads(input: Commit, prepared: Prepared): NonNullable<ProjectRecordTransactionReadSet["fresh"]> {
  const { identities, prior, draftCopy, sides: { evidence: { agent } } } = prepared;
  return {
    stage: input.seal.stageId, pin: prior?.pin.pinId ?? null,
    ...(draftCopy && { draftPin: draftCopy.source.pinId }),
    identities: identities?.kind === "snapshot" ? { baseId: identities.index.baseId, snapshotStage: input.seal.stageId }
      : identities?.kind === "append" ? { nodeId: identities.nodeId } : null,
    agent: agent ? { windowSessionId: agent.windowSessionId, operationId: agent.operationId } : null,
    sides: freshSideReads(input, prepared),
  };
}

/** Build exact lookup keys. Call without preparation for the initial, replay-only read phase. */
export function projectRecordTransactionReadSet(input: Commit,
  preparation?: PreparedProjectRecordTransaction): ProjectRecordTransactionReadSet {
  const { projectId, opId, origin } = input;
  if (preparation && preparation.staged.commit.seal.stageId !== input.seal.stageId) invalidTransaction("prepared control");
  return {
    replay: {
      operation: { projectId, opId, origin }, primary: projectId, activeWorkflow: projectId,
      receipt: JSON.stringify([projectId, opId]), secondary: secondaryId(input) ?? null, creation: input.creation?.opId ?? null,
    },
    fresh: preparation === undefined ? null : freshReads(input, preparation),
  };
}

function checkPrior(input: Commit, prepared: Prepared, before: ProjectHead | null,
  live: NonNullable<ProjectRecordTransactionContext["fresh"]>): boolean {
  const { prior } = prepared;
  if (!prior) {
    if (before || input.expected !== null || live.pin != null) invalidTransaction("missing or unexpected prior pin");
    return true;
  }
  const { pin } = prior;
  if (live.pin === undefined) invalidTransaction("unread prior pin");
  return before !== null && exact(before, prior.head) && live.pin !== null && exact(pin, live.pin) &&
    Number.isSafeInteger(live.pin.expiresAt) && live.pin.expiresAt > live.now;
}

function readOccupancy(row: Readonly<{ id: string; occupancy: Occupancy }> | undefined, id: string): Occupancy {
  if (!row || row.id !== id || row.occupancy !== null && row.occupancy !== "present") invalidTransaction("identity slot");
  return row.occupancy;
}

/** Preparation binds each identity to the derived head. Publication only needs to
 * compare the live reservation, epoch and vacant slots with that snapshot. */
function checkIdentities(planned: IdentityInput, live: NonNullable<ProjectRecordTransactionContext["fresh"]>):
  ProjectRecordIdentityReservation | null | false {
  if (!planned) return null;
  const { identities } = live;
  if (!identities || !counter(identities.epoch) || identities.epoch === Number.MAX_SAFE_INTEGER) invalidTransaction("identity epoch");
  const { epoch } = identities;
  if (planned.kind === "snapshot") {
    const { index } = planned;
    if (identities.snapshot === undefined) invalidTransaction("unread snapshot identity index");
    if (index.sharedPrefix === undefined && readOccupancy(identities.base, index.baseId)) return false;
    if (epoch !== index.checkedEpoch || !exact(identities.snapshot, index)) return false;
  } else if (readOccupancy(identities.node, planned.nodeId)) return false;
  return { ...planned, expectedEpoch: epoch, nextEpoch: epoch + 1 };
}

function recheckSides(input: Commit, prepared: Prepared, context: ProjectRecordTransactionContext,
  before: ProjectHead | null, after: ProjectHead | null) {
  const reads = freshSideReads(input, prepared);
  const observed = context.fresh?.sides;
  if ((observed?.size ?? 0) !== reads.length) invalidTransaction("side read set");
  const sideVersions = new Map<string, Occupancy | number>();
  for (const row of reads) {
    const key = projectRecordSideKey(row);
    const version = observed?.get(key);
    if (version !== "present" && version !== null) invalidTransaction("unread insert-only side slot");
    sideVersions.set(key, version);
  }
  if (input.sideChecks.some(check => check.store === "workflowRuns")) {
    sideVersions.set(projectRecordSideKey({ store: "workflowRuns", id: input.projectId }), context.activeWorkflow?.runVersion ?? null);
  }
  return checkPreparedSides(prepared.sides.evidence, {
    authorizedOrigin: context.authority.origin, agent: context.fresh?.agent,
    before: before && { ...before, referenceAssetsId: prepared.referenceAssets.before },
    after: after && { ...after, referenceAssetsId: prepared.referenceAssets.after }, mutation: input.mutation.kind, activeWorkflow: context.activeWorkflow, sideVersions,
  });
}

function writePlan(prepared: Prepared, replay: ProjectRecordReplayContext, identities: ProjectRecordIdentityReservation | null,
  before: ProjectHead | null): ProjectRecordTransactionWrite {
  const { staged: { commit }, primary, secondary, sides: { evidence: sideEvidence }, result, libraryAction } = prepared;
  if (secondary && (!before || secondary.lineage !== before.lineage || secondary.summary.origin?.projectId !== before.id ||
      secondary.summary.origin.revision !== before.generation)) recordReplayError("secondary source");
  const workflow = sideEvidence.workflow?.after;
  const effects = secondary || workflow ? Object.freeze({
    projectId: commit.projectId, opId: commit.opId, digest: commit.digest,
    ...(workflow && { workflow }), ...(secondary && { secondary }),
  }) : null;
  const receipt = receiptForWrite(commit, replay, { primary, effects, result });
  return Object.freeze({
    primary: before && exact(before, primary) ? null : primary, secondary, identities, sides: prepared.sides.rows,
    deleteProjectId: commit.mutation.kind === "delete" ? commit.projectId : null,
    creation: commit.creation ? Object.freeze({ ...commit.creation, receipt }) : null,
    durable: Object.freeze({ original: commit, receipt, effects, libraryAction }),
  });
}

function decideFresh(input: Commit, context: ProjectRecordTransactionContext, replay: ProjectRecordReplayContext,
  prepared: Prepared): ProjectRecordTransactionDecision {
  const { fresh } = context;
  if (!fresh || fresh.stage === undefined || !fresh.budget || context.activeWorkflow === undefined) invalidTransaction("missing fresh reads");
  recheckProjectStagedRead(prepared.staged, fresh.stage, fresh.now);
  const before = liveHead(context.primary);
  const conflict = { status: "conflict", current: before && projectHeadToken(before) } as const;
  if (prepared.draftCopy) {
    if (context.primary !== null || !matchesDraftPublicationInput(prepared.draftCopy, input) ||
        !fresh.draftCopy || !exact(prepared.draftCopy, fresh.draftCopy)) return conflict;
  } else if (fresh.draftCopy) invalidTransaction("unexpected draft source");
  if (!checkPrior(input, prepared, before, fresh) || !exact(prepared.libraryAction, context.libraryAction)) return conflict;
  const after = liveHead(prepared.primary);
  const identities = checkIdentities(prepared.identities, fresh);
  if (identities === false) return conflict;
  const sides = recheckSides(input, prepared, context, before, after);
  if (sides.status === "conflict") return conflict;
  if (sides.status === "invalid") return { status: "invalid", message: sides.message };
  const admission = checkLimits({ ...prepared.measurements, ...fresh.budget });
  if (!admission.ok) return { status: "invalid", message: "Local project admission failed (" + admission.metric + ").", admission };
  return { status: "write", write: writePlan(prepared, replay, identities, before) };
}

/** Both the early receipt lookup and the final CAS decide once per observed snapshot. */
function inspectWrite(input: Commit, context: ProjectRecordTransactionContext) {
  const { authority, libraryAction, primary, activeWorkflow, receipt, effects, secondary, creation } = context;
  if (receipt && effects === undefined) invalidTransaction("unread effects");
  if (libraryAction === undefined || authority.route !== (libraryAction?.kind ?? "project")) invalidTransaction("library route");
  const replay = { authority, libraryAction: libraryAction ?? undefined, primary, activeWorkflow, receipt, effects, secondary, creation };
  const decision = decideReplay(input, replay, "write");
  return { replay, decision: decision.status === "conflict" ? conflict(primary) : decision };
}

export function decideProjectRecordTransaction(input: Commit, context: ProjectRecordTransactionContext,
  preparation?: Prepared): ProjectRecordTransactionDecision {
  try {
    encodeProjectCommit(input);
    const { replay, decision } = inspectWrite(input, context);
    if (decision.status !== "ready" || !preparation) return decision;
    if (!exact(input, preparation.staged.commit) || !exact(input.next, preparation.primary) ||
        !exact(input.result ?? null, preparation.result) || secondaryId(input) !== preparation.secondary?.id) {
      invalidTransaction("prepared control");
    }
    return decideFresh(input, context, replay, preparation);
  } catch (error) {
    return invalidCommitPlan(error);
  }
}

type ReplayContext = Omit<ProjectRecordTransactionContext, "fresh">;
type CommitPlanPrior = NonNullable<ProjectRecordTransactionPreflight["prior"]>;
type ReplayKeys = ProjectRecordTransactionReadSet["replay"];
type Terminal = Exclude<ProjectRecordTransactionDecision, { status: "ready" | "write" }>;

export type ProjectCommitReplayReads = ReplayContext;

export type ProjectCommitPreflightScope = Readonly<{
  /** An independently approved source, separate from the target's ordinary prior. */
  draftCopy?: Readonly<{ proof: ProjectRecordDraftCopySourceProof; source: ProjectStagedDraftSource }>;
  /** One pin for the full prior row, including refsDigest and all role edges. Required when there is a prior head. */
  pinned: Readonly<{ pin: ProjectRecordTransactionPin; records: ProjectPinnedRead }> | null; stage: ProjectStagedReadSource;
  assertCurrent(): Awaitable<void>;
  /** Resolve the immutable operation-bound source capture, or null for an independently verifiable empty create. */
  snapshotAuthority(): Awaitable<ProjectRecordSnapshotAuthority | null>;
  snapshotPath?(): ProjectRecordSnapshotPath | undefined;
  editAuthority(): Awaitable<ProjectRecordTransitionAuthority>;
  transition: Omit<ProjectRecordTransitionLookups, "hasNodeId">; links: Omit<ProjectRecordLinkOptions, "signal">;
  measurements: ProjectRecordMeasurementIndex;
  snapshotFrontier(): Awaitable<ProjectRecordSnapshotFrontier>;
  /** The ID namespace is library-wide and survives deletion, branching and record GC. */
  readIdentityEpoch(): Awaitable<number>;
  readIdentity(id: string, epoch: number): Awaitable<"present" | null>;
  readIdentities?(ids: readonly string[], epoch: number): Awaitable<readonly ("present" | null)[]>;
  /** Persist an immutable unpublished index for the exact ordered ID list, including redo.
   * CAS activates it by stage ID only after reading the exact descriptor and matching epoch. */
  prepareSnapshotIdentities(index: ProjectRecordSnapshotIdentityIndex, nodeIds: readonly string[]): Awaitable<void>;
}>;

/** Internal backend capability. The public request has only Commit. */
export interface ProjectCommitPlannerBackend {
  readReplay(keys: ReplayKeys): Awaitable<ProjectCommitReplayReads>;
  /** The adapter owns these leases and scratch until rejection, or until publication completes or aborts. */
  openPreflight(input: Readonly<{
    commit: Commit; before: ProjectHead | null; authority: ReplayContext["authority"];
    libraryAction: ReplayContext["libraryAction"]; activeWorkflow: Commit["guard"];
  }>, signal?: AbortSignal): Awaitable<ProjectCommitPreflightScope>;
}

export type PreparedProjectCommit = (live: ProjectCommitLive) => ProjectCommitDecision;
export type ProjectCommitReadSet = ProjectRecordTransactionReadSet & Readonly<{
  fresh: NonNullable<ProjectRecordTransactionReadSet["fresh"]>;
}>;
export type ProjectCommitLive = ProjectCommitReplayReads & Pick<ProjectRecordTransactionContext, "fresh">;

/** Derived index and retention data. The exact seal names the immutable inventory even if all raw bodies deduplicate. */
export type ProjectCommitPublication = Readonly<{
  seal: Commit["seal"]; pinId: string | null; inventory: readonly RecordRef[]; measurements: MeasuredProjectRecords;
  snapshot: Readonly<{
    identities: ProjectRecordSnapshotIdentityIndex;
    nodeIds: readonly string[];
    currentRecipe: Readonly<{ marker: string; position: number }> | null;
  }> | null;
  append: Readonly<{ baseId: string; nodeId: string; position: number; marker: string | null; path: ProjectRecordRef<10>; }> | null;
  recipeCollection: PreparedProjectRecordLinks["recipeCollection"];
  flattenedRecipes: PreparedProjectRecordLinks["flattenedRecipes"];
  retention: Readonly<{
    /** Each ordered list begins with its signed side root. Also retain the durable control, receipt and effects. */
    sides: PreparedProjectRecordLinks["sides"]["recordRefs"];
    result: NonNullable<Commit["result"]> | null;
  }>;
}>;

type Preparation = Readonly<{
  commit: Commit; signal?: AbortSignal; transaction: PreparedProjectRecordTransaction;
  publication: ProjectCommitPublication;
}>;

function reject(message: string): never { throw new TypeError("Invalid project commit plan: " + message); }

function invalidCommitPlan(error: unknown): Extract<Terminal, { status: "invalid" }> {
  return { status: "invalid", message: error instanceof Error ? error.message : "Invalid project commit plan." };
}

function conflict(before: ProjectRecordTransactionContext["primary"]): Extract<Terminal, { status: "conflict" }> {
  return { status: "conflict", current: before && !("kind" in before) ? projectHeadToken(before) : null };
}

function capturePrior(commit: Commit, before: ProjectHead | null, pinned: ProjectCommitPreflightScope["pinned"], now: number): CommitPlanPrior | null {
  if (!before) {
    if (pinned !== null) reject("unexpected prior pin");
    return null;
  }
  if (!pinned || pinned.pin.projectId !== before.id || !sameProjectExpected(pinned.pin.expected, commit.expected) ||
      typeof pinned.pin.pinId !== "string" || !pinned.pin.pinId || !Number.isSafeInteger(pinned.pin.expiresAt) ||
      pinned.pin.expiresAt <= now) reject("missing or expired prior pin");
  return Object.freeze({ head: before, pin: freezeHistoryValue(structuredClone(pinned.pin)) });
}

type VerifyContext = Readonly<{
  before: ProjectHead | null; session: ProjectStagedReadSession; scope: ProjectCommitPreflightScope;
  opening?: PreparedProjectRecordSides; signal?: AbortSignal;
}>;

async function verifyTransition(context: VerifyContext, before: ProjectHead) {
  const { session, scope, signal } = context;
  const { commit } = session;
  const authority = await scope.editAuthority();
  const epoch = commit.mutation.kind === "append" ? await readEpoch(scope) : null;
  return verifyProjectRecordTransition(session, before, authority, {
    readStepBytes: scope.transition.readStepBytes?.bind(scope.transition),
    readPriorCounts: scope.transition.readPriorCounts?.bind(scope.transition),
    readShrinkProof: scope.transition.readShrinkProof?.bind(scope.transition),
    ...(epoch !== null && { hasNodeId: async (_head, id) => (await readIdentity(scope, id, epoch)) === "present" }),
  }, signal, context.opening?.evidence);
}

async function readEpoch(scope: ProjectCommitPreflightScope): Promise<number> {
  const epoch = await scope.readIdentityEpoch();
  if (!Number.isSafeInteger(epoch) || epoch < 0 || epoch >= Number.MAX_SAFE_INTEGER || Object.is(epoch, -0)) {
    reject("history identity epoch");
  }
  return epoch;
}

async function readIdentity(scope: ProjectCommitPreflightScope, id: string, epoch: number) {
  const occupancy = await scope.readIdentity(id, epoch);
  if (occupancy !== null && occupancy !== "present") reject("unread history identity");
  return occupancy;
}

async function prepareSnapshot(context: VerifyContext) {
  const { session, scope, signal } = context;
  const authority = await scope.snapshotAuthority() ?? undefined;
  return verifyProjectRecordSnapshot(session, { authority, path: scope.snapshotPath?.(), signal });
}

type VerifiedSnapshot = Awaited<ReturnType<typeof prepareSnapshot>>;
type VerifiedMutation = Readonly<
  | { kind: "snapshot"; snapshot: VerifiedSnapshot }
  | { kind: "transition"; transition: VerifiedProjectRecordTransition }
  | { kind: "other" }
>;

async function verifyMutation(context: VerifyContext): Promise<VerifiedMutation> {
  const { before, session: { commit: { mutation } } } = context;
  if (mutation.kind === "create" || mutation.kind === "replace") return { kind: "snapshot", snapshot: await prepareSnapshot(context) };
  if (mutation.kind === "none" || mutation.kind === "delete") return { kind: "other" };
  if (!before) reject("missing prior head");
  return { kind: "transition", transition: await verifyTransition(context, before) };
}

function linkEvidence(commit: Commit, verified: VerifiedMutation) {
  const { mutation } = commit;
  if (verified.kind === "snapshot" && (mutation.kind === "create" || mutation.kind === "replace")) {
    const { cursorGeometry, recipes } = verified.snapshot;
    return { kind: "snapshot", snapshot: mutation.snapshot, size: cursorGeometry.size, fullMarkerPosition: recipes.fullPosition } as const;
  }
  const transition = verified.kind === "transition" ? verified.transition : null;
  if (transition?.kind === "append") {
    const { size, successor, step } = transition.facts;
    return { kind: "append", intent: transition.mutation.intent, size, successor, step } as const;
  }
  if (transition?.kind === "update") {
    return { kind: "update", intent: transition.mutation.intent, size: transition.facts.size } as const;
  }
  return null;
}

function deriveHeads({ before, session }: VerifyContext, verified: VerifiedMutation, attachments: PreparedProjectRecordLinks["attachments"]) {
  const { projectId, mutation, opId } = session.commit;
  if (verified.kind === "snapshot") {
    const facts = { ...verified.snapshot.facts, attachments };
    if (mutation.kind === "create" && before === null) {
      return deriveProjectRecordHeads({ before, projectId, mutation, facts: { kind: "create", ...facts } });
    }
    if (mutation.kind === "replace" && before) {
      return deriveProjectRecordHeads({ before, projectId, mutation, facts: { kind: "replace", ...facts } });
    }
    reject("snapshot context");
  }
  if (!before) reject("missing prior head");
  if (verified.kind === "transition") {
    const t = verified.transition;
    switch (t.kind) {
      case "append": return deriveProjectRecordHeads({ before, projectId, mutation: t.mutation, facts: { ...t.facts, attachments } });
      case "update": return deriveProjectRecordHeads({ before, projectId, mutation: t.mutation, facts: { ...t.facts, attachments } });
      case "move": return deriveProjectRecordHeads({ before, projectId, mutation: t.mutation, facts: t.facts });
      case "copy": return deriveProjectRecordHeads({ before, projectId, mutation: t.mutation, facts: t.facts });
    }
  }
  if (mutation.kind === "none" && session.intent === null) {
    return deriveProjectRecordHeads({ before, projectId, mutation, facts: { kind: "none" } });
  }
  if (mutation.kind === "delete" && session.intent?.kind === "delete" && session.intent.opId === opId) {
    return deriveProjectRecordHeads({ before, projectId, mutation, facts: { kind: "delete", deletion: session.intent } });
  }
  return reject("mutation context");
}

async function measure(context: VerifyContext, verified: VerifiedMutation, primary: DerivedProjectRecordHeads["primary"], prior: CommitPlanPrior | null) {
  const { scope, session, signal } = context;
  const { readPrior, readReachable, commit: { mutation } } = session;
  const common = { primary, prior, scope: { signal, assertCurrent: () => scope.assertCurrent() } };
  if (mutation.kind === "create" || mutation.kind === "replace") {
    if (verified.kind !== "snapshot") reject("missing snapshot measurement evidence");
    const { cursorGeometry, historyBytes } = verified.snapshot;
    return measureProjectRecords({ ...common, mutation, snapshot: { ref: mutation.snapshot, cursorGeometry, historyBytes }, readReachable, frontier: await scope.snapshotFrontier() });
  }
  if (mutation.kind === "append") {
    if (verified.kind !== "transition" || verified.transition.kind !== "append") reject("missing append measurement evidence");
    const { facts: { successor: path, step }, geometry } = verified.transition;
    return measureProjectRecords({ ...common, mutation, append: { path, step, geometry }, readPrior, readReachable, index: scope.measurements });
  }
  if (mutation.kind === "delete") return measureProjectRecords({ ...common, mutation });
  return measureProjectRecords({ ...common, mutation, index: scope.measurements });
}

async function snapshotIdentities(context: VerifyContext, derived: DerivedProjectRecordHeads, verified: VerifiedMutation, sharedPrefix?: number):
  Promise<ProjectCommitPublication["snapshot"]> {
  const { session: { commit }, scope, signal } = context;
  const { mutation } = commit;
  if (mutation.kind !== "create" && mutation.kind !== "replace") return null;
  if (verified.kind !== "snapshot" || derived.baseIds.length !== 1) reject("snapshot identity evidence");
  const checkedEpoch = await readEpoch(scope);
  const [baseId] = derived.baseIds;
  const nodeIds = Object.freeze(derived.nodeIds.slice(sharedPrefix ?? 0));
  const ids = sharedPrefix === undefined ? [baseId, ...nodeIds] : nodeIds;
  if (scope.readIdentities) {
    for (let offset = 0; offset < ids.length; offset += 128) {
      signal?.throwIfAborted();
      const batch = ids.slice(offset, offset + 128);
      const found = await scope.readIdentities(batch, checkedEpoch);
      if (found.length !== batch.length) reject("unread history identity");
      for (const value of found) if (value !== null) reject("reserved snapshot identity");
    }
  } else {
    for (const id of ids) {
      signal?.throwIfAborted();
      if (await readIdentity(scope, id, checkedEpoch) !== null) reject("reserved snapshot identity");
    }
  }
  if (await readEpoch(scope) !== checkedEpoch) reject("snapshot identity epoch changed");
  const identities = Object.freeze({ seal: commit.seal, snapshot: mutation.snapshot, baseId, editCount: derived.nodeIds.length, checkedEpoch,
    ...(sharedPrefix !== undefined && { sharedPrefix }) });
  await scope.prepareSnapshotIdentities(identities, nodeIds);
  return Object.freeze({ identities, nodeIds, currentRecipe: verified.snapshot.recipes.current });
}

async function prepareFresh(commit: Commit, backend: ProjectCommitPlannerBackend, replay: ProjectCommitReplayReads,
  signal?: AbortSignal): Promise<Preparation> {
  signal?.throwIfAborted();
  const { activeWorkflow, primary, authority, libraryAction } = replay;
  if (activeWorkflow === undefined || primary === undefined || primary && "kind" in primary) {
    reject("missing authorized fresh scope");
  }
  const before = primary;
  const scope = await backend.openPreflight(Object.freeze({ commit, before, authority, libraryAction, activeWorkflow }), signal);
  await scope.assertCurrent();
  const { pinned, stage } = scope;
  const prior = capturePrior(commit, before, pinned, stage.now());
  const session = await readCommitStage(commit, stage, { prior: pinned?.records, draftSource: scope.draftCopy?.source, signal });
  const opening = before && before.summary.workflowMode !== "strict_replication" && session.intent?.kind === "editIntent" &&
    isStrictWorkflowOpening(commit, session.intent) ? await prepareProjectRecordSides(commit, session.readStaged,
      { signal, bindOpeningResult: true }) : undefined;
  const context: VerifyContext = { before, session, scope, signal, opening };
  const verified = await verifyMutation(context);
  const links = await prepareProjectRecordLinks(session, before, linkEvidence(commit, verified), {
    signal, lookupRetainedMarker: scope.links.lookupRetainedMarker?.bind(scope.links),
    lookupBaseRecipe: scope.links.lookupBaseRecipe?.bind(scope.links), opening,
  });
  const heads = deriveHeads(context, verified, links.attachments);
  if (!matchesDerivedProjectRecordHead(heads, commit.next)) reject("independently derived primary");
  const measured = await measure(context, verified, heads.primary, prior);
  const result = commit.result ?? null; // readCommitStage has already authenticated and decoded the result.
  const sharedPrefix = verified.kind === "snapshot" && scope.draftCopy
    ? await verifyProjectDraftPublicationPrefix(scope.draftCopy.proof, session, verified.snapshot, signal) : undefined;
  const staged = session.finish(links.sides);
  const snapshot = await snapshotIdentities(context, heads, verified, sharedPrefix);
  const append = verified.kind === "transition" && verified.transition.kind === "append" ? {
    ...verified.transition.entry, baseId: verified.transition.facts.base.baseId, path: verified.transition.mutation.path,
  } : null;
  const identities = snapshot ? { kind: "snapshot", index: snapshot.identities } as const :
    append ? { kind: "append", baseId: append.baseId, nodeId: append.nodeId } as const : null;
  await scope.assertCurrent();
  signal?.throwIfAborted();
  const transaction: Prepared = {
    prior, primary: heads.primary, secondary: heads.secondary, identities, result, referenceAssets: links.referenceAssets,
    ...(scope.draftCopy && { draftCopy: scope.draftCopy.proof }),
    libraryAction, measurements: measured.measurements, sides: links.sides, staged,
  };
  const publication = {
    seal: commit.seal, pinId: prior?.pin.pinId ?? null, inventory: staged.inventory, measurements: measured, snapshot, append,
    recipeCollection: links.recipeCollection, flattenedRecipes: links.flattenedRecipes,
    retention: { sides: links.sides.recordRefs, result },
  };
  return { commit, signal, transaction, publication };
}

export type ProjectCommitPlan = Terminal | Readonly<{
  status: "prepared"; secondary: ProjectHead | null; preparation: PreparedProjectCommit; reads: ProjectCommitReadSet;
}>;

export type ProjectCommitDecision = Terminal | Readonly<{
  status: "write"; write: ProjectRecordTransactionWrite; publication: ProjectCommitPublication;
}>;

/** Clone and authenticate control synchronously, then look for replay before opening any fresh scope.
 * If asynchronous preflight fails, only a fresh authoritative replay read can establish a durable winner. */
export async function planProjectCommit(input: Commit, backend: ProjectCommitPlannerBackend,
  signal?: AbortSignal): Promise<ProjectCommitPlan> {
  try {
    return planCapturedProjectCommit(captureProjectCommit(input).commit, backend, signal);
  } catch (error) {
    return invalidCommitPlan(error);
  }
}

export async function planCapturedProjectCommit(commit: Commit, backend: ProjectCommitPlannerBackend,
  signal?: AbortSignal): Promise<ProjectCommitPlan> {
  const keys = projectRecordTransactionReadSet(commit).replay;
  let replay: ProjectCommitReplayReads;
  try {
    replay = await backend.readReplay(keys);
    const { decision } = inspectWrite(commit, replay);
    if (decision.status !== "ready") return decision;
  } catch (error) {
    return invalidCommitPlan(error);
  }

  try {
    const prepared = await prepareFresh(commit, backend, replay, signal);
    const { transaction } = prepared;
    return {
      status: "prepared", secondary: transaction.secondary,
      reads: { replay: keys, fresh: freshReads(commit, transaction) },
      preparation: live => publishPrepared(prepared, live),
    };
  } catch (error) {
    try {
      // A concurrent writer may have consumed the stage while preflight was running.
      const raced = await backend.readReplay(keys);
      const { decision } = inspectWrite(commit, raced);
      if (decision.status !== "invalid" && decision.status !== "ready") return decision;
    } catch { /* Keep the original preflight failure. */ }
    return invalidCommitPlan(error);
  }
}

function publishPrepared({ commit, transaction, publication, signal }: Preparation, live: ProjectCommitLive): ProjectCommitDecision {
  try {
    const { replay, decision } = inspectWrite(commit, live);
    if (decision.status !== "ready") return decision;
    signal?.throwIfAborted();
    const fresh = decideFresh(commit, live, replay, transaction);
    if (fresh.status === "ready") invalidTransaction("incomplete decision");
    return fresh.status === "write" ? { ...fresh, publication } : fresh;
  } catch (error) {
    return invalidCommitPlan(error);
  }
}

export function decideProjectCommit(preparation: PreparedProjectCommit, live: ProjectCommitLive): ProjectCommitDecision {
  return preparation(live);
}

export type WithReaderPin<T> = T & Readonly<{ readerPin?: string }>;
export type WithSuccessor<T> = T & Readonly<{ successor?: ProjectLiveReader }>;
export function projectSuccessorHead(input: Commit): ProjectHead {
  const { mutation, expected, next, projectId } = input;
  if (!expected || "kind" in next || next.id !== projectId || next.summary.archived ||
      (mutation.kind !== "append" && mutation.kind !== "move" && mutation.kind !== "update")) {
    throw new Error("Invalid project successor route.");
  }
  return next;
}

type PinnedSubmissionStore = {
  [K in keyof ProjectRecordSubmissionStore]: (input: Commit) => Promise<WithReaderPin<Awaited<ReturnType<ProjectRecordSubmissionStore[K]>>>>;
} & { release(pin: string): Promise<void> };

/** Keep the pin separate while the existing submission and receipt checks resolve the outcome. */
export async function submitWithProjectSuccessor(store: PinnedSubmissionStore, input: Commit, verifyCurrent: () => void,
  retain?: ProjectLiveScope, prepareRetry?: ProjectRecordSubmissionOptions["prepareRetry"]): Promise<WithReaderPin<ProjectRecordSubmission>> {
  const options = { verifyCurrent, prepareRetry };
  if (!retain) return submitProjectRecordWrite(store, input, options);
  projectSuccessorHead(input);
  let pin: string | undefined;
  const capture = <T>(result: WithReaderPin<T>) => {
    pin = result.readerPin;
    return result;
  };
  try {
    const result = await submitProjectRecordWrite({
      commit: async control => capture(await store.commit(control)),
      recover: async control => capture(await store.recover(control)),
    }, input, options);
    if (result.status !== "committed" && result.status !== "replayed") return result;
    if (!pin) return { status: "unknown" };
    const readerPin = pin;
    pin = undefined;
    return { status: result.status, receipt: result.receipt, readerPin };
  } finally {
    if (pin) await store.release(pin).catch(() => {});
  }
}

export async function bindProjectSuccessor<T extends { status: string; receipt?: Parameters<typeof matchesProjectRecordReply>[1] }>(
  input: Commit, result: WithReaderPin<T>, scope: ProjectLiveScope | undefined,
  release: (pin: string) => Promise<void>, bind: (head: ProjectHead, pin: string, scope: ProjectLiveScope) => Promise<ProjectLiveReader>,
): Promise<WithSuccessor<T>> {
  const { readerPin, ...reply } = result;
  const accepted = result.status === "committed" || result.status === "replayed" || result.status === "confirmed";
  if (!readerPin && !(accepted && scope)) return result;
  try {
    if (!readerPin || !scope || !accepted || !result.receipt || !matchesProjectRecordReply(input, result.receipt)) {
      throw new Error("Invalid project successor receipt binding.");
    }
    const successor = await bind(projectSuccessorHead(input), readerPin, scope);
    return { ...reply, successor: { ...successor, committedOpId: input.opId } } as WithSuccessor<T>;
  } catch (error) {
    if (readerPin) await release(readerPin).catch(() => {});
    throw error;
  }
}
