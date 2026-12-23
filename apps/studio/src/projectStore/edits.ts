import type { SiteUnitGrant, SiteUnitWrite } from "./siteUnitEvidence.ts";
import {
  type ProjectRecordEditFacts, editRecordRef, type StudioProjectEdit, type PreparedProjectLiveWrite,
} from "./prepareEdit.ts";
import {
  type StudioProjectWriteScope, type ProjectLiveScope, workflowLiveReceiptScope, withProjectDocumentTarget,
  studioProjectScope, type StudioProjectWriteFacts, matchStudioProjectOperation, type StudioProjectReceiptScope,
  checkProjectLiveScope, workflowLiveWriteScope,
} from "./scope.ts";
import type { ProjectIdbDraftPublication, StudioProjectOperations } from "./operations.ts";
import {
  type ProjectHead, type Commit, type ProjectRecordRef, type ProjectAttachmentChanges,
  type ProjectRecordSnapshotAuthority, type ProjectRecordSnapshotFacts, MAX_PROJECT_RESULT_BYTES,
  ProjectRecordMetadataReader, encodeProjectBaseMetadata, stageProjectAttachments, encodeProjectSnapshotIntent,
  deriveProjectRecordHeads, validateProjectRecordGeometry, type Expected, type ProjectPathToken,
  projectHeadToken, type ProjectSnapshotIntent, projectHeadRefsDigest, assertProjectHead,
  type ProjectAttachmentContext, equalRef, type ProjectAttachmentAuthority,
  type ResolveProjectAttachmentsOptions, resolveProjectAttachments, openProjectRecordHistory,
  readProjectAttachmentDescriptor, type ProjectPathBranch, readProjectPath, planProjectPathReplay,
  moveProjectPath, writeProjectRecordGeometry, appendProjectPath, projectPathMoveTitle, type ProjectPathRecord,
  decodeProjectPathNode, type ProjectRecordReader, type ProjectPathPoint, readProjectRecordRoot,
  type ProjectPathCheckpoint, type ProjectRecordBaseRecipeKey, type ProjectRecordBaseRecipeQuery,
  PROJECT_ATTACHMENT_EXTRAS_TAG, decodeProjectAttachmentManifestExtras, type ProjectAttachmentRoles,
  encodeProjectAttachments, type ProjectPathBase, type ProjectBaseMetadata, encodeProjectPathNode,
  PROJECT_PATH_TAG, validateProjectPathStep, unitResumeId, sameProjectGuard, type ProjectCommitReceipt,
  auditProjectRecordGeometry, readProjectPathStep, type ProjectEditIntent, sameProjectExpected,
} from "./records.ts";
import {
  type ProjectRecordPreparationSession, type ProjectRecordCommitPlan, markProjectRecordHead,
  matchesProjectRecordReply, type WithSuccessor, type ProjectRecordSubmission,
} from "./commit.ts";
import type { AgentOperationResult } from "./agentWrites.ts";
import {
  SceneHistory, type PendingSceneAppend, type ScenePatch, type PreparedHistoryMove, type SceneHead,
  type Position, type SceneQueryHandle,
} from "../../../../packages/core/src/index.ts";
import {
  type HistoryPoint, CHECKPOINT_HISTORY_STEPS, CHECKPOINT_HISTORY_BYTES,
} from "../../../../packages/core/src/historyReplay.ts";
import {
  sameRecordRef, hashToBytes, canonicalJsonBytes, recordRef, type RecordRef, type Hash, type RecordReader,
  compareBytes, parseCanonicalJson,
} from "../../../../packages/project-file/src/v6Records.ts";
import { type ScenePageRoot, historyPageBytes } from "../../../../packages/core/src/scenePageRoot.ts";
import {
  writeOrderedPageDirectory, writePage, pageCellAddress, type PageDirectoryEntry, createPageReader,
  writePageDirectory,
} from "../../../../packages/project-file/src/pageCodec.ts";
import { isProjectCreationOpId, toProjectJson, truncateProjectTitleForSuffix } from "../projectPersistenceProtocol.ts";
import {
  freezeHistoryValue, nextHistoryHead, applyStepMetadata, applyStepPages, type HistoryMetadata, utf8Length,
  type StepMetadata, HistoryStep, measureHistoryCheckpoint, type WorkflowStateRef, historyToken,
} from "../../../../packages/core/src/historySteps.ts";
import {
  type ProjectLiveReader, sessionUserWrite, type ProjectSessionPins, sessionDraftStep,
} from "./session.ts";
import { sameProjectSize, projectSizeFits, readProjectSize } from "../projectSize.ts";
import { createWorkflowIndexWriter, readWorkflowIndex } from "../../../../packages/project-file/src/v6Workflow.ts";
import {
  writeV6HistoryStep, V6_HISTORY_STEP, writeV6HistoryCheckpoint, readV6HistoryCheckpoint, readV6HistoryStep,
} from "../../../../packages/project-file/src/v6History.ts";
import {
  type V6ProjectManifest, V6_BASE_RECIPE_EXTENSION, V6_DISPLAY_TITLE_EXTENSION, V6_TITLE_CONTEXT_EXTENSION,
  encodeProjectManifest, projectManifestReadonlyReason, readV6DisplayTitle, createV6TitleContextVerifier,
} from "../../../../packages/project-file/src/v6Manifest.ts";
import { type InternSideRecord, readV6SideRefs } from "../../../../packages/project-file/src/v6SideRecords.ts";
import { type OpenedV6Project, openProject as openProjectFile } from "../../../../packages/project-file/src/v6Project.ts";
import { readV6ProjectAssets } from "../../../../packages/project-file/src/v6ProjectAssets.ts";
import { stageImportedAssetIndex, readPinnedAttachments, readPinnedAssetRoles } from "./assets.ts";
import { readProjectSlots } from "../../../../packages/project-file/src/v6ProjectSlots.ts";
import {
  type ScenePageKey, scenePageKey, scenePageCoords, SCENE_PAGE_VOLUME, scenePageCoordsFromKey, sameSceneHead,
} from "../../../../packages/core/src/renderProtocol.ts";
import { sameWorkflowValue as importChargeSameWorkflowValue } from "../../../../packages/core/src/workflowGeometry.ts";
import { sameEntity } from "../../../../packages/core/src/sceneValues.ts";
import { readV6ProjectRoot, readV6ProjectNamedParts } from "../../../../packages/project-file/src/v6ProjectHistory.ts";
import {
  type ByteSource, DEFAULT_V6_FILE_LIMITS, WEB_V6_FILE_LIMITS,
} from "../../../../packages/project-file/src/v6Container.ts";
import type { OpenedLegacyV5Project } from "../../../../packages/project-file/src/legacyV5Read.ts";
import { type NativeProjectImportRequest, webProjectSource, type NativeProjectSource } from "./streams.ts";
import { writeLegacyProjectConversion } from "../projectLegacyConversion.ts";
import type { SelectedProjectFile } from "../projectFiles.ts";
import { getProjectStorageOperations } from "./binding.ts";
import { unitRun, rebindUnitRun } from "../site/workflow.ts";
import {
  requireProjectCommit, matchesSavedHead, ProjectWriteSupersededError, projectConflict,
  ProjectWriteUnconfirmedError, ProjectOperationReuseError, requireGeneration,
  ProjectConflictError,
} from "../projectWriteSet.ts";
import type { SchematicDocument } from "../../../../packages/schematic/src/index.ts";
import type {
  ProjectResizeRequest, ProjectResizeChange, ProjectResizeCommit, ProjectResizeReply,
} from "../projectResizeStorage.ts";
import {
  type ProjectResizeScope, validateProjectResizeScope, unreadableProjectResize,
  validateProjectResizeEligibility, ProjectResizeError, type ResizeLimits as Limits, includeResizePoint,
  includeResizeParts, resizeLiveShrinkInvalid, resizeBounds, assertResizeFootprint,
} from "../projectResize.ts";
import { sameWorkflowValue, validateWorkflowSceneState } from "../../../../packages/core/src/workflowScene.ts";
import { matchesConfirmedHistory } from "../project/confirmedRead.ts";
import { type Size, cabin } from "../scene.ts";
import { ProjectRecordIntegrityError } from "./idb.ts";
import { editError, EditOperationError } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import {
  submitOrRecover, replayWrite, type ProjectStorageWriteScope, requireStorageWriteHead, submitStorageWrite, submitWorkflowLiveEdit,
} from "./writeRecovery.ts";
import type { InspectionSettings } from "../../../../packages/project-file/src/inspection.ts";
import { type ProjectDraftChange, draftPatch } from "../projectPersistenceDraft.ts";
import { captureSave, admitSceneSave, canRebaseSave, saveOperation } from "../projectSaveAdmission.ts";
import { getNativeBridge } from "../nativeBridge.ts";
import { desktopCabinInput } from "../projectCreationSources.ts";
import type { ProjectEditQueue } from "../projectEditQueue.ts";
import { type PortableProject, encodeProjectFile } from "../../../../packages/project-file/src/index.ts";

type Source = ProjectRecordCreateSource | ProjectRecordImportSource;

export type CapturedWrite = { edit?: ProjectRecordEditFacts; source?: Source; draftCopy?: StudioProjectDraftCopyAuthority };

export type StudioProjectDraftCopyScope = StudioProjectWriteScope & ProjectRecordDraftCopyScope;

export type StudioProjectDraftCopyAuthority = Readonly<{
  capture: ProjectRecordDraftCopyCapture; proof: ProjectRecordDraftCopySourceProof; publication: ProjectIdbDraftPublication;
}>;

type Summary = Omit<ProjectHead["summary"], "archived">;

type BlankSummary = Pick<Summary, "title" | "size" | "updated" | "expandable">;

type Creation = NonNullable<Commit["creation"]>;

type Intern = ProjectRecordPreparationSession["intern"];

type SideRecord = { ref: ProjectRecordRef<10>; raw: Uint8Array };

type CreatePlan = ProjectRecordCommitPlan & Readonly<{ next: ProjectHead; mutation: Extract<Commit["mutation"], { kind: "create" }> }>;

export type ProjectRecordCreateInput = Readonly<{
  projectId: string;
  /** The stage operation ID. A separate library-wide creation key can survive a new target ID. */
  opId: string; signal?: AbortSignal;
} & (
  { kind: "blank"; origin: "user"; summary: BlankSummary } |
  { kind: "blank"; origin: "agent"; summary: BlankSummary; creation?: Creation; operation?: AgentOperationResult } |
  {
    kind: "scene"; origin: "user"; summary: Summary;
    /** Live isolated base selected by the trusted local creation route. */
    history: SceneHistory; worldOrigin?: readonly [number, number, number];
    /** Open new iterators for each pass. Keep their values and byte readers stable through staging. */
    openAttachments?: () => ProjectAttachmentChanges;
  }
)>;

export type ProjectRecordCreateSource = Readonly<{
  kind: "snapshot"; capture: string; authority: Omit<ProjectRecordSnapshotAuthority, "displayTitleBefore">;
}>;

export type PreparedProjectRecordCreate = Readonly<{ plan: CreatePlan; source: ProjectRecordCreateSource | null; }>;

/** Facts offered to the trusted pre-stage route. Holding these facts does not authorize creation. */
export type ProjectRecordCreateCapture = PreparedProjectRecordCreate & Readonly<{ projectId: string; opId: string; input: CapturedInput }>;

type CreateBase = { point: HistoryPoint; counters: ProjectRecordSnapshotFacts["counters"] };

type CapturedInput = Readonly<{
  projectId: string; opId: string; origin: Commit["origin"]; summary: Summary;
  worldOrigin: readonly [number, number, number]; base: CreateBase | null; openAttachments?: () => ProjectAttachmentChanges;
  creation?: Creation; result?: SideRecord; signal?: AbortSignal;
}>;

const emptyOrigin = [0, 0, 0] as const;

function createInvalid(field: string): never { throw new TypeError("Invalid project record creation " + field); }

async function put(intern: Intern, { ref, raw }: SideRecord) {
  if (!sameRecordRef(await intern(10, raw), ref)) createInvalid("record address");
  return ref;
}

async function writeBase(root: ScenePageRoot | undefined, intern: Intern, signal?: AbortSignal): Promise<ProjectRecordRef<2>> {
  const ref = await writeOrderedPageDirectory(entries(), root?.pageCount ?? 0, intern);
  if (ref.type !== 2) createInvalid("page directory type");
  return { ...ref, type: 2 };

  async function* entries() {
    if (!root) return;
    // Order page handles; only the current page's payload is materialized.
    const pages = Array.from(root.pageKeys(), key => root.page(key)!);
    pages.sort((a, b) => a.px - b.px || a.py - b.py || a.pz - b.pz);
    for (const page of pages) {
      signal?.throwIfAborted();
      const ref = await writePage(page.exportSnapshot(), intern);
      if (!ref) createInvalid("empty S1 page");
      yield { px: page.px, py: page.py, pz: page.pz, page: ref };
    }
  }
}

async function readFreshBase(history: SceneHistory, signal?: AbortSignal): Promise<CreateBase> {
  if (!(history instanceof SceneHistory)) createInvalid("requires a live S1 scene");
  const { cursor, latestVersion, revision, blockRevision } = history.head;
  if (history.isColdBacked || cursor !== 0 || latestVersion !== 0) createInvalid("requires an isolated base");
  const replay = history.replaySource();
  const id = replay.versionId(0);
  const point = id && await replay.readCheckpoint(id, signal ?? { throwIfAborted() {} });
  if (!point || point.version !== 0) createInvalid("missing S1 base");
  return { point, counters: { revision, blockRevision } };
}

function agentFacts({ creation, operation }: Extract<ProjectRecordCreateInput, { origin: "agent" }>) {
  if (creation) {
    if (!isProjectCreationOpId(creation.opId)) createInvalid("creation key");
    hashToBytes(creation.requestDigest);
  }
  const key = creation && { opId: creation.opId, requestDigest: creation.requestDigest };
  if (!operation) return { creation: key };
  if (!key || key.requestDigest !== operation.digest || operation.receipt.scope !== "durable" ||
      operation.receipt.status !== "committed") createInvalid("Agent receipt binding");
  const raw = canonicalJsonBytes(toProjectJson({ operation }));
  if (raw.byteLength > MAX_PROJECT_RESULT_BYTES) createInvalid("Agent result byte length");
  const ref = { ...recordRef(10, raw), type: 10 as const };
  return { creation: key, result: { ref, raw } };
}

function snapshotSource(input: CapturedInput, snapshot: ProjectRecordRef<10>): ProjectRecordCreateSource | null {
  if (!input.base) return null;
  const { projectId, opId, base: { counters } } = input;
  const authority = { projectId, opId, expected: null, snapshot, counters };
  const capture = recordRef(10, canonicalJsonBytes({ kind: "project.create.capture@3", authority })).hash;
  return { kind: "snapshot", capture, authority };
}

