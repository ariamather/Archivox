import {
  type ProjectLiveRecipeLookups, type ProjectRecordBaseRecipeBackend, type ProjectRecordReader,
  bindProjectRecordBaseRecipeLookup, type CurrentProjectRecipe, readPinnedCurrentRecipe, isProjectProgramMarker,
  invalidLiveRecipe, assertRecipePosition, type ProjectHead, type Commit, sameProjectExpected, sameProjectGuard,
  projectHeadToken, openProjectRecordHistory, moveProjectPath, type ProjectRecordLinkPin,
  type ProjectRecordBaseRecipeKey, equalRef, type ProjectLiveRecipeTarget, type ProjectLiveRecipeLink,
  decodeProjectAttachments, isProjectProgramEntryMarker, checkedRecipeRef, type ProjectCommitReceipt,
  assertProjectHead, encodeProjectCommitReceipt, type ProjectRecordRef, checkLiveRecipeLink,
  matchesProjectExpected, type CompactWorkflowSide,
} from "./records.ts";
import type {
  ProjectRecordTransitionLookups, ProjectRecordPreparationSession, ProjectRecordEditSession,
  ProjectRecordLibraryAction,
} from "./commit.ts";
import type { WorkflowRecordLookup } from "../../../../packages/project-file/src/v6Workflow.ts";
import {
  type ProjectLiveScope, checkProjectLiveScope, studioProjectScope, type StudioProjectWriteScope,
  type StudioProjectReceiptScope, projectDocumentScope, projectDocumentDatabase,
} from "./scope.ts";
import {
  type Hash, sameRecordRef, checkRecordRawLength, hashToBytes, type RecordRef, createV6Sha256, sha256Hex,
} from "../../../../packages/project-file/src/v6Records.ts";
import {
  type WorkflowStateRef, freezeHistoryValue, exportWorkflowState,
} from "../../../../packages/core/src/historySteps.ts";
import { sameProjectSize } from "../projectSize.ts";
import { sameProjectScene, matchesSavedHead, projectConflict, ProjectConflictError } from "../projectWriteSet.ts";
import { sameWorkflowValue, containsPoint } from "../../../../packages/core/src/workflowGeometry.ts";
import { coordinateKey, sameBlock, type BlockValue, AIR } from "../../../../packages/core/src/sceneValues.ts";
import { type NativeBridge, getNativeBridge, fromBase64, toBase64 } from "../nativeBridge.ts";
import { desktopRecords } from "./desktopAdapter.ts";
import type { ProjectSaveAuthority, ProjectSaveAttempt, ProjectStorageDraftStep } from "./edits.ts";
import { validateProjectResizeEligibility, validateProjectResizeScope } from "../projectResize.ts";
import { studioEditMutation } from "./prepareEdit.ts";
import type { Position, SceneBlock } from "../../../../packages/core/src/index.ts";
import { type TemplateEdit, editTemplateBlock } from "../../../../packages/mod-resources/src/block-templates.ts";
import type { PortableRecipe } from "../../../../packages/project-file/src/index.ts";
import { matchesConfirmedProjectHead } from "../project/confirmedHead.ts";
import type { ProjectQueueDraft } from "../projectEditQueue.ts";
import type { ProjectResizeRequest } from "../projectResizeStorage.ts";
import type { ProjectStorageWriteScope } from "./writeRecovery.ts";
import {
  readProjectSource, readPinnedAttachments, readProjectInspection, readProjectAssetProgramState,
} from "./assets.ts";
import { readBlueprint, documentMetadataOnly } from "../projectFiles.ts";
import {
  type ProjectRecordsIdb, checkedRecord, readProgramPrefix, readRecipeRoleIndex, readRecipeIndexValue,
  readIdentity, liveHead, indexedProjectWorkflowGuard, type SavedReceipt, visibleReceipt,
  guidanceConflict, type GuidanceDraftRow, readGuidanceRow, guidanceStores,
  checkedSkill, type EmbeddedSkills, type GuidanceState, missingSkill, readLiveSkill, checkedDraft,
  guidancePins, readGuidanceDirectory, checkBuiltinPin, pinnedUserHashes, retainLiveSkills, writeGuidanceDraft,
  checkPinQuota, writeGuidanceHead,
} from "./idb.ts";
import {
  type StoreName, type RecordWork, type StoredPin, recordTx, projectRecordStores, type StoredMember,
  baseRecipeIndexKey, type StoredRecord, readTrieMember, type StoredHead,
} from "./idbPrimitives.ts";
import { isV6HistoryId } from "../../../../packages/project-file/src/v6Manifest.ts";
import type { StoredAgentReceipt } from "./agentWrites.ts";
import type { StoredWorkflowRun, StoredWorkflowReceipt } from "../workflowRunState.ts";
import { type StoredWorkflowView, isWorkflowPng, workflowViewKeys, storableWorkflowImage } from "../workflowSavedViews.ts";
import type { ProjectLiveIdb, ProjectLiveOpen } from "./operations.ts";
import { ensureProjectLiveIdbMigration, type RetainedGuidanceBlob, readRetainedGuidanceIdb } from "./migration.ts";
import {
  type GuidanceSkill, validateGuidanceLibrary, type GuidanceNodeDraft, validateGuidance, assembleGuidance,
} from "../../../../packages/core/src/skills/guidance.ts";
import { isBuiltinSkillId } from "../../../../packages/core/src/skills/builtins.ts";
import type { WorkflowInstanceId } from "../../../../packages/core/src/workflowGraph.ts";
import { assertCandidateMarkers } from "./workflowCandidatePayloads.ts";
import { isWorkflowRunStore, decodePersistenceRow, decodeCandidateTransfer, isCandidateTransfer } from "../projectPersistenceRows.ts";
import {
  captureWorkflowSide, decodeWorkflowSide, workflowSideReadStores, type CompactWorkflowSnapshot,
} from "./workflowSideRead.ts";
import { getProjectStorageOperations } from "./binding.ts";

export type ProjectLivePinLookups = ProjectLiveRecipeLookups & Readonly<{
  lookupBaseRecipe: ProjectRecordBaseRecipeBackend; hasNodeId: NonNullable<ProjectRecordTransitionLookups["hasNodeId"]>;
}>;

type PinnedNodeLookup = (...args: Parameters<ProjectLivePinLookups["hasNodeId"]>) => Promise<boolean>;

export type ProjectLiveReader = ProjectRecordReader & Readonly<{
  committedOpId?: string; lookupBaseRecipe: ReturnType<typeof bindProjectRecordBaseRecipeLookup>; hasNodeId: PinnedNodeLookup;
  readCurrentRecipe(cursor: number, signal?: AbortSignal): Promise<CurrentProjectRecipe | null>;
  lookupRetainedMarker(marker: string, through: number, signal?: AbortSignal): Promise<number | null>;
}>;

export type ProjectLivePreparationSession = ProjectRecordPreparationSession & Readonly<{
  priorPinId: string | null;
  prior: Readonly<{ lookupPriorWorkflow: WorkflowRecordLookup; hasNodeId: PinnedNodeLookup; }> | null;
}>;

export function bindProjectLiveReader(reader: ProjectRecordReader, lookups: ProjectLivePinLookups,
  scope: ProjectLiveScope): ProjectLiveReader {
  let closed = false;
  const release = () => {
    closed = true;
    scope.signal.removeEventListener("abort", abort);
    return reader.release();
  };
  const abort = () => { void release().catch(() => {}); };
  scope.signal.addEventListener("abort", abort, { once: true });
  const check = (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (closed) throw new Error("Project reader is closed.");
    checkProjectLiveScope(scope);
  };
  const run = async <T>(signal: AbortSignal | undefined, read: (stop: AbortSignal) => T | Promise<T>) => {
    const stop = signal ? AbortSignal.any([scope.signal, signal]) : scope.signal;
    check(stop);
    const result = await read(stop);
    check(stop);
    return result;
  };
  const lookupBaseRecipe = bindProjectRecordBaseRecipeLookup(reader, lookups.lookupBaseRecipe);
  return Object.freeze({
    head: reader.head, pinId: reader.pinId, release, renew: signal => run(signal, reader.renew),
    readRecord: (ref, signal) => run(signal, stop => reader.readRecord(ref, stop)),
    readRecordByHash: (hash, signal) => run(signal, stop => reader.readRecordByHash(hash, stop)),
    lookupBaseRecipe: (key, signal) => run(signal, stop => lookupBaseRecipe(key, stop)),
    hasNodeId: (head, id, signal) => run(signal, stop => lookups.hasNodeId(head, id, stop)),
    readCurrentRecipe: (cursor, signal) => run(signal, stop => readPinnedCurrentRecipe(reader, lookups, cursor, stop)),
    lookupRetainedMarker: (marker, through, signal) => run(signal, async stop => {
      if (!isProjectProgramMarker(marker)) invalidLiveRecipe("retained marker");
      assertRecipePosition(through, reader.head.latestVersion);
      const position = await lookups.lookupRetainedMarker(reader.head, marker, through, stop);
      if (position !== null) assertRecipePosition(position, through, 1);
      return position;
    }),
  } satisfies ProjectLiveReader);
}

export async function planWithProjectLivePin<T>(session: ProjectRecordPreparationSession, pin: string | null,
  lookups: (pin: string) => ProjectLivePinLookups,
  readWorkflow: (hash: Hash, pin: string, signal: AbortSignal) => ReturnType<WorkflowRecordLookup>,
  scope: ProjectLiveScope, plan: (session: ProjectLivePreparationSession) => Promise<T>): Promise<T> {
  const prior = pin === null ? null : {
    lookupPriorWorkflow: (hash: Hash) => readWorkflow(hash, pin, scope.signal),
    hasNodeId: async (head: ProjectHead, id: string, signal?: AbortSignal) => lookups(pin).hasNodeId(head, id, signal),
  };
  return plan({ ...session, priorPinId: pin, prior });
}

type Selection = Pick<ProjectRecordEditSession, "selection" | "selectionMask">;

export type Domain = Pick<ProjectRecordEditSession, "writeRange" | "writeMask"> & { contextRevision?: number };

type EditorHead = Readonly<{ head: ProjectHead; workflow: WorkflowStateRef }>;

type EditorPolicyOptions = Readonly<{
  id: string; writer: ProjectLiveScope;
  read(): EditorHead | undefined;
  readImportedShell(head: ProjectHead, guard: Commit["guard"], scope: ProjectLiveScope): Promise<boolean>;
}>;

type EditorGate = Readonly<{ scope: ProjectLiveScope; session: ProjectRecordEditSession; workflow: WorkflowStateRef; importedShellMarker?: string; shellObserved: boolean }>;

const expired = () => new Error("工程、选区或写入权限已改变，请重新操作。");

const outside = () => new Error("改动超出了已授权的选区或写入范围。请先扩选或调整工程尺寸。");

const protectedCell = () => new Error("工程中的方块受到保护，或其实体与已授权的改动不匹配。");

function exactHead(a: ProjectHead, b: ProjectHead) {
  return a.id === b.id && a.refsDigest === b.refsDigest && sameProjectExpected(a, b);
}

function samePredecessorScene(local: ProjectHead, observed: ProjectHead) {
  return !local.summary.archived && sameProjectSize(local.summary.size, observed.summary.size) && sameProjectScene(local, observed);
}

function sameRange(a: Selection["selection"], b: Selection["selection"]) { return a === b || sameWorkflowValue(a, b); }

function active(guard: Commit["guard"]) { return guard !== null && guard.archived !== true; }

function importedLayout({ metadata }: WorkflowStateRef) { return !metadata.shellLock ? metadata.interiorPlan : undefined; }

function protectedWorkflow({ metadata, ownership }: WorkflowStateRef) {
  return Boolean(metadata.shellLock || metadata.scopeLock || metadata.importedShellMarker ||
    metadata.interior?.permits.length || ownership.length);
}

function inRange(range: Selection["selection"], mask: Selection["selectionMask"], at: Parameters<typeof coordinateKey>[0]) {
  return (!range || containsPoint(range, at)) && (!mask || mask.has(coordinateKey(at)));
}

function verifyDraft(gesture: EditorGesture | undefined, { session, workflow, shellObserved, importedShellMarker }: EditorGate,
  draft: Extract<ProjectSessionPolicyInput, { draft: unknown }>["draft"]) {
  if (draft.change?.kind !== "append") return;
  const { step } = draft.change.draft;
  if (step.metadata.workflow) throw expired();
  if (step.blockCount === 0) return;
  if (!gesture || !shellObserved || importedShellMarker || protectedWorkflow(workflow)) throw protectedCell();
  let entities = 0;
  for (const { before, after } of step.blocks()) {
    const position = after ?? before;
    if (!position) throw expired();
    if (!inRange(gesture.footprint, gesture.mask, position) || !inRange(session.selection, session.selectionMask, position) ||
        !inRange(session.writeRange, session.writeMask, position)) throw outside();
    if (before?.entity === undefined && after?.entity === undefined) continue;
    const expected = gesture.entityAt(coordinateKey(position));
    if (!expected || !sameBlock(expected.before ?? undefined, before) || !sameBlock(expected.after ?? undefined, after)) throw protectedCell();
    entities++;
  }
  if (entities !== gesture.entityCount) throw protectedCell();
}