async function materialize(input: CapturedInput, intern: Intern): Promise<CreatePlan> {
  const { origin, projectId, opId, signal, base, summary, worldOrigin, creation } = input;
  signal?.throwIfAborted();
  const lineage = `create-${recordRef(10, canonicalJsonBytes({ kind: "project.create.ids@3", projectId, opId })).hash}`;
  const baseId = `${lineage}:0`;
  const current = await writeBase(base?.point.root, intern, signal);
  const { parts, workflow } = base
    ? await new ProjectRecordMetadataReader(summary.size, () => createInvalid("unexpected base record read"),
      () => createInvalid("unexpected workflow record lookup"), { signal })
      .deriveEffectiveRefs(base.point.metadata, intern)
    : { parts: null, workflow: null };
  const baseMetadata = { kind: "baseMetadata", formatVersion: 3, title: summary.title, origin: worldOrigin, parts, workflow } as const;
  const baseMetadataRef = await put(intern, encodeProjectBaseMetadata(baseMetadata));
  const attachments = base
    ? (await stageProjectAttachments({ mode: "full", size: summary.size, sourceFormat: summary.sourceFormat },
      input.openAttachments?.() ?? {}, intern, { signal, assets: { hasRecipeMarker: () => false } }))?.ref ?? null
    : null;
  const counters = base?.counters ?? { revision: 0, blockRevision: 0 };
  const intent = {
    kind: "snapshot", formatVersion: 3, baseId, lineage, summary, ...counters,
    cursor: 0, latestVersion: 0, base: current, tip: null, cursorNode: null, checkpoint: null, baseMetadata: baseMetadataRef, attachments,
  } as const;
  const snapshot = await put(intern, encodeProjectSnapshotIntent(intent));
  const result = input.result && await put(intern, input.result);
  const point = { token: { position: 0, editId: null, path: null }, title: summary.title, root: current, record: null };
  const facts: ProjectRecordSnapshotFacts = {
    intent, base: { baseId, root: current, title: summary.title, checkpoint: null }, baseMetadata, cursor: point, latest: point, retainedCheckpoint: { target: point, anchor: point, checkpoint: null }, effective: { current, parts, workflow }, counters, nodeIds: [], attachments,
  };
  const mutation = { kind: "create", snapshot } as const;
  const { primary } = deriveProjectRecordHeads({ before: null, projectId, mutation, facts: { ...facts, kind: "create" } });
  if (!("summary" in primary)) createInvalid("derived create head");
  signal?.throwIfAborted();
  return freezeHistoryValue({ next: primary, mutation, origin, guard: null, sideChecks: [], sideRefs: [],
    ...(creation && { creation }), ...(result && { result }) });
}

/** Freeze an isolated base and record its expected addresses before staging. */
export async function captureProjectRecordCreate(options: ProjectRecordCreateInput): Promise<ProjectRecordCreateCapture> {
  const { projectId, opId, signal, origin } = options;
  signal?.throwIfAborted();
  if (origin !== "user" && origin !== "agent") createInvalid("origin");
  if (options.kind !== "blank" && options.kind !== "scene") createInvalid("source kind");
  const scene = options.kind === "scene" ? options : null;
  if (scene && origin !== "user") createInvalid("scene origin");
  const summary = structuredClone(options.summary);
  if (!scene && Object.keys(summary).some(key => !["title", "size", "updated", "expandable"].includes(key))) createInvalid("blank summary");
  if (Object.hasOwn(summary, "archived")) createInvalid("archived summary");
  const worldOrigin = scene?.worldOrigin ? [...scene.worldOrigin] as const : emptyOrigin;
  validateProjectRecordGeometry(summary.size, worldOrigin);
  const agent = origin === "agent" ? agentFacts(options) : {};
  const openAttachments = scene?.openAttachments;
  const base = scene ? await readFreshBase(scene.history, signal) : null;
  const input = { projectId, opId, origin, summary, worldOrigin, base, openAttachments, signal, ...agent };
  const plan = await materialize(input, async (type, raw) => recordRef(type, raw));
  const capture = freezeHistoryValue({ projectId, opId, plan, source: snapshotSource(input, plan.mutation.snapshot) });
  return { ...capture, input };
}

/** Stage the captured create under its reserved target lease. */
export async function prepareProjectRecordCreate(session: ProjectRecordPreparationSession,
  options: ProjectRecordCreateCapture): Promise<PreparedProjectRecordCreate> {
  const { input } = options;
  if (session.head !== null) createInvalid("target already exists");
  const intern: Intern = async (type: number, raw: Uint8Array): Promise<RecordRef> => {
    input.signal?.throwIfAborted();
    return session.intern(type, raw);
  };
  const plan = await materialize(input, intern);
  if (!sameRecordRef(plan.mutation.snapshot, options.plan.mutation.snapshot)) createInvalid("captured source changed");
  return { plan, source: options.source };
}

type SummaryChange = Partial<Pick<ProjectHead["summary"], "title" | "size" | "expandable" | "sourceFormat" | "workflowMode">>;

export type ProjectStorageDraftStep = Readonly<{ summary?: SummaryChange; openAttachments?: () => ProjectAttachmentChanges; } & (
  | { kind: "append"; draft: PendingSceneAppend }
  | { kind: "move"; patch: Extract<ScenePatch, { kind: "move" }>; draft: PreparedHistoryMove; before: HistoryPoint; after: HistoryPoint; moveTitle: string }
  | { kind: "update" }
)>;

export type ProjectStorageDraftCopy = Readonly<{
  source: ProjectLiveReader; projectId: string; opId: string; updated: number; pending: readonly ProjectStorageDraftStep[];
  nameAsCopy?: boolean;
}>;

export type ProjectRecordDraftCopyScope = ProjectLiveScope & Readonly<{
  /** Bind the exact FIFO capture, its S1 objects, the predecessor pin, and its mapped metadata. */
  verifyDrafts(): void;
}>;

type SnapshotAuthority = Omit<ProjectRecordSnapshotAuthority, "displayTitleBefore"> & Readonly<{ expected: null }>;

/** Save Copy shares the pinned source prefix with the new head. */
export type ProjectRecordDraftCopySourceProof = Readonly<{
  source: Readonly<{ projectId: string; pinId: string; expected: Expected; refsDigest: Hash }>; projectId: string;
  opId: string; expected: null;
  originalPath: Readonly<Pick<ProjectHead, "baseId" | "checkpoint"> & Pick<ProjectHead["refs"], "base" | "baseMetadata"> & {
    cursor: ProjectPathToken;
    tip: ProjectPathToken;
  }>;
  /** Shared identities end at this exact original path token, inclusive. The base is always shared. */
  retainedPrefix: ProjectPathToken; authority: SnapshotAuthority;
}>;

type CopyPlan = ProjectRecordCommitPlan & Readonly<{
  next: ProjectHead; mutation: Readonly<{ kind: "create"; snapshot: SnapshotAuthority["snapshot"] }>;
}>;

export type ProjectRecordDraftCopyCapture = Captured & Readonly<{
  proof: ProjectRecordDraftCopySourceProof; transitions: readonly DraftCopyTransition[]; plan: CopyPlan;
  /** Bound context for retitles after an independent display-title update. */
  displayTitleBefore: NonNullable<ProjectRecordSnapshotAuthority["displayTitleBefore"]>;
}>;

type Captured = {
  check(): void;
  renew(): Promise<void>;
  stageRecords(): ReturnType<ReturnType<typeof openDraftCopyRecords>["entries"]>;
};

function bindSource(source: ProjectLiveReader, scope: ProjectRecordDraftCopyScope) {
  const { head, pinId } = source;
  const check = () => { scope.signal.throwIfAborted(); scope.verifyCurrent(); scope.verifyDrafts(); };
  return { head, expected: projectHeadToken(head), pinId, check, renew: () => source.renew(scope.signal) };
}

/** Capture under the trusted writer before either backend grants or opens a target stage. */
export async function captureProjectRecordDraftCopy(input: ProjectStorageDraftCopy,
  scope: ProjectRecordDraftCopyScope): Promise<ProjectRecordDraftCopyCapture> {
  const { source, projectId, opId, updated, nameAsCopy } = input;
  const { signal } = scope;
  const binding = bindSource(source, scope);
  const { head, expected, pinId, check, renew } = binding;
  if (head.id === projectId || !opId) throw new TypeError("Invalid Save Copy target.");
  check();
  const pending = input.pending;
  await renew();
  const records = openDraftCopyRecords(source, check, renew, signal);
  const copy = await buildDraftCopy(source, head, pending, records, { signal, renew });
  const { originalPath, retainedPrefix, transitions, cursor, latest, checkpoint, current, parts, workflow, attachments } = copy;
  let finalSummary = copy.summary;
  if (nameAsCopy) {
    // The new display name is a metadata witness after the exact FIFO replay.
    const suffix = " · 副本";
    finalSummary = { ...finalSummary, title: truncateProjectTitleForSuffix(finalSummary.title, suffix) + suffix };
    transitions.push({ kind: "update", scene: copy.scene, cursor, tip: latest, summary: finalSummary, current, parts, workflow, attachments });
  }
  const summary = { ...finalSummary, updated, archived: false };
  const { revision, blockRevision } = copy.scene;
  const { baseId, lineage } = head;
  const refs = { base: head.refs.base, baseMetadata: head.refs.baseMetadata, current, tip: latest.path, cursorNode: cursor.path, parts, workflow, attachments };
  const intent: ProjectSnapshotIntent = {
    kind: "snapshot", formatVersion: 3, baseId, lineage, summary, cursor: cursor.position, latestVersion: latest.position,
    revision, blockRevision, base: refs.base, baseMetadata: refs.baseMetadata, tip: refs.tip, cursorNode: refs.cursorNode,
    checkpoint, attachments,
  };
  const { ref: snapshot, raw } = encodeProjectSnapshotIntent(intent);
  const next: ProjectHead = { formatVersion: 3, id: projectId, generation: 1, summary, baseId, lineage, cursor: cursor.position, headEditId: cursor.editId, root: current.hash, latestVersion: latest.position, latestEditId: latest.editId, revision, blockRevision, baseRoot: refs.base.hash, refs, checkpoint, refsDigest: projectHeadRefsDigest(checkpoint, refs) };
  assertProjectHead(next);
  const reachable = await collectDraftCopyRecords(source, head, next, records, copy.hasRetainedMarker, signal);
  const actual = await records.intern(10, raw);
  if (!sameRecordRef(actual, snapshot)) throw new Error("Save Copy snapshot address changed.");
  reachable.add(snapshot.hash);
  await renew();
  const authority = { projectId, opId, expected: null, snapshot, counters: { revision, blockRevision } } as const;
  const proof = freezeHistoryValue({ source: { projectId: head.id, pinId, expected, refsDigest: head.refsDigest }, projectId, opId, expected: null, originalPath, retainedPrefix, authority });
  const plan = freezeHistoryValue({ mutation: { kind: "create" as const, snapshot }, next, origin: "user" as const, guard: null, sideChecks: [], sideRefs: [] });
  const capture: ProjectRecordDraftCopyCapture = Object.freeze({ proof, transitions: freezeHistoryValue(transitions), plan,
    displayTitleBefore: copy.displayTitleBefore, check, renew, stageRecords: () => records.entries(reachable) });
  return capture;
}

/** Revalidate on both sides of submission. Backend publication must also check the pin atomically. */
export function verifyProjectRecordDraftCopyCurrent(capture: ProjectRecordDraftCopyCapture): Promise<void> {
  return capture.renew().then(capture.check);
}

/** Stage only the verified reachable candidate under the one authorized create lease. */
export async function prepareProjectRecordDraftCopy(session: ProjectRecordPreparationSession,
  capture: ProjectRecordDraftCopyCapture): Promise<CopyPlan> {
  const { check, renew, stageRecords } = capture;
  if (session.head !== null) throw new Error("Save Copy target already exists.");
  await renew();
  let staged = 0;
  for (const { ref, raw } of stageRecords()) {
    if (staged++ % 64 === 63) await renew();
    if (!sameRecordRef(ref, await session.intern(ref.type, raw))) {
      throw new Error("Save Copy stage address changed.");
    }
    check();
  }
  await session.flush();
  await renew();
  return capture.plan;
}

type RecordBytes = Readonly<{ ref: RecordRef; raw: Uint8Array }>;

/** Keep only changed v3 bytes during pre-stage capture. Reads from the original pin are never copied into the stage. */
export function openDraftCopyRecords(source: ProjectLiveReader, check: () => void, renew: () => Promise<void>, signal: AbortSignal) {
  const candidates = new Map<Hash, RecordBytes>();
  const pinned = new Set<Hash>();
  let lastRenewal = performance.now();

  async function renewDuringCapture() {
    // A closure audit can outlast the reader's lease when a project has a long retained path.
    if (performance.now() - lastRenewal < 15_000) return;
    await renew();
    lastRenewal = performance.now();
  }

  function checked(ref: RecordRef, raw: Uint8Array) {
    check();
    if (!sameRecordRef(ref, recordRef(ref.type, raw))) throw new Error("Save Copy record address changed.");
    return raw;
  }

  async function readPinned(ref: RecordRef) {
    check();
    await renewDuringCapture();
    const raw = checked(ref, await source.readRecord(ref, signal));
    pinned.add(ref.hash);
    return raw;
  }

  return {
    check, readPinned,
    hasNodeId: async (id: string) => {
      check();
      const occupied = await source.hasNodeId(source.head, id, signal);
      check();
      return occupied;
    },
    read: async (ref: RecordRef) => {
      check();
      const candidate = candidates.get(ref.hash);
      if (!candidate) return readPinned(ref);
      if (!sameRecordRef(ref, candidate.ref)) throw new Error("Save Copy record address collision.");
      return candidate.raw;
    },
    lookup: async (hash: Hash) => {
      check();
      const candidate = candidates.get(hash);
      if (candidate?.ref.type === 10) return { header: { ...candidate.ref, type: 10 as const }, raw: candidate.raw };
      await renewDuringCapture();
      const { header, raw } = await source.readRecordByHash(hash, signal);
      if (header.hash !== hash || header.type !== 10) throw new Error("Invalid Save Copy workflow address.");
      checked(header, raw);
      pinned.add(hash);
      return { header, raw };
    },
    intern: async (type: number, raw: Uint8Array) => {
      check();
      await renewDuringCapture();
      const ref = recordRef(type, raw);
      if (!pinned.has(ref.hash) && !candidates.has(ref.hash)) candidates.set(ref.hash, { ref, raw: raw.slice() });
      return ref;
    },
    hasCandidate: (hash: Hash) => candidates.has(hash) && !pinned.has(hash),
    *entries(reachable: ReadonlySet<Hash>) {
      for (const record of candidates.values()) {
        if (reachable.has(record.ref.hash) && !pinned.has(record.ref.hash)) yield record;
      }
    },
  };
}

export type DraftCopyRecords = ReturnType<typeof openDraftCopyRecords>;

function attachmentContext({ summary }: ProjectHead): ProjectAttachmentContext {
  return { mode: "full", size: summary.size, sourceFormat: summary.sourceFormat };
}

/** An explicit Save Copy may audit its retained closure. Ordinary edits never enter this path. */
export async function collectDraftCopyRecords(source: ProjectLiveReader, original: ProjectHead, next: ProjectHead,
  records: DraftCopyRecords, retainedMarker: (marker: string) => Promise<boolean>, signal: AbortSignal) {
  const reachable = new Set<Hash>();
  const mark = (ref: RecordRef) => { if (records.hasCandidate(ref.hash)) reachable.add(ref.hash); };
  const sameTip = equalRef(next.refs.tip, original.refs.tip);
  const sameSize = sameProjectSize(next.summary.size, original.summary.size);
  const { refs } = next;
  const scan = !sameTip || !sameSize || !sameRecordRef(refs.current, original.refs.current) ||
    !equalRef(refs.parts, original.refs.parts) || !equalRef(refs.workflow, original.refs.workflow);
  const markers = scan ? await auditDraftCopyScene(next, records, mark, signal) : null;
  await verifyDraftCopyAttachments(source, original, refs.attachments, attachmentContext(next), records,
    markers ? marker => markers.has(marker) : retainedMarker, signal, {
      previous: { ref: original.refs.attachments, read: records.readPinned, context: attachmentContext(original),
        ...(sameTip && sameSize && { recipeLinksRemainValid: true }) },
      visit: mark,
    });
  return reachable;
}

export async function verifyDraftCopyAttachments(source: ProjectLiveReader, original: ProjectHead,
  address: ProjectHead["refs"]["attachments"], context: ProjectAttachmentContext, records: DraftCopyRecords,
  retainedMarker: (marker: string) => boolean | Promise<boolean>, signal: AbortSignal, options: {
    previous: ProjectAttachmentAuthority; visit?: ResolveProjectAttachmentsOptions["visit"]; baseMarkers?: Set<string>;
  }) {
  let recipe: ProjectRecordRef<10> | undefined;
  return resolveProjectAttachments(address, context, records.read, {
    signal, previous: options.previous,
    visit(ref, role, source) {
      options.visit?.(ref, role, source);
      if (role === "recipes" && ref.type === 10) recipe = { ...ref, type: 10 };
    },
    assets: { async hasRecipeMarker(marker) {
      const item = recipe;
      recipe = undefined;
      if (!item) throw new Error("Missing verified Save Copy recipe item.");
      const retained = await retainedMarker(marker);
      if (retained && !options.baseMarkers) return true;
      records.check();
      const match = await source.lookupBaseRecipe({ baseId: original.baseId, base: original.refs.base, baseMetadata: original.refs.baseMetadata, marker, recipe: item }, signal);
      records.check();
      if (match) options.baseMarkers?.add(marker);
      return retained || match !== null;
    } },
  });
}

async function auditDraftCopyScene(next: ProjectHead, records: DraftCopyRecords,
  mark: (ref: RecordRef) => void, signal: AbortSignal) {
  const seen = new Set<string>();
  const markers = new Set<string>();
  const geometry = new Map<Hash, { ref: RecordRef; pages: number; blocks: number }>();
  const { refs } = next;
  const through = { ...refs, attachments: null };
  // Attachment provenance uses the exact recipe item and original pin, below.
  const scene = { ...next, refs: through, refsDigest: projectHeadRefsDigest(next.checkpoint, through),
    summary: { ...next.summary, sourceFormat: undefined } };
  delete scene.summary.sourceFormat;
  await markProjectRecordHead({ kind: "head", key: next.id, purpose: "draft", head: scene, source: { read: records.read, lookupWorkflow: records.lookup },
    index: {
      claimNode(id) { if (seen.has(id)) return false; seen.add(id); return true; },
      addMarker: marker => { markers.add(marker); },
      hasMarker: marker => markers.has(marker),
      geometry: { get: ref => geometry.get(ref.hash), put: shape => { geometry.set(shape.ref.hash, shape); } },
    },
  }, mark, signal);
  return markers;
}

type DraftCopyReplaySummary = ProjectHead["summary"];

type Refs = ProjectHead["refs"];

type MutableSummary = { -readonly [K in keyof DraftCopyReplaySummary]: DraftCopyReplaySummary[K] };

type BranchToken = Readonly<{ position: number; editId: string | null; path: ProjectRecordRef<10> | null }>;

/** Ordered, detached witnesses for the independent verifier. S1 objects stay with the trusted FIFO. */
export type DraftCopyTransition = Readonly<{
  kind: ProjectStorageDraftStep["kind"]; scene: SceneHead; cursor: ProjectPathToken; tip: ProjectPathToken;
  summary: DraftCopyReplaySummary; current: ProjectRecordRef<2>; parts: Refs["parts"]; workflow: Refs["workflow"];
  attachments: Refs["attachments"]; step?: ProjectRecordRef<6>;
}>;

function draftCopyReplayInvalid(field: string): never {
  throw new TypeError(`Invalid Save Copy ${field}.`);
}

function sameHead(a: SceneHead, b: SceneHead) {
  return a.cursor === b.cursor && a.latestVersion === b.latestVersion && a.revision === b.revision && a.blockRevision === b.blockRevision;
}

function checkPoint(point: HistoryPoint, id: string, scene: SceneHead, lineage: string) {
  const { token } = point.root;
  if (point.id !== id || point.version !== scene.cursor || token.cursor !== scene.cursor ||
      token.projectId !== lineage || token.blockRevision !== scene.blockRevision) draftCopyReplayInvalid("S1 point identity");
}

function token({ position, editId, path }: ProjectPathToken): BranchToken {
  return { position, editId, path: path && editRecordRef(path, 10) };
}

function summaryFor(previous: DraftCopyReplaySummary, change: ProjectStorageDraftStep["summary"], origin: readonly [number, number, number]): MutableSummary {
  if (change && Object.keys(change).some(key => !["title", "size", "expandable", "sourceFormat", "workflowMode"].includes(key))) {
    draftCopyReplayInvalid("summary field");
  }
  const summary = { ...previous, ...change };
  // An explicit undefined optional clears the field; canonical JSON never includes undefined properties.
  if (summary.expandable === undefined) delete summary.expandable;
  if (summary.sourceFormat === undefined) delete summary.sourceFormat;
  if (summary.workflowMode === undefined) delete summary.workflowMode;
  validateProjectRecordGeometry(summary.size, origin);
  return summary;
}

/** The authenticated branch is only extended in an in-memory record namespace. The FIFO never advances here. */
export async function buildDraftCopy(source: ProjectLiveReader, head: ProjectHead,
  pending: readonly ProjectStorageDraftStep[], records: DraftCopyRecords,
  { signal, renew }: Readonly<{ signal: AbortSignal; renew(): Promise<void> }>) {
  const { read, readPinned, lookup, intern } = records;
  const reader = { ...source, head, readRecord: read, readRecordByHash: lookup };
  const { branch: pinned, baseMetadata, endpoints } = await openProjectRecordHistory({ ...reader, readRecord: readPinned }, signal);
  const { base, cursor: originalCursor, latest: originalTip } = pinned;
  const originalPath = { baseId: base.baseId, base: head.refs.base, baseMetadata: head.refs.baseMetadata, cursor: originalCursor, tip: originalTip, checkpoint: head.checkpoint };
  const transitions: DraftCopyTransition[] = [];
  const added = new Set<string>();
  const workflowWriter = createWorkflowIndexWriter(intern);
  let scene: SceneHead = { cursor: head.cursor, latestVersion: head.latestVersion, revision: head.revision, blockRevision: head.blockRevision };
  let summary = { ...head.summary };
  let cursor = endpoints.cursor, latest = endpoints.latest, retainedPrefix = originalTip;
  let { current, parts, workflow, attachments } = head.refs;
  let point: HistoryPoint | undefined;
  let attachmentState = await readProjectAttachmentDescriptor(attachments, readPinned, signal);
  let originalBaseMarkers: Set<string> | undefined;

  const branch = (): ProjectPathBranch => ({ base, cursor: cursor.token, latest: latest.token });
  const metadataReader = (size = summary.size) => new ProjectRecordMetadataReader(size, read, lookup, { signal });

  for (const entry of pending) {
    await renew();
    const nextSummary = summaryFor(summary, entry.summary, baseMetadata.origin);
    let writtenStep: ProjectRecordRef<6> | undefined;
    if (entry.kind === "append") writtenStep = await append(entry, nextSummary);
    else if (entry.kind === "move") await move(entry, nextSummary);
    else if (entry.kind !== "update") draftCopyReplayInvalid("draft kind");
    if (entry.openAttachments) await attach(entry.openAttachments(), nextSummary);
    summary = nextSummary;
    transitions.push({ kind: entry.kind, scene, cursor: cursor.token, tip: latest.token, summary, current, parts, workflow, attachments, ...(writtenStep && { step: writtenStep }) });
    records.check();
  }

  const replay = await readProjectPath(planProjectPathReplay({ ...branch(), cursor: latest.token }), read, signal);
  return { scene, summary, current, parts, workflow, attachments, originalPath, retainedPrefix, transitions, cursor: token(cursor.token), latest: token(latest.token), checkpoint: replay.checkpoint && editRecordRef(replay.checkpoint, 7),
    hasRetainedMarker: (marker: string) => markerOnPath(marker, latest.record),
    async displayTitleBefore(position: number, step: RecordRef) {
      records.check();
      const { to } = await readProjectPath(moveProjectPath(branch(), position), read, signal);
      if (!to.record || !sameRecordRef(to.record.node.step, step)) draftCopyReplayInvalid("retitle path witness");
      return (await metadataReader().readStep(step)).step.metadata.entry?.title?.before;
    },
  };

  async function authPoint(candidate: HistoryPoint, codec: ProjectRecordMetadataReader) {
    checkPoint(candidate, cursor.token.editId ?? head.baseId, scene, head.lineage);
    const pinnedPoint = point ?? await readPoint(reader, cursor, await codec.replay(baseMetadata, branch()), summary.size, signal);
    return pinnedPoint;
  }

  async function append({ draft }: Extract<ProjectStorageDraftStep, { kind: "append" }>, nextSummary: MutableSummary) {
    const { patch, before, afterRoot, step } = draft;
    const after = nextHistoryHead(scene, scene.cursor + 1, scene.cursor + 1, step.blockCount !== 0);
    if (patch.kind !== "append" || patch.at !== scene.cursor || !sameHead(patch.from, scene) || !sameHead(patch.to, after) ||
        step.version !== after.cursor || step.parentId !== before.id ||
        nextSummary.workflowMode !== summary.workflowMode || !projectSizeFits(summary.size, nextSummary.size)) draftCopyReplayInvalid("S1 append binding");
    const codec = metadataReader();
    const prior = await authPoint(before, codec);
    if (step.id === head.baseId || added.has(step.id) || await records.hasNodeId(step.id) !== false) draftCopyReplayInvalid("append identity reservation");
    added.add(step.id);
    const metadata = applyStepMetadata(prior.metadata, step.metadata, true, signal);
    const root = applyStepPages(prior.root, step, true, afterRoot.token, signal);
    checkPoint({ id: step.id, version: step.version, root: afterRoot, metadata }, step.id, after, head.lineage);
    const geometry = await writeProjectRecordGeometry({ priorRoot: current, readPrior: read, step, priorSize: summary.size, targetSize: nextSummary.size }, intern, { signal });
    const writeWorkflow = async (state: HistoryMetadata["workflow"]) => (await workflowWriter.write(state)).hash;
    const stepRef = editRecordRef(await writeV6HistoryStep(step, intern, writeWorkflow), V6_HISTORY_STEP);
    const checkpoint = await buildCheckpoint(cursor.record, { id: step.id, version: step.version, root, metadata },
      step.bytes, geometry.root, writeWorkflow, records);
    const successor = await readProjectPath(appendProjectPath(branch(), { step: { ref: stepRef, step }, root: geometry.root, checkpoint, currentTitle: summary.title, hasNodeId: id => id !== step.id }), read, signal);
    await intern(10, successor.raw);
    if (cursor.token.position < retainedPrefix.position) retainedPrefix = cursor.token;
    if (step.metadata.entry?.title) {
      if (nextSummary.title !== summary.title && nextSummary.title !== step.metadata.entry.title.after) draftCopyReplayInvalid("append display title");
      nextSummary.title = step.metadata.entry.title.after;
    }
    const effective = await metadataReader(nextSummary.size).deriveEffectiveRefs(metadata, intern);
    ({ parts, workflow } = effective);
    current = geometry.root;
    cursor = latest = { token: { position: step.version, editId: step.id, path: successor.ref }, root: current, title: successor.node.title, record: successor };
    scene = after;
    point = { id: step.id, version: step.version, root, metadata };
    return stepRef;
  }

  async function move(entry: Extract<ProjectStorageDraftStep, { kind: "move" }>, nextSummary: MutableSummary) {
    const { patch, draft, before, after, moveTitle } = entry;
    if (patch.kind !== "move" || !sameHead(scene, patch.from)) draftCopyReplayInvalid("S1 move binding");
    const movement = await readProjectPath(moveProjectPath(branch(), patch.to.cursor), read, signal);
    const to = nextHistoryHead(scene, movement.to.token.position, scene.latestVersion, movement.blocksChanged);
    if (!movement.direction || !sameHead(to, patch.to)) draftCopyReplayInvalid("S1 move counters");
    const codec = metadataReader();
    await authPoint(before, codec);
    const state = await codec.replay(baseMetadata, branch(), to.cursor);
    const loaded = await readPoint(reader, movement.to, state, summary.size, signal);
    checkPoint(after, loaded.id, to, head.lineage);
    if (draft.point.id !== loaded.id || draft.point.version !== loaded.version) draftCopyReplayInvalid("prepared S1 move identity");
    const title = projectPathMoveTitle(movement, summary.title,
      movement.titleEdge ? await codec.readStep(movement.titleEdge.node.step) : undefined);
    if (moveTitle !== title || entry.summary?.title !== undefined && entry.summary.title !== title) draftCopyReplayInvalid("prepared move title");
    nextSummary.title = title;
    ({ parts, workflow } = await metadataReader(nextSummary.size).deriveEffectiveRefs(loaded.metadata, intern));
    current = editRecordRef(movement.to.root, 2);
    cursor = movement.to;
    point = loaded;
    scene = to;
  }

  async function attach(changes: ReturnType<NonNullable<ProjectStorageDraftStep["openAttachments"]>>, nextSummary: DraftCopyReplaySummary) {
    const previous = { ref: attachments, read, context: { mode: "full" as const, size: summary.size, sourceFormat: summary.sourceFormat } };
    const context = { mode: "full" as const, size: nextSummary.size, sourceFormat: nextSummary.sourceFormat };
    const retainedMarker = (marker: string) => markerOnPath(marker, latest.record);
    attachmentState = await stageProjectAttachments(context, changes, intern, { previous: attachmentState, signal,
      assets: { hasRecipeMarker: async marker => await retainedMarker(marker) || await admittedBaseMarker(marker) } });
    attachments = attachmentState?.ref ?? null;
    if (changes.recipes) await verifyDraftCopyAttachments(source, head, attachments, context, records, retainedMarker, signal, { previous });
  }

  async function admittedBaseMarker(marker: string) {
    if (!originalBaseMarkers) {
      originalBaseMarkers = new Set<string>();
      const context = { mode: "full" as const, size: head.summary.size, sourceFormat: head.summary.sourceFormat };
      await verifyDraftCopyAttachments(source, head, head.refs.attachments, context, records,
        value => markerOnPath(value, endpoints.latest.record), signal, {
          previous: { ref: head.refs.attachments, read: readPinned, context }, baseMarkers: originalBaseMarkers,
        });
    }
    return originalBaseMarkers.has(marker);
  }

  async function markerOnPath(marker: string, record: ProjectPathRecord | null) {
    while (record) {
      const codec = metadataReader();
      if ((await codec.readStep(record.node.step)).step.metadata.entry?.marker === marker) return true;
      const previous: RecordRef | null = record.node.previous;
      record = previous && decodeProjectPathNode(previous, await read(previous));
    }
    return false;
  }
}

async function readPoint(reader: ProjectRecordReader, point: ProjectPathPoint, { id, version, metadata }: Pick<HistoryPoint, "id" | "version" | "metadata">,
  size: DraftCopyReplaySummary["size"], signal: AbortSignal): Promise<HistoryPoint> {
  const root = await readProjectRecordRoot(reader, point.root, version, size, signal);
  return { id, version, root, metadata };
}

async function buildCheckpoint(previous: ProjectPathRecord | null, point: HistoryPoint, stepBytes: number, root: ProjectRecordRef<2>,
  writeWorkflow: Parameters<typeof writeV6HistoryCheckpoint>[3], records: DraftCopyRecords): Promise<ProjectPathCheckpoint | undefined> {
  const prior = previous?.node;
  if (point.version - (prior?.checkpointPosition ?? 0) < CHECKPOINT_HISTORY_STEPS &&
      stepBytes + (prior?.bytesSinceCheckpoint ?? 0) < CHECKPOINT_HISTORY_BYTES) return;
  const ref = await writeV6HistoryCheckpoint(point, root, records.intern, writeWorkflow);
  const { id, version, metadata } = point;
  return { ref, checkpoint: { id, version, metadata, pageDirectory: root, blockCount: point.root.blockCount, pageCount: point.root.pageCount } };
}