/** One registration per selected writer. The viewport cursor does not identify a brush gesture. */
export class EditorLivePolicy implements ProjectSessionPolicy {
  #selection: Selection = { selection: null };
  #domain: Domain = { writeRange: null };
  #selectionSource = this.#selection;
  #domainSource = this.#domain;
  #workflow?: WorkflowStateRef;
  #shell?: Readonly<{ workflow: WorkflowStateRef; guard: Commit["guard"]; marker?: string }>;
  #selectionRevision = 0;
  #writeDomainRevision = 0;
  #protectionRevision = 0;
  #contextRevision?: number;
  #lifetime = new AbortController();
  #gate?: EditorGate;
  #gesture?: EditorGesture;
  #native?: { bridge: NativeBridge; scopeId: string; projectId: string; contextRevision: number };
  #observing?: { gate: EditorGate; head: ProjectHead; promise: Promise<void> };
  #nativeTail = Promise.resolve();
  #closed = false;
  readonly options: EditorPolicyOptions;

  constructor(options: EditorPolicyOptions) { this.options = options; }

  publishSelection(value: Selection) {
    if (sameRange(this.#selection.selection, value.selection) && this.#selectionSource.selectionMask === value.selectionMask) return;
    this.#selectionSource = value;
    this.#selection = { selection: freezeHistoryValue(structuredClone(value.selection)),
      selectionMask: value.selectionMask && new Set(value.selectionMask) };
    this.#selectionRevision++;
    this.#retireGate();
  }

  publishDomain(value: Domain) {
    if (value.contextRevision !== undefined && value.contextRevision !== this.#contextRevision) {
      this.#contextRevision = value.contextRevision;
      this.#observing = undefined;
      this.#retireNative();
    }
    if (sameRange(this.#domain.writeRange, value.writeRange) && this.#domainSource.writeMask === value.writeMask) return;
    this.#domainSource = value;
    this.#domain = { writeRange: freezeHistoryValue(structuredClone(value.writeRange)), writeMask: value.writeMask && new Set(value.writeMask) };
    this.#writeDomainRevision++;
    this.#retireGate();
  }

  withGesture<T>(gesture: EditorGesture, apply: () => T): T {
    const prior = this.#gesture;
    this.#gesture = gesture;
    try { return apply(); }
    finally { this.#gesture = prior; }
  }

  #retireGate() {
    this.#lifetime.abort(expired());
    this.#lifetime = new AbortController();
    this.#gate = undefined;
  }

  #retireNative() {
    const native = this.#native;
    this.#native = undefined;
    if (native) void desktopRecords(native.bridge, { op: "agentEditor", scopeId: native.scopeId }).catch(() => {});
  }

  close() {
    this.#closed = true;
    this.#retireGate();
    this.#retireNative();
  }

  #read() {
    if (this.#closed) throw expired();
    checkProjectLiveScope(this.options.writer);
    const value = this.options.read();
    if (!value) throw expired();
    if (this.#workflow !== value.workflow) {
      this.#workflow = value.workflow;
      this.#protectionRevision++;
      this.#retireGate();
    }
    return value;
  }

  #currentGate(workflow: WorkflowStateRef) {
    if (this.#gate) return this.#gate;
    const { signal } = this.#lifetime;
    const scope = studioProjectScope(this.options.writer, { signal, verifyCurrent: () => {
      if (this.#read().workflow !== workflow) throw expired();
      signal.throwIfAborted();
    } });
    const session = Object.freeze({ id: this.options.id, selectionRevision: this.#selectionRevision, writeDomainRevision: this.#writeDomainRevision, protectionRevision: this.#protectionRevision, selectionRequired: false, ...this.#selection, ...this.#domain });
    const shell = this.#shell?.workflow === workflow ? this.#shell : undefined;
    return this.#gate = Object.freeze({ workflow, scope, session, importedShellMarker: shell?.marker ?? workflow.metadata.importedShellMarker,
      shellObserved: !importedLayout(workflow) || Boolean(shell) });
  }

  #installNative(head: ProjectHead, scope: ProjectLiveScope) {
    const bridge = getNativeBridge(), contextRevision = this.#contextRevision;
    if (!bridge || contextRevision === undefined) return;
    const verify = () => {
      checkProjectLiveScope(scope);
      if (getNativeBridge() !== bridge || contextRevision !== this.#contextRevision) throw expired();
    };
    const install = this.#nativeTail.then(async () => {
      verify();
      const current = this.#native;
      if (current?.bridge === bridge && current.projectId === head.id && current.contextRevision === contextRevision) return;
      this.#retireNative();
      const registration = { bridge, projectId: head.id, scopeId: crypto.randomUUID(), contextRevision };
      const { projectId, scopeId } = registration;
      try {
        const reply = await desktopRecords(bridge, { op: "agentEditor", projectId, scopeId, contextRevision });
        verify();
        if (reply !== null) throw new Error("Invalid native Agent editor acknowledgement.");
        this.#native = registration;
      } catch (error) {
        await desktopRecords(bridge, { op: "agentEditor", scopeId }).catch(() => {});
        throw error;
      }
    });
    this.#nativeTail = install.catch(() => {});
    return install;
  }

  /** Record the observed predecessor before a first edit can encounter a competitor. */
  async observe(readFacts: (id: string, scope: ProjectLiveScope) => Promise<{ head: ProjectHead | null; activeWorkflow: Commit["guard"] }>) {
    const { head, workflow } = this.#read();
    const plan = importedLayout(workflow);
    if (head.summary.archived || !plan && !getNativeBridge()) return;
    const gate = this.#currentGate(workflow);
    if (this.#observing?.gate === gate && exactHead(this.#observing.head, head)) return this.#observing.promise;
    const promise = this.#observeHead(head, workflow, gate, plan, readFacts);
    const observation = this.#observing = { gate, head, promise };
    try { await promise; }
    finally { if (this.#observing === observation) this.#observing = undefined; }
  }

  confirmAgentEditor(head: ProjectHead, contextRevision: number) {
    if (this.#contextRevision !== contextRevision || !exactHead(this.#read().head, head)) throw expired();
    if (!getNativeBridge()) return;
    const current = this.#native;
    if (!current || current.bridge !== getNativeBridge() || current.projectId !== head.id || current.contextRevision !== contextRevision) throw expired();
    return current.scopeId;
  }

  async #observeHead(head: ProjectHead, workflow: WorkflowStateRef, gate: EditorGate, plan: ReturnType<typeof importedLayout>,
    readFacts: (id: string, scope: ProjectLiveScope) => Promise<{ head: ProjectHead | null; activeWorkflow: Commit["guard"] }>) {
    const scope = studioProjectScope(gate.scope, { signal: gate.scope.signal, verifyCurrent: () => {
      if (!exactHead(this.#read().head, head)) throw expired();
    } });
    if (!plan) return this.#installNative(head, scope);
    const observed = await readFacts(head.id, scope);
    scope.signal.throwIfAborted();
    if (!observed.head || !exactHead(observed.head, head)) return;
    if (this.#shell?.workflow !== workflow || !sameProjectGuard(this.#shell.guard, observed.activeWorkflow)) {
      const imported = observed.activeWorkflow && await this.options.readImportedShell(head, observed.activeWorkflow, scope);
      scope.signal.throwIfAborted();
      this.#shell = { workflow, guard: observed.activeWorkflow, marker: imported ? plan.baseMarker : undefined };
      this.#protectionRevision++;
      this.#retireGate();
    }
    const installed = this.#currentGate(workflow);
    const checked = studioProjectScope(installed.scope, { signal: installed.scope.signal, verifyCurrent: () => {
      if (!exactHead(this.#read().head, head)) throw expired();
    } });
    await this.#installNative(head, checked);
  }

  capture(input: ProjectSessionPolicyInput): ProjectSaveAuthority {
    const { head, workflow } = this.#read();
    if (!exactHead(input.head, head) || head.summary.archived || "origin" in input && input.origin.kind !== "user") throw expired();
    if ("target" in input) input = { ...input, target: Object.freeze({ ...input.target }) };
    const gate = this.#currentGate(workflow);
    const scope = studioProjectScope(input.scope, gate.scope);
    const gesture = this.#gesture;
    if ("draft" in input) verifyDraft(gesture, gate, input.draft);
    return {
      ...scope,
      authorize: attempt => this.#authorize(input, attempt, gate, scope, gesture),
      recoveryScope: ({ projectId, opId }) => ({ ...input.scope, operation: { projectId, opId, origin: "user" } }),
    };
  }

  async #authorize(input: ProjectSessionPolicyInput, attempt: ProjectSaveAttempt, gate: EditorGate, captured: ProjectLiveScope,
    gesture: EditorGesture | undefined): Promise<StudioProjectWriteScope> {
    const { head, opId, activeWorkflow, operation } = attempt;
    const scope = studioProjectScope(captured, { signal: captured.signal, verifyCurrent: () => {
      if (!samePredecessorScene(this.#read().head, head)) throw expired();
    } });
    checkProjectLiveScope(scope);
    const { session, workflow } = gate;
    const manualTarget = "target" in input ? input.target : null;
    if (importedLayout(workflow) && (!gate.shellObserved || !this.#shell || !sameProjectGuard(this.#shell.guard, activeWorkflow))) throw expired();
    if (manualTarget) {
      validateProjectResizeEligibility(head.summary,
        { ...exportWorkflowState(workflow), importedShellMarker: gate.importedShellMarker }, active(activeWorkflow));
      validateProjectResizeScope(manualTarget, session);
    }
    const ordinary = head.summary.workflowMode !== "strict_replication" && !active(activeWorkflow) &&
      !gate.importedShellMarker && !protectedWorkflow(workflow);
    if (operation.kind === "append" && operation.draft.step.blockCount && !ordinary) throw protectedCell();
    const expected = projectHeadToken(head), mutation = studioEditMutation(operation);
    const needsEditor = operation.kind === "append" || manualTarget !== null;
    const edit: NonNullable<StudioProjectWriteScope["facts"]["edit"]> = {
      session, manualTarget, workflow: null,
      authorizeCell: ({ position, after }, before, prior) => {
        if (!ordinary || !gesture || !inRange(gesture.footprint, gesture.mask, position) ||
            prior.importedShellMarker) return "deny";
        if (before?.entity === undefined && after?.entity === undefined) return "allow";
        const match = gesture?.entityAt(coordinateKey(position));
        return match && sameBlock(match.before ?? undefined, before) && sameBlock(match.after ?? undefined, after) ? "allowEntity" : "deny";
      },
    };
    return Object.freeze({ ...scope, facts: Object.freeze({
      projectId: head.id, opId, origin: "user", expected, refsDigest: head.refsDigest, mutation, activeWorkflow,
      ...(needsEditor && { edit: Object.freeze(edit) }),
    }) });
  }

}

export type EditorBox = NonNullable<ProjectRecordEditSession["selection"]>;

type EvidenceBlock = Readonly<{ state: string; entity?: readonly number[] }>;

type EntityTransition = Readonly<{ position: Readonly<Position>; before: EvidenceBlock | null; after: EvidenceBlock | null; }>;

export type EditorGesture = Readonly<{
  footprint: EditorBox; mask?: ReadonlySet<string>;
  entityAt(key: string): EntityTransition | undefined;
  entityCount: number;
}>;

export function cellBox({ x, y, z }: Readonly<Position>): EditorBox {
  const position = { x, y, z };
  return { min: position, max: position };
}

function evidenceBlock(block?: BlockValue): EvidenceBlock | null {
  if (!block || block.state === AIR) return null;
  const { state, entity } = block;
  return Object.freeze({ state, ...(entity !== undefined && { entity: Object.freeze(Array.from(entity)) }) });
}

/** Read exact before/after values from the UI command before staging a patch. */
export function captureEditorGesture(footprint: EditorBox, blocks: readonly SceneBlock[],
  readBefore: (position: Position) => SceneBlock | undefined, mask?: ReadonlySet<string>): EditorGesture {
  const cells = new Map<string, EntityTransition>();
  for (const block of blocks) {
    const { x, y, z } = block;
    const position = Object.freeze({ x, y, z });
    const prior = readBefore(position);
    if (prior?.entity === undefined && block.entity === undefined) continue;
    const before = evidenceBlock(prior), after = evidenceBlock(block);
    if (!sameBlock(before ?? undefined, after ?? undefined)) {
      cells.set(coordinateKey(position), Object.freeze({ position, before, after }));
    }
  }
  return Object.freeze({ footprint: freezeHistoryValue(structuredClone(footprint)), mask: mask && new Set(mask), entityAt: cells.get.bind(cells), entityCount: cells.size });
}

export async function verifyTemplateGesture(expected: SceneBlock, proposed: SceneBlock, edit: TemplateEdit, dataVersion?: number) {
  const actual = await editTemplateBlock(expected, edit, dataVersion);
  if (coordinateKey(actual) !== coordinateKey(proposed) || !sameBlock(actual, proposed)) throw new Error("方块模板结果与已选择的操作不匹配。");
  return actual;
}

type CurrentRecipe = Readonly<{ marker: string; position: number; recipe: PortableRecipe["recipe"] }>;

type ConfirmedLiveSelectionSelection = Readonly<{
  source: ProjectHead; cursor: number; editId: string | null; path: string | null; root: string;
  currentRecipe: CurrentRecipe | null;
}>;

export type ConfirmedLiveSelection = ConfirmedLiveSelectionSelection;

function invalid(): never { throw new RangeError("工程配方与已确认的历史位置不匹配。"); }

async function selectedEndpoint(reader: ProjectLiveReader, cursor: number, signal?: AbortSignal) {
  const { head } = reader;
  if (cursor === head.cursor) return { editId: head.headEditId, path: head.refs.cursorNode?.hash ?? null, root: head.root };
  const history = await openProjectRecordHistory(reader, signal);
  const { to } = await history.path(moveProjectPath(history.branch, cursor));
  return { editId: to.token.editId, path: to.token.path?.hash ?? null, root: to.root.hash };
}

/** Retain the verified recipe and the exact endpoint, including for a move prepared before commit. */
export async function readConfirmedLiveSelection(reader: ProjectLiveReader, cursor = reader.head.cursor, signal?: AbortSignal) {
  const { head } = reader;
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > head.latestVersion) invalid();
  signal?.throwIfAborted();
  const [endpoint, recipe] = await Promise.all([selectedEndpoint(reader, cursor, signal), reader.readCurrentRecipe(cursor, signal)]);
  if (recipe && (!recipe.marker.startsWith("program-") || !Number.isSafeInteger(recipe.position) ||
      recipe.position < 0 || recipe.position > cursor)) invalid();
  await reader.renew(signal);
  signal?.throwIfAborted();
  return { source: head, cursor, ...endpoint, currentRecipe: recipe && freezeHistoryValue(structuredClone(recipe)) };
}

export function confirmedRecipeRegions(proof: ConfirmedLiveSelection, head: ProjectHead, predecessor?: ProjectHead) {
  const selected = proof;
  if (!selected || selected.cursor !== head.cursor || selected.root !== head.root || selected.editId !== head.headEditId ||
      selected.path !== (head.refs.cursorNode?.hash ?? null)) invalid();
  if (!matchesConfirmedProjectHead(selected.source, head) && !matchesMoveSelection(selected.source, head, predecessor)) invalid();
  return selected.currentRecipe?.recipe.parts ?? [];
}

function matchesMoveSelection(source: ProjectHead, head: ProjectHead, predecessor: ProjectHead | undefined) {
  return predecessor !== undefined && matchesConfirmedProjectHead(source, predecessor) && head.generation === source.generation + 1 &&
    head.id === source.id && head.lineage === source.lineage && head.baseId === source.baseId &&
    head.latestVersion === source.latestVersion && head.latestEditId === source.latestEditId &&
    head.refs.tip?.hash === source.refs.tip?.hash && head.refs.attachments?.hash === source.refs.attachments?.hash;
}

export type ProjectSessionPolicyInput = Readonly<{ head: ProjectHead; scope: ProjectLiveScope } & (
  { draft: ProjectQueueDraft } |
  { target: ProjectResizeRequest["target"]; origin: ProjectResizeRequest["origin"] }
)>;

export interface ProjectSessionPolicy {
  /** Capture the current editor or protected operation gate synchronously with the gesture. */
  capture(input: ProjectSessionPolicyInput): ProjectSaveAuthority;
}

export type ProjectSessionGesturePolicy = Pick<ProjectSessionPolicy, "capture">;

export class ProjectSessionPolicySlot {
  #registration?: { policy: ProjectSessionPolicy; lifetime: AbortController };

  register(policy: ProjectSessionPolicy, writer: ProjectLiveScope) {
    checkProjectLiveScope(writer);
    this.#registration?.lifetime.abort();
    const registration = { policy, lifetime: new AbortController() };
    this.#registration = registration;
    const unregister = () => {
      writer.signal.removeEventListener("abort", unregister);
      registration.lifetime.abort();
      if (this.#registration === registration) this.#registration = undefined;
    };
    writer.signal.addEventListener("abort", unregister, { once: true });
    return unregister;
  }

  capture(input: ProjectSessionPolicyInput): ProjectSaveAuthority { return this.bindGesture().capture(input); }

  bindGesture(): ProjectSessionGesturePolicy {
    const registration = this.#registration;
    if (!registration) throw new Error("工程编辑权限尚未就绪，请重试。");
    const { signal } = registration.lifetime;
    return Object.freeze({ capture(input: ProjectSessionPolicyInput) {
      const route = studioProjectScope(input.scope, { signal, verifyCurrent() { signal.throwIfAborted(); } });
      return captureProjectSessionAuthority(registration.policy, { ...input, scope: route });
    } });
  }

}

export function captureProjectSessionAuthority(policy: ProjectSessionGesturePolicy, input: ProjectSessionPolicyInput): ProjectSaveAuthority {
  checkProjectLiveScope(input.scope);
  const authority = policy.capture(Object.freeze(input));
  const scope = studioProjectScope(input.scope, authority);
  checkProjectLiveScope(scope);
  const recovery = authority.recoveryScope;
  return Object.freeze({ ...scope,
    async authorize(attempt) {
      checkProjectLiveScope(scope);
      if (attempt.head.id !== input.head.id || "draft" in input && attempt.opId !== input.draft.opId) {
        throw new Error("工程写入与已授权操作不匹配。");
      }
      const authorized = await authority.authorize(attempt);
      const bound = Object.freeze({ ...authorized, ...studioProjectScope(scope, authorized) });
      checkProjectLiveScope(bound);
      return bound;
    },
    recoveryScope: recovery && (async commit => {
      const authorized = await recovery.call(authority, commit);
      // The provider may reauthenticate separately from the gesture. The writer must still own the result.
      const bound = Object.freeze({ ...authorized, ...studioProjectScope(input.scope, authorized) });
      checkProjectLiveScope(bound);
      return bound;
    }),
  } satisfies ProjectSaveAuthority);
}

/** Called only inside the locked, user-confirmed creation or copy route. */
export function sessionUserWrite(route: ProjectLiveScope, facts: ProjectStorageWriteScope["facts"]): ProjectStorageWriteScope {
  checkProjectLiveScope(route);
  const { projectId, opId, origin, expected, mutation } = Object.freeze(facts);
  const operation = Object.freeze({ projectId, opId, origin });
  return Object.freeze({ ...route, facts,
    recoveryScope(input: Commit): StudioProjectReceiptScope {
      checkProjectLiveScope(route);
      if (input.projectId !== projectId || input.opId !== opId || input.origin !== origin ||
          !sameProjectExpected(input.expected, expected) || input.mutation.kind !== mutation.kind ||
          (mutation.kind === "copy" && (input.mutation.kind !== "copy" || input.mutation.id !== mutation.id || input.mutation.at !== mutation.at))) {
        throw new Error("回执与已授权的工程操作不匹配。");
      }
      return Object.freeze({ ...route, operation });
    },
  });
}

type MoveIntent = Readonly<{ prepare(accept: () => void): Promise<void>; cancelled(): boolean; }>;

/** Ordered user intents wait for an exact confirmed reader before they become durable FIFO drafts. */
export class ProjectSessionMoves {
  readonly #intents: MoveIntent[] = [];
  #running = false;
  #problem?: string;

  readonly canRun: () => boolean;
  readonly changed: () => void;
  constructor(canRun: () => boolean, changed: () => void) {
    this.canRun = canRun;
    this.changed = changed;
  }

  get pending() { return this.#intents.length; }
  get running() { return this.#running; }
  get problem() { return this.#problem; }

  enqueue(intent: MoveIntent) {
    this.#intents.push(intent);
    this.changed();
    return this.drain();
  }

  retry() {
    this.#problem = undefined;
    this.changed();
    return this.drain();
  }

  async drain() {
    if (this.#running || this.#problem || !this.pending || !this.canRun()) return;
    this.#running = true;
    this.changed();
    try {
      while (this.pending && this.canRun()) {
        const [intent] = this.#intents;
        const accept = () => {
          if (this.#intents[0] !== intent) return;
          this.#intents.shift();
          this.changed();
        };
        try {
          if (!intent.cancelled()) await intent.prepare(accept);
          accept();
        } catch (error) {
          if (intent.cancelled()) accept();
          else {
            if (this.canRun()) this.#problem = error instanceof Error ? error.message : String(error);
            break;
          }
        }
      }
    } finally {
      this.#running = false;
      this.changed();
    }
  }
}

export type ProjectSessionSelection = Awaited<ReturnType<typeof readConfirmedLiveSelection>>;

const pinRenewalMs = 30_000;

/** An open can hand its exact read pin to the installed writer before the action route is released. */
export class ProjectSessionPin {
  readonly #lifetime = new AbortController();
  #route: ProjectLiveScope;
  #timer?: ReturnType<typeof setTimeout>;
  readonly #abort = () => this.close(this.#route.signal.reason);
  readonly ready: Promise<ProjectLiveReader>;
  get closed() { return this.#lifetime.signal.aborted; }

  readonly head: ProjectHead;
  constructor(head: ProjectHead, route: ProjectLiveScope, open = openProjectStorageReader) {
    this.head = head;
    this.#route = route;
    checkProjectLiveScope(route);
    const { signal } = this.#lifetime;
    const scope = projectDocumentScope({ signal, verifyCurrent: () => checkProjectLiveScope(this.#route) });
    route.signal.addEventListener("abort", this.#abort, { once: true });
    this.ready = open(head, scope).then(reader => {
      if (signal.aborted || !matchesSavedHead(reader.head, head)) {
        void reader.release().catch(() => {});
        signal.throwIfAborted();
        throw new Error("工程读者与已保存基底不匹配。");
      }
      this.#renewLater(reader);
      return reader;
    });
    void this.ready.catch(error => this.close(error));
  }

  retain(route: ProjectLiveScope) {
    this.#lifetime.signal.throwIfAborted();
    checkProjectLiveScope(this.#route);
    route.signal.throwIfAborted();
    this.#route.signal.removeEventListener("abort", this.#abort);
    this.#route = route;
    route.signal.addEventListener("abort", this.#abort, { once: true });
  }

  async reader(scope: ProjectLiveScope) {
    scope.signal.throwIfAborted();
    const reader = await this.ready;
    this.#lifetime.signal.throwIfAborted();
    checkProjectLiveScope(scope);
    return reader;
  }

  close(reason?: unknown) {
    if (this.#lifetime.signal.aborted) return;
    this.#lifetime.abort(reason);
    clearTimeout(this.#timer);
    this.#route.signal.removeEventListener("abort", this.#abort);
    void this.ready.then(reader => reader.release()).catch(() => {});
  }

  #renewLater(reader: ProjectLiveReader) {
    const { signal } = this.#lifetime;
    if (signal.aborted) return;
    this.#timer = setTimeout(() => {
      void reader.renew(signal).then(() => this.#renewLater(reader), error => this.close(error));
    }, pinRenewalMs);
  }
}

/** Keep the last acquired predecessor pinned until its exact successor pin is live. */
export class ProjectSessionPins {
  #held?: ProjectSessionPin;
  #next?: ProjectSessionPin;
  #atomic = false;

  readonly route: ProjectLiveScope;
  constructor(route: ProjectLiveScope) { this.route = route; }

  follow(head: ProjectHead, opened?: ProjectSessionPin, successor?: ProjectLiveReader) {
    if (successor) {
      checkProjectLiveScope(this.route);
      if (!matchesSavedHead(successor.head, head)) throw new Error("工程读者与已保存基底不匹配。");
    }
    if (this.#next?.head === head && !this.#next.closed) {
      if (successor) void successor.release().catch(() => {});
      return;
    }
    const next = opened ?? new ProjectSessionPin(head, this.route, successor ? async () => successor : undefined);
    if (opened) opened.retain(this.route);
    if (this.#next !== this.#held) this.#next?.close();
    this.#next = next;
    this.#atomic = !!successor;
    void next.ready.then(() => {
      if (this.#next !== next) return;
      this.#held?.close();
      this.#held = next;
    }, () => {});
  }

  reader(head: ProjectHead, scope: ProjectLiveScope) {
    if (this.#next?.head === head && this.#next.closed && !this.#atomic) this.follow(head);
    const pin = this.#next;
    if (!pin || pin.head !== head) throw new Error("工程草稿的已保存基底已改变。");
    return pin.reader(scope);
  }
}

async function readSessionSource(reader: ProjectLiveReader, signal: AbortSignal) {
  const source = await readProjectSource(reader, signal);
  const document = source.source && await readBlueprint(source.sourceFormat ?? "schem", source.source, signal);
  signal.throwIfAborted();
  return { source: source.source, document: document && documentMetadataOnly(document) };
}

export async function readSessionAttachments(reader: ProjectLiveReader, signal: AbortSignal, previous?: ProjectLiveReader) {
  const [before, after] = previous ? await Promise.all([
    readPinnedAttachments(previous, signal), readPinnedAttachments(reader, signal),
  ]) : [];
  const changed = (role: "originals" | "inspection" | "recipes" | "sideRefs") =>
    !previous || before?.descriptor.roles[role]?.hash !== after?.descriptor.roles[role]?.hash;
  const [source, inspection, programState] = await Promise.all([
    changed("originals") || previous?.head.summary.sourceFormat !== reader.head.summary.sourceFormat
      ? readSessionSource(reader, signal) : undefined,
    changed("inspection") ? readProjectInspection(reader, signal).then(inspection => ({ inspection })) : undefined,
    changed("recipes") || changed("sideRefs")
      ? readProjectAssetProgramState(reader, signal).then(programState => ({ programState })) : undefined,
  ]);
  return { ...source, ...inspection, ...programState };
}

/** Read the exact successor's selected endpoint without loading an independent scene. */
export async function readSessionSuccessor(head: ProjectHead, scope: ProjectLiveScope, previous?: ProjectLiveReader,
  retained?: ProjectLiveReader) {
  const pin = retained ? undefined : new ProjectSessionPin(head, scope);
  try {
    const reader = retained ?? await pin!.reader(scope);
    const [selection, attachments] = await Promise.all([
      readConfirmedLiveSelection(reader, head.cursor, scope.signal),
      previous && readSessionAttachments(reader, scope.signal, previous),
    ]);
    if (retained) checkProjectLiveScope(scope);
    else await verifyOpenedProjectHead(head, scope);
    return { pin, selection, attachments };
  } catch (error) {
    pin?.close(error);
    throw error;
  }
}

export async function verifyOpenedProjectHead(head: ProjectHead, scope: ProjectLiveScope) {
  const current = await readProjectHead(head.id, scope);
  checkProjectLiveScope(scope);
  if (!matchesSavedHead(current, head)) throw projectConflict(current);
}

export function sameProjectSource(a: ProjectHead, b: ProjectHead) {
  return a.refs.attachments?.hash === b.refs.attachments?.hash && a.summary.sourceFormat === b.summary.sourceFormat;
}

export function sessionDraftStep({ change, title, inspection }: ProjectQueueDraft): ProjectStorageDraftStep {
  const size = change?.kind === "append" && change.growth;
  const summary = title === undefined && !size ? undefined :
    Object.freeze({ ...(title !== undefined && { title }), ...(size && { size }) });
  const openAttachments = inspection === undefined ? undefined : () => ({ inspection });
  const fields = { summary, openAttachments };
  if (!change) return Object.freeze({ ...fields, kind: "update" });
  if (change.kind === "append") return Object.freeze({ ...fields, kind: "append", draft: change.draft });
  const { patch, prepared, before, after, moveTitle } = change;
  if (!prepared) throw new Error("工程历史草稿缺少已验证的回放。");
  return Object.freeze({ ...fields, kind: "move", patch, draft: prepared, before, after, moveTitle });
}

type LibraryRow = Readonly<{ id: string; generation: number; archived?: boolean }>;

type LibraryIntent = Readonly<{ kind: "delete" } | { kind: "setArchived"; archived: boolean }>;

type AuthorizedLibraryWrite = StudioProjectWriteScope & { recoveryScope(input: Commit): StudioProjectReceiptScope; };

export function authorizeProjectLibraryMutation(route: ProjectLiveScope, row: LibraryRow, intent: LibraryIntent,
  { head, activeWorkflow }: { head: ProjectHead | null; activeWorkflow: Commit["guard"] }): AuthorizedLibraryWrite {
  route.signal.throwIfAborted();
  if (head?.id !== row.id || head.generation !== row.generation || Boolean(head.summary.archived) !== Boolean(row.archived)) {
    throw new Error("工程已更新，请重新打开工程库。");
  }
  if (intent.kind === "delete" && !head.summary.archived) throw new Error("请先归档这个工程。");
  const opId = crypto.randomUUID();
  const operation = Object.freeze({ projectId: head.id, opId, origin: "user" as const });
  const libraryAction: ProjectRecordLibraryAction = Object.freeze({ ...intent, ...operation, before: head });
  const expected = projectHeadToken(head);
  const mutation = Object.freeze(intent.kind === "delete" ? { kind: "delete" as const } : {
    kind: Boolean(head.summary.archived) === intent.archived ? "none" as const : "update" as const, archive: intent.archived,
  });
  const facts = Object.freeze({ ...operation, expected, refsDigest: head.refsDigest, activeWorkflow, mutation, libraryAction });
  const guard = activeWorkflow?.archived === true ? null : activeWorkflow;

  return Object.freeze({ ...route, facts,
    recoveryScope(input: Commit) {
      route.signal.throwIfAborted();
      const archivedStateMatches = libraryAction.kind === "delete" ? "kind" in input.next :
        !("kind" in input.next) && Boolean(input.next.summary.archived) === libraryAction.archived;
      if (input.projectId !== operation.projectId || input.opId !== opId || input.origin !== operation.origin ||
          !sameProjectExpected(input.expected, expected) || !sameProjectGuard(input.guard, guard) ||
          input.mutation.kind !== mutation.kind || !archivedStateMatches) {
        throw new Error("回执与已授权的工程操作不匹配。");
      }
      return Object.freeze({ ...route, operation, libraryAction });
    },
  });
}

function idbLookupsInvalid(reason: string): never { throw new Error("Invalid live project IndexedDB lookup " + reason); }

async function withLivePin<T>(store: ProjectRecordsIdb, pinId: string, tables: readonly StoreName[], signal: AbortSignal | undefined,
  head: ProjectHead | null, lookup: (work: RecordWork, pin: StoredPin, done: (value: T) => void) => void,
  ): Promise<T> {
  signal?.throwIfAborted();
  return recordTx<T>(store.db, [projectRecordStores.pins, ...tables], "readonly", (work, done) => {
    const read = work.get<StoredPin>(projectRecordStores.pins, pinId);
    work.after([read], () => {
      const pin = store.checkedPin(read.result);
      if (pin.pinId !== pinId || pin.projectId !== pin.head.id ||
          (pin.purpose !== "readerPin" && pin.purpose !== "exportPin")) idbLookupsInvalid("pin binding");
      if (head && !exactHead(pin.head, head)) idbLookupsInvalid("head binding");
      lookup(work, pin, done);
    });
  });
}

export function checkRecipeKey(pin: StoredPin, requested: ProjectRecordLinkPin, key: ProjectRecordBaseRecipeKey) {
  const { head } = pin;
  if (requested.projectId !== pin.projectId || !sameProjectExpected(requested.expected, pin.expected) ||
      requested.refsDigest !== head.refsDigest || !equalRef(requested.tip, head.refs.tip)) idbLookupsInvalid("recipe head binding");
  if (key.baseId !== head.baseId || !sameRecordRef(key.base, head.refs.base) ||
      !sameRecordRef(key.baseMetadata, head.refs.baseMetadata) || typeof key.marker !== "string" ||
      !/^program-[0-9a-f]{64}$/u.test(key.marker) ||
      key.recipe.type !== 10) idbLookupsInvalid("recipe key");
  checkRecordRawLength(key.recipe.type, key.recipe.rawBytes);
  hashToBytes(key.recipe.hash);
}

export function readBaseRecipe(work: RecordWork, pin: StoredPin, key: ProjectRecordBaseRecipeKey,
  done: (value: ProjectRecordBaseRecipeKey | null) => void) {
  // prepareHeadScope records every attachment member under this exact active scope.
  const member = work.get<StoredMember>(projectRecordStores.memberships, [pin.scope, key.recipe.hash]);
  work.after([member], () => {
    if (!member.result || member.result.owner !== pin.scope || !sameRecordRef(member.result, key.recipe)) {
      idbLookupsInvalid("recipe membership");
    }
    const index = baseRecipeIndexKey(key);
    const entry = work.get<{ value: ProjectRecordBaseRecipeKey }>(projectRecordStores.indexes, index);
    work.after([entry], () => {
      if (!entry.result) return done(null);
      if (baseRecipeIndexKey(entry.result.value)[1] !== index[1]) idbLookupsInvalid("recipe catalog binding");
      done(entry.result.value);
    });
  });
}

function readScopedAttachment(work: RecordWork, pin: StoredPin, ref: RecordRef, done: (raw: Uint8Array) => void) {
  const member = work.get<StoredMember>(projectRecordStores.memberships, [pin.scope, ref.hash]);
  const body = work.get<StoredRecord>(projectRecordStores.records, ref.hash);
  work.after([member, body], () => {
    if (!member.result || member.result.owner !== pin.scope || !sameRecordRef(member.result, ref)) idbLookupsInvalid("attachment scope");
    done(checkedRecord(body.result, ref));
  });
}

function readCurrentRecipe(work: RecordWork, pin: StoredPin, target: ProjectLiveRecipeTarget,
  done: (value: ProjectLiveRecipeLink | null) => void) {
  const { position, path } = target;
  assertRecipePosition(position, pin.head.latestVersion);
  const descriptor = pin.head.refs.attachments;
  if (!descriptor) {
    if (path !== null) idbLookupsInvalid("unexpected path without attachments");
    return done(null);
  }
  if ((position === 0) !== (path === null) || position === pin.head.cursor && !equalRef(path, pin.head.refs.cursorNode) ||
      position === pin.head.latestVersion && !equalRef(path, pin.head.refs.tip)) idbLookupsInvalid("recipe path binding");
  readRetainedPath(work, pin, path, () => readScopedAttachment(work, pin, descriptor, raw => {
    const role = decodeProjectAttachments(descriptor, raw).descriptor.roles.recipes;
    if (!role) return done(null);
    readScopedAttachment(work, pin, role, () => readSelectedRecipe(work, pin, target, role, done));
  }));
}

function readSelectedRecipe(work: RecordWork, pin: StoredPin, { position, path }: ProjectLiveRecipeTarget, role: RecordRef,
  done: (value: ProjectLiveRecipeLink | null) => void) {
  readProgramPrefix(work, pin.head.baseId, path, position, prefix => {
    readRecipeRoleIndex(work, pin.scope, role, row => {
      const marker = prefix.latest?.marker ?? row.base;
      if (marker === null) return done(null);
      if (!isProjectProgramEntryMarker(marker)) idbLookupsInvalid("indexed program marker");
      const latest = prefix.latest;
      const result = () => readLinkedRecipe(work, pin, row.root, marker, latest?.position ?? 0, done);
      if (!latest || equalRef(path, latest.path) && position === latest.position) return result();
      readRetainedPath(work, pin, latest.path, () => readProgramPrefix(work, pin.head.baseId, latest.path, latest.position, point => {
        if (!point.latest || point.latest.marker !== marker || point.latest.position !== latest.position ||
            !sameRecordRef(point.latest.path, latest.path)) idbLookupsInvalid("indexed program predecessor");
        result();
      }));
    });
  });
}

function readLinkedRecipe(work: RecordWork, pin: StoredPin, root: string | null, marker: string, position: number,
  done: (value: ProjectLiveRecipeLink | null) => void) {
  if (!isProjectProgramMarker(marker)) return done(null);
  readRecipeIndexValue(work, root, marker, item => {
    if (item === null) {
      if (position === 0) idbLookupsInvalid("missing base recipe link");
      return done(null);
    }
    const recipe = checkedRecipeRef(item);
    if (position === 0) {
      const { baseId, refs: { base, baseMetadata } } = pin.head;
      return readBaseRecipe(work, pin, { baseId, base, baseMetadata, marker, recipe }, proof => {
        if (!proof) idbLookupsInvalid("missing indexed base recipe provenance");
        done({ marker, position, recipe });
      });
    }
    const member = work.get<StoredMember>(projectRecordStores.memberships, [pin.scope, recipe.hash]);
    work.after([member], () => {
      if (!member.result || member.result.owner !== pin.scope || !sameRecordRef(member.result, recipe)) idbLookupsInvalid("linked recipe scope");
      done({ marker, position, recipe });
    });
  });
}

function readRetainedPath(work: RecordWork, pin: StoredPin, path: RecordRef | null, done: () => void) {
  if (!path) return done();
  if (!pin.retained) idbLookupsInvalid("retained path index");
  readTrieMember(work, pin.retained, path.hash, found => {
    if (!found || !sameRecordRef(found, path)) idbLookupsInvalid("retained path membership");
    done();
  });
}

/** A reader holds its snapshot until the pin expires, even if another tab advances the head. */
export function projectLiveIdbLookups(store: ProjectRecordsIdb, pinId: string) {
  const lookupBaseRecipe: ProjectRecordBaseRecipeBackend = async (query, requestedPinId, signal) => {
    signal?.throwIfAborted();
    if (requestedPinId !== pinId || query.source.kind !== "pinned") idbLookupsInvalid("recipe pin binding");
    const { source, key } = structuredClone(query);
    return withLivePin<ProjectRecordBaseRecipeKey | null>(store, pinId, [projectRecordStores.memberships, projectRecordStores.indexes], signal, null, (work, pin, done) => {
      checkRecipeKey(pin, source.pin, key);
      readBaseRecipe(work, pin, key, done);
    });
  };

  async function hasNodeId(head: ProjectHead, nodeId: string, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    if (!isV6HistoryId(nodeId)) idbLookupsInvalid("node ID");
    return withLivePin<boolean>(store, pinId, [projectRecordStores.identity, projectRecordStores.snapshots], signal, head, (work, _pin, done) => {
      readIdentity(work, nodeId, value => done(value === "present"));
    });
  }

  const lookupCurrentRecipe: ProjectLiveRecipeLookups["lookupCurrentRecipe"] = (head, target, signal) => {
    return withLivePin(store, pinId, [projectRecordStores.indexes, projectRecordStores.memberships, projectRecordStores.trie, projectRecordStores.records], signal, head, (work, pin, done) => {
      readCurrentRecipe(work, pin, target, done);
    });
  };

  const lookupRetainedMarker: ProjectLiveRecipeLookups["lookupRetainedMarker"] = (head, marker, through, signal) => {
    if (!isProjectProgramMarker(marker)) idbLookupsInvalid("retained marker");
    return withLivePin(store, pinId, [projectRecordStores.indexes, projectRecordStores.trie], signal, head, (work, pin, done) => {
      assertRecipePosition(through, pin.head.latestVersion);
      const { latestVersion, refs, baseId } = pin.head;
      readRetainedPath(work, pin, refs.tip, () => readProgramPrefix(work, baseId, refs.tip, latestVersion, prefix => {
        readRecipeIndexValue(work, prefix.first, marker, value => {
          if (value === null) return done(null);
          if (typeof value !== "number") idbLookupsInvalid("retained marker value");
          assertRecipePosition(value, latestVersion, 1);
          done(value <= through ? value : null);
        });
      }));
    });
  };

  return Object.freeze({ lookupBaseRecipe, hasNodeId, lookupCurrentRecipe, lookupRetainedMarker });
}

export type ProjectLiveSideRows = {
  agentReceipts: StoredAgentReceipt; workflowRuns: StoredWorkflowRun; workflowArchives: StoredWorkflowRun;
  workflowReceipts: StoredWorkflowReceipt; workflowViews: StoredWorkflowView;
};

export type ProjectLiveSideStore = keyof ProjectLiveSideRows;

export type ProjectLiveSidesOptions = Readonly<{ signal?: AbortSignal }>;

export type ProjectLiveSideLookup = ProjectLiveSidesOptions & Readonly<{ projectId?: string }>;

export type ProjectLiveWorkflowReadStamp = { head: ProjectHead; runVersion?: number };

export type ProjectLiveAgentState = { project?: ProjectHead; receipt?: StoredAgentReceipt };

export type ProjectLiveWorkflowState = {
  project?: ProjectHead; run?: StoredWorkflowRun; receipt?: StoredWorkflowReceipt; view?: StoredWorkflowView;
  projectReceipt?: ProjectCommitReceipt;
};

export type ProjectLiveWorkflowViewSave = StoredWorkflowView & { generation: number; runVersion: number };

export interface ProjectLiveSides {
  get<S extends ProjectLiveSideStore>(store: S, id: string, lookup?: ProjectLiveSideLookup): Promise<ProjectLiveSideRows[S] | undefined>;
  readWorkflowReadStamp(projectId: string, options?: ProjectLiveSidesOptions): Promise<ProjectLiveWorkflowReadStamp | undefined>;
  agentReceipt(projectId: string, id: string, options?: ProjectLiveSidesOptions): Promise<StoredAgentReceipt | undefined>;
  agentProjectState(projectId: string, id: string, options?: ProjectLiveSidesOptions): Promise<ProjectLiveAgentState>;
  workflowProjectState(projectId: string, receiptId?: string, viewId?: string, projectOpId?: string,
    options?: ProjectLiveSidesOptions): Promise<ProjectLiveWorkflowState>;
  saveWorkflowView(request: ProjectLiveWorkflowViewSave, options?: ProjectLiveSidesOptions): Promise<boolean>;
}

const utf8 = new TextEncoder();

const sideKeyArity = { agentReceipts: 3, workflowReceipts: 2, workflowViews: 4 };

export function projectLiveSideError(field: string): never {
  throw new Error(`Invalid live project side ${field}.`);
}

export function projectLiveObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) projectLiveSideError("payload");
  return value as Record<string, unknown>;
}

function keyParts(id: string, length: number): string[] | undefined {
  let parts: unknown;
  try { parts = JSON.parse(id); } catch { return; }
  if (Array.isArray(parts) && parts.length === length && JSON.stringify(parts) === id &&
      parts.every(part => typeof part === "string" && part !== "")) return parts as string[];
}

/** Archives are keyed by run ID alone. The projected row provides their owning project. */
export function projectLiveSideOwner(store: ProjectLiveSideStore, id: string) {
  if (store === "workflowRuns") return id;
  if (store !== "workflowArchives") return keyParts(id, sideKeyArity[store])?.[0];
}

export function validProjectLiveSideLookup(store: ProjectLiveSideStore, id: string, projectId?: string) {
  if (typeof id !== "string" || !id) return false;
  if (store === "workflowArchives") return true;
  const owner = projectLiveSideOwner(store, id);
  return Boolean(owner && (projectId === undefined || owner === projectId));
}

export function assertProjectLiveGroupedKeys(projectId: string,
  receipt?: readonly ["agentReceipts" | "workflowReceipts", string], viewId?: string) {
  if (receipt && !validProjectLiveSideLookup(...receipt, projectId)) projectLiveSideError("receipt key");
  if (viewId !== undefined && !validProjectLiveSideLookup("workflowViews", viewId, projectId)) projectLiveSideError("view key");
}

export function assertProjectLiveWorkflowViewScope({ id, projectId, generation, runVersion }: ProjectLiveWorkflowViewSave) {
  const error = new Error("Invalid workflow view write.");
  if (typeof id !== "string" || id.length > 8192 || utf8.encode(id).length > 8192 ||
      !projectLiveVersion(generation) || !projectLiveVersion(runVersion)) throw error;
  const parts = keyParts(id, 4);
  if (!parts || parts[0] !== projectId || parts.some(part => utf8.encode(part).length > 512 || /[\uD800-\uDFFF]/u.test(part))) throw error;
}

export function projectLiveVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function checkedProjectLiveHead(value: unknown, projectId: string): ProjectHead {
  assertProjectHead(value);
  if (value.id !== projectId) projectLiveSideError("head owner");
  return value;
}

export function checkedProjectLiveReceipt(value: unknown, projectId: string, opId: string): ProjectCommitReceipt {
  const receipt = value as ProjectCommitReceipt;
  encodeProjectCommitReceipt(receipt);
  if (receipt.projectId !== projectId || receipt.opId !== opId) projectLiveSideError("commit receipt owner");
  return receipt;
}

/** Check projection bindings while keeping the original domain fields and optional evidence. */
export function checkedProjectLiveSide<S extends ProjectLiveSideStore>(
  store: S, value: unknown, id: string, projectId?: string,
): ProjectLiveSideRows[S] {
  const row = projectLiveObject(value);
  if (row.id !== id || !validProjectLiveSideLookup(store, id, projectId)) projectLiveSideError("row key");
  if (store === "agentReceipts") {
    const receipt = projectLiveObject(row.receipt), request = projectLiveObject(row.request);
    const { projectId: owner, windowSessionId, operationId } = receipt;
    if (id !== JSON.stringify([owner, windowSessionId, operationId]) || request.projectId !== owner ||
        request.windowSessionId !== windowSessionId || request.operationId !== operationId) projectLiveSideError("agent receipt owner");
  } else if (store === "workflowViews") {
    if (row.projectId !== projectLiveSideOwner(store, id) || !isWorkflowPng(row.image)) projectLiveSideError("view");
  } else {
    const run = projectLiveObject(row.run);
    if (typeof run.runId !== "string" || !run.runId || !projectLiveVersion(run.runVersion)) projectLiveSideError("run identity");
    if (store === "workflowArchives") {
      if (typeof run.projectId !== "string" || !run.projectId || (projectId !== undefined && run.projectId !== projectId) ||
          run.runId !== id || row.archived !== true) projectLiveSideError("archive owner");
    } else if (run.projectId !== projectLiveSideOwner(store, id)) projectLiveSideError("run owner");
  }
  return value as ProjectLiveSideRows[S];
}

type SideRow = { store: ProjectLiveSideStore; id: string; projectId: string; value: unknown; version?: 2; binding?: unknown };

function readHead(work: RecordWork, projectId: string) {
  const request = work.get<StoredHead>(projectRecordStores.heads, projectId);
  return { request, value() {
    const head = liveHead(request.result);
    if (head && head.id !== projectId) projectLiveSideError("head owner");
    return head ?? undefined;
  } };
}

function readSide<S extends ProjectLiveSideStore>(work: RecordWork, store: S, id: string, projectId?: string) {
  const request = work.get<SideRow>(projectRecordStores.sides, [store, id]);
  function projection(owner = projectId) {
    const row = request.result;
    if (!row) return;
    if (row.store !== store || row.id !== id || typeof row.projectId !== "string" || !row.projectId) {
      projectLiveSideError("row projection");
    }
    if (owner !== undefined && row.projectId !== owner) {
      if (store === "workflowArchives") return;
      projectLiveSideError("row projection owner");
    }
    return row;
  }
  return { request, projection, value(owner = projectId): ProjectLiveSideRows[S] | undefined {
    const row = projection(owner);
    if (!row) return;
    if (row.version !== undefined || row.binding !== undefined) projectLiveSideError("compact side requires a retained read");
    assertCandidateMarkers(row.value);
    return checkedProjectLiveSide(store, row.value, id, row.projectId);
  } };
}

function verifyRun(value: unknown, guard: Commit["guard"]) {
  if (value === undefined && guard === null) return;
  const row = projectLiveObject(value), run = projectLiveObject(row.run);
  if (!guard || run.runId !== guard.runId || run.runVersion !== guard.runVersion ||
      Boolean(row.archived) !== Boolean(guard.archived)) projectLiveSideError("run guard");
}

type SideCapture = { row: SideRow; compact?: CompactWorkflowSnapshot };
type SideRequests = Map<string, IDBRequest<StoredRecord | undefined>>;

function captureSide(work: RecordWork, row: SideRow | undefined, requests: SideRequests,
  done: (side: SideCapture | undefined) => void) {
  if (!row) return done(undefined);
  if (row.version === undefined && row.binding === undefined) return done({ row });
  if (row.version !== 2 || !isWorkflowRunStore(row.store)) projectLiveSideError("side version");
  const value = projectLiveObject(row.value);
  const run = projectLiveObject(value.run);
  if (typeof run.runId !== "string" || !projectLiveVersion(run.runVersion) ||
      value.archived !== undefined && typeof value.archived !== "boolean") projectLiveSideError("compact side run");
  const compact: CompactWorkflowSide = {
    store: row.store, id: row.id, version: 2,
    value: { ...value, run: { ...run, runId: run.runId, runVersion: run.runVersion }, archived: value.archived },
  };
  if (value.archived === undefined) delete compact.value.archived;
  captureWorkflowSide(work, compact, row.projectId, row.binding, requests, snapshot => done({ row, compact: snapshot }));
}

async function decodeSide<S extends ProjectLiveSideStore>(store: S, side: SideCapture | undefined,
  cache: Parameters<typeof decodeWorkflowSide>[1], signal: AbortSignal) {
  if (!side) return;
  const { row, compact } = side;
  const value = compact ? await decodeWorkflowSide(compact, cache, signal) : row.value;
  if (!compact) {
    checkIdbLegacyCandidateChanges(value);
    assertCandidateMarkers(value, undefined, signal);
  }
  return checkedProjectLiveSide(store, value, row.id, row.projectId);
}

function checkIdbLegacyCandidateChanges(value: unknown) {
  const { artifacts } = projectLiveObject(projectLiveObject(value).run);
  if (artifacts == null) return;
  for (const artifact of Object.values(projectLiveObject(artifacts))) {
    if (artifact == null) continue;
    const fields = projectLiveObject(artifact);
    if (Object.hasOwn(fields, "candidate") && !Array.isArray(projectLiveObject(fields.candidate).changes)) {
      projectLiveSideError("candidate changes");
    }
  }
}

function cancelViewTransaction(transaction: IDBTransaction, signal: AbortSignal) {
  const abort = () => {
    try { transaction.abort(); } catch { /* The view transaction has already settled. */ }
  };
  const cleanup = () => signal.removeEventListener("abort", abort);
  signal.addEventListener("abort", abort, { once: true });
  transaction.addEventListener("complete", cleanup, { once: true });
  transaction.addEventListener("abort", cleanup, { once: true });
}

export function createProjectLiveSidesIdb(live: ProjectLiveIdb,
  ledgerOrigin?: Commit["origin"]): ProjectLiveSides {
  const { db } = live;
  const stop = (signal?: AbortSignal) => signal ? AbortSignal.any([signal, live.signal]) : live.signal;
  const canRead = (projectId: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    return live.authority.canReadProject(projectId);
  };

  async function activate(projectId: string, signal: AbortSignal) {
    if (!canRead(projectId, signal)) return false;
    await ensureProjectLiveIdbMigration(db, projectId, signal);
    return canRead(projectId, signal);
  }

  async function readArchive(id: string, signal: AbortSignal) {
    const observed = await recordTx<{ head: ProjectHead; side: SideCapture } | undefined>(db,
      [projectRecordStores.heads, projectRecordStores.sides, ...workflowSideReadStores], "readonly", (work, done) => {
      const archive = readSide(work, "workflowArchives", id);
      work.after([archive.request], () => {
        const row = archive.request.result;
        if (!row) return done(undefined);
        const { projectId } = row;
        if (typeof projectId !== "string" || !projectId) projectLiveSideError("archive projection owner");
        if (!canRead(projectId, signal)) return done(undefined);
        const head = readHead(work, projectId);
        work.after([head.request], () => {
          const current = head.value();
          const projection = current && canRead(projectId, signal) ? archive.projection(projectId) : undefined;
          captureSide(work, projection, new Map(), side => done(current && side ? { head: current, side } : undefined));
        });
      });
    });
    signal.throwIfAborted();
    if (observed && canRead(observed.head.id, signal)) {
      const row = await decodeSide("workflowArchives", observed.side, new Map(), signal);
      if (observed.side.compact) await recheckRead(observed.head, signal);
      if (canRead(observed.head.id, signal)) return row;
    }
  }

  async function recheckRead(head: ProjectHead, signal: AbortSignal, expected?: Commit["guard"]) {
    const current = await recordTx(db, [projectRecordStores.heads, projectRecordStores.sides], "readonly", (work, done) => {
      const row = readHead(work, head.id);
      const guard = expected === undefined ? undefined : indexedProjectWorkflowGuard(work, head.id);
      work.after([row.request, ...(guard?.requests ?? [])], () => {
        if (!guard) return done(matchesProjectExpected(row.value() ?? null, head));
        guard.read(active => done(matchesProjectExpected(row.value() ?? null, head) && sameProjectGuard(expected ?? null, active)));
      });
    });
    signal.throwIfAborted();
    if (!current || !canRead(head.id, signal)) throw projectConflict(head);
  }

  async function scopedRead<T>(projectId: string, signal: AbortSignal, absent: T,
    read: (work: RecordWork, head: ProjectHead, done: (value: T) => void) => void,
    workflow = false): Promise<T> {
    if (!await activate(projectId, signal)) return absent;
    const stores = [projectRecordStores.heads, projectRecordStores.sides, ...(workflow ? workflowSideReadStores : [])];
    const result = await recordTx<T>(db, stores, "readonly", (work, done) => {
      const head = readHead(work, projectId);
      work.after([head.request], () => {
        if (!canRead(projectId, signal)) return done(absent);
        const current = head.value();
        if (!current) return done(absent);
        read(work, current, done);
      });
    });
    return canRead(projectId, signal) ? result : absent;
  }

  const get: ProjectLiveSides["get"] = async (store, id, options) => {
    const signal = stop(options?.signal);
    signal.throwIfAborted();
    if (!validProjectLiveSideLookup(store, id, options?.projectId)) return;
    const projectId = options?.projectId ?? projectLiveSideOwner(store, id);
    if (projectId === undefined) return await readArchive(id, signal) as ProjectLiveSideRows[typeof store] | undefined;
    if (!isWorkflowRunStore(store)) return scopedRead<ProjectLiveSideRows[typeof store] | undefined>(projectId, signal, undefined, (work, _, done) => {
      const side = readSide(work, store, id, projectId);
      work.after([side.request], () => done(canRead(projectId, signal) ? side.value() : undefined));
    });
    const observed = await scopedRead<{ head: ProjectHead; active: Commit["guard"]; side: SideCapture } | undefined>(
      projectId, signal, undefined, (work, head, done) => {
        const side = readSide(work, store, id, projectId);
        const guard = indexedProjectWorkflowGuard(work, projectId);
        work.after([side.request, ...guard.requests], () => guard.read(active => {
          if (!canRead(projectId, signal)) return done(undefined);
          const row = side.projection();
          if (store === "workflowRuns") verifyRun(row?.value, active);
          captureSide(work, row, new Map(), saved => done(saved && { head, active, side: saved }));
        }));
      }, true);
    if (!observed) return;
    const row = await decodeSide(store, observed.side, new Map(), signal);
    if (observed.side.compact) await recheckRead(observed.head, signal, observed.active);
    if (canRead(projectId, signal)) return row;
  };

  return {
    get,
    readWorkflowReadStamp(projectId, options) {
      const signal = stop(options?.signal);
      return scopedRead<Awaited<ReturnType<ProjectLiveSides["readWorkflowReadStamp"]>>>(projectId, signal, undefined, (work, head, done) => {
        if (head.summary.archived) return done(undefined);
        const guard = indexedProjectWorkflowGuard(work, projectId);
        work.after(guard.requests, () => guard.read(active => done(active ? { head, runVersion: active.runVersion } : { head })));
      });
    },
    agentReceipt(projectId, id, options) { return get("agentReceipts", id, { ...options, projectId }); },
    async agentProjectState(projectId, id, options) {
      assertProjectLiveGroupedKeys(projectId, ["agentReceipts", id]);
      const signal = stop(options?.signal);
      return scopedRead<Awaited<ReturnType<ProjectLiveSides["agentProjectState"]>>>(projectId, signal, {}, (work, project, done) => {
        const receipt = readSide(work, "agentReceipts", id, projectId);
        work.after([receipt.request], () => done(canRead(projectId, signal) ? { project, receipt: receipt.value() } : {}));
      });
    },
    async workflowProjectState(projectId, receiptId, viewId, projectOpId, options) {
      assertProjectLiveGroupedKeys(projectId, receiptId === undefined ? undefined : ["workflowReceipts", receiptId], viewId);
      const signal = stop(options?.signal);
      if (!canRead(projectId, signal)) return {};
      const withLedger = ledgerOrigin !== undefined && projectOpId !== undefined;
      type Snapshot = { project: ProjectHead; active: Commit["guard"]; run?: SideCapture; receipt?: SideCapture;
        view?: StoredWorkflowView; projectReceipt: ProjectCommitReceipt | null };
      const snapshot = await scopedRead<Snapshot | undefined>(projectId, signal, undefined, (work, project, done) => {
        const run = readSide(work, "workflowRuns", projectId, projectId);
        const receipt = receiptId === undefined ? undefined : readSide(work, "workflowReceipts", receiptId, projectId);
        const view = viewId === undefined ? undefined : readSide(work, "workflowViews", viewId, projectId);
        const guard = indexedProjectWorkflowGuard(work, projectId);
        const entry = withLedger ? work.get<SavedReceipt>(projectRecordStores.receipts, JSON.stringify([projectId, projectOpId])) : undefined;
        work.after([run.request, receipt?.request, view?.request, entry, ...guard.requests], () => guard.read(active => {
          if (!canRead(projectId, signal)) return done(undefined);
          const slot = run.projection();
          verifyRun(slot?.value, active);
          const projectReceipt = visibleReceipt(entry?.result, project, active, ledgerOrigin);
          const requests: SideRequests = new Map();
          captureSide(work, slot, requests, run =>
            captureSide(work, receipt?.projection(), requests, saved =>
              done({ project, active, run, receipt: saved, view: view?.value(), projectReceipt })));
        }));
      }, true);
      if (!snapshot) return {};
      const cache: Parameters<typeof decodeWorkflowSide>[1] = new Map();
      const run = await decodeSide("workflowRuns", snapshot.run, cache, signal);
      const receipt = await decodeSide("workflowReceipts", snapshot.receipt, cache, signal);
      if (snapshot.run?.compact || snapshot.receipt?.compact) await recheckRead(snapshot.project, signal, snapshot.active);
      if (!canRead(projectId, signal)) return {};
      const { project, view, projectReceipt } = snapshot;
      return { project, run, receipt, view, ...(projectReceipt && { projectReceipt }) };
    },
    async saveWorkflowView(request, options) {
      assertProjectLiveWorkflowViewScope(request);
      const { id, projectId, generation, runVersion, image } = request;
      const png = { mimeType: image?.mimeType, data: image?.data };
      const signal = stop(options?.signal);
      if (!await activate(projectId, signal)) return false;
      return recordTx<boolean>(db, [projectRecordStores.heads, projectRecordStores.sides], "readwrite", (work, done) => {
        signal.throwIfAborted();
        cancelViewTransaction(work.transaction, signal);
        const head = readHead(work, projectId);
        const sides = work.table(projectRecordStores.sides);
        const key = ["workflowViews", id];
        const existing = sides.getKey(key);
        const guard = indexedProjectWorkflowGuard(work, projectId);
        work.after([head.request, existing, ...guard.requests], () => {
          if (!canRead(projectId, signal) || head.value()?.generation !== generation || existing.result !== undefined) return done(false);
          guard.read(active => {
            if (!canRead(projectId, signal) || active?.runVersion !== runVersion) return done(false);
            const run = readSide(work, "workflowRuns", projectId, projectId);
            work.after([run.request], () => {
              if (!canRead(projectId, signal)) return done(false);
              const row = run.projection()?.value;
              verifyRun(row, active);
              if (projectLiveObject(projectLiveObject(row).run).schemaVersion !== 2) throw new Error("Workflow view references require schemaVersion 2.");
              if (active.archived || !workflowViewKeys(row, projectId).has(id)) throw new Error("Invalid workflow view write.");
              if (!storableWorkflowImage(png) || btoa(atob(png.data)) !== png.data) {
                throw new Error("Workflow view must be a valid PNG.");
              }
              sides.add({ store: "workflowViews", id, projectId, value: { id, projectId, image: png } });
              done(true);
            });
          });
        });
      });
    },
  };
}

const partBytes = 512 * 1024;

const sidesTransferUtf8 = new TextEncoder();

type SidesTransferPosition = { transferId: string; seq: number; offset: number; totalBytes: number };

type Descriptor = { transferId: string; totalBytes: number; sha256: string; expiresAt: number };

type SideRead =
  | { op: "workflowProjectState"; projectId: string; receiptId?: string; viewId?: string; projectOpId?: string }
  | { op: "sideRead"; store: Exclude<ProjectLiveSideStore, "agentReceipts">; id: string; projectId?: string };

type AgentRead = { op: "agentReceipt" | "agentProjectState"; projectId: string; id: string };

type ViewBegin = { op: "sideViewBegin"; totalBytes: number; sha256: string } & ViewTarget;

type ViewTarget = { projectId: string; id: string; generation: number; runVersion: number };

export type ProjectLiveSidesRequest = SideRead | AgentRead | ViewBegin |
  { op: "workflowReadStamp"; projectId: string } |
  ({ op: "sideReadPart" } & Omit<SidesTransferPosition, "totalBytes">) |
  ({ op: "sideViewPart"; chunk: string } & SidesTransferPosition) |
  { op: "sideViewCommit" | "sideCancelTransfer"; transferId: string };

function transferId(value: unknown) {
  const id = (value as { transferId?: unknown } | null)?.transferId;
  if (typeof id === "string" && id && id.length <= 512) return id;
}

function checkExpiry({ expiresAt }: Descriptor) {
  if (expiresAt <= Date.now()) throw new Error("Live project side transfer expired.");
}

function descriptor(value: unknown): Descriptor {
  const fields = projectLiveObject(value);
  const id = transferId(value);
  const { totalBytes, sha256, expiresAt } = fields;
  if (!id || Object.keys(fields).length !== 4 || !projectLiveVersion(totalBytes) ||
      typeof sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(sha256) || !projectLiveVersion(expiresAt)) {
    projectLiveSideError("transfer descriptor");
  }
  const transfer = { transferId: id, totalBytes, sha256, expiresAt };
  checkExpiry(transfer);
  return transfer;
}

function positionReply(reply: unknown, position: SidesTransferPosition, fieldCount: number) {
  const value = projectLiveObject(reply);
  if (Object.keys(value).length !== fieldCount || value.transferId !== position.transferId ||
      value.seq !== position.seq || value.offset !== position.offset || value.totalBytes !== position.totalBytes) {
    projectLiveSideError("transfer part position");
  }
  return value;
}

function decodePart(value: unknown, size: number) {
  if (typeof value !== "string" || value.length !== Math.ceil(size / 3) * 4) projectLiveSideError("transfer part length");
  const bytes = fromBase64(value);
  if (bytes.byteLength !== size || toBase64(bytes) !== value) projectLiveSideError("transfer part base64");
  return bytes;
}

type InvokeSide = (request: ProjectLiveSidesRequest) => Promise<unknown>;

export function projectLiveSideTransfers(invoke: InvokeSide, verifyCurrent: (signal?: AbortSignal) => void) {
  async function start(begin: SideRead | AgentRead | ViewBegin, signal: AbortSignal | undefined) {
    verifyCurrent(signal);
    // Keep the raw reply even if cancellation races allocation so its lease can be released.
    return invoke(begin);
  }

  async function transfer<T>(reply: unknown, signal: AbortSignal | undefined, consume: (lease: Descriptor) => Promise<T>): Promise<T | null> {
    const id = transferId(reply);
    try {
      verifyCurrent(signal);
      return reply === null ? null : await consume(descriptor(reply));
    } catch (error) {
      if (id) {
        try {
          verifyCurrent();
          await invoke({ op: "sideCancelTransfer", transferId: id });
        } catch { /* The owning runtime also expires abandoned transfers. */ }
      }
      throw error;
    }
  }

  function callPart(lease: Descriptor, signal: AbortSignal | undefined) {
    return async (request: ProjectLiveSidesRequest, final = false) => {
      verifyCurrent(signal);
      checkExpiry(lease);
      const reply = await invoke(request);
      verifyCurrent(signal);
      // A successful native commit is durable even if the callback arrives after the lease deadline.
      if (!final) checkExpiry(lease);
      return reply;
    };
  }

  async function downloadReply(reply: unknown, signal?: AbortSignal) {
    return transfer(reply, signal, async lease => {
      const call = callPart(lease, signal);
      const digest = createV6Sha256();
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      const text: string[] = [];
      const { transferId, totalBytes } = lease;
      let offset = 0, seq = 0;
      while (offset < totalBytes) {
        const reply = await call({ op: "sideReadPart", transferId, seq, offset });
        const value = positionReply(reply, { transferId, seq, offset, totalBytes }, 5);
        const bytes = decodePart(value.chunk, Math.min(partBytes, totalBytes - offset));
        digest.update(bytes);
        text.push(decoder.decode(bytes, { stream: true }));
        offset += bytes.length;
        seq += 1;
      }
      if (digest.digestHex() !== lease.sha256) projectLiveSideError("transfer digest");
      text.push(decoder.decode());
      const value: unknown = JSON.parse(text.join(""));
      return projectLiveObject(value);
    });
  }

  async function download(begin: SideRead, signal?: AbortSignal) { return downloadReply(await start(begin, signal), signal); }

  async function readAgent(begin: AgentRead, signal?: AbortSignal) {
    const reply = await start(begin, signal);
    if (reply !== null) {
      const fields = projectLiveObject(reply);
      if (["transferId", "totalBytes", "sha256", "expiresAt"].some(field => Object.hasOwn(fields, field))) {
        return downloadReply(reply, signal);
      }
    }
    verifyCurrent(signal);
    return reply;
  }

  async function upload(target: ViewTarget, image: { mimeType: unknown; data: unknown }, signal?: AbortSignal) {
    verifyCurrent(signal);
    // Encode only the wire fields. Keep invalid values invalid so the backend can check conflicts first.
    const bytes = sidesTransferUtf8.encode(JSON.stringify({
      mimeType: typeof image.mimeType === "string" ? image.mimeType : null,
      data: typeof image.data === "string" ? image.data : null,
    }));
    const totalBytes = bytes.length, sha256 = sha256Hex(bytes);
    const reply = await start({ op: "sideViewBegin", ...target, totalBytes, sha256 }, signal);
    const result = await transfer(reply, signal, async lease => {
      if (lease.totalBytes !== totalBytes || lease.sha256 !== sha256) projectLiveSideError("view upload binding");
      const { transferId } = lease;
      const call = callPart(lease, signal);
      let seq = 0;
      for (let offset = 0; offset < totalBytes; offset += partBytes) {
        const position = { transferId, seq, offset, totalBytes };
        const chunk = toBase64(bytes.subarray(offset, offset + partBytes));
        positionReply(await call({ op: "sideViewPart", ...position, chunk }), position, 4);
        seq += 1;
      }
      const reply = await call({ op: "sideViewCommit", transferId }, true);
      if (typeof reply !== "boolean") projectLiveSideError("view commit reply");
      return reply;
    });
    if (result === null) projectLiveSideError("view upload descriptor");
    return result;
  }

  return { download, readAgent, upload };
}

const stores = [projectRecordStores.heads, projectRecordStores.sides, projectRecordStores.migrations, projectRecordStores.indexes, projectRecordStores.snapshots, "skillHeads", "skillBlobs", "projects", "guidanceDrafts"] as const;

async function guidanceTx<T>(stamp: ProjectLiveWorkflowReadStamp, scope: ProjectLiveScope, mode: IDBTransactionMode,
  operation: (work: RecordWork, done: (value: T) => void) => void) {
  const connection = projectDocumentDatabase();
  if (!connection) throw new Error("工作台存储未初始化。");
  const { db, signal } = await connection;
  scope.signal.throwIfAborted();
  const lifetime = AbortSignal.any([signal, scope.signal]);
  const check = () => { lifetime.throwIfAborted(); checkProjectLiveScope(scope); };
  const result = await recordTx<T>(db, stores, mode, (work, finish) => {
    check();
    const tx = work.transaction;
    const abort = () => { try { tx.abort(); } catch { /* Already settled. */ } };
    const cleanup = () => lifetime.removeEventListener("abort", abort);
    lifetime.addEventListener("abort", abort, { once: true });
    tx.addEventListener("complete", cleanup, { once: true });
    tx.addEventListener("abort", cleanup, { once: true });
    const { id } = stamp.head;
    const head = work.get<StoredHead>(projectRecordStores.heads, id);
    const guard = indexedProjectWorkflowGuard(work, id);
    work.after([head, ...guard.requests], () => {
      check();
      if (!matchesSavedHead(liveHead(head.result), stamp.head)) throw new Error(guidanceConflict);
      guard.read(current => {
        if (current?.runVersion !== stamp.runVersion) throw new Error(guidanceConflict);
        operation(work, finish);
      });
    });
  });
  check();
  return result;
}

function readDraft(work: RecordWork, projectId: string,
  done: (stored: GuidanceDraftRow | undefined, seed: GuidanceDraftRow | undefined, retained: RetainedGuidanceBlob) => void) {
  readGuidanceRow<GuidanceDraftRow>(work, guidanceStores.draft, projectId, saved => {
    if (saved) return done(saved, undefined, (_hash, finish) => finish(undefined));
    readRetainedGuidanceIdb(work, projectId, (seed, retained) => done(undefined, seed, retained));
  });
}

function frozenLibraryBlob(work: RecordWork, hash: string, done: (skill: GuidanceSkill | undefined) => void) {
  const read = work.transaction.objectStore("skillBlobs").get(hash);
  work.after([read], () => done(read.result === undefined ? undefined : checkedSkill(read.result, hash)));
}

function readBodies(work: RecordWork, hashes: Iterable<string>, embedded: EmbeddedSkills,
  fallback: RetainedGuidanceBlob, done: (blobs: GuidanceState["blobs"]) => void, retained?: ReadonlySet<string>) {
  const pending = new Set(hashes);
  const blobs: GuidanceState["blobs"] = Object.create(null);
  if (!pending.size) return done(blobs);
  for (const hash of [...pending]) {
    const finish = (skill: GuidanceSkill | undefined) => {
      if (!skill) throw new Error(missingSkill);
      blobs[hash] = skill;
      pending.delete(hash);
      if (!pending.size) done(blobs);
    };
    const builtin = embedded.byHash.get(hash);
    if (retained?.has(hash)) fallback(hash, skill => finish(skill ?? builtin));
    else if (builtin) finish(builtin);
    else readLiveSkill(work, hash, value => value ? finish(value) : fallback(hash, finish));
  }
}

function directorySkills(heads: ReadonlyMap<string, string>, blobs: GuidanceState["blobs"]) {
  const library = Array.from(heads, ([skillId, hash]) => {
    if (isBuiltinSkillId(skillId)) throw new Error("Invalid stored builtin skill.");
    return checkedSkill({ ...blobs[hash], skillId }, hash);
  });
  validateGuidanceLibrary(library);
  return library;
}

export function readWebGuidance(stamp: ProjectLiveWorkflowReadStamp, includeLibrary: boolean, embedded: EmbeddedSkills, scope: ProjectLiveScope) {
  const { id } = stamp.head;
  return guidanceTx<GuidanceState>(stamp, scope, "readonly", (work, done) => {
    readDraft(work, id, (saved, seed, retained) => {
      const draft = checkedDraft(saved ?? seed, id);
      const afterDirectory = (heads: ReadonlyMap<string, string>) => {
        const pinHashes = guidancePins(draft.nodes).map(pin => pin.contentHash);
        readBodies(work, pinHashes, embedded, retained, pins => {
          const hashes = [...embedded.current.map(skill => skill.contentHash), ...heads.values()];
          readBodies(work, hashes, embedded, (hash, finish) => frozenLibraryBlob(work, hash, finish), visible => {
            const library = includeLibrary ? [...embedded.current, ...directorySkills(heads, visible)] : [];
            done({ ...draft, library, blobs: { ...pins, ...visible } });
          });
        }, seed ? new Set(pinHashes) : undefined);
      };
      if (includeLibrary) readGuidanceDirectory(work, afterDirectory);
      else afterDirectory(new Map());
    });
  });
}

export function saveWebNode(stamp: ProjectLiveWorkflowReadStamp, node: WorkflowInstanceId, draft: GuidanceNodeDraft,
  expected: number, embedded: EmbeddedSkills, scope: ProjectLiveScope) {
  const projectId = stamp.head.id;
  return guidanceTx<number>(stamp, scope, "readwrite", (work, done) => {
    readDraft(work, projectId, (saved, seed, retained) => {
      const current = checkedDraft(saved ?? seed, projectId);
      if (current.guidanceRevision !== expected) throw new Error(guidanceConflict);
      readGuidanceDirectory(work, heads => {
        const prior = guidancePins(current.nodes);
        for (const pin of draft.skills) {
          checkBuiltinPin(pin, embedded);
          if (!isBuiltinSkillId(pin.skillId) && heads.get(pin.skillId) !== pin.contentHash &&
              !prior.some(ref => ref.skillId === pin.skillId && ref.contentHash === pin.contentHash)) throw new Error(missingSkill);
        }
        const nodes = { ...current.nodes, [node]: draft };
        const pinnedHashes = pinnedUserHashes(nodes);
        const hashes = guidancePins(nodes).map(pin => pin.contentHash);
        const migrated = seed ? new Set(prior.map(pin => pin.contentHash)) : undefined;
        readBodies(work, hashes, embedded, (hash, finish) => {
          if (migrated?.has(hash)) retained(hash, finish);
          else if (draft.skills.some(pin => pin.contentHash === hash && heads.get(pin.skillId) === hash)) frozenLibraryBlob(work, hash, finish);
          else finish(undefined);
        }, blobs => {
          for (const [id, draft] of Object.entries(nodes)) {
            for (const pin of draft?.skills ?? []) checkBuiltinPin(pin, embedded);
            validateGuidance(assembleGuidance(id, draft, blobs));
          }
          const guidanceRevision = expected + 1;
          const retain = pinnedHashes.filter(hash => !embedded.byHash.has(hash)).map(hash => blobs[hash]);
          retainLiveSkills(work, retain, () => {
            writeGuidanceDraft(work, projectId, saved, { projectId, nodes, guidanceRevision, pinnedHashes }, () =>
              checkPinQuota(work, () => done(guidanceRevision)));
          });
        }, migrated);
      });
    });
  });
}

export function saveWebSkill(stamp: ProjectLiveWorkflowReadStamp, skill: GuidanceSkill, embedded: EmbeddedSkills, scope: ProjectLiveScope) {
  return guidanceTx<GuidanceSkill>(stamp, scope, "readwrite", (work, done) => {
    readGuidanceDirectory(work, (heads, legacy) => {
      const previous = heads.get(skill.skillId);
      heads.delete(skill.skillId);
      readBodies(work, heads.values(), embedded, (hash, finish) => frozenLibraryBlob(work, hash, finish), blobs => {
        validateGuidanceLibrary([...directorySkills(heads, blobs), skill]);
        retainLiveSkills(work, embedded.byHash.has(skill.contentHash) ? [] : [skill], () => {
          writeGuidanceHead(work, skill.skillId, skill.contentHash, previous, legacy.has(skill.skillId), () => done(skill));
        });
      });
    });
  });
}

export function deleteWebSkill(stamp: ProjectLiveWorkflowReadStamp, skillId: string, scope: ProjectLiveScope) {
  return guidanceTx<void>(stamp, scope, "readwrite", (work, done) => {
    readGuidanceDirectory(work, (heads, legacy) => {
      writeGuidanceHead(work, skillId, null, heads.get(skillId), legacy.has(skillId), () => done());
    });
  });
}

type LookupRequest = { binding: ProjectRecordLinkPin } & (
  | { op: "lookupBaseRecipe"; key: ProjectRecordBaseRecipeKey }
  | { op: "hasNodeId"; lineage: string; nodeId: string }
  | { op: "lookupCurrentRecipe"; position: number; path: ProjectRecordRef<10> | null }
  | { op: "lookupRetainedMarker"; marker: string; through: number }
);

function lookupRef<T extends 2 | 10>(ref: RecordRef, type: T): ProjectRecordRef<T> {
  const { hash, rawBytes } = ref;
  if (ref.type !== type || rawBytes === 0) throw new TypeError("Invalid desktop lookup reference");
  hashToBytes(hash);
  checkRecordRawLength(type, rawBytes);
  return Object.freeze({ type, hash, rawBytes });
}

function pinBinding({ projectId, expected, refsDigest, tip }: ProjectRecordLinkPin): ProjectRecordLinkPin {
  hashToBytes(refsDigest);
  return Object.freeze({
    projectId, expected: Object.freeze({ ...expected }), refsDigest, tip: tip === null ? null : lookupRef(tip, 10),
  });
}

function headBinding(head: ProjectHead) {
  assertProjectHead(head);
  return pinBinding({ projectId: head.id, expected: projectHeadToken(head), refsDigest: head.refsDigest, tip: head.refs.tip });
}

/** The caller owns this exact reader or preparation pin for the lifetime of both callbacks. */
export function projectLiveDesktopLookups(bridge: NativeBridge, pinId: string) {
  hashToBytes(pinId);
  const invoke = bridge.invoke;
  let closed = false;

  function checkCurrent(signal?: AbortSignal) {
    signal?.throwIfAborted();
    closed ||= getNativeBridge() !== bridge || bridge.invoke !== invoke;
    if (closed) throw new Error("Desktop project lookup session closed");
  }

  async function call(request: LookupRequest, signal?: AbortSignal) {
    checkCurrent(signal);
    const reply: unknown = await desktopRecords(bridge, { pin: pinId, ...request });
    checkCurrent(signal);
    return reply;
  }

  const lookupBaseRecipe: ProjectRecordBaseRecipeBackend = async ({ source, key }, pin, signal) => {
    if (pin !== pinId || source.kind !== "pinned" || source.pin.expected.baseId !== key.baseId ||
        key.marker.length !== 72 || !/^program-[0-9a-f]{64}$/u.test(key.marker)) {
      throw new TypeError("Invalid desktop base recipe lookup binding");
    }
    const fixedKey = Object.freeze({ baseId: key.baseId, base: lookupRef(key.base, 2),
      baseMetadata: lookupRef(key.baseMetadata, 10), marker: key.marker, recipe: lookupRef(key.recipe, 10) });
    const reply = await call({ op: "lookupBaseRecipe", binding: pinBinding(source.pin), key: fixedKey }, signal);
    if (reply === null) return null;
    if (!sameWorkflowValue(reply, fixedKey)) {
      throw new TypeError("Invalid desktop base recipe lookup reply");
    }
    return fixedKey;
  };

  const hasNodeId: NonNullable<ProjectRecordTransitionLookups["hasNodeId"]> = async (head, nodeId, signal) => {
    if (!isV6HistoryId(nodeId)) throw new TypeError("Invalid desktop node lookup identity");
    const reply = await call({ op: "hasNodeId", binding: headBinding(head), lineage: head.lineage, nodeId }, signal);
    if (typeof reply !== "boolean") throw new TypeError("Invalid desktop node lookup reply");
    return reply;
  };

  const lookupCurrentRecipe: ProjectLiveRecipeLookups["lookupCurrentRecipe"] = async (head, target, signal) => {
    const { position, path } = target;
    assertRecipePosition(position, head.latestVersion);
    const reply = await call({ op: "lookupCurrentRecipe", binding: headBinding(head), position,
      path: path === null ? null : lookupRef(path, 10) }, signal);
    return checkLiveRecipeLink(reply, position);
  };

  const lookupRetainedMarker: ProjectLiveRecipeLookups["lookupRetainedMarker"] = async (head, marker, through, signal) => {
    assertRecipePosition(through, head.latestVersion);
    if (!isProjectProgramMarker(marker)) invalidLiveRecipe("retained marker");
    const reply = await call({ op: "lookupRetainedMarker", binding: headBinding(head), marker, through }, signal);
    if (reply === null) return null;
    if (typeof reply !== "number") invalidLiveRecipe("marker lookup result");
    assertRecipePosition(reply, through, 1);
    return reply;
  };

  return Object.freeze({ lookupBaseRecipe, hasNodeId, lookupCurrentRecipe, lookupRetainedMarker });
}

function checkWireEntities(row: { run: unknown }) {
  const { artifacts } = projectLiveObject(row.run);
  if (artifacts == null) return;
  for (const value of Object.values(projectLiveObject(artifacts))) {
    if (value == null) continue;
    const artifact = projectLiveObject(value);
    if (!Object.hasOwn(artifact, "candidate")) continue;
    const { changes } = projectLiveObject(artifact.candidate);
    if (!Array.isArray(changes)) projectLiveSideError("candidate changes");
    for (const change of changes) {
      const { entity } = projectLiveObject(change);
      if (entity !== undefined && (!Array.isArray(entity) ||
          entity.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255))) projectLiveSideError("candidate entity bytes");
    }
  }
}

function wireSide<S extends ProjectLiveSideStore>(store: S, value: unknown, id: string, owner?: string): ProjectLiveSideRows[S] {
  const row = checkedProjectLiveSide(store, value, id, owner);
  if ("run" in row && isWorkflowRunStore(store)) {
    checkWireEntities(row);
    assertCandidateMarkers(row);
    return decodePersistenceRow(store, row) as ProjectLiveSideRows[S];
  }
  assertCandidateMarkers(row);
  return row;
}

async function wireWorkflowSide<S extends ProjectLiveSideStore>(store: S, value: unknown, id: string, owner: string | undefined,
  cache: Parameters<typeof decodeCandidateTransfer>[1], signal?: AbortSignal) {
  if (!isCandidateTransfer(value)) return wireSide(store, value, id, owner);
  if (!isWorkflowRunStore(store)) projectLiveSideError("candidate transfer store");
  return checkedProjectLiveSide(store, await decodeCandidateTransfer(value, cache, signal), id, owner);
}

export function createProjectLiveSidesDesktop(bridge: NativeBridge,
  openProject: (id: string, scope: ProjectLiveScope) => Promise<{ status: "ready" | "missing" } | Pick<Extract<ProjectLiveOpen, { status: "readOnly" }>, "status" | "reason">>): ProjectLiveSides {
  const nativeInvoke = bridge.invoke;
  let closed = false;
  function verifyCurrent(signal?: AbortSignal) {
    signal?.throwIfAborted();
    closed ||= getNativeBridge() !== bridge || bridge.invoke !== nativeInvoke;
    if (closed) throw new Error("Desktop live project side session closed.");
  }
  const invoke = (request: ProjectLiveSidesRequest) =>
    desktopRecords(bridge, request);
  const transfers = projectLiveSideTransfers(invoke, verifyCurrent);

  async function open(projectId: string, signal?: AbortSignal) {
    verifyCurrent(signal);
    const state = await openProject(projectId, { signal: signal ?? new AbortController().signal, verifyCurrent: () => verifyCurrent(signal) });
    verifyCurrent(signal);
    if (state.status === "readOnly") throw new Error(`Project ${projectId} could not be migrated (${state.reason.code}).`);
    return state.status === "ready";
  }

  async function agentReceipt(projectId: string, id: string, options?: { signal?: AbortSignal }) {
    const signal = options?.signal;
    verifyCurrent(signal);
    if (!validProjectLiveSideLookup("agentReceipts", id, projectId)) return;
    if (!await open(projectId, signal)) return;
    const value = await transfers.readAgent({ op: "agentReceipt", projectId, id }, signal);
    if (value !== null) return wireSide("agentReceipts", value, id, projectId);
  }

  return {
    async get(store, id, options) {
      const signal = options?.signal;
      verifyCurrent(signal);
      if (!validProjectLiveSideLookup(store, id, options?.projectId)) return;
      const projectId = options?.projectId ?? projectLiveSideOwner(store, id);
      if (store === "agentReceipts") return await agentReceipt(projectId!, id, options) as ProjectLiveSideRows[typeof store] | undefined;
      if (projectId !== undefined && !await open(projectId, signal)) return;
      const value = await transfers.download({ op: "sideRead", store, id,
        ...(store === "workflowArchives" && projectId !== undefined && { projectId }) }, signal);
      if (value !== null) {
        const row = await wireWorkflowSide(store, value, id, projectId, new Map(), signal);
        verifyCurrent(signal);
        return row;
      }
    },
    async readWorkflowReadStamp(projectId, options) {
      const signal = options?.signal;
      if (!await open(projectId, signal)) return;
      verifyCurrent(signal);
      const value = await invoke({ op: "workflowReadStamp", projectId });
      verifyCurrent(signal);
      if (value === null) return;
      const { head, runVersion } = projectLiveObject(value);
      const project = checkedProjectLiveHead(head, projectId);
      if (project.summary.archived) projectLiveSideError("stamp archived head");
      if (runVersion === undefined) return { head: project };
      if (!projectLiveVersion(runVersion)) projectLiveSideError("stamp run version");
      return { head: project, runVersion };
    },
    agentReceipt,
    async agentProjectState(projectId, id, options) {
      assertProjectLiveGroupedKeys(projectId, ["agentReceipts", id]);
      const signal = options?.signal;
      if (!await open(projectId, signal)) return {};
      const value = await transfers.readAgent({ op: "agentProjectState", projectId, id }, signal);
      if (value === null) return {};
      const fields = projectLiveObject(value);
      if (Object.keys(fields).some(field => field !== "project" && field !== "receipt")) projectLiveSideError("agent state fields");
      const { project, receipt } = fields;
      if (project == null && receipt != null) projectLiveSideError("agent state without project");
      return {
        ...(project != null && { project: checkedProjectLiveHead(project, projectId) }),
        ...(receipt != null && { receipt: wireSide("agentReceipts", receipt, id, projectId) }),
      };
    },
    async workflowProjectState(projectId, receiptId, viewId, projectOpId, options) {
      assertProjectLiveGroupedKeys(projectId, receiptId === undefined ? undefined : ["workflowReceipts", receiptId], viewId);
      const signal = options?.signal;
      if (!await open(projectId, signal)) return {};
      const value = await transfers.download({ op: "workflowProjectState", projectId,
        ...(receiptId !== undefined && { receiptId }), ...(viewId !== undefined && { viewId }),
        ...(projectOpId !== undefined && { projectOpId }) }, signal);
      if (value === null) return {};
      const { project, run, receipt, view, projectReceipt } = value;
      const head = project == null ? undefined : checkedProjectLiveHead(project, projectId);
      if (!head && [run, receipt, view, projectReceipt].some(field => field != null)) projectLiveSideError("workflow state without project");
      if ((receipt != null && receiptId === undefined) || (view != null && viewId === undefined) ||
          (projectReceipt != null && projectOpId === undefined)) projectLiveSideError("unrequested workflow state");
      const ledger = projectReceipt == null ? undefined : checkedProjectLiveReceipt(projectReceipt, projectId, projectOpId!);
      if (ledger && (!head || !matchesProjectExpected(head, ledger.after))) projectLiveSideError("workflow state receipt head");
      const cache: Parameters<typeof decodeCandidateTransfer>[1] = new Map();
      const slot = run == null ? undefined : await wireWorkflowSide("workflowRuns", run, projectId, projectId, cache, signal);
      const saved = receipt == null ? undefined : await wireWorkflowSide("workflowReceipts", receipt, receiptId!, projectId, cache, signal);
      verifyCurrent(signal);
      return {
        ...(head && { project: head }),
        ...(slot && { run: slot }),
        ...(saved && { receipt: saved }),
        ...(view != null && { view: wireSide("workflowViews", view, viewId!, projectId) }),
        ...(ledger && { projectReceipt: ledger }),
      };
    },
    async saveWorkflowView(request, options) {
      assertProjectLiveWorkflowViewScope(request);
      const { id, projectId, generation, runVersion, image } = request;
      const payload = { mimeType: image?.mimeType, data: image?.data };
      if (!await open(projectId, options?.signal)) return false;
      return transfers.upload({ id, projectId, generation, runVersion }, payload, options?.signal);
    },
  };
}

export async function readProjectHead(id: string, scope: ProjectLiveScope): Promise<ProjectHead | undefined> {
  return (await (await getProjectStorageOperations()).readHead(id, scope)) ?? undefined;
}

export async function openProjectStorageReader(head: ProjectHead, scope: ProjectLiveScope): Promise<ProjectLiveReader> {
  const ops = await getProjectStorageOperations();
  try {
    return await ops.openReader(head, scope);
  } catch (error) {
    checkProjectLiveScope(scope);
    const current = await ops.readHead(head.id, scope);
    if (!current || !sameProjectExpected(projectHeadToken(current), projectHeadToken(head)) || current.refsDigest !== head.refsDigest) {
      throw new ProjectConflictError(current && projectHeadToken(current));
    }
    throw error;
  }
}