type ImportAuthorityBinding = Omit<ProjectRecordSnapshotAuthority, "displayTitleBefore">;

export type ProjectRecordImportOptions = Readonly<{
  projectId: string; opId: string; updated: number;
  /** A replacement retains the previous head as this backup project. */
  target: { kind: "create" } | { kind: "replace"; branchId: string }; guard: Commit["guard"]; signal?: AbortSignal;
}>;

export type ProjectRecordImportSource = Readonly<{
  /** Capture identity binds the original manifest and the authorized local operation. */
  capture: string; mode: V6ProjectManifest["mode"]; manifestRef: ProjectRecordRef<1>; sourceProjectId: string;
  sourceRevision: number; sourceBaseId: string; sourceHeadEditId: string | null; sourceLatestEditId: string | null;
  sourceBaseCheckpoint: ProjectRecordRef<7> | null; namespace: string; authority: ProjectRecordSnapshotAuthority;
  /** Compact addresses produced during normalization. Web still verifies every predecessor from staged bytes. */
  pathRefs: readonly RecordRef[]; nodeIds: readonly string[]; flattenedRecipes: readonly ProjectRecordBaseRecipeKey[];
  lookupSnapshotRecipe(query: ProjectRecordBaseRecipeQuery): ProjectRecordBaseRecipeKey | null;
  /** Reproduce source and normalized step addresses, charges and predecessor pages.
   * The caller must keep the original verified file handle alive through consumption. */
  steps(signal?: AbortSignal): AsyncIterable<ProjectRecordImportStepSource>;
}>;

export type PreparedProjectRecordImport = Readonly<{ plan: ProjectRecordCommitPlan; source: ProjectRecordImportSource; }>;

type Side = ProjectRecordRef<10>;

type TitleContext = Readonly<{ step: ProjectRecordRef<6>; titleBefore: string }>;

async function importPut(intern: InternSideRecord, { ref, raw }: { ref: Side; raw: Uint8Array }): Promise<Side> {
  requireImportRef(ref, await intern(ref.type, raw));
  return ref;
}

function optional<T extends number>(type: T, ref: RecordRef | undefined) { return ref && importRef(type, ref); }

async function stageAttachmentRefs(project: OpenedV6Project, intern: InternSideRecord, namespace: string, updated: number, signal?: AbortSignal) {
  const { manifest, history, baseRecipe } = project;
  const { assets, ...remaining } = manifest;
  const read = copyingImportRecords(project.readRecord, intern, signal);
  const recipes: { marker: string; recipe: Side }[] = [];
  let lastSide: Side | undefined;
  // In the asset codec, the last type-10 read before a recipe marker check
  // is its VSSJSN01 item root. Preserve that exact address in the catalog.
  await readV6ProjectAssets(remaining, async ref => {
    if (ref.type === 10) lastSide = importRef(10, ref);
    return read(ref);
  }, { signal, hasRecipeMarker(marker) {
    if (lastSide && baseRecipe?.marker === marker && sameRecordRef(baseRecipe.recipe, lastSide)) {
      recipes.push(Object.freeze({ marker, recipe: lastSide }));
      return true;
    }
    if (manifest.mode === "full" && history.recipeMarkerVersion(marker) !== undefined) return true;
    if (!lastSide || baseRecipe || manifest.mode !== "current") return false;
    recipes.push(Object.freeze({ marker, recipe: lastSide }));
    return true;
  } });
  let importedAssets: Side | undefined;
  if (assets) {
    // The collection and item metadata are replaced. Intern only the authenticated geometry.
    await readV6ProjectAssets({ mode: manifest.mode, size: manifest.size, assets } as V6ProjectManifest,
      ref => ref.type >= 2 && ref.type <= 5 ? read(ref) : project.readRecord(ref), { signal });
    importedAssets = await stageImportedAssetIndex(assets, project.readRecord, intern,
      { namespace, projectId: manifest.sourceProjectId, title: project.displayTitle, updated }, signal);
  }
  await readProjectSlots({ "site.json": manifest.siteLink, "context.vpage": manifest.contextBundle }, read, { signal });
  let manifestExtras: Side | undefined;
  const { optionalRefs } = manifest;
  let extensions = manifest.extensions;
  if (extensions && (Object.hasOwn(extensions, V6_BASE_RECIPE_EXTENSION) ||
      Object.hasOwn(extensions, V6_DISPLAY_TITLE_EXTENSION) || Object.hasOwn(extensions, V6_TITLE_CONTEXT_EXTENSION))) {
    // Export regenerates these bindings from the local base, timeline and head.
    const { [V6_BASE_RECIPE_EXTENSION]: _recipe, [V6_DISPLAY_TITLE_EXTENSION]: _display,
      [V6_TITLE_CONTEXT_EXTENSION]: _context, ...rest } = extensions;
    extensions = Object.keys(rest).length === 0 ? undefined : rest;
  }
  if (extensions !== undefined || optionalRefs !== undefined) {
    const raw = canonicalJsonBytes({ tag: PROJECT_ATTACHMENT_EXTRAS_TAG,
      ...(extensions !== undefined && { extensions }), ...(optionalRefs !== undefined && { optionalRefs }) });
    const ref = importRef(10, recordRef(10, raw));
    decodeProjectAttachmentManifestExtras(ref, raw);
    manifestExtras = await importPut(intern, { ref, raw });
  }
  const roles: ProjectAttachmentRoles = {
    assets: importedAssets, attachments: optional(9, manifest.attachments), evidence: optional(10, manifest.evidence),
    inspection: optional(10, manifest.inspection), originals: optional(9, manifest.originals), recipes: optional(10, manifest.recipes), referenceAssets: optional(10, manifest.referenceAssets), sideRefs: optional(9, manifest.sideRefs), skillSnapshots: optional(10, manifest.skillSnapshots), workflowHistory: optional(10, manifest.workflowHistory), workflowRun: optional(10, manifest.workflowRun), siteLink: optional(10, manifest.siteLink), contextBundle: optional(10, manifest.contextBundle), manifestExtras,
  };
  const present = Object.fromEntries(Object.entries(roles).filter(([, ref]) => ref !== undefined)) as ProjectAttachmentRoles;
  const attachments = Object.keys(present).length ? await importPut(intern, encodeProjectAttachments(present)) : null;
  return { attachments, recipes };
}

function pathPoint(base: ProjectPathBase, record: ProjectPathRecord | null): ProjectPathPoint {
  return {
    token: { position: record?.node.position ?? 0, editId: record?.node.nodeId ?? null, path: record?.ref ?? null },
    title: record?.node.title ?? base.title, root: record?.node.root ?? base.root, record,
  };
}

async function stagePath(project: OpenedV6Project, projectId: string, namespace: string,
  intern: InternSideRecord, signal?: AbortSignal) {
  const { manifest } = project;
  const replay = await openProjectRecordImportHistory(project, projectId, namespace, intern, signal);
  const { base: initial, writeWorkflow, events } = replay;
  const { baseRoot, cursor } = manifest;
  const baseTitle = manifest.baseTitle ?? manifest.title;
  const baseAddress = importRef(2, baseRoot);
  const sourceBase = await events.next();
  try {
    if (sourceBase.done || sourceBase.value.kind !== "base") invalidProjectImport("base replay");
    const sourceBaseCheckpoint = sourceBase.value.checkpoint?.ref ?? null;
    const base: ProjectPathBase = { baseId: initial.id, root: baseAddress, title: baseTitle, checkpoint: null };
    const metadataCodec = new ProjectRecordMetadataReader(manifest.size, project.readRecord, project.readRecordByHash, { signal });
    const baseRefs = await metadataCodec.deriveEffectiveRefs(initial.metadata, intern);
    const baseMetadata: ProjectBaseMetadata = { formatVersion: 3, kind: "baseMetadata", title: baseTitle, origin: manifest.origin, ...baseRefs };
    const baseMetadataRef = await importPut(intern, encodeProjectBaseMetadata(baseMetadata));
    const basePoint = pathPoint(base, null);
    let latest = basePoint, anchor = basePoint;
    let selected = cursor === 0 ? { cursor: basePoint, ...baseRefs } : undefined;
    const pathRefs: Side[] = [], nodeIds: string[] = [];
    const titles = new Map<number, TitleContext>();
    for await (const row of events) {
      if (row.kind !== "step") invalidProjectImport("duplicate base replay");
      const { local, root, point, source } = row;
      const prior = latest.record?.node;
      const position = point.version;
      const bytes = (prior?.bytesSinceCheckpoint ?? 0) + local.bytes;
      const due = importCheckpointDue(position, anchor.token.position, bytes);
      const checkpoint = due ? importRef(7, await writeV6HistoryCheckpoint(point, root, intern, writeWorkflow)) : undefined;
      const jumps: Side[] = [];
      for (let distance = 2; distance < position; distance *= 2) jumps.push(pathRefs[position - distance - 1]);
      const record = encodeProjectPathNode({ tag: PROJECT_PATH_TAG, baseId: base.baseId, nodeId: point.id, parentId: local.parentId, position, previous: latest.token.path, step: source.step, root, title: point.metadata.title ?? base.title, ...(checkpoint && { checkpoint }),
        checkpointPosition: due ? position : anchor.token.position, bytesSinceCheckpoint: due ? 0 : bytes,
        touchedCount: (prior?.touchedCount ?? 0) + Number(local.blockCount > 0),
        retitleCount: (prior?.retitleCount ?? 0) + Number(local.metadata.entry?.title !== undefined), jumps });
      validateProjectPathStep(base, latest.record, record, { ref: source.step, step: local });
      const address = await importPut(intern, { ref: importRef(10, record.ref), raw: record.raw });
      if (source.displayTitleBefore !== undefined && source.displayTitleBefore !== latest.title) {
        titles.set(position, Object.freeze({ step: source.step, titleBefore: source.displayTitleBefore }));
      }
      pathRefs.push(address);
      nodeIds.push(point.id);
      latest = pathPoint(base, record);
      if (due) anchor = latest;
      if (position === cursor) selected = { cursor: latest, ...await metadataCodec.deriveEffectiveRefs(point.metadata, intern) };
    }
    if (!selected || latest.token.position !== manifest.latestVersion || selected.cursor.title !== manifest.title) {
      invalidProjectImport("cursor, tip or title");
    }
    requireImportRef(manifest.currentRoot, selected.cursor.root);
    const effective = { current: importRef(2, selected.cursor.root), parts: selected.parts, workflow: selected.workflow };
    // A base checkpoint is reachable only while the snapshot has no later checkpoint.
    const baseCheckpoint = !anchor.record && sourceBaseCheckpoint ?
      importRef(7, await writeV6HistoryCheckpoint(initial, baseAddress, intern, writeWorkflow)) : null;
    const retainedCheckpoint = { target: latest, anchor, checkpoint: anchor.record?.node.checkpoint ?? baseCheckpoint };
    return { base: { ...base, checkpoint: baseCheckpoint }, baseMetadata, baseMetadataRef, cursor: selected.cursor, latest, retainedCheckpoint, pathRefs: Object.freeze(pathRefs), nodeIds: Object.freeze(nodeIds), effective, sourceBaseCheckpoint, titles };
  } finally {
    await events.return(undefined);
  }
}

function summaryForImport({ manifest, displayTitle }: OpenedV6Project, prior: ProjectRecordPreparationSession["head"], updated: number) {
  const { size, expandable, sourceFormat, workflowMode, sourceProjectId, sourceRevision } = manifest;
  const origin = prior ? prior.summary.origin : { projectId: sourceProjectId, revision: sourceRevision };
  return { title: displayTitle, size, updated, expandable, ...(sourceFormat !== undefined && { sourceFormat }),
    ...(workflowMode !== undefined && { workflowMode }), ...(origin && { origin }),
    ...(prior?.summary.archived !== undefined && { archived: prior.summary.archived }) };
}

function importSource(project: OpenedV6Project, namespace: string, binding: ImportAuthorityBinding,
  sourceBaseCheckpoint: ProjectRecordRef<7> | null, flattenedRecipes: readonly ProjectRecordBaseRecipeKey[],
  titles: ReadonlyMap<number, TitleContext>, pathRefs: readonly RecordRef[], nodeIds: readonly string[]): ProjectRecordImportSource {
  const { manifest } = project;
  const { sourceProjectId, sourceRevision, baseId, headEditId, latestEditId, mode } = manifest;
  const manifestRef = importRef(1, project.manifestRef);
  const capture = recordRef(10, canonicalJsonBytes({ kind: "project.import.capture@3", manifestRef, namespace, authority: binding })).hash;
  // The source digest was verified over the portable refs during normalization.
  // The snapshot authority can answer only for the corresponding staged step.
  const authority: ProjectRecordSnapshotAuthority = titles.size === 0 ? binding : Object.freeze({
    ...binding,
    displayTitleBefore(position: number, step: RecordRef) {
      const title = titles.get(position);
      return title && sameRecordRef(title.step, step) ? title.titleBefore : undefined;
    },
  });
  return Object.freeze({ capture, mode, manifestRef, sourceProjectId, sourceRevision, sourceBaseCheckpoint, pathRefs, nodeIds, sourceBaseId: baseId, sourceHeadEditId: headEditId, sourceLatestEditId: latestEditId, namespace, authority, flattenedRecipes,
    lookupSnapshotRecipe({ source, key }: ProjectRecordBaseRecipeQuery) {
      if (source.kind !== "snapshot" || source.projectId !== authority.projectId || source.opId !== authority.opId ||
          !sameRecordRef(source.snapshot, authority.snapshot)) return null;
      return flattenedRecipes.find(row => row.marker === key.marker && row.baseId === key.baseId &&
        sameRecordRef(row.base, key.base) && sameRecordRef(row.baseMetadata, key.baseMetadata) && sameRecordRef(row.recipe, key.recipe)) ?? null;
    },
    async *steps(signal?: AbortSignal) {
      const { events } = await openProjectRecordImportHistory(project, authority.projectId, namespace, recordRef, signal);
      for await (const row of events) if (row.kind === "step") yield row.source;
    },
  });
}

/** Plan an authorized independent import in the caller's pinned preparation
 * session. The caller owns the source pin, target lock, lease and publication. */
export async function prepareProjectRecordImport(session: ProjectRecordPreparationSession, project: OpenedV6Project,
  options: ProjectRecordImportOptions): Promise<PreparedProjectRecordImport> {
  const { projectId, opId, updated, signal } = options;
  const target = { ...options.target }, guard = options.guard && { ...options.guard };
  const { head: before, intern } = session;
  signal?.throwIfAborted();
  if (project.version !== 6 || project.readonlyReason !== null) invalidProjectImport(project.readonlyReason ?? "source version");
  if ((target.kind === "create") !== (before === null) || (before && before.id !== projectId)) invalidProjectImport("target");
  const expected = before && projectHeadToken(before);
  const { manifest } = project;
  requireImportRef(project.manifestRef, recordRef(1, encodeProjectManifest(manifest)));
  requireImportRef(project.manifestRef, recordRef(1, await project.readRecord(project.manifestRef)));
  const readonlyReason = projectManifestReadonlyReason(manifest);
  if (readonlyReason) invalidProjectImport(readonlyReason);
  if (project.displayTitle !== readV6DisplayTitle(manifest)) invalidProjectImport("display title binding");
  validateProjectRecordGeometry(manifest.size, manifest.origin);
  const namespace = recordRef(10, canonicalJsonBytes({ kind: "project.import.ids@3", projectId, opId })).hash;
  const lineage = `import:${recordRef(10, canonicalJsonBytes({
    kind: "project.import.lineage@3", namespace, manifest: project.manifestRef,
  })).hash}`;
  const summary = summaryForImport(project, before, updated);
  const { attachments, recipes } = await stageAttachmentRefs(project, intern, namespace, updated, signal);
  const { baseMetadataRef, sourceBaseCheckpoint, titles, pathRefs, ...path } = await stagePath(project, projectId, namespace, intern, signal);
  const counters = { revision: manifest.revision, blockRevision: manifest.blockRevision };
  const intent = freezeHistoryValue({ kind: "snapshot" as const, formatVersion: 3 as const, baseId: path.base.baseId, lineage, summary, ...counters, cursor: manifest.cursor, latestVersion: manifest.latestVersion, base: importRef(2, path.base.root), tip: path.latest.token.path && importRef(10, path.latest.token.path),
    cursorNode: path.cursor.token.path && importRef(10, path.cursor.token.path),
    checkpoint: path.retainedCheckpoint.checkpoint && importRef(7, path.retainedCheckpoint.checkpoint),
    baseMetadata: baseMetadataRef, attachments });
  const snapshot = await importPut(intern, encodeProjectSnapshotIntent(intent));
  const facts: ProjectRecordSnapshotFacts = { ...path, intent, counters, attachments };
  const mutation = { ...target, snapshot };
  const heads = mutation.kind === "create" && !before
    ? deriveProjectRecordHeads({ before, projectId, mutation, facts: { ...facts, kind: "create" } })
    : mutation.kind === "replace" && before
      ? deriveProjectRecordHeads({ before, projectId, mutation, facts: { ...facts, kind: "replace" } })
      : invalidProjectImport("mutation");
  const plan: ProjectRecordCommitPlan = freezeHistoryValue({ next: heads.primary, mutation, origin: "user", guard, sideRefs: [], sideChecks: [] });
  const authority = freezeHistoryValue({ projectId, opId, expected, snapshot, counters });
  const flattened = freezeHistoryValue(recipes.map(recipe => ({ ...recipe, baseId: intent.baseId, base: intent.base, baseMetadata: baseMetadataRef })));
  signal?.throwIfAborted();
  return Object.freeze({ plan, source: importSource(project, namespace, authority, sourceBaseCheckpoint, flattened, titles, pathRefs, path.nodeIds) });
}

export type ImportSharedPage =
  | Readonly<{ kind: "base" }>
  | Readonly<{ kind: "checkpoint" | "denseIntroduction"; position: number; sourceNodeId: string }>;

export type ImportPageResidence = ImportSharedPage | Readonly<{ kind: "metered" }>;

type SparseCost = { count: number; bytes: number; states: Set<string> };

type Choice = { key: ScenePageKey; extra: number };

const metered = Object.freeze({ kind: "metered" as const });

const textBytes = (text: string) => 4 + utf8Length(text);

function jsonBytes(value: unknown): number {
  if (Array.isArray(value)) return 2 + Math.max(0, value.length - 1) + value.reduce((sum, row) => sum + jsonBytes(row), 0);
  if (value === null || typeof value !== "object") return utf8Length(JSON.stringify(value) ?? "null");
  let bytes = 1;
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) bytes += jsonBytes(key) + jsonBytes(item) + 2;
  }
  return Math.max(2, bytes);
}

function metadataBytes({ entry, parts, guideParents, title, workflow }: StepMetadata) {
  let bytes = jsonBytes({ entry, parts, guideParents, title });
  if (!workflow) return bytes;
  const prior = new Map(workflow.before.ownership.map(part => [part.partId, part]));
  bytes += 64 + jsonBytes(workflow.after.metadata) + jsonBytes(workflow.after.externalOrder);
  for (const part of workflow.after.ownership) {
    if (!importChargeSameWorkflowValue(prior.get(part.partId), part)) bytes += jsonBytes(part);
  }
  return bytes;
}

function sparseCosts(step: HistoryStep) {
  const costs = new Map<ScenePageKey, SparseCost>();
  for (const { before, after } of step.blocks()) {
    const { x, y, z } = (before ?? after)!;
    const key = scenePageKey(scenePageCoords(x, y, z));
    let row = costs.get(key);
    if (!row) costs.set(key, row = { count: 0, bytes: 4, states: new Set() });
    row.count++;
    row.bytes += 7;
    if (before) row.states.add(before.state);
    if (after) row.states.add(after.state);
    if (before?.entity) row.bytes += 32 + before.entity.byteLength;
    if (after?.entity) row.bytes += 32 + (sameEntity(before?.entity, after.entity) ? 0 : after.entity.byteLength);
  }
  return costs;
}

function invalidCharge(): never { throw new RangeError("Invalid v6 import source history charge or page representation"); }

// A source file omits object identities. Compute exact subset reachability,
// using one bit per attainable charge and binary grouping of equal weights.
// Intersect a forward and reverse frontier to recover a concrete witness.
function reachable(weights: readonly number[], target: number, reverse: boolean) {
  const counts = new Map<number, number>();
  for (const weight of weights) counts.set(weight, (counts.get(weight) ?? 0) + 1);
  const top = 1n << BigInt(target);
  const mask = (top << 1n) - 1n;
  let bits = reverse ? top : 1n;
  for (const [weight, count] of counts) {
    let remaining = count;
    for (let batch = 1; remaining; batch *= 2) {
      const used = Math.min(batch, remaining);
      remaining -= used;
      const shift = weight * used;
      if (shift > target) continue;
      bits |= reverse ? bits >> BigInt(shift) : (bits << BigInt(shift)) & mask;
    }
  }
  return bits;
}

function selectMetered(choices: readonly Choice[], target: number, select: (choice: Choice) => void, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (target === 0) return;
  const total = choices.reduce((sum, row) => sum + row.extra, 0);
  if (target < 0 || target > total) invalidCharge();
  if (target === total) {
    choices.forEach(select);
    return;
  }
  if (choices.length < 2) invalidCharge();
  const middle = Math.floor(choices.length / 2);
  const left = choices.slice(0, middle), right = choices.slice(middle);
  const overlap = reachable(left.map(row => row.extra), target, false) &
    reachable(right.map(row => row.extra), target, true);
  if (overlap === 0n) invalidCharge();
  const leftBytes = (overlap & -overlap).toString(2).length - 1;
  selectMetered(left, leftBytes, select, signal);
  selectMetered(right, target - leftBytes, select, signal);
}

/** Recover a page-by-page witness for the exact source charge. A share
 * candidate must name a retained predecessor lineage, never equal content alone. */
export function verifyImportStepCharge(step: HistoryStep, before: ScenePageRoot, after: ScenePageRoot,
  shared: (key: ScenePageKey) => ImportSharedPage | undefined, signal?: AbortSignal) {
  const costs = sparseCosts(step);
  let bytes = textBytes(step.id) + textBytes(step.parentId) + 8 + metadataBytes(step.metadata);
  const choices: Choice[] = [];
  const residence = new Map<ScenePageKey, ImportPageResidence>();
  for (const page of step.pages) {
    const { key, kind } = page;
    const row = costs.get(key);
    if (!row) invalidCharge();
    const prior = before.page(key), next = after.page(key);
    const share = prior && shared(key);
    const priorBytes = prior ? historyPageBytes(prior) : 0;
    const dense = 2 + (prior ? 32 : 0) + (next ? 32 + historyPageBytes(next) : 0);
    const sparse = row.bytes + [...row.states].reduce((sum, state) => sum + textBytes(state), 0);
    bytes += textBytes(key) + 5 + row.count * 6;
    if (kind === "sparse") {
      if (sparse > dense + priorBytes) invalidCharge();
      bytes += sparse;
      if (prior) residence.set(key, share && sparse <= dense ? share : metered);
    } else {
      const minimum = dense + (share ? 0 : priorBytes);
      if (minimum >= sparse) invalidCharge();
      bytes += minimum;
      if (prior) residence.set(key, share ?? metered);
      if (share && dense + priorBytes < sparse) choices.push({ key, extra: priorBytes });
    }
  }
  selectMetered(choices, step.bytes - bytes, choice => { residence.set(choice.key, metered); }, signal);
  return residence;
}

export function rekeyedImportStepBytes(step: HistoryStep, nodeId: string, parentId: string) {
  const bytes = step.bytes + utf8Length(nodeId) + utf8Length(parentId) - utf8Length(step.id) - utf8Length(step.parentId);
  if (!Number.isSafeInteger(bytes) || bytes < 0) invalidCharge();
  return bytes;
}

export function invalidProjectImport(field: string): never { throw new TypeError("Invalid v6 project import " + field); }

export function importRef<T extends number>(type: T, ref: RecordRef): ProjectRecordRef<T> {
  if (ref.type !== type) invalidProjectImport("record type");
  return Object.freeze({ type, hash: ref.hash, rawBytes: ref.rawBytes });
}

export function requireImportRef(expected: RecordRef, actual: RecordRef) {
  if (!sameRecordRef(expected, actual)) invalidProjectImport("record address");
}

export function copyingImportRecords(read: RecordReader, intern: InternSideRecord, signal?: AbortSignal): RecordReader {
  return async ref => {
    signal?.throwIfAborted();
    const raw = await read(ref);
    signal?.throwIfAborted();
    requireImportRef(ref, recordRef(ref.type, raw));
    requireImportRef(ref, await intern(ref.type, raw));
    return raw;
  };
}

type CheckpointSource = Readonly<{ position: number; sourceNodeId: string; ref: ProjectRecordRef<7> }>;

export type ProjectRecordImportStepSource = Readonly<{
  position: number; sourceNodeId: string; sourceParentId: string; sourceStep: ProjectRecordRef<6>; sourceBytes: number;
  sourceCheckpoint: CheckpointSource | null; nodeId: string; parentId: string; step: ProjectRecordRef<6>; stepBytes: number;
  displayTitleBefore?: string;
  pages: readonly Readonly<{
    coords: readonly [number, number, number];
    before: ProjectRecordRef<3> | null;
    residence: ImportPageResidence | null;
  }>[];
}>;

export function importNodeIdentity(namespace: Hash, position: number) {
  return `import:${namespace}:${position}`;
}

export function importCheckpointDue(position: number, checkpointPosition: number, bytes: number) {
  return position - checkpointPosition >= CHECKPOINT_HISTORY_STEPS || bytes >= CHECKPOINT_HISTORY_BYTES;
}

function rekeyStep(step: HistoryStep, point: HistoryPoint, parentId: string, signal?: AbortSignal) {
  const ordinals = new Map(step.pages.map(({ key }, index) => [key, index]));
  const order = new Float64Array(step.blockCount);
  for (let i = 0; i < order.length; i++) {
    if (i % 4096 === 0) signal?.throwIfAborted();
    const { x, y, z } = step.positionAt(i);
    const address = pageCellAddress(x, y, z);
    const ordinal = ordinals.get(scenePageKey(address))!;
    order[i] = ordinal * SCENE_PAGE_VOLUME + address.index;
  }
  const bytes = rekeyedImportStepBytes(step, point.id, parentId);
  const checkpointBytes = measureHistoryCheckpoint(point.root, point.metadata);
  if (step.checkpointBytes !== checkpointBytes) invalidProjectImport("source checkpoint charge");
  return new HistoryStep({ metadata: point.metadata, stepId: point.id, parentId }, step.version, [...step.pages],
    order, step.metadata, bytes, step.added, step.removed, checkpointBytes);
}

function importHistoryWorkflowReader(project: OpenedV6Project, signal?: AbortSignal) {
  const cache = new Map<Hash, WorkflowStateRef>();
  return async (hash: Hash) => {
    signal?.throwIfAborted();
    const existing = cache.get(hash);
    if (existing) return existing;
    const workflow = await readWorkflowIndex(hash, project.readRecordByHash);
    if (cache.size === 2) cache.delete(cache.keys().next().value!);
    cache.set(hash, workflow);
    return workflow;
  };
}

async function* sourceCheckpoints(project: OpenedV6Project, readWorkflow: ReturnType<typeof importHistoryWorkflowReader>,
  signal?: AbortSignal): AsyncGenerator<CheckpointSource> {
  const { manifest, readRecord } = project;
  if (!manifest.checkpoints) return;
  for await (const ref of readV6SideRefs(manifest.checkpoints, readRecord, { expectedType: 7, signal })) {
    const { id, version } = await readV6HistoryCheckpoint(ref, readRecord, readWorkflow, { signal });
    yield Object.freeze({ position: version, sourceNodeId: id, ref: importRef(7, ref) });
  }
}

async function loadBase(project: OpenedV6Project, projectId: string, namespace: Hash, intern: InternSideRecord, signal?: AbortSignal) {
  const { manifest, history } = project;
  const read = copyingImportRecords(project.readRecord, intern, signal);
  const token = historyToken(projectId, { cursor: 0, latestVersion: manifest.latestVersion, revision: 0, blockRevision: 0 });
  const root = await readV6ProjectRoot(manifest.baseRoot, manifest.size, read, token, { signal });
  const rows = new Map<ScenePageKey, PageDirectoryEntry>();
  for await (const row of createPageReader(project.readRecord).readDirectory(manifest.baseRoot)) {
    signal?.throwIfAborted();
    rows.set(scenePageKey(row), row);
  }
  const point: HistoryPoint = { id: importNodeIdentity(namespace, 0), version: 0, root, metadata: history.base };
  return { point, rows };
}

function predecessorResidence(touched: ImportSharedPage | { kind: "sparse"; position: number } | undefined,
  checkpoint: Extract<ImportSharedPage, { kind: "checkpoint" | "denseIntroduction" }> | undefined): ImportSharedPage | undefined {
  if (!touched) return { kind: "base" };
  if (touched.kind === "base" || touched.kind === "denseIntroduction") return touched;
  if (checkpoint && touched.position <= checkpoint.position) return checkpoint;
}

/** Replay only the imported S1 history. The rolling page root and typed row index
 * own no flat block array, and each emitted body is awaited before advancing. */
export async function openProjectRecordImportHistory(project: OpenedV6Project, projectId: string, namespace: Hash,
  intern: InternSideRecord, signal?: AbortSignal) {
  const { point: base, rows } = await loadBase(project, projectId, namespace, intern, signal);
  const readWorkflow = importHistoryWorkflowReader(project, signal);
  const writer = createWorkflowIndexWriter(intern);
  const writeWorkflow = async (state: WorkflowStateRef) => (await writer.write(state)).hash;
  const { manifest, readRecord } = project;

  // The generator owns the ordered source checkpoint iterator, including early return.
  async function* walk() {
    let point = base;
    let root = importRef(2, manifest.baseRoot);
    let sourceParentId = manifest.baseId;
    let sourceAnchor: Extract<ImportSharedPage, { kind: "checkpoint" | "denseIntroduction" }> | undefined;
    let sourceBytesSinceCheckpoint = 0;
    const titleContext = createV6TitleContextVerifier(manifest);
    const touched = new Map<ScenePageKey, ImportSharedPage | { kind: "sparse"; position: number }>();
    const checkpoints = sourceCheckpoints(project, readWorkflow, signal);
    try {
      let checkpoint = (await checkpoints.next()).value as CheckpointSource | undefined;
      yield { kind: "base" as const, checkpoint: checkpoint?.position === 0 ? checkpoint : null };
      if (checkpoint?.position === 0) checkpoint = (await checkpoints.next()).value;
      if (!manifest.segments) return;
      for await (const sourceRef of readV6SideRefs(manifest.segments, readRecord, { expectedType: 6, signal })) {
        const step = await readV6HistoryStep(sourceRef, readRecord, readWorkflow, { signal });
        const { version: position } = step;
        const preceding = point;
        if (position !== preceding.version + 1 || step.parentId !== sourceParentId) invalidProjectImport("source step link");
        if ((position === manifest.cursor && step.id !== manifest.headEditId) ||
            (position === manifest.latestVersion && step.id !== manifest.latestEditId)) invalidProjectImport("source step anchor");
        sourceParentId = step.id;
        const priorTitle = preceding.metadata.title ?? manifest.baseTitle ?? manifest.title;
        const displayTitleBefore = step.metadata.entry?.title?.before;
        if (displayTitleBefore !== undefined && displayTitleBefore !== priorTitle) {
          if (!titleContext) invalidProjectImport("missing source title context");
          titleContext.add(position, sourceRef, priorTitle, displayTitleBefore);
        }
        const token = historyToken(projectId, { cursor: position, latestVersion: manifest.latestVersion, revision: position,
          blockRevision: preceding.root.token.blockRevision + Number(step.blockCount > 0) });
        const next = applyStepPages(preceding.root, step, true, token, signal);
        const metadata = applyStepMetadata(preceding.metadata, step.metadata, true, signal);
        point = { id: importNodeIdentity(namespace, position), version: position, root: next, metadata };
        const residence = verifyImportStepCharge(step, preceding.root, next,
          key => predecessorResidence(touched.get(key), sourceAnchor), signal);
        const local = rekeyStep(step, point, preceding.id, signal);
        const address = importRef(6, await writeV6HistoryStep(local, intern, writeWorkflow));
        const pages = await stageChangedPages(step, point, residence, touched);
        if (pages.length) root = importRef(2, await writePageDirectory([...rows.values()], intern));
        const fileCheckpoint = checkpoint?.position === position ? checkpoint : null;
        if (fileCheckpoint) checkpoint = (await checkpoints.next()).value;
        sourceBytesSinceCheckpoint += step.bytes;
        if (importCheckpointDue(position, sourceAnchor?.position ?? 0, sourceBytesSinceCheckpoint)) {
          sourceAnchor = { kind: "checkpoint", position, sourceNodeId: step.id };
          sourceBytesSinceCheckpoint = 0;
        }
        const source: ProjectRecordImportStepSource = Object.freeze({
          position, sourceNodeId: step.id, sourceParentId: step.parentId, sourceStep: importRef(6, sourceRef),
          sourceBytes: step.bytes, sourceCheckpoint: fileCheckpoint, nodeId: local.id, parentId: local.parentId, step: address, stepBytes: local.bytes, ...(displayTitleBefore !== undefined && { displayTitleBefore }), pages,
        });
        yield { kind: "step" as const, local, root, point, source };
      }
      if (checkpoint || point.version !== manifest.latestVersion) invalidProjectImport("source path end");
      titleContext?.finish();
    } finally {
      await checkpoints.return(undefined);
    }
  }

  async function stageChangedPages(step: HistoryStep, point: HistoryPoint, residence: ReadonlyMap<ScenePageKey, ImportPageResidence>,
    touched: Map<ScenePageKey, ImportSharedPage | { kind: "sparse"; position: number }>) {
    const facts: ProjectRecordImportStepSource["pages"][number][] = [];
    for (const { key, kind } of step.pages) {
      signal?.throwIfAborted();
      const coords = scenePageCoordsFromKey(key);
      const prior = rows.get(key)?.page;
      facts.push(Object.freeze({ coords: Object.freeze([coords.px, coords.py, coords.pz] as const), before: prior ? importRef(3, prior) : null, residence: residence.get(key) ?? null }));
      const page = point.root.page(key);
      const ref = page && await writePage(page.exportSnapshot(), intern);
      if (ref) {
        rows.set(key, { ...coords, page: ref });
        touched.set(key, kind === "dense" ? { kind: "denseIntroduction", position: step.version, sourceNodeId: step.id } :
          { kind: "sparse", position: step.version });
      } else {
        rows.delete(key);
        touched.delete(key);
      }
    }
    return Object.freeze(facts);
  }

  return { base, writeWorkflow, events: walk() };
}

export class LegacyProjectConversionError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "LegacyProjectConversionError";
  }
}

/** Convert the selected original after the user accepts the legacy format upgrade. */
export async function openConsentedLegacyImport(source: ByteSource, opened: OpenedLegacyV5Project,
  request: NativeProjectImportRequest, scope: StudioProjectWriteScope, signal: AbortSignal) {
  if (opened.readonlyReason !== null) throw new LegacyProjectConversionError(opened.readonlyReason);
  const consent = scope.legacyConsent;
  if (!consent || consent.used || consent.source !== source || consent.opId !== request.opId || request.expected !== null || request.target.kind !== "create") {
    throw new Error("请先确认将所选旧版工程保存为 v6。");
  }
  try {
    consent.used = true;
    const limits = "captureImport" in source ? DEFAULT_V6_FILE_LIMITS : WEB_V6_FILE_LIMITS;
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    await writeLegacyProjectConversion(opened, limits, {
      async write(part) { chunks.push(Uint8Array.from(part)); },
      async finish() {},
      async abort() { chunks.length = 0; },
    }, signal);
    scope.signal.throwIfAborted();
    const converted = webProjectSource(new File(chunks, "converted.voxelproj"), signal);
    chunks.length = 0;
    const verified = await openProjectFile(converted, limits, signal);
    if (verified.version !== 6) throw new Error("旧版工程的 v6 转换无法验证。");
    if (verified.readonlyReason !== null) {
      await verified.release();
      throw new Error(verified.readonlyReason);
    }
    return verified;
  } catch (failure) {
    signal.throwIfAborted();
    scope.signal.throwIfAborted();
    throw new LegacyProjectConversionError(failure);
  }
}

export const v5ProjectSaveWarning = "首次保存将创建 v6 工程，旧客户端无法打开 v6 文件。";

type Dimensions = ProjectHead["summary"]["size"];

export type ProjectSelectionPreview = Readonly<{
  title: string; size?: Dimensions; cursor?: number; latestVersion?: number; version?: 5 | 6; readonlyReason: string | null;
}>;

/** Inspect the exact selected source before offering any write action. */
export async function inspectSelectedProject(selection: SelectedProjectFile, scope: ProjectLiveScope): Promise<ProjectSelectionPreview> {
  scope.signal.throwIfAborted();
  const limits = selection.file ? WEB_V6_FILE_LIMITS : DEFAULT_V6_FILE_LIMITS;
  try {
    const opened = await openProjectFile(selection.source, limits, scope.signal);
    try {
      scope.signal.throwIfAborted();
      if (opened.version === 5) {
        const { title, size, snapshot } = opened.project;
        return Object.freeze({ title, size, cursor: snapshot.cursor, latestVersion: snapshot.edits.length, readonlyReason: opened.readonlyReason, version: 5 });
      }
      const { size, cursor, latestVersion } = opened.manifest;
      return Object.freeze({ title: opened.displayTitle, size, cursor, latestVersion, readonlyReason: opened.readonlyReason, version: 6 });
    } finally {
      if (opened.version === 6) await opened.release();
    }
  } catch (failure) {
    scope.signal.throwIfAborted();
    return Object.freeze({ title: selection.name, readonlyReason: failure instanceof Error ? failure.message : String(failure) });
  }
}

async function restoreUnitRun(head: ProjectHead, scope: ProjectLiveScope, siteUnit?: SiteUnitWrite) {
  const { id, summary: { origin, size }, refs: { attachments, current } } = head;
  if (!attachments || !origin || head.generation !== 1) return;
  const ops = await getProjectStorageOperations();
  const reader = await ops.openReader(head, scope);
  let row;
  try {
    const workflowRun = (await readPinnedAttachments(reader, scope.signal))?.descriptor.roles.workflowRun;
    row = await unitRun({ manifest: { mode: "full", sourceProjectId: origin.projectId, sourceRevision: origin.revision,
      currentRoot: current, size, workflowRun }, readRecord: ref => reader.readRecord(ref, scope.signal) }, scope.signal);
  } finally { await reader.release(); }
  if (!row) return;
  const value = rebindUnitRun(row, id, origin.revision, head.generation);
  const receipt = workflowLiveReceiptScope(scope, id, unitResumeId(value.run.runVersion, attachments.hash), "workflow");
  const bound = workflowLiveWriteScope(scope, receipt, head, undefined, "none", {
    sides: { checks: [{ store: "workflowRuns", id, runVersion: null }], rows: [{ store: "workflowRuns", id, value }] },
  });
  const write = await ops.prepareEdit(head, { kind: "none" }, { ...bound, facts: { ...bound.facts, siteUnit } });
  requireProjectCommit(await submitWorkflowLiveEdit(write, receipt, ops), write.input);
}

type OpenImported<T> = (id: string, signal: AbortSignal | undefined, document: SchematicDocument | undefined,
  scope: ProjectLiveScope) => Promise<T>;

export async function settleSelectedProject<T extends { head: ProjectHead }>(selection: SelectedProjectFile | { source: ByteSource & { siteId: string; siteMode: "full" | "current" } }, consentV6: boolean,
  route: ProjectLiveScope, open: OpenImported<T>, publish: (opened: T) => void,
  unit?: { grant: SiteUnitGrant; saved(head: ProjectHead): void }) {
  route.signal.throwIfAborted();
  const reservation = unit?.grant.reservation;
  const projectId = reservation?.targetId ?? crypto.randomUUID();
  const opId = reservation?.importOpId ?? crypto.randomUUID();
  const updated = reservation?.updated ?? Date.now();
  const origin = "user" as const;
  const target = Object.freeze({ kind: "create" as const });
  return withProjectDocumentTarget(projectId, opId, route, async scope => {
    const siteUnit = unit && { ...unit.grant, phase: "import" as const, verifyCurrent: scope.verifyCurrent };
    const write = sessionUserWrite(scope, { projectId, opId, origin, expected: null, refsDigest: null, activeWorkflow: null, mutation: target, siteUnit });
    const { source } = selection;
    const request = Object.freeze({ projectId, opId, updated, expected: null, target });
    const { head, document } = await createProjectBundle(source, request, { ...write, legacyConsent: consentV6 ? { source, opId } : undefined });
    unit?.saved(head);
    if ("siteMode" in source && source.siteMode === "full") await restoreUnitRun(head, scope, siteUnit && { ...siteUnit, phase: "resume" });
    const opened = await open(head.id, undefined, document, scope);
    scope.signal.throwIfAborted();
    if (!matchesSavedHead(opened.head, head)) throw new Error("导入工程的已确认版本已变更。");
    publish(opened);
  });
}

function verifyConfirmedScene({ scene: { head, history }, query }: ProjectResizeRequest) {
  let token;
  try {
    token = query.token;
  } catch {
    throw staleProjectResize();
  }
  if (head.summary.archived || !sameSceneHead(history.head, head) || token.projectId !== head.id ||
      token.confirmedGeneration !== head.generation || token.confirmedRevision !== head.revision ||
      token.draftRevision !== head.revision || token.cursor !== head.cursor || token.blockRevision !== head.blockRevision) {
    throw staleProjectResize();
  }
}

function sameWriteScope(before: ProjectResizeScope, current: ProjectResizeScope) {
  const a = before.writeMask, b = current.writeMask;
  if (!sameWorkflowValue(before.writeRange, current.writeRange)) return false;
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const key of a) if (!b.has(key)) return false;
  return true;
}

function resizeScope(request: ProjectResizeRequest): ProjectLiveScope {
  const { scene: { history, head }, authority } = request;
  if (!matchesConfirmedHistory(history, head)) throw staleProjectResize();
  return studioProjectScope(authority, { signal: authority.signal, verifyCurrent() {
    request.verifyCurrent();
    verifyConfirmedScene(request);
  } });
}

function captureResizeWriteDomain(request: ProjectResizeRequest, size: Size) {
  const { writeRange, writeMask } = request.readScope();
  const writeScope = { writeRange: structuredClone(writeRange), writeMask: writeMask && new Set(writeMask) };
  return () => {
    const current = request.readScope();
    validateProjectResizeScope(size, current);
    if (!sameWriteScope(writeScope, current)) throw staleProjectResize();
  };
}

async function checkResizeHead(ops: StudioProjectOperations, head: ProjectResizeChange["head"], scope: ProjectLiveScope) {
  const facts = await ops.readFacts(head.id, scope).catch(error => {
    scope.signal.throwIfAborted();
    if (error instanceof ProjectRecordIntegrityError) throw unreadableProjectResize(error);
    throw error;
  });
  scope.signal.throwIfAborted();
  if (!matchesSavedHead(facts.head, head)) throw staleProjectResize();
  return facts.activeWorkflow;
}

export async function writeProjectResize(ops: StudioProjectOperations, request: ProjectResizeRequest): Promise<ProjectResizeCommit> {
  const { scene: { head, history }, origin, authority } = request;
  const size = Object.freeze(readProjectSize(request.target, head.summary.size));
  const source = request.source && freezeHistoryValue(structuredClone(request.source));
  const route = resizeScope(request);
  route.signal.throwIfAborted();
  const verifyWriteDomain = captureResizeWriteDomain(request, size);
  verifyWriteDomain();
  const activeWorkflow = await checkResizeHead(ops, head, route);
  validateProjectResizeEligibility(head.summary, history.workflowState(), !!activeWorkflow && !activeWorkflow.archived);
  const previousSize = head.summary.size;
  const resize = !sameProjectSize(previousSize, size);
  const enableGrowth = origin.kind === "user" && origin.enableGrowth && !head.summary.expandable;
  const changed = resize || !!enableGrowth;
  const change = Object.freeze({ head, previousSize, size, changed, generation: head.generation + Number(changed), historyLength: head.latestVersion });
  const updated = Date.now();
  const operation: StudioProjectEdit = freezeHistoryValue(changed ?
    { kind: "update", updated, ...(enableGrowth && { summary: { expandable: true } }),
      size: resize ? { kind: "resize", before: { ...previousSize }, after: size } : { kind: "keep" } } : { kind: "none" });
  const opId = origin.kind === "agent" ? origin.key : crypto.randomUUID();
  const readShrinkProof = projectSizeFits(previousSize, size) ? undefined :
    await captureProjectResizeShrink(ops, head, size, request.query, source, route);
  route.signal.throwIfAborted();
  verifyWriteDomain();
  const granted = await authority.authorize(Object.freeze({ head, activeWorkflow, opId, operation }));
  const scope = studioProjectScope(route, granted);
  scope.signal.throwIfAborted();
  verifyWriteDomain();
  const { edit } = granted.facts;
  if (!edit?.manualTarget || !sameProjectSize(size, edit.manualTarget)) throw staleProjectResize();
  const result = prepareResizeResult(origin, change, granted.facts.agent);
  const writeScope: StudioProjectWriteScope = Object.freeze({ ...granted, ...scope, facts: Object.freeze({ ...granted.facts, result, readShrinkProof }) });
  let prepared: PreparedProjectLiveWrite;
  try {
    prepared = await ops.prepareEdit(head, operation, writeScope);
  } catch (error) {
    verifyWriteDomain();
    if (!sameProjectGuard(await checkResizeHead(ops, head, writeScope), activeWorkflow)) throw staleProjectResize();
    throw error;
  }
  try {
    if (!sameProjectGuard(await checkResizeHead(ops, head, writeScope), activeWorkflow)) throw staleProjectResize();
    verifyWriteDomain();
  } catch (error) {
    await prepared.cancel();
    throw error;
  }
  const submissionScope: StudioProjectWriteScope = { ...writeScope, verifyCurrent() {
    writeScope.signal.throwIfAborted();
    verifyWriteDomain();
  } };
  return settleProjectResize(ops, prepared, change, authority, submissionScope, result);
}

type ResizeResult = Readonly<{ operation: AgentOperationResult & { result: ProjectResizeReply } }>;

export function staleProjectResize() {
  return editError("stale_guards", "The saved project changed. Reopen the resize form or read scene_state before retrying.");
}

export class ProjectResizeUnconfirmed extends EditOperationError {
  readonly input: Commit;
  constructor(input: Commit, cause?: unknown) {
    super("result_unknown", "The resize result is unconfirmed. Reconcile the saved project or check edit_receipt with the original opId.");
    this.input = input;
    this.cause = cause;
  }
}

export function prepareResizeResult(origin: ProjectResizeRequest["origin"], change: ProjectResizeChange,
  actor: StudioProjectWriteFacts["agent"]): ResizeResult | undefined {
  if (origin.kind === "user") return;
  const operation = origin.buildOperation(change);
  const { head, generation, historyLength, previousSize, size, changed } = change;
  const expected: ProjectResizeReply = { projectId: head.id, name: head.summary.title, revision: generation, switched: false,
    history: { cursor: head.cursor, length: historyLength }, previousSize, size, changed };
  const receipt = operation.receipt;
  if (!sameWorkflowValue(operation.result, expected) || operation.digest !== actor?.requestDigest ||
      receipt.projectId !== head.id || receipt.action !== "project.resize" || receipt.status !== "committed" ||
      receipt.scope !== "durable" || receipt.replayed !== false || !receipt.opId || receipt.resultRef !== undefined ||
      (receipt.before !== undefined && receipt.before !== head.generation) ||
      (receipt.after !== undefined && receipt.after !== generation) ||
      (receipt.changed !== undefined && receipt.changed !== Number(changed))) {
    throw staleProjectResize();
  }
  return freezeHistoryValue(structuredClone({ operation }));
}

function reuse() { return editError("op_id_conflict", "This opId already names a different prepared request."); }

async function openReceiptScope(input: Commit, authority: ProjectSaveAuthority, agent: StudioProjectWriteFacts["agent"]) {
  const scope = await authority.recoveryScope?.(input);
  if (!scope || !matchStudioProjectOperation(input, scope.operation) ||
      !sameWorkflowValue(scope.agent, agent) || scope.libraryAction || scope.creation) throw new ProjectResizeUnconfirmed(input);
  scope.signal.throwIfAborted();
  return scope;
}

function checkedResizeResult(receipt: ProjectCommitReceipt, bytes: Uint8Array | undefined, expected: ResizeResult): ProjectResizeReply {
  if (!receipt.result || !(bytes instanceof Uint8Array) || bytes.byteLength > MAX_PROJECT_RESULT_BYTES ||
      !sameRecordRef(receipt.result, recordRef(10, bytes)) || compareBytes(bytes, canonicalJsonBytes(expected)) !== 0) {
    throw new Error("The saved Agent resize result does not match the authorized request.");
  }
  return (parseCanonicalJson(bytes) as ResizeResult).operation.result;
}

export async function settleProjectResize(ops: StudioProjectOperations, prepared: PreparedProjectLiveWrite, change: ProjectResizeChange,
  authority: ProjectSaveAuthority, writeScope: StudioProjectWriteScope, expected?: ResizeResult): Promise<ProjectResizeCommit> {
  const { input } = prepared;
  const receiptScope = () => openReceiptScope(input, authority, writeScope.facts.agent);
  // Without the authenticated actor scope, even an acknowledged Agent write cannot be returned to its caller.
  if (expected) {
    try {
      await receiptScope();
    } catch (error) {
      await prepared.cancel();
      throw error;
    }
  }
  const settled = await submitOrRecover(prepared, writeScope, async () =>
    replayWrite(input, await receiptScope(), ops).catch(error => { throw new ProjectResizeUnconfirmed(input, error); }));
  if (settled.status === "invalid") throw new Error(settled.message);
  if (settled.status === "conflict") throw staleProjectResize();
  if (settled.status === "opIdReused") throw reuse();
  if (settled.status === "uncommitted" || settled.status === "unknown") throw new ProjectResizeUnconfirmed(input);
  const { previousSize, size, changed } = change;
  const dimensions = { previousSize, size, changed };
  const { next } = input;
  if ("kind" in next) throw new ProjectResizeUnconfirmed(input);
  const head = changed ? next : change.head;
  try {
    if (settled.status === "superseded" || !await currentHeadMatches()) return await superseded();
    if (!("receipt" in settled)) throw new ProjectResizeUnconfirmed(input);
    const { receipt } = settled;
    if (!expected) return { status: "confirmed", head, receipt, ...dimensions };
    const scope = await receiptScope();
    let bytes;
    try {
      bytes = await ops.readReceiptResult(receipt, scope);
    } catch (error) {
      // The head may have advanced between the acknowledgement and the result read.
      return await superseded(error);
    }
    scope.signal.throwIfAborted();
    if (!await currentHeadMatches()) return await superseded();
    return { status: "confirmed", head, receipt, ...dimensions, agentResult: checkedResizeResult(receipt, bytes, expected) };
  } catch (error) {
    throw new ProjectResizeUnconfirmed(input, error);
  }

  async function currentHeadMatches() {
    const current = await ops.readHead(head.id, writeScope);
    writeScope.signal.throwIfAborted();
    return matchesSavedHead(current, head);
  }

  async function superseded(cause?: unknown): Promise<ProjectResizeCommit> {
    const scope = await receiptScope();
    const evidence = await ops.readSupersededResize(input, scope);
    scope.signal.throwIfAborted();
    if (!evidence || !matchesProjectRecordReply(input, evidence.receipt) || !expected && evidence.result !== undefined) {
      throw cause ?? new Error("No authorized receipt for the superseded resize.");
    }
    const agentResult = expected && checkedResizeResult(evidence.receipt, evidence.result, expected);
    return { status: "superseded", receipt: evidence.receipt, ...dimensions, ...(agentResult && { agentResult }) };
  }
}

type Recipe = { ref: ProjectRecordRef<10>; position?: number; max?: Position };

function checkedWorkflow(state: WorkflowStateRef, target: Size, position: number) {
  try {
    validateWorkflowSceneState({ ...state.metadata, ownership: state.ownership }, target);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return new ProjectResizeError("project_resize_workflow",
      `Workflow geometry at history position ${position} does not fit. ${reason}`, { historyPosition: position, reason });
  }
}

async function readRetainedFootprint(reader: ProjectLiveReader, target: Size, recipes: Map<string, Recipe>,
  history: Limits, parts: Limits, scope: ProjectLiveScope) {
  const { head } = reader;
  const { signal } = scope;
  let renewedAt = Date.now();
  async function read(ref: RecordRef) {
    if (Date.now() - renewedAt >= 5_000) {
      await reader.renew(signal);
      renewedAt = Date.now();
    }
    return reader.readRecord(ref, signal);
  }
  const workflow = (hash: string) => readWorkflowIndex(hash, key => reader.readRecordByHash(key, signal));
  const { branch, endpoints, baseMetadata } = await openProjectRecordHistory(reader, signal);
  const previousSize = head.summary.size;
  const base = await auditProjectRecordGeometry(branch.base.root, previousSize, read, { signal });
  if (base.bounds) includeResizePoint(history, base.bounds.max, 0);
  if (baseMetadata.parts) {
    includeResizeParts(parts, await readV6ProjectNamedParts(baseMetadata.parts, previousSize, read, { signal }), 0);
  }
  if (baseMetadata.workflow) {
    const error = checkedWorkflow(await workflow(baseMetadata.workflow.hash), target, 0);
    if (error) throw error;
  }

  // The selected root alone omits removed and redo cells. Read each indexed edge
  // on the retained branch once, holding only the adjacent nodes and one step.
  let workflowFailure: ProjectResizeError | undefined;
  for (let edge = endpoints.latest.record; edge;) {
    scope.signal.throwIfAborted();
    const { node } = edge;
    const previous: ProjectPathRecord | null = node.previous && decodeProjectPathNode(node.previous, await read(node.previous));
    const decoded = await readProjectPathStep(node.step, read, workflow, { signal });
    validateProjectPathStep(branch.base, previous, edge, decoded);
    const { step } = decoded;
    const position = node.position;
    for (let i = 0; i < step.blockCount; i++) includeResizePoint(history, step.positionAt(i), position);
    for (const { before, after } of step.metadata.parts) {
      if (before) includeResizePoint(parts, before.max, position - 1);
      if (after) includeResizePoint(parts, after.max, position);
    }
    const marker = step.metadata.entry?.marker;
    const recipe = marker && recipes.get(marker);
    if (recipe && recipe.position === undefined) recipe.position = position;
    if (step.metadata.workflow) {
      const error = checkedWorkflow(step.metadata.workflow.after, target, position);
      if (error) workflowFailure = error;
    }
    edge = previous;
  }
  if (workflowFailure) throw workflowFailure;
}

function includeSource(head: ProjectHead, primary: boolean, supplied: ProjectResizeRequest["source"], limit: Limits) {
  if (!primary && !head.summary.sourceFormat) return;
  if (!primary || !supplied || !head.refs.attachments || !sameRecordRef(supplied.attachments, head.refs.attachments)) {
    throw resizeLiveShrinkInvalid("The original blueprint dimensions are unavailable. Reopen the project before shrinking.");
  }
  const { width, height, length } = supplied.size;
  includeResizePoint(limit, { x: width - 1, y: height - 1, z: length - 1 }, 0);
}

async function readShrinkRoles(reader: ProjectLiveReader, signal: AbortSignal) {
  const { head } = reader;
  const roles = (await readPinnedAttachments(reader, signal))?.descriptor.roles;
  const recipes = new Map<string, Recipe>();
  const { size } = head.summary;
  const manifest = { mode: "current", size, inspection: roles?.inspection, recipes: roles?.recipes } as V6ProjectManifest;
  const assets = await readV6ProjectAssets(manifest, ref => reader.readRecord(ref, signal), {
    signal, visitRecipeItem: ({ marker, recipe: ref }) => recipes.set(marker, { ref }),
  });
  for await (const { marker, recipe } of assets.recipes ?? []) {
    const entry = recipes.get(marker);
    if (!entry) throw resizeLiveShrinkInvalid("The saved recipe attachment is inconsistent.");
    const max = { x: 0, y: 0, z: 0 };
    for (const { bounds, own } of recipe.parts) {
      for (const axis of ["x", "y", "z"] as const) max[axis] = Math.max(max[axis], bounds.to[axis], own?.to[axis] ?? 0);
    }
    entry.max = max;
  }
  const originals = roles?.originals && await readPinnedAssetRoles(reader, "originals", roles.originals, signal);
  let primary = false;
  for await (const original of originals?.originals ?? []) {
    if (original.primary) primary = true;
  }
  return { inspection: assets.inspection, primary, recipes };
}

async function includeRecipes(reader: ProjectLiveReader, recipes: Map<string, Recipe>, limit: Limits, signal: AbortSignal) {
  const { baseId, refs } = reader.head;
  for (const [marker, { ref, max, position }] of recipes) {
    const linked = position !== undefined || await reader.lookupBaseRecipe({
      baseId, base: refs.base, baseMetadata: refs.baseMetadata, marker, recipe: ref,
    }, signal);
    if (!linked || !max) throw resizeLiveShrinkInvalid("The saved recipe attachment is missing retained history or base provenance.");
    includeResizePoint(limit, max, position ?? 0);
  }
}

async function includeNavigation(inspection: InspectionSettings | undefined, query: SceneQueryHandle, previous: Size, target: Size, limit: Limits) {
  if (!inspection?.spawn && !inspection?.route) return;
  const { resolveAgentSpawn, agentTourPlan } = await import("../agentNavigation.ts");
  let subject = "spawn";
  try {
    if (inspection.spawn) {
      const { feet } = resolveAgentSpawn({ query, size: previous }, inspection.spawn);
      includeResizePoint(limit, inspection.spawn, 0);
      const standing = Math.ceil(feet.y + 1.8);
      if (standing > limit.size.height) {
        limit.size.height = standing;
        delete limit.positions.height;
      }
      if (projectSizeFits(limit.size, target)) {
        const next = resolveAgentSpawn({ query, size: target }, inspection.spawn).feet;
        if (next.x !== feet.x || next.y !== feet.y || next.z !== feet.z) throw new Error("The saved spawn would move.");
      }
    }
    subject = "tour";
    if (inspection.route) agentTourPlan(inspection.route, target);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ProjectResizeError("project_resize_navigation", `${reason} Clear or reset the saved ${subject} before shrinking.`, { reason });
  }
}

/** A proof is usable only for the pinned pre-resize head and this exact target. */
export async function captureProjectResizeShrink(ops: StudioProjectOperations, head: ProjectHead, target: Size,
  query: SceneQueryHandle, source: ProjectResizeRequest["source"], scope: ProjectLiveScope):
  Promise<NonNullable<StudioProjectWriteFacts["readShrinkProof"]>> {
  const bounds = resizeBounds();
  const { signal } = scope;
  try {
    const reader = await ops.openReader(head, scope);
    try {
      if (!matchesSavedHead(reader.head, head)) throw staleProjectResize();
      const { inspection, primary, recipes } = await readShrinkRoles(reader, signal);
      includeSource(head, primary, source, bounds.source);
      await readRetainedFootprint(reader, target, recipes, bounds.history, bounds.parts, scope);
      await includeRecipes(reader, recipes, bounds.recipes, signal);
      await includeNavigation(inspection, query, head.summary.size, target, bounds.spawn);
      scope.signal.throwIfAborted();
      assertResizeFootprint(target, bounds, query);
    } finally {
      await reader.release();
    }
  } catch (error) {
    scope.signal.throwIfAborted();
    if (error instanceof EditOperationError) throw error;
    const current = await ops.readHead(head.id, scope).catch(failure => {
      scope.signal.throwIfAborted();
      if (failure instanceof ProjectRecordIntegrityError) throw unreadableProjectResize(error);
      throw failure;
    });
    if (!matchesSavedHead(current, head)) throw staleProjectResize();
    throw unreadableProjectResize(error);
  }
  const proof = Object.freeze({ projectId: head.id, head: Object.freeze(projectHeadToken(head)), refsDigest: head.refsDigest, target });
  return (observed, requested, stop) => {
    stop?.throwIfAborted();
    scope.signal.throwIfAborted();
    return matchesSavedHead(observed, head) && sameProjectSize(requested, target) ? proof : null;
  };
}

export type ProjectSaveAttempt = Readonly<{
  head: ProjectHead; activeWorkflow: Commit["guard"]; opId: string; operation: StudioProjectEdit;
}>;

export type ProjectSaveAuthority = ProjectLiveScope & Readonly<{
  authorize(attempt: ProjectSaveAttempt): StudioProjectWriteScope | Promise<StudioProjectWriteScope>;
  recoveryScope?(input: Commit): StudioProjectReceiptScope | Promise<StudioProjectReceiptScope>;
}>;

export type ProjectSave = Readonly<{
  head: ProjectHead; opId: string; authority: ProjectSaveAuthority; retainSuccessor?: ProjectLiveScope;
  change?: ProjectDraftChange; summary?: ProjectEditIntent["summary"];
  /** Omit to preserve the current inspection reference. Pass null to clear it. */
  inspection?: InspectionSettings | null;
}>;

export type PreparedProjectSave = Readonly<{
  state: { submitted: boolean }; save: ProjectSave; head: ProjectHead; updated: number; inspectionHash?: string | null;
  activeWorkflow: Commit["guard"]; operations: StudioProjectOperations; live: PreparedProjectLiveWrite;
  scope: StudioProjectWriteScope;
}>;

/** The queue retains this exact attempt while a draft's outcome is unresolved. */
export type ProjectSaveProgress = { attempt?: PreparedProjectSave; superseded?: ProjectWriteSupersededError; };

export type ProjectSaved = Readonly<{ before: ProjectHead; head: ProjectHead; receipt: ProjectCommitReceipt; replayed: boolean; successor?: ProjectLiveReader; }>;

export async function prepareProjectSave(input: ProjectSave): Promise<PreparedProjectSave> {
  const save = captureSave(input);
  return prepare(save, await getProjectStorageOperations(), Date.now());
}

async function prepare(save: ProjectSave, operations: StudioProjectOperations, updated: number,
  prior?: Readonly<{ guard: Commit["guard"]; input?: Commit }>): Promise<PreparedProjectSave> {
  const { opId, authority } = save;
  const change = admitSceneSave(save);
  checkProjectLiveScope(authority);
  if (save.retainSuccessor) checkProjectLiveScope(save.retainSuccessor);
  const liveFacts = await operations.readFacts(save.head.id, authority);
  checkProjectLiveScope(authority);
  const { head: observed, activeWorkflow } = liveFacts;
  if (!matchesSavedHead(observed, save.head)) {
    if (prior || activeWorkflow !== null || !observed || !canRebaseSave(save, observed) ||
        save.inspection !== undefined && observed.refs.attachments?.hash !== save.head.refs.attachments?.hash) {
      throw projectConflict(observed);
    }
    save = Object.freeze({ ...save, head: observed });
  }
  if (prior && !sameProjectGuard(activeWorkflow, prior.guard)) throw projectConflict(observed);
  const { head } = save;
  const operation = Object.freeze(saveOperation({ ...save, change }, updated));
  const activeScope = await authority.authorize(Object.freeze({ head, activeWorkflow, opId, operation }));
  const scope = { ...activeScope, ...studioProjectScope(authority, activeScope) };
  const inspectionHash = save.inspection === undefined ? undefined : await readInspectionHash(operations, head, scope);
  let live: PreparedProjectLiveWrite | undefined;
  try {
    live = await operations.prepareEdit(head, operation, scope, save.retainSuccessor);
    checkProjectLiveScope(scope);
    checkPreparedSave(save, live.input);
    if (prior?.input && live.input.digest !== prior.input.digest) throw new Error("重试改变了原始工程操作。");
    return Object.freeze({ state: { submitted: false }, save, head, updated, inspectionHash, activeWorkflow, operations, live, scope });
  } catch (error) {
    await live?.cancel();
    throw error;
  }
}

async function readInspectionHash(operations: StudioProjectOperations, head: ProjectHead, scope: ProjectLiveScope) {
  if (!head.refs.attachments) return null;
  const reader = await operations.openReader(head, scope);
  try {
    const attachment = await readPinnedAttachments(reader, scope.signal);
    scope.signal.throwIfAborted();
    return attachment?.descriptor.roles.inspection?.hash ?? null;
  } finally {
    await reader.release();
  }
}

function checkPreparedSave({ head, opId, change }: ProjectSave, input: Commit) {
  const patch = draftPatch(change);
  const next = input.next;
  if (input.projectId !== head.id || input.opId !== opId || !sameProjectExpected(input.expected, head) ||
      "kind" in next || next.id !== head.id || next.baseId !== head.baseId || next.lineage !== head.lineage ||
      !sameSceneHead(next, patch?.to ?? head) ||
      change?.kind === "append" && next.headEditId !== change.draft.step.id ||
      change?.kind === "move" && next.summary.title !== change.moveTitle) {
    throw new Error("工程提交准备结果与待保存改动不匹配。");
  }
}

export function savedProjectHead(write: PreparedProjectSave, receipt: ProjectCommitReceipt): ProjectHead {
  const { input } = write.live;
  requireProjectCommit({ status: "committed", receipt }, input);
  if ("kind" in input.next) throw new Error("工程提交意外删除了工程。");
  return input.next;
}

async function superseded(write: PreparedProjectSave, scope: ProjectLiveScope) {
  const head = await write.operations.readHead(write.head.id, scope).catch(() => null);
  return new ProjectWriteSupersededError(head && projectHeadToken(head));
}

async function publish(write: PreparedProjectSave, result: WithSuccessor<ProjectRecordSubmission>): Promise<ProjectSaved> {
  const { authority, retainSuccessor } = write.save;
  const { successor } = result;
  try {
    const owner = retainSuccessor ?? authority;
    checkProjectLiveScope(owner);
    if (result.status === "superseded") throw await superseded(write, owner);
    const receipt = requireProjectCommit(result, write.live.input);
    const head = write.live.input.next;
    if ("kind" in head) throw new Error("工程提交意外删除了工程。");
    if (retainSuccessor) {
      if (!successor || !matchesSavedHead(successor.head, head)) throw new ProjectWriteUnconfirmedError(write.live.input);
    } else {
      if (successor) throw new ProjectWriteUnconfirmedError(write.live.input);
      await verifyDurableHead(write, head);
    }
    return { before: write.head, head, receipt, replayed: result.status === "replayed", ...(successor && { successor }) };
  } catch (error) {
    await successor?.release().catch(() => {});
    throw error;
  }
}

async function verifyDurableHead(write: PreparedProjectSave, next: ProjectHead) {
  let live;
  try {
    live = await write.operations.readHead(next.id, write.save.authority);
    checkProjectLiveScope(write.scope);
  } catch (error) {
    throw new ProjectWriteUnconfirmedError(write.live.input, error);
  }
  if (!matchesSavedHead(live, next)) throw new ProjectWriteSupersededError(live && projectHeadToken(live));
}

async function reconcile(write: PreparedProjectSave): Promise<WithSuccessor<ProjectRecordSubmission>> {
  const { input } = write.live;
  try {
    const scope = await write.save.authority.recoveryScope?.(input);
    if (!scope) return { status: "unknown" };
    return await replayWrite(input, scope, write.operations, write.save.retainSuccessor);
  } catch (error) {
    throw new ProjectWriteUnconfirmedError(input, error);
  }
}

async function submit(write: PreparedProjectSave) {
  if (write.state.submitted) return reconcile(write);
  write.state.submitted = true;
  return submitOrRecover(write.live, write.scope, () => reconcile(write), !!write.save.retainSuccessor);
}

export async function commitPreparedProjectSave(prepared: PreparedProjectSave | Promise<PreparedProjectSave>) {
  const write = await prepared;
  return publish(write, await submit(write));
}

async function rebase(write: PreparedProjectSave, conflict: Extract<ProjectRecordSubmission, { status: "conflict" }>) {
  const { operations, save, activeWorkflow, updated } = write;
  const facts = await operations.readFacts(save.head.id, save.authority);
  const winner = facts.head;
  if (!winner || !sameProjectExpected(winner, conflict.current) || !canRebaseSave(save, winner) ||
      !sameProjectGuard(activeWorkflow, facts.activeWorkflow)) throw projectConflict(winner);
  if (write.inspectionHash !== undefined && winner.refs.attachments?.hash !== save.head.refs.attachments?.hash &&
      await readInspectionHash(operations, winner, save.authority) !== write.inspectionHash) throw projectConflict(winner);
  return prepare(Object.freeze({ ...save, head: winner }), operations, updated, { guard: activeWorkflow });
}

/** Only an authoritative uncommitted outcome allows resubmission of an attempted operation. */
export async function saveProjectPatch(input: ProjectSave, progress: ProjectSaveProgress = {},
  sending?: (write: PreparedProjectSave) => void): Promise<ProjectSaved> {
  if (progress.superseded) throw progress.superseded;
  try {
    let write = progress.attempt;
    let result: WithSuccessor<ProjectRecordSubmission>;
    if (write) {
      const original = write.save;
      const retry = captureSave(input);
      if (original.opId !== retry.opId || original.head.id !== retry.head.id || original.change !== retry.change ||
          original.authority !== retry.authority || original.retainSuccessor !== retry.retainSuccessor ||
          !sameWorkflowValue(original.inspection, retry.inspection) ||
          !sameWorkflowValue(original.summary ?? {}, retry.summary ?? {})) throw new ProjectOperationReuseError();
      result = await reconcile(write);
      const uncommitted = result.status === "uncommitted" || (result.status === "unknown" && await write.live.uncommitted?.());
      if (!uncommitted) return await publish(write, result);
      write = await prepare(write.save, write.operations, write.updated, { guard: write.activeWorkflow, input: write.live.input });
    } else {
      write = await prepareProjectSave(input);
    }
    result = await sendAttempt(write);
    if (result.status === "conflict") {
      progress.attempt = undefined;
      write = await rebase(write, result);
      result = await sendAttempt(write);
    }
    if (result.status === "conflict" || result.status === "invalid") progress.attempt = undefined;
    return await publish(write, result);
  } catch (error) {
    if (error instanceof ProjectWriteSupersededError) progress.superseded = error;
    throw error;
  }

  async function sendAttempt(write: PreparedProjectSave) {
    try {
      sending?.(write);
      checkProjectLiveScope(write.scope);
    } catch (error) {
      await write.live.cancel();
      throw error;
    }
    progress.attempt = write;
    return submit(write);
  }
}

export type NewSessionProject = Readonly<{ title: string; size: Size } & (
  { kind: "blank"; expandable?: boolean } | { kind: "cabin"; id?: string }
)>;

export async function createSessionProject(next: NewSessionProject, route: ProjectLiveScope) {
  route.signal.throwIfAborted();
  const desktop = Boolean(getNativeBridge());
  const preferred = next.kind === "cabin" && !desktop ? next.id : undefined;
  const origin = "user" as const;
  const { title, size } = next;
  const summary = { title, size, updated: Date.now() };
  let entered = false;
  function create(projectId: string) {
    const opId = crypto.randomUUID();
    return withProjectDocumentTarget(projectId, opId, route, scope => {
      entered = true;
      const target = { projectId, opId, updated: summary.updated };
      const nativeCabin = desktop && next.kind === "cabin";
      const write = sessionUserWrite(scope, { projectId, opId, origin, expected: null, refsDigest: null, mutation: { kind: "create" }, activeWorkflow: null });
      const input = { projectId, opId, origin, signal: scope.signal };
      return next.kind === "blank"
        ? createProject({ ...input, kind: "blank", summary: { ...summary,
          ...(next.expandable !== undefined && { expandable: next.expandable }) } }, write)
        : createProject(nativeCabin ? desktopCabinInput(target, scope.signal)
          : { ...input, kind: "scene", summary, history: new SceneHistory(cabin()) }, write);
    });
  }
  try { return await create(preferred ?? crypto.randomUUID()); }
  catch (error) {
    if (!preferred || entered) throw error;
    // A reserved starter ID, including a tombstone, must never be reused. No writer has run yet.
    route.signal.throwIfAborted();
    return create(crypto.randomUUID());
  }
}

export async function copySessionProject<M>(writer: ProjectEditQueue<M>, pins: ProjectSessionPins,
  route: ProjectLiveScope) {
  route.signal.throwIfAborted();
  const head = writer.head;
  const projectId = crypto.randomUUID();
  const opId = crypto.randomUUID();
  const origin = "user" as const;
  return withProjectDocumentTarget(projectId, opId, route, async scope => {
    if (writer.pending) {
      const capture = writer.captureDrafts();
      const verifyDrafts = () => writer.verifyDrafts(capture);
      const source = await pins.reader(head, scope);
      await source.renew(scope.signal);
      verifyDrafts();
      const pending = Object.freeze(capture.map(sessionDraftStep));
      const write = sessionUserWrite(scope, { projectId, opId, origin, expected: null, refsDigest: null, mutation: { kind: "create" }, activeWorkflow: null });
      return copyProject({ source, projectId, opId, pending, updated: Date.now(), nameAsCopy: true }, { ...write, verifyDrafts });
    }
    const ops = await getProjectStorageOperations();
    const { head: current, activeWorkflow } = await ops.readFacts(head.id, scope);
    scope.signal.throwIfAborted();
    if (!matchesSavedHead(current, head)) throw projectConflict(current);
    return copyConfirmedProject(head, sessionUserWrite(scope, { projectId: head.id, opId, origin, expected: projectHeadToken(head), refsDigest: head.refsDigest, mutation: { kind: "copy", id: projectId, at: "current" }, activeWorkflow }));
  });
}

/** Legacy DTO consumers may use the bounded v6 memory adapter on Web. */
export function portableProjectSource(project: PortableProject, scope: ProjectLiveScope): ByteSource {
  scope.signal.throwIfAborted();
  if (getNativeBridge()) throw new Error("桌面端导入需要对话框选定的工程文件。");
  return webProjectSource(new File([Uint8Array.from(encodeProjectFile(project))], "project.voxelproj"), scope.signal);
}

export type ProjectStorageDraftCopyScope = StudioProjectDraftCopyScope & ProjectStorageWriteScope;

/** Preserve the selected point, redo and attachment roles by sharing verified immutable records. */
export async function copyConfirmedProject(head: ProjectHead, scope: ProjectStorageWriteScope): Promise<ProjectHead> {
  const ops = await getProjectStorageOperations();
  const current = requireGeneration(await ops.readHead(head.id, scope), head.generation);
  requireStorageWriteHead(current, scope);
  if (!sameWorkflowValue(head, current)) throw new ProjectConflictError(projectHeadToken(current));
  const { mutation } = scope.facts;
  if (mutation.kind !== "copy" || mutation.at !== "current" || scope.facts.origin !== "user") {
    throw new TypeError("Project copy requires the authorized source and reserved target.");
  }
  const prepared = await ops.prepareEdit(current, { ...mutation, updated: Date.now() }, scope);
  const receipt = await submitStorageWrite(ops, prepared, scope);
  const signed = prepared.input.mutation;
  if (signed.kind !== "copy" || receipt.createdProjectId !== mutation.id) throw new ProjectConflictError(null);
  const expected = deriveProjectRecordHeads({ before: head, projectId: head.id, mutation: signed,
    facts: { kind: "copy", latest: null } }).secondary;
  const copied = await ops.readHead(mutation.id, scope);
  if (!copied || !sameWorkflowValue(copied, expected)) throw new ProjectConflictError(copied && projectHeadToken(copied));
  return copied;
}

function createdHead({ next, mutation }: Commit): ProjectHead {
  if (mutation.kind !== "create" || "kind" in next) throw new TypeError("Expected an independent project creation.");
  return next;
}

/** Publish an independent copy of the exact unsaved FIFO branch from its retained source. */
export async function copyProject(input: ProjectStorageDraftCopy, scope: ProjectStorageDraftCopyScope): Promise<ProjectHead> {
  const ops = await getProjectStorageOperations();
  const prepared = await ops.prepareDraftCopy(input, scope);
  await submitStorageWrite(ops, prepared, scope);
  return createdHead(prepared.input);
}

export async function createProject(input: ProjectRecordCreateInput, scope: ProjectStorageWriteScope): Promise<ProjectHead> {
  const ops = await getProjectStorageOperations();
  const prepared = await ops.prepareCreate(input, scope);
  await submitStorageWrite(ops, prepared, scope);
  return createdHead(prepared.input);
}

type IndependentImport = Extract<NativeProjectImportRequest, { expected: null }>;

export async function createProjectBundle(source: ByteSource | NativeProjectSource | PortableProject, request: IndependentImport,
  scope: ProjectStorageWriteScope) {
  const ops = await getProjectStorageOperations();
  const selected = "read" in source ? source : portableProjectSource(source, scope);
  const prepared = await ops.prepareImport(selected, request, scope);
  await submitStorageWrite(ops, prepared, scope);
  return { head: createdHead(prepared.input), document: prepared.document };
}
